//! Device-local display boundary. Input mode never changes implicitly after a failed action.
use super::desktop_target::WindowTarget;
use super::system::MonitorInfo;
use serde::{Deserialize, Serialize};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};

static CONFIG: OnceLock<Mutex<DesktopControlConfig>> = OnceLock::new();
static APP: OnceLock<AppHandle> = OnceLock::new();

pub fn feedback_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    super::desktop_control_overlay::plugin()
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum InputMode {
    #[default]
    Isolated,
    Shared,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MonitorSelection {
    /// Native handle. Windows assigns a new one after every restart or display change.
    pub id: u32,
    pub name: String,
    /// Hardware identity of this display on this connector. Always read natively, never guessed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stable_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopControlConfig {
    pub revision: u64,
    pub monitor: Option<MonitorSelection>,
    pub input_mode: InputMode,
    pub prefer_internal_browser: bool,
    pub show_cursor: bool,
}

impl Default for DesktopControlConfig {
    fn default() -> Self {
        Self {
            revision: 1,
            monitor: None,
            input_mode: InputMode::Isolated,
            prefer_internal_browser: true,
            show_cursor: true,
        }
    }
}

pub fn initialize(app: &AppHandle) {
    let _ = APP.set(app.clone());
    let config = config_path(app)
        .ok()
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice::<DesktopControlConfig>(&bytes).ok())
        .filter(|config| config.revision > 0 && config.revision < 9_007_199_254_740_991)
        .unwrap_or_default();
    CONFIG.get_or_init(|| Mutex::new(config));
}

fn config_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|path| path.join("desktop-control.json"))
        .map_err(|_| "desktop_control_storage_unavailable".into())
}

pub fn config() -> Result<DesktopControlConfig, String> {
    CONFIG
        .get_or_init(|| Mutex::new(DesktopControlConfig::default()))
        .lock()
        .map(|value| value.clone())
        .map_err(|_| "desktop_control_config_unavailable".into())
}

pub fn isolated() -> bool {
    config().map_or(true, |config| config.input_mode == InputMode::Isolated)
}

pub fn stop_feedback() {
    if let Some(app) = APP.get() {
        super::desktop_control_overlay::hide(app);
    }
}

pub fn monitors() -> Result<Vec<MonitorInfo>, String> {
    xcap::Monitor::all()
        .map_err(|_| "desktop_control_monitors_unavailable")?
        .iter()
        .map(|monitor| {
            super::system::monitor_info(monitor)
                .map_err(|_| "desktop_control_monitors_unavailable".into())
        })
        .collect()
}

pub(super) fn bound_monitor_index(
    config: &DesktopControlConfig,
    monitors: &[MonitorInfo],
) -> Result<usize, &'static str> {
    let identities: Vec<_> = monitors
        .iter()
        .map(|monitor| stable_id(&monitor.name))
        .collect();
    match_monitor(config, monitors, &identities)
}

fn match_monitor(
    config: &DesktopControlConfig,
    monitors: &[MonitorInfo],
    identities: &[Option<String>],
) -> Result<usize, &'static str> {
    let selection = config
        .monitor
        .as_ref()
        .ok_or("desktop_control_monitor_required")?;
    // The hardware identity survives a restart; handle and name do not. Without one, only the
    // exact old binding counts and no other display is guessed.
    let by_hardware = selection.stable_id.is_some() && identities.iter().any(Option::is_some);
    let mut matches = monitors.iter().enumerate().filter(|(index, monitor)| {
        if by_hardware {
            identities
                .get(*index)
                .is_some_and(|id| *id == selection.stable_id)
        } else {
            monitor.id == selection.id && monitor.name == selection.name
        }
    });
    let (index, _) = matches
        .next()
        .ok_or("desktop_control_monitor_unavailable")?;
    if matches.next().is_some() {
        return Err("desktop_control_monitor_ambiguous");
    }
    Ok(index)
}

