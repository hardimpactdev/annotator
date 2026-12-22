use super::*;
use crate::testutil::{serve, serve_with, temp_dir, Reply, Server};
use std::net::TcpListener;

const INTAKE: &str = "/api/v1/annotations";
const UPLOAD: &str = "/api/v1/annotations/42/screenshot?environment_id=mac&thread_id=thread%3A1";
const RESOLVE: &str = "/api/v1/annotations/resolve-target";
const BATCH: &str = "/api/v1/tasks/annotator-batches";

fn created() -> Reply {
    Reply::new(201, r#"{"data":{"id":42}}"#)
}

fn resolved() -> Reply {
    Reply::new(200, r#"{"data":{"outcome":"resolved","target":{"project_id":7}}}"#)
}

fn task(status: &str) -> Reply {
    Reply::new(
        200,
        &json!({"data":{"task_id":17,"status":status,"environment_id":"agent","thread_id":"worker"}}).to_string(),
    )
}

fn record(id: &str, owned: bool) -> Value {
    let mut record = json!({"id":id,"comment":id,"native":{"project":"App","app":{"bundleId":"test.app"}},
        "screenshot":"data:image/jpeg;base64,/9j/AAEC"});
    if owned {
        record["native"]["surface"] = json!({"environmentId":"mac","threadId":"thread:1"});
    }
    record
}

struct Mac {
    hub: Server,
    queue: Server,
    dest: Destination,
    outbox: Outbox,
}

impl Mac {
    fn new(replies: Vec<Reply>) -> Self {
        let hub = serve(replies);
        let queue = serve_with(TcpListener::bind("127.0.0.1:0").unwrap(), |request| {
            let mut data: Value = serde_json::from_slice(&request.body).unwrap();
            data["status"] = json!("todo");
            Reply::new(200, &json!({"data":data}).to_string())
        });
        let dest = Destination {
            selection: Selection {
                processor_id: ORBIT.into(),
                destination_key: hub.url("/").into(),
            },
            queue_url: queue.url("/queue").into(),
        };
        let outbox = Outbox::open(
            PendingStore {
                root: temp_dir("direct"),
            },
            Registry::builtin(),
            &dest,
        );
        Self {
            hub,
            queue,
            dest,
            outbox,
        }
    }

    fn enable_vm(&self) {
        let path = &self.outbox.model_env;
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(
            path,
            format!(
                "ORBIT_SERVICES_URL={}\nORBIT_MODEL_KEY=test-key\n",
                self.hub.url("/door")
            ),
        )
        .unwrap();
    }

    fn save(&self, record: &Value, exclude: bool) {
        self.outbox.save(&self.dest, "app", record, exclude, 0).unwrap();
    }

    fn pause(&self, project: &str, paused: bool) {
        self.outbox
            .control(self.dest.clone(), project.into(), Control::Pause { paused })
            .unwrap();
    }

    fn restart(&mut self) {
        self.outbox = Outbox::open(self.outbox.store.clone(), Registry::builtin(), &self.dest);
    }

    async fn drain(&self, at: i64) {
        for _ in 0..30 {
            if !self.outbox.step(&self.dest, at).await.unwrap() {
                return;
            }
        }
        panic!("Outbox did not settle");
    }

    fn body(&self, index: usize) -> Value {
        serde_json::from_slice(&self.hub.request(index).body).unwrap()
    }

    fn view(&self) -> Value {
        self.outbox.view(&self.dest)
    }

    fn sent(&self) {
        let view = self.view();
        assert_eq!(view["pins"]["owned"]["phase"], "sent_to_thread", "{view}");
        assert_eq!(view["vmAccepted"], 0);
        assert_eq!(view["pending"], 0);
        assert_eq!(view["projects"], json!([]));
        assert_eq!(self.outbox.files.pending_count(), 0);
    }
}

impl Drop for Mac {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.outbox.store.root);
    }
}

