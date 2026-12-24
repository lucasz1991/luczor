//! Window management and program start. Neither command types, clicks or terminates a process.
use super::ensure_main_webview;
use super::execution::Guarded;
use serde::Deserialize;
use serde_json::Value;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WindowAction {
    Focus,
    Minimize,
    Maximize,
    Restore,
    ToMonitor,
    Move,
    Close,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(not(windows), allow(dead_code, reason = "Shared command schema"))]
pub struct WindowRequest {
    window_id: u64,
    action: WindowAction,
    x: Option<i32>,
    y: Option<i32>,
    width: Option<u32>,
    height: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(not(windows), allow(dead_code, reason = "Shared command schema"))]
pub struct OpenRequest {
    name: Option<String>,
    path: Option<String>,
    arguments: Option<String>,
}

#[tauri::command]
pub async fn desktop_window_control(
    window: super::CallerWebview,
    payload: Guarded<WindowRequest>,
) -> Result<Value, String> {
    ensure_main_webview(&window)?;
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || native::control(payload))
            .await
            .map_err(|_| "desktop_control_worker_failed")?
    }
    #[cfg(not(windows))]
    {
        let _ = payload;
        Err("desktop_control_platform_unsupported".into())
    }
}

#[tauri::command]
pub async fn desktop_app_open(
    window: super::CallerWebview,
    payload: Guarded<OpenRequest>,
) -> Result<Value, String> {
    ensure_main_webview(&window)?;
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || native::open(payload))
            .await
            .map_err(|_| "desktop_control_worker_failed")?
    }
    #[cfg(not(windows))]
    {
        let _ = payload;
        Err("desktop_control_platform_unsupported".into())
    }
}

/// Fit a window into an area, keeping its size where possible. Returns x, y, width, height.
#[cfg_attr(not(windows), allow(dead_code, reason = "Windows placement"))]
fn fit(
    area: (i32, i32, i32, i32),
    size: (i32, i32),
    at: Option<(i32, i32)>,
) -> (i32, i32, i32, i32) {
    let (left, top, area_width, area_height) = area;
    let width = size.0.clamp(1, area_width.max(1));
    let height = size.1.clamp(1, area_height.max(1));
    let (x, y) = at.unwrap_or((
        left + (area_width - width) / 2,
        top + (area_height - height) / 2,
    ));
    (
        x.clamp(left, left + area_width - width),
        y.clamp(top, top + area_height - height),
        width,
        height,
    )
}

/// Exact name first, then prefix, then substring. More than one hit is never guessed.
#[cfg_attr(not(windows), allow(dead_code, reason = "Windows application lookup"))]
fn rank<'a>(apps: &'a [(String, String)], wanted: &str) -> Vec<&'a (String, String)> {
    let wanted = wanted.trim().to_lowercase();
    let tests: [fn(&str, &str) -> bool; 3] = [
        |name, wanted| name == wanted,
        |name, wanted| name.starts_with(wanted),
        |name, wanted| name.contains(wanted),
    ];
    for test in tests {
        let hits: Vec<_> = apps
            .iter()
            .filter(|(name, _)| test(&name.to_lowercase(), &wanted))
            .collect();
        if !hits.is_empty() {
            return hits;
        }
    }
    Vec::new()
}