#[cfg(windows)]
fn stable_id(name: &str) -> Option<String> {
    use windows_sys::Win32::Graphics::Gdi::{EnumDisplayDevicesW, DISPLAY_DEVICEW};
    // EDD_GET_DEVICE_INTERFACE_NAME: DeviceID becomes the monitor's device interface path.
    const INTERFACE_NAME: u32 = 1;
    let adapter: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    let mut device: DISPLAY_DEVICEW = unsafe { std::mem::zeroed() };
    device.cb = std::mem::size_of::<DISPLAY_DEVICEW>() as u32;
    // SAFETY: the name is NUL-terminated and the structure is sized and writable.
    if unsafe { EnumDisplayDevicesW(adapter.as_ptr(), 0, &mut device, INTERFACE_NAME) } == 0 {
        return None;
    }
    let length = device.DeviceID.iter().position(|unit| *unit == 0)?;
    (length > 0).then(|| String::from_utf16_lossy(&device.DeviceID[..length]))
}
#[cfg(not(windows))]
fn stable_id(_: &str) -> Option<String> {
    None
}

pub fn selected_monitor() -> Result<MonitorInfo, String> {
    let config = config()?;
    if config.monitor.is_none() {
        return Err("desktop_control_monitor_required".into());
    }
    let monitors = monitors()?;
    let index = bound_monitor_index(&config, &monitors)?;
    Ok(monitors[index].clone())
}

pub fn contains_rect(monitor: &MonitorInfo, x: i32, y: i32, width: u32, height: u32) -> bool {
    width > 0
        && height > 0
        && x >= monitor.x
        && y >= monitor.y
        && i64::from(x) + i64::from(width) <= i64::from(monitor.x) + i64::from(monitor.width)
        && i64::from(y) + i64::from(height) <= i64::from(monitor.y) + i64::from(monitor.height)
}

pub fn check_target(target: &WindowTarget) -> Result<(), String> {
    let monitor = selected_monitor()?;
    if !contains_rect(&monitor, target.x, target.y, target.width, target.height) {
        return Err("desktop_control_window_outside_selected_monitor".into());
    }
    Ok(())
}

#[cfg(all(test, windows, feature = "native-browser-smoke"))]
pub fn capture_monitor(requested: Option<u32>) -> Result<u32, String> {
    let selected = selected_monitor()?;
    if requested.is_some_and(|id| id != selected.id) {
        return Err("desktop_control_capture_outside_selected_monitor".into());
    }
    Ok(selected.id)
}

pub fn activity(
    target: &WindowTarget,
    point: Option<(i32, i32)>,
    execution: Option<&super::execution::ExecutionPermit>,
) -> Result<(), String> {
    let app = APP.get().ok_or("desktop_control_not_initialized")?;
    let monitor = selected_monitor()?;
    let current = config()?;
    super::desktop_control_overlay::show(
        app,
        &monitor,
        target.window_id,
        if current.show_cursor { point } else { None },
        execution.cloned(),
    )
}

#[tauri::command]
pub fn desktop_control_status(window: super::CallerWebview) -> Result<serde_json::Value, String> {
    super::ensure_main_webview(&window)?;
    let mut config = config()?;
    let enumeration = monitors();
    let enumeration_failed = enumeration.is_err();
    let monitors = enumeration.unwrap_or_default();
    let binding = if enumeration_failed && config.monitor.is_some() {
        Err("desktop_control_monitors_unavailable")
    } else {
        bound_monitor_index(&config, &monitors)
    };
    if let (Ok(index), Some(selection)) = (binding, config.monitor.as_mut()) {
        // Show the current handle of the bound display, not the one from before a restart.
        selection.id = monitors[index].id;
        selection.name = monitors[index].name.clone();
    }
    #[cfg(target_os = "linux")]
    let capture_readiness = binding.and_then(|index| {
        if super::desktop_linux::is_wayland() {
            return super::desktop_accessibility::portal::capture_readiness(&monitors[index]);
        }
        Ok(())
    });
    #[cfg(not(target_os = "linux"))]
    let capture_readiness = binding.map(|_| ());
    Ok(
        serde_json::json!({"config":config,"monitors":monitors,"selectedAvailable":binding.is_ok(),
        "monitorEnumerationAvailable":!enumeration_failed,"captureBlocker":capture_readiness.err(),
        "isolatedBackend": if cfg!(windows) { "win32_window_messages" } else if cfg!(target_os="linux") { "at_spi" } else { "internal_browser_only" },
        "systemInputIndependent":false,"internalBrowserIndependent":true,
        "guidance":"Interner Browser: eigene DOM-Eingaben. Getrennte Fenstereingaben: Bedienelemente über os_ui_read und os_ui_action, klassische Windows-Steuerelemente zusätzlich über Mauswerkzeuge. Systemeingaben teilen Maus und Tastatur mit dem Benutzer; kein automatischer Rückfall."}),
    )
}