#[tokio::test]
async fn direct_delivery_thread_owned_sends_notify_owner_and_no_batch() {
    let mut mac = Mac::new(vec![created(), Reply::new(204, "")]);
    mac.save(&record("owned", true), false);
    assert_eq!(mac.view()["projects"], json!([]));
    // Reserve the local copy, then persist intake before uploading.
    for _ in 0..2 {
        assert!(mac.outbox.step(&mac.dest, 0).await.unwrap());
    }
    assert_eq!(mac.queue.paths(), ["/queue", "/queue/reserve"]);
    assert_eq!(mac.view()["pending"], 1);
    assert_eq!(mac.hub.paths(), [INTAKE]);
    let post = mac.hub.request(0);
    assert_eq!(post.method, "POST");
    assert_eq!(post.header("Idempotency-Key"), Some("owned"));
    assert_eq!(post.header("Authorization"), None);
    assert_eq!(
        mac.body(0),
        json!({
            "notify_owner":true,"environment_id":"mac","thread_id":"thread:1","screenshot":"expected",
            "target":{"surface":"native_app","app_bundle_id":"test.app"},
            "capture":{"environment_id":"mac","capture_id":"owned","comment":"owned","details":{"app_bundle_id":"test.app"}}
        })
    );
    mac.restart();
    mac.drain(1).await;
    mac.sent();
    let put = mac.hub.request(1);
    assert_eq!(put.method, "PUT");
    assert_eq!(put.header("Content-Type"), Some("image/jpeg"));
    assert_eq!(put.header("Authorization"), None);
    assert_eq!(put.body, [255, 216, 255, 0, 1, 2]);
    mac.restart();
    assert!(!mac.outbox.wake_remote(&mac.dest, None));
    mac.drain(1_000_000).await;
    mac.sent();
    assert_eq!(mac.hub.paths(), [INTAKE, UPLOAD]);
}

#[tokio::test]
async fn direct_delivery_paused_project_waits_for_resume() {
    let mut mac = Mac::new(vec![created(), Reply::new(204, "")]);
    mac.pause("app", true);
    mac.save(&record("owned", true), false);
    mac.drain(0).await;
    assert_eq!(mac.queue.paths(), ["/queue", "/queue/reserve"]);
    assert!(mac.hub.paths().is_empty());
    mac.restart();
    check_paused_delivery(mac, "app").await;
}

#[tokio::test]
async fn direct_delivery_paused_upload_resumes_without_repeating_intake() {
    let mut mac = Mac::new(vec![created(), Reply::new(204, "")]);
    mac.save(&record("owned", true), false);
    for _ in 0..2 {
        assert!(mac.outbox.step(&mac.dest, 0).await.unwrap());
    }
    assert_eq!(mac.hub.paths(), [INTAKE]);
    mac.pause("app", true);
    mac.restart();
    mac.drain(1_000_000).await;
    assert_eq!(mac.hub.paths(), [INTAKE]);
    assert_eq!(mac.view()["pins"]["owned"]["phase"], "paused");
    mac.pause("app", false);
    mac.drain(1_000_001).await;
    assert_eq!(mac.hub.paths(), [INTAKE, UPLOAD]);
    mac.sent();
}

#[tokio::test]
async fn direct_delivery_paused_held_upgrade_waits_for_resume() {
    let mut mac = Mac::new(vec![created(), Reply::new(204, "")]);
    let capture = record("owned", true);
    let mut held = Batch::new(mac.dest.clone(), "7", &capture, false, 0);
    held.phase = Phase::HeldBatching;
    held.schedule(&Timing::default());
    let policy = Policy {
        project: held.project.clone(),
        paused: true,
        timing: Timing::default(),
    };
    let old = json!({"batches":[held], "policies":[policy], "last_external":mac.dest.selection});
    mac.outbox
        .files
        .save("owned", &serde_json::to_vec(&capture).unwrap())
        .unwrap();
    std::fs::write(mac.outbox.files.root.join("journal.json"), old.to_string()).unwrap();
    mac.restart();
    check_paused_delivery(mac, "7").await;
}

async fn check_paused_delivery(mac: Mac, project: &str) {
    mac.drain(1_000_000).await;
    assert!(mac.hub.paths().is_empty());
    let view = mac.view();
    assert_eq!(view["pending"], 1);
    assert_eq!(view["pins"]["owned"]["phase"], "paused");
    // The resolved project may only be reachable through the library's Resume button.
    let row = &view["projects"][0];
    assert_eq!(row["projectId"], project);
    assert_eq!(row["paused"], true);
    assert_eq!(row["pending"], 1);
    assert_eq!(row["ready"], 0);
    mac.pause(row["projectId"].as_str().unwrap(), false);
    mac.drain(1_000_001).await;
    assert_eq!(mac.hub.paths(), [INTAKE, UPLOAD]);
    assert_eq!(mac.body(0)["notify_owner"], true);
    mac.sent();
}

