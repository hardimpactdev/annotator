//! Helper cases ported from `apps/chrome/tests/unit/{companion,viewport,window-selection}.test.mjs`.
use super::framing::{encode, Decoder, FrameError, MAX_MESSAGE_BYTES};
use super::host::{ActiveSurface, Host};
use super::sanitize::document_url;
use super::server::sanitize_hit;
use super::surface::SurfaceFile;
use super::{browser_ancestor, is_browser, is_helper_launch, Config};
use crate::testutil::temp_dir;
use serde_json::{json, Value};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};

// MARK: Fixtures

type Responder = Box<dyn Fn(&Value) -> Vec<Vec<u8>> + Send + Sync>;

/// A helper session wired to a scripted extension over in-memory pipes.
struct Session {
    host: Arc<Host>,
    dir: PathBuf,
    /// Every message the helper sent to the extension.
    sent: Arc<Mutex<Vec<Value>>>,
    to_host: Arc<tokio::sync::Mutex<Option<DuplexStream>>>,
    reader: tokio::task::JoinHandle<()>,
    window_lookups: Arc<AtomicUsize>,
}

fn frame(message: Value) -> Vec<u8> {
    encode(&message).unwrap()
}

fn surface(generation: u64, bounds: Value, frame: Value) -> Value {
    json!({
        "surfaceId": "chrome-win-1-tab-2", "generation": generation, "documentGeneration": 1,
        "chromeWindowId": 1, "tabId": 2, "origin": "https://example.test", "pathname": "/demo",
        "documentUrl": "https://example.test/demo", "label": "Chrome",
        "windowBounds": bounds, "frame": frame, "zoom": 1,
    })
}

fn normal_surface() -> Value {
    surface(
        1,
        json!({"x": 0, "y": 25, "width": 1200, "height": 800}),
        json!({"x": 0, "y": 113, "width": 1200, "height": 712}),
    )
}

/// Activates every capture with `surface` and answers hits with a button.
fn activating(surface: Value) -> Responder {
    Box::new(move |message| match message["type"].as_str() {
        Some("capture_activate") => vec![frame(json!({
            "type": "capture_activated", "requestId": message["requestId"], "captureId": message["captureId"],
            "active": true, "matchedWindowId": message["targetWindows"][0]["windowId"], "surface": surface,
        }))],
        Some("hit_test_request") => vec![frame(json!({
            "type": "hit_test_response", "requestId": message["requestId"], "ok": true,
            "hit": {"tag": "BUTTON", "selector": "#cta", "html": "<button value='secret'>RAW</button>",
                "documentUrl": "https://user:pass@example.test/demo?token=leak#frag",
                "frame": {"x": 20, "y": 30, "width": 120, "height": 36},
                "frameCoordinateSpace": "surface", "surfaceKind": "browser"},
        }))],
        _ => vec![],
    })
}

async fn session_with(responder: Responder, tune: impl FnOnce(&mut Config)) -> Session {
    let dir = temp_dir("chrome-bridge");
    let window_lookups = Arc::new(AtomicUsize::new(0));
    let mut config = Config::new(dir.clone(), 54321);
    let lookups = window_lookups.clone();
    config.window_ids = Arc::new(move |_, _| {
        lookups.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Some(9001) })
    });
    tune(&mut config);
    let (host_in, to_host) = tokio::io::duplex(1 << 20);
    let (host_out, mut from_host) = tokio::io::duplex(1 << 20);
    let host = Host::start(config, host_out).await.unwrap();
    let to_host = Arc::new(tokio::sync::Mutex::new(Some(to_host)));
    let sent = Arc::new(Mutex::new(Vec::new()));
    let (writer, log) = (to_host.clone(), sent.clone());
    tokio::spawn(async move {
        let mut decoder = Decoder::default();
        let mut buffer = vec![0u8; 65536];
        while let Ok(count @ 1..) = from_host.read(&mut buffer).await {
            for message in decoder.push(&buffer[..count]).0 {
                log.lock().unwrap().push(message.clone());
                for reply in responder(&message) {
                    if let Some(pipe) = writer.lock().await.as_mut() {
                        let _ = pipe.write_all(&reply).await;
                    }
                }
            }
        }
    });
    let reader = tokio::spawn({
        let host = host.clone();
        async move { host.read(host_in).await }
    });
    Session {
        host,
        dir,
        sent,
        to_host,
        reader,
        window_lookups,
    }
}

async fn session(responder: Responder) -> Session {
    session_with(responder, |_| {}).await
}

impl Session {
    fn manifest(&self) -> Value {
        serde_json::from_slice(&std::fs::read(self.host.manifest_path()).unwrap()).unwrap()
    }