#[tauri::command]
pub fn desktop_control_save(
    window: super::CallerWebview,
    app: AppHandle,
    mut payload: DesktopControlConfig,
) -> Result<DesktopControlConfig, String> {
    super::ensure_main_webview(&window)?;
    let _input = super::desktop_target::lock_input()?;
    if let Some(selection) = payload.monitor.as_mut() {
        // The chosen display is the one listed right now; its identity comes from the system.
        selection.stable_id = None;
    }
    if payload.monitor.is_some() {
        let displays = monitors()?;
        let index = bound_monitor_index(&payload, &displays)?;
        if let Some(selection) = payload.monitor.as_mut() {
            selection.stable_id = stable_id(&displays[index].name);
        }
    }
    let mut current = CONFIG
        .get_or_init(|| Mutex::new(DesktopControlConfig::default()))
        .lock()
        .map_err(|_| "desktop_control_config_unavailable")?;
    if current.revision != payload.revision {
        return Err("desktop_control_config_changed".into());
    }
    let next = DesktopControlConfig {
        revision: current
            .revision
            .checked_add(1)
            .ok_or("desktop_control_revision_exhausted")?,
        ..payload
    };
    let path = config_path(&app)?;
    std::fs::create_dir_all(path.parent().ok_or("desktop_control_storage_unavailable")?)
        .map_err(|_| "desktop_control_storage_unavailable")?;
    let temporary = path.with_extension("json.tmp");
    std::fs::write(
        &temporary,
        serde_json::to_vec(&next).map_err(|_| "desktop_control_config_invalid")?,
    )
    .map_err(|_| "desktop_control_save_failed")?;
    std::fs::rename(&temporary, &path).map_err(|_| "desktop_control_save_failed")?;
    *current = next.clone();
    drop(current);
    super::desktop_control_overlay::hide(&app);
    Ok(next)
}

