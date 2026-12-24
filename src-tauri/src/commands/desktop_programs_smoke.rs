//! Opt-in proof with real programs. It starts Editor, Rechner and Explorer, touches only windows
//! that appeared through its own start and carry the expected title, and closes them again.
use super::desktop_uia_smoke::{caller, harness, Probe};
use super::{desktop_control as control, desktop_windows as windows, execution, system};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;
use tauri::AppHandle;
use windows_sys::Win32::{
    Foundation::{HWND, POINT, RECT},
    UI::WindowsAndMessaging::*,
};

/// Whatever happens, no window of the probe stays open and the user gets pointer and focus back.
struct Cleanup {
    windows: Vec<u64>,
    folder: PathBuf,
    pointer: POINT,
    foreground: usize,
}
impl Drop for Cleanup {
    fn drop(&mut self) {
        unsafe {
            for id in &self.windows {
                let window = *id as usize as HWND;
                if IsWindow(window) != 0 {
                    println!("CLEANUP: closing a leftover probe window");
                    PostMessageW(window, WM_CLOSE, 0, 0);
                }
            }
            SetCursorPos(self.pointer.x, self.pointer.y);
            SetForegroundWindow(self.foreground as HWND);
        }
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

async fn open(
    probe: &Probe<'_>,
    cleanup: &mut Cleanup,
    fields: Value,
    title: &str,
) -> Result<u64, String> {
    let opened: Value = windows::desktop_app_open(caller(probe.app), probe.payload(fields)).await?;
    // Another program may open a window at the same moment. It is never touched.
    let id = opened["windows"]
        .as_array()
        .and_then(|list| {
            list.iter()
                .find(|item| item["title"].as_str().is_some_and(|t| t.contains(title)))
        })
        .and_then(|item| item["id"].as_u64())
        .ok_or(format!("{title}: own window missing: {}", opened["code"]))?;
    cleanup.windows.push(id);
    println!("OPEN_OK: {title}");
    let placed = probe.window(json!({"action": "to_monitor"}), id).await?;
    assert_eq!(placed["onControlMonitor"], true, "{placed}");
    Ok(id)
}

fn find<'a>(seen: &'a Value, roles: &[&str], names: &[&str]) -> &'a Value {
    seen["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|node| {
            roles.contains(&node["role"].as_str().unwrap_or(""))
                && (names.is_empty() || names.contains(&node["name"].as_str().unwrap_or("")))
        })
        .unwrap_or_else(|| panic!("{roles:?} {names:?} missing: {seen}"))
}

async fn calculator(probe: &Probe<'_>, cleanup: &mut Cleanup) -> Result<(), String> {
    let id = open(probe, cleanup, json!({"name": "Rechner"}), "Rechner").await?;
    let seen = probe.read(id, "").await?;
    println!(
        "CALC_READ: {} controls",
        seen["nodes"].as_array().unwrap().len()
    );
    for names in [
        ["Sieben", "Seven"],
        ["Plus", "Plus"],
        ["Acht", "Eight"],
        ["Gleich", "Equals"],
    ] {
        let button = &find(&seen, &["button"], &names)["ref"];
        probe.act(&seen, button, "invoke", None).await?;
    }
    tokio::time::sleep(Duration::from_millis(400)).await;
    let result = probe.read(id, "15").await?;
    assert!(!result["nodes"].as_array().unwrap().is_empty(), "{result}");
    let closed = probe.window(json!({"action": "close"}), id).await?;
    assert_eq!(closed["closed"], true, "{closed}");
    println!("CALC_OK: 7 + 8 = 15 operated in the background and closed");
    Ok(())
}

async fn explorer(probe: &Probe<'_>, cleanup: &mut Cleanup) -> Result<(), String> {
    let folder = cleanup.folder.to_string_lossy().into_owned();
    let title = cleanup
        .folder
        .file_name()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let id = open(probe, cleanup, json!({"path": folder}), &title).await?;
    let seen = probe.read(id, "luczor-probe").await?;
    let item = find(&seen, &["listitem"], &["luczor-probe.txt", "luczor-probe"]);
    let chosen = probe.act(&seen, &item["ref"], "select", None).await?;
    assert_eq!(chosen["element"]["state"], "selected", "{chosen}");
    let closed = probe.window(json!({"action": "close"}), id).await?;
    assert_eq!(closed["closed"], true, "{closed}");
    println!("EXPLORER_OK: own folder opened, file found and selected, window closed");
    Ok(())
}

async fn observe(probe: &Probe<'_>, id: u64) -> Result<Value, String> {
    let seen = system::desktop_observe(caller(probe.app), probe.payload(json!({"windowId": id})));
    Ok(json!(seen.await?.observation_id))
}

async fn text(probe: &Probe<'_>, id: u64) -> Result<String, String> {
    let seen = probe.read(id, "").await?;
    let field = find(&seen, &["edit", "document"], &[]);
    Ok(field["value"].as_str().unwrap_or("").to_string())
}

