//! WebKitGTK denies unhandled user-media requests. Attach only to Luczor's
//! application webviews. External pages run in a different playground webview.
use tauri::Url;

fn trusted_document(uri: &str, dev_url: Option<&Url>) -> bool {
    let Ok(url) = Url::parse(uri) else {
        return false;
    };
    if !matches!(url.path(), "/" | "/index.html")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return false;
    }
    (url.scheme() == "tauri" && url.host_str() == Some("localhost") && url.port().is_none())
        || dev_url.is_some_and(|base| {
            matches!(base.scheme(), "http" | "https")
                && matches!(base.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
                && base.origin() == url.origin()
        })
}

#[cfg(target_os = "linux")]
pub fn attach(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use glib::Cast;
    use gtk::prelude::{DialogExt, DialogExtManual, GtkWindowExt, WidgetExt};
    use tauri::Manager;
    use webkit2gtk::{
        PermissionRequestExt, SettingsExt, UserMediaPermissionRequest,
        UserMediaPermissionRequestExt, WebViewExt,
    };
    let dev = cfg!(dev)
        .then(|| window.config().build.dev_url.clone())
        .flatten();
    window.with_webview(move |platform| {
        let view = platform.inner();
        if let Some(settings) = WebViewExt::settings(&view) {
            settings.set_enable_media_stream(true);
        }
        view.connect_permission_request(move |view, request| {
            let Some(media) = request.downcast_ref::<UserMediaPermissionRequest>() else {
                return false;
            };
            let device = match (media.is_for_video_device(), media.is_for_audio_device()) {
                (true, true) => "Kamera und Mikrofon",
                (true, false) => "Kamera",
                (false, true) => "Mikrofon",
                _ => return false,
            };
            let document = view.uri();
            let parent = view
                .toplevel()
                .and_then(|widget| widget.downcast::<gtk::Window>().ok());
            if parent.is_none()
                || !document
                    .as_deref()
                    .is_some_and(|uri| trusted_document(uri, dev.as_ref()))
            {
                request.deny();
                return true;
            }
            let dialog = gtk::MessageDialog::new(
                parent.as_ref(),
                gtk::DialogFlags::MODAL | gtk::DialogFlags::DESTROY_WITH_PARENT,
                gtk::MessageType::Question,
                gtk::ButtonsType::None,
                &format!("Darf Luczor jetzt auf {device} zugreifen?"),
            );
            dialog.add_button("Ablehnen", gtk::ResponseType::Cancel);
            dialog.add_button("Diesmal erlauben", gtk::ResponseType::Accept);
            dialog.set_default_response(gtk::ResponseType::Cancel);
            let request = request.clone();
            let view = view.clone();
            glib::MainContext::default().spawn_local(async move {
                if dialog.run_future().await == gtk::ResponseType::Accept && view.uri() == document
                {
                    request.allow();
                } else {
                    request.deny();
                }
                dialog.close();
            });
            true
        });
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_application_documents_can_ask_for_devices() {
        let dev = Url::parse("http://127.0.0.1:1420").unwrap();
        assert!(trusted_document("tauri://localhost/", None));
        assert!(trusted_document(
            "tauri://localhost/index.html#chat-playground",
            None
        ));
        assert!(trusted_document("http://127.0.0.1:1420/", Some(&dev)));
        for uri in [
            "http://127.0.0.1:1421/",
            "tauri://localhost/untrusted.html",
            "https://example.com/index.html",
            "file:///index.html",
            "tauri://external/index.html",
            "tauri://user@localhost/",
        ] {
            assert!(!trusted_document(uri, Some(&dev)));
        }
        assert!(!trusted_document("http://127.0.0.1:1420/", None));
    }
}
