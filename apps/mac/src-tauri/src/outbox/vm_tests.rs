use super::*;
use crate::testutil::{serve, temp_dir, Reply, Server};
use std::fs;

const KEY: &str = "secret-guest-key==";
const PATH: &str = "/door/api/v1/annotations";

fn created() -> Reply {
    Reply::new(201, r#"{"data":{"id":42,"owner":{"environment_id":"guest","thread_id":"root:task"}}}"#)
}

struct Guest {
    hub: Server,
    outbox: Outbox,
    dest: Destination,
}

impl Guest {
    fn new(replies: Vec<Reply>) -> Self {
        let hub = serve(replies);
        let root = temp_dir("vm-outbox");
        let dest = Destination {
            selection: Selection { processor_id: ORBIT.into(), destination_key: hub.url("/gateway").into() },
            queue_url: hub.url("/queue").into(),
        };
        let outbox = Outbox::open(PendingStore { root }, Registry::builtin(), &dest);
        fs::create_dir_all(outbox.model_env.parent().unwrap()).unwrap();
        fs::write(&outbox.model_env, format!("ORBIT_SERVICES_URL={}\nORBIT_MODEL_KEY={KEY}\n", hub.url("/door")))
            .unwrap();
        Self { hub, outbox, dest }
    }

    fn save(&self, image: bool, exclude: bool) {
        let mut record = json!({"id":"capture-1","comment":"Fix this","element":"Button",
            "native":{"app":{"bundleId":"test.app"}}});
        if image {
            record["screenshot"] = json!("data:image/jpeg;base64,/9j/AAEC");
        }
        self.outbox.save(&self.dest, "project", &record, exclude, 0).unwrap();
    }

    fn restart(&mut self) {
        self.outbox = Outbox::open(self.outbox.store.clone(), Registry::builtin(), &self.dest);
    }

    async fn step(&self, at: i64) {
        assert!(self.outbox.step(&self.dest, at).await.unwrap());
    }

    fn body(&self, index: usize) -> Value {
        serde_json::from_slice(&self.hub.request(index).body).unwrap()
    }

    fn view(&self) -> Value {
        self.outbox.view(&self.dest)
    }

    async fn done(&self) {
        assert_eq!(self.view()["pins"]["capture-1"]["phase"], "accepted");
        assert_eq!(self.view()["vmAccepted"], 1);
        assert_eq!(self.outbox.files.pending_count(), 0);
        assert!(!self.outbox.step(&self.dest, 1_000_000).await.unwrap());
    }
}

impl Drop for Guest {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.outbox.store.root);
    }
}

#[test]
fn vm_mode_detects_model_env() {
    let g = Guest::new(vec![]);
    let path = &g.outbox.model_env;
    let mut settings = Settings::default();
    crate::orbit::vm::select_if_configured(&mut settings.processor, path);
    assert_eq!(settings.processor.processor_id, ORBIT);
    let file = g.outbox.store.root.join("settings.json");
    settings.save(&file).unwrap();
    let saved = fs::read_to_string(file).unwrap();
    assert!(!saved.contains(KEY) && !saved.contains("/door"));
    settings.processor.destination_key = "http://192.168.64.1:8319".into();
    assert!(g.outbox.check(&settings.destination()).is_err());
    assert!(g.outbox.realtime_target(g.dest.clone()).is_none());
    for line in
        ["ORBIT_MODEL_KEY=k", "ORBIT_SERVICES_URL=https://test", "ORBIT_SERVICES_URL=https://test\nORBIT_MODEL_KEY= "]
    {
        fs::write(path, line).unwrap();
        assert_eq!(g.outbox.realtime_target(g.dest.clone()), Some(g.dest.clone()));
    }
}

#[tokio::test]
async fn vm_mode_intake_without_owner_and_with_bearer() {
    let g = Guest::new(vec![created()]);
    let record = json!({"id":"capture-1","comment":"Fix this","element":"Button",
        "native":{"surface":{"panelId":"panel","threadId":"wrong","environmentId":"wrong"}}});
    g.outbox.save(&g.dest, "p", &record, false, 0).unwrap();
    g.step(0).await;
    let r = g.hub.request(0);
    assert_eq!((r.method.as_str(), r.path.as_str()), ("POST", PATH));
    assert_eq!(r.header("Authorization"), Some("Bearer secret-guest-key=="));
    assert_eq!(r.header("Idempotency-Key"), Some("capture-1"));
    assert_eq!(
        g.body(0),
        json!({"capture":{"capture_id":"capture-1","comment":"Fix this","details":{"element":"Button"}},
        "target":{"surface":"conn_panel","panel_id":"panel"},"screenshot":"none"})
    );
}

#[tokio::test]
async fn vm_mode_text_only_capture_is_sent() {
    let g = Guest::new(vec![created()]);
    g.save(false, false);
    g.step(0).await;
    assert_eq!(g.body(0)["screenshot"], "none");
    g.done().await;
}

