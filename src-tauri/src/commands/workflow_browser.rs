//! Run-bound internal browser. Unrestricted web/file navigation; typed, isolated DOM automation.
use super::execution::{admit, ExecutionLease, Guarded};
use super::workflow_artifacts::{self, WorkflowArtifactScope, MAX_ARTIFACT_BYTES};
use super::BROWSER_WEBVIEW_LABEL;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Webview, WebviewUrl};

struct Session {
    id: String,
    scope: WorkflowArtifactScope,
    busy: AtomicBool,
    allowed_hosts: Option<Vec<String>>,
    automated: bool,
    gate: Mutex<Option<ExecutionLease>>,
    policy_violation: AtomicBool,
    navigation: Mutex<NavigationTracker>,
    /// Background requests of the page, to see the answer to an action that loads no new page.
    requests: Mutex<RequestTracker>,
    /// Page dialogs that were answered during the running operation, oldest first.
    dialogs: Mutex<Vec<Value>>,
    /// Whether the running operation answers a confirmation question of the page with OK.
    accept_confirm: AtomicBool,
}

/// Script requests (fetch, XHR) that are still unanswered, each with its position in the
/// session. Livewire, Vue or React pages show the result of a click only once such a request
/// has been answered. WebKitGTK reports none, so nothing is waited for there.
#[derive(Default)]
struct RequestTracker {
    sequence: u64,
    pending: HashMap<String, u64>,
}
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
impl RequestTracker {
    fn started(&mut self, id: &str, kind: &str) {
        // A redirect repeats the same ID and stays one request.
        if matches!(kind, "Fetch" | "XHR")
            && self.pending.len() < 500
            && !self.pending.contains_key(id)
        {
            self.sequence = self.sequence.saturating_add(1);
            self.pending.insert(id.to_string(), self.sequence);
        }
    }
    fn finished(&mut self, id: &str) {
        self.pending.remove(id);
    }
    /// Whether a request that began after this position still waits for its answer.
    fn waiting_since(&self, position: u64) -> bool {
        self.pending.values().any(|sequence| *sequence > position)
    }
    fn event(&mut self, name: &str, event: &Value) {
        let Some(id) = event["requestId"].as_str() else {
            return;
        };
        match name {
            "Network.requestWillBeSent" => self.started(id, event["type"].as_str().unwrap_or("")),
            // An event stream stays open by design and never counts as an answer to wait for.
            "Network.responseReceived" if event["response"]["mimeType"] != "text/event-stream" => {}
            _ => self.finished(id),
        }
    }
}

#[derive(Default)]
struct NavigationTracker {
    generation: u64,
    requested: Option<RequestedNavigation>,
    /// Every top-level navigation counts, also one that a click or a form started.
    started_count: u64,
    committed_count: u64,
    in_flight: Option<u64>,
}
struct RequestedNavigation {
    target: String,
    id: Option<u64>,
    state: NavigationState,
    /// The requested document replaced the previous one, whether or not it finished loading.
    committed: bool,
    failure: NavigationFailureDetail,
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum NavigationState {
    #[default]
    Pending,
    Completed,
    Failed,
    Superseded,
}
#[derive(Clone, Default)]
struct NavigationFailureDetail {
    backend_code: Option<i32>,
    backend_domain: Option<String>,
}
impl NavigationTracker {
    fn begin(&mut self, target: &str) -> u64 {
        self.generation = self.generation.saturating_add(1);
        self.requested = Some(RequestedNavigation {
            target: target.into(),
            id: None,
            state: NavigationState::Pending,
            committed: false,
            failure: NavigationFailureDetail::default(),
        });
        self.generation
    }
    #[cfg_attr(not(any(windows, target_os = "linux", test)), allow(dead_code))]
    fn committed(&mut self, id: u64) {
        self.committed_count = self.committed_count.saturating_add(1);
        if let Some(request) = &mut self.requested {
            if request.id == Some(id) {
                request.committed = true;
            }
        }
    }
    fn requested_committed(&self, generation: u64) -> bool {
        generation == self.generation
            && self
                .requested
                .as_ref()
                .is_some_and(|request| request.committed)
    }
    fn started(&mut self, id: u64, uri: &str) {
        self.started_count = self.started_count.saturating_add(1);
        self.in_flight = Some(id);
        #[cfg(all(test, feature = "native-browser-smoke"))]
        eprintln!(
            "BROWSER_NAV_START id={id} uri={uri} requested={:?}",
            self.requested
                .as_ref()
                .map(|request| (&request.target, request.id))
        );
        if let Some(request) = &mut self.requested {
            if request.id.is_none() && uri == request.target {
                request.id = Some(id);
            } else if request.id.is_some_and(|expected| expected != id) {
                request.state = NavigationState::Superseded;
            }
        }
    }
    #[cfg(any(test, target_os = "linux"))]
    fn finished(&mut self, id: u64, success: bool) {
        self.finished_with_detail(id, success, None, None);
    }
    fn finished_with_detail(
        &mut self,
        id: u64,
        success: bool,
        backend_code: Option<i32>,
        backend_domain: Option<&str>,
    ) {
        #[cfg(all(test, feature = "native-browser-smoke"))]
        eprintln!("BROWSER_NAV_FINISH id={id} success={success}");
        if self.in_flight == Some(id) {
            self.in_flight = None;
        }
        if let Some(request) = &mut self.requested {
            if request.id == Some(id) && request.state == NavigationState::Pending {
                request.state = if success {
                    NavigationState::Completed
                } else {
                    NavigationState::Failed
                };
                if !success {
                    request.failure = NavigationFailureDetail {
                        backend_code,
                        backend_domain: backend_domain
                            .filter(|domain| {
                                domain.len() <= 64
                                    && domain.bytes().all(|byte| {
                                        byte.is_ascii_alphanumeric() || b"._-".contains(&byte)
                                    })
                            })
                            .map(str::to_owned),
                    };
                }
            }
        }
    }
    #[cfg(test)]
    fn status(&self, generation: u64) -> Result<Option<bool>, String> {
        self.state(generation).map(|state| match state {
            NavigationState::Pending => None,
            NavigationState::Completed => Some(true),
            NavigationState::Failed | NavigationState::Superseded => Some(false),
        })
    }
    fn state(&self, generation: u64) -> Result<NavigationState, String> {
        if generation != self.generation {
            return Err("workflow_browser_navigation_changed".into());
        }
        Ok(self
            .requested
            .as_ref()
            .map(|request| request.state)
            .unwrap_or_default())
    }
    fn failure_detail(&self, generation: u64) -> Option<NavigationFailureDetail> {
        (generation == self.generation)
            .then(|| {
                self.requested
                    .as_ref()
                    .map(|request| request.failure.clone())
            })
            .flatten()
    }
}

/// Native-generated metadata only. Never include target URLs, page text or OS error messages.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserFailure {
    version: u8,
    code: String,
    phase: &'static str,
    operation_id: String,
    operation: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    navigation_generation: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    navigation_id: Option<u64>,
    backend: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    backend_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    backend_domain: Option<String>,
    elapsed_ms: u64,
    outcome: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_readiness_code: Option<String>,
}
#[derive(Clone, Debug, Serialize)]
#[serde(untagged)]
pub enum BrowserCommandError {
    Legacy(String),
    Detailed(Box<BrowserFailure>),
}
impl BrowserCommandError {
    pub fn code(&self) -> &str {
        match self {
            Self::Legacy(code) => code,
            Self::Detailed(failure) => &failure.code,
        }
    }
}
impl From<BrowserCommandError> for String {
    fn from(error: BrowserCommandError) -> Self {
        error.code().to_owned()
    }
}
fn browser_code(code: &str) -> bool {
    code.len() <= 100
        && (code.starts_with("workflow_browser_") || code.starts_with("browser_"))
        && code
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}
struct BrowserOperationDiagnostic {
    operation_id: String,
    operation: BrowserOperation,
    started: Instant,
    phase: &'static str,
    outcome: &'static str,
    session_id: Option<String>,
    navigation_generation: Option<u64>,
    navigation_id: Option<u64>,
    backend_code: Option<i32>,
    backend_domain: Option<String>,
    last_readiness_code: Option<String>,
}
impl BrowserOperationDiagnostic {
    fn new(operation: BrowserOperation) -> Self {
        Self {
            operation_id: uuid::Uuid::new_v4().to_string(),
            operation,
            started: Instant::now(),
            phase: "validation",
            outcome: "not_started",
            session_id: None,
            navigation_generation: None,
            navigation_id: None,
            backend_code: None,
            backend_domain: None,
            last_readiness_code: None,
        }
    }
    fn apply_navigation(&mut self, tracker: &NavigationTracker, generation: u64) {
        if generation != tracker.generation {
            return;
        }
        self.navigation_generation = Some(generation);
        self.navigation_id = tracker.requested.as_ref().and_then(|request| request.id);
        if let Some(detail) = tracker.failure_detail(generation) {
            self.backend_code = detail.backend_code;
            self.backend_domain = detail.backend_domain;
        }
    }
    fn readiness_error(&mut self, code: &str) {
        if browser_code(code) {
            self.last_readiness_code = Some(code.to_owned());
        }
    }
    fn failure(&self, code: String) -> BrowserCommandError {
        if !browser_code(&code) {
            return BrowserCommandError::Legacy(code);
        }
        BrowserCommandError::Detailed(Box::new(BrowserFailure {
            version: 1,
            code,
            phase: self.phase,
            operation_id: self.operation_id.clone(),
            operation: self.operation.name(),
            session_id: self.session_id.clone(),
            navigation_generation: self.navigation_generation,
            navigation_id: self.navigation_id,
            backend: if cfg!(windows) {
                "webview2"
            } else if cfg!(target_os = "linux") {
                "webkitgtk"
            } else {
                "unavailable"
            },
            backend_code: self.backend_code,
            backend_domain: self.backend_domain.clone(),
            elapsed_ms: self.started.elapsed().as_millis().min(u64::MAX as u128) as u64,
            outcome: self.outcome,
            last_readiness_code: self.last_readiness_code.clone(),
        }))
    }
}
pub(crate) fn panel_project_id() -> Option<String> {
    sessions()
        .lock()
        .ok()?
        .as_ref()
        .map(|s| s.scope.project_id.clone())
}

