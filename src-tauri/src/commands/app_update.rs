//! Signed desktop updates that an administrator released in the Luczor admin area.
//!
//! The server only answers with a version after its release was published there.
//! The updater plugin checks, downloads and verifies the minisign signature; the
//! installation step differs per platform:
//! - Windows: the NSIS installer runs after the graceful quit and exits this process.
//! - Linux: `pkexec apt-get install` while the app keeps running (resolves new
//!   dependencies, asks once for the administrator password); a restart follows.
//! - macOS: the plugin replaces the app bundle in place; a restart follows.

use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::{Emitter, Manager, Runtime};
use tauri_plugin_updater::{Update, UpdaterExt};

const PRODUCTION_IDENTIFIER: &str = "de.luczor.desktop";
const DEFAULT_BASE_URL: &str = "https://luczor.follow-flow.de";
/// Placeholders are filled by the plugin: e.g. `windows-x86_64-nsis/2.9.4`.
const UPDATE_PATH: &str =
    "/api/v1/desktop/update/{{target}}-{{arch}}-{{bundle_type}}/{{current_version}}";
const PROGRESS_STEP_BYTES: u64 = 1024 * 1024;

fn non_empty(value: Option<&'static str>) -> Option<&'static str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

/// Public minisign key of the release signing key, supplied at build time.
fn pubkey() -> Option<&'static str> {
    non_empty(option_env!("LUCZOR_UPDATER_PUBKEY"))
}

fn base_url() -> &'static str {
    non_empty(option_env!("LUCZOR_UPDATE_BASE_URL"))
        .unwrap_or(DEFAULT_BASE_URL)
        .trim_end_matches('/')
}

pub(crate) fn plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R, tauri_plugin_updater::Config> {
    let mut builder = tauri_plugin_updater::Builder::new();
    if let Some(key) = pubkey() {
        builder = builder.pubkey(key);
    }
    builder.build()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Platform {
    Windows,
    Linux,
    Macos,
    Other,
}

fn platform() -> Platform {
    if cfg!(target_os = "windows") {
        Platform::Windows
    } else if cfg!(target_os = "linux") {
        Platform::Linux
    } else if cfg!(target_os = "macos") {
        Platform::Macos
    } else {
        Platform::Other
    }
}

/// Bundle formats the release server distributes for each platform.
fn supported_bundle(platform: Platform, bundle: Option<tauri::utils::config::BundleType>) -> bool {
    use tauri::utils::config::BundleType;
    matches!(
        (platform, bundle),
        (Platform::Windows, Some(BundleType::Nsis))
            | (Platform::Linux, Some(BundleType::Deb))
            | (Platform::Macos, Some(BundleType::App | BundleType::Dmg))
    )
}

pub(crate) fn disabled_reason(
    debug_build: bool,
    has_pubkey: bool,
    identifier: &str,
    platform: Platform,
    bundle: Option<tauri::utils::config::BundleType>,
) -> Option<&'static str> {
    if debug_build {
        Some("development_build")
    } else if !has_pubkey {
        Some("updater_not_configured")
    } else if identifier != PRODUCTION_IDENTIFIER {
        Some("test_identity")
    } else if !supported_bundle(platform, bundle) {
        Some("unsupported_installation")
    } else {
        None
    }
}

fn current_disabled_reason<R: Runtime>(app: &tauri::AppHandle<R>) -> Option<&'static str> {
    disabled_reason(
        cfg!(debug_assertions),
        pubkey().is_some(),
        &app.config().identifier,
        platform(),
        tauri::utils::platform::bundle_type(),
    )
}

#[derive(Default)]
struct Inner {
    update: Option<Update>,
    downloaded: Option<Vec<u8>>,
    /// Windows only: install during the next graceful quit; the flag says whether to restart.
    install_on_exit: Option<bool>,
    busy: bool,
}

#[derive(Default)]
pub struct AppUpdateState(Mutex<Inner>);

impl AppUpdateState {
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Inner>, String> {
        self.0
            .lock()
            .map_err(|_| "update_state_unavailable".to_string())
    }
}

/// Marks a long-running step; a second concurrent step is rejected.
struct BusyGuard<'a>(&'a AppUpdateState);

impl<'a> BusyGuard<'a> {
    fn acquire(state: &'a AppUpdateState) -> Result<Self, String> {
        let mut inner = state.lock()?;
        if inner.busy {
            return Err("update_step_running".into());
        }
        inner.busy = true;
        Ok(Self(state))
    }
}

