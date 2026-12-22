use super::*;
use crate::testutil::{serve, temp_dir, Reply};
use std::collections::VecDeque;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

#[derive(Default)]
struct Mock {
    active: Mutex<bool>,
    health_checks: Mutex<usize>,
    failures: Mutex<VecDeque<Failure>>,
    submissions: Mutex<Vec<(String, String, Vec<Capture>)>>,
    uploads: Mutex<Vec<String>>,
    statuses: Mutex<VecDeque<RemoteState>>,
    block: Mutex<bool>,
    started: Notify,
    release: Notify,
}

fn receipt() -> Receipt {
    Receipt {
        task_id: "task-1".into(),
        instance_id: Some("instance-1".into()),
        instance_url: Some("https://example.test".into()),
        environment_id: Some("env".into()),
        thread_id: Some("thread".into()),
        ..Default::default()
    }
}

impl AnnotationProcessor for Mock {
    fn id(&self) -> &'static str {
        "mock"
    }
    fn health(&self, _: &Destination) -> Result<(), Failure> {
        *self.health_checks.lock().unwrap() += 1;
        Ok(())
    }
    fn resolve_target<'a>(&'a self, _: &'a Destination, project: &'a str, record: &'a Value) -> Response<'a, Target> {
        Box::pin(async move {
            assert!(record.get("screenshot").is_none());
            if project == "ambiguous" {
                return Err(Failure::Permanent("Choose a project".into()));
            }
            Ok(Target { project_id: project.into(), active_interactive: *self.active.lock().unwrap() })
        })
    }
    fn upload<'a>(&'a self, _: &'a Destination, pin: &'a Capture) -> Response<'a, String> {
        Box::pin(async move {
            assert!(!pin.exclude_screenshot);
            assert!(pin.record["screenshot"].is_string());
            self.uploads.lock().unwrap().push(pin.id.clone());
            Ok(format!("asset-{}", pin.id))
        })
    }
    fn submit_batch<'a>(&'a self, batch: &'a Submission) -> Response<'a, Accepted> {
        Box::pin(async move {
            self.submissions.lock().unwrap().push((batch.id.clone(), batch.project_id.clone(), batch.captures.clone()));
            if *self.block.lock().unwrap() {
                self.started.notify_one();
                self.release.notified().await;
            }
            if let Some(error) = self.failures.lock().unwrap().pop_front() {
                return Err(error);
            }
            Ok(Accepted::Remote(Status { state: RemoteState::HandedOff, receipt: receipt() }))
        })
    }
    fn subscribe_status<'a>(&'a self, _: &'a Destination, status: &'a Status) -> Response<'a, Status> {
        Box::pin(async move {
            let state = self.statuses.lock().unwrap().pop_front().unwrap_or(status.state);
            Ok(Status { state, receipt: status.receipt.clone() })
        })
    }
}

/// Exercise the real 8E1 HTTP protocol on a random loopback port and an isolated store.
struct Fixture {
    server: Child,
    store: PendingStore,
    dest: Destination,
    mock: Arc<Mock>,
}