fn sessions() -> &'static Mutex<Option<Arc<Session>>> {
    static SESSION: OnceLock<Mutex<Option<Arc<Session>>>> = OnceLock::new();
    SESSION.get_or_init(Mutex::default)
}

pub(crate) fn stop_all(app: &AppHandle) -> Result<(), String> {
    let mut session = sessions()
        .try_lock()
        .map_err(|_| "workflow_browser_stop_pending")?;
    if let Some(current) = session.as_ref() {
        current.policy_violation.store(true, Ordering::Release);
    }
    if let Some(view) = app.get_webview(BROWSER_WEBVIEW_LABEL) {
        view.close().map_err(|_| "workflow_browser_close_failed")?;
    }
    *session = None;
    Ok(())
}
pub(crate) fn ensure_unbound() -> Result<(), String> {
    if sessions()
        .lock()
        .map_err(|_| "workflow_browser_registry_unavailable")?
        .is_some()
    {
        Err("Browser belongs to an active workflow session; close that session first.".into())
    } else {
        Ok(())
    }
}
struct Busy(Arc<Session>);
impl Drop for Busy {
    fn drop(&mut self) {
        self.0.busy.store(false, Ordering::Release);
    }
}
fn lock_session(session: &Arc<Session>) -> Result<Busy, String> {
    session
        .busy
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .map_err(|_| "workflow_browser_session_busy")?;
    Ok(Busy(session.clone()))
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BrowserOperation {
    Open,
    Navigate,
    Click,
    Fill,
    Select,
    Press,
    Wait,
    Read,
    Scan,
    Screenshot,
    Download,
    Close,
}
impl BrowserOperation {
    fn name(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Navigate => "navigate",
            Self::Click => "click",
            Self::Fill => "fill",
            Self::Select => "select",
            Self::Press => "press",
            Self::Wait => "wait",
            Self::Read => "read",
            Self::Scan => "scan",
            Self::Screenshot => "screenshot",
            Self::Download => "download",
            Self::Close => "close",
        }
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkflowBrowserAction {
    pub scope: WorkflowArtifactScope,
    pub session_id: Option<String>,
    pub expected_tab_id: Option<String>,
    pub allowed_hosts: Option<Vec<String>>,
    #[serde(default)]
    pub automated: bool,
    pub action: BrowserOperation,
    pub url: Option<String>,
    pub expected_url: Option<String>,
    pub selector: Option<String>,
    pub value: Option<String>,
    /// Press: the key. Only the named keys of PRESS_KEYS, never free text.
    pub key: Option<String>,
    /// Fill: send the form afterwards, as Enter in the field does.
    pub submit: Option<bool>,
    /// Answer a confirmation question that this action raises with OK instead of Cancel.
    pub accept_dialog: Option<bool>,
    pub name: Option<String>,
    pub timeout_ms: Option<u64>,
    pub query: Option<String>,
    pub offset: Option<usize>,
    pub limit: Option<usize>,
    pub max_chars: Option<usize>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowBrowserResult {
    pub ok: bool,
    pub session_id: String,
    pub tab_id: &'static str,
    pub url: String,
    pub data: Value,
}

const PRESS_KEYS: [&str; 12] = [
    "Enter",
    "Escape",
    "Tab",
    "Space",
    "ArrowLeft",
    "ArrowUp",
    "ArrowRight",
    "ArrowDown",
    "Home",
    "End",
    "PageUp",
    "PageDown",
];

fn validate(input: &WorkflowBrowserAction) -> Result<(), String> {
    validate_hosts(input.allowed_hosts.as_deref(), input.automated)?;
    let key_known = input
        .key
        .as_deref()
        .is_some_and(|key| PRESS_KEYS.contains(&key));
    if if input.action == BrowserOperation::Press {
        !key_known
    } else {
        input.key.is_some()
    } {
        return Err("workflow_browser_key_invalid".into());
    }
    if input.submit.is_some() && input.action != BrowserOperation::Fill {
        return Err("workflow_browser_options_invalid".into());
    }
    if input.query.as_ref().is_some_and(|q| q.len() > 800)
        || input.offset.is_some_and(|v| {
            v > if input.action == BrowserOperation::Read {
                100_000_000
            } else {
                20000
            }
        })
        || input.limit.is_some_and(|v| v == 0 || v > 200)
        || input.max_chars.is_some_and(|v| v == 0 || v > 20000)
    {
        return Err("workflow_browser_scan_options_invalid".into());
    }
    if input
        .expected_tab_id
        .as_deref()
        .is_some_and(|id| id != BROWSER_WEBVIEW_LABEL)
    {
        return Err("workflow_browser_tab_changed".into());
    }
    if input
        .session_id
        .as_deref()
        .is_some_and(|id| uuid::Uuid::parse_str(id).is_err())
        || input.timeout_ms.is_some_and(|ms| ms == 0 || ms > 60000)
    {
        return Err("workflow_browser_options_invalid".into());
    }
    if input
        .selector
        .as_ref()
        .is_some_and(|value| value.len() > 4096 || value.chars().any(char::is_control))
        || input
            .value
            .as_ref()
            .is_some_and(|value| value.len() > 100_000 || value.contains('\0'))
    {
        return Err("workflow_browser_input_invalid".into());
    }
    if matches!(
        input.action,
        BrowserOperation::Click | BrowserOperation::Fill | BrowserOperation::Select
    ) && input
        .selector
        .as_ref()
        .is_none_or(|selector| selector.trim().is_empty())
    {
        return Err("workflow_browser_selector_required".into());
    }
    if matches!(
        input.action,
        BrowserOperation::Fill | BrowserOperation::Select
    ) && input.value.is_none()
    {
        return Err("workflow_browser_value_required".into());
    }
    if matches!(
        input.action,
        BrowserOperation::Navigate | BrowserOperation::Download
    ) && input
        .url
        .as_ref()
        .is_none_or(|value| value.trim().is_empty())
    {
        return Err("workflow_browser_url_required".into());
    }
    Ok(())
}
fn validate_hosts(hosts: Option<&[String]>, _automated: bool) -> Result<(), String> {
    // Accepted for older workflow payloads only; domain restrictions were explicitly removed.
    if let Some(hosts) = hosts {
        if hosts.len() > 30 || hosts.iter().any(|host| host.len() > 260) {
            return Err("workflow_browser_allowed_hosts_invalid".into());
        }
    }
    Ok(())
}
fn host_allowed(url: &tauri::Url, _hosts: Option<&[String]>) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }
    if !matches!(url.scheme(), "http" | "https" | "file")
        || (url.scheme() != "file" && url.host_str().is_none())
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return false;
    }
    true
}
pub(super) fn url(value: &str) -> Result<tauri::Url, String> {
    let value = value.trim();
    if value.is_empty() || value.chars().any(char::is_control) {
        return Err("workflow_browser_url_invalid".into());
    }
    let parsed = if std::path::Path::new(value).is_absolute() {
        tauri::Url::from_file_path(value).map_err(|_| "workflow_browser_url_invalid")?
    } else {
        tauri::Url::parse(value).map_err(|_| "workflow_browser_url_invalid")?
    };
    if !host_allowed(&parsed, None) {
        return Err("workflow_browser_url_invalid".into());
    }
    Ok(parsed)
}
fn check(app: &AppHandle, session: &Session, gate: &ExecutionLease) -> Result<(), String> {
    gate.check()?;
    if session.policy_violation.load(Ordering::Acquire) {
        return Err("workflow_browser_host_not_allowed".into());
    }
    session.scope.check(app)?;
    let current = sessions()
        .lock()
        .map_err(|_| "workflow_browser_registry_unavailable")?;
    if current.as_ref().is_none_or(|value| value.id != session.id) {
        return Err("workflow_browser_session_changed".into());
    }
    Ok(())
}
fn check_session(app: &AppHandle, session: &Session) -> Result<(), String> {
    let gate = session
        .gate
        .lock()
        .map_err(|_| "workflow_browser_gate_unavailable")?
        .clone()
        .ok_or("workflow_browser_gate_unavailable")?;
    check(app, session, &gate)
}
fn retire(app: &AppHandle, session: &Session) {
    let mut close = false;
    if let Ok(mut current) = sessions().lock() {
        if current.as_ref().is_some_and(|value| value.id == session.id) {
            *current = None;
            close = true;
        }
    }
    if close {
        if let Some(window) = app.get_webview(BROWSER_WEBVIEW_LABEL) {
            let _ = window.close();
        }
    }
}

/// Cleanup is owned by the original run snapshot and remains possible after its execution grant was revoked.
#[tauri::command]
pub async fn wf_browser_cleanup(
    app: AppHandle,
    window: crate::commands::CallerWebview,
    payload: WorkflowArtifactScope,
) -> Result<bool, String> {
    super::ensure_main_webview(&window)?;
    let current = sessions()
        .lock()
        .map_err(|_| "workflow_browser_registry_unavailable")?
        .clone();
    let Some(session) = current else {
        return Ok(false);
    };
    if session.scope != payload {
        return Err("workflow_browser_owned_by_another_run".into());
    }
    retire(&app, &session);
    tauri::async_runtime::spawn_blocking(move || {
        let deadline = Instant::now() + Duration::from_secs(3);
        while app.get_webview(BROWSER_WEBVIEW_LABEL).is_some() {
            if Instant::now() >= deadline {
                return Err("workflow_browser_cleanup_pending".into());
            }
            std::thread::sleep(Duration::from_millis(40));
        }
        Ok(true)
    })
    .await
    .map_err(|_| "workflow_browser_cleanup_failed")?
}