#[tauri::command]
pub async fn desktop_control_preview(
    window: super::CallerWebview,
    app: AppHandle,
) -> Result<(), String> {
    super::ensure_main_webview(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let monitor = selected_monitor()?;
        super::desktop_control_overlay::show(
            &app,
            &monitor,
            0,
            Some((
                monitor.x + (monitor.width / 2) as i32,
                monitor.y + (monitor.height / 2) as i32,
            )),
            None,
        )
    })
    .await
    .map_err(|_| "desktop_control_preview_failed")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounds_do_not_bridge_monitors_or_overflow() {
        let monitor = MonitorInfo {
            id: 1,
            name: "test".into(),
            x: -1920,
            y: 0,
            width: 1920,
            height: 1080,
            scale_factor: 1.5,
            primary: false,
        };
        assert!(contains_rect(&monitor, -1900, 20, 800, 600));
        assert!(!contains_rect(&monitor, -10, 20, 800, 600));
        assert!(!contains_rect(&monitor, -1900, 20, u32::MAX, 600));
        assert!(!contains_rect(&monitor, -1900, 20, 0, 600));
    }
    #[test]
    fn default_never_touches_system_input_or_guesses_a_display() {
        let config = DesktopControlConfig::default();
        assert_eq!(config.input_mode, InputMode::Isolated);
        assert!(config.monitor.is_none());
        assert!(config.prefer_internal_browser && config.show_cursor);
    }

    #[test]
    fn a_reconnected_or_ambiguous_display_requires_a_new_binding() {
        let display = |id, name: &str| MonitorInfo {
            id,
            name: name.into(),
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            scale_factor: 1.0,
            primary: true,
        };
        let config = DesktopControlConfig {
            monitor: Some(MonitorSelection {
                id: 7,
                name: "Main".into(),
                stable_id: None,
            }),
            ..Default::default()
        };
        assert_eq!(bound_monitor_index(&config, &[display(7, "Main")]), Ok(0));
        assert_eq!(
            bound_monitor_index(&config, &[display(9, "Main"), display(7, "Other")]),
            Err("desktop_control_monitor_unavailable")
        );
        assert_eq!(
            bound_monitor_index(&config, &[display(7, "Main"), display(7, "Main")]),
            Err("desktop_control_monitor_ambiguous")
        );
    }

    #[test]
    fn a_restart_keeps_the_same_hardware_and_never_another_display() {
        let display = |id, name: &str| MonitorInfo {
            id,
            name: name.into(),
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            scale_factor: 1.0,
            primary: true,
        };
        let config = DesktopControlConfig {
            monitor: Some(MonitorSelection {
                id: 7,
                name: "\\\\.\\DISPLAY1".into(),
                stable_id: Some("panel-a".into()),
            }),
            ..Default::default()
        };
        let id = |value: &str| Some(value.to_string());
        // New handles after a restart, and Windows swapped the names.
        let displays = [
            display(20, "\\\\.\\DISPLAY1"),
            display(21, "\\\\.\\DISPLAY2"),
        ];
        assert_eq!(
            match_monitor(&config, &displays, &[id("panel-b"), id("panel-a")]),
            Ok(1)
        );
        // A different panel that inherited handle and name is not the selected one.
        assert_eq!(
            match_monitor(&config, &[display(7, "\\\\.\\DISPLAY1")], &[id("panel-b")]),
            Err("desktop_control_monitor_unavailable")
        );
        assert_eq!(
            match_monitor(&config, &displays, &[id("panel-a"), id("panel-a")]),
            Err("desktop_control_monitor_ambiguous")
        );
    }

    #[test]
    #[ignore = "requires a live display or an isolated virtual display"]
    fn native_capture_display_contract() {
        use super::super::system::{capture_bound_screen, ScreenCapturePayload};

        let displays = monitors().expect("native display enumeration");
        let selected = displays
            .iter()
            .find(|monitor| monitor.primary)
            .or(match displays.as_slice() {
                [only] => Some(only), // Xvfb can expose a single output without an XRandR primary.
                _ => None,
            })
            .expect("primary or single test display");
        let stale_id = (0..=u32::MAX)
            .find(|id| !displays.iter().any(|monitor| monitor.id == *id))
            .expect("unused test monitor ID");
        let set = |id, revision| {
            *CONFIG.get_or_init(Mutex::default).lock().unwrap() = DesktopControlConfig {
                revision,
                monitor: Some(MonitorSelection {
                    id,
                    name: selected.name.clone(),
                    stable_id: None,
                }),
                ..Default::default()
            };
        };
        let request = |revision| {
            Some(ScreenCapturePayload {
                monitor_id: None,
                expected_revision: Some(revision),
                execution: None,
            })
        };
        set(stale_id, 1);
        let missing = capture_bound_screen(request(1)).expect_err("stale monitor rejected");
        assert_eq!(missing.code, "desktop_control_monitor_unavailable");
        set(selected.id, 2);
        let changed = capture_bound_screen(request(1)).expect_err("changed binding rejected");
        assert_eq!(changed.code, "desktop_control_config_changed");
        let shot = capture_bound_screen(request(2))
            .expect("capture after test display was explicitly selected");
        assert_eq!(shot.monitor.id, selected.id);
        assert!(shot.width > 0 && shot.height > 0 && !shot.base64.is_empty());
        println!(
            "LUCZOR_NATIVE_CAPTURE_REPORT {}",
            serde_json::json!({
                "platform": std::env::consts::OS,
                "app_version": env!("CARGO_PKG_VERSION"),
                "stale": missing,
                "changed": changed,
                "capture": { "verified": true, "width": shot.width, "height": shot.height }
            })
        );
    }
}