#[tokio::test]
async fn vm_mode_excluded_screenshot_is_sent_as_text() {
    let g = Guest::new(vec![created()]);
    g.save(true, true);
    g.step(0).await;
    assert_eq!(g.body(0)["screenshot"], "none");
    assert!(!g.body(0).to_string().contains("base64"));
    g.done().await;
}

#[tokio::test]
async fn vm_mode_uploads_with_the_returned_owner() {
    let g = Guest::new(vec![created(), Reply::new(204, "")]);
    g.save(true, false);
    g.step(0).await;
    assert_eq!(g.body(0)["screenshot"], "expected");
    g.step(1).await;
    let r = g.hub.request(1);
    assert_eq!(r.path, format!("{PATH}/42/screenshot?environment_id=guest&thread_id=root%3Atask"));
    assert_eq!(r.method, "PUT");
    assert_eq!(r.header("Authorization"), Some("Bearer secret-guest-key=="));
    assert_eq!(r.header("Content-Type"), Some("image/jpeg"));
    assert_eq!(r.body, [255, 216, 255, 0, 1, 2]);
    g.done().await;
}

#[tokio::test]
async fn vm_mode_permanent_upload_failure_reports_missing() {
    for status in [413, 415] {
        let mut g = Guest::new(vec![created(), Reply::new(status, ""), Reply::new(503, ""), Reply::new(204, "")]);
        g.save(true, false);
        g.step(0).await;
        g.step(1).await;
        g.restart();
        g.step(2).await;
        assert_eq!(g.view()["pending"], 1);
        g.restart();
        g.step(10_000).await;
        for i in [2, 3] {
            let r = g.hub.request(i);
            assert_eq!(r.method, "PATCH");
            assert_eq!(r.path, format!("{PATH}/42"));
            assert_eq!(r.header("Authorization"), Some("Bearer secret-guest-key=="));
            assert_eq!(g.body(i)["screenshot"], "missing");
        }
        g.done().await;
    }
}

#[tokio::test]
async fn vm_mode_exhausted_upload_reports_missing() {
    let mut replies = vec![created()];
    replies.extend(vec![Reply::new(503, ""); 4]);
    replies.push(Reply::new(204, ""));
    let mut g = Guest::new(replies);
    g.save(true, false);
    for i in 0..6 {
        g.step(i * 60_000).await;
        g.restart();
    }
    assert_eq!(g.hub.request(5).method, "PATCH");
    assert_eq!(g.body(5)["screenshot"], "missing");
    g.done().await;
}

#[tokio::test]
async fn vm_mode_done_without_batch_receipt_survives_restart() {
    let mut g = Guest::new(vec![created()]);
    g.save(false, false);
    g.step(0).await;
    g.restart();
    let guard = g.outbox.journal.lock().unwrap();
    let b = &guard.as_ref().unwrap().batches[0];
    assert!(b.done() && b.remote.is_none() && b.done_at.is_some());
    drop(guard);
    g.done().await;
    assert_eq!(g.hub.paths(), [PATH]);
}

#[tokio::test]
async fn vm_mode_restart_between_intake_and_upload_resumes_upload() {
    let mut g = Guest::new(vec![created(), Reply::new(204, "")]);
    g.save(true, false);
    g.step(0).await;
    assert_eq!(g.hub.paths(), [PATH]);
    g.restart();
    g.step(1).await;
    assert_eq!(g.hub.request(1).method, "PUT");
    g.done().await;
}

#[tokio::test]
async fn vm_mode_retry_after_hub_offline_is_idempotent() {
    let mut g = Guest::new(vec![Reply::new(503, ""), created()]);
    g.save(false, false);
    g.step(0).await;
    g.restart();
    assert!(!g.outbox.step(&g.dest, 1).await.unwrap());
    g.step(10_000).await;
    assert_eq!(g.body(0), g.body(1));
    for i in [0, 1] {
        assert_eq!(g.hub.request(i).header("Idempotency-Key"), Some("capture-1"));
    }
    g.done().await;
}

