//! Media permissions are local to the trusted app document and its browser profile.
use crate::commands::{chat_playground::CHAT_PLAYGROUND_LABEL, MAIN_WEBVIEW_LABEL};
use serde::{Deserialize, Serialize};
use tauri::{Emitter, EventTarget, Manager, Url};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(any(target_os = "linux", test))]
mod linux_grants;
#[cfg(windows)]
mod windows;
#[cfg(target_os = "linux")]
pub use linux::attach;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DeviceKind {
    Camera,
    Microphone,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PermissionDecision {
    #[default]
    Prompt,
    Granted,
    Denied,
}

#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub struct PermissionStatus {
    camera: PermissionDecision,
    microphone: PermissionDecision,
}

// Custom protocols have an opaque url::Origin. In particular two different
// custom hosts must never share a key derived from the string "null".
fn document_origin(url: &Url, dev_url: Option<&Url>, windows_protocol: bool) -> Option<String> {
    if !matches!(url.path(), "/" | "/index.html")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    if !windows_protocol
        && url.scheme() == "tauri"
        && url.host_str() == Some("localhost")
        && url.port().is_none()
    {
        return Some("tauri://localhost".into());
    }
    if windows_protocol
        && matches!(url.scheme(), "http" | "https")
        && url.host_str() == Some("tauri.localhost")
        && url.port().is_none()
    {
        return Some(url.origin().ascii_serialization());
    }
    dev_url
        .filter(|base| {
            matches!(base.scheme(), "http" | "https")
                && matches!(base.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
                && base.origin() == url.origin()
        })
        .map(|_| url.origin().ascii_serialization())
}

fn caller_origin(webview: &tauri::Webview) -> Result<String, String> {
    if !matches!(webview.label(), MAIN_WEBVIEW_LABEL | CHAT_PLAYGROUND_LABEL) {
        return Err("media_permission_untrusted_document".into());
    }
    let url = webview
        .url()
        .map_err(|_| "media_permission_untrusted_document")?;
    let dev = cfg!(dev)
        .then_some(webview.config().build.dev_url.as_ref())
        .flatten();
    document_origin(&url, dev, cfg!(windows))
        .ok_or_else(|| "media_permission_untrusted_document".into())
}

fn notify(app: &tauri::AppHandle, kind: DeviceKind, state: PermissionDecision) {
    for label in [MAIN_WEBVIEW_LABEL, CHAT_PLAYGROUND_LABEL] {
        let _ = app.emit_to(
            EventTarget::webview(label),
            "luczor://media-permission-changed",
            serde_json::json!({ "kind": kind, "state": state }),
        );
    }
}

#[tauri::command]
pub async fn media_permission_status(webview: tauri::Webview) -> Result<PermissionStatus, String> {
    let origin = caller_origin(&webview)?;
    #[cfg(windows)]
    return windows::status(&webview, origin).await;
    #[cfg(target_os = "linux")]
    return linux::status(&webview, &origin);
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = origin;
        Err("media_permission_profile_unavailable".into())
    }
}

#[tauri::command]
pub async fn media_permission_forget(
    webview: tauri::Webview,
    kind: DeviceKind,
) -> Result<PermissionStatus, String> {
    let origin = caller_origin(&webview)?;
    #[cfg(windows)]
    {
        windows::forget(&webview, origin.clone(), kind).await?;
        windows::status(&webview, origin).await
    }
    #[cfg(target_os = "linux")]
    {
        linux::forget(&webview, &origin, kind)
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = (origin, kind);
        Err("media_permission_profile_unavailable".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_application_documents_can_ask_for_devices() {
        let dev = Url::parse("http://127.0.0.1:1420").unwrap();
        let origin = |uri, windows| document_origin(&Url::parse(uri).unwrap(), Some(&dev), windows);
        assert_eq!(
            origin("tauri://localhost/index.html#chat-playground", false).as_deref(),
            Some("tauri://localhost")
        );
        assert_eq!(
            origin("http://127.0.0.1:1420/", false).as_deref(),
            Some("http://127.0.0.1:1420")
        );
        assert_eq!(
            origin("http://tauri.localhost/", true).as_deref(),
            Some("http://tauri.localhost")
        );
        assert_eq!(
            origin("https://tauri.localhost/", true).as_deref(),
            Some("https://tauri.localhost")
        );
        assert!(origin("http://tauri.localhost/", false).is_none());
        assert!(origin("tauri://localhost/", true).is_none());
        for uri in [
            "http://127.0.0.1:1421/",
            "tauri://localhost/untrusted.html",
            "https://example.com/index.html",
            "file:///index.html",
            "tauri://external/index.html",
            "tauri://user@localhost/",
            "https://x@tauri.localhost/",
            "http://tauri.localhost:3001/",
            "https://tauri.localhost.example/",
        ] {
            for windows in [true, false] {
                assert!(origin(uri, windows).is_none(), "{uri}");
            }
        }
        assert!(document_origin(&dev, None, false).is_none());
    }
}