impl Drop for BusyGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut inner) = self.0 .0.lock() {
            inner.busy = false;
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    enabled: bool,
    reason: Option<&'static str>,
    current_version: String,
    platform: Platform,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableUpdate {
    version: String,
    notes: Option<String>,
    published_at: Option<String>,
    mode: &'static str,
    downloaded: bool,
}

pub(crate) fn release_mode(raw: &serde_json::Value) -> &'static str {
    match raw.get("mode").and_then(serde_json::Value::as_str) {
        Some("auto") => "auto",
        _ => "offer",
    }
}

fn describe(update: &Update, downloaded: bool) -> AvailableUpdate {
    AvailableUpdate {
        version: update.version.clone(),
        notes: update.body.clone().filter(|notes| !notes.trim().is_empty()),
        // The release server sends RFC 3339; the plugin's parsed date is not needed.
        published_at: update
            .raw_json
            .get("pub_date")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned),
        mode: release_mode(&update.raw_json),
        downloaded,
    }
}

#[tauri::command]
pub fn app_update_status(
    app: tauri::AppHandle,
    window: super::CallerWebview,
) -> Result<UpdateStatus, String> {
    super::ensure_main_webview(&window)?;
    let reason = current_disabled_reason(&app);
    Ok(UpdateStatus {
        enabled: reason.is_none(),
        reason,
        current_version: app.package_info().version.to_string(),
        platform: platform(),
    })
}

/// Asks the release server whether an administrator published a newer version.
#[tauri::command]
pub async fn app_update_check(
    app: tauri::AppHandle,
    window: super::CallerWebview,
    state: tauri::State<'_, AppUpdateState>,
) -> Result<Option<AvailableUpdate>, String> {
    super::ensure_main_webview(&window)?;
    if let Some(reason) = current_disabled_reason(&app) {
        return Err(reason.into());
    }
    let _busy = BusyGuard::acquire(&state)?;
    let identifier = app.config().identifier.clone();
    let device_key = tauri::async_runtime::spawn_blocking(move || {
        super::device_key::read_device_key(&identifier)
    })
    .await
    .map_err(|_| "device_key_unavailable".to_string())??
    .ok_or_else(|| "device_key_missing".to_string())?;
    let endpoint: tauri::Url = format!("{}{UPDATE_PATH}", base_url())
        .parse()
        .map_err(|_| "update_endpoint_invalid".to_string())?;
    let updater = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|error| error.to_string())?
        .header("Authorization", format!("Bearer {device_key}"))
        .map_err(|error| error.to_string())?
        .timeout(Duration::from_secs(60 * 30))
        .build()
        .map_err(|error| error.to_string())?;
    let found = updater.check().await.map_err(|error| error.to_string())?;
    let mut inner = state.lock()?;
    let Some(update) = found else {
        inner.update = None;
        inner.downloaded = None;
        inner.install_on_exit = None;
        return Ok(None);
    };
    let same = inner
        .update
        .as_ref()
        .is_some_and(|previous| previous.version == update.version);
    if !same {
        inner.downloaded = None;
        inner.install_on_exit = None;
    }
    let described = describe(&update, same && inner.downloaded.is_some());
    inner.update = Some(update);
    Ok(Some(described))
}

/// Downloads the update and verifies its signature; progress goes to the main window.
#[tauri::command]
pub async fn app_update_download(
    app: tauri::AppHandle,
    window: super::CallerWebview,
    state: tauri::State<'_, AppUpdateState>,
) -> Result<(), String> {
    super::ensure_main_webview(&window)?;
    let _busy = BusyGuard::acquire(&state)?;
    let update = {
        let inner = state.lock()?;
        if inner.downloaded.is_some() {
            return Ok(());
        }
        inner
            .update
            .clone()
            .ok_or_else(|| "no_update".to_string())?
    };
    let progress = app.clone();
    let mut received = 0_u64;
    let mut reported = 0_u64;
    let bytes = update
        .download(
            move |chunk, total| {
                received += chunk as u64;
                if received - reported >= PROGRESS_STEP_BYTES || Some(received) == total {
                    reported = received;
                    let _ = progress.emit_to(
                        "main",
                        "luczor://app-update-progress",
                        serde_json::json!({ "received": received, "total": total }),
                    );
                }
            },
            || {},
        )
        .await
        .map_err(|error| error.to_string())?;
    let mut inner = state.lock()?;
    if inner
        .update
        .as_ref()
        .is_some_and(|current| current.version == update.version)
    {
        inner.downloaded = Some(bytes);
    }
    Ok(())
}