#[tauri::command]
pub async fn wf_browser_action(
    app: AppHandle,
    window: crate::commands::CallerWebview,
    payload: Guarded<WorkflowBrowserAction>,
) -> Result<WorkflowBrowserResult, BrowserCommandError> {
    let mut diagnostic = BrowserOperationDiagnostic::new(payload.action);
    browser_action_inner(app, window, payload, &mut diagnostic)
        .await
        .map_err(|code| diagnostic.failure(code))
}

async fn browser_action_inner(
    app: AppHandle,
    window: crate::commands::CallerWebview,
    payload: Guarded<WorkflowBrowserAction>,
    diagnostic: &mut BrowserOperationDiagnostic,
) -> Result<WorkflowBrowserResult, String> {
    super::ensure_main_webview(&window)?;
    let (_operation, _) = super::owned_processes::Operation::begin()?;
    validate(&payload.request)?;
    diagnostic.phase = "admission";
    super::research::check_scope_execution(&app, &payload.scope, &payload.execution)?;
    if capabilities()["available"] != true {
        return Err("workflow_browser_requires_windows_webview2".into());
    }
    if payload.execution.workflow_execution_id.is_none() {
        return Err("workflow_execution_identity_required".into());
    }
    let writing = !matches!(
        payload.action,
        BrowserOperation::Read
            | BrowserOperation::Scan
            | BrowserOperation::Wait
            | BrowserOperation::Screenshot
    );
    let gate = admit(&payload.execution, writing)?;
    let input = payload.request;
    input.scope.check(&app)?;
    let (session, new_session) = {
        let mut current = sessions()
            .lock()
            .map_err(|_| "workflow_browser_registry_unavailable")?;
        if current.as_ref().is_some_and(|session| {
            !session.busy.load(Ordering::Acquire)
                && app.get_webview(BROWSER_WEBVIEW_LABEL).is_none()
        }) {
            *current = None;
        }
        if let Some(session) = current.as_ref() {
            if session.scope != input.scope
                || session.automated != input.automated
                || input
                    .session_id
                    .as_ref()
                    .is_some_and(|id| id != &session.id)
            {
                return Err("workflow_browser_owned_by_another_run".into());
            }
            (session.clone(), false)
        } else {
            if input.action != BrowserOperation::Open || input.session_id.is_some() {
                return Err("workflow_browser_session_unavailable".into());
            }
            if app.get_webview(BROWSER_WEBVIEW_LABEL).is_some() {
                return Err("workflow_browser_window_already_in_use".into());
            }
            let session = Arc::new(Session {
                id: uuid::Uuid::new_v4().to_string(),
                scope: input.scope.clone(),
                busy: AtomicBool::new(false),
                allowed_hosts: None,
                automated: input.automated,
                gate: Mutex::new(None),
                policy_violation: AtomicBool::new(false),
                navigation: Mutex::new(NavigationTracker::default()),
                requests: Mutex::new(RequestTracker::default()),
                dialogs: Mutex::new(Vec::new()),
                accept_confirm: AtomicBool::new(false),
            });
            *current = Some(session.clone());
            (session, true)
        }
    };
    let _busy = lock_session(&session)?;
    diagnostic.session_id = Some(session.id.clone());
    *session
        .gate
        .lock()
        .map_err(|_| "workflow_browser_gate_unavailable")? = Some(gate.clone());
    let result = run(&app, &session, &gate, &input, diagnostic).await;
    if result.is_err()
        && retire_after_failed_action(
            input.action,
            diagnostic.outcome,
            check(&app, &session, &gate).is_ok(),
            new_session,
        )
    {
        retire(&app, &session);
    }
    result
}