#[tokio::test]
async fn direct_delivery_split_before_hold_in_a_mixed_project() {
    let mac = Mac::new(vec![resolved(), created(), task("todo")]);
    mac.save(&record("unowned", false), false);
    mac.drain(0).await;
    mac.save(&record("owned", true), true);
    mac.drain(1).await;
    assert_eq!(mac.view()["pins"]["owned"]["phase"], "sent_to_thread");
    assert_eq!(mac.view()["projects"][0]["ready"], 1);
    mac.drain(300_000).await;
    assert_eq!(mac.hub.paths(), [RESOLVE, INTAKE, BATCH]);
    assert_eq!(mac.body(2)["annotations"], "1. unowned");
    assert_eq!(mac.body(2)["entry"], "annotator");
}

#[tokio::test]
async fn direct_delivery_upgrade_splits_held_pins_and_preserves_accepted_work() {
    let mut mac = Mac::new(vec![created(), task("todo")]);
    // The old outbox had already reserved both pins and resolved them to project 7.
    let mut held = Batch::new(mac.dest.clone(), "7", &record("unowned", false), true, 0);
    let owned = Batch::new(mac.dest.clone(), "7", &record("owned", true), true, 1);
    held.pins.extend(owned.pins);
    held.phase = Phase::HeldBatching;
    held.schedule(&Timing::default());
    for pin in &held.pins {
        let body = record(&pin.id, pin.id == "owned");
        mac.outbox
            .files
            .save(&pin.id, &serde_json::to_vec(&body).unwrap())
            .unwrap();
    }

    // Accepted captures no longer have a pending file to inspect.
    let mut accepted = Batch::new(mac.dest.clone(), "7", &record("previous", true), false, 0);
    accepted.phase = Phase::Accepted;
    accepted.remote = Some(Status {
        state: RemoteState::Done,
        receipt: Receipt {
            task_id: "16".into(),
            source_environment_id: Some("mac".into()),
            source_thread_id: Some("thread:1".into()),
            ..Default::default()
        },
    });
    let old = json!({"batches":[held, accepted], "policies":[], "last_external":mac.dest.selection});
    std::fs::write(mac.outbox.files.root.join("journal.json"), old.to_string()).unwrap();
    mac.restart();
    assert_eq!(mac.view()["projects"][0]["ready"], 1);
    mac.drain(2).await;
    assert_eq!(mac.hub.paths(), [INTAKE]);
    assert_eq!(mac.body(0)["capture"]["capture_id"], "owned");
    assert_eq!(mac.body(0)["notify_owner"], true);
    mac.restart();
    mac.outbox
        .control(mac.dest.clone(), "7".into(), Control::SendNow)
        .unwrap();
    mac.drain(3).await;
    assert!(mac.queue.paths().is_empty());
    assert_eq!(mac.hub.paths(), [INTAKE, BATCH]);
    assert_eq!(mac.body(1)["batch_id"], held.id);
    assert_eq!(mac.body(1)["annotations"], "1. unowned");
    let pins = &mac.view()["pins"];
    assert_eq!(pins["owned"]["phase"], "sent_to_thread");
    assert_eq!(pins["previous"]["remote"], json!(accepted.remote));
}

#[tokio::test]
async fn direct_delivery_text_only_thread_owned_is_sent() {
    let mac = Mac::new(vec![created()]);
    let mut text = record("owned", true);
    text.as_object_mut().unwrap().remove("screenshot");
    text["native"]["app"] = Value::Null;
    mac.save(&text, false);
    mac.drain(0).await;
    assert_eq!(mac.hub.paths(), [INTAKE]);
    assert_eq!(mac.body(0)["notify_owner"], true);
    assert_eq!(mac.body(0)["screenshot"], "none");
    mac.sent();
}

#[tokio::test]
async fn direct_delivery_excluded_screenshot_is_sent_as_text() {
    let mac = Mac::new(vec![created()]);
    mac.save(&record("owned", true), true);
    mac.drain(0).await;
    assert_eq!(mac.hub.paths(), [INTAKE]);
    assert_eq!(mac.body(0)["screenshot"], "none");
    assert!(!mac.body(0).to_string().contains("base64"));
    assert_eq!(mac.view()["pins"]["owned"]["excludeScreenshot"], true);
    mac.sent();
}

