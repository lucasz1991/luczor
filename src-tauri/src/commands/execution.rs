//! Process-local execution admission shared by native desktop and workflow commands.
//! The gate starts closed and old renderer sessions can never reactivate it.
use std::collections::{HashMap, HashSet};
use std::ops::Deref;
use std::sync::{Mutex, OnceLock};

use serde::{de::DeserializeOwned, Deserialize, Deserializer, Serialize};

use super::ensure_main_webview;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ExecutionMode {
    Observe,
    Act,
    Unrestricted,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionPermit {
    pub session_id: String,
    pub generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_execution_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<ExecutionScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_generation: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionScope {
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_binding_id: Option<String>,
}
impl ExecutionScope {
    fn key(&self) -> Result<String, String> {
        fn valid(value: &str) -> bool {
            !value.trim().is_empty() && value.len() <= 300 && !value.chars().any(char::is_control)
        }
        if !valid(&self.project_id)
            || [
                &self.conversation_id,
                &self.run_id,
                &self.workspace_binding_id,
            ]
            .into_iter()
            .flatten()
            .any(|value| !valid(value))
        {
            return Err("execution_scope_invalid".into());
        }
        Ok(self
            .run_id
            .as_ref()
            .map(|id| format!("run:{id}"))
            .unwrap_or_else(|| {
                serde_json::to_string(&(&self.project_id, &self.conversation_id))
                    .expect("string tuple serializes")
            }))
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScopeRegistration {
    session_id: String,
    generation: u64,
    scope_generation: u64,
    scope: ExecutionScope,
    /// A chat pins its own permission mode to its run; absent scopes follow the policy mode.
    #[serde(default)]
    mode: Option<ExecutionMode>,
}
struct RegisteredScope {
    scope: ExecutionScope,
    generation: u64,
    revoked: bool,
    mode: Option<ExecutionMode>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionPolicy {
    pub session_id: String,
    pub generation: u64,
    pub mode: ExecutionMode,
    pub kill_switch: bool,
}

#[derive(Default)]
struct GateState {
    policy: Option<ExecutionPolicy>,
    retired: HashSet<String>,
    cancelled_workflows: HashSet<String>,
    scopes: HashMap<String, RegisteredScope>,
}

impl GateState {
    fn update(&mut self, next: ExecutionPolicy) -> Result<ExecutionPolicy, String> {
        if uuid::Uuid::parse_str(&next.session_id)
            .map(|id| id.to_string() != next.session_id)
            .unwrap_or(true)
            || next.generation == 0
            || next.generation > 9_007_199_254_740_991
        {
            return Err("Invalid execution session or generation.".into());
        }
        if self.retired.contains(&next.session_id) {
            return Err("The execution session has been retired.".into());
        }
        if let Some(current) = &self.policy {
            if current.session_id == next.session_id {
                if next.generation == current.generation
                    && next.mode == current.mode
                    && next.kill_switch == current.kill_switch
                {
                    return Ok(current.clone());
                }
                if next.generation == current.generation && next.kill_switch == current.kill_switch
                {
                    // Only the device default mode changed. Registered scopes keep their
                    // pinned modes, so one chat's mode change never revokes another chat's run.
                    let mut updated = current.clone();
                    updated.mode = next.mode;
                    self.policy = Some(updated.clone());
                    return Ok(updated);
                }
                if next.generation <= current.generation {
                    return Err("Stale execution generation.".into());
                }
            } else {
                self.retired.insert(current.session_id.clone());
            }
        }
        self.cancelled_workflows.clear();
        self.scopes.clear();
        self.policy = Some(next.clone());
        Ok(next)
    }

    fn check(
        &self,
        permit: &ExecutionPermit,
        write: bool,
        full_access: bool,
    ) -> Result<(), String> {
        let policy = self
            .policy
            .as_ref()
            .ok_or("Execution gate is not initialized.")?;
        if policy.session_id != permit.session_id || policy.generation != permit.generation {
            return Err("Execution scope changed; obtain a new reviewed request.".into());
        }
        if policy.kill_switch {
            return Err("Not-Aus is active; native execution is blocked.".into());
        }
        let mut mode = &policy.mode;
        match (&permit.scope, permit.scope_generation) {
            (None, None) => {}
            (Some(scope), Some(generation)) => {
                let registered = self
                    .scopes
                    .get(&scope.key()?)
                    .ok_or("execution_scope_not_registered")?;
                if registered.revoked
                    || registered.generation != generation
                    || registered.scope != *scope
                {
                    return Err("execution_scope_revoked_or_changed".into());
                }
                if let Some(pinned) = &registered.mode {
                    mode = pinned;
                }
            }
            _ => return Err("execution_scope_invalid".into()),
        }
        if let Some(id) = &permit.workflow_execution_id {
            if uuid::Uuid::parse_str(id).is_err() || self.cancelled_workflows.contains(id) {
                return Err("Workflow execution was cancelled or is invalid.".into());
            }
        }
        if write && *mode == ExecutionMode::Observe {
            return Err("Native mutation is blocked in Observe mode.".into());
        }
        if full_access && *mode != ExecutionMode::Unrestricted {
            return Err(
                "Local scripts require explicit Unrestricted mode; this is not a sandbox.".into(),
            );
        }
        Ok(())
    }

    fn register_scope(&mut self, input: ScopeRegistration, revoke: bool) -> Result<(), String> {
        self.check(
            &ExecutionPermit {
                session_id: input.session_id,
                generation: input.generation,
                workflow_execution_id: None,
                scope: None,
                scope_generation: None,
            },
            false,
            false,
        )?;
        if input.scope_generation == 0 || input.scope_generation > 9_007_199_254_740_991 {
            return Err("execution_scope_invalid".into());
        }
        let key = input.scope.key()?;
        if let Some(previous) = self.scopes.get_mut(&key) {
            if previous.scope != input.scope || input.scope_generation < previous.generation {
                return Err("execution_scope_identity_changed".into());
            }
            if revoke {
                if previous.generation != input.scope_generation {
                    return Err("execution_scope_generation_mismatch".into());
                }
                previous.revoked = true;
            } else {
                if previous.revoked && input.scope_generation == previous.generation {
                    return Err("execution_scope_revoked_or_changed".into());
                }
                if input.scope_generation == previous.generation
                    && input.mode.is_some()
                    && previous.mode.is_some()
                    && input.mode != previous.mode
                {
                    return Err("execution_scope_mode_changed".into());
                }
                previous.generation = input.scope_generation;
                previous.revoked = false;
                if input.mode.is_some() {
                    previous.mode = input.mode;
                }
            }
        } else {
            if self.scopes.len() >= 8192 {
                return Err("execution_scope_capacity".into());
            }
            self.scopes.insert(
                key,
                RegisteredScope {
                    scope: input.scope,
                    generation: input.scope_generation,
                    revoked: revoke,
                    mode: input.mode,
                },
            );
        }
        Ok(())
    }
}

#[tauri::command]
pub fn execution_scope_register(
    window: crate::commands::CallerWebview,
    payload: ScopeRegistration,
) -> Result<(), String> {
    ensure_main_webview(&window)?;
    GATE.get_or_init(Mutex::default)
        .lock()
        .map_err(|_| "Execution gate unavailable.")?
        .register_scope(payload, false)
}
#[tauri::command]
pub fn execution_scope_revoke(
    window: crate::commands::CallerWebview,
    payload: ScopeRegistration,
) -> Result<(), String> {
    ensure_main_webview(&window)?;
    GATE.get_or_init(Mutex::default)
        .lock()
        .map_err(|_| "Execution gate unavailable.")?
        .register_scope(payload, true)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkflowCancelPayload {
    execution_id: String,
}

#[tauri::command]
pub fn wf_execution_cancel(
    window: crate::commands::CallerWebview,
    payload: Guarded<WorkflowCancelPayload>,
) -> Result<(), String> {
    ensure_main_webview(&window)?;
    uuid::Uuid::parse_str(&payload.request.execution_id)
        .map_err(|_| "Invalid workflow execution id.")?;
    let mut state = GATE
        .get_or_init(Mutex::default)
        .lock()
        .map_err(|_| "Execution gate unavailable.")?;
    state.check(&payload.execution, false, false)?;
    if state.cancelled_workflows.len() >= 4096 {
        return Err("Workflow cancellation ledger is full; rotate the execution session.".into());
    }
    state
        .cancelled_workflows
        .insert(payload.request.execution_id);
    Ok(())
}

static GATE: OnceLock<Mutex<GateState>> = OnceLock::new();

pub(crate) fn revoke_project_scopes(project_id: &str) -> Result<(), String> {
    let mut state = GATE
        .get_or_init(Mutex::default)
        .lock()
        .map_err(|_| "Execution gate unavailable.")?;
    for registered in state
        .scopes
        .values_mut()
        .filter(|registered| registered.scope.project_id == project_id)
    {
        registered.revoked = true;
    }
    Ok(())
}

#[derive(Clone)]
pub(crate) struct ExecutionLease {
    cancellation: super::owned_processes::CancellationToken,
    permit: ExecutionPermit,
    write: bool,
    full_access: bool,
}

impl ExecutionLease {
    pub(super) fn permit(&self) -> &ExecutionPermit {
        &self.permit
    }
    pub fn check(&self) -> Result<(), String> {
        self.cancellation.check()?;
        GATE.get_or_init(Mutex::default)
            .lock()
            .map_err(|_| "Execution gate unavailable.")?
            .check(&self.permit, self.write, self.full_access)
    }
}

pub(crate) fn admit(permit: &ExecutionPermit, write: bool) -> Result<ExecutionLease, String> {
    admit_full(permit, write, false)
}

pub(crate) fn admit_full(
    permit: &ExecutionPermit,
    write: bool,
    full_access: bool,
) -> Result<ExecutionLease, String> {
    let lease = ExecutionLease {
        cancellation: super::owned_processes::CancellationToken::capture()?,
        permit: permit.clone(),
        write,
        full_access,
    };
    lease.check()?;
    Ok(lease)
}

pub struct Guarded<T> {
    pub execution: ExecutionPermit,
    pub request: T,
}
impl<'de, T: DeserializeOwned> Deserialize<'de> for Guarded<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut object = serde_json::Map::<String, serde_json::Value>::deserialize(deserializer)?;
        let execution = object
            .remove("execution")
            .ok_or_else(|| serde::de::Error::missing_field("execution"))?;
        // Deserialize the remaining object directly: serde(flatten) silently
        // drops unknown fields even when the inner request denies them.
        Ok(Self {
            execution: serde_json::from_value(execution).map_err(serde::de::Error::custom)?,
            request: serde_json::from_value(serde_json::Value::Object(object))
                .map_err(serde::de::Error::custom)?,
        })
    }
}
impl<T> Deref for Guarded<T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.request
    }
}

#[derive(Deserialize)]
pub struct ExecutionOnly {
    pub execution: ExecutionPermit,
}

#[tauri::command]
pub async fn execution_gate_update(
    window: crate::commands::CallerWebview,
    payload: ExecutionPolicy,
) -> Result<ExecutionPolicy, String> {
    ensure_main_webview(&window)?;
    let cancellation_generation = super::owned_processes::check_policy_resume(payload.kill_switch)?;
    if payload.kill_switch || payload.mode == ExecutionMode::Observe {
        super::desktop_control::stop_feedback();
    }
    let policy = GATE
        .get_or_init(Mutex::default)
        .lock()
        .map_err(|_| "Execution gate unavailable.")?
        .update(payload)?;
    super::owned_processes::apply_policy(policy.kill_switch, cancellation_generation);
    Ok(policy)
}

pub(crate) fn stop_all() -> Result<(), String> {
    let mut gate = GATE
        .get_or_init(Mutex::default)
        .try_lock()
        .map_err(|_| "execution_gate_stop_pending")?;
    if let Some(policy) = gate.policy.as_mut() {
        policy.kill_switch = true;
    }
    for scope in gate.scopes.values_mut() {
        scope.revoked = true;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn revoking_one_registered_run_preserves_other_runs_and_forbids_identity_rebinding() {
        let session = uuid::Uuid::new_v4().to_string();
        let mut gate = GateState::default();
        gate.update(policy(&session, 1, ExecutionMode::Act, false))
            .unwrap();
        let registration = |run: &str| ScopeRegistration {
            session_id: session.clone(),
            generation: 1,
            scope_generation: 1,
            scope: ExecutionScope {
                project_id: "project".into(),
                conversation_id: Some(run.into()),
                run_id: Some(run.into()),
                workspace_binding_id: Some("binding-1".into()),
            },
            mode: None,
        };
        gate.register_scope(registration("a"), false).unwrap();
        gate.register_scope(registration("b"), false).unwrap();
        let permit = |run: &str| ExecutionPermit {
            session_id: session.clone(),
            generation: 1,
            workflow_execution_id: None,
            scope: Some(registration(run).scope),
            scope_generation: Some(1),
        };
        assert!(gate.check(&permit("a"), true, false).is_ok());
        gate.register_scope(registration("a"), true).unwrap();
        assert!(gate.check(&permit("a"), true, false).is_err());
        assert!(gate.check(&permit("b"), true, false).is_ok());
        assert!(gate.register_scope(registration("a"), false).is_err());
        let mut changed = registration("b");
        changed.scope.project_id = "other".into();
        changed.scope_generation = 2;
        assert!(gate.register_scope(changed, false).is_err());
        gate.update(policy(&session, 2, ExecutionMode::Act, false))
            .unwrap();
        assert!(gate.scopes.is_empty());
    }
    #[test]
    fn a_scope_keeps_its_pinned_mode_while_the_default_mode_changes_live() {
        let session = uuid::Uuid::new_v4().to_string();
        let mut gate = GateState::default();
        gate.update(policy(&session, 1, ExecutionMode::Act, false))
            .unwrap();
        let scope = |run: &str| ExecutionScope {
            project_id: "project".into(),
            conversation_id: Some(run.into()),
            run_id: Some(run.into()),
            workspace_binding_id: None,
        };
        let registration = |run: &str, mode: Option<ExecutionMode>| ScopeRegistration {
            session_id: session.clone(),
            generation: 1,
            scope_generation: 1,
            scope: scope(run),
            mode,
        };
        gate.register_scope(registration("act-chat", Some(ExecutionMode::Act)), false)
            .unwrap();
        gate.register_scope(
            registration("observe-chat", Some(ExecutionMode::Observe)),
            false,
        )
        .unwrap();
        gate.register_scope(registration("default-chat", None), false)
            .unwrap();
        let permit = |run: &str| ExecutionPermit {
            session_id: session.clone(),
            generation: 1,
            workflow_execution_id: None,
            scope: Some(scope(run)),
            scope_generation: Some(1),
        };
        let unscoped = ExecutionPermit {
            session_id: session.clone(),
            generation: 1,
            workflow_execution_id: None,
            scope: None,
            scope_generation: None,
        };
        assert!(gate.check(&permit("act-chat"), true, false).is_ok());
        assert!(gate.check(&permit("observe-chat"), true, false).is_err());
        assert!(gate.check(&permit("default-chat"), true, false).is_ok());
        assert!(gate.check(&unscoped, true, false).is_ok());
        // The default mode switches to Observe at the same generation: nothing is revoked.
        gate.update(policy(&session, 1, ExecutionMode::Observe, false))
            .unwrap();
        assert_eq!(gate.scopes.len(), 3);
        assert!(gate.check(&permit("act-chat"), true, false).is_ok());
        assert!(gate.check(&permit("default-chat"), true, false).is_err());
        assert!(gate.check(&unscoped, true, false).is_err());
        assert!(gate.check(&unscoped, false, false).is_ok());
        // A pinned mode cannot be swapped underneath a registered run.
        assert!(gate
            .register_scope(
                registration("act-chat", Some(ExecutionMode::Unrestricted)),
                false
            )
            .is_err());
        // Scripts still require the pinned Unrestricted mode of that chat.
        assert!(gate.check(&permit("act-chat"), true, true).is_err());
    }
    fn policy(
        session: &str,
        generation: u64,
        mode: ExecutionMode,
        kill_switch: bool,
    ) -> ExecutionPolicy {
        ExecutionPolicy {
            session_id: session.into(),
            generation,
            mode,
            kill_switch,
        }
    }
    #[cfg(windows)]
    #[test]
    fn fresh_session_recovers_after_lost_initial_message_but_retries_cannot_change_policy() {
        let session = uuid::Uuid::new_v4().to_string();
        let mut gate = GateState::default();
        gate.update(policy(&session, 4, ExecutionMode::Observe, true))
            .unwrap();
        assert!(gate
            .update(policy(&session, 4, ExecutionMode::Observe, true))
            .is_ok());
        assert!(gate
            .update(policy(&session, 4, ExecutionMode::Act, false))
            .is_err());
        assert!(gate
            .update(policy(&session, 1, ExecutionMode::Act, false))
            .is_err());
    }

    #[cfg(any(windows, unix))]
    #[test]
    fn revoking_generation_stops_a_running_native_process() {
        use std::{
            process::Command,
            thread,
            time::{Duration, Instant},
        };

        let session = uuid::Uuid::new_v4().to_string();
        GATE.get_or_init(Mutex::default)
            .lock()
            .unwrap()
            .update(policy(&session, 1, ExecutionMode::Act, false))
            .unwrap();
        let permit = ExecutionPermit {
            session_id: session.clone(),
            generation: 1,
            workflow_execution_id: None,
            scope: None,
            scope_generation: None,
        };
        let lease = admit(&permit, true).unwrap();
        let ready = std::env::temp_dir().join(format!("luczor-process-ready-{session}"));
        #[cfg(windows)]
        let mut command = {
            let mut command = Command::new("powershell.exe");
            command.args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "[IO.File]::WriteAllText($env:LUCZOR_PROCESS_READY, 'ready'); Start-Sleep -Seconds 60",
            ]);
            command
        };
        #[cfg(unix)]
        let mut command = {
            let mut command = Command::new("sh");
            command.args([
                "-c",
                "printf ready > \"$LUCZOR_PROCESS_READY\"; exec sleep 60",
            ]);
            command
        };
        command.env("LUCZOR_PROCESS_READY", &ready);
        let worker = thread::spawn(move || {
            super::super::process::run_bounded_command_guarded(
                command,
                None,
                Duration::from_secs(20),
                64,
                Some(lease),
            )
        });
        let ready_deadline = Instant::now() + Duration::from_secs(10);
        while !ready.is_file() && !worker.is_finished() && Instant::now() < ready_deadline {
            thread::sleep(Duration::from_millis(10));
        }
        let was_running = ready.is_file() && !worker.is_finished();
        let stopped = Instant::now();
        GATE.get_or_init(Mutex::default)
            .lock()
            .unwrap()
            .update(policy(&session, 2, ExecutionMode::Observe, true))
            .unwrap();
        let result = worker.join();
        let stop_duration = stopped.elapsed();
        let _ = std::fs::remove_file(ready);
        assert!(was_running, "the process did not signal startup");
        let error = result.unwrap().err().expect("the process must be revoked");
        assert_eq!(error, "Execution policy changed; local process stopped.");
        assert!(stop_duration < Duration::from_secs(2), "{stop_duration:?}");
    }

    #[test]
    fn closed_gate_and_revoked_generation_cannot_execute() {
        let session = uuid::Uuid::new_v4().to_string();
        let permit = ExecutionPermit {
            session_id: session.clone(),
            generation: 1,
            workflow_execution_id: None,
            scope: None,
            scope_generation: None,
        };
        let mut gate = GateState::default();
        assert!(gate.check(&permit, false, false).is_err());
        gate.update(policy(&session, 1, ExecutionMode::Act, false))
            .unwrap();
        assert!(gate.check(&permit, true, false).is_ok());
        gate.update(policy(&session, 2, ExecutionMode::Observe, false))
            .unwrap();
        assert!(gate.check(&permit, false, false).is_err());
        let current = ExecutionPermit {
            generation: 2,
            ..permit
        };
        assert!(gate.check(&current, false, false).is_ok());
        assert!(gate.check(&current, true, false).is_err());
    }
    #[test]
    fn replaced_session_and_old_updates_cannot_reactivate_policy() {
        let first = uuid::Uuid::new_v4().to_string();
        let next = uuid::Uuid::new_v4().to_string();
        let mut gate = GateState::default();
        gate.update(policy(&first, 1, ExecutionMode::Act, false))
            .unwrap();
        gate.update(policy(&next, 1, ExecutionMode::Unrestricted, true))
            .unwrap();
        assert!(gate
            .update(policy(&first, 2, ExecutionMode::Unrestricted, false))
            .is_err());
        assert!(gate
            .update(policy(&next, 1, ExecutionMode::Act, false))
            .is_err());
        assert!(gate
            .check(
                &ExecutionPermit {
                    session_id: next,
                    generation: 1,
                    workflow_execution_id: None,
                    scope: None,
                    scope_generation: None,
                },
                false,
                false
            )
            .is_err());
    }
    #[test]
    fn scripts_require_unrestricted_but_kill_switch_always_wins() {
        let session = uuid::Uuid::new_v4().to_string();
        let mut gate = GateState::default();
        gate.update(policy(&session, 1, ExecutionMode::Act, false))
            .unwrap();
        let permit = ExecutionPermit {
            session_id: session.clone(),
            generation: 1,
            workflow_execution_id: None,
            scope: None,
            scope_generation: None,
        };
        assert!(gate.check(&permit, true, true).is_err());
        gate.update(policy(&session, 2, ExecutionMode::Unrestricted, false))
            .unwrap();
        assert!(gate
            .check(
                &ExecutionPermit {
                    generation: 2,
                    ..permit
                },
                true,
                true
            )
            .is_ok());
    }

    #[test]
    fn workflow_cancellation_stops_only_the_targeted_execution() {
        let session = uuid::Uuid::new_v4().to_string();
        let cancelled = uuid::Uuid::new_v4().to_string();
        let mut gate = GateState::default();
        gate.update(policy(&session, 1, ExecutionMode::Act, false))
            .unwrap();
        gate.cancelled_workflows.insert(cancelled.clone());
        let permit = ExecutionPermit {
            session_id: session,
            generation: 1,
            workflow_execution_id: Some(cancelled),
            scope: None,
            scope_generation: None,
        };
        assert!(gate.check(&permit, true, false).is_err());
        let other = ExecutionPermit {
            workflow_execution_id: Some(uuid::Uuid::new_v4().to_string()),
            ..permit
        };
        assert!(gate.check(&other, true, false).is_ok());
    }
}
