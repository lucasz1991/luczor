//! Opt-in native regression: isolated profile, hidden main window, loopback-only page.
use super::*;
use crate::commands::{execution, project_workspace, workflow_browser};
use std::io::{Read, Write};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc,
};
use std::time::Duration;

fn caller(app: &AppHandle) -> CallerWebview {
    let webview = app.get_webview("main").expect("probe main renderer");
    CallerWebview {
        window: webview.window(),
        webview,
    }
}

#[test]
#[ignore = "Creates an isolated hidden native WebView2 session; run explicitly with --test-threads=1"]
fn native_browser_panel_smoke() {
    native_probe(false, false, false);
}

#[test]
#[ignore = "Creates a unique loopback-only native test profile; visibility is opt-in"]
fn native_browser_isolated_acceptance() {
    native_probe(false, false, true);
}

#[test]
#[ignore = "Creates an isolated hidden native research/WebView2 session; run explicitly with --test-threads=1"]
fn native_research_smoke() {
    native_probe(true, false, false);
}

#[test]
#[ignore = "Reads/downloads the public Python robots.txt with native TLS; run explicitly"]
fn native_research_live_smoke() {
    native_probe(true, true, false);
}

fn native_probe(research_only: bool, live_public: bool, isolated_acceptance: bool) {
    let visible =
        isolated_acceptance && std::env::var("LUCZOR_BROWSER_PROBE_VISIBLE").as_deref() == Ok("1");
    let manual_seconds = if visible {
        std::env::var("LUCZOR_BROWSER_PROBE_MANUAL_SECONDS")
            .ok()
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0)
            .min(300)
    } else {
        0
    };
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let host = listener.local_addr().unwrap().to_string();
    let shutdown = Arc::new(AtomicBool::new(false));
    let server_stop = shutdown.clone();
    let server_host = host.clone();
    let server = std::thread::spawn(move || {
        // Connections that are never answered, to test a page whose resource hangs.
        let mut unanswered = Vec::new();
        while !server_stop.load(Ordering::Acquire) {
            if let Ok((mut socket, _)) = listener.accept() {
                // Windows hands the listener's non-blocking mode to the accepted socket. Reading
                // before the request arrived would then answer it with the wrong page.
                let _ = socket.set_nonblocking(false);
                let _ = socket.set_read_timeout(Some(Duration::from_secs(1)));
                let mut request = [0u8; 4096];
                let _ = socket.read(&mut request);
                let request = String::from_utf8_lossy(&request);
                if isolated_acceptance && request.starts_with("GET /navigation-failure ") {
                    // Synthetic, loopback-only failed navigation: close without HTTP
                    // response so the native engine supplies its own failure code.
                    let _ = socket.shutdown(std::net::Shutdown::Both);
                    continue;
                }
                let alternate = server_host.replace("127.0.0.1", "localhost");
                let (mime, page) = if isolated_acceptance {
                    if request.starts_with("GET /probe-download.txt ") {
                        ("text/plain", "Luczor synthetic download\n".to_string())
                    } else {
                        (
                            "text/html",
                            include_str!("../../../tests/native/browser-isolated-fixture.html")
                                .to_string(),
                        )
                    }
                } else if request.starts_with("GET /never.png ") {
                    unanswered.push(socket);
                    continue;
                } else if request.starts_with("GET /control ") {
                    (
                        "text/html",
                        include_str!("../../../tests/native/browser-control-fixture.html")
                            .to_string(),
                    )
                } else if request.starts_with("GET /control-async ") {
                    std::thread::sleep(Duration::from_millis(1200));
                    ("text/plain", "Antwort vom Server".to_string())
                } else if request.starts_with("GET /control-slow ") {
                    std::thread::sleep(Duration::from_millis(1500));
                    (
                        "text/html",
                        "<!doctype html><title>Slow</title><h1 id='hit'>Slow page arrived</h1>"
                            .to_string(),
                    )
                } else if request.starts_with("GET /control-search?") {
                    let query: String = request
                        .split_once("q=")
                        .map(|(_, rest)| rest)
                        .unwrap_or("")
                        .chars()
                        .take_while(|c| c.is_ascii_alphanumeric())
                        .collect();
                    (
                        "text/html",
                        format!(
                            "<!doctype html><title>Search</title><h1 id='hit'>Search: {query}</h1>"
                        ),
                    )
                } else if request.starts_with("GET /control-hang ") {
                    (
                        "text/html",
                        "<!doctype html><title>Hang</title><h1>Usable</h1><button>Ready</button><img src='/never.png' alt=''>"
                            .to_string(),
                    )
                } else if request.starts_with("GET /asset.js ") {
                    (
                        "application/javascript",
                        "document.getElementById('cross').textContent='Cross-domain asset loaded';"
                            .to_string(),
                    )
                } else if request.starts_with("GET /frame ") {
                    (
                        "text/html",
                        "<!doctype html><label>Frame field<input></label>".to_string(),
                    )
                } else {
                    ("text/html", format!("<!doctype html><html><body><h1>Browser probe</h1><label>Name<input id='name'></label><button id='apply' onclick=\"document.getElementById('result').textContent=document.getElementById('name').value\">Apply</button><p id='result'>Pending</p><p id='cross'>Waiting</p><div id='shadow'></div><iframe src='/frame'></iframe><iframe src='http://{alternate}/frame'></iframe><canvas></canvas><script>window.__luczorDomV1={{refs:'page-controlled'}};document.getElementById('shadow').attachShadow({{mode:'open'}}).innerHTML='<button onclick=\"this.textContent=String.fromCharCode(68,111,110,101)\">Shadow action</button>';</script><script src='http://{alternate}/asset.js'></script></body></html>"))
                };
                let response = format!("HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",page.len(),page);
                let _ = socket.write_all(response.as_bytes());
            } else {
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    });
    let id = if isolated_acceptance {
        std::env::var("LUCZOR_BROWSER_PROBE_RUN_ID")
            .ok()
            .map(|id| uuid::Uuid::parse_str(&id).expect("probe run ID must be a UUID"))
            .unwrap_or_else(uuid::Uuid::new_v4)
            .to_string()
    } else {
        uuid::Uuid::new_v4().to_string()
    };
    let root = std::env::temp_dir().join(format!("luczor-browser-probe-{id}"));
    // Reusing a supplied run ID must never silently reuse a previous browser profile.
    std::fs::create_dir(&root).expect("probe run must use a new temporary workspace");
    println!("NATIVE_BROWSER_PROBE_RUN: id={id} root={}", root.display());
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = format!("de.luczor.browserprobe.{}", id.replace('-', ""));
    context.config_mut().app.windows.clear();
    let (sender, receiver) = mpsc::sync_channel(1);
    let app = tauri::Builder::default()
        .plugin(crate::commands::desktop_control::feedback_plugin())
        .any_thread()
        .setup(move |app| {
            if isolated_acceptance {
                // Model an unplugged desktop monitor in this unique test profile.
                // Internal DOM browsing must work while desktop capture stays denied.
                let config_root = app.path().app_config_dir()?;
                std::fs::create_dir_all(&config_root)?;
                let config = crate::commands::desktop_control::DesktopControlConfig {
                    monitor: Some(crate::commands::desktop_control::MonitorSelection {
                        id: u32::MAX,
                        name: format!("synthetic-unavailable-monitor-{id}"),
                        stable_id: None,
                    }),
                    ..Default::default()
                };
                std::fs::write(
                    config_root.join("desktop-control.json"),
                    serde_json::to_vec(&config)?,
                )?;
            }
            crate::commands::desktop_control::initialize(app.handle());
            tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::External("about:blank".parse().unwrap()),
            )
            .title(format!("Luczor — ISOLIERTER BROWSERTEST — {id}"))
            .visible(visible)
            .inner_size(1100.0, 760.0)
            .build()?;
            let app = app.handle().clone();
            let watchdog = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(45 + manual_seconds));
                watchdog.exit(2);
            });
            tauri::async_runtime::spawn(async move {
                let result = if isolated_acceptance {
                    acceptance::run(&app, &root, &host, &id, visible, manual_seconds).await
                } else {
                    probe(&app, &root, &host, research_only, live_public).await
                };
                let exit_code = if result.is_ok() { 0 } else { 1 };
                match &result {
                    Ok(()) if research_only => println!("NATIVE_RESEARCH_SESSION_OK: isolated native research acceptance completed"),
                    Ok(()) if isolated_acceptance => println!("NATIVE_BROWSER_PROBE_OK: isolated native browser acceptance; see acceptance.json for individual stages and manual status"),
                    Ok(()) => println!("NATIVE_BROWSER_PROBE_OK: child view, semantic scan/refs, isolated world, open shadow root, frames, cross-domain resources/download, local file, stale-ref refusal, form fill/click/read, navigation, collapse/restore, caller isolation, cleanup"),
                    Err(error) => eprintln!("NATIVE_BROWSER_PROBE_FAILED: {error}"),
                }
                let _ = sender.send(result);
                app.exit(exit_code);
            });
            Ok(())
        })
        .build(context)
        .unwrap();
    app.run(|_, _| {});
    shutdown.store(true, Ordering::Release);
    server.join().unwrap();
    receiver
        .recv_timeout(Duration::from_secs(2))
        .expect("native probe deadline")
        .expect("native browser contract");
}