    fn token(&self) -> String {
        self.manifest()["control"]["token"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    fn sent(&self, kind: &str) -> Vec<Value> {
        self.sent
            .lock()
            .unwrap()
            .iter()
            .filter(|m| m["type"] == kind)
            .cloned()
            .collect()
    }

    async fn post(&self, path: &str, body: Value) -> (u16, Value) {
        let token = format!("Bearer {}", self.token());
        let (status, _, body) = self
            .raw(
                "POST",
                path,
                &[
                    ("Authorization", &token),
                    ("Content-Type", "application/json"),
                ],
                &body.to_string(),
            )
            .await;
        (status, serde_json::from_str(&body).unwrap_or(Value::Null))
    }

    /// One HTTP/1.1 request with exactly these headers, plus Host unless given.
    async fn raw(
        &self,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: &str,
    ) -> (u16, String, String) {
        let port = url::Url::parse(&self.host.url("/"))
            .unwrap()
            .port()
            .unwrap();
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        let mut request = format!(
            "{method} {path} HTTP/1.1\r\nConnection: close\r\nContent-Length: {}\r\n",
            body.len()
        );
        if !headers
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case("host"))
        {
            request.push_str(&format!("Host: 127.0.0.1:{port}\r\n"));
        }
        for (name, value) in headers {
            request.push_str(&format!("{name}: {value}\r\n"));
        }
        request.push_str("\r\n");
        request.push_str(body);
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = Vec::new();
        let _ = stream.read_to_end(&mut response).await;
        let response = String::from_utf8_lossy(&response).into_owned();
        let (head, body) = response.split_once("\r\n\r\n").unwrap_or((&response, ""));
        let status = head
            .split(' ')
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        (status, head.to_owned(), body.to_owned())
    }

    async fn hit(&self) -> (u16, Value) {
        self.post("/hit-test", json!({"surfaceId": "chrome-win-1-tab-2", "x": 40, "y": 150, "screenX": 40, "screenY": 150, "localX": 40, "localY": 37})).await
    }

    async fn close_stdin(&self) {
        self.to_host.lock().await.take();
    }

    async fn finish(self) {
        self.close_stdin().await;
        let _ = tokio::time::timeout(Duration::from_secs(2), self.reader).await;
        self.host.stop();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn wait_for(mut check: impl FnMut() -> bool) -> bool {
    for _ in 0..100 {
        if check() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    false
}

// MARK: Launch and processes

#[test]
fn helper_mode_starts_only_for_a_chrome_extension_origin() {
    assert!(is_helper_launch(Some(
        "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"
    )));
    assert!(!is_helper_launch(None));
    assert!(!is_helper_launch(Some("--parent-window=0")));
    assert!(!is_helper_launch(Some("https://example.test")));
}

#[test]
fn chrome_pid_is_the_first_browser_above_the_helper() {
    let table = |pid| match pid {
        300 => Some((200, "/usr/libexec/something".to_owned())),
        200 => Some((
            100,
            "/Applications/Google Chrome.app/Contents/Frameworks/Helpers/Google Chrome Helper"
                .to_owned(),
        )),
        100 => Some((
            1,
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".to_owned(),
        )),
        _ => None,
    };
    assert_eq!(browser_ancestor(300, table), 100);
    // No browser main process: the nearest Chrome-named process, then the start.
    let helpers_only =
        |pid| (pid == 50).then(|| (1, "/x/Google Chrome Helper (Renderer)".to_owned()));
    assert_eq!(browser_ancestor(50, helpers_only), 50);
    assert_eq!(browser_ancestor(7, |_| None), 7);
    assert!(is_browser(
        "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
    ));
    assert!(!is_browser("/bin/zsh"));
}

#[test]
fn tokens_are_random_256_bit_values() {
    let (a, b) = (
        super::random_token().unwrap(),
        super::random_token().unwrap(),
    );
    assert_eq!(a.len(), 43);
    assert_ne!(a, b);
}

// MARK: Framing

#[test]
fn decodes_frames_split_into_single_bytes() {
    let bytes = [
        frame(json!({"type": "hello", "version": 1})),
        frame(json!({"type": "pong", "ts": 42})),
    ]
    .concat();
    let mut decoder = Decoder::default();
    let mut received = Vec::new();
    for byte in &bytes {
        let (messages, error) = decoder.push(std::slice::from_ref(byte));
        assert_eq!(error, None);
        received.extend(messages);
    }
    assert_eq!(
        received,
        vec![
            json!({"type": "hello", "version": 1}),
            json!({"type": "pong", "ts": 42})
        ]
    );
}

#[test]
fn rejects_bad_lengths_and_json_and_waits_for_truncated_frames() {
    for length in [0u32, (MAX_MESSAGE_BYTES + 1) as u32, 65 * 1024] {
        let mut decoder = Decoder::default();
        assert_eq!(
            decoder.push(&length.to_le_bytes()),
            (vec![], Some(FrameError::Length(length)))
        );
        // After an error the decoder ignores the rest of the stream.
        assert_eq!(
            decoder.push(&frame(json!({"type": "pong"}))),
            (vec![], None)
        );
    }
    let mut bad_json = 3u32.to_le_bytes().to_vec();
    bad_json.extend_from_slice(b"{x}");
    assert_eq!(Decoder::default().push(&bad_json).1, Some(FrameError::Json));
    let whole = frame(json!({"type": "pong"}));
    let mut decoder = Decoder::default();
    assert_eq!(decoder.push(&whole[..whole.len() - 1]), (vec![], None));
    assert_eq!(
        decoder.push(&whole[whole.len() - 1..]).0,
        vec![json!({"type": "pong"})]
    );
    assert!(encode(&json!("x".repeat(MAX_MESSAGE_BYTES))).is_err());
}

// MARK: Sanitizing

#[test]
fn urls_keep_only_origin_and_path() {
    let clean = document_url(&json!(
        "https://alice:secret@app.example.test:8443/billing/plan?token=abc#section"
    ))
    .unwrap();
    assert_eq!(clean.origin, "https://app.example.test:8443");
    assert_eq!(clean.pathname, "/billing/plan");
    assert_eq!(
        clean.document_url,
        "https://app.example.test:8443/billing/plan"
    );
    for bad in [
        json!("chrome://extensions"),
        json!("chrome-extension://abc/popup.html"),
        json!("file:///etc/passwd"),
        json!("about:blank"),
        json!("javascript:alert(1)"),
        json!("data:text/html,hi"),
        json!("https://example.test/a\nb"),
        json!(""),
        Value::Null,
    ] {
        assert_eq!(document_url(&bad), None, "{bad}");
    }
    let long = document_url(&json!(format!(
        "https://example.test/{}?secret=1",
        "%20".repeat(400)
    )))
    .unwrap();
    assert!(long.document_url.len() <= 1000);
    assert!(
        long.pathname.ends_with("%20"),
        "never splits an escape: {}",
        &long.pathname[long.pathname.len() - 4..]
    );
}

#[test]
fn hits_drop_html_and_foreign_documents() {
    let expected = ActiveSurface {
        surface_id: "chrome-win-1-tab-1".into(),
        generation: json!(5),
        document_generation: json!(2),
        origin: "https://example.test".into(),
        pathname: "/pricing".into(),
    };
    let raw = json!({"tag": " BUTTON ", "html": "<b>secret</b>", "text": "  Buy \n  now ", "classes": ["a", 3, " "],
        "documentUrl": "https://u:p@example.test/pricing?x=1", "frame": {"x": 1, "y": 1, "width": 50, "height": 20},
        "webAnchor": {"version": 1, "pathname": "/other"}});
    let hit = sanitize_hit(&raw, "sess", &expected).unwrap();
    assert_eq!(hit["tag"], "button");
    assert_eq!(hit["text"], "Buy now");
    assert_eq!(hit["classes"], json!(["a"]));
    assert_eq!(hit.get("html"), None);
    assert_eq!(hit.get("webAnchor"), None);
    assert_eq!(hit["documentUrl"], "https://example.test/pricing");
    assert_eq!(
        (
            hit["sessionId"].clone(),
            hit["generation"].clone(),
            hit["documentGeneration"].clone()
        ),
        (json!("sess"), json!(5), json!(2))
    );
    let foreign = json!({"tag": "button", "documentUrl": "https://other.test/pricing", "frame": {"x": 1, "y": 1, "width": 50, "height": 20}});
    assert_eq!(sanitize_hit(&foreign, "sess", &expected), None);
}

// MARK: Surface file

#[test]
fn surface_files_are_private_and_cleared_only_by_their_session() {
    let dir = temp_dir("chrome-surface");
    let control = |session: &str| {
        json!({"sessionId": session, "activateUrl": "http://127.0.0.1:45678/capture/activate",
        "deactivateUrl": "http://127.0.0.1:45678/capture/deactivate", "token": "synthetic-token", "surfaceKind": "browser"})
    };
    let first = SurfaceFile::new(&dir, 43210, "sess-1");
    first.write_idle(&control("sess-1")).unwrap();
    first
        .write_active(
            json!({"id": "chrome-win-1-tab-2", "sessionId": "sess-1"}),
            &control("sess-1"),
        )
        .unwrap();
    assert_eq!(
        std::fs::metadata(&first.path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(
        std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
        0o700
    );
    let second = SurfaceFile::new(&dir, 43210, "sess-2");
    second.write_idle(&control("sess-2")).unwrap();
    assert!(
        !first.clear(),
        "an older session must not delete a newer session's file"
    );
    assert!(second.path.exists());
    assert!(second.clear());
    assert!(!second.path.exists());
    assert_eq!(
        std::fs::read_dir(&dir).unwrap().count(),
        0,
        "no temporary files remain"
    );
    let _ = std::fs::remove_dir_all(dir);
}

// MARK: Loopback API

#[tokio::test]
async fn the_api_refuses_browsers_strangers_and_bad_requests() {
    let s = session(activating(normal_surface())).await;
    let port = url::Url::parse(&s.host.url("/")).unwrap().port().unwrap();
    let token = format!("Bearer {}", s.token());
    let json_type = ("Content-Type", "application/json");
    let auth = ("Authorization", token.as_str());
    let body = r#"{"surfaceId":"chrome-win-1-tab-2","x":1,"y":1,"localX":1,"localY":1}"#;
    let wrong_host = format!("evil.test:{port}");
    // Status, method, path, headers, body.
    type Case<'a> = (u16, &'a str, &'a str, Vec<(&'a str, &'a str)>, String);
    let cases: Vec<Case> = vec![
        (401, "POST", "/hit-test", vec![json_type], body.into()),
        (
            401,
            "POST",
            "/hit-test",
            vec![json_type, ("Authorization", "Bearer wrong-token")],
            body.into(),
        ),
        (
            401,
            "POST",
            "/capture/activate",
            vec![
                json_type,
                ("Authorization", token.trim_start_matches("Bearer ")),
            ],
            "{}".into(),
        ),
        (
            403,
            "POST",
            "/hit-test",
            vec![json_type, auth, ("Origin", "https://evil.example")],
            body.into(),
        ),
        (
            403,
            "POST",
            "/capture/activate",
            vec![json_type, auth, ("Origin", "null")],
            "{}".into(),
        ),
        (
            403,
            "POST",
            "/hit-test",
            vec![json_type, auth, ("Sec-Fetch-Site", "cross-site")],
            body.into(),
        ),
        (
            403,
            "POST",
            "/hit-test",
            vec![json_type, auth, ("Sec-Fetch-Mode", "cors")],
            body.into(),
        ),
        (
            403,
            "POST",
            "/hit-test",
            vec![json_type, auth, ("Host", &wrong_host)],
            body.into(),
        ),
        (
            403,
            "POST",
            "/hit-test",
            vec![json_type, auth, ("Host", "localhost")],
            body.into(),
        ),
        (405, "GET", "/capture/deactivate", vec![auth], String::new()),
        (
            404,
            "POST",
            "/hit-test?debug=1",
            vec![json_type, auth],
            body.into(),
        ),
        (404, "POST", "/surfaces", vec![json_type, auth], body.into()),
        (
            415,
            "POST",
            "/hit-test",
            vec![auth, ("Content-Type", "text/plain")],
            body.into(),
        ),
        (
            413,
            "POST",
            "/hit-test",
            vec![json_type, auth],
            "x".repeat(5000),
        ),
        (
            400,
            "POST",
            "/hit-test",
            vec![json_type, auth],
            "{nope".into(),
        ),
        (
            400,
            "POST",
            "/hit-test",
            vec![json_type, auth],
            "[1]".into(),
        ),
        (
            400,
            "POST",
            "/hit-test",
            vec![json_type, auth],
            r#"{"surfaceId":"chrome-win-1-tab-2","x":"1"}"#.into(),
        ),
        (
            400,
            "POST",
            "/capture/activate",
            vec![json_type, auth],
            r#"{"captureId":5}"#.into(),
        ),
        (
            400,
            "POST",
            "/capture/activate",
            vec![json_type, auth],
            format!(r#"{{"captureId":"{}"}}"#, "c".repeat(129)),
        ),
        (
            400,
            "POST",
            "/capture/activate",
            vec![json_type, auth],
            r#"{"callerPid":-1}"#.into(),
        ),
        (
            400,
            "POST",
            "/capture/activate",
            vec![json_type, auth],
            r#"{"windows":[{"frame":{"x":0,"y":0,"width":1,"height":1}}]}"#.into(),
        ),
        // Idle: no active surface to hit.
        (409, "POST", "/hit-test", vec![json_type, auth], body.into()),
    ];
    for (expected, method, path, headers, body) in cases {
        let (status, head, _) = s.raw(method, path, &headers, &body).await;
        assert_eq!(status, expected, "{method} {path} {headers:?}");
        if expected == 405 {
            assert!(head.to_ascii_lowercase().contains("allow: post"), "{head}");
        }
    }
    let (_, head, _) = s
        .raw("POST", "/capture/deactivate", &[json_type, auth], "{}")
        .await;
    let head = head.to_ascii_lowercase();
    assert!(
        head.contains("cache-control: no-store")
            && head.contains("x-content-type-options: nosniff"),
        "{head}"
    );
    assert!(
        s.sent("hit_test_request").is_empty(),
        "refused requests never reach Chrome"
    );
    s.finish().await;
}

// MARK: Sessions

#[tokio::test]
async fn idle_activation_hit_test_deactivation_and_exit() {
    let s = session(activating(normal_surface())).await;
    assert!(wait_for(|| !s.sent("ready").is_empty()).await);
    let ready = s.sent.lock().unwrap()[0].clone();
    assert_eq!(
        ready,
        json!({"type": "ready", "version": 1, "sessionId": s.host.session_id, "chromePid": 54321})
    );
    assert!(
        !ready.to_string().contains(&s.token()),
        "the token never reaches the extension"
    );
    let idle = s.manifest();
    assert_eq!(idle["surfaces"], json!([]));
    assert_eq!(idle["control"]["surfaceKind"], "browser");
    assert!(
        !idle.to_string().contains("example.test"),
        "no URLs while idle"
    );
    assert!(
        s.sent("capture_activate").is_empty(),
        "no inspection while idle"
    );

    let window =
        json!({"windowId": 7777, "frame": {"x": 0, "y": 25, "width": 1200, "height": 800}});
    let (status, body) = s
        .post(
            "/capture/activate",
            json!({"captureId": "cap-1", "callerPid": std::process::id(), "windows": [window]}),
        )
        .await;
    assert_eq!(status, 200);
    assert_eq!(
        (
            body["active"].clone(),
            body["windowId"].clone(),
            body["generation"].clone()
        ),
        (json!(true), json!(7777), json!(1))
    );
    assert_eq!(
        s.window_lookups.load(Ordering::SeqCst),
        0,
        "a window hint needs no lookup"
    );
    let active = s.manifest();
    assert_eq!(active["surfaces"][0]["windowId"], 7777);
    assert_eq!(active["surfaces"][0]["hitTestUrl"], s.host.url("/hit-test"));

    let (status, hit) = s.hit().await;
    assert_eq!(status, 200);
    assert_eq!(hit["selector"], "#cta");
    assert_eq!(hit["tag"], "button");
    assert_eq!(hit["documentUrl"], "https://example.test/demo");
    assert_eq!(hit.get("html"), None);
    assert_eq!(hit["sessionId"], json!(s.host.session_id));
    let request = &s.sent("hit_test_request")[0];
    assert_eq!(
        (
            request["localX"].clone(),
            request["screenY"].clone(),
            request["captureId"].clone()
        ),
        (json!(40), json!(150), json!("cap-1"))
    );

    // A deactivation for another capture leaves cap-1 alone.
    assert_eq!(
        s.post("/capture/deactivate", json!({"captureId": "cap-old"}))
            .await
            .0,
        200
    );
    assert_eq!(s.manifest()["surfaces"].as_array().unwrap().len(), 1);
    let (status, body) = s
        .post("/capture/deactivate", json!({"captureId": "cap-1"}))
        .await;
    assert_eq!(
        (status, body),
        (
            200,
            json!({"active": false, "sessionId": s.host.session_id})
        )
    );
    assert_eq!(s.manifest()["surfaces"], json!([]));
    assert_eq!(s.sent("capture_deactivate").len(), 1);
    assert_eq!(s.hit().await.0, 409);

    // Chrome closes stdin: the helper stops and removes its file.
    s.close_stdin().await;
    assert!(wait_for(|| s.host.is_stopped()).await);
    assert!(!s.host.manifest_path().exists());
    s.finish().await;
}

#[tokio::test]
async fn stale_generations_and_captures_never_pass() {
    // The extension invalidates the surface while a hit is in flight.
    let navigating: Responder = Box::new(|message| match message["type"].as_str() {
        Some("hit_test_request") => vec![
            frame(
                json!({"type": "surface_update", "active": false, "captureId": message["captureId"], "reason": "navigated"}),
            ),
            frame(
                json!({"type": "hit_test_response", "requestId": message["requestId"], "ok": true,
                "hit": {"tag": "a", "documentUrl": "https://example.test/demo", "frame": {"x": 1, "y": 1, "width": 9, "height": 9}}}),
            ),
        ],
        _ => activating(normal_surface())(message),
    });
    let s = session(navigating).await;
    assert_eq!(
        s.post("/capture/activate", json!({"captureId": "cap-a"}))
            .await
            .1["active"],
        true
    );
    assert_eq!(s.hit().await.0, 409);
    assert_eq!(s.manifest()["surfaces"], json!([]));

    // A surface update for an old capture is ignored; one for the current capture is not.
    assert_eq!(
        s.post("/capture/activate", json!({"captureId": "cap-b"}))
            .await
            .1["active"],
        true
    );
    s.host.receive(
        json!({"type": "surface_update", "active": false, "captureId": "cap-a", "reason": "old"}),
    );
    assert_eq!(s.manifest()["surfaces"].as_array().unwrap().len(), 1);
    // A reply for an unknown request is ignored.
    s.host
        .receive(json!({"type": "hit_test_response", "requestId": "nope", "ok": true, "hit": {}}));
    s.host.receive(json!({"type": "surface_update", "active": false, "captureId": "cap-b", "reason": "tab_switched"}));
    assert_eq!(s.manifest()["surfaces"], json!([]));
    assert!(
        s.sent("capture_deactivate").is_empty(),
        "Chrome started the invalidation, so no echo"
    );
    // A hit for a surface that is no longer active.
    assert_eq!(
        s.post(
            "/hit-test",
            json!({"surfaceId": "chrome-win-9-tab-9", "x": 1, "y": 1, "localX": 1, "localY": 1})
        )
        .await
        .0,
        409
    );
    s.finish().await;
}

#[tokio::test]
async fn coalesced_viewport_refusal_keeps_its_reason_and_ends_the_capture() {
    let refusing: Responder = Box::new(|message| {
        match message["type"].as_str() {
        Some("hit_test_request") => vec![[
            frame(json!({"type": "hit_test_response", "requestId": message["requestId"], "ok": false, "reason": "ambiguous_viewport"})),
            frame(json!({"type": "surface_update", "active": false, "captureId": message["captureId"], "reason": "ambiguous_viewport"})),
        ]
        .concat()],
        _ => activating(normal_surface())(message),
    }
    });
    let s = session(refusing).await;
    assert_eq!(
        s.post("/capture/activate", json!({"captureId": "cap-coalesce"}))
            .await
            .1["active"],
        true
    );
    assert_eq!(s.hit().await, (409, json!({"error": "ambiguous_viewport"})));
    assert_eq!(s.manifest()["surfaces"], json!([]));
    assert_eq!(
        s.manifest()["control"]["sessionId"],
        json!(s.host.session_id)
    );
    s.finish().await;
}

#[test]
fn deadlines_stay_inside_the_surface_contract() {
    // docs/surfaces.md: Annotator waits 400 ms for an activation and 150 ms for a hit test.
    let deadlines = |config: &Config| {
        (
            config.activate_timeout.as_millis(),
            config.hit_timeout.as_millis(),
        )
    };
    let mut config = Config::new(temp_dir("chrome-bridge"), 54321);
    assert_eq!(deadlines(&config), (350, 120));
    for ignored in [None, Some(""), Some("0"), Some("-5"), Some("soon")] {
        config.use_test_deadline(ignored);
        assert_eq!(deadlines(&config), (350, 120), "{ignored:?}");
    }
    config.use_test_deadline(Some("10000"));
    assert_eq!(deadlines(&config), (10_000, 10_000));
}

#[tokio::test]
async fn silent_extension_times_out_hits_and_activations() {
    let silent_hits: Responder = Box::new(|message| match message["type"].as_str() {
        Some("hit_test_request") => vec![],
        _ => activating(normal_surface())(message),
    });
    let s = session(silent_hits).await;
    assert_eq!(
        s.post("/capture/activate", json!({"captureId": "cap-slow"}))
            .await
            .1["active"],
        true
    );
    let started = std::time::Instant::now();
    assert_eq!(s.hit().await, (504, json!({"error": "timeout"})));
    assert!(started.elapsed() < Duration::from_secs(1));
    s.finish().await;

    let s = session(Box::new(|_| vec![])).await;
    let (status, body) = s
        .post("/capture/activate", json!({"captureId": "cap-silent"}))
        .await;
    assert_eq!(
        (status, body["active"].clone(), body["reason"].clone()),
        (200, json!(false), json!("timeout"))
    );
    let deactivations = s.sent("capture_deactivate");
    assert_eq!(
        (
            deactivations[0]["captureId"].clone(),
            deactivations[0]["reason"].clone()
        ),
        (json!("cap-silent"), json!("timeout"))
    );
    assert_eq!(s.manifest()["surfaces"], json!([]));
    s.finish().await;
}

#[tokio::test]
async fn the_capture_lease_expires_back_to_idle() {
    let s = session_with(activating(normal_surface()), |c| {
        c.lease = Duration::from_millis(80)
    })
    .await;
    assert_eq!(
        s.post("/capture/activate", json!({"captureId": "cap-lease"}))
            .await
            .1["active"],
        true
    );
    assert_eq!(s.manifest()["surfaces"].as_array().unwrap().len(), 1);
    assert!(
        wait_for(|| s
            .sent("capture_deactivate")
            .iter()
            .any(|m| m["reason"] == "lease_expired"))
        .await
    );
    assert_eq!(s.manifest()["surfaces"], json!([]));
    s.finish().await;
}

#[tokio::test]
async fn an_exited_caller_ends_the_capture() {
    let s = session_with(activating(normal_surface()), |c| {
        c.caller_poll = Duration::from_millis(30)
    })
    .await;
    let mut child = std::process::Command::new("/usr/bin/true").spawn().unwrap();
    let pid = child.id();
    child.wait().unwrap();
    assert_eq!(
        s.post(
            "/capture/activate",
            json!({"captureId": "cap-caller", "callerPid": pid})
        )
        .await
        .1["active"],
        true
    );
    assert!(
        wait_for(|| s
            .sent("capture_deactivate")
            .iter()
            .any(|m| m["reason"] == "caller_exited"))
        .await
    );
    assert_eq!(s.manifest()["surfaces"], json!([]));
    s.finish().await;
}

#[tokio::test]
async fn a_bad_frame_from_chrome_stops_the_helper_and_removes_its_file() {
    let s = session(Box::new(|_| vec![])).await;
    assert!(s.host.manifest_path().exists());
    s.to_host
        .lock()
        .await
        .as_mut()
        .unwrap()
        .write_all(&0u32.to_le_bytes())
        .await
        .unwrap();
    assert!(wait_for(|| s.host.is_stopped()).await);
    assert!(!s.host.manifest_path().exists());
    s.finish().await;
}

#[tokio::test]
async fn hello_rewrites_the_idle_file_and_repeats_ready() {
    let s = session(Box::new(|_| vec![])).await;
    std::fs::remove_file(s.host.manifest_path()).unwrap();
    s.to_host
        .lock()
        .await
        .as_mut()
        .unwrap()
        .write_all(&frame(
            json!({"type": "hello", "version": 1, "extensionVersion": "0.2.0"}),
        ))
        .await
        .unwrap();
    assert!(wait_for(|| s.sent("ready").len() == 2).await);
    assert!(s.host.manifest_path().exists());
    s.finish().await;
}

// MARK: Viewport and window checks

#[tokio::test]
async fn ambiguous_viewports_are_declined() {
    let bounds = json!({"x": 0, "y": 40, "width": 1200, "height": 800});
    for frame in [
        json!({"x": 0, "y": 128, "width": 880, "height": 712}), // side panel
        json!({"x": 0, "y": 340, "width": 1200, "height": 500}), // bottom-docked DevTools
    ] {
        let s = session(activating(surface(1, bounds.clone(), frame))).await;
        let (_, body) = s
            .post("/capture/activate", json!({"captureId": "cap-ambiguous"}))
            .await;
        assert_eq!(
            (body["active"].clone(), body["reason"].clone()),
            (json!(false), json!("invalid_surface"))
        );
        assert_eq!(s.manifest()["surfaces"], json!([]));
        assert_eq!(s.sent("capture_deactivate")[0]["reason"], "invalid_surface");
        s.finish().await;
    }
}

#[tokio::test]
async fn only_the_focused_front_window_counts() {
    let same = json!({"x": 100, "y": 40, "width": 1000, "height": 700});
    let other = json!({"x": 420, "y": 120, "width": 820, "height": 640});
    // A buggy extension that answers with the lower window.
    let s = session(activating(surface(
        1,
        other.clone(),
        json!({"x": 420, "y": 208, "width": 820, "height": 552}),
    )))
    .await;
    let (_, body) = s.post("/capture/activate", json!({"captureId": "cap-unfocused", "windows": [
        {"windowId": 7001, "frame": same, "focused": false}, {"windowId": 7002, "frame": other, "focused": true}]})).await;
    assert_eq!(body["reason"], "window-not-focused");
    assert!(
        s.sent("capture_activate").is_empty(),
        "no message to Chrome for an unfocused window"
    );

    let (_, body) = s.post("/capture/activate", json!({"captureId": "cap-mismatch", "windows": [
        {"windowId": 7001, "frame": same, "focused": true}, {"windowId": 7002, "frame": other, "focused": false}]})).await;
    assert_eq!(body["reason"], "invalid_surface");
    let sent = s.sent("capture_activate");
    assert_eq!(
        sent[0]["targetWindows"],
        json!([{"windowId": 7001, "focused": true, "frame": same}]),
        "only the front hint"
    );
    assert_eq!(s.window_lookups.load(Ordering::SeqCst), 0);
    assert_eq!(s.manifest()["surfaces"], json!([]));
    s.finish().await;
}

#[tokio::test]
async fn without_hints_the_window_is_looked_up_once_per_frame() {
    let s = session(activating(normal_surface())).await;
    for capture in ["cap-1", "cap-2"] {
        let (_, body) = s
            .post("/capture/activate", json!({"captureId": capture}))
            .await;
        assert_eq!(body["windowId"], 9001);
    }
    assert_eq!(s.window_lookups.load(Ordering::SeqCst), 1);
    s.finish().await;
}

#[tokio::test]
async fn a_newer_activation_supersedes_an_older_one() {
    // The first activation waits; the second arrives before Chrome answers.
    let held = Arc::new(Mutex::new(Vec::new()));
    let keep = held.clone();
    let responder: Responder = Box::new(move |message| {
        if message["captureId"] == "cap-first" {
            keep.lock().unwrap().push(message.clone());
            return vec![];
        }
        activating(normal_surface())(message)
    });
    let s = Arc::new(session(responder).await);
    let first = tokio::spawn({
        let s = s.clone();
        async move {
            s.post("/capture/activate", json!({"captureId": "cap-first"}))
                .await
        }
    });
    assert!(wait_for(|| !held.lock().unwrap().is_empty()).await);
    let (_, second) = s
        .post("/capture/activate", json!({"captureId": "cap-second"}))
        .await;
    assert_eq!(second["active"], true);
    assert_eq!(first.await.unwrap().1["reason"], "superseded");
    // Chrome's late answer for the first request changes nothing.
    let late = held.lock().unwrap()[0].clone();
    s.host.receive(json!({"type": "capture_activated", "requestId": late["requestId"], "captureId": "cap-first", "active": true, "surface": normal_surface()}));
    assert_eq!(s.hit().await.0, 200);
    s.host.stop();
}

// MARK: Surface write failures

/// Whether the loopback API still accepts connections.
async fn api_open(s: &Session) -> bool {
    let port = url::Url::parse(&s.host.url("/")).unwrap().port().unwrap();
    tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .is_ok()
}

#[tokio::test]
async fn the_surface_file_is_marked_as_this_helpers() {
    let s = session(Box::new(|_| vec![])).await;
    assert_eq!(
        s.manifest()["control"]["owner"],
        "com.nckrtl.annotator.chrome"
    );
    s.finish().await;
}

#[tokio::test]
async fn a_failed_idle_write_never_leaves_the_active_surface() {
    // Dismissal, Chrome's invalidation and a fresh activation all write the idle file.
    for end in ["deactivate", "surface_update", "activate"] {
        let s = session(activating(normal_surface())).await;
        assert_eq!(
            s.post("/capture/activate", json!({"captureId": "cap-1"}))
                .await
                .1["active"],
            true
        );
        assert_eq!(s.manifest()["surfaces"].as_array().unwrap().len(), 1);
        s.host.fail_surface_writes(true, true);
        match end {
            "deactivate" => {
                let (status, body) = s.post("/capture/deactivate", json!({"captureId": "cap-1"})).await;
                assert_eq!((status, body["active"].clone()), (200, json!(false)));
            }
            "surface_update" => s.host.receive(json!({"type": "surface_update", "active": false, "captureId": "cap-1", "reason": "navigated"})),
            _ => {
                let (_, body) = s.post("/capture/activate", json!({"captureId": "cap-2"})).await;
                assert_eq!((body["active"].clone(), body["reason"].clone()), (json!(false), json!("surface_write_failed")));
            }
        }
        // The session's file is gone, so Swift sees no stale surface, and the session ends.
        assert!(!s.host.manifest_path().exists(), "{end}");
        assert!(s.host.is_stopped(), "{end}");
        assert!(
            wait_for_async(|| async { !api_open(&s).await }).await,
            "{end}: the API closes"
        );
        s.finish().await;
    }
}

#[tokio::test]
async fn a_session_that_cannot_even_remove_its_file_closes_its_api() {
    let s = session(activating(normal_surface())).await;
    assert_eq!(
        s.post("/capture/activate", json!({"captureId": "cap-1"}))
            .await
            .1["active"],
        true
    );
    // An immutable folder: no write, no removal and no permission change.
    let flags = |flag: &str| {
        assert!(std::process::Command::new("/usr/bin/chflags")
            .args([flag])
            .arg(&s.dir)
            .status()
            .unwrap()
            .success())
    };
    flags("uchg");
    let (status, _) = s
        .post("/capture/deactivate", json!({"captureId": "cap-1"}))
        .await;
    flags("nouchg");
    assert!(
        s.host.manifest_path().exists(),
        "the entry could not be removed"
    );
    assert_eq!(status, 200);
    assert!(s.host.is_stopped());
    // The entry left on disk points at a closed port, so hit tests fail fast.
    assert!(wait_for_async(|| async { !api_open(&s).await }).await);
    s.finish().await;
}

#[tokio::test]
async fn a_failed_active_write_is_reported_and_the_session_recovers() {
    let s = session(activating(normal_surface())).await;
    s.host.fail_surface_writes(false, true);
    let (status, body) = s
        .post("/capture/activate", json!({"captureId": "cap-1"}))
        .await;
    assert_eq!(
        (status, body["active"].clone(), body["reason"].clone()),
        (200, json!(false), json!("surface_write_failed"))
    );
    assert_eq!(s.manifest()["surfaces"], json!([]), "the idle file stays");
    let ended = s.sent("capture_deactivate");
    assert_eq!(
        (ended[0]["captureId"].clone(), ended[0]["reason"].clone()),
        (json!("cap-1"), json!("surface_write_failed"))
    );
    assert_eq!(s.hit().await.0, 409, "an unpublished surface is not active");
    assert!(!s.host.is_stopped());
    s.host.fail_surface_writes(false, false);
    assert_eq!(
        s.post("/capture/activate", json!({"captureId": "cap-2"}))
            .await
            .1["active"],
        true
    );
    assert_eq!(s.hit().await.0, 200);
    s.finish().await;
}

async fn wait_for_async<F: std::future::Future<Output = bool>>(
    mut check: impl FnMut() -> F,
) -> bool {
    for _ in 0..100 {
        if check().await {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    false
}
