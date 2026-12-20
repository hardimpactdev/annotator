use super::*;
use crate::testutil::{closed_url, serve, Reply, Server};

fn destination(key: &str) -> Destination {
    Destination {
        selection: Selection { processor_id: ORBIT.into(), destination_key: key.into() },
        queue_url: "http://127.0.0.1:29703/annotations".into(),
    }
}

fn gateway_of(server: &Server) -> Destination {
    destination(&format!("http://127.0.0.1:{}", server.port))
}

fn body(server: &Server, index: usize) -> Value {
    serde_json::from_slice(&server.request(index).body).unwrap()
}

fn thread_record(id: &str) -> Value {
    json!({
        "id": id,
        "comment": "The button is clipped",
        "element": "AXButton \"Save\"",
        "elementPath": "AXWindow > AXButton \"Save\"",
        "url": "https://App.Example.test/settings/billing?tab=1",
        "pathname": "Billing",
        "boundingBox": {"x": 1, "y": 2, "width": 3, "height": 4},
        "screenSize": "100px, 100px",
        "screenshot": "data:image/jpeg;base64,/9j/AAEC",
        "native": {
            "app": {"name": "Commander", "bundleId": "com.example.commander", "pid": 9},
            "webUrl": null,
            "mode": "element",
            "surface": {"surfaceKind": "browser", "environmentId": "env-1", "threadId": "thread-1"}
        }
    })
}

fn capture(record: Value) -> Capture {
    Capture {
        id: record["id"].as_str().unwrap().into(),
        revision: 1,
        record,
        exclude_screenshot: false,
        upload_ref: None,
    }
}

fn permanent<T>(result: Result<T, Failure>) -> String {
    match result {
        Err(Failure::Permanent(message)) => message,
        Err(other) => panic!("expected a permanent failure, got {other:?}"),
        Ok(_) => panic!("expected a permanent failure"),
    }
}

#[test]
fn lookup_follows_strict_precedence() {
    let lookup = |record: Value| target_lookup(&record).ok();
    // 1. A Conn panel wins over everything.
    let mut record = thread_record("a");
    record["native"]["surface"]["panelId"] = json!("panel-7");
    assert_eq!(lookup(record), Some(json!({"surface":"conn_panel","panel_id":"panel-7"})));
    // 2. A Commander browser needs a browser surface and a thread owner. Path and query never leave.
    assert_eq!(
        lookup(thread_record("a")),
        Some(json!({"surface":"commander_browser","origin":"https://app.example.test"}))
    );
    let mut record = thread_record("a");
    record["native"]["surface"]["threadId"] = json!("");
    assert_eq!(lookup(record), Some(json!({"surface":"chrome","origin":"https://app.example.test"})));
    let mut record = thread_record("a");
    record["native"]["surface"]["surfaceKind"] = json!("panel");
    assert_eq!(lookup(record).unwrap()["surface"], "chrome");
    // Chrome extension captures carry `native.webUrl` behind an app:// URL.
    let chrome = json!({"url":"app://com.google.Chrome","native":{
        "app":{"bundleId":"com.google.Chrome"},"webUrl":"https://docs.example.test/a"}});
    assert_eq!(lookup(chrome), Some(json!({"surface":"chrome","origin":"https://docs.example.test"})));
    // 3. Ports, plain HTTP and IP literals are not origins. A native app falls through.
    for url in [
        "https://x.test:8443/a",
        "http://x.test/a",
        "https://127.0.0.1/a",
        "https://[::1]/a",
        "https://user@x.test/",
        "file:///tmp/a.html",
    ] {
        let record = json!({"url":url,"native":{"app":{"bundleId":"com.example.native"}}});
        assert_eq!(lookup(record), Some(json!({"surface":"native_app","app_bundle_id":"com.example.native"})), "{url}");
    }
    // A browser without a usable origin never resolves as the browser app.
    let record = json!({"url":"https://x.test:8443/","native":{"app":{"bundleId":"com.google.Chrome"}}});
    assert!(permanent(target_lookup(&record)).contains("project"));
    // 4. Nothing to go on.
    assert!(matches!(target_lookup(&json!({"native":{}})), Err(Failure::Permanent(_))));
    assert!(matches!(target_lookup(&json!({"native":{"app":{"bundleId":" "}}})), Err(Failure::Permanent(_))));
}

#[test]
fn health_accepts_https_or_loopback_http_without_network() {
    let orbit = Orbit;
    for ok in [DEFAULT_GATEWAY, "https://gateway.orbit/", "http://127.0.0.1:9", "http://localhost:9", "http://[::1]:9"] {
        assert!(orbit.health(&destination(ok)).is_ok(), "{ok}");
    }
    for bad in ["", "gateway.orbit", "http://gateway.orbit", "http://10.0.0.1", "ftp://gateway.orbit", "https://u:p@gateway.orbit", "https://gateway.orbit/?token=x"] {
        assert!(matches!(orbit.health(&destination(bad)), Err(Failure::Permanent(_))), "{bad}");
    }
}