async fn run(
    app: &AppHandle,
    session: &Arc<Session>,
    gate: &ExecutionLease,
    input: &WorkflowBrowserAction,
    diagnostic: &mut BrowserOperationDiagnostic,
) -> Result<WorkflowBrowserResult, String> {
    check(app, session, gate)?;
    // expectedUrl is the source-page precondition. Check it before navigation or any other mutation.
    if let Some(expected) = &input.expected_url {
        let source = app
            .get_webview(BROWSER_WEBVIEW_LABEL)
            .ok_or("workflow_browser_window_unavailable")?
            .url()
            .map_err(|_| "workflow_browser_url_unavailable")?;
        if source.as_str() != expected {
            return Err("workflow_browser_url_changed".into());
        }
    }
    if input.action == BrowserOperation::Close {
        diagnostic.phase = "operation";
        diagnostic.outcome = "unknown";
        retire(app, session);
        return Ok(WorkflowBrowserResult {
            ok: true,
            session_id: session.id.clone(),
            tab_id: BROWSER_WEBVIEW_LABEL,
            url: String::new(),
            data: json!({"closed":true}),
        });
    }
    // Dialogs belong to the operation that raised them.
    session
        .accept_confirm
        .store(input.accept_dialog == Some(true), Ordering::Release);
    if let Ok(mut dialogs) = session.dialogs.lock() {
        dialogs.clear();
    }
    let mut navigation_generation = None;
    // This run owns a child webview and uses its DOM cursor, never desktop input.
    // A missing/changed desktop monitor or overlay cannot block internal browsing.
    gate.check()?;
    if input.action == BrowserOperation::Open && app.get_webview(BROWSER_WEBVIEW_LABEL).is_none() {
        // Until the first navigation is dispatched below, only an empty webview exists. A failure
        // here stays in the admission phase, so the same address may be opened again.
        let target = input.url.as_deref().map(url).transpose()?.unwrap_or(
            tauri::Url::parse("about:blank").map_err(|_| "workflow_browser_url_invalid")?,
        );
        if !host_allowed(&target, session.allowed_hosts.as_deref()) {
            return Err("workflow_browser_host_not_allowed".into());
        }
        check(app, session, gate)?;
        let navigation_app = app.clone();
        let navigation_session = session.clone();
        let builder = tauri::webview::WebviewBuilder::new(
            BROWSER_WEBVIEW_LABEL,
            WebviewUrl::External(
                tauri::Url::parse("about:blank").map_err(|_| "workflow_browser_url_invalid")?,
            ),
        )
        .on_navigation(move |url| {
            if !host_allowed(url, navigation_session.allowed_hosts.as_deref()) {
                navigation_session
                    .policy_violation
                    .store(true, Ordering::Release);
                return false;
            }
            check_session(&navigation_app, &navigation_session).is_ok()
        })
        .on_new_window({
            let popup_app = app.clone();
            let popup_session = session.clone();
            move |target, _| {
                // Keep target=_blank links inside the owned internal surface.
                if host_allowed(&target, None) && check_session(&popup_app, &popup_session).is_ok()
                {
                    if let Some(view) = popup_app.get_webview(BROWSER_WEBVIEW_LABEL) {
                        let _ = view.navigate(target);
                    }
                }
                tauri::webview::NewWindowResponse::Deny
            }
        });
        let host_label = super::browser_panel::target_window_label(app, &session.scope.project_id);
        let host = app
            .get_window(&host_label)
            .ok_or("browser_panel_host_unavailable")?;
        let browser = host
            .add_child(
                builder,
                tauri::LogicalPosition::new(0.0, 0.0),
                tauri::LogicalSize::new(1.0, 1.0),
            )
            .map_err(|e| format!("workflow_browser_create_failed: {e}"))?;
        browser.hide().map_err(|e| e.to_string())?;
        super::browser_panel::apply(app, &browser, &session.scope.project_id)?;
        install_navigation_tracking(&browser, app.clone(), session.clone()).await?;
        check(app, session, gate)?;
        diagnostic.phase = "navigation_start";
        navigation_generation = Some(
            session
                .navigation
                .lock()
                .map_err(|_| "workflow_browser_navigation_unavailable")?
                .begin(target.as_str()),
        );
        diagnostic.navigation_generation = navigation_generation;
        diagnostic.outcome = "unknown";
        browser
            .navigate(target)
            .map_err(|_| "workflow_browser_navigation_failed")?;
    } else if matches!(
        input.action,
        BrowserOperation::Open | BrowserOperation::Navigate
    ) {
        if let Some(target) = input.url.as_deref() {
            diagnostic.phase = "navigation_start";
            check(app, session, gate)?;
            let target = url(target)?;
            if !host_allowed(&target, session.allowed_hosts.as_deref()) {
                return Err("workflow_browser_host_not_allowed".into());
            }
            navigation_generation = Some(
                session
                    .navigation
                    .lock()
                    .map_err(|_| "workflow_browser_navigation_unavailable")?
                    .begin(target.as_str()),
            );
            diagnostic.navigation_generation = navigation_generation;
            diagnostic.outcome = "unknown";
            app.get_webview(BROWSER_WEBVIEW_LABEL)
                .ok_or("workflow_browser_window_unavailable")?
                .navigate(target)
                .map_err(|_| "workflow_browser_navigation_failed")?;
        } else if input.action == BrowserOperation::Navigate {
            return Err("workflow_browser_url_required".into());
        }
    }
    let browser = app
        .get_webview(BROWSER_WEBVIEW_LABEL)
        .ok_or("workflow_browser_window_unavailable")?;
    let current_url = browser
        .url()
        .map_err(|_| "workflow_browser_url_unavailable")?
        .to_string();
    if !matches!(
        input.action,
        BrowserOperation::Open | BrowserOperation::Navigate
    ) && input
        .expected_url
        .as_ref()
        .is_some_and(|expected| expected != &current_url)
    {
        return Err("workflow_browser_url_changed".into());
    }
    let timeout = Duration::from_millis(input.timeout_ms.unwrap_or(15000));
    let mut data = match input.action {
        BrowserOperation::Open | BrowserOperation::Navigate => {
            let deadline = Instant::now() + timeout;
            let mut usable_since: Option<Instant> = None;
            let readiness = loop {
                check(app, session, gate)?;
                let (completed, committed) = if let Some(generation) = navigation_generation {
                    let tracker = session
                        .navigation
                        .lock()
                        .map_err(|_| "workflow_browser_navigation_unavailable")?;
                    diagnostic.phase = "navigation";
                    diagnostic.apply_navigation(&tracker, generation);
                    match tracker.state(generation)? {
                        NavigationState::Failed => {
                            return Err("workflow_browser_navigation_failed".into())
                        }
                        NavigationState::Superseded => {
                            return Err("workflow_browser_navigation_superseded".into())
                        }
                        NavigationState::Completed => (true, true),
                        NavigationState::Pending => {
                            (false, tracker.requested_committed(generation))
                        }
                    }
                } else {
                    (true, true)
                };
                diagnostic.phase = "readiness";
                let state = evaluate(&browser, json!({"expression":"({url:location.href,ready:document.readyState})","returnByValue":true}), app.clone(), session.clone(), gate.clone(), Duration::from_secs(2)).await;
                if let Err(code) = &state {
                    diagnostic.readiness_error(code);
                }
                if let Ok(state) = state {
                    let value = &state["result"]["value"];
                    let actual = browser
                        .url()
                        .map_err(|_| "workflow_browser_url_unavailable")?;
                    if navigation_document_ready(
                        completed,
                        input.url.as_deref(),
                        actual.as_str(),
                        value,
                    ) {
                        break "ready";
                    }
                    // A page whose last image, font or tracker never arrives is still usable
                    // once its document is parsed.
                    if navigation_document_usable(
                        committed,
                        input.url.as_deref(),
                        actual.as_str(),
                        value,
                    ) {
                        if usable_since.get_or_insert_with(Instant::now).elapsed()
                            >= USABLE_DOCUMENT_GRACE
                        {
                            break "interactive";
                        }
                    } else {
                        usable_since = None;
                    }
                }
                if Instant::now() >= deadline {
                    return Err("workflow_browser_navigation_timeout".into());
                }
                pause(50).await?;
            };
            // Pages keep building after they report ready; the observation that follows
            // should show the finished page.
            quiet(
                app,
                session,
                gate,
                &browser,
                Duration::from_millis(1200),
                REST,
            )
            .await?;
            json!({"opened":true,"readiness":readiness})
        }
        BrowserOperation::Download => {
            diagnostic.phase = "operation";
            diagnostic.outcome = "unknown";
            download::download(app, &browser, session, gate, input, timeout).await?
        }
        BrowserOperation::Screenshot => {
            diagnostic.phase = "operation";
            let raw = devtools(
                &browser,
                "Page.captureScreenshot",
                json!({"format":"png","captureBeyondViewport":false,"fromSurface":true}),
                app.clone(),
                session.clone(),
                gate.clone(),
                timeout,
            )
            .await?;
            let data = raw["data"]
                .as_str()
                .ok_or("workflow_browser_screenshot_invalid")?;
            if data.len() > MAX_ARTIFACT_BYTES * 2 {
                return Err("workflow_artifact_size_exceeded".into());
            }
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(data)
                .map_err(|_| "workflow_browser_screenshot_invalid")?;
            if browser
                .url()
                .map_err(|_| "workflow_browser_url_unavailable")?
                .as_str()
                != current_url
            {
                return Err("workflow_browser_url_changed".into());
            }
            serde_json::to_value(workflow_artifacts::store(
                app,
                &session.scope,
                &bytes,
                "image/png",
                input.name.as_deref().unwrap_or("browser.png"),
                &|| check(app, session, gate),
            )?)
            .map_err(|_| "workflow_artifact_invalid")?
        }
        action => {
            let action = match action {
                BrowserOperation::Click => "click",
                BrowserOperation::Fill => "fill",
                BrowserOperation::Select => "select",
                BrowserOperation::Press => "press",
                BrowserOperation::Wait => "wait",
                BrowserOperation::Read => "read",
                BrowserOperation::Scan => "scan",
                _ => return Err("workflow_browser_action_invalid".into()),
            };
            let effect = matches!(
                input.action,
                BrowserOperation::Click
                    | BrowserOperation::Fill
                    | BrowserOperation::Select
                    | BrowserOperation::Press
            );
            let mut params = json!({"action":action,"selector":input.selector,"value":input.value,"key":input.key,"submit":input.submit,"url":input.url,"expectedUrl":current_url,"timeoutMs":timeout.as_millis(),"maxChars":input.max_chars.unwrap_or(20000),"query":input.query,"offset":input.offset,"limit":input.limit,"showCursor":super::desktop_control::config()?.show_cursor});
            // Unbound reads inspect the owned current document, including native
            // error pages. Explicit source preconditions and all effects stay strict.
            params["observeCurrentDocument"] = json!(
                matches!(
                    input.action,
                    BrowserOperation::Scan | BrowserOperation::Read
                ) && input.expected_url.is_none()
            );
            if effect {
                diagnostic.phase = "dom_prepare";
                let started = Instant::now();
                loop {
                    check(app, session, gate)?;
                    let mut probe = params.clone();
                    probe["action"] = json!("prepare");
                    probe["operation"] = json!(action);
                    let prepared = dom_call(
                        &browser,
                        probe,
                        app.clone(),
                        session.clone(),
                        gate.clone(),
                        Duration::from_secs(2),
                    )
                    .await?;
                    if prepared["ok"] == true {
                        params["selector"] = prepared["ref"].clone();
                        params["prepared"] = json!(true);
                        break;
                    }
                    let code = prepared["code"]
                        .as_str()
                        .unwrap_or("workflow_browser_action_failed_outcome_unknown");
                    if prepare_patience(code, timeout, input.timeout_ms.is_some())
                        .is_none_or(|patience| started.elapsed() >= patience)
                    {
                        return Err(code.to_string());
                    }
                    pause(50).await?;
                }
            }
            let navigation_before = session
                .navigation
                .lock()
                .map(|tracker| (tracker.started_count, tracker.committed_count))
                .map_err(|_| "workflow_browser_navigation_unavailable")?;
            let requests_before = session
                .requests
                .lock()
                .map(|tracker| tracker.sequence)
                .unwrap_or(u64::MAX);
            // Admission is rechecked after waiting. The effect phase is never retried.
            check(app, session, gate)?;
            diagnostic.phase = if matches!(
                input.action,
                BrowserOperation::Scan | BrowserOperation::Read
            ) {
                "dom_observation"
            } else {
                "dom_effect"
            };
            if effect {
                diagnostic.outcome = "unknown";
            }
            let expression = format!(
                "{}\nluczorWorkflowBrowser({});",
                include_str!("workflow_browser_script.js"),
                params
            );
            let raw = evaluate(
                &browser,
                json!({"expression":expression,"returnByValue":true,"awaitPromise":true}),
                app.clone(),
                session.clone(),
                gate.clone(),
                timeout + Duration::from_millis(250),
            )
            .await?;
            if raw.get("exceptionDetails").is_some() {
                return Err("workflow_browser_action_failed_outcome_unknown".into());
            }
            let value = raw["result"]["value"].clone();
            if value["ok"] != true {
                return Err(value["code"]
                    .as_str()
                    .filter(|code| code.len() <= 100 && code.starts_with("browser_"))
                    .unwrap_or("workflow_browser_action_failed_outcome_unknown")
                    .to_string());
            }
            let mut value = value;
            if effect {
                // The action took place. What follows only waits for its result to show and
                // must not turn a confirmed action into a failure.
                value["settle"] = settle(
                    app,
                    session,
                    gate,
                    &browser,
                    navigation_before,
                    requests_before,
                    &current_url,
                    timeout.min(SETTLE_BUDGET),
                    if input.action == BrowserOperation::Fill {
                        TYPING_REST
                    } else {
                        REST
                    },
                )
                .await?;
            }
            value
        }
    };
    if let Ok(mut dialogs) = session.dialogs.lock() {
        if !dialogs.is_empty() {
            data["dialogs"] = Value::Array(std::mem::take(&mut *dialogs));
        }
    }
    check(app, session, gate)?;
    if matches!(
        input.action,
        BrowserOperation::Scan | BrowserOperation::Read
    ) && browser
        .url()
        .map_err(|_| "workflow_browser_url_unavailable")?
        .as_str()
        != current_url
    {
        return Err("workflow_browser_url_changed".into());
    }
    if input.action == BrowserOperation::Read {
        use sha2::{Digest, Sha256};
        if let Some(text) = data.get("text").and_then(Value::as_str) {
            let hash = format!("{:x}", Sha256::digest(text.as_bytes()));
            data["contentSha256"] = json!(hash);
        }
        data["retrievedAt"] = json!(std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| "research_clock_unavailable")?
            .as_millis() as u64);
    }
    let url = browser
        .url()
        .map_err(|_| "workflow_browser_url_unavailable")?
        .to_string();
    Ok(WorkflowBrowserResult {
        ok: true,
        session_id: session.id.clone(),
        tab_id: BROWSER_WEBVIEW_LABEL,
        url,
        data,
    })
}

/// A page counts as usable this long after its document was parsed, even if a resource hangs.
const USABLE_DOCUMENT_GRACE: Duration = Duration::from_millis(2500);
/// The longest wait for the result of a click, key press or form submission to show.
const SETTLE_BUDGET: Duration = Duration::from_secs(10);
/// The longest wait for a background request that the action set off. A page that keeps a
/// request open on purpose costs this much once per action.
const REQUEST_PATIENCE: Duration = Duration::from_secs(8);
/// A page counts as at rest once its content has not changed for this long.
const REST: Duration = Duration::from_millis(250);
/// Search fields usually wait 150 to 300 ms for further typing before they ask their server.
const TYPING_REST: Duration = Duration::from_millis(450);
/// Obstacles such as a banner over a button rarely go away by themselves.
const OBSTACLE_PATIENCE: Duration = Duration::from_millis(2500);
/// A target that is not on the page yet may still be rendered by the page's scripts.
const MISSING_PATIENCE: Duration = Duration::from_secs(5);