/// Installs the downloaded update. Returns `installed` (restart pending) or
/// `restarting` (Windows: the app quits gracefully and the installer restarts it).
#[tauri::command]
pub async fn app_update_install(
    app: tauri::AppHandle,
    window: super::CallerWebview,
    state: tauri::State<'_, AppUpdateState>,
) -> Result<&'static str, String> {
    super::ensure_main_webview(&window)?;
    let _busy = BusyGuard::acquire(&state)?;
    let (update, bytes) = {
        let inner = state.lock()?;
        let update = inner
            .update
            .clone()
            .ok_or_else(|| "no_update".to_string())?;
        let bytes = inner
            .downloaded
            .clone()
            .ok_or_else(|| "update_not_downloaded".to_string())?;
        (update, bytes)
    };
    match platform() {
        Platform::Windows => {
            state.lock()?.install_on_exit = Some(true);
            crate::request_app_quit(app);
            Ok("restarting")
        }
        Platform::Linux => {
            let version = update.version.clone();
            tauri::async_runtime::spawn_blocking(move || install_deb(&bytes, &version))
                .await
                .map_err(|_| "package_install_failed".to_string())??;
            super::install_state::mark_updated();
            Ok("installed")
        }
        Platform::Macos => {
            tauri::async_runtime::spawn_blocking(move || update.install(bytes))
                .await
                .map_err(|_| "package_install_failed".to_string())?
                .map_err(|error| error.to_string())?;
            super::install_state::mark_updated();
            Ok("installed")
        }
        Platform::Other => Err("unsupported_installation".into()),
    }
}

/// Windows: install the downloaded update when the user quits Luczor next time.
#[tauri::command]
pub fn app_update_install_on_exit(
    window: super::CallerWebview,
    state: tauri::State<'_, AppUpdateState>,
    enabled: bool,
) -> Result<(), String> {
    super::ensure_main_webview(&window)?;
    let mut inner = state.lock()?;
    if !enabled {
        inner.install_on_exit = None;
        return Ok(());
    }
    if platform() != Platform::Windows {
        return Err("install_on_exit_windows_only".into());
    }
    if inner.downloaded.is_none() {
        return Err("update_not_downloaded".into());
    }
    if inner.install_on_exit.is_none() {
        inner.install_on_exit = Some(false);
    }
    Ok(())
}

/// Runs from the final exit event after the graceful quit finished. Only a quit
/// that went through the graceful path installs; an OS logoff never starts the
/// installer half-way.
pub(crate) fn install_on_exit<R: Runtime>(app: &tauri::AppHandle<R>, graceful: bool) {
    if !graceful || platform() != Platform::Windows {
        return;
    }
    let Some(state) = app.try_state::<AppUpdateState>() else {
        return;
    };
    let pending = state.lock().ok().and_then(|mut inner| {
        let restart = inner.install_on_exit.take()?;
        Some((inner.update.clone()?, inner.downloaded.take()?, restart))
    });
    if let Some((update, bytes, restart)) = pending {
        // On success the plugin starts the NSIS installer and exits this process.
        if let Err(error) = update.restart_after_install(restart).install(bytes) {
            eprintln!("[luczor] Update konnte nicht installiert werden: {error}");
        }
    }
}

/// A Debian package archive starts with the `ar` magic.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn is_deb(bytes: &[u8]) -> bool {
    bytes.starts_with(b"!<arch>\n")
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn safe_version(version: &str) -> bool {
    !version.is_empty()
        && version.len() <= 32
        && version
            .chars()
            .all(|character| character.is_ascii_digit() || character == '.')
}

/// pkexec reports a dismissed or refused authorization with 126 or 127.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn deb_install_error(code: Option<i32>) -> String {
    match code {
        Some(126 | 127) => "authorization_cancelled".into(),
        Some(code) => format!("package_install_failed:{code}"),
        None => "package_install_failed".into(),
    }
}