#[tokio::test]
async fn direct_delivery_permanent_upload_failure_reports_missing() {
    let mut mac = Mac::new(vec![
        created(),
        Reply::new(413, ""),
        Reply::new(503, ""),
        Reply::new(204, ""),
    ]);
    mac.save(&record("owned", true), false);
    mac.drain(0).await;
    assert_eq!(mac.view()["pending"], 1);
    assert_eq!(mac.outbox.files.pending_count(), 1);
    mac.restart();
    mac.drain(10_000).await;
    assert_eq!(
        mac.hub.paths(),
        [INTAKE, UPLOAD, "/api/v1/annotations/42", "/api/v1/annotations/42"]
    );
    for i in [2, 3] {
        assert_eq!(mac.hub.request(i).method, "PATCH");
        assert_eq!(
            mac.body(i),
            json!({"environment_id":"mac","thread_id":"thread:1","screenshot":"missing"})
        );
    }
    mac.sent();
}

#[tokio::test]
async fn direct_delivery_lost_reply_retries_with_the_same_key() {
    let mut mac = Mac::new(vec![Reply::disconnect(), created(), Reply::new(204, "")]);
    mac.save(&record("owned", true), false);
    mac.drain(0).await;
    assert_eq!(mac.hub.paths(), [INTAKE]);
    mac.restart();
    let local = Destination {
        selection: Selection::default(),
        ..mac.dest.clone()
    };
    mac.outbox.step(&local, 1).await.unwrap();
    assert_eq!(mac.queue.paths(), ["/queue", "/queue/reserve"]);
    // The host may have accepted the lost request. A guest must never replay it.
    mac.enable_vm();
    mac.restart();
    mac.drain(10_000).await;
    assert_eq!(mac.hub.paths(), [INTAKE]);
    std::fs::remove_file(&mac.outbox.model_env).unwrap();
    mac.drain(10_000).await;
    assert_eq!(mac.hub.paths(), [INTAKE, INTAKE, UPLOAD]);
    for i in [0, 1] {
        assert_eq!(mac.hub.request(i).header("Idempotency-Key"), Some("owned"));
    }
    assert_eq!(mac.body(0), mac.body(1));
    mac.sent();
}

#[tokio::test]
async fn direct_delivery_unowned_batching_unchanged() {
    let mac = Mac::new(vec![resolved(), resolved(), task("todo")]);
    mac.save(&record("first", false), false);
    let mut partial = record("second", true);
    partial["native"]["surface"]["threadId"] = json!(" ");
    mac.save(&partial, false);
    mac.drain(299_999).await;
    assert_eq!(mac.hub.paths(), [RESOLVE, RESOLVE]);
    assert_eq!(mac.view()["projects"][0]["ready"], 2);
    mac.drain(300_000).await;
    assert_eq!(mac.hub.paths(), [RESOLVE, RESOLVE, BATCH]);
    let batch = mac.body(2);
    assert_eq!(batch["entry"], "annotator");
    assert_eq!(batch["project_id"], 7);
    assert_eq!(batch["annotations"], "1. first\n\n2. second");
    assert_eq!(mac.hub.request(2).header("Idempotency-Key"), batch["batch_id"].as_str());
}

#[tokio::test]
async fn direct_delivery_unowned_status_updates_unchanged() {
    let mut mac = Mac::new(vec![resolved(), task("todo"), task("running"), task("completed")]);
    mac.save(&record("first", false), false);
    mac.drain(300_000).await;
    let state = |mac: &Mac| mac.view()["pins"]["first"]["remote"]["state"].clone();
    assert_eq!(state(&mac), "handedOff");
    mac.restart();
    assert!(mac.outbox.wake_remote(&mac.dest, Some("17")));
    mac.drain(300_001).await;
    assert_eq!(state(&mac), "inProgress");
    mac.drain(340_000).await;
    assert_eq!(state(&mac), "done");
    assert!(!mac.outbox.wake_remote(&mac.dest, None));
    assert_eq!(
        mac.hub.paths(),
        [RESOLVE, BATCH, "/api/v1/tasks/17", "/api/v1/tasks/17"]
    );
}