#[path = "browser_panel_acceptance.rs"]
mod acceptance;

async fn probe(
    app: &AppHandle,
    root: &std::path::Path,
    host: &str,
    research_only: bool,
    live_public: bool,
) -> Result<(), String> {
    let identity = uuid::Uuid::new_v4().to_string();
    let policy = json!({"sessionId":identity,"generation":1,"mode":"act","killSwitch":false});
    execution::execution_gate_update(caller(app), serde_json::from_value(policy.clone()).unwrap())
        .await?;
    if research_only {
        return research_probe(app, root, host, &identity, live_public).await;
    }
    let workspace = project_workspace::project_workspace_bind(
        caller(app),
        app.clone(),
        serde_json::from_value(json!({"principalId":"probe","projectId":"probe","rootPath":root}))
            .unwrap(),
    )
    .await?;
    let workspace = serde_json::to_value(workspace).unwrap();
    let run = uuid::Uuid::new_v4().to_string();
    let scope = json!({"principalId":"probe","projectId":"probe","expectedRootPath":workspace["rootPath"],"expectedWorkspaceUpdatedAt":workspace["updatedAt"],"runId":run});
    let execution = json!({"sessionId":identity,"generation":1,"workflowExecutionId":run});
    crate::commands::desktop_control_smoke::run(app, execution.clone()).await?;
    let base = json!({"scope":scope,"execution":execution,"automated":true});
    let action = |name: &str, fields: Value| {
        let mut value = base.clone();
        value["action"] = json!(name);
        for (key, item) in fields.as_object().unwrap() {
            value[key] = item.clone();
        }
        serde_json::from_value(value).unwrap()
    };
    let opened = serde_json::to_value(
        workflow_browser::wf_browser_action(
            app.clone(),
            caller(app),
            action("open", json!({"url":format!("http://{host}/first")})),
        )
        .await?,
    )
    .unwrap();
    let browser = app
        .get_webview(BROWSER_WEBVIEW_LABEL)
        .ok_or("probe browser missing")?;
    assert_eq!(
        browser.window().label(),
        "main",
        "browser must be a child of main"
    );
    // The main renderer must remain callable with a second webview attached.
    assert!(browser_panel_status(caller(app), app.clone()).await?["open"] == true);
    let placement = |visible| PanelLayout {
        visible,
        project_id: "probe".into(),
        left: 550.0,
        top: 110.0,
        width: 520.0,
        height: 570.0,
        zoom: 0.5,
        ..Default::default()
    };
    browser_panel_layout(caller(app), app.clone(), placement(true)).await?;
    assert_eq!(
        browser
            .bounds()
            .map_err(|e| e.to_string())?
            .size
            .to_logical::<f64>(1.0)
            .width,
        520.0
    );
    let started = std::time::Instant::now();
    let scan =
        workflow_browser::wf_browser_action(app.clone(), caller(app), action("scan", json!({})))
            .await?;
    assert!(scan.data["elements"]
        .as_array()
        .unwrap()
        .iter()
        .any(|el| el["name"] == "Name"));
    assert!(scan.data["frames"]
        .as_array()
        .unwrap()
        .iter()
        .any(|frame| frame["status"] == "dom_unavailable"));
    let apply_ref = scan.data["elements"]
        .as_array()
        .unwrap()
        .iter()
        .find(|el| el["name"] == "Apply")
        .unwrap()["ref"]
        .clone();
    let shadow_ref = scan.data["elements"]
        .as_array()
        .unwrap()
        .iter()
        .find(|el| el["name"] == "Shadow action")
        .unwrap()["ref"]
        .clone();
    workflow_browser::wf_browser_action(
        app.clone(),
        caller(app),
        action("click", json!({"selector":shadow_ref})),
    )
    .await?;
    let shadow = workflow_browser::wf_browser_action(
        app.clone(),
        caller(app),
        action("scan", json!({"query":"Done"})),
    )
    .await?;
    assert_eq!(shadow.data["elements"].as_array().unwrap().len(), 1);
    let cross = workflow_browser::wf_browser_action(
        app.clone(),
        caller(app),
        action("read", json!({"selector":"#cross"})),
    )
    .await?;
    assert_eq!(cross.data["text"], "Cross-domain asset loaded");
    println!(
        "DOM_PROBE_SCAN_AND_SHADOW_MS={}",
        started.elapsed().as_millis()
    );
    workflow_browser::wf_browser_action(
        app.clone(),
        caller(app),
        action(
            "fill",
            json!({"sessionId":opened["sessionId"],"selector":"label=Name","value":"Luczor probe"}),
        ),
    )
    .await?;
    workflow_browser::wf_browser_action(
        app.clone(),
        caller(app),
        action(
            "click",
            json!({"sessionId":opened["sessionId"],"selector":apply_ref}),
        ),
    )
    .await?;
    let read = workflow_browser::wf_browser_action(
        app.clone(),
        caller(app),
        action(
            "read",
            json!({"sessionId":opened["sessionId"],"selector":"#result"}),
        ),
    )
    .await?;
    assert_eq!(
        serde_json::to_value(read).unwrap()["data"]["text"],
        "Luczor probe"
    );
    browser_panel_layout(caller(app), app.clone(), placement(false)).await?;
    assert!(
        app.get_webview(BROWSER_WEBVIEW_LABEL).is_some(),
        "collapse must preserve session"
    );
    browser_panel_layout(caller(app), app.clone(), placement(true)).await?;
    let navigated = workflow_browser::wf_browser_action(
        app.clone(),
        caller(app),
        action(
            "navigate",
            json!({"sessionId":opened["sessionId"],"url":format!("http://{host}/second")}),
        ),
    )
    .await?;
    assert!(serde_json::to_value(navigated).unwrap()["url"]
        .as_str()
        .unwrap()
        .ends_with("/second"));
    let stale = workflow_browser::wf_browser_action(
        app.clone(),
        caller(app),
        action("click", json!({"selector":apply_ref})),
    )
    .await;
    assert!(matches!(stale,Err(ref error) if error.code() == "browser_ref_stale"));
    let downloaded = workflow_browser::wf_browser_action(app.clone(),caller(app),action("download",json!({"url":format!("http://{}/asset.js",host.replace("127.0.0.1","localhost")),"name":"cross-domain.js"}))).await?;
    assert!(downloaded.data["bytes"].as_u64().unwrap() > 0);
    let local = root.join("Local ä #1.html");
    std::fs::write(
        &local,
        "<!doctype html><h1>Local file loaded</h1><button>Local action</button>",
    )
    .map_err(|e| e.to_string())?;
    workflow_browser::wf_browser_action(
        app.clone(),
        caller(app),
        action("navigate", json!({"url":local})),
    )
    .await?;
    let local_scan =
        workflow_browser::wf_browser_action(app.clone(), caller(app), action("scan", json!({})))
            .await?;
    assert!(local_scan.data["elements"]
        .as_array()
        .unwrap()
        .iter()
        .any(|el| el["name"] == "Local action"));
    let file_download = workflow_browser::wf_browser_action(
        app.clone(),
        caller(app),
        action("download", json!({"url":local,"name":"local.html"})),
    )
    .await?;
    assert!(file_download.data["bytes"].as_u64().unwrap() > 0);
    control_probe(app, host, &base).await?;
    let foreign = CallerWebview {
        window: browser.window(),
        webview: browser,
    };
    assert!(
        browser_panel_status(foreign, app.clone()).await.is_err(),
        "page cannot use host commands"
    );
    workflow_browser::wf_browser_cleanup(
        app.clone(),
        caller(app),
        serde_json::from_value(scope).unwrap(),
    )
    .await?;
    assert!(app.get_webview(BROWSER_WEBVIEW_LABEL).is_none());
    research_probe(app, root, host, &identity, false).await?;
    Ok(())
}