/// How long preparing an action keeps trying after this refusal; None ends it at once.
/// A caller that names a timeout decides for itself how long to wait.
fn prepare_patience(code: &str, timeout: Duration, explicit: bool) -> Option<Duration> {
    let default = match code {
        "browser_target_moving" | "browser_page_not_ready" => timeout,
        "browser_target_missing_or_ambiguous" => MISSING_PATIENCE,
        "browser_target_not_actionable"
        | "browser_target_covered"
        | "browser_target_hidden"
        | "browser_target_disabled"
        | "browser_target_readonly"
        | "browser_target_outside_viewport" => OBSTACLE_PATIENCE,
        _ => return None,
    };
    Some(if explicit {
        timeout
    } else {
        default.min(timeout)
    })
}

async fn pause(milliseconds: u64) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(Duration::from_millis(milliseconds))
    })
    .await
    .map_err(|_| "workflow_browser_task_failed".into())
}

/// Wait until the page stops changing its content. Only revoked authority is an error:
/// a page that navigates away meanwhile simply has nothing left to wait for.
async fn quiet(
    app: &AppHandle,
    session: &Arc<Session>,
    gate: &ExecutionLease,
    browser: &Webview,
    limit: Duration,
    rest: Duration,
) -> Result<(), String> {
    if let Ok(current) = browser.url() {
        let _ = dom_call(
            browser,
            json!({"action":"settle","expectedUrl":current.as_str(),"timeoutMs":limit.as_millis(),"quietMs":rest.as_millis()}),
            app.clone(),
            session.clone(),
            gate.clone(),
            limit + Duration::from_millis(500),
        )
        .await;
    }
    check(app, session, gate)
}

/// Wait for the answers to the background requests an action set off and for the page to show
/// them. An answer may trigger the next request, so this repeats a few times. Returns whether
/// an answer is still missing at the end.
async fn answered(
    app: &AppHandle,
    session: &Arc<Session>,
    gate: &ExecutionLease,
    browser: &Webview,
    navigations_before: u64,
    requests_before: u64,
    limit: Duration,
) -> Result<bool, String> {
    let deadline = Instant::now() + limit;
    let waiting = || {
        session
            .requests
            .lock()
            .is_ok_and(|tracker| tracker.waiting_since(requests_before))
    };
    for _ in 0..4 {
        if !waiting() {
            return Ok(false);
        }
        while waiting() {
            check(app, session, gate)?;
            // A real page change replaces the document and is awaited on its own.
            if session
                .navigation
                .lock()
                .is_ok_and(|tracker| tracker.started_count != navigations_before)
            {
                return Ok(false);
            }
            if Instant::now() >= deadline {
                return Ok(true);
            }
            pause(50).await?;
        }
        quiet(
            app,
            session,
            gate,
            browser,
            Duration::from_millis(1000),
            REST,
        )
        .await?;
    }
    // A page that asks its server all the time is not waiting for this action.
    Ok(false)
}

/// After an action, wait for what it set in motion: a background request has to be answered, a
/// navigation it started has to arrive and a page that keeps building has to come to rest. The observation that follows then shows the
/// result of the action instead of the page as it was before.
#[allow(clippy::too_many_arguments)]
async fn settle(
    app: &AppHandle,
    session: &Arc<Session>,
    gate: &ExecutionLease,
    browser: &Webview,
    before: (u64, u64),
    requests_before: u64,
    source_url: &str,
    budget: Duration,
    rest: Duration,
) -> Result<Value, String> {
    let deadline = Instant::now() + budget;
    quiet(
        app,
        session,
        gate,
        browser,
        budget.min(Duration::from_millis(1500)),
        rest,
    )
    .await?;
    let waiting = answered(
        app,
        session,
        gate,
        browser,
        before.0,
        requests_before,
        budget.min(REQUEST_PATIENCE),
    )
    .await?;
    let navigation = || {
        session
            .navigation
            .lock()
            .map(|tracker| {
                (
                    tracker.started_count != before.0,
                    tracker.committed_count != before.1,
                    tracker.in_flight.is_some(),
                )
            })
            .map_err(|_| "workflow_browser_navigation_unavailable".to_string())
    };
    let (started, _, _) = navigation()?;
    let moved = browser
        .url()
        .is_ok_and(|current| current.as_str() != source_url);
    if !started && !moved {
        return Ok(json!({"navigated":false,"waiting":waiting}));
    }
    let mut usable_since: Option<Instant> = None;
    let (arrived, loading) = loop {
        check(app, session, gate)?;
        let (_, committed, in_flight) = navigation()?;
        let state = evaluate(
            browser,
            json!({"expression":"({url:location.href,ready:document.readyState})","returnByValue":true}),
            app.clone(),
            session.clone(),
            gate.clone(),
            Duration::from_secs(2),
        )
        .await;
        check(app, session, gate)?;
        let mut usable = false;
        if let (Ok(state), Ok(actual)) = (state, browser.url()) {
            let value = &state["result"]["value"];
            if value["url"].as_str() == Some(actual.as_str()) {
                if !in_flight && value["ready"] == "complete" {
                    break (committed || moved, false);
                }
                usable = committed && value["ready"] != "loading";
            }
        }
        if usable {
            if usable_since.get_or_insert_with(Instant::now).elapsed() >= USABLE_DOCUMENT_GRACE {
                break (true, true);
            }
        } else {
            usable_since = None;
        }
        if Instant::now() >= deadline {
            break (committed, true);
        }
        pause(50).await?;
    };
    if arrived {
        quiet(
            app,
            session,
            gate,
            browser,
            Duration::from_millis(1000),
            REST,
        )
        .await?;
    }
    Ok(json!({"navigated":true,"arrived":arrived,"loading":loading,"waiting":waiting}))
}

#[path = "workflow_browser_download.rs"]
mod download;

async fn dom_call(
    browser: &Webview,
    params: Value,
    app: AppHandle,
    session: Arc<Session>,
    gate: ExecutionLease,
    timeout: Duration,
) -> Result<Value, String> {
    let expression = format!(
        "{}\nluczorWorkflowBrowser({});",
        include_str!("workflow_browser_script.js"),
        params
    );
    let raw = evaluate(
        browser,
        json!({"expression":expression,"returnByValue":true,"awaitPromise":true}),
        app,
        session,
        gate,
        timeout,
    )
    .await?;
    if raw.get("exceptionDetails").is_some() {
        return Err("workflow_browser_action_failed_outcome_unknown".into());
    }
    Ok(raw["result"]["value"].clone())
}

/// State and element refs cannot be overwritten by the visited page's JavaScript.
async fn evaluate(
    browser: &Webview,
    params: Value,
    app: AppHandle,
    session: Arc<Session>,
    gate: ExecutionLease,
    timeout: Duration,
) -> Result<Value, String> {
    #[cfg(windows)]
    let params = {
        let tree = devtools(
            browser,
            "Page.getFrameTree",
            json!({}),
            app.clone(),
            session.clone(),
            gate.clone(),
            timeout,
        )
        .await?;
        let frame = tree["frameTree"]["frame"]["id"]
            .as_str()
            .ok_or("workflow_browser_frame_unavailable")?;
        let world = devtools(browser, "Page.createIsolatedWorld", json!({"frameId":frame,"worldName":"luczor-native-automation","grantUniveralAccess":false}), app.clone(), session.clone(), gate.clone(), timeout).await?;
        let id = world["executionContextId"]
            .as_u64()
            .ok_or("workflow_browser_world_unavailable")?;
        let mut params = params;
        params["contextId"] = json!(id);
        params
    };
    devtools(
        browser,
        "Runtime.evaluate",
        params,
        app,
        session,
        gate,
        timeout,
    )
    .await
}

/// The first WebView2 start of a session can take several seconds on a busy machine, for example
/// while a local model is loading. The wait stays revocable through the session check.
#[cfg(windows)]
const BROWSER_START_TIMEOUT: Duration = Duration::from_secs(12);

/// Follow the start and end of the page's requests. Only their ID and kind are kept, never an
/// address or content, and the browser keeps no copy of the answers for this either.
#[cfg(windows)]
unsafe fn track_requests(
    webview: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2,
    session: &Arc<Session>,
) -> windows::core::Result<()> {
    for name in [
        "Network.requestWillBeSent",
        "Network.responseReceived",
        "Network.loadingFinished",
        "Network.loadingFailed",
    ] {
        let session = session.clone();
        let handler = webview2_com::DevToolsProtocolEventReceivedEventHandler::create(Box::new(
            move |_, args| {
                if let Some(args) = args {
                    let mut raw = windows::core::PWSTR::null();
                    args.ParameterObjectAsJson(&mut raw)?;
                    let text = webview2_com::take_pwstr(raw);
                    if let Ok(event) = serde_json::from_str::<Value>(&text) {
                        if let Ok(mut tracker) = session.requests.lock() {
                            tracker.event(name, &event);
                        }
                    }
                }
                Ok(())
            },
        ));
        let event = webview2_com::CoTaskMemPWSTR::from(name);
        let mut token = 0;
        webview
            .GetDevToolsProtocolEventReceiver(*event.as_ref().as_pcwstr())?
            .add_DevToolsProtocolEventReceived(&handler, &mut token)?;
    }
    let method = webview2_com::CoTaskMemPWSTR::from("Network.enable");
    let parameters = webview2_com::CoTaskMemPWSTR::from(
        r#"{"maxTotalBufferSize":0,"maxResourceBufferSize":0,"maxPostDataSize":0}"#,
    );
    webview.CallDevToolsProtocolMethod(
        *method.as_ref().as_pcwstr(),
        *parameters.as_ref().as_pcwstr(),
        &webview2_com::CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(()))),
    )
}