#[cfg(target_os = "linux")]
fn install_deb(bytes: &[u8], version: &str) -> Result<(), String> {
    use std::os::unix::fs::DirBuilderExt;
    if !is_deb(bytes) {
        return Err("invalid_package".into());
    }
    if !safe_version(version) {
        return Err("invalid_version".into());
    }
    let directory = std::env::temp_dir().join(format!("luczor-update-{}", uuid::Uuid::new_v4()));
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&directory)
        .map_err(|error| format!("package_write_failed:{error}"))?;
    let file = directory.join(format!("luczor_{version}.deb"));
    let result = std::fs::write(&file, bytes)
        .map_err(|error| format!("package_write_failed:{error}"))
        .and_then(|()| {
            // apt (unlike dpkg -i) installs dependencies a newer version adds.
            std::process::Command::new("pkexec")
                .args([
                    "env",
                    "DEBIAN_FRONTEND=noninteractive",
                    "apt-get",
                    "install",
                    "-y",
                    "--no-install-recommends",
                ])
                .arg(&file)
                .status()
                .map_err(|error| match error.kind() {
                    std::io::ErrorKind::NotFound => "pkexec_missing".to_string(),
                    _ => format!("package_install_failed:{error}"),
                })
        })
        .and_then(|status| {
            if status.success() {
                Ok(())
            } else {
                Err(deb_install_error(status.code()))
            }
        });
    let _ = std::fs::remove_dir_all(&directory);
    result
}

#[cfg(not(target_os = "linux"))]
fn install_deb(_bytes: &[u8], _version: &str) -> Result<(), String> {
    Err("unsupported_installation".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::utils::config::BundleType;

    #[test]
    fn updates_are_disabled_outside_signed_production_packages() {
        let ok = |platform, bundle| {
            disabled_reason(false, true, PRODUCTION_IDENTIFIER, platform, bundle)
        };
        assert_eq!(ok(Platform::Windows, Some(BundleType::Nsis)), None);
        assert_eq!(ok(Platform::Linux, Some(BundleType::Deb)), None);
        assert_eq!(ok(Platform::Macos, Some(BundleType::App)), None);
        assert_eq!(ok(Platform::Macos, Some(BundleType::Dmg)), None);
        assert_eq!(
            disabled_reason(
                true,
                true,
                PRODUCTION_IDENTIFIER,
                Platform::Linux,
                Some(BundleType::Deb)
            ),
            Some("development_build")
        );
        assert_eq!(
            disabled_reason(
                false,
                false,
                PRODUCTION_IDENTIFIER,
                Platform::Linux,
                Some(BundleType::Deb)
            ),
            Some("updater_not_configured")
        );
        assert_eq!(
            disabled_reason(
                false,
                true,
                "de.luczor.desktop.local-test",
                Platform::Windows,
                Some(BundleType::Nsis)
            ),
            Some("test_identity")
        );
        for (platform, bundle) in [
            (Platform::Linux, Some(BundleType::AppImage)),
            (Platform::Linux, Some(BundleType::Rpm)),
            (Platform::Windows, Some(BundleType::Msi)),
            (Platform::Linux, None),
            (Platform::Other, Some(BundleType::Deb)),
        ] {
            assert_eq!(ok(platform, bundle), Some("unsupported_installation"));
        }
    }

    #[test]
    fn only_an_explicit_auto_release_installs_without_asking() {
        assert_eq!(release_mode(&serde_json::json!({ "mode": "auto" })), "auto");
        for raw in [
            serde_json::json!({ "mode": "offer" }),
            serde_json::json!({ "mode": "AUTO" }),
            serde_json::json!({ "mode": 1 }),
            serde_json::json!({}),
            serde_json::Value::Null,
        ] {
            assert_eq!(release_mode(&raw), "offer");
        }
    }

    #[test]
    fn endpoint_uses_the_plugin_placeholders_of_the_release_contract() {
        assert_eq!(
            UPDATE_PATH,
            "/api/v1/desktop/update/{{target}}-{{arch}}-{{bundle_type}}/{{current_version}}"
        );
        assert!(base_url().starts_with("https://") || base_url().starts_with("http://"));
        assert!(!base_url().ends_with('/'));
    }

    #[test]
    fn debian_install_rejects_foreign_data_and_unsafe_versions() {
        assert!(is_deb(b"!<arch>\ndebian-binary"));
        assert!(!is_deb(b"MZ\x90\x00"));
        assert!(!is_deb(b""));
        assert!(safe_version("2.10.0"));
        for version in [
            "",
            "2.9.4; rm -rf /",
            "../2.9.4",
            "2.9.4-beta",
            &"9".repeat(33),
        ] {
            assert!(!safe_version(version), "{version}");
        }
    }

    #[test]
    fn refused_authorization_is_reported_separately() {
        assert_eq!(deb_install_error(Some(126)), "authorization_cancelled");
        assert_eq!(deb_install_error(Some(127)), "authorization_cancelled");
        assert_eq!(deb_install_error(Some(100)), "package_install_failed:100");
        assert_eq!(deb_install_error(None), "package_install_failed");
    }
}
