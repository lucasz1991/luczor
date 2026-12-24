//! Opt-in proof against one window that the probe creates itself. No other program is started,
//! read, focused or closed, and the user's pointer and focus must stay where they are.
use super::{desktop_accessibility as ui, desktop_control as control, desktop_windows as windows};
use super::{execution, system, system_shell, CallerWebview};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use windows_sys::Win32::{Foundation::HWND, UI::WindowsAndMessaging::*};

pub(super) fn caller(app: &AppHandle) -> CallerWebview {
    let webview = app.get_webview("main").unwrap();
    CallerWebview {
        window: webview.window(),
        webview,
    }
}
fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

struct Fixture {
    window: u64,
    edit: u64,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}
impl Fixture {
    fn create(x: i32, y: i32) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let stopping = stop.clone();
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let thread = std::thread::spawn(move || unsafe {
            let null = std::ptr::null_mut;
            let root = CreateWindowExW(
                WS_EX_NOACTIVATE,
                wide("STATIC").as_ptr(),
                wide("Luczor control test").as_ptr(),
                WS_OVERLAPPEDWINDOW,
                x,
                y,
                460,
                330,
                null(),
                null(),
                null(),
                std::ptr::null(),
            );
            assert!(!root.is_null());
            let child = |class: &str, text: &str, style: u32, top: i32, height: i32| {
                CreateWindowExW(
                    0,
                    wide(class).as_ptr(),
                    wide(text).as_ptr(),
                    WS_CHILD | WS_VISIBLE | style,
                    20,
                    top,
                    380,
                    height,
                    root,
                    null(),
                    null(),
                    std::ptr::null(),
                )
            };
            let edit = child("EDIT", "", 0, 10, 26);
            child("EDIT", "geheim", ES_PASSWORD as u32, 45, 26);
            child("BUTTON", "Option", BS_AUTOCHECKBOX as u32, 80, 26);
            let disabled = child("BUTTON", "Gesperrt", 0, 115, 26);
            windows_sys::Win32::UI::Input::KeyboardAndMouse::EnableWindow(disabled, 0);
            let list = child("LISTBOX", "Liste", WS_BORDER, 150, 90);
            for item in ["Alpha", "Beta", "Gamma"] {
                SendMessageW(list, LB_ADDSTRING, 0, wide(item).as_ptr() as isize);
            }
            ShowWindow(root, SW_SHOWNOACTIVATE);
            let _ = sender.send((root as usize as u64, edit as usize as u64));
            while !stopping.load(Ordering::SeqCst) {
                let mut message = std::mem::zeroed();
                while PeekMessageW(&mut message, null(), 0, 0, PM_REMOVE) != 0 {
                    TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
                std::thread::sleep(Duration::from_millis(2));
            }
            if IsWindow(root) != 0 {
                DestroyWindow(root);
            }
        });
        let (window, edit) = receiver.recv_timeout(Duration::from_secs(3)).unwrap();
        Self {
            window,
            edit,
            stop,
            thread: Some(thread),
        }
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

pub(super) struct Probe<'a> {
    pub(super) app: &'a AppHandle,
    pub(super) execution: Value,
}
impl Probe<'_> {
    pub(super) fn payload<T: serde::de::DeserializeOwned>(&self, mut fields: Value) -> T {
        fields["execution"] = self.execution.clone();
        serde_json::from_value(fields).unwrap()
    }
    pub(super) async fn window(&self, mut fields: Value, id: u64) -> Result<Value, String> {
        fields["windowId"] = json!(id);
        windows::desktop_window_control(caller(self.app), self.payload(fields)).await
    }
    pub(super) async fn read(&self, id: u64, query: &str) -> Result<Value, String> {
        let fields = json!({"windowId": id, "query": query});
        ui::desktop_accessibility_observe(caller(self.app), self.payload(fields)).await
    }
    pub(super) async fn act(
        &self,
        seen: &Value,
        reference: &Value,
        action: &str,
        value: Option<&str>,
    ) -> Result<Value, String> {
        let mut fields =
            json!({"observationId": seen["observationId"], "nodeId": reference, "action": action});
        if let Some(value) = value {
            fields["value"] = json!(value);
        }
        ui::desktop_accessibility_action(caller(self.app), self.payload(fields)).await
    }
    async fn shell(&self, command: &str, seconds: u64) -> Result<Value, String> {
        let fields = json!({"command": command, "timeoutSeconds": seconds});
        system_shell::system_shell_run(caller(self.app), self.payload(fields)).await
    }
}

fn node<'a>(seen: &'a Value, role: &str, name: &str) -> &'a Value {
    seen["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|node| node["role"] == role && (name.is_empty() || node["name"] == name))
        .unwrap_or_else(|| panic!("{role} {name} missing: {seen}"))
}