async fn editor(probe: &Probe<'_>, cleanup: &mut Cleanup) -> Result<(), String> {
    let id = open(probe, cleanup, json!({"name": "Editor"}), "Editor").await?;
    let place = json!({"action": "move", "width": 900, "height": 600});
    probe.window(place, id).await?;
    let seen = probe.read(id, "").await?;
    let field = &find(&seen, &["edit", "document"], &[])["ref"];
    probe
        .act(&seen, field, "set_text", Some("Getrennt: Grüße"))
        .await?;
    assert_eq!(text(probe, id).await?, "Getrennt: Grüße");
    println!("EDITOR_ISOLATED_OK: text set without pointer and focus");

    let config = control::DesktopControlConfig {
        input_mode: control::InputMode::Shared,
        ..control::config()?
    };
    control::desktop_control_save(caller(probe.app), probe.app.clone(), config)?;
    let focused = probe.window(json!({"action": "focus"}), id).await?;
    assert_eq!(focused["ok"], true, "{focused}");
    let area = unsafe {
        let class: Vec<u16> = "Edit\0".encode_utf16().collect();
        let null = std::ptr::null_mut();
        let edit = FindWindowExW(id as usize as HWND, null, class.as_ptr(), std::ptr::null());
        assert!(!edit.is_null(), "classic text area expected");
        let mut area: RECT = std::mem::zeroed();
        GetWindowRect(edit, &mut area);
        area
    };
    let click = json!({"observationId": observe(probe, id).await?,
        "x": (area.left + area.right) / 2, "y": (area.top + area.bottom) / 2});
    system::mouse_click(caller(probe.app), probe.payload(click)).await?;
    let all =
        json!({"observationId": observe(probe, id).await?, "modifiers": ["ctrl"], "key": "a"});
    system::hotkey(caller(probe.app), probe.payload(all)).await?;
    let typed =
        json!({"observationId": observe(probe, id).await?, "text": "Echte Tasten: Größe 42"});
    system::type_text(caller(probe.app), probe.payload(typed)).await?;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(text(probe, id).await?, "Echte Tasten: Größe 42");
    println!("EDITOR_SHARED_OK: click, Ctrl+A and typing arrived");
    let drag = json!({"observationId": observe(probe, id).await?,
        "fromX": area.left + 5, "fromY": area.top + 10,
        "toX": area.right - 60, "toY": area.top + 10});
    system::mouse_drag(caller(probe.app), probe.payload(drag)).await?;
    let delete = json!({"observationId": observe(probe, id).await?, "key": "delete"});
    system::press_key(caller(probe.app), probe.payload(delete)).await?;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        text(probe, id).await?,
        "",
        "the dragged selection is deleted"
    );
    println!("DRAG_OK: text selected by dragging and deleted by key");

    let seen = probe.read(id, "").await?;
    let field = &find(&seen, &["edit", "document"], &[])["ref"];
    probe
        .act(&seen, field, "set_text", Some("ungespeichert"))
        .await?;
    // The program asks whether to save. The probe answers that question in its own dialog only.
    let end = json!({"observationId": observe(probe, id).await?, "text": "!"});
    system::type_text(caller(probe.app), probe.payload(end)).await?;
    let asked = probe.window(json!({"action": "close"}), id).await?;
    assert_eq!(
        asked["code"], "desktop_control_window_still_open",
        "{asked}"
    );
    let dialog = unsafe { GetLastActivePopup(id as usize as HWND) } as usize as u64;
    assert_ne!(dialog, id, "save question expected");
    let seen = probe.read(dialog, "").await?;
    let discard = find(&seen, &["button"], &["Nicht speichern", "Don't Save"]);
    probe.act(&seen, &discard["ref"], "invoke", None).await?;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(unsafe { IsWindow(id as usize as HWND) }, 0);
    println!("EDITOR_CLOSE_OK: save question answered with discard");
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
    let monitor = control::monitors()?
        .into_iter()
        .find(|monitor| monitor.primary)
        .ok_or("no primary monitor")?;
    let config = control::DesktopControlConfig {
        monitor: Some(control::MonitorSelection {
            id: monitor.id,
            name: monitor.name,
            stable_id: None,
        }),
        ..control::config()?
    };
    control::desktop_control_save(caller(app), app.clone(), config)?;
    let name = format!("luczor-test-{}", uuid::Uuid::new_v4().simple());
    let folder = std::env::temp_dir().join(name);
    std::fs::create_dir(&folder).map_err(|error| error.to_string())?;
    std::fs::write(folder.join("luczor-probe.txt"), "Test").map_err(|error| error.to_string())?;
    let mut pointer = POINT { x: 0, y: 0 };
    unsafe { GetCursorPos(&mut pointer) };
    let mut cleanup = Cleanup {
        windows: Vec::new(),
        folder,
        pointer,
        foreground: unsafe { GetForegroundWindow() } as usize,
    };
    calculator(&probe, &mut cleanup).await?;
    explorer(&probe, &mut cleanup).await?;
    editor(&probe, &mut cleanup).await
}

#[test]
#[ignore = "Starts real programs and takes pointer and keyboard; run only with the user's consent"]
fn native_desktop_programs_smoke() {
    harness(90, |app| async move { run(&app).await });
    println!("NATIVE_DESKTOP_PROGRAMS_OK");
}