impl Fixture {
    fn new() -> Self {
        let root = temp_dir("processor");
        std::fs::create_dir_all(&root).unwrap();
        let state = root.join("state.json");
        let server = Command::new("node")
            .env("HOME", &root)
            .arg("../../../packages/annotator/bin/serve.mjs")
            .arg("serve")
            .arg("--store")
            .arg(root.join("queue"))
            .arg("--state")
            .arg(&state)
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let mut fixture = Self {
            server,
            store: PendingStore { root },
            dest: Destination {
                queue_url: String::new(),
                selection: Selection { processor_id: "mock".into(), destination_key: "one".into() },
            },
            mock: Arc::new(Mock::default()),
        };
        for _ in 0..250 {
            if let Ok(data) = std::fs::read(&state) {
                let info: Value = serde_json::from_slice(&data).unwrap();
                fixture.dest.queue_url = info["url"].as_str().unwrap().to_string();
                return fixture;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("Local fixture did not start");
    }
    fn open(&self) -> Outbox {
        let mut registry = Registry::builtin();
        registry.register(self.mock.clone());
        Outbox::open(self.store.clone(), registry, &self.dest)
    }
    async fn drain(&self, outbox: &Outbox, at: i64) {
        for _ in 0..30 {
            if !outbox.step(&self.dest, at).await.unwrap() {
                return;
            }
        }
        panic!("Scheduler did not settle");
    }
    fn pin(&self, outbox: &Outbox, project: &str, id: &str, exclude: bool, at: i64) {
        outbox
            .save(
                &self.dest,
                project,
                &json!({"id":id, "comment":"fixture", "revision":7,
            "screenshot":"data:image/png;base64,AAAA", "native":{"project":project}}),
                exclude,
                at,
            )
            .unwrap();
    }
    fn batch(&self, outbox: &Outbox, id: &str) -> Batch {
        outbox
            .journal
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .batches
            .iter()
            .find(|b| b.pins.iter().any(|p| p.id == id))
            .unwrap()
            .clone()
    }
    fn control(&self, outbox: &Outbox, project: &str, action: Control) {
        outbox.control(self.dest.clone(), project.into(), action).unwrap();
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.server.kill();
        let _ = self.server.wait();
        let _ = std::fs::remove_dir_all(&self.store.root);
    }
}

#[tokio::test]
async fn idle_deadlines_are_durable_capped_and_require_active_confirmation() {
    let f = Fixture::new();
    let outbox = f.open();
    f.pin(&outbox, "shop", "one", false, 0);
    assert_eq!(f.batch(&outbox, "one").phase, Phase::Saved);
    outbox.step(&f.dest, 0).await.unwrap();
    assert_eq!(f.batch(&outbox, "one").phase, Phase::Resolving);
    f.drain(&outbox, 0).await;
    assert_eq!(f.batch(&outbox, "one").deadline, Some(300_000));
    for (id, at) in [("two", 250_000), ("three", 500_000), ("four", 750_000)] {
        f.pin(&outbox, "shop", id, true, at);
        f.drain(&outbox, at).await;
    }
    let outbox = f.open();
    assert_eq!(f.batch(&outbox, "one").deadline, Some(900_000));
    f.drain(&outbox, 899_999).await;
    assert!(f.mock.submissions.lock().unwrap().is_empty());
    f.drain(&outbox, 1_500_000).await;
    assert_eq!(f.batch(&outbox, "one").phase, Phase::Accepted);
    assert_eq!(f.mock.submissions.lock().unwrap()[0].2.len(), 4);
    f.pin(&outbox, "shop", "later", true, 1_500_000);
    f.drain(&outbox, 1_500_000).await;
    assert_eq!(f.batch(&outbox, "later").deadline, Some(1_800_000));
    *f.mock.active.lock().unwrap() = true;
    f.pin(&outbox, "shop", "follow", true, 1_501_000);
    f.drain(&outbox, 1_501_000).await;
    assert_eq!(f.batch(&outbox, "follow").deadline, Some(1_546_000));
    f.drain(&outbox, 1_546_000).await;
    assert_eq!(f.mock.submissions.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn send_now_freezes_membership_before_the_network_and_survives_lost_reply() {
    let f = Fixture::new();
    let outbox = Arc::new(f.open());
    f.pin(&outbox, "shop", "one", false, 0);
    f.pin(&outbox, "shop", "two", true, 1);
    f.drain(&outbox, 1).await;
    f.control(&outbox, "shop", Control::SendNow);
    assert_eq!(f.batch(&outbox, "one").phase, Phase::Uploading);
    outbox.step(&f.dest, 2).await.unwrap();
    assert_eq!(f.batch(&outbox, "one").pins[0].upload_ref.as_deref(), Some("asset-one"));
    *f.mock.block.lock().unwrap() = true;
    let worker = outbox.clone();
    let destination = f.dest.clone();
    let task = tokio::spawn(async move { worker.step(&destination, 3).await });
    tokio::time::timeout(Duration::from_secs(3), f.mock.started.notified()).await.unwrap();
    f.pin(&outbox, "shop", "three", false, 4);
    task.abort();
    let _ = task.await;
    *f.mock.block.lock().unwrap() = false;
    let outbox = f.open();
    f.drain(&outbox, 10).await;
    assert_eq!(f.batch(&outbox, "three").phase, Phase::HeldBatching);
    assert_eq!(f.mock.uploads.lock().unwrap().as_slice(), ["one"]);
    let calls = f.mock.submissions.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].0, calls[1].0);
    for (_, project, pins) in calls.iter() {
        assert_eq!(project, "shop");
        assert_eq!(pins.len(), 2);
        assert_eq!(pins[0].revision, 7);
        assert_eq!(pins[0].upload_ref.as_deref(), Some("asset-one"));
        assert!(pins[1].exclude_screenshot && pins[1].upload_ref.is_none());
        assert!(pins.iter().all(|p| p.record.get("screenshot").is_none()));
    }
}

#[tokio::test]
async fn pause_and_timing_survive_restart_and_do_not_block_other_projects() {
    let f = Fixture::new();
    let outbox = f.open();
    f.control(&outbox, "shop", Control::Configure { timing: Timing { initial_seconds: 90, ..Timing::default() } });
    f.pin(&outbox, "shop", "one", true, 0);
    f.drain(&outbox, 0).await;
    assert_eq!(f.batch(&outbox, "one").deadline, Some(90_000));
    f.control(&outbox, "shop", Control::Pause { paused: true });
    f.pin(&outbox, "shop", "two", true, 2);
    f.pin(&outbox, "ambiguous", "unclear", false, 3);
    f.pin(&outbox, "other", "ready", true, 4);
    let outbox = f.open();
    f.drain(&outbox, 400_000).await;
    assert_eq!(f.batch(&outbox, "unclear").phase, Phase::NeedsAttention);
    assert_eq!(f.batch(&outbox, "ready").phase, Phase::Accepted);
    assert_eq!(f.batch(&outbox, "one").phase, Phase::HeldBatching);
    assert!(outbox.control(f.dest.clone(), "shop".into(), Control::SendNow).is_err());
    assert_eq!(f.mock.submissions.lock().unwrap().len(), 1);
    f.control(&outbox, "shop", Control::Pause { paused: false });
    f.drain(&outbox, 500_000).await;
    assert_eq!(f.batch(&outbox, "two").phase, Phase::Accepted);
}

#[tokio::test]
async fn retry_after_and_backoff_preserve_uploads_and_batch_identity() {
    let f = Fixture::new();
    let outbox = f.open();
    f.pin(&outbox, "p", "one", false, 0);
    f.mock.failures.lock().unwrap().extend([
        Failure::Retry("Rate limited".into(), Some(120)),
        Failure::Retry("Offline".into(), None),
        Failure::Permanent("Forbidden".into()),
    ]);
    f.drain(&outbox, 300_000).await;
    let failed = f.batch(&outbox, "one");
    assert_eq!(failed.phase, Phase::Retryable);
    assert_eq!(failed.retry_at, Some(420_000));
    let outbox = f.open();
    f.drain(&outbox, 419_999).await;
    assert_eq!(f.mock.submissions.lock().unwrap().len(), 1);
    f.drain(&outbox, 420_000).await;
    assert_eq!(f.batch(&outbox, "one").retry_at, Some(430_000));
    f.drain(&outbox, 430_000).await;
    assert_eq!(f.batch(&outbox, "one").phase, Phase::NeedsAttention);
    f.drain(&outbox, 990_000).await;
    assert_eq!(f.mock.uploads.lock().unwrap().len(), 1);
    let calls = f.mock.submissions.lock().unwrap();
    assert_eq!(calls.len(), 3);
    assert!(calls.iter().all(|c| c.0 == failed.id));
}

#[tokio::test]
async fn switching_hubs_does_not_redirect_or_release_queued_captures() {
    let f = Fixture::new();
    let outbox = f.open();
    f.pin(&outbox, "p", "queued", false, 0);
    f.drain(&outbox, 1).await;
    let mut other = f.dest.clone();
    other.selection.destination_key = "two".into();
    let server = serve(vec![Reply::new(201, "{}")]);
    for dest in [other, Destination { queue_url: server.url("/annotations").to_string(), ..f.dest.clone() }] {
        outbox.step(&dest, 1_000_000).await.unwrap();
        assert_eq!(outbox.view(&dest)["projects"], json!([]));
        assert_eq!(f.batch(&outbox, "queued").project.destination, f.dest);
        assert!(f.batch(&outbox, "queued").phase == Phase::HeldBatching);
    }
    assert!(server.paths().is_empty());
    assert!(f.mock.submissions.lock().unwrap().is_empty());
    assert_eq!(claim(&f.dest, "queued").await, 409);
    f.drain(&outbox, 1_000_002).await;
    assert_eq!(f.mock.submissions.lock().unwrap().len(), 1);
}

async fn claim(dest: &Destination, id: &str) -> u16 {
    crate::http::short()
        .post(format!("{}/claim", dest.queue_url))
        .json(&json!({"id":id,"claimHolder":"agent"}))
        .send()
        .await
        .unwrap()
        .status()
        .as_u16()
}

#[tokio::test]
async fn disable_returns_unaccepted_pins_to_mcp_but_never_accepted_work() {
    let f = Fixture::new();
    let outbox = f.open();
    let local = Destination { selection: Selection::default(), ..f.dest.clone() };
    f.pin(&outbox, "p", "sent", true, 0);
    f.drain(&outbox, 300_000).await;

    // A processor can explicitly reject intake for retry after reserving a batch.
    f.pin(&outbox, "retry", "retry", true, 301_000);
    f.mock.failures.lock().unwrap().push_back(Failure::Retry("Rate limited".into(), Some(120)));
    f.drain(&outbox, 601_000).await;
    assert_eq!(f.batch(&outbox, "retry").phase, Phase::Retryable);
    for id in ["one", "two"] {
        f.pin(&outbox, "p", id, false, 610_000);
    }
    f.drain(&outbox, 610_000).await;
    assert_eq!(f.batch(&outbox, "one").pins.len(), 2);
    f.pin(&outbox, "r", "resolving", true, 610_001);
    outbox.step(&f.dest, 610_001).await.unwrap();
    assert_eq!(f.batch(&outbox, "resolving").phase, Phase::Resolving);
    f.pin(&outbox, "s", "saved", true, 610_002);
    for id in ["sent", "one", "two", "retry", "resolving"] {
        assert_eq!(claim(&local, id).await, 409);
    }
    outbox.step(&local, 610_003).await.unwrap();
    let outbox = f.open();
    for _ in 0..4 {
        assert!(outbox.step(&local, 610_004).await.unwrap());
    }
    assert!(!outbox.step(&local, 1_000_000).await.unwrap());
    for id in ["one", "two", "retry", "resolving", "saved"] {
        assert_eq!(claim(&local, id).await, 200, "{id}");
        assert!(!outbox.contains(id));
    }
    assert_eq!(claim(&local, "sent").await, 409);
    assert_eq!(f.batch(&outbox, "sent").phase, Phase::Accepted);
    f.drain(&outbox, 1_000_000).await;
    assert_eq!(f.mock.submissions.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn receipt_and_status_survive_retention_without_resubmitting() {
    let f = Fixture::new();
    let outbox = f.open();
    f.pin(&outbox, "p", "sent", false, 0);
    f.drain(&outbox, 300_000).await;
    assert!(outbox.files.read("sent").is_err());
    let states = [RemoteState::InProgress, RemoteState::NeedsInput, RemoteState::NeedsAttention, RemoteState::Done];
    f.mock.statuses.lock().unwrap().extend(states);
    for (i, state) in states.iter().enumerate() {
        f.drain(&outbox, 330_000 + i as i64 * 30_000).await;
        assert_eq!(f.batch(&outbox, "sent").remote.unwrap().state, *state);
    }
    let queue = serve(vec![
        Reply::new(
            200,
            r#"{"meta":{"service":"@nckrtl/annotator"},"data":[{"id":"sent","number":1,"status":"done","completedAt":1,"comment":"fixture"}]}"#,
        ),
        Reply::new(200, "{}"),
    ]);
    let report =
        crate::retention::prune(&crate::annotations::AnnotationClient::new(queue.url("/annotations")), 86_400_002)
            .await
            .unwrap();
    assert_eq!(report.deleted, [Some(1)]);
    // The journal keeps the pre-8F-2 receipt shape, and reopening it reads the receipt back.
    let journal: Value = serde_json::from_slice(&std::fs::read(f.store.root.join("outbox/journal.json")).unwrap()).unwrap();
    let saved = journal["batches"].as_array().unwrap().iter().find(|b| b["remote"].is_object()).unwrap();
    let keys: Vec<_> = saved["remote"]["receipt"].as_object().unwrap().keys().cloned().collect();
    assert_eq!(keys, ["taskId", "instanceId", "instanceUrl", "environmentId", "threadId"]);
    let outbox = f.open();
    f.drain(&outbox, 86_400_003).await;
    assert_eq!(f.batch(&outbox, "sent").remote.unwrap().receipt, receipt());
    assert_eq!(outbox.view(&f.dest)["pins"]["sent"]["remote"]["receipt"]["threadId"], "thread");
    assert_eq!(f.mock.submissions.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn reservation_conflict_never_dispatches() {
    let server = serve(vec![Reply::new(201, "{}"), Reply::new(409, "{}")]);
    let mut f = Fixture::new();
    f.dest.queue_url = server.url("/annotations").to_string();
    let outbox = f.open();
    f.pin(&outbox, "p", "one", true, 0);
    f.drain(&outbox, 800_000).await;
    assert_eq!(server.paths(), ["/annotations", "/annotations/reserve"]);
    assert_eq!(f.batch(&outbox, "one").phase, Phase::NeedsAttention);
    assert!(f.mock.submissions.lock().unwrap().is_empty());
}

#[tokio::test]
async fn standalone_accepts_https_or_loopback_http_and_only_contacts_the_queue() {
    let f = Fixture::new();
    let outbox = f.open();
    let settings = Settings { server_url: "https://queue.example.test/annotations".into(), ..Settings::default() };
    assert_eq!(settings.processor.processor_id, LOCAL);
    let https = settings.destination();
    assert_eq!(settings.server().unwrap(), https.client().unwrap().base);
    Local.health(&https).unwrap();
    let unsafe_url = Settings { server_url: "http://queue.example.test/annotations".into(), ..Settings::default() };
    assert!(unsafe_url.server().is_none());
    assert!(unsafe_url.destination().client().is_err());
    let local = Settings { server_url: f.dest.queue_url.clone(), ..Settings::default() }.destination();
    outbox.save(&local, "p", &json!({"id":"new","comment":"local"}), false, 0).unwrap();
    outbox.step(&local, 0).await.unwrap();
    assert_eq!(claim(&local, "new").await, 200);
    assert!(f.mock.submissions.lock().unwrap().is_empty());
    assert!(f.mock.uploads.lock().unwrap().is_empty());
    assert_eq!(*f.mock.health_checks.lock().unwrap(), 0);
}

#[tokio::test]
async fn local_queue_change_retargets_pending_and_retryable_captures_even_after_restart() {
    let server = serve(vec![Reply::new(500, "{}")]);
    let other = serve(vec![Reply::new(201, "{}"), Reply::new(201, "{}"), Reply::new(422, "{}")]);
    let local = Destination { queue_url: server.url("/annotations").to_string(), selection: Selection::default() };
    let store = PendingStore { root: temp_dir("legacy") };
    store.save("old", br#"{"id":"old","comment":"legacy"}"#).unwrap();
    let outbox = Outbox::open(store.clone(), Registry::builtin(), &local);
    assert_eq!(store.pending_count(), 0);
    let start = now();
    outbox.step(&local, start).await.unwrap();
    outbox.save(&local, "p", &json!({"id":"new","comment":"fixture"}), false, start + 1).unwrap();
    let switched = Destination { queue_url: other.url("/annotations").to_string(), ..local.clone() };
    assert_eq!(outbox.view(&switched)["pending"], 2);
    assert!(outbox.step(&switched, start + 2).await.unwrap());
    let outbox = Outbox::open(store.clone(), Registry::builtin(), &switched);
    assert!(outbox.step(&switched, start + 3).await.unwrap());
    assert_eq!(outbox.view(&switched)["pending"], 0);
    assert_eq!(server.paths(), ["/annotations"]);
    assert_eq!(other.paths(), ["/annotations"; 2]);
    for (index, id) in ["old", "new"].iter().enumerate() {
        let body: Value = serde_json::from_slice(&other.request(index).body).unwrap();
        assert_eq!(body["id"], *id);
    }
    outbox.save(&switched, "p", &json!({"id":"bad","comment":"fixture"}), false, start + 4).unwrap();
    outbox.step(&switched, start + 4).await.unwrap();
    assert_eq!(store.failed_count(), 1);
}

#[tokio::test]
async fn capture_after_sleep_does_not_postpone_an_overdue_batch() {
    let f = Fixture::new();
    let outbox = f.open();
    f.pin(&outbox, "p", "before", true, 0);
    f.drain(&outbox, 1).await;
    let outbox = f.open();
    f.pin(&outbox, "p", "after", true, 600_000);
    f.drain(&outbox, 600_000).await;
    assert_eq!(f.batch(&outbox, "before").phase, Phase::Accepted);
    assert_eq!(f.batch(&outbox, "after").deadline, Some(900_000));
    assert_eq!(f.mock.submissions.lock().unwrap()[0].2.len(), 1);
    assert!(outbox.check_delete(&f.dest.queue_url, "after").is_err());
    assert!(outbox.check_delete(&f.dest.queue_url, "before").is_ok());
}

#[tokio::test]
async fn queue_rate_limit_is_not_a_permanent_refusal() {
    let server = serve(vec![Reply::new(429, "{}").header("Retry-After", "90"), Reply::new(201, "{}")]);
    let local = Destination { queue_url: server.url("/annotations").to_string(), selection: Selection::default() };
    let store = PendingStore { root: temp_dir("limited") };
    let outbox = Outbox::open(store.clone(), Registry::builtin(), &local);
    outbox.save(&local, "p", &json!({"id":"busy","comment":"fixture"}), false, 0).unwrap();
    outbox.step(&local, 0).await.unwrap();
    assert!(!outbox.step(&local, 89_999).await.unwrap());
    assert!(outbox.step(&local, 90_000).await.unwrap());
    assert_eq!(store.failed_count(), 0);
    assert_eq!(server.paths(), ["/annotations"; 2]);
}

#[test]
fn broken_journal_is_never_replaced_by_a_new_capture() {
    let store = PendingStore { root: temp_dir("broken") };
    let file = store.root.join("outbox/journal.json");
    durable_write(&file, b"{").unwrap();
    let local = Settings::default().destination();
    let outbox = Outbox::open(store, Registry::builtin(), &local);
    assert!(outbox.save(&local, "p", &json!({"id":"x"}), false, 0).is_err());
    assert!(outbox.view(&local)["error"].is_string());
    assert_eq!(std::fs::read(file).unwrap(), b"{");
}

#[tokio::test]
async fn missing_and_corrupt_files_are_quarantined_without_stalling_delivery() {
    let f = Fixture::new();
    let local = Destination { selection: Selection::default(), ..f.dest.clone() };
    let outbox = f.open();
    for id in ["missing", "corrupt", "wrong", "good"] {
        outbox.save(&local, "p", &json!({"id":id, "comment":"fixture"}), false, 0).unwrap();
    }
    outbox.files.remove("missing");
    outbox.files.save("corrupt", b"{").unwrap();
    outbox.files.save("wrong", br#"{"id":"other","comment":"mismatch"}"#).unwrap();
    for _ in 0..4 {
        assert!(outbox.step(&local, 0).await.unwrap());
    }
    let outbox = f.open();
    assert!(!outbox.step(&local, 900_000).await.unwrap());
    for id in ["missing", "corrupt", "wrong"] {
        let batch = f.batch(&outbox, id);
        assert_eq!(batch.phase, Phase::NeedsAttention);
        assert!(batch.error.unwrap().contains(id));
    }
    assert_eq!(outbox.view(&local)["pending"], 0);
    assert!(outbox.view(&local)["error"].is_string());
    assert_eq!(claim(&local, "good").await, 200);
}

#[tokio::test]
async fn done_receipts_expire_only_thirty_days_after_completion() {
    let f = Fixture::new();
    let outbox = f.open();
    f.pin(&outbox, "shop", "done", true, 0);
    f.drain(&outbox, 300_000).await;
    f.mock.statuses.lock().unwrap().push_back(RemoteState::Done);
    let completed = 7 * 86_400_000;
    f.drain(&outbox, completed).await;
    f.pin(&outbox, "shop", "active", true, completed);
    f.drain(&outbox, completed + 300_000).await;
    let local = Destination { selection: Selection::default(), ..f.dest.clone() };
    outbox.step(&local, completed + DONE_RETENTION_MS).await.unwrap();
    assert!(outbox.contains("done"));
    outbox.step(&local, completed + DONE_RETENTION_MS + 1).await.unwrap();
    let outbox = f.open();
    assert!(!outbox.contains("done"));
    assert!(outbox.contains("active"));
    assert_eq!(claim(&local, "done").await, 409);
}

#[tokio::test]
async fn downgrade_falls_back_only_for_new_captures() {
    let f = Fixture::new();
    let outbox = f.open();
    f.pin(&outbox, "shop", "old", true, 0);
    f.drain(&outbox, 0).await;
    let before = serde_json::to_value(f.batch(&outbox, "old")).unwrap();
    let file = f.store.root.join("settings.json");
    Settings { processor: f.dest.selection.clone(), server_url: f.dest.queue_url.clone(), ..Settings::default() }
        .save(&file)
        .unwrap();
    let mut settings = Settings::load(&file);
    let registry = Registry::builtin();
    settings.use_available_processor(&registry);
    assert_eq!(settings.processor, Selection::default());
    let local = settings.destination();
    let downgraded = Outbox::open(f.store.clone(), registry, &local);
    downgraded.save(&local, "p", &json!({"id":"fresh","comment":"new"}), false, 1).unwrap();
    downgraded.step(&local, 1_000_000).await.unwrap();
    assert_eq!(claim(&local, "fresh").await, 200);
    assert_eq!(claim(&local, "old").await, 409);
    assert_eq!(serde_json::to_value(f.batch(&downgraded, "old")).unwrap(), before);
}

#[tokio::test]
async fn disable_reposts_a_failed_initial_capture_before_unreserving() {
    let queue = serve(vec![
        Reply::new(503, "{}"),
        Reply::new(201, "{}"),
        Reply::new(200, r#"{"data":{"id":"pin","status":"todo"}}"#),
    ]);
    let mut f = Fixture::new();
    f.dest.queue_url = queue.url("/annotations").to_string();
    let outbox = f.open();
    f.pin(&outbox, "p", "pin", true, 0);
    assert!(outbox.step(&f.dest, 0).await.unwrap());
    let retry = f.batch(&outbox, "pin");
    assert_eq!(retry.phase, Phase::Retryable);
    assert_eq!(retry.resume, Some(Phase::Saved));

    let local = Destination { selection: Selection::default(), ..f.dest.clone() };
    let outbox = f.open();
    assert!(outbox.step(&local, 1).await.unwrap());
    assert_eq!(queue.paths(), ["/annotations", "/annotations", "/annotations/unreserve"]);
    assert_eq!(queue.request(1).method, "POST");
    assert_eq!(queue.request(1).body, queue.request(0).body);
    assert!(!outbox.contains("pin"));
    assert!(f.mock.submissions.lock().unwrap().is_empty());
}

#[tokio::test]
async fn release_accepts_the_persisted_retry_before_scheduler_normalization() {
    let f = Fixture::new();
    let outbox = f.open();
    f.pin(&outbox, "p", "pin", true, 0);
    let mut retry = f.batch(&outbox, "pin");
    retry.fail(Failure::Retry("Queue offline".into(), None), 0);
    retry.releasing = true;

    assert!(matches!(outbox.perform(&retry).await, Ok(Progress::Released)));
    assert_eq!(claim(&f.dest, "pin").await, 200);
}

#[tokio::test]
async fn disable_retries_release_on_the_original_queue_after_a_restart() {
    let queue = serve(vec![
        Reply::new(201, "{}"),
        Reply::new(200, r#"{"data":{"id":"pin","status":"todo","reservedBy":"annotator:pin"}}"#),
        Reply::new(503, "{}"),
        Reply::new(200, r#"{"data":{"id":"pin","status":"todo"}}"#),
    ]);
    let mut f = Fixture::new();
    let local = Destination { selection: Selection::default(), ..f.dest.clone() };
    f.dest.queue_url = queue.url("/annotations").to_string();
    let outbox = f.open();
    f.pin(&outbox, "p", "pin", true, 0);
    f.drain(&outbox, 1).await;
    assert!(outbox.step(&local, 2).await.unwrap());
    let outbox = f.open();
    assert!(!outbox.step(&local, 3).await.unwrap());
    assert!(outbox.step(&local, 10_000).await.unwrap());
    assert!(!outbox.contains("pin"));
    assert_eq!(
        queue.paths(),
        ["/annotations", "/annotations/reserve", "/annotations/unreserve", "/annotations/unreserve"]
    );
    assert_eq!(queue.request(1).body, queue.request(3).body);
    assert_eq!(queue.request(3).method, "POST");
}

#[tokio::test]
async fn unknown_intake_outcome_keeps_ownership_until_reconciled() {
    let f = Fixture::new();
    let outbox = f.open();
    let local = Destination { selection: Selection::default(), ..f.dest.clone() };
    f.pin(&outbox, "p", "uncertain", true, 0);
    f.mock.failures.lock().unwrap().push_back(Failure::Unconfirmed("Lost reply".into()));
    f.drain(&outbox, 300_000).await;
    let outbox = f.open();
    outbox.step(&local, 400_000).await.unwrap();
    assert_eq!(claim(&local, "uncertain").await, 409);
    f.drain(&outbox, 400_001).await;
    assert_eq!(f.batch(&outbox, "uncertain").phase, Phase::Accepted);
    let calls = f.mock.submissions.lock().unwrap();
    assert_eq!(calls[0].0, calls[1].0);
}

/// The real Orbit processor against a fake Gateway, then a switch back to standalone Local + MCP.
#[tokio::test]
async fn direct_delivery_pending_batch_upload_across_upgrade_finishes_on_batch() {
    let f = Fixture::new();
    let gateway = serve(vec![
        Reply::new(201, r#"{"data":{"id":1}}"#),
        Reply::new(204, ""),
        Reply::new(201, r#"{"data":{"task_id":77,"status":"todo"}}"#),
        Reply::new(200, r#"{"data":{"outcome":"resolved","target":{"project_id":42,"instance_id":"i","route":"/"}}}"#),
        Reply::new(200, r#"{"data":{"task_id":77,"status":"completed","needs_attention":false}}"#),
    ]);
    let orbit = Destination {
        selection: Selection { processor_id: "orbit".into(), destination_key: format!("http://127.0.0.1:{}", gateway.port) },
        queue_url: f.dest.queue_url.clone(),
    };
    let local = Destination { selection: Selection::default(), ..f.dest.clone() };
    let outbox = Outbox::open(f.store.clone(), Registry::builtin(), &orbit);
    let record = |id: &str| {
        json!({"id":id,"comment":"Fix this","url":"https://app.example.test/a",
            "screenshot":"data:image/jpeg;base64,/9j/AAEC","native":{"project":"p",
            "app":{"bundleId":"com.example.commander"},
            "surface":{"surfaceKind":"browser","environmentId":"env","threadId":"thread"}}})
    };
    // A previous version reserved the capture, resolved it and froze the batch.
    // The intake reply may have been lost. The original request must be replayed.
    let old = record("sent");
    Local::post(&orbit, &old).await.unwrap();
    Local::reserve(&orbit, "sent").await.unwrap();
    let mut batch = Batch::new(orbit.clone(), "42", &old, false, 0);
    batch.freeze();
    let batch_id = batch.id.clone();
    outbox.enqueue(batch, &old).unwrap();
    let path = outbox.files.root.join("journal.json");
    let mut saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    saved.as_object_mut().unwrap().remove("thread_routing");
    std::fs::write(path, saved.to_string()).unwrap();
    let outbox = Outbox::open(f.store.clone(), Registry::builtin(), &orbit);
    let drain = |dest: Destination, at: i64| {
        let outbox = &outbox;
        async move {
            for _ in 0..30 {
                if !outbox.step(&dest, at).await.unwrap() {
                    return;
                }
            }
            panic!("Scheduler did not settle");
        }
    };
    assert_eq!(claim(&local, "sent").await, 409);
    drain(orbit.clone(), 300_000).await;
    let sent = f.batch(&outbox, "sent");
    assert_eq!(sent.phase, Phase::Accepted);
    assert_eq!(sent.pins[0].upload_ref.as_deref(), Some("1"));
    assert_eq!(sent.remote.as_ref().unwrap().receipt.task_id, "77");
    assert_eq!(
        gateway.paths(),
        [
            "/api/v1/annotations",
            "/api/v1/annotations/1/screenshot?environment_id=env&thread_id=thread",
            "/api/v1/tasks/annotator-batches",
        ]
    );
    let intake: Value = serde_json::from_slice(&gateway.request(0).body).unwrap();
    assert!(intake.get("notify_owner").is_none());
    assert_eq!(gateway.request(0).header("Idempotency-Key"), Some("sent"));
    assert_eq!(sent.id, batch_id);
    let batch: Value = serde_json::from_slice(&gateway.request(2).body).unwrap();
    assert_eq!(batch["batch_id"], json!(sent.id));
    assert_eq!((batch["project_id"].clone(), batch["entry"].clone()), (json!(42), json!("thread")));

    // A later capture is reserved and resolved, but not yet accepted.
    let mut later = record("later");
    later["native"]["surface"] = Value::Null;
    outbox.save(&orbit, "p", &later, false, 301_000).unwrap();
    drain(orbit.clone(), 301_000).await;
    assert_eq!(f.batch(&outbox, "later").phase, Phase::HeldBatching);

    // Switching to Local returns only unaccepted work to MCP and keeps the receipt.
    drain(local.clone(), 302_000).await;
    assert_eq!(claim(&local, "later").await, 200);
    assert!(!outbox.contains("later"));
    assert_eq!(claim(&local, "sent").await, 409);
    assert_eq!(f.batch(&outbox, "sent").phase, Phase::Accepted);
    assert_eq!(gateway.paths().len(), 4);

    // Back on Orbit, the accepted batch is polled, never resubmitted.
    drain(orbit.clone(), 400_000).await;
    let remote = f.batch(&outbox, "sent").remote.unwrap();
    assert_eq!(remote.state, RemoteState::Done);
    assert_eq!(remote.receipt.source_environment_id.as_deref(), Some("env"));
    assert_eq!(remote.receipt.source_thread_id.as_deref(), Some("thread"));
    assert_eq!(remote.receipt.uploaded_ids, ["1"]);
    // Best-effort reads follow. Their unusable replies leave the task status intact.
    assert_eq!(
        gateway.paths()[4..],
        [
            "/api/v1/tasks/77",
            "/api/v1/tasks/77/agents",
            "/api/v1/annotations?environment_id=env&thread_id=thread",
        ]
    );
}

#[test]
fn pre_8f2_journal_receipts_still_load() {
    // A receipt as 8F-1 wrote it, without the 8F-2 fields.
    let old = json!({"state":"inProgress","receipt":{"taskId":"77","instanceId":"i-1","instanceUrl":null,
        "environmentId":"env","threadId":"thread"}});
    let status: Status = serde_json::from_value(old.clone()).unwrap();
    assert_eq!(status.receipt.thread_link, None);
    assert!(status.receipt.uploaded_ids.is_empty());
    // Empty new fields are not written, so an old app can still read the journal.
    assert_eq!(serde_json::to_value(&status).unwrap(), old);
}

fn orbit_destination(key: &str, queue: &str) -> Destination {
    Destination {
        selection: Selection { processor_id: "orbit".into(), destination_key: key.into() },
        queue_url: queue.into(),
    }
}

#[test]
fn remote_wake_polls_matching_active_receipts_in_memory_only() {
    let root = temp_dir("wake");
    let dest = orbit_destination("https://gateway.orbit", "http://127.0.0.1:29703/annotations");
    let outbox = Outbox::with_accepted(root.clone(), &dest, &["77", "78", "done"]);
    let journal = root.join("outbox/journal.json");
    // A Done receipt is no longer polled.
    outbox.journal.lock().unwrap().as_mut().unwrap().batches[2].retry_at = None;
    let before = std::fs::read(&journal).unwrap();
    let modified = std::fs::metadata(&journal).unwrap().modified().unwrap();

    // Another task, another Gateway, or another queue URL wakes nothing.
    assert!(!outbox.wake_remote(&dest, Some("79")));
    assert!(!outbox.wake_remote(&orbit_destination("https://other.orbit", &dest.queue_url), None));
    assert!(!outbox.wake_remote(&orbit_destination(&dest.selection.destination_key, "http://127.0.0.1:1/a"), None));
    assert!(!outbox.wake_remote(&dest, Some("done")));
    assert_eq!(outbox.retry_at("77"), Some(i64::MAX));

    assert!(outbox.wake_remote(&dest, Some("77")));
    assert_eq!((outbox.retry_at("77"), outbox.retry_at("78"), outbox.retry_at("done")), (Some(0), Some(i64::MAX), None));
    assert!(outbox.wake_remote(&dest, None));
    assert_eq!((outbox.retry_at("78"), outbox.retry_at("done")), (Some(0), None));
    // The wake is in memory only.
    assert_eq!(std::fs::read(&journal).unwrap(), before);
    assert_eq!(std::fs::metadata(&journal).unwrap().modified().unwrap(), modified);
    // The scheduler now picks the woken receipt; Done stays out.
    let job = outbox.next(&dest, false, 1).unwrap().unwrap();
    assert_eq!(job.phase, Phase::Accepted);
    assert_ne!(job.remote.unwrap().receipt.task_id, "done");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn remote_wake_skips_unaccepted_batches_and_a_broken_journal() {
    let root = temp_dir("wake-broken");
    let dest = orbit_destination("https://gateway.orbit", "http://127.0.0.1:29703/annotations");
    let outbox = Outbox::with_accepted(root.clone(), &dest, &["77"]);
    {
        let mut guard = outbox.journal.lock().unwrap();
        let batch = &mut guard.as_mut().unwrap().batches[0];
        batch.phase = Phase::Retryable;
    }
    assert!(!outbox.wake_remote(&dest, None));
    *outbox.journal.lock().unwrap() = Err("broken".into());
    assert!(!outbox.wake_remote(&dest, None));
    let _ = std::fs::remove_dir_all(&root);
}
