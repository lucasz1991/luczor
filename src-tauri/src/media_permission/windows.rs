//! WebView2 already prompts for camera/microphone and owns the remembered decision.
//! Run all COM work, including its completion callbacks, on the webview's UI thread.
use super::{DeviceKind, PermissionDecision, PermissionStatus};
use std::time::Duration;
use tauri::async_runtime::{channel, Sender};
use tauri::Manager;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2PermissionSettingCollectionView, ICoreWebView2Profile4, ICoreWebView2_13,
    COREWEBVIEW2_PERMISSION_KIND_CAMERA, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
    COREWEBVIEW2_PERMISSION_STATE_ALLOW, COREWEBVIEW2_PERMISSION_STATE_DEFAULT,
    COREWEBVIEW2_PERMISSION_STATE_DENY,
};
use webview2_com::{
    CoTaskMemPWSTR, GetNonDefaultPermissionSettingsCompletedHandler,
    SetPermissionStateCompletedHandler,
};
use windows_webview::core::{Interface, Result as ComResult, PWSTR};

const UNAVAILABLE: &str = "media_permission_profile_unavailable";

async fn with_profile<T: Send + 'static>(
    webview: &tauri::Webview,
    operation: impl FnOnce(ICoreWebView2Profile4, Sender<Result<T, String>>) -> ComResult<()>
        + Send
        + 'static,
) -> Result<T, String> {
    let (send, mut receive) = channel(1);
    webview
        .with_webview(move |platform| {
            let result = unsafe {
                platform.controller().CoreWebView2().and_then(|core| {
                    let profile = core.cast::<ICoreWebView2_13>()?.Profile()?.cast()?;
                    operation(profile, send.clone())
                })
            };
            if result.is_err() {
                let _ = send.try_send(Err(UNAVAILABLE.to_owned()));
            }
        })
        .map_err(|_| UNAVAILABLE.to_owned())?;
    tokio::time::timeout(Duration::from_secs(5), receive.recv())
        .await
        .map_err(|_| UNAVAILABLE.to_owned())?
        .ok_or_else(|| UNAVAILABLE.to_owned())?
}

fn same_origin(stored: &str, requested: &str) -> bool {
    tauri::Url::parse(stored).is_ok_and(|url| {
        url.origin().ascii_serialization() == requested
            && url.path() == "/"
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
    })
}

fn permission_status(
    settings: &ICoreWebView2PermissionSettingCollectionView,
    origin: &str,
) -> ComResult<PermissionStatus> {
    let mut status = PermissionStatus {
        camera: PermissionDecision::Prompt,
        microphone: PermissionDecision::Prompt,
    };
    unsafe {
        let mut count = 0;
        settings.Count(&mut count)?;
        for i in 0..count {
            let setting = settings.GetValueAtIndex(i)?;
            let mut kind = Default::default();
            setting.PermissionKind(&mut kind)?;
            let field = match kind {
                COREWEBVIEW2_PERMISSION_KIND_CAMERA => &mut status.camera,
                COREWEBVIEW2_PERMISSION_KIND_MICROPHONE => &mut status.microphone,
                _ => continue,
            };
            let mut raw = PWSTR::null();
            setting.PermissionOrigin(&mut raw)?;
            if !same_origin(&CoTaskMemPWSTR::from(raw).to_string(), origin) {
                continue;
            }
            let mut value = Default::default();
            setting.PermissionState(&mut value)?;
            *field = match value {
                COREWEBVIEW2_PERMISSION_STATE_ALLOW => PermissionDecision::Granted,
                COREWEBVIEW2_PERMISSION_STATE_DENY => PermissionDecision::Denied,
                _ => PermissionDecision::Prompt,
            };
        }
    }
    Ok(status)
}

pub(super) async fn status(
    webview: &tauri::Webview,
    origin: String,
) -> Result<PermissionStatus, String> {
    with_profile(webview, move |profile, send| {
        let handler = GetNonDefaultPermissionSettingsCompletedHandler::create(Box::new(
            move |result, settings| {
                let result = result
                    .ok()
                    .and(settings)
                    .and_then(|settings| permission_status(&settings, &origin).ok())
                    .ok_or_else(|| UNAVAILABLE.to_owned());
                let _ = send.try_send(result);
                Ok(())
            },
        ));
        unsafe { profile.GetNonDefaultPermissionSettings(&handler) }
    })
    .await
}

pub(super) async fn forget(
    webview: &tauri::Webview,
    origin: String,
    kind: DeviceKind,
) -> Result<(), String> {
    let app = webview.app_handle().clone();
    with_profile(webview, move |profile, send| {
        let handler = SetPermissionStateCompletedHandler::create(Box::new(move |result| {
            // A late successful reset must still stop live tracks in other windows.
            if result.is_ok() {
                super::notify(&app, kind, PermissionDecision::Prompt);
            }
            let _ = send.try_send(result.map_err(|_| UNAVAILABLE.to_owned()));
            Ok(())
        }));
        let uri = CoTaskMemPWSTR::from(origin.as_str());
        let kind = match kind {
            DeviceKind::Camera => COREWEBVIEW2_PERMISSION_KIND_CAMERA,
            DeviceKind::Microphone => COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
        };
        unsafe {
            profile.SetPermissionState(
                kind,
                *uri.as_ref().as_pcwstr(),
                COREWEBVIEW2_PERMISSION_STATE_DEFAULT,
                &handler,
            )
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::same_origin;

    #[test]
    fn permission_list_selects_the_exact_application_origin() {
        let origin = "http://tauri.localhost";
        assert!(same_origin("http://tauri.localhost:80/", origin));
        for other in [
            "https://tauri.localhost",
            "http://tauri.localhost:8080",
            "http://tauri.localhost.example",
            "http://x@tauri.localhost",
            "http://tauri.localhost/resource",
        ] {
            assert!(!same_origin(other, origin));
        }
    }
}