/// Track actual navigation completion; WebView security and IPC isolation remain unchanged.
#[cfg(windows)]
async fn install_navigation_tracking(
    window: &Webview,
    app: AppHandle,
    session: Arc<Session>,
) -> Result<(), String> {
    use windows::core::PWSTR;
    let (sender, receiver) = mpsc::sync_channel(1);
    let callback_app = app.clone();
    let callback_session = session.clone();
    window
        .with_webview(move |view| {
            let result = (|| {
                check_session(&callback_app, &callback_session)?;
                unsafe {
                    let webview = view
                        .controller()
                        .CoreWebView2()
                        .map_err(|_| "workflow_browser_host_boundary_unavailable")?;
                    let starting_session = callback_session.clone();
                    let starting = webview2_com::NavigationStartingEventHandler::create(Box::new(
                        move |_, args| {
                            if let Some(args) = args {
                                let mut id = 0;
                                let mut uri = PWSTR::null();
                                args.NavigationId(&mut id)?;
                                args.Uri(&mut uri)?;
                                let target = webview2_com::take_pwstr(uri);
                                if let Ok(mut tracker) = starting_session.navigation.lock() {
                                    tracker.started(id, &target);
                                }
                            }
                            Ok(())
                        },
                    ));
                    let completed_session = callback_session.clone();
                    let completed = webview2_com::NavigationCompletedEventHandler::create(
                        Box::new(move |_, args| {
                            if let Some(args) = args {
                                let mut id = 0;
                                let mut success = windows::core::BOOL::default();
                                let mut native_status = webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_WEB_ERROR_STATUS(0);
                                args.NavigationId(&mut id)?;
                                args.IsSuccess(&mut success)?;
                                let status = args.WebErrorStatus(&mut native_status).ok().map(|_| native_status.0);
                                if let Ok(mut tracker) = completed_session.navigation.lock() {
                                    tracker.finished_with_detail(id, success.as_bool(), status, Some("webview2"));
                                }
                            }
                            Ok(())
                        }),
                    );
                    let committed_session = callback_session.clone();
                    let committed = webview2_com::ContentLoadingEventHandler::create(Box::new(
                        move |_, args| {
                            if let Some(args) = args {
                                let mut id = 0;
                                args.NavigationId(&mut id)?;
                                if let Ok(mut tracker) = committed_session.navigation.lock() {
                                    tracker.committed(id);
                                }
                            }
                            Ok(())
                        },
                    ));
                    // A page dialog (alert, confirm, prompt, leave-page question) stops every
                    // script of the page until somebody answers it. Nobody watches this
                    // browser, so it is answered here and reported with the running action:
                    // a notice is acknowledged, leaving a page is allowed, a question is
                    // cancelled unless the action explicitly accepts it.
                    let dialog_session = callback_session.clone();
                    let dialog = webview2_com::ScriptDialogOpeningEventHandler::create(Box::new(
                        move |_, args| {
                            use webview2_com::Microsoft::Web::WebView2::Win32::{
                                COREWEBVIEW2_SCRIPT_DIALOG_KIND,
                                COREWEBVIEW2_SCRIPT_DIALOG_KIND_ALERT,
                                COREWEBVIEW2_SCRIPT_DIALOG_KIND_BEFOREUNLOAD,
                                COREWEBVIEW2_SCRIPT_DIALOG_KIND_CONFIRM,
                            };
                            if let Some(args) = args {
                                let mut kind = COREWEBVIEW2_SCRIPT_DIALOG_KIND(0);
                                let mut message = PWSTR::null();
                                args.Kind(&mut kind)?;
                                args.Message(&mut message)?;
                                let message = webview2_com::take_pwstr(message);
                                let (name, accept) = if kind
                                    == COREWEBVIEW2_SCRIPT_DIALOG_KIND_ALERT
                                {
                                    ("alert", true)
                                } else if kind == COREWEBVIEW2_SCRIPT_DIALOG_KIND_BEFOREUNLOAD {
                                    ("beforeunload", true)
                                } else if kind == COREWEBVIEW2_SCRIPT_DIALOG_KIND_CONFIRM {
                                    (
                                        "confirm",
                                        dialog_session.accept_confirm.load(Ordering::Acquire),
                                    )
                                } else {
                                    ("prompt", false)
                                };
                                if accept {
                                    args.Accept()?;
                                }
                                if let Ok(mut dialogs) = dialog_session.dialogs.lock() {
                                    if dialogs.len() < 5 {
                                        dialogs.push(dialog_record(name, &message, accept));
                                    }
                                }
                            }
                            Ok(())
                        },
                    ));
                    let mut starting_token = 0;
                    let mut completed_token = 0;
                    let mut committed_token = 0;
                    let mut dialog_token = 0;
                    webview
                        .add_NavigationStarting(&starting, &mut starting_token)
                        .map_err(|_| "workflow_browser_navigation_tracking_unavailable")?;
                    webview
                        .add_NavigationCompleted(&completed, &mut completed_token)
                        .map_err(|_| "workflow_browser_navigation_tracking_unavailable")?;
                    webview
                        .add_ContentLoading(&committed, &mut committed_token)
                        .map_err(|_| "workflow_browser_navigation_tracking_unavailable")?;
                    webview
                        .Settings()
                        .and_then(|settings| settings.SetAreDefaultScriptDialogsEnabled(false))
                        .and_then(|_| webview.add_ScriptDialogOpening(&dialog, &mut dialog_token))
                        .map_err(|_| "workflow_browser_dialog_handling_unavailable")?;
                    // Without these events the browser still works; it only looks earlier.
                    if let Err(error) = track_requests(&webview, &callback_session) {
                        eprintln!("workflow_browser_request_tracking_unavailable: {error}");
                    }
                }
                Ok(())
            })();
            let _ = sender.try_send(result);
        })
        .map_err(|_| "workflow_browser_host_boundary_unavailable")?;
    tauri::async_runtime::spawn_blocking(move || {
        let deadline = Instant::now() + BROWSER_START_TIMEOUT;
        loop {
            check_session(&app, &session)?;
            match receiver.recv_timeout(Duration::from_millis(40)) {
                Ok(result) => return result,
                Err(mpsc::RecvTimeoutError::Timeout) if Instant::now() < deadline => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    return Err("workflow_browser_start_timeout".into())
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err("workflow_browser_host_boundary_unavailable".into())
                }
            }
        }
    })
    .await
    .map_err(|_| "workflow_browser_task_failed")?
}
#[cfg(target_os = "linux")]
#[path = "workflow_browser_linux.rs"]
mod linux;
#[cfg(target_os = "linux")]
use linux::{devtools, install_navigation_tracking};
#[cfg(not(any(windows, target_os = "linux")))]
async fn install_navigation_tracking(
    _window: &Webview,
    _app: AppHandle,
    _session: Arc<Session>,
) -> Result<(), String> {
    Err("workflow_browser_host_boundary_unavailable".into())
}

pub(crate) fn capabilities() -> Value {
    #[cfg(windows)]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::GetAvailableCoreWebView2BrowserVersionString;
        let mut raw = windows::core::PWSTR::null();
        let version = unsafe {
            GetAvailableCoreWebView2BrowserVersionString(windows::core::PCWSTR::null(), &mut raw)
        }
        .ok()
        .map(|_| webview2_com::take_pwstr(raw))
        .filter(|value| !value.trim().is_empty() && value.len() < 200);
        json!({"available":version.is_some(),"backend":"webview2","version":version,"navigation":"all-http-https-and-local-files","domScan":true,"vision":"explicit-only"})
    }
    #[cfg(target_os = "linux")]
    {
        json!({"available":true,"backend":"webkitgtk","navigation":"all-http-https-and-local-files","domScan":true,"vision":"explicit-only","platformAcceptance":"requires-device-test"})
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        json!({"available":false,"backend":"unavailable","reason":"windows_webview2_required"})
    }
}

#[cfg(windows)]
async fn devtools(
    window: &Webview,
    method: &'static str,
    params: Value,
    app: AppHandle,
    session: Arc<Session>,
    gate: ExecutionLease,
    timeout: Duration,
) -> Result<Value, String> {
    let (sender, receiver) = mpsc::sync_channel(1);
    let before_app = app.clone();
    let before_session = session.clone();
    let before_gate = gate.clone();
    window
        .with_webview(move |view| {
            if let Err(error) = check(&before_app, &before_session, &before_gate) {
                let _ = sender.send(Err(error));
                return;
            }
            let completion = sender.clone();
            let handler = webview2_com::CallDevToolsProtocolMethodCompletedHandler::create(
                Box::new(move |result, text| {
                    let value = result
                        .map_err(|_| "workflow_browser_protocol_failed_outcome_unknown".into())
                        .and_then(|_| {
                            if text.len() > MAX_ARTIFACT_BYTES * 2 {
                                return Err("workflow_browser_output_exceeded".into());
                            }
                            serde_json::from_str::<Value>(&text)
                                .map_err(|_| "workflow_browser_protocol_invalid".into())
                        });
                    let _ = completion.try_send(value);
                    Ok(())
                }),
            );
            let method = webview2_com::CoTaskMemPWSTR::from(method);
            let serialized = params.to_string();
            let parameters = webview2_com::CoTaskMemPWSTR::from(serialized.as_str());
            let result = unsafe {
                view.controller().CoreWebView2().and_then(|webview| {
                    webview.CallDevToolsProtocolMethod(
                        *method.as_ref().as_pcwstr(),
                        *parameters.as_ref().as_pcwstr(),
                        &handler,
                    )
                })
            };
            if result.is_err() {
                let _ = sender.try_send(Err("workflow_browser_protocol_unavailable".into()));
            }
        })
        .map_err(|_| "workflow_browser_protocol_unavailable")?;
    tauri::async_runtime::spawn_blocking(move || {
        let deadline = Instant::now() + timeout;
        loop {
            check(&app, &session, &gate)?;
            match receiver.recv_timeout(Duration::from_millis(40)) {
                Ok(result) => {
                    check(&app, &session, &gate)?;
                    return result;
                }
                Err(mpsc::RecvTimeoutError::Timeout) if Instant::now() < deadline => {}
                _ => return Err("workflow_browser_timeout_outcome_unknown".into()),
            }
        }
    })
    .await
    .map_err(|_| "workflow_browser_task_failed")?
}
#[cfg(not(any(windows, target_os = "linux")))]
async fn devtools(
    _window: &Webview,
    _method: &'static str,
    _params: Value,
    _app: AppHandle,
    _session: Arc<Session>,
    _gate: ExecutionLease,
    _timeout: Duration,
) -> Result<Value, String> {
    Err("workflow_browser_requires_windows_webview2".into())
}