/// Browser control as a person uses it, in the real WebView2: forms without a button, Enter,
/// page dialogs, a banner over a button, a slow link and a page whose image never arrives.
async fn control_probe(app: &AppHandle, host: &str, base: &Value) -> Result<(), String> {
    let act = |name: &str, fields: Value| {
        let mut value = base.clone();
        value["action"] = json!(name);
        for (key, item) in fields.as_object().unwrap() {
            value[key] = item.clone();
        }
        let app = app.clone();
        async move {
            workflow_browser::wf_browser_action(
                app.clone(),
                caller(&app),
                serde_json::from_value(value).unwrap(),
            )
            .await
        }
    };
    let control = format!("http://{host}/control");
    let text = |selector: &'static str| {
        let read = act("read", json!({"selector":selector}));
        async move {
            read.await
                .map(|result| result.data["text"].as_str().unwrap_or("").to_string())
        }
    };
    let find = |scan: &Value, role: &str, name: &str| -> Option<Value> {
        scan["elements"]
            .as_array()?
            .iter()
            .find(|el| el["role"] == role && el["name"] == name)
            .cloned()
    };

    act("navigate", json!({"url":control})).await?;
    let scan = act("scan", json!({"limit":100})).await?.data;
    assert!(
        find(&scan, "button", "Anmelden").is_some(),
        "submit caption: {scan}"
    );
    assert!(
        find(&scan, "combobox", "Interesse").is_some(),
        "label of a wrapped select: {scan}"
    );
    assert_eq!(
        find(&scan, "checkbox", "AGB akzeptieren").expect("hidden checkbox by its label")
            ["checked"],
        false
    );
    assert!(
        find(&scan, "clickable", "Mehr laden").is_some(),
        "div with onclick: {scan}"
    );
    assert!(
        scan["navigationFrom"].as_u64().is_some_and(|from| from > 0),
        "menu links are listed after the content: {scan}"
    );
    assert!(scan_hides_field_content(&scan));

    // A banner over a button: fast refusal with the reason, then the banner is offered.
    let started = std::time::Instant::now();
    let covered = act("click", json!({"selector":"#buy"})).await;
    assert!(
        matches!(covered, Err(ref error) if error.code() == "browser_target_covered"),
        "covered click"
    );
    assert!(
        started.elapsed() < Duration::from_secs(6),
        "covered click must fail quickly"
    );
    let scan = act("scan", json!({"limit":100})).await?.data;
    let accept = scan["overlay"]["elements"]
        .as_array()
        .and_then(|elements| elements.iter().find(|el| el["name"] == "Alle akzeptieren"))
        .unwrap_or_else(|| panic!("banner must be reported with its button: {scan}"))["ref"]
        .clone();
    act("click", json!({"selector":accept})).await?;
    act("click", json!({"selector":"#buy"})).await?;
    assert_eq!(text("#buy").await?, "Gekauft");
    assert!(act("scan", json!({})).await?.data.get("overlay").is_none());

    // Page dialogs are answered instead of blocking the browser.
    let started = std::time::Instant::now();
    let alert = act("click", json!({"selector":"#al"})).await?;
    assert_eq!(alert.data["dialogs"][0]["type"], "alert", "{}", alert.data);
    assert_eq!(alert.data["dialogs"][0]["message"], "Hinweis");
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "alert must not block"
    );
    assert_eq!(text("#out").await?, "Alert bestaetigt");
    let refused = act("click", json!({"selector":"#cf"})).await?;
    assert_eq!(
        refused.data["dialogs"][0]["answer"], "cancelled",
        "{}",
        refused.data
    );
    assert_eq!(text("#out").await?, "Abgelehnt");
    let accepted = act("click", json!({"selector":"#cf","acceptDialog":true})).await?;
    assert_eq!(
        accepted.data["dialogs"][0]["answer"], "accepted",
        "{}",
        accepted.data
    );
    assert_eq!(text("#out").await?, "Bestaetigt");
    // The answer of one action never carries over to the next.
    let again = act("click", json!({"selector":"#cf"})).await?;
    assert_eq!(again.data["dialogs"][0]["answer"], "cancelled");

    // Controls that plain click() does not reach.
    act("click", json!({"selector":"#md"})).await?;
    assert_eq!(
        act("scan", json!({"query":"Mein Konto"})).await?.data["elements"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "menu that opens on mousedown"
    );
    act(
        "click",
        json!({"selector":"role=checkbox[name=\"AGB akzeptieren\"]"}),
    )
    .await?;
    let scan = act("scan", json!({"query":"AGB"})).await?.data;
    assert_eq!(
        find(&scan, "checkbox", "AGB akzeptieren").unwrap()["checked"],
        true
    );
    act("click", json!({"selector":"text=Mehr laden"})).await?;
    assert_eq!(text("#out").await?, "Zusatz geladen");
    act(
        "select",
        json!({"selector":"label=Interesse","value":"Garten"}),
    )
    .await?;
    act(
        "fill",
        json!({"selector":"label=E-Mail","value":"probe@example.test"}),
    )
    .await?;
    let scan = act("scan", json!({"limit":100})).await?.data;
    assert_eq!(
        find(&scan, "combobox", "Interesse").unwrap()["selected"],
        "Garten"
    );
    let mail = find(&scan, "textbox", "E-Mail").unwrap();
    assert_eq!(mail["filled"], true);
    assert_eq!(mail["type"], "email");
    assert!(scan_hides_field_content(&scan));

    // A search box without a button: fill and send in one step.
    let sent = act(
        "fill",
        json!({"selector":"role=textbox[name=\"Produkte suchen\"]","value":"Stichsaege","submit":true}),
    )
    .await?;
    assert_eq!(sent.data["submitted"], "form_submitted", "{}", sent.data);
    assert_eq!(sent.data["settle"]["arrived"], true, "{}", sent.data);
    assert!(
        sent.url.contains("/control-search?q=Stichsaege"),
        "{}",
        sent.url
    );
    assert_eq!(text("#hit").await?, "Search: Stichsaege");

    // Enter on the focused field.
    act("navigate", json!({"url":control})).await?;
    act(
        "fill",
        json!({"selector":"role=textbox[name=\"Produkte suchen\"]","value":"Koffer"}),
    )
    .await?;
    let entered = act("press", json!({"key":"Enter"})).await?;
    assert_eq!(entered.data["effect"], "form_submitted", "{}", entered.data);
    assert!(
        entered.url.contains("/control-search?q=Koffer"),
        "{}",
        entered.url
    );
    let unknown = act("press", json!({"key":"F13"})).await;
    assert!(matches!(unknown, Err(ref error) if error.code() == "workflow_browser_key_invalid"));

    // A link to a slow page: the action returns when the new page is there.
    act("navigate", json!({"url":control})).await?;
    let started = std::time::Instant::now();
    let slow = act("click", json!({"selector":"role=link[name=\"Langsam\"]"})).await?;
    assert!(
        slow.url.ends_with("/control-slow"),
        "{} {}",
        slow.url,
        slow.data
    );
    assert_eq!(slow.data["settle"]["arrived"], true, "{}", slow.data);
    assert_eq!(slow.data["settle"]["loading"], false, "{}", slow.data);
    assert_eq!(text("#hit").await?, "Slow page arrived");
    println!(
        "CONTROL_PROBE_SLOW_LINK_MS={}",
        started.elapsed().as_millis()
    );

    // Pages that answer a click with a background request (Livewire, Vue, React): the
    // observation right after the click must show the answer, not the state before it.
    act("navigate", json!({"url":control})).await?;
    let started = std::time::Instant::now();
    let answered = act("click", json!({"selector":"#async"})).await?;
    let seen = act("read", json!({"selector":"#out"})).await?;
    assert_eq!(
        seen.data["text"], "Antwort vom Server",
        "{}",
        answered.data
    );
    assert_eq!(answered.data["settle"]["waiting"], false);
    println!(
        "CONTROL_PROBE_BACKGROUND_REQUEST_MS={}",
        started.elapsed().as_millis()
    );
    let moved = act("click", json!({"selector":"role=link[name=\"Zugaenge\"]"})).await?;
    assert!(
        moved.url.ends_with("/control-async-page"),
        "{} {}",
        moved.url,
        moved.data
    );
    assert_eq!(moved.data["settle"]["arrived"], true, "{}", moved.data);
    assert_eq!(text("#hit").await?, "Seite: Antwort vom Server");

    // A page whose image never arrives is usable instead of a navigation timeout.
    let started = std::time::Instant::now();
    let hang = act(
        "navigate",
        json!({"url":format!("http://{host}/control-hang")}),
    )
    .await?;
    assert_eq!(hang.data["readiness"], "interactive", "{}", hang.data);
    assert!(
        started.elapsed() < Duration::from_secs(10),
        "hanging resource"
    );
    let scan = act("scan", json!({})).await?.data;
    assert!(find(&scan, "button", "Ready").is_some(), "{scan}");
    println!(
        "CONTROL_PROBE_HANGING_PAGE_MS={}",
        started.elapsed().as_millis()
    );
    println!("NATIVE_BROWSER_CONTROL_OK: names and state, banner, dialogs, mousedown, hidden checkbox, select by label, submit, Enter, slow link, background request, in-page navigation, hanging resource");
    Ok(())
}