async fn controls(probe: &Probe<'_>, fixture: &Fixture) -> Result<(), String> {
    let before = Instant::now();
    let seen = probe.read(fixture.window, "").await?;
    println!(
        "UI_READ: {} controls in {:?}",
        seen["nodes"].as_array().unwrap().len(),
        before.elapsed()
    );
    assert!(
        !seen.to_string().contains("geheim"),
        "password text must never be returned"
    );
    let edit = seen["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|node| node["role"] == "edit" && node["password"].is_null())
        .expect("plain text field")
        .clone();
    let before = Instant::now();
    let done = probe
        .act(&seen, &edit["ref"], "set_text", Some("Grüße 42 ✓"))
        .await?;
    println!("UI_ACTION: set_text in {:?}", before.elapsed());
    assert_eq!(done["element"]["value"], "Grüße 42 ✓", "{done}");
    let mut buffer = [0u16; 64];
    let length =
        unsafe { GetWindowTextW(fixture.edit as usize as HWND, buffer.as_mut_ptr(), 64) } as usize;
    assert_eq!(String::from_utf16_lossy(&buffer[..length]), "Grüße 42 ✓");
    // Several actions may follow one observation, each against a freshly verified control.
    let option = &node(&seen, "checkbox", "Option")["ref"];
    let on = probe.act(&seen, option, "toggle", None).await?;
    assert_eq!(on["element"]["state"], "on", "{on}");
    let chosen = probe
        .act(
            &seen,
            &node(&seen, "listitem", "Beta")["ref"],
            "select",
            None,
        )
        .await?;
    assert_eq!(chosen["element"]["state"], "selected", "{chosen}");
    let blocked = probe
        .act(
            &seen,
            &node(&seen, "button", "Gesperrt")["ref"],
            "invoke",
            None,
        )
        .await;
    assert_eq!(
        blocked.unwrap_err(),
        "desktop_accessibility_target_disabled"
    );
    let unknown = probe.act(&seen, &json!("e999"), "invoke", None).await;
    assert_eq!(
        unknown.unwrap_err(),
        "desktop_accessibility_node_not_observed"
    );
    let focus = probe.act(&seen, &edit["ref"], "focus", None).await;
    assert_eq!(
        focus.unwrap_err(),
        "desktop_control_isolated_focus_not_supported"
    );
    let found = probe.read(fixture.window, "listitem gam").await?;
    assert_eq!(found["nodes"].as_array().unwrap().len(), 1, "{found}");
    println!("UI_OK: text, checkbox and list operated and verified; password hidden; disabled control refused");
    Ok(())
}

async fn placement(probe: &Probe<'_>, fixture: &Fixture) -> Result<(), String> {
    let id = fixture.window;
    let down = probe.window(json!({"action": "minimize"}), id).await?;
    assert_eq!(down["minimized"], true, "{down}");
    assert!(probe.read(id, "").await.is_err());
    let up = probe.window(json!({"action": "restore"}), id).await?;
    assert_eq!(up["minimized"], false, "{up}");
    let moved = probe
        .window(
            json!({"action": "move", "x": -99999, "y": 99999, "width": 500, "height": 340}),
            id,
        )
        .await?;
    assert_eq!(
        moved["onControlMonitor"], true,
        "a window never leaves the monitor: {moved}"
    );
    let filled = probe.window(json!({"action": "maximize"}), id).await?;
    assert_eq!(filled["onControlMonitor"], true, "{filled}");
    let focus = probe.window(json!({"action": "focus"}), id).await;
    assert_eq!(
        focus.unwrap_err(),
        "desktop_control_isolated_focus_not_supported"
    );
    let closed = probe.window(json!({"action": "close"}), id).await?;
    assert_eq!(closed["closed"], true, "{closed}");
    assert!(probe
        .window(json!({"action": "restore"}), id)
        .await
        .is_err());
    println!("WINDOW_OK: minimize, restore, move, fill and close verified on the probe window");
    Ok(())
}

async fn terminal(probe: &Probe<'_>, session: &str) -> Result<(), String> {
    let output = probe.shell("(Get-Location).Path; 'Größe'", 20).await?;
    assert_eq!(output["ok"], true, "{output}");
    assert!(output["stdout"].as_str().unwrap().contains("Größe"));
    // Not-Aus has to end a running command, not only refuse the next one.
    let app = probe.app.clone();
    let stop = json!({"sessionId": session, "generation": 2, "mode": "act", "killSwitch": true});
    let started = Instant::now();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(1_500));
        tauri::async_runtime::block_on(execution::execution_gate_update(
            caller(&app),
            serde_json::from_value(stop).unwrap(),
        ))
        .unwrap();
    });
    assert!(probe.shell("Start-Sleep -Seconds 30", 60).await.is_err());
    assert!(started.elapsed() < Duration::from_secs(6));
    assert!(probe.shell("'nie'", 5).await.is_err());
    println!("TERMINAL_OK: output, Unicode, Not-Aus stops the running command");
    Ok(())
}