fn guest_fixture() -> Mac {
    Mac::new(vec![
        Reply::new(
            201,
            r#"{"data":{"id":9,"owner":{"environment_id":"guest","thread_id":"active"}}}"#,
        ),
        Reply::new(204, ""),
    ])
}

async fn check_guest_delivery(mut mac: Mac) {
    let queue_paths = mac.queue.paths();
    mac.restart();
    let pending = mac.view();
    assert_eq!(pending["vmMode"], true);
    assert_eq!(pending["pending"], 1, "{pending}");
    assert_eq!(pending["pins"]["owned"]["phase"], "sending");
    assert!(mac.outbox.step(&mac.dest, 0).await.unwrap());
    assert_eq!(mac.hub.paths(), ["/door/api/v1/annotations"]);
    assert_eq!(mac.hub.request(0).header("Idempotency-Key"), Some("owned"));
    // Reopening rejects a journal that retained both delivery states.
    mac.restart();
    assert_eq!(mac.view()["pending"], 1);
    mac.drain(1).await;
    assert_eq!(mac.queue.paths(), queue_paths);
    assert_eq!(
        mac.hub.paths(),
        [
            "/door/api/v1/annotations",
            "/door/api/v1/annotations/9/screenshot?environment_id=guest&thread_id=active"
        ]
    );
    assert_eq!(mac.hub.request(0).header("Authorization"), Some("Bearer test-key"));
    for key in ["notify_owner", "environment_id", "thread_id"] {
        assert!(mac.body(0).get(key).is_none());
        assert!(mac.body(0)["capture"].get(key).is_none());
    }
    assert_eq!(mac.view()["vmAccepted"], 1);
    assert_eq!(mac.view()["pins"]["owned"]["phase"], "accepted");
}

#[tokio::test]
async fn direct_delivery_vm_mode_unchanged() {
    let mac = guest_fixture();
    mac.enable_vm();
    mac.save(&record("owned", true), false);
    check_guest_delivery(mac).await;
}

#[tokio::test]
async fn direct_delivery_vm_adopts_before_first_send() {
    let mac = guest_fixture();
    mac.pause("app", true);
    mac.save(&record("owned", true), false);
    mac.enable_vm();
    check_guest_delivery(mac).await;
}

#[tokio::test]
async fn direct_delivery_vm_adoption_survives_restart_before_reply() {
    let mut mac = guest_fixture();
    mac.save(&record("owned", true), false);
    mac.enable_vm();
    // Simulate a crash after dispatch, before the scheduler can save a response.
    let job = mac.outbox.next(&mac.dest, true, 0).unwrap().unwrap();
    assert!(matches!(job.vm, Some(Delivery::Intake)));
    assert!(job.thread.is_none());
    std::fs::remove_file(&mac.outbox.model_env).unwrap();
    mac.restart();
    mac.drain(0).await;
    assert!(mac.hub.paths().is_empty());
    assert!(mac.queue.paths().is_empty());
    mac.enable_vm();
    check_guest_delivery(mac).await;
}

#[tokio::test]
async fn direct_delivery_vm_adopts_after_local_reservation() {
    let mac = guest_fixture();
    mac.save(&record("owned", true), false);
    assert!(mac.outbox.step(&mac.dest, 0).await.unwrap());
    assert_eq!(mac.queue.paths(), ["/queue", "/queue/reserve"]);
    assert!(mac.hub.paths().is_empty());
    mac.enable_vm();
    check_guest_delivery(mac).await;
}

async fn check_guest_upgrade(phase: Phase) {
    let mac = guest_fixture();
    let capture = record("owned", true);
    let mut batch = Batch::new(mac.dest.clone(), "app", &capture, false, 0);
    batch.phase = phase;
    let old = json!({"batches":[batch], "policies":[], "last_external":mac.dest.selection});
    mac.outbox
        .files
        .save("owned", &serde_json::to_vec(&capture).unwrap())
        .unwrap();
    std::fs::write(mac.outbox.files.root.join("journal.json"), old.to_string()).unwrap();
    mac.enable_vm();
    check_guest_delivery(mac).await;
}

#[tokio::test]
async fn direct_delivery_vm_adopts_legacy_saved() {
    check_guest_upgrade(Phase::Saved).await;
}

#[tokio::test]
async fn direct_delivery_vm_adopts_legacy_resolving() {
    check_guest_upgrade(Phase::Resolving).await;
}