#[cfg(windows)]
pub(super) mod native {
    use super::super::desktop_control as control_config;
    use super::super::desktop_target::{self as target, WindowTarget};
    use super::super::execution::admit;
    use super::*;
    use serde_json::json;
    use std::collections::HashSet;
    use std::path::{Component, Path, Prefix};
    use std::time::{Duration, Instant};
    use windows::core::{HSTRING, PCWSTR, PWSTR};
    use windows::Win32::System::Com::{CoTaskMemFree, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{
        BHID_EnumItems, FOLDERID_AppsFolder, IEnumShellItems, IShellItem, SHGetKnownFolderItem,
        ShellExecuteExW, KF_FLAG_DEFAULT, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW,
        SIGDN_NORMALDISPLAY, SIGDN_PARENTRELATIVEPARSING,
    };
    use windows_sys::Win32::{
        Foundation::HWND,
        Graphics::Gdi::{GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONULL},
        System::Threading::{AttachThreadInput, GetCurrentThreadId},
        UI::WindowsAndMessaging::*,
    };

    fn wait_until(limit: Duration, mut ready: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + limit;
        loop {
            if ready() {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// The part of the selected monitor that is not covered by the taskbar.
    fn work_area() -> Result<(i32, i32, i32, i32), String> {
        let monitor = control_config::selected_monitor()?;
        let point = windows_sys::Win32::Foundation::POINT {
            x: monitor.x + (monitor.width / 2) as i32,
            y: monitor.y + (monitor.height / 2) as i32,
        };
        let mut info: MONITORINFO = unsafe { std::mem::zeroed() };
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        let found = unsafe {
            let handle = MonitorFromPoint(point, MONITOR_DEFAULTTONULL);
            !handle.is_null() && GetMonitorInfoW(handle, &mut info) != 0
        };
        if !found {
            return Err("desktop_control_monitor_unavailable".into());
        }
        let area = info.rcWork;
        Ok((
            area.left,
            area.top,
            area.right - area.left,
            area.bottom - area.top,
        ))
    }

    fn place(window: HWND, bounds: (i32, i32, i32, i32)) -> Result<(), String> {
        let (x, y, width, height) = bounds;
        if unsafe {
            SetWindowPos(
                window,
                std::ptr::null_mut(),
                x,
                y,
                width,
                height,
                SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS,
            )
        } == 0
        {
            return Err("desktop_control_window_action_failed".into());
        }
        Ok(())
    }

    fn size(window: HWND) -> (i32, i32) {
        let mut rect = unsafe { std::mem::zeroed() };
        unsafe { GetWindowRect(window, &mut rect) };
        (rect.right - rect.left, rect.bottom - rect.top)
    }

    fn bring_forward(window: HWND) -> bool {
        unsafe {
            if IsIconic(window) != 0 {
                ShowWindowAsync(window, SW_RESTORE);
                wait_until(Duration::from_secs(1), || IsIconic(window) == 0);
            }
            if SetForegroundWindow(window) == 0 || GetForegroundWindow() != window {
                // Windows refuses a background caller. Joining the current foreground thread's
                // input queue for this one call is the documented way without fake key presses.
                let own = GetCurrentThreadId();
                let other = GetWindowThreadProcessId(GetForegroundWindow(), std::ptr::null_mut());
                let joined = other != 0 && other != own && AttachThreadInput(own, other, 1) != 0;
                BringWindowToTop(window);
                SetForegroundWindow(window);
                if joined {
                    AttachThreadInput(own, other, 0);
                }
            }
            wait_until(Duration::from_secs(1), || GetForegroundWindow() == window)
        }
    }

    pub(in super::super) fn control(payload: Guarded<WindowRequest>) -> Result<Value, String> {
        let _input = target::lock_input()?;
        let lease = admit(&payload.execution, true)?;
        let request = &payload.request;
        let isolated = control_config::isolated();
        let before = target::read_any_window(request.window_id)?;
        let window = request.window_id as usize as HWND;
        if request.action == WindowAction::Focus && isolated {
            return Err("desktop_control_isolated_focus_not_supported".into());
        }
        lease.check()?;
        let settle = Duration::from_millis(1_500);
        let mut done = true;
        unsafe {
            // A maximized or minimized window has to be normal before it can be placed.
            let normalize = || {
                if IsIconic(window) != 0 || IsZoomed(window) != 0 {
                    ShowWindowAsync(window, SW_SHOWNOACTIVATE);
                    if !wait_until(settle, || IsIconic(window) == 0 && IsZoomed(window) == 0) {
                        return Err("desktop_control_window_action_failed".to_string());
                    }
                }
                Ok(())
            };
            match request.action {
                WindowAction::Focus => done = bring_forward(window),
                WindowAction::Minimize => {
                    ShowWindowAsync(window, SW_SHOWMINNOACTIVE);
                    done = wait_until(settle, || IsIconic(window) != 0);
                }
                WindowAction::Restore => normalize()?,
                WindowAction::Maximize if !isolated => {
                    ShowWindowAsync(window, SW_SHOWMAXIMIZED);
                    done = wait_until(settle, || IsZoomed(window) != 0);
                }
                // Real maximizing activates the window. Filling the work area does not.
                WindowAction::Maximize => {
                    let (x, y, width, height) = work_area()?;
                    normalize()?;
                    place(window, (x, y, width, height))?;
                }
                WindowAction::ToMonitor => {
                    let area = work_area()?;
                    normalize()?;
                    place(window, fit(area, size(window), None))?;
                    std::thread::sleep(Duration::from_millis(250));
                    // Another display scale can resize the window after it arrives.
                    place(window, fit(area, size(window), None))?;
                }
                WindowAction::Move => {
                    let area = work_area()?;
                    normalize()?;
                    let current = size(window);
                    let wanted = (
                        request.width.map_or(current.0, |v| v.min(100_000) as i32),
                        request.height.map_or(current.1, |v| v.min(100_000) as i32),
                    );
                    let at = match (request.x, request.y) {
                        (Some(x), Some(y)) => Some((x, y)),
                        (None, None) => None,
                        _ => return Err("desktop_control_window_position_invalid".into()),
                    };
                    place(window, fit(area, wanted, at))?;
                }
                WindowAction::Close => {
                    if PostMessageW(window, WM_CLOSE, 0, 0) == 0 {
                        return Err("desktop_control_window_action_failed".into());
                    }
                    done = wait_until(Duration::from_secs(2), || {
                        IsWindow(window) == 0 || IsWindowVisible(window) == 0
                    });
                }
            }
        }
        if request.action == WindowAction::Close {
            // Never a kill: a program may ask whether to save, and that answer is a new decision.
            return Ok(json!({"ok": done, "closed": done,
                "code": (!done).then_some("desktop_control_window_still_open")}));
        }
        std::thread::sleep(Duration::from_millis(150));
        let after = target::read_any_window(request.window_id)?;
        if (after.process_id, after.process_started) != (before.process_id, before.process_started)
        {
            return Err("desktop_control_target_changed".into());
        }
        Ok(json!({
            "ok": done,
            "code": (!done).then_some("desktop_control_window_action_unconfirmed"),
            "minimized": unsafe { IsIconic(window) } != 0,
            "onControlMonitor": control_config::check_target(&after).is_ok(),
            "window": after,
        }))
    }

    unsafe fn text(value: windows::core::Result<PWSTR>) -> Option<String> {
        let value = value.ok()?;
        let result = value.to_string().ok();
        CoTaskMemFree(Some(value.0.cast()));
        result
    }

    /// Every entry of the start menu, classic and packaged programs alike: (name, launch ID).
    pub(in super::super) fn installed() -> Result<Vec<(String, String)>, String> {
        let unavailable = |_| "desktop_app_catalog_unavailable".to_string();
        unsafe {
            let folder: IShellItem =
                SHGetKnownFolderItem(&FOLDERID_AppsFolder, KF_FLAG_DEFAULT, None)
                    .map_err(unavailable)?;
            let items: IEnumShellItems = folder
                .BindToHandler(None, &BHID_EnumItems)
                .map_err(unavailable)?;
            let mut apps = Vec::new();
            while apps.len() < 5_000 {
                let mut next = [None];
                if items.Next(&mut next, None).is_err() {
                    break;
                }
                let Some(item) = next[0].take() else { break };
                if let (Some(name), Some(id)) = (
                    text(item.GetDisplayName(SIGDN_NORMALDISPLAY)),
                    text(item.GetDisplayName(SIGDN_PARENTRELATIVEPARSING)),
                ) {
                    apps.push((name, id));
                }
            }
            Ok(apps)
        }
    }

    pub(super) fn local_path(path: &str) -> Result<&Path, String> {
        let path = Path::new(path.trim());
        // Network and device paths can leak credentials or bypass file checks.
        let local = matches!(path.components().next(),
            Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_)));
        if !local || !path.is_absolute() || !path.exists() {
            return Err("desktop_app_path_invalid".into());
        }
        Ok(path)
    }

    pub(in super::super) fn open(payload: Guarded<OpenRequest>) -> Result<Value, String> {
        let _input = target::lock_input()?;
        let lease = admit(&payload.execution, true)?;
        let request = &payload.request;
        let _apartment = super::super::desktop_uia::Apartment::enter(COINIT_APARTMENTTHREADED);
        let arguments = request.arguments.as_deref().unwrap_or("");
        if arguments.len() > 2_000 || arguments.chars().any(char::is_control) {
            return Err("desktop_app_arguments_invalid".into());
        }
        let (label, file) = match (&request.name, &request.path) {
            (Some(name), None) if !name.trim().is_empty() => {
                let apps = installed()?;
                let hits = rank(&apps, name);
                match hits.as_slice() {
                    [] => {
                        return Ok(json!({"ok": false, "executed": false,
                            "code": "desktop_app_not_found"}))
                    }
                    [(name, id)] => (name.clone(), format!("shell:AppsFolder\\{id}")),
                    many => {
                        let names: Vec<_> = many.iter().take(12).map(|(name, _)| name).collect();
                        return Ok(json!({"ok": false, "executed": false,
                            "code": "desktop_app_ambiguous", "candidates": names}));
                    }
                }
            }
            (None, Some(path)) => {
                let path = local_path(path)?.to_string_lossy().into_owned();
                (path.clone(), path)
            }
            _ => return Err("desktop_app_request_invalid".into()),
        };
        let known: HashSet<u64> = target::visible_windows().into_iter().map(|w| w.0).collect();
        lease.check()?;
        let (file, arguments) = (HSTRING::from(file), HSTRING::from(arguments));
        let mut info = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
            lpFile: PCWSTR(file.as_ptr()),
            lpParameters: PCWSTR(arguments.as_ptr()),
            nShow: if control_config::isolated() {
                SW_SHOWNOACTIVATE
            } else {
                SW_SHOWNORMAL
            },
            ..Default::default()
        };
        // SAFETY: both strings outlive the synchronous call.
        unsafe { ShellExecuteExW(&mut info) }.map_err(|error| {
            if error.code().0 as u32 == 0x8007_04c7 {
                "desktop_app_start_cancelled"
            } else {
                "desktop_app_start_failed"
            }
        })?;
        let fresh = || -> Vec<(u64, String)> {
            target::visible_windows()
                .into_iter()
                .filter(|(id, _)| !known.contains(id))
                .collect()
        };
        wait_until(Duration::from_secs(8), || {
            lease.check().is_err() || !fresh().is_empty()
        });
        // A splash screen is often replaced at once by the real window.
        std::thread::sleep(Duration::from_millis(400));
        let windows: Vec<_> = fresh()
            .into_iter()
            .take(8)
            .filter_map(|(id, title)| {
                let bounds: WindowTarget = target::read_any_window(id).ok()?;
                Some(
                    json!({"id": id, "title": title, "x": bounds.x, "y": bounds.y,
                    "width": bounds.width, "height": bounds.height,
                    "onControlMonitor": control_config::check_target(&bounds).is_ok()}),
                )
            })
            .collect();
        Ok(json!({"ok": true, "started": label, "windows": windows}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_are_fitted_without_leaving_the_monitor() {
        let area = (-1334, 1440, 3786, 2840);
        assert_eq!(fit(area, (800, 600), None), (159, 2560, 800, 600));
        assert_eq!(fit(area, (9000, 9000), None), (-1334, 1440, 3786, 2840));
        assert_eq!(
            fit(area, (800, 600), Some((-5000, 9999))),
            (-1334, 3680, 800, 600)
        );
    }
    #[test]
    fn application_names_prefer_the_exact_hit_and_keep_ambiguity_visible() {
        let apps: Vec<_> = [
            "Editor",
            "Editor Plus",
            "Visual Studio Code",
            "Visual Studio 2022",
        ]
        .map(|name| (name.to_string(), String::new()))
        .into();
        let names = |wanted| {
            rank(&apps, wanted)
                .iter()
                .map(|a| a.0.as_str())
                .collect::<Vec<_>>()
        };
        assert_eq!(names(" editor "), ["Editor"]);
        assert_eq!(
            names("Visual"),
            ["Visual Studio Code", "Visual Studio 2022"]
        );
        assert_eq!(names("code"), ["Visual Studio Code"]);
        assert!(names("Fremd").is_empty());
    }
    #[cfg(windows)]
    #[test]
    fn only_existing_local_paths_can_be_opened() {
        for path in [
            "\\\\server\\share\\a.exe",
            "\\\\?\\C:\\Windows",
            "https://example.test",
            "notepad.exe",
            "C:notepad.exe",
            "C:\\gibt-es-nicht-luczor.exe",
        ] {
            assert!(native::local_path(path).is_err(), "{path}");
        }
        assert!(native::local_path("C:\\Windows").is_ok());
    }
}