async fn run(app: &AppHandle) -> Result<(), String> {
    let session = uuid::Uuid::new_v4().to_string();
    let policy = json!({"sessionId": session, "generation": 1, "mode": "act", "killSwitch": false});
    execution::execution_gate_update(caller(app), serde_json::from_value(policy).unwrap()).await?;
    let probe = Probe {
        app,
        execution: json!({"sessionId": session, "generation": 1}),
    };
    let displays = control::monitors()?;
    let monitor = displays
        .iter()
        .find(|monitor| monitor.primary)
        .ok_or("no primary monitor")?;
    let config = control::DesktopControlConfig {
        monitor: Some(control::MonitorSelection {
            id: monitor.id,
            name: monitor.name.clone(),
            stable_id: None,
        }),
        ..control::config()?
    };
    let saved = control::desktop_control_save(caller(app), app.clone(), config)?;
    let selection = saved.monitor.clone().unwrap();
    assert!(
        selection.stable_id.is_some(),
        "Windows must report the hardware identity"
    );
    // The state after a restart: same hardware, different handle and name.
    let restarted = control::DesktopControlConfig {
        monitor: Some(control::MonitorSelection {
            id: 1,
            name: "alt".into(),
            ..selection
        }),
        ..saved
    };
    let index = control::bound_monitor_index(&restarted, &displays)?;
    assert_eq!(displays[index].id, monitor.id);
    println!("MONITOR_OK: the selection survives a changed handle and name");
    let before = Instant::now();
    let count = system::list_windows(caller(app)).await?.len();
    println!("WINDOWS: {count} listed in {:?}", before.elapsed());
    let missing: Value = windows::desktop_app_open(
        caller(app),
        probe.payload(json!({"name": "gibt-es-nicht-luczor"})),
    )
    .await?;
    assert_eq!(missing["code"], "desktop_app_not_found");
    let catalog = tauri::async_runtime::spawn_blocking(|| {
        let _apartment = super::desktop_uia::Apartment::enter(
            ::windows::Win32::System::Com::COINIT_APARTMENTTHREADED,
        );
        windows::native::installed()
    })
    .await
    .unwrap()?;
    assert!(catalog.len() > 10, "start menu catalog is empty");
    println!("CATALOG_OK: {} startable programs found", catalog.len());
    let fixture = Fixture::create(monitor.x + 60, monitor.y + 60);
    let foreground = unsafe { GetForegroundWindow() } as usize;
    controls(&probe, &fixture).await?;
    placement(&probe, &fixture).await?;
    assert_ne!(
        unsafe { GetForegroundWindow() } as usize as u64,
        fixture.window,
        "the probe window must never take the focus"
    );
    println!(
        "FOCUS: user window unchanged={}",
        unsafe { GetForegroundWindow() } as usize == foreground
    );
    terminal(&probe, &session).await
}

/// A hidden application with its own identity, so that the user's settings are never touched.
pub(super) fn harness<F, R>(seconds: u64, run: F)
where
    F: FnOnce(AppHandle) -> R + Send + 'static,
    R: std::future::Future<Output = Result<(), String>> + Send,
{
    let id = uuid::Uuid::new_v4().simple().to_string();
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = format!("de.luczor.controlprobe.{id}");
    context.config_mut().app.windows.clear();
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    let app = tauri::Builder::default()
        .plugin(control::feedback_plugin())
        .any_thread()
        .setup(move |app| {
            control::initialize(app.handle());
            tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::External("about:blank".parse().unwrap()),
            )
            .visible(false)
            .build()?;
            let app = app.handle().clone();
            let watchdog = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(seconds));
                watchdog.exit(2);
            });
            tauri::async_runtime::spawn(async move {
                let _ = sender.send(run(app.clone()).await);
                app.exit(0);
            });
            Ok(())
        })
        .build(context)
        .unwrap();
    // `run` would end the process here and hide the result.
    app.run_return(|_, _| {});
    receiver
        .recv_timeout(Duration::from_secs(2))
        .expect("native probe deadline")
        .expect("native desktop contract");
}

#[test]
#[ignore = "Creates one own window and a temporary overlay on this desktop; run explicitly"]
fn native_desktop_uia_smoke() {
    harness(60, |app| async move { run(&app).await });
    println!("NATIVE_DESKTOP_UIA_OK");
}