/// What the page asked and how it was answered. The text is page content for the model, cut
/// to a length that cannot flood its context.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn dialog_record(kind: &str, message: &str, accepted: bool) -> Value {
    let text: String = message.chars().take(300).collect();
    json!({
        "type": kind,
        "message": text,
        "answer": if accepted { "accepted" } else { "cancelled" },
    })
}

fn retire_after_failed_action(
    action: BrowserOperation,
    outcome: &str,
    authority_valid: bool,
    new_session: bool,
) -> bool {
    // A valid owner must be able to observe an existing page after a refused
    // open, or a newly created page after an unconfirmed open.
    // Revoked execution, scope changes and policy violations still close it.
    !authority_valid || (new_session && action == BrowserOperation::Open && outcome != "unknown")
}

fn navigation_document_ready(
    completed: bool,
    requested_url: Option<&str>,
    actual_url: &str,
    document: &Value,
) -> bool {
    completed
        && document["ready"] == "complete"
        && navigation_document_current(requested_url, actual_url, document)
}

/// The requested document is shown and parsed; resources may still be loading.
fn navigation_document_usable(
    committed: bool,
    requested_url: Option<&str>,
    actual_url: &str,
    document: &Value,
) -> bool {
    committed
        && matches!(document["ready"].as_str(), Some("interactive" | "complete"))
        && navigation_document_current(requested_url, actual_url, document)
}

