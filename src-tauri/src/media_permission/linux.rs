use super::{
    document_origin, linux_grants, notify, DeviceKind, PermissionDecision, PermissionStatus,
    CHAT_PLAYGROUND_LABEL, MAIN_WEBVIEW_LABEL,
};
use glib::{translate::ToGlibPtr, Cast};
use gtk::prelude::{DialogExt, DialogExtManual, GtkWindowExt, WidgetExt};
use std::{cell::Cell, path::PathBuf, rc::Rc};
use tauri::{Manager, Url};
use webkit2gtk::{
    LoadEvent, MediaCaptureState, PermissionRequestExt, SettingsExt, UserMediaPermissionRequest,
    UserMediaPermissionRequestExt, WebViewExt,
};

const STORAGE_ERROR: &str = "media_permission_profile_unavailable";

fn storage(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_local_data_dir().map_err(|_| STORAGE_ERROR)?;
    std::fs::create_dir_all(&dir).map_err(|_| STORAGE_ERROR)?;
    Ok(dir.join("media-permissions.sqlite3"))
}

pub(super) fn status(webview: &tauri::Webview, origin: &str) -> Result<PermissionStatus, String> {
    linux_grants::available(&storage(webview.app_handle())?, origin)
        .map(|snapshot| snapshot.status())
        .map_err(|_| STORAGE_ERROR.into())
}

pub(super) fn forget(
    webview: &tauri::Webview,
    origin: &str,
    kind: DeviceKind,
) -> Result<PermissionStatus, String> {
    let app = webview.app_handle();
    let state = linux_grants::forget(&storage(app)?, origin, kind).map_err(|_| STORAGE_ERROR)?;
    notify(app, kind, PermissionDecision::Prompt);
    for label in [MAIN_WEBVIEW_LABEL, CHAT_PLAYGROUND_LABEL] {
        if let Some(view) = app.get_webview(label) {
            // End active capture in WebKit too. An idle page can retain its
            // transient WebKit permission until navigation or cache expiry.
            view.with_webview(move |platform| match kind {
                DeviceKind::Camera => platform
                    .inner()
                    .set_camera_capture_state(MediaCaptureState::None),
                DeviceKind::Microphone => platform
                    .inner()
                    .set_microphone_capture_state(MediaCaptureState::None),
            })
            .map_err(|_| "media_permission_capture_stop_failed")?;
        }
    }
    Ok(state)
}

pub fn attach(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let app = window.app_handle().clone();
    let dev = cfg!(dev)
        .then(|| window.config().build.dev_url.clone())
        .flatten();
    window.with_webview(move |platform| {
        let view = platform.inner();
        if let Some(settings) = WebViewExt::settings(&view) {
            settings.set_enable_media_stream(true);
        }
        let navigation = Rc::new(Cell::new(0u64));
        let nav = navigation.clone();
        view.connect_load_changed(move |_, event| {
            if event == LoadEvent::Started {
                nav.set(nav.get().wrapping_add(1));
            }
        });
        view.connect_permission_request(move |view, request| {
            let Some(media) = request.downcast_ref::<UserMediaPermissionRequest>() else {
                return false;
            };
            // WebKitGTK exposes display capture separately since 2.34. The
            // pinned Rust binding exports that query only in its FFI module.
            if unsafe {
                webkit2gtk::ffi::webkit_user_media_permission_is_for_display_device(
                    media.to_glib_none().0,
                )
            } != 0
            {
                request.deny();
                return true;
            }
            let (device, kinds): (_, &'static [DeviceKind]) =
                match (media.is_for_video_device(), media.is_for_audio_device()) {
                    (true, true) => (
                        "Kamera und Mikrofon",
                        &[DeviceKind::Camera, DeviceKind::Microphone],
                    ),
                    (true, false) => ("die Kamera", &[DeviceKind::Camera]),
                    (false, true) => ("das Mikrofon", &[DeviceKind::Microphone]),
                    _ => {
                        request.deny();
                        return true;
                    }
                };
            let document = view.uri();
            let origin = document
                .as_deref()
                .and_then(|uri| Url::parse(uri).ok())
                .and_then(|url| document_origin(&url, dev.as_ref(), false));
            let parent = view
                .toplevel()
                .and_then(|widget| widget.downcast::<gtk::Window>().ok());
            let (Some(origin), Some(parent)) = (origin, parent) else {
                request.deny();
                return true;
            };

            let store = storage(&app).ok().and_then(|path| {
                linux_grants::available(&path, &origin)
                    .ok()
                    .map(|snapshot| (path, snapshot))
            });
            if store
                .as_ref()
                .is_some_and(|(_, current)| current.allows(kinds))
            {
                request.allow();
                return true;
            }
            let dialog = gtk::MessageDialog::new(
                Some(&parent),
                gtk::DialogFlags::MODAL | gtk::DialogFlags::DESTROY_WITH_PARENT,
                gtk::MessageType::Question,
                gtk::ButtonsType::None,
                &format!("Darf Luczor auf {device} zugreifen?"),
            );
            dialog.add_button("Ablehnen", gtk::ResponseType::Cancel);
            dialog.add_button("Diesmal erlauben", gtk::ResponseType::Accept);
            if store.is_some() {
                dialog.add_button(
                    "Auf diesem Gerät erlauben und merken",
                    gtk::ResponseType::Yes,
                );
            }
            dialog.set_default_response(gtk::ResponseType::Cancel);
            let request = request.clone();
            let view = view.clone();
            let app = app.clone();
            let navigation = navigation.clone();
            let document_generation = navigation.get();
            glib::MainContext::default().spawn_local(async move {
                let decision = dialog.run_future().await;
                let remember = decision == gtk::ResponseType::Yes;
                let approved =
                    matches!(decision, gtk::ResponseType::Yes | gtk::ResponseType::Accept)
                        && view.uri() == document
                        && navigation.get() == document_generation
                        && match store {
                            Some((path, snapshot)) => {
                                linux_grants::confirm(&path, &origin, kinds, snapshot, remember)
                                    .unwrap_or(false)
                            }
                            // The storage may be inaccessible. The native dialog
                            // offered only an explicit one-time decision in this case.
                            None => !remember,
                        };
                if approved {
                    request.allow();
                    if remember {
                        for kind in kinds {
                            notify(&app, *kind, PermissionDecision::Granted);
                        }
                    }
                } else {
                    request.deny();
                }
                dialog.close();
            });
            true
        });
    })
}