#[tokio::test]
async fn vm_mode_owner_required_is_permanent() {
    let mut g = Guest::new(vec![Reply::new(409, r#"{"error":{"code":"annotations.owner_required"}}"#)]);
    g.save(false, false);
    g.step(0).await;
    g.restart();
    assert!(g.view()["error"].as_str().unwrap().contains("No active Orbit task"));
    assert_eq!(g.view()["pins"]["capture-1"]["phase"], "failed");
    assert!(!g.outbox.step(&g.dest, 1_000_000).await.unwrap());
}

#[tokio::test]
async fn vm_mode_key_never_stored_or_logged() {
    // Capture stderr and isolate the app log without changing HOME for concurrent tests.
    if std::env::var_os("ANNOTATOR_TEST_LOG_CHILD").is_none() {
        let home = temp_dir("vm-log");
        fs::create_dir_all(&home).unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["vm_mode_key_never_stored_or_logged", "--nocapture"])
            .env("HOME", &home)
            .env("ANNOTATOR_TEST_LOG_CHILD", "1")
            .output()
            .unwrap();
        let _ = fs::remove_dir_all(home);
        assert!(output.status.success());
        assert!(!String::from_utf8_lossy(&output.stderr).contains(KEY));
        assert!(!String::from_utf8_lossy(&output.stdout).contains(KEY));
        return;
    }
    let g = Guest::new(vec![Reply::new(403, &json!({"error":{"code":KEY,"message":KEY}}).to_string())]);
    g.save(true, false);
    g.step(0).await;
    let root = &g.outbox.files.root;
    for data in [
        g.view().to_string(),
        fs::read_to_string(root.join("journal.json")).unwrap(),
        fs::read_to_string(root.join("pending/capture-1.json")).unwrap(),
        serde_json::to_string(&g.dest).unwrap(),
    ] {
        assert!(!data.contains(KEY));
    }
    let logs = crate::settings::home().join("Library/Logs/Annotator");
    for name in ["annotator.log", "annotator.previous.log"] {
        assert!(!fs::read_to_string(logs.join(name)).unwrap_or_default().contains(KEY));
    }
}

#[tokio::test]
async fn vm_mode_sends_no_batch_resolve_or_realtime() {
    let g = Guest::new(vec![created()]);
    assert!(g.outbox.realtime_target(g.dest.clone()).is_none());
    g.save(false, false);
    g.step(0).await;
    g.done().await;
    assert_eq!(g.hub.paths(), [PATH]);
}

#[tokio::test]
async fn vm_mode_reloads_credentials_before_upload() {
    let g = Guest::new(vec![created(), Reply::new(204, "")]);
    g.save(true, false);
    g.step(0).await;
    let path = &g.outbox.model_env;
    let config = fs::read_to_string(path).unwrap();
    fs::remove_file(path).unwrap();
    assert!(!g.outbox.step(&g.dest, 1).await.unwrap());
    assert_eq!(g.hub.paths(), [PATH]);
    fs::write(path, config.replace(KEY, "new-credential")).unwrap();
    g.step(2).await;
    assert_eq!(g.hub.request(1).header("Authorization"), Some("Bearer new-credential"));
    assert_eq!(g.hub.request(1).method, "PUT");
    g.done().await;
}

#[tokio::test]
async fn vm_mode_upload_survives_queue_change_and_restart() {
    for manual in [false, true] {
        let mut g = Guest::new(vec![created(), Reply::new(503, ""), Reply::new(204, "")]);
        g.save(true, false);
        g.step(0).await;
        g.step(1).await;
        g.dest.queue_url = g.hub.url("/another-queue").into();
        assert_eq!(g.view()["pending"], 1);
        g.restart();
        assert_eq!(g.view()["pending"], 1);
        assert!(!g.outbox.step(&g.dest, 2).await.unwrap());
        if manual {
            g.outbox.retry_local(&g.dest).unwrap();
            g.step(3).await;
        } else {
            g.step(10_000).await;
        }
        g.done().await;
        assert_eq!(g.hub.paths().len(), 3);
        assert_eq!(g.hub.request(2).method, "PUT");
        assert_eq!(g.hub.request(2).path, g.hub.request(1).path);
    }
}

#[tokio::test]
async fn vm_mode_local_selection_cannot_bypass_door() {
    let mut g = Guest::new(vec![created()]);
    let current = Settings { processor: g.dest.selection.clone(), ..Settings::default() };
    let merged = g.outbox.merge_settings(&current, Settings::default()).unwrap();
    assert_eq!(merged.processor.processor_id, ORBIT);
    // Even a stale Local selection at capture time must follow the VM route.
    g.dest.selection = Selection::default();
    g.save(false, false);
    assert_eq!(g.view()["vmMode"], true);
    assert_eq!(g.view()["pending"], 1);
    g.restart();
    g.step(0).await;
    g.done().await;
    assert_eq!(g.hub.paths(), [PATH]);
}

#[tokio::test]
async fn vm_mode_upload_owner_required_is_permanent() {
    let mut g = Guest::new(vec![
        created(),
        Reply::new(409, r#"{"error":{"code":"annotations.owner_required"}}"#),
        Reply::new(204, ""),
    ]);
    g.save(true, false);
    g.step(0).await;
    g.step(1).await;
    g.restart();
    assert!(!g.outbox.step(&g.dest, 1_000_000).await.unwrap());
    assert_eq!(g.hub.paths().len(), 2);
    assert_eq!(g.view()["vmAccepted"], 0);
    assert_eq!(g.view()["pins"]["capture-1"]["phase"], "failed");
    assert!(g.view()["error"].as_str().unwrap().contains("No active Orbit task"));
}