fn navigation_document_current(
    requested_url: Option<&str>,
    actual_url: &str,
    document: &Value,
) -> bool {
    document["url"].as_str() == Some(actual_url)
        // A completed initial blank document cannot confirm an HTTP/file request.
        // Explicit blank navigation uses the same URL normalization as dispatch.
        && (actual_url != "about:blank"
            || requested_url.is_none_or(|target| {
                url(target).is_ok_and(|target| target.as_str() == "about:blank")
            }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn typed_actions_reject_script_injection_and_credential_urls() {
        assert!(url("javascript:alert(1)").is_err());
        assert!(url("https://user:password@example.com").is_err());
        assert!(url("https://example.com/path").is_ok());
        assert!(serde_json::from_str::<BrowserOperation>("\"evaluate\"").is_err());
    }
    #[test]
    fn session_busy_guard_serializes_actions_and_releases_on_drop() {
        let session = Arc::new(Session {
            id: "s".into(),
            scope: WorkflowArtifactScope {
                research_id: None,
                principal_id: "u".into(),
                project_id: "p".into(),
                expected_root_path: "root".into(),
                expected_workspace_updated_at: 1,
                run_id: uuid::Uuid::new_v4().to_string(),
            },
            busy: AtomicBool::new(false),
            allowed_hosts: None,
            automated: false,
            gate: Mutex::new(None),
            policy_violation: AtomicBool::new(false),
            navigation: Mutex::new(NavigationTracker::default()),
            requests: Mutex::new(RequestTracker::default()),
            dialogs: Mutex::new(Vec::new()),
            accept_confirm: AtomicBool::new(false),
        });
        let guard = lock_session(&session).unwrap();
        assert!(lock_session(&session).is_err());
        drop(guard);
        assert!(lock_session(&session).is_ok());
    }
    #[test]
    fn internal_navigation_accepts_all_domains_and_local_files() {
        assert!(validate_hosts(None, true).is_ok());
        assert!(validate_hosts(Some(&[]), true).is_ok());
        let legacy = vec!["previous.test".to_string()];
        for target in [
            "https://foreign.test/redirect",
            "http://localhost:8080/",
            "https://[::1]:443/",
            "file:///C:/my%20project/index.html",
            "file:///home/user/index.html",
            "about:blank",
        ] {
            assert!(host_allowed(&url(target).unwrap(), Some(&legacy)));
        }
        for target in [
            "javascript:alert(1)",
            "data:text/html,hello",
            "tauri://localhost",
            "https://user:pass@example.com",
        ] {
            assert!(url(target).is_err());
        }
    }

    #[test]
    fn failed_open_preserves_an_uncertain_owned_session_only_while_authority_remains_valid() {
        assert!(!retire_after_failed_action(
            BrowserOperation::Open,
            "unknown",
            true,
            true
        ));
        assert!(retire_after_failed_action(
            BrowserOperation::Open,
            "not_started",
            true,
            true
        ));
        for action in [
            BrowserOperation::Open,
            BrowserOperation::Navigate,
            BrowserOperation::Scan,
        ] {
            for outcome in ["not_started", "unknown"] {
                for new_session in [false, true] {
                    assert!(retire_after_failed_action(
                        action,
                        outcome,
                        false,
                        new_session
                    ));
                }
            }
        }
        assert!(!retire_after_failed_action(
            BrowserOperation::Navigate,
            "unknown",
            true,
            false
        ));
    }

    #[test]
    fn an_existing_owned_session_survives_a_later_open_precondition_failure() {
        assert!(!retire_after_failed_action(
            BrowserOperation::Open,
            "not_started",
            true,
            false,
        ));
    }

    #[test]
    fn explicitly_requested_blank_document_can_be_ready_after_its_navigation_completes() {
        let mut tracker = NavigationTracker::default();
        let generation = tracker.begin("about:blank");
        tracker.started(80, "about:blank");
        tracker.finished(80, true);
        for requested in ["about:blank", "  about:blank  ", "ABOUT:blank"] {
            assert!(
                navigation_document_ready(
                    tracker.state(generation).unwrap() == NavigationState::Completed,
                    Some(requested),
                    "about:blank",
                    &json!({"url":"about:blank","ready":"complete"}),
                ),
                "requested blank target: {requested}"
            );
        }
    }

    #[test]
    fn readiness_keeps_implicit_blank_and_completed_web_or_file_documents() {
        assert!(navigation_document_ready(
            true,
            None,
            "about:blank",
            &json!({"url":"about:blank","ready":"complete"})
        ));
        for (requested, actual) in [
            (
                "https://example.test/start",
                "https://example.test/redirected",
            ),
            ("file:///C:/probe/index.html", "file:///C:/probe/index.html"),
        ] {
            assert!(navigation_document_ready(
                true,
                Some(requested),
                actual,
                &json!({"url":actual,"ready":"complete"})
            ));
        }
    }

    #[test]
    fn blank_readiness_never_confirms_pending_navigation_or_another_document() {
        let mut tracker = NavigationTracker::default();
        let generation = tracker.begin("about:blank");
        tracker.finished(79, true);
        assert!(!navigation_document_ready(
            tracker.state(generation).unwrap() == NavigationState::Completed,
            Some("about:blank"),
            "about:blank",
            &json!({"url":"about:blank","ready":"complete"})
        ));
        for requested in ["https://example.test/new", "file:///C:/probe/index.html"] {
            assert!(!navigation_document_ready(
                true,
                Some(requested),
                "about:blank",
                &json!({"url":"about:blank","ready":"complete"})
            ));
        }
        assert!(!navigation_document_ready(
            true,
            Some("about:blank"),
            "about:blank",
            &json!({"url":"about:blank","ready":"loading"})
        ));
        assert!(!navigation_document_ready(
            true,
            Some("about:blank"),
            "about:blank",
            &json!({"url":"https://example.test/old","ready":"complete"})
        ));
    }

    #[test]
    fn readiness_requires_the_requested_navigation_id_not_an_old_complete_document() {
        let mut tracker = NavigationTracker::default();
        let generation = tracker.begin("https://example.com/new");
        tracker.started(40, "https://example.com/old");
        tracker.finished(40, true);
        assert_eq!(tracker.status(generation).unwrap(), None);
        tracker.started(41, "https://example.com/new");
        tracker.started(41, "https://example.com/redirected");
        tracker.finished(40, true);
        assert_eq!(tracker.status(generation).unwrap(), None);
        tracker.finished(41, true);
        assert_eq!(tracker.status(generation).unwrap(), Some(true));
        let reloaded = tracker.begin("https://example.com/new");
        tracker.finished(41, true);
        assert_eq!(tracker.status(reloaded).unwrap(), None);
        assert!(tracker.status(generation).is_err());
        tracker.started(42, "https://example.com/new");
        tracker.finished(42, false);
        assert_eq!(tracker.status(reloaded).unwrap(), Some(false));
    }

    #[test]
    fn a_superseding_navigation_cannot_confirm_the_requested_document() {
        let mut tracker = NavigationTracker::default();
        let generation = tracker.begin("https://example.com/new");
        tracker.started(50, "https://example.com/new");
        tracker.started(51, "https://example.com/unrequested");
        tracker.finished(51, true);
        tracker.finished(50, true);
        assert_eq!(tracker.status(generation).unwrap(), Some(false));
    }

    #[test]
    fn navigation_diagnostics_preserve_backend_failure_without_url_content() {
        let mut tracker = NavigationTracker::default();
        let generation = tracker.begin("https://example.test/private?token=secret");
        tracker.started(60, "https://example.test/private?token=secret");
        tracker.finished_with_detail(60, false, Some(12), Some("webview2"));
        tracker.finished_with_detail(59, true, None, None);
        assert_eq!(tracker.state(generation).unwrap(), NavigationState::Failed);
        let detail = tracker.failure_detail(generation).unwrap();
        assert_eq!(detail.backend_code, Some(12));
        assert_eq!(detail.backend_domain.as_deref(), Some("webview2"));
        let mut operation = BrowserOperationDiagnostic::new(BrowserOperation::Navigate);
        operation.phase = "navigation";
        operation.outcome = "unknown";
        operation.navigation_generation = Some(generation);
        operation.apply_navigation(&tracker, generation);
        let error = operation.failure("workflow_browser_navigation_failed".into());
        let serialized = serde_json::to_value(error).unwrap();
        assert_eq!(serialized["version"], 1);
        assert_eq!(serialized["backendCode"], 12);
        assert_eq!(serialized["navigationId"], 60);
        assert!(!serialized.to_string().contains("token"));
        assert!(!serialized.to_string().contains("example.test"));
    }

    #[test]
    fn superseded_and_old_navigation_cannot_be_reported_as_completed() {
        let mut tracker = NavigationTracker::default();
        let generation = tracker.begin("http://example.test/a");
        tracker.started(70, "http://example.test/a");
        tracker.started(71, "http://example.test/b");
        tracker.finished_with_detail(70, true, None, None);
        assert_eq!(
            tracker.state(generation).unwrap(),
            NavigationState::Superseded
        );
        let next = tracker.begin("http://example.test/c");
        tracker.finished_with_detail(70, false, Some(12), Some("webview2"));
        assert_eq!(tracker.state(next).unwrap(), NavigationState::Pending);
        assert!(tracker.failure_detail(generation).is_none());
    }

    #[test]
    fn browser_failure_preserves_legacy_authority_errors_and_bounds_readiness_detail() {
        let mut operation = BrowserOperationDiagnostic::new(BrowserOperation::Open);
        operation.phase = "readiness";
        operation.outcome = "unknown";
        operation.readiness_error("workflow_browser_protocol_unavailable");
        operation.readiness_error("https://secret.test/?token=hidden");
        let failure =
            serde_json::to_value(operation.failure("workflow_browser_navigation_timeout".into()))
                .unwrap();
        assert_eq!(
            failure["lastReadinessCode"],
            "workflow_browser_protocol_unavailable"
        );
        assert_eq!(failure["phase"], "readiness");
        assert_eq!(failure["outcome"], "unknown");
        let authority = operation.failure("Execution revoked".into());
        assert_eq!(
            serde_json::to_value(authority).unwrap(),
            "Execution revoked"
        );
    }

    fn browser_action(fields: Value) -> WorkflowBrowserAction {
        let mut value = json!({
            "scope": {
                "principalId": "u",
                "projectId": "p",
                "expectedRootPath": "root",
                "expectedWorkspaceUpdatedAt": 1,
                "runId": uuid::Uuid::new_v4().to_string(),
            },
        });
        for (key, item) in fields.as_object().unwrap() {
            value[key] = item.clone();
        }
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn a_key_press_takes_only_named_keys_and_never_free_text() {
        for key in PRESS_KEYS {
            assert!(validate(&browser_action(json!({"action":"press","key":key}))).is_ok());
        }
        assert!(validate(&browser_action(
            json!({"action":"press","key":"Enter","selector":"ref:a_1"})
        ))
        .is_ok());
        for key in ["a", "enter", "F13", "Control+A", "", "Enter\n"] {
            assert_eq!(
                validate(&browser_action(json!({"action":"press","key":key}))).unwrap_err(),
                "workflow_browser_key_invalid"
            );
        }
        assert_eq!(
            validate(&browser_action(json!({"action":"press"}))).unwrap_err(),
            "workflow_browser_key_invalid"
        );
        // A key belongs to a key press only; other actions cannot smuggle one in.
        assert_eq!(
            validate(&browser_action(
                json!({"action":"click","selector":"ref:a_1","key":"Enter"})
            ))
            .unwrap_err(),
            "workflow_browser_key_invalid"
        );
        assert!(validate(&browser_action(
            json!({"action":"fill","selector":"ref:a_1","value":"x","submit":true})
        ))
        .is_ok());
        assert_eq!(
            validate(&browser_action(
                json!({"action":"click","selector":"ref:a_1","submit":true})
            ))
            .unwrap_err(),
            "workflow_browser_options_invalid"
        );
        assert!(serde_json::from_value::<WorkflowBrowserAction>(
            json!({"scope":{},"action":"press","key":"Enter","text":"typed"})
        )
        .is_err());
    }

    #[test]
    fn preparing_an_action_waits_only_as_long_as_waiting_can_help() {
        let default = Duration::from_millis(15000);
        // A target that still moves or a page that still loads gets the whole time.
        for code in ["browser_target_moving", "browser_page_not_ready"] {
            assert_eq!(prepare_patience(code, default, false), Some(default));
        }
        // A banner over a button or a switched-off control rarely changes by itself.
        for code in [
            "browser_target_covered",
            "browser_target_hidden",
            "browser_target_disabled",
            "browser_target_readonly",
            "browser_target_outside_viewport",
            "browser_target_not_actionable",
        ] {
            assert_eq!(
                prepare_patience(code, default, false),
                Some(OBSTACLE_PATIENCE)
            );
            // A caller that names a timeout decides for itself.
            assert_eq!(
                prepare_patience(code, Duration::from_secs(30), true),
                Some(Duration::from_secs(30))
            );
            assert_eq!(
                prepare_patience(code, Duration::from_millis(400), false),
                Some(Duration::from_millis(400))
            );
        }
        assert_eq!(
            prepare_patience("browser_target_missing_or_ambiguous", default, false),
            Some(MISSING_PATIENCE)
        );
        // Everything else cannot be waited away.
        for code in [
            "browser_ref_stale",
            "browser_target_ambiguous",
            "browser_url_changed",
            "browser_key_unsupported",
            "workflow_browser_action_failed_outcome_unknown",
        ] {
            assert_eq!(prepare_patience(code, default, true), None);
        }
    }

    #[test]
    fn a_parsed_page_is_usable_before_its_last_resource_arrives() {
        let url = "https://example.com/page";
        let document = |ready: &str| json!({"url":url,"ready":ready});
        // Only the document of the requested navigation counts, never the one shown before.
        assert!(!navigation_document_usable(
            false,
            Some(url),
            url,
            &document("interactive")
        ));
        assert!(!navigation_document_usable(
            true,
            Some(url),
            url,
            &document("loading")
        ));
        assert!(navigation_document_usable(
            true,
            Some(url),
            url,
            &document("interactive")
        ));
        assert!(navigation_document_usable(
            true,
            Some(url),
            url,
            &document("complete")
        ));
        assert!(!navigation_document_usable(
            true,
            Some(url),
            "https://example.com/other",
            &document("interactive")
        ));
        assert!(!navigation_document_usable(
            true,
            Some(url),
            "about:blank",
            &json!({"url":"about:blank","ready":"interactive"})
        ));
        // Complete readiness still needs the finished navigation.
        assert!(!navigation_document_ready(
            false,
            Some(url),
            url,
            &document("complete")
        ));
    }

    #[test]
    fn every_navigation_is_counted_so_an_action_can_wait_for_the_one_it_started() {
        let mut tracker = NavigationTracker::default();
        let generation = tracker.begin("https://example.com/a");
        tracker.started(1, "https://example.com/a");
        assert!(!tracker.requested_committed(generation));
        tracker.committed(1);
        assert!(tracker.requested_committed(generation));
        tracker.finished(1, true);
        assert_eq!(
            (
                tracker.started_count,
                tracker.committed_count,
                tracker.in_flight
            ),
            (1, 1, None)
        );
        // A link click starts a navigation nobody requested through the tracker.
        tracker.started(2, "https://example.com/b");
        assert_eq!((tracker.started_count, tracker.in_flight), (2, Some(2)));
        // The commit of another navigation never confirms the requested document.
        let next = tracker.begin("https://example.com/c");
        tracker.committed(2);
        assert!(!tracker.requested_committed(next));
        assert!(!tracker.requested_committed(generation));
        assert_eq!(tracker.committed_count, 2);
        // A navigation that is replaced ends without clearing the one in flight.
        tracker.started(3, "https://example.com/c");
        tracker.finished(2, false);
        assert_eq!(tracker.in_flight, Some(3));
        tracker.finished(3, true);
        assert_eq!(tracker.in_flight, None);
    }

    #[test]
    fn only_script_requests_begun_after_an_action_are_waited_for() {
        let mut tracker = RequestTracker::default();
        let begin = |id: &str, kind: &str| json!({"requestId":id,"type":kind});
        // A request from before the action, for example a long poll, never delays it.
        tracker.event("Network.requestWillBeSent", &begin("poll", "XHR"));
        let before = tracker.sequence;
        tracker.event("Network.requestWillBeSent", &begin("image", "Image"));
        assert!(!tracker.waiting_since(before));
        tracker.event("Network.requestWillBeSent", &begin("click", "Fetch"));
        // A redirect repeats the ID.
        tracker.event("Network.requestWillBeSent", &begin("click", "Fetch"));
        assert!(tracker.waiting_since(before));
        tracker.event(
            "Network.responseReceived",
            &json!({"requestId":"click","response":{"mimeType":"application/json"}}),
        );
        assert!(tracker.waiting_since(before), "the body is still arriving");
        tracker.event("Network.loadingFinished", &json!({"requestId":"click"}));
        assert!(!tracker.waiting_since(before));
        tracker.event("Network.requestWillBeSent", &begin("stream", "Fetch"));
        tracker.event(
            "Network.responseReceived",
            &json!({"requestId":"stream","response":{"mimeType":"text/event-stream"}}),
        );
        assert!(!tracker.waiting_since(before));
        tracker.event("Network.requestWillBeSent", &begin("broken", "Fetch"));
        tracker.event("Network.loadingFailed", &json!({"requestId":"broken"}));
        assert!(!tracker.waiting_since(before));
        assert_eq!(tracker.pending.len(), 1);
    }

    #[test]
    fn a_page_dialog_is_reported_with_bounded_text() {
        assert_eq!(
            dialog_record("confirm", "Wirklich löschen?", false),
            json!({"type":"confirm","message":"Wirklich löschen?","answer":"cancelled"})
        );
        let long = dialog_record("alert", &"ä".repeat(5000), true);
        assert_eq!(long["answer"], "accepted");
        assert_eq!(long["message"].as_str().unwrap().chars().count(), 300);
    }
}
