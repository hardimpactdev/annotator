use super::*;
use crate::testutil::{serve, temp_dir, Reply};
use std::collections::VecDeque;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

#[derive(Default)]
struct Mock {
    active: Mutex<bool>,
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
    }
}

impl AnnotationProcessor for Mock {
    fn id(&self) -> &'static str {
        "mock"
    }
    fn health(&self, _: &Destination) -> Result<(), Failure> {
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
async fn settings_changes_never_redirect_saved_work_or_release_remote_ownership() {
    let f = Fixture::new();
    let outbox = f.open();
    let mut other = f.dest.clone();
    other.selection.destination_key = "two".into();
    let local = Destination { selection: Selection::default(), ..f.dest.clone() };
    f.pin(&outbox, "p", "sent", true, 0);
    f.drain(&outbox, 300_000).await;
    f.pin(&outbox, "p", "queued", false, 310_000);
    f.drain(&outbox, 310_000).await;
    let outbox = f.open();
    for dest in [&other, &local] {
        assert!(!outbox.step(dest, 1_000_000).await.unwrap());
        assert_eq!(outbox.view(dest)["projects"], json!([]));
    }
    assert_eq!(f.mock.submissions.lock().unwrap().len(), 1);
    let client = crate::http::short();
    let claim = |id: &str| {
        client.post(format!("{}/claim", local.queue_url)).json(&json!({"id":id,"claimHolder":"agent"})).send()
    };
    for id in ["sent", "queued"] {
        let reply = claim(id).await.unwrap();
        assert_eq!(reply.status(), 409);
        assert_eq!(reply.json::<Value>().await.unwrap()["code"], "annotation_reserved");
    }
    outbox.save(&local, "p", &json!({"id":"new","comment":"local"}), false, 1_000_001).unwrap();
    outbox.step(&local, 1_000_001).await.unwrap();
    assert_eq!(claim("new").await.unwrap().status(), 200);
    assert_eq!(f.batch(&outbox, "queued").phase, Phase::HeldBatching);
    f.drain(&outbox, 1_000_002).await;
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
    let outbox = f.open();
    f.drain(&outbox, 86_400_003).await;
    assert_eq!(f.batch(&outbox, "sent").remote.unwrap().receipt, receipt());
    assert_eq!(outbox.view(&f.dest)["pins"]["sent"]["remote"]["receipt"]["threadId"], "thread");
    assert_eq!(f.mock.submissions.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn reservation_conflict_never_dispatches_and_standalone_is_loopback_only() {
    let server = serve(vec![Reply::new(201, "{}"), Reply::new(409, "{}")]);
    let mut f = Fixture::new();
    f.dest.queue_url = server.url("/annotations").to_string();
    let outbox = f.open();
    f.pin(&outbox, "p", "one", true, 0);
    f.drain(&outbox, 800_000).await;
    assert_eq!(server.paths(), ["/annotations", "/annotations/reserve"]);
    assert_eq!(f.batch(&outbox, "one").phase, Phase::NeedsAttention);
    assert!(f.mock.submissions.lock().unwrap().is_empty());
    assert_eq!(Settings::default().processor.processor_id, LOCAL);
    let external = Settings { server_url: "https://example.test/annotations".into(), ..Settings::default() };
    assert!(external.server().is_none());
    assert!(Local.health(&external.destination()).is_err());
}

#[tokio::test]
async fn local_legacy_import_retry_and_rejection_are_pinned_to_original_queue() {
    let server = serve(vec![Reply::new(500, "{}"), Reply::new(201, "{}"), Reply::new(422, "{}")]);
    let other = serve(vec![Reply::new(201, "{}")]);
    let local = Destination { queue_url: server.url("/annotations").to_string(), selection: Selection::default() };
    let store = PendingStore { root: temp_dir("legacy") };
    store.save("old", br#"{"id":"old","comment":"legacy"}"#).unwrap();
    let outbox = Outbox::open(store.clone(), Registry::builtin(), &local);
    assert_eq!(store.pending_count(), 0);
    outbox.step(&local, 0).await.unwrap();
    assert_eq!(outbox.view(&local)["pending"], 1);
    let switched = Destination { queue_url: other.url("/annotations").to_string(), ..local.clone() };
    let outbox = Outbox::open(store.clone(), Registry::builtin(), &switched);
    assert!(!outbox.step(&switched, 10_000).await.unwrap());
    assert!(other.paths().is_empty());
    outbox.retry_local(&local).unwrap();
    outbox.step(&local, 1).await.unwrap();
    assert_eq!(outbox.view(&local)["pending"], 0);
    outbox.save(&local, "p", &json!({"id":"bad","comment":"fixture"}), false, 2).unwrap();
    outbox.step(&local, 2).await.unwrap();
    assert_eq!(store.failed_count(), 1);
    assert_eq!(server.paths(), ["/annotations"; 3]);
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