#[tokio::test]
async fn resolve_target_posts_the_lookup_without_a_screenshot() {
    let server = serve(vec![Reply::new(
        200,
        r#"{"data":{"outcome":"resolved","target":{"project_id":42,"instance_id":"i-1","route":"/x"}}}"#,
    )]);
    let target = Orbit.resolve_target(&gateway_of(&server), "Inbox", &thread_record("a")).await.ok().unwrap();
    assert_eq!(target.project_id, "42");
    assert!(!target.active_interactive);
    let request = server.request(0);
    assert_eq!((request.method.as_str(), request.path.as_str()), ("POST", "/api/v1/annotations/resolve-target"));
    assert_eq!(body(&server, 0), json!({"surface":"commander_browser","origin":"https://app.example.test"}));
    assert!(!String::from_utf8_lossy(&request.body).contains("base64"));
    assert!(request.header("authorization").is_none());
}

#[tokio::test]
async fn resolve_target_maps_refusals_and_outages() {
    for outcome in ["unresolved", "ambiguous", "stale", "unauthorized"] {
        let server = serve(vec![Reply::new(200, &format!(r#"{{"data":{{"outcome":"{outcome}","target":null}}}}"#))]);
        permanent(Orbit.resolve_target(&gateway_of(&server), "", &thread_record("a")).await);
    }
    for status in [401, 403, 422] {
        let server = serve(vec![Reply::new(status, "{}")]);
        permanent(Orbit.resolve_target(&gateway_of(&server), "", &thread_record("a")).await);
    }
    let server = serve(vec![Reply::new(429, "{}").header("Retry-After", "30")]);
    let result = Orbit.resolve_target(&gateway_of(&server), "", &thread_record("a")).await;
    assert!(matches!(result, Err(Failure::Retry(_, Some(30)))));
    let server = serve(vec![Reply::new(503, "{}")]);
    assert!(matches!(Orbit.resolve_target(&gateway_of(&server), "", &thread_record("a")).await, Err(Failure::Retry(..))));
    let closed = destination(closed_url("").as_str());
    assert!(matches!(Orbit.resolve_target(&closed, "", &thread_record("a")).await, Err(Failure::Retry(..))));
    // An unusable lookup never reaches the network.
    let server = serve(vec![Reply::new(200, "{}")]);
    permanent(Orbit.resolve_target(&gateway_of(&server), "", &json!({"native":{}})).await);
    assert!(server.paths().is_empty());
}

#[tokio::test]
async fn upload_creates_the_hub_annotation_then_puts_the_jpeg() {
    let server = serve(vec![Reply::new(201, r#"{"data":{"id":9}}"#), Reply::new(204, "")]);
    let capture = capture(thread_record("6f1c0000-0000-4000-8000-000000000001"));
    let reference = Orbit.upload(&gateway_of(&server), &capture).await.ok().unwrap();
    assert_eq!(reference, "9");
    let create = server.request(0);
    assert_eq!((create.method.as_str(), create.path.as_str()), ("POST", "/api/v1/annotations"));
    assert_eq!(create.header("idempotency-key"), Some(capture.id.as_str()));
    assert!(create.header("authorization").is_none());
    assert_eq!(
        body(&server, 0),
        json!({
            "environment_id": "env-1",
            "thread_id": "thread-1",
            "capture": {
                "environment_id": "env-1",
                "capture_id": capture.id,
                "comment": "The button is clipped",
                "details": {
                    "element": "AXButton \"Save\"",
                    "element_path": "AXWindow > AXButton \"Save\"",
                    "url": "https://App.Example.test/settings/billing?tab=1",
                    "pathname": "Billing",
                    "bounding_box": {"x": 1, "y": 2, "width": 3, "height": 4},
                    "screen_size": "100px, 100px",
                    "mode": "element",
                    "app_name": "Commander",
                    "app_bundle_id": "com.example.commander"
                }
            },
            "target": {"surface":"commander_browser","origin":"https://app.example.test"}
        })
    );
    let put = server.request(1);
    assert_eq!((put.method.as_str(), put.path.as_str()), ("PUT", "/api/v1/annotations/9/screenshot?environment_id=env-1&thread_id=thread-1"));
    assert_eq!(put.header("content-type"), Some("image/jpeg"));
    assert_eq!(put.body, [0xff, 0xd8, 0xff, 0x00, 0x01, 0x02]);
}

#[tokio::test]
async fn upload_maps_conflicts_and_outages() {
    for code in ["annotation.target_unavailable", "capture_conflict", "capture_moved", "capture_removed"] {
        let server = serve(vec![Reply::new(409, &format!(r#"{{"error":{{"code":"{code}"}}}}"#))]);
        let message = permanent(Orbit.upload(&gateway_of(&server), &capture(thread_record("a"))).await);
        assert!(message.contains(code), "{message}");
        assert_eq!(server.paths().len(), 1);
    }
    for status in [400, 404, 413] {
        let server = serve(vec![Reply::new(status, "{}")]);
        permanent(Orbit.upload(&gateway_of(&server), &capture(thread_record("a"))).await);
    }
    // A failed screenshot PUT retries the whole idempotent upload.
    let server = serve(vec![Reply::new(201, r#"{"data":{"id":9}}"#), Reply::new(502, "")]);
    assert!(matches!(Orbit.upload(&gateway_of(&server), &capture(thread_record("a"))).await, Err(Failure::Retry(..))));
    let server = serve(vec![Reply::new(429, "{}")]);
    assert!(matches!(Orbit.upload(&gateway_of(&server), &capture(thread_record("a"))).await, Err(Failure::Retry(..))));
    let mut png = thread_record("a");
    png["screenshot"] = json!("data:image/png;base64,AAAA");
    permanent(Orbit.upload(&gateway_of(&server), &capture(png)).await);
}

#[tokio::test]
async fn external_captures_upload_nothing() {
    let server = serve(vec![Reply::new(500, "{}")]);
    let mut chrome = thread_record("a");
    chrome["native"]["surface"] = json!(null);
    assert_eq!(Orbit.upload(&gateway_of(&server), &capture(chrome)).await.ok(), Some(String::new()));
    let mut excluded = capture(thread_record("b"));
    excluded.exclude_screenshot = true;
    assert_eq!(Orbit.upload(&gateway_of(&server), &excluded).await.ok(), Some(String::new()));
    assert!(server.paths().is_empty());
}

fn submission(server: &Server, captures: Vec<Capture>) -> Submission {
    Submission {
        id: "batch-1".into(),
        destination: gateway_of(server),
        project_id: "42".into(),
        captures,
    }
}

#[tokio::test]
async fn submit_from_one_thread_uses_thread_entry() {
    let server = serve(vec![Reply::new(
        201,
        r#"{"data":{"task_id":77,"status":"todo","instance_id":"i-1","environment_id":"env-1","thread_id":"t-9"}}"#,
    )]);
    let mut first = capture(thread_record("one"));
    first.upload_ref = Some("hub-1".into());
    let second = capture(thread_record("two"));
    let accepted = Orbit.submit_batch(&submission(&server, vec![first, second])).await.ok().unwrap();
    let Accepted::Remote(status) = accepted else { panic!("expected a remote receipt") };
    assert_eq!(status.state, RemoteState::HandedOff);
    assert_eq!(status.receipt.task_id, "77");
    assert_eq!(status.receipt.instance_id.as_deref(), Some("i-1"));
    assert_eq!(status.receipt.thread_id.as_deref(), Some("t-9"));
    let request = server.request(0);
    assert_eq!((request.method.as_str(), request.path.as_str()), ("POST", "/api/v1/tasks/annotator-batches"));
    assert_eq!(request.header("idempotency-key"), Some("batch-1"));
    let sent = body(&server, 0);
    assert_eq!(sent["project_id"], 42);
    assert_eq!(sent["batch_id"], "batch-1");
    assert_eq!(sent["entry"], "thread");
    assert_eq!(sent["source_environment_id"], "env-1");
    assert_eq!(sent["source_thread_id"], "thread-1");
    let text = sent["annotations"].as_str().unwrap();
    assert!(text.starts_with("1. The button is clipped\n"));
    assert!(text.contains("Hub annotation: hub-1"));
    assert!(text.contains("\n2. The button is clipped"));
    assert_eq!(sent.as_object().unwrap().len(), 6);
}

#[tokio::test]
async fn submit_from_mixed_or_external_captures_uses_annotator_entry() {
    let mut other = thread_record("two");
    other["native"]["surface"]["threadId"] = json!("thread-2");
    let mut chrome = thread_record("three");
    chrome["native"]["surface"] = json!(null);
    for captures in [vec![capture(thread_record("one")), capture(other)], vec![capture(chrome)]] {
        let server = serve(vec![Reply::new(201, r#"{"data":{"task_id":"t","status":"backlog"}}"#)]);
        assert!(Orbit.submit_batch(&submission(&server, captures)).await.is_ok());
        let sent = body(&server, 0);
        assert_eq!(sent["entry"], "annotator");
        assert!(sent.get("source_environment_id").is_none() && sent.get("source_thread_id").is_none());
        assert_eq!(sent.as_object().unwrap().len(), 4);
    }
}

#[tokio::test]
async fn submit_caps_the_text_and_maps_outcomes() {
    let mut long = thread_record("one");
    long["comment"] = json!("é".repeat(20_000));
    let text = annotations(&[capture(long)]);
    assert_eq!(text.chars().count(), MAX_ANNOTATIONS);
    assert!(text.ends_with('…'));

    let server = serve(vec![Reply::new(409, r#"{"error":{"code":"tasks.idempotency_conflict"}}"#)]);
    let message = permanent(Orbit.submit_batch(&submission(&server, vec![capture(thread_record("a"))])).await);
    assert!(message.contains("tasks.idempotency_conflict"));
    let server = serve(vec![Reply::new(422, "{}")]);
    permanent(Orbit.submit_batch(&submission(&server, vec![capture(thread_record("a"))])).await);
    for reply in [Reply::new(500, "{}"), Reply::new(504, "{}"), Reply::new(201, r#"{"data":{"task_id":"t","status":"?"}}"#)] {
        let server = serve(vec![reply]);
        let result = Orbit.submit_batch(&submission(&server, vec![capture(thread_record("a"))])).await;
        assert!(matches!(result, Err(Failure::Unconfirmed(_))));
    }
    let lost = Submission { destination: destination(closed_url("").as_str()), ..submission(&serve(vec![]), vec![]) };
    assert!(matches!(Orbit.submit_batch(&lost).await, Err(Failure::Unconfirmed(_))));
    let server = serve(vec![Reply::new(201, "{}")]);
    let bad = Submission { project_id: "shop".into(), ..submission(&server, vec![capture(thread_record("a"))]) };
    permanent(Orbit.submit_batch(&bad).await);
    assert!(server.paths().is_empty());
}

#[tokio::test]
async fn status_polls_the_task_and_maps_every_state() {
    let previous = Status {
        state: RemoteState::HandedOff,
        receipt: Receipt {
            task_id: "77".into(),
            instance_id: Some("i-1".into()),
            instance_url: None,
            environment_id: None,
            thread_id: None,
        },
    };
    let cases = [
        ("backlog", false, RemoteState::HandedOff),
        ("todo", false, RemoteState::HandedOff),
        ("running", false, RemoteState::InProgress),
        ("reviewing", false, RemoteState::InProgress),
        ("waiting_for_review", false, RemoteState::InProgress),
        ("completed", false, RemoteState::Done),
        ("cancelled", false, RemoteState::Done),
        ("failed", false, RemoteState::NeedsAttention),
        ("running", true, RemoteState::NeedsAttention),
    ];
    for (name, attention, expected) in cases {
        let reply = json!({"data":{"task_id":77,"status":name,"needs_attention":attention,"thread_id":"t-2"}});
        let server = serve(vec![Reply::new(200, &reply.to_string())]);
        let status = Orbit.subscribe_status(&gateway_of(&server), &previous).await.ok().unwrap();
        assert_eq!(status.state, expected, "{name}");
        assert_eq!(status.receipt.instance_id.as_deref(), Some("i-1"));
        assert_eq!(status.receipt.thread_id.as_deref(), Some("t-2"));
        assert_eq!(server.request(0).method, "GET");
        assert_eq!(server.request(0).path, "/api/v1/tasks/77");
    }
    let server = serve(vec![Reply::new(503, "{}")]);
    assert!(matches!(Orbit.subscribe_status(&gateway_of(&server), &previous).await, Err(Failure::Retry(..))));
    let server = serve(vec![Reply::new(404, "{}")]);
    permanent(Orbit.subscribe_status(&gateway_of(&server), &previous).await);
}

#[test]
fn registry_and_settings_keep_local_as_the_default() {
    let registry = Registry::builtin();
    assert!(registry.contains(LOCAL) && registry.contains(ORBIT));
    let settings = crate::settings::Settings::default();
    assert_eq!(settings.processor, Selection::default());
    assert!(settings.destination().local());
    // Choosing Orbit without a URL saves the default Gateway, never a credential.
    let mut orbit = settings.clone();
    orbit.processor.processor_id = ORBIT.into();
    let merged = settings.merged(orbit);
    assert_eq!(merged.processor.destination_key, DEFAULT_GATEWAY);
    assert!(registry.get(&merged.processor).is_ok());
    let saved = serde_json::to_value(&merged).unwrap();
    assert_eq!(saved["processor"], json!({"processorId":"orbit","destinationKey":DEFAULT_GATEWAY}));
    let back: crate::settings::Settings = serde_json::from_value(saved).unwrap();
    assert_eq!(back, merged);
    // Switching back keeps the standalone queue settings untouched.
    let mut local = merged.clone();
    local.processor = Selection::default();
    assert_eq!(merged.merged(local), settings);
}