/// Field content never appears in a scan; only whether a field is filled.
fn scan_hides_field_content(scan: &Value) -> bool {
    !scan.to_string().contains("probe@example.test")
}

/// A free chat has no project-workspace row. Its approved output owns all research artifacts.
async fn research_probe(
    app: &AppHandle,
    root: &std::path::Path,
    host: &str,
    session: &str,
    live_public: bool,
) -> Result<(), String> {
    use crate::commands::{research, workflow_image};
    let run = uuid::Uuid::new_v4().to_string();
    let scope = json!({"projectId":"free-chat-space","conversationId":"free-chat","runId":run});
    execution::execution_scope_register(
        caller(app),
        serde_json::from_value(json!({
            "sessionId":session,"generation":1,"scope":scope,"scopeGeneration":1,"mode":"act"
        }))
        .unwrap(),
    )?;
    let permit = json!({"sessionId":session,"generation":1,"scope":scope,"scopeGeneration":1});
    let mut prepare = json!({"principalId":"probe","projectId":"free-chat-space","chatId":"free-chat",
        "runId":run,"target":"central","centralRoot":root.join("research-output"),"slug":"native-proof","title":"Native proof","execution":permit});
    let preview = research::research_preview(
        app.clone(),
        caller(app),
        serde_json::from_value(prepare.clone()).unwrap(),
    )
    .await?;
    assert!(
        !std::path::Path::new(&preview.root_path).exists(),
        "preview is read-only"
    );
    prepare["expectedRootPath"] = json!(preview.root_path);
    let binding = research::research_prepare(
        app.clone(),
        caller(app),
        serde_json::from_value(prepare.clone()).unwrap(),
    )
    .await?;
    let write = research::research_write(app.clone(), caller(app), serde_json::from_value(json!({"runId":run,"path":"bericht.md","content":"# Native proof\n","execution":permit})).unwrap()).await?;
    let write = serde_json::to_value(write).unwrap();
    let verified = research::research_verify(app.clone(), caller(app), serde_json::from_value(json!({"runId":run,"files":[{"path":"bericht.md","sha256":write["sha256"]}],"execution":permit})).unwrap()).await?;
    assert_eq!(verified["ok"], true);
    let mut other = permit.clone();
    other["scope"]["conversationId"] = json!("foreign-chat");
    assert!(research::research_read(
        app.clone(),
        caller(app),
        serde_json::from_value(json!({"runId":run,"path":"bericht.md","execution":other})).unwrap()
    )
    .await
    .is_err());
    let mut browser_permit = permit.clone();
    browser_permit["workflowExecutionId"] = json!(run);
    let terminal = crate::commands::local_tasks::wf_run_script(app.clone(), caller(app), serde_json::from_value(json!({
        "scope":binding.workflow_scope,"execution":browser_permit,"runtime":"node",
        "code":"process.stdout.write(JSON.stringify({cwd:process.cwd(),message:'research-native-proof'}))",
        "timeout_seconds":20,"fullAccessAcknowledged":true
    })).unwrap()).await?;
    assert!(terminal.ok);
    let terminal_output: Value =
        serde_json::from_str(&terminal.stdout).map_err(|_| "probe_terminal_invalid")?;
    assert_eq!(
        std::path::Path::new(terminal_output["cwd"].as_str().unwrap()),
        std::path::Path::new(&binding.root_path)
    );
    assert_eq!(terminal_output["message"], "research-native-proof");
    let action = |name: &str, extra: Value| {
        let mut request = json!({"scope":binding.workflow_scope,"execution":browser_permit,"action":name,"automated":true});
        for (key, value) in extra.as_object().unwrap() {
            request[key] = value.clone();
        }
        serde_json::from_value(request).unwrap()
    };
    let source_url = if live_public {
        "https://www.python.org/robots.txt".to_string()
    } else {
        let fixture = root.join("research-fixture.html");
        std::fs::write(&fixture,"<!doctype html><title>Research fixture</title><main>Research source text with enough characters for multiple bounded evidence chunks. Unicode: ä 😀.</main>").map_err(|_|"probe_fixture_write_failed")?;
        tauri::Url::from_file_path(fixture)
            .map_err(|_| "probe_fixture_url_invalid")?
            .to_string()
    };
    eprintln!("NATIVE_RESEARCH_STAGE: browser open");
    workflow_browser::wf_browser_action(
        app.clone(),
        caller(app),
        action("open", json!({"url":source_url,"timeoutMs":30000})),
    )
    .await?;
    eprintln!("NATIVE_RESEARCH_STAGE: source chunks");
    let first = workflow_browser::wf_browser_action(
        app.clone(),
        caller(app),
        action("read", json!({"maxChars":10})),
    )
    .await?;
    assert_eq!(first.data["offset"], 0);
    assert!(first.data["nextOffset"].as_u64().unwrap() > 0);
    assert_eq!(first.data["contentSha256"].as_str().unwrap().len(), 64);
    let second = workflow_browser::wf_browser_action(
        app.clone(),
        caller(app),
        action(
            "read",
            json!({"offset":first.data["nextOffset"],"maxChars":10}),
        ),
    )
    .await?;
    assert_eq!(first.data["snapshotId"], second.data["snapshotId"]);
    if live_public {
        let downloaded=workflow_browser::wf_browser_action(app.clone(),caller(app),action("download",json!({"url":"https://www.python.org/robots.txt","name":"python-robots.txt","timeoutMs":30000}))).await?;
        let downloaded_id = downloaded.data["artifactId"]
            .as_str()
            .ok_or("probe_download_missing")?;
        let exported=research::research_export_artifact(app.clone(),caller(app),serde_json::from_value(json!({"runId":run,"artifactId":downloaded_id,"path":"downloads/python-robots.txt","execution":permit})).unwrap()).await?;
        assert_eq!(downloaded.data["sha256"], exported["sha256"]);
        assert!(downloaded.data["sourceUrl"]
            .as_str()
            .unwrap()
            .starts_with("https://www.python.org/"));
        assert!(downloaded.data["retrievedAt"].as_u64().unwrap() > 0);
        let text = research::research_read(
            app.clone(),
            caller(app),
            serde_json::from_value(
                json!({"runId":run,"path":"downloads/python-robots.txt","execution":permit}),
            )
            .unwrap(),
        )
        .await?;
        let text = serde_json::to_value(text).unwrap();
        assert!(text["content"].as_str().unwrap().contains("User-agent"));
        println!("NATIVE_RESEARCH_LIVE_WEB_OK: Python public robots.txt read and native HTTPS download/export/hash verified");
        // Same page and selector as the chat tool web_search. The search engine may
        // demand a human confirmation at any time, so this reports instead of failing.
        workflow_browser::wf_browser_action(
            app.clone(),
            caller(app),
            action(
                "navigate",
                json!({"url":"https://html.duckduckgo.com/html/?q=WebView2","timeoutMs":30000}),
            ),
        )
        .await?;
        let found = workflow_browser::wf_browser_action(
            app.clone(),
            caller(app),
            action("scan", json!({"selector":"a","limit":200})),
        )
        .await?;
        let hits = found.data["elements"].as_array().map_or(0, |items| {
            items
                .iter()
                .filter(|item| {
                    item["href"]
                        .as_str()
                        .is_some_and(|href| href.contains("uddg="))
                })
                .count()
        });
        println!(
            "NATIVE_RESEARCH_LIVE_SEARCH: {hits} result links, next offset {}",
            found.data["nextOffset"]
        );
    }
    assert!(
        workflow_browser::wf_browser_action(
            app.clone(),
            caller(app),
            action("download", json!({"url":format!("http://{host}/asset.js")}))
        )
        .await
        .is_err(),
        "automatic research downloads reject loopback"
    );
    eprintln!("NATIVE_RESEARCH_STAGE: shared artifacts");
    // Hidden WebView2 views cannot reliably capture a rendered screenshot. The
    // owned artifact/image handoff is exercised with a native PNG fixture; real
    // visible screenshot capture remains a separate installed-client check.
    use image::ImageEncoder;
    let mut png = Vec::new();
    image::codecs::png::PngEncoder::new(&mut png)
        .write_image(&[1, 2, 3, 255], 1, 1, image::ExtendedColorType::Rgba8)
        .map_err(|_| "probe_png_failed")?;
    let artifact = serde_json::to_value(crate::commands::workflow_artifacts::store(
        app,
        &binding.workflow_scope,
        &png,
        "image/png",
        "source.png",
        &|| binding.workflow_scope.check(app),
    )?)
    .map_err(|_| "probe_artifact_invalid")?;
    let id = artifact["artifactId"]
        .as_str()
        .ok_or("probe_screenshot_artifact_missing")?;
    let compared = workflow_image::wf_image_action(app.clone(), caller(app), serde_json::from_value(json!({
        "scope":binding.workflow_scope,"execution":browser_permit,"action":"compare","artifactId":id,"otherArtifactId":id
    })).unwrap()).await?;
    assert!(
        compared.is_object(),
        "browser and image use the same artifact owner"
    );
    let exported = research::research_export_artifact(
        app.clone(),
        caller(app),
        serde_json::from_value(
            json!({"runId":run,"artifactId":id,"path":"downloads/source.png","execution":permit}),
        )
        .unwrap(),
    )
    .await?;
    assert_eq!(exported["sha256"], artifact["sha256"]);
    let foreign = app.get_webview(BROWSER_WEBVIEW_LABEL).unwrap();
    assert!(research::research_write(
        app.clone(),
        CallerWebview {
            window: foreign.window(),
            webview: foreign
        },
        serde_json::from_value(
            json!({"runId":run,"path":"forbidden.md","content":"bad","execution":permit})
        )
        .unwrap()
    )
    .await
    .is_err());
    workflow_browser::wf_browser_cleanup(app.clone(), caller(app), binding.workflow_scope.clone())
        .await?;
    research::research_release(
        caller(app),
        serde_json::from_value(json!({"runId":run,"execution":permit})).unwrap(),
    )
    .await?;
    assert!(research::research_read(
        app.clone(),
        caller(app),
        serde_json::from_value(json!({"runId":run,"path":"bericht.md","execution":permit}))
            .unwrap()
    )
    .await
    .is_err());
    // Simulate a stopped first preparation after its owner marker but before its
    // private registry write; the exact marker can restore this owned binding.
    use sha2::{Digest, Sha256};
    let record = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "probe_store_missing")?
        .join("research-bindings")
        .join(format!(
            "{:x}.json",
            Sha256::digest(format!("probe\0{run}").as_bytes())
        ));
    std::fs::remove_file(record).map_err(|_| "probe_registry_remove_failed")?;
    prepare["resume"] = json!(true);
    let resumed = research::research_prepare(
        app.clone(),
        caller(app),
        serde_json::from_value(prepare).unwrap(),
    )
    .await?;
    assert_eq!(resumed, binding);
    let restored = research::research_read_artifact(
        app.clone(),
        caller(app),
        serde_json::from_value(json!({"runId":run,"artifactId":id,"execution":permit})).unwrap(),
    )
    .await?;
    assert_eq!(restored["artifact"]["sha256"], artifact["sha256"]);
    execution::execution_scope_revoke(
        caller(app),
        serde_json::from_value(
            json!({"sessionId":session,"generation":1,"scope":scope,"scopeGeneration":1}),
        )
        .unwrap(),
    )?;
    assert!(research::research_write(
        app.clone(),
        caller(app),
        serde_json::from_value(
            json!({"runId":run,"path":"late.md","content":"late","execution":permit})
        )
        .unwrap()
    )
    .await
    .is_err());
    research::research_release(
        caller(app),
        serde_json::from_value(json!({"runId":run,"execution":permit})).unwrap(),
    )
    .await?;
    println!("NATIVE_RESEARCH_PROBE_OK: free-chat output, preview, CAS/report/hash, wrong-owner refusal, source chunks, scoped Node cwd/output, shared browser/image scope, binary export, remote-view isolation, release/resume and revoked-write refusal");
    Ok(())
}
