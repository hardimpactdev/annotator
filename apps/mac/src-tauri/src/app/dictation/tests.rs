use super::*;
use crate::testutil::{serve_with, temp_dir, Reply, Request, Server};
use std::net::TcpListener;
use std::path::PathBuf;

struct Fixture {
    app: AppHandle,
    server: Server,
    root: PathBuf,
}

fn session(req: &Request) -> String {
    serde_json::from_slice::<Value>(&req.body).unwrap()["session"]
        .as_str()
        .unwrap()
        .into()
}

fn reply(path: &str, id: &str) -> Reply {
    match path {
        "/dictate/start" | "/dictate/cancel" => Reply::new(202, ""),
        _ => Reply::new(
            200,
            &json!({"session":id,"status":"complete","text":format!("spoken {id}")}).to_string(),
        ),
    }
}

async fn until(test: impl Fn() -> bool) {
    tokio::time::timeout(Duration::from_secs(8), async {
        while !test() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("timed out waiting for fixture");
}

impl Fixture {
    fn new(respond: impl Fn(&str, &str) -> Reply + Send + Sync + 'static) -> Self {
        let server = serve_with(TcpListener::bind("127.0.0.1:0").unwrap(), move |req| {
            respond(&req.path, &session(req))
        });
        let root = temp_dir("continuous");
        let app = AppHandle::default();
        app.manage(Mutex::new(Vec::<Value>::new()));
        app.manage(helper::Helper::default());
        helper::stop(&app); // No helper process or real display in unit tests.
        let settings = Settings::default();
        let outbox = Outbox::open(
            PendingStore { root: root.clone() },
            Registry::builtin(),
            &settings.destination(),
        );
        let client = OperatorClient::fixture(server.url(""));
        app.manage(Shared {
            core: Mutex::new(Core {
                settings,
                hotkey_error: None,
                permissions: Permissions::default(),
                permissions_known: true,
                annotating: true,
                server: ServerState::default(),
                projects: ProjectsStore::new(root.join("routes.json")),
                comment: None,
                drafts: Drafts::new(app.clone(), move || Ok(client.clone())),
                last_target: None,
                helper_error: None,
                screen_pane_pending: false,
                server_watch: None,
            }),
            queue: QueueMonitor::new(|| {}, || {}),
            outbox,
            permission_waiters: Mutex::default(),
            realtime: tokio::sync::watch::channel(None).0,
        });
        Self { app, server, root }
    }
    fn select(&self, id: &str) {
        selected(
            &self.app,
            json!({"record":{"id":id,"native":{},"screenshot":"fixture"}}),
        );
    }
    fn edit(&self, id: &str, text: &str) {
        command(
            &self.app,
            "update_comment",
            &json!({"id":id,"text":text,"excludeScreenshot":true}),
        )
        .unwrap();
    }
    fn snapshot(&self, id: &str, text: &str, exclude: bool) {
        command(
            &self.app,
            "update_comment",
            &json!({
                "id": id, "text": text, "excludeScreenshot": exclude, "final": true,
                "includedAttempt": 0
            }),
        )
        .unwrap();
    }
    fn action(&self, id: &str, action: &str) {
        command(&self.app, action, &json!({"id":id})).unwrap();
    }
    fn active(&self, id: &str, phase: Phase) -> bool {
        with(&self.app, |c| {
            c.annotating
                && c.comment
                    .as_ref()
                    .is_some_and(|d| d.record.id() == id && d.phase == phase)
        })
    }
    fn events(&self, name: &str) -> Vec<Value> {
        self.app
            .state::<Mutex<Vec<Value>>>()
            .lock()
            .unwrap()
            .iter()
            .filter(|v| v["event"] == name)
            .map(|v| v["payload"].clone())
            .collect()
    }
    fn requests(&self, action: &str) -> Vec<String> {
        self.server
            .requests
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.path == format!("/dictate/{action}"))
            .map(session)
            .collect()
    }
    async fn saved(&self, id: &str) -> Value {
        until(|| {
            with(&self.app, |c| {
                c.last_target.as_ref().is_some_and(|v| v.id() == id)
            })
        })
        .await;
        let store = PendingStore {
            root: self.root.join("outbox"),
        };
        serde_json::from_slice(&store.read(id).unwrap()).unwrap()
    }
    fn journal(&self) -> Value {
        serde_json::from_slice(&std::fs::read(self.root.join("outbox/journal.json")).unwrap())
            .unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

#[tokio::test]
async fn continuous_dictation_handoff_preserves_typed_text_and_exclude_screenshot() {
    let f = Fixture::new(|path, id| match (path, id) {
        ("/dictate/start", "one") => reply(path, id).delayed(100),
        ("/dictate/wait", _) => reply(path, id).delayed(250),
        _ => reply(path, id),
    });
    f.select("one");
    f.edit("one", "typed");
    f.select("two");
    f.snapshot("one", "typed", true);
    assert!(f.active("two", Phase::Starting));
    until(|| f.active("two", Phase::Recording)).await;
    assert_eq!(f.requests("start"), ["one", "two"]);
    assert!(with(&f.app, |c| c.last_target.is_none()));
    f.edit("two", "untouched");
    assert_eq!(f.saved("one").await["comment"], "typed spoken one");
    assert_eq!(
        f.journal()["batches"][0]["pins"][0]["excludeScreenshot"],
        true
    );
    assert_eq!(f.requests("wait"), ["one"]);
    assert!(f.active("two", Phase::Recording));
    assert_eq!(
        with(&f.app, |c| c.comment.as_ref().unwrap().text()),
        "untouched"
    );
    assert!(f.events("hide-comment").is_empty());
}

#[tokio::test]
async fn continuous_dictation_handoff_start_failure_keeps_prev_finishing_and_next_editable() {
    for timeout in [false, true] {
        let f = Fixture::new(move |path, id| match (path, id) {
            ("/dictate/start", "two") if timeout => Reply::new(202, "").delayed(5300),
            ("/dictate/start", "two") => Reply::new(503, ""),
            _ => reply(path, id),
        });
        f.select("one");
        f.select("two");
        f.snapshot("one", "", false);
        f.edit("two", "typing");
        assert_eq!(f.saved("one").await["comment"], "spoken one");
        assert_eq!(f.requests("stop"), ["one"]);
        if timeout {
            until(|| !f.requests("cancel").is_empty()).await;
            assert_eq!(f.requests("cancel"), ["two"]);
        } else {
            assert!(f.requests("cancel").is_empty());
        }
        assert!(f.active("two", Phase::Idle));
        assert!(f.events("dictation").last().unwrap()["error"].is_string());
        f.edit("two", "manual");
        assert_eq!(
            with(&f.app, |c| c.comment.as_ref().unwrap().text()),
            "manual"
        );
        assert!(f.events("hide-comment").is_empty());
    }
}

#[tokio::test]
async fn continuous_dictation_manual_submit_keeps_annotate_mode_active() {
    let f = Fixture::new(reply);
    f.select("one");
    f.edit("one", "typed");
    f.action("one", "submit_comment");
    f.action("one", "submit_comment");
    assert_eq!(f.saved("one").await["comment"], "typed spoken one");
    assert!(with(&f.app, |c| c.annotating && c.comment.is_none()));
    assert_eq!(f.requests("stop"), ["one"]);
    assert_eq!(f.events("hide-comment").len(), 1);
    assert!(f.events("unregister-hotkey").is_empty());
    f.select("one");
    assert!(with(&f.app, |c| c.comment.is_none()));
    f.select("two");
    f.action("one", "submit_comment");
    assert!(with(&f.app, |c| c.comment.as_ref().unwrap().record.id() == "two"));
}

#[tokio::test]
async fn continuous_dictation_manual_stop_edit_retry_and_operator_off() {
    let f = Fixture::new(reply);
    with(&f.app, |c| c.settings.operator_auto_start = false);
    f.select("one");
    assert!(f.active("one", Phase::Idle));
    f.action("one", "start_dictation");
    f.edit("one", "typed");
    f.action("one", "stop_dictation");
    until(|| f.active("one", Phase::Idle)).await;
    assert_eq!(
        with(&f.app, |c| c.comment.as_ref().unwrap().text()),
        "typed spoken one"
    );
    command(
        &f.app,
        "update_comment",
        &json!({"id":"one","text":"edited","includedAttempt":1}),
    )
    .unwrap();
    f.action("one", "start_dictation");
    with(&f.app, |c| c.settings.operator_enabled = false);
    f.select("two");
    f.snapshot("one", "edited", false);
    assert_eq!(f.saved("one").await["comment"], "edited spoken one-2");
    assert_eq!(f.requests("start"), ["one", "one-2"]);
    assert_eq!(f.requests("stop"), ["one", "one-2"]);
    f.action("two", "start_dictation");
    assert!(f.active("two", Phase::Idle));
    assert!(command(&f.app, "submit_comment", &json!({"id":"two"})).is_err());
    f.edit("two", "manual");
    f.action("two", "submit_comment");
    assert_eq!(f.saved("two").await["comment"], "manual");
}

#[tokio::test]
async fn continuous_dictation_cancel_and_exit_keeps_background_sessions_finishing() {
    let f = Fixture::new(|path, id| match path {
        "/dictate/stop" | "/dictate/wait" => reply(path, id).delayed(250),
        _ => reply(path, id),
    });
    f.select("one");
    f.action("one", "stop_dictation");
    until(|| !f.requests("stop").is_empty()).await;
    f.select("two");
    f.snapshot("one", "", false);
    f.select("three");
    f.snapshot("two", "", false);
    f.edit("three", "discard");
    toggle(&f.app);
    assert!(with(&f.app, |c| !c.annotating && c.comment.is_none()));
    until(|| !f.requests("cancel").is_empty()).await;
    assert_eq!(f.requests("cancel"), ["three"]);
    until(|| with(&f.app, |c| c.drafts.background.is_empty())).await;
    assert_eq!(f.requests("wait"), ["two"]);
    assert_eq!(f.requests("stop"), ["one"]);
    assert_eq!(f.journal()["batches"].as_array().unwrap().len(), 2);
    assert_eq!(f.events("hide-comment").len(), 1);
    assert_eq!(f.events("unregister-hotkey"), [json!(2)]);
}

#[tokio::test]
async fn continuous_dictation_empty_background_discards_silently_and_error_is_non_blocking() {
    let f = Fixture::new(|path, id| match (path, id) {
        ("/dictate/wait", "one") => Reply::new(422, ""),
        ("/dictate/wait", "two") => Reply::new(504, ""),
        _ => reply(path, id),
    });
    f.select("one");
    f.select("two");
    f.snapshot("one", "", false);
    until(|| with(&f.app, |c| c.drafts.background.is_empty())).await;
    assert!(f.events("background-notice").is_empty());
    f.edit("two", "keep this");
    f.select("three");
    f.snapshot("two", "keep this", true);
    assert_eq!(f.saved("two").await["comment"], "keep this");
    assert_eq!(f.journal()["batches"].as_array().unwrap().len(), 1);
    assert_eq!(f.events("background-notice").len(), 1);
    assert!(f.events("alert").is_empty() && f.events("hide-comment").is_empty());
    assert!(f.active("three", Phase::Recording));
}

#[tokio::test]
async fn continuous_dictation_late_attempt_and_cancelled_stop_cannot_change_new_draft() {
    let f = Fixture::new(|path, id| match (path, id) {
        ("/dictate/stop", "one") => Reply::new(500, ""),
        ("/dictate/stop", "one-2") => reply(path, id).delayed(150),
        _ => reply(path, id),
    });
    f.select("one");
    f.edit("one", "original");
    f.action("one", "submit_comment");
    until(|| f.active("one", Phase::Idle)).await;
    assert!(f.events("dictation").last().unwrap()["error"].is_string());
    assert!(f.events("hide-comment").is_empty());
    f.action("one", "start_dictation");
    until(|| f.active("one", Phase::Recording)).await;
    complete(
        &f.app,
        &Key {
            id: "one".into(),
            attempt: 1,
        },
        Ok("late".into()),
    );
    assert!(f.active("one", Phase::Recording));
    assert_eq!(
        with(&f.app, |c| c.comment.as_ref().unwrap().text()),
        "original"
    );
    f.action("one", "submit_comment");
    until(|| f.requests("stop").len() == 2).await;
    hotkey_pressed(&f.app, Slot::Escape);
    with(&f.app, |c| c.annotating = true);
    f.select("two");
    f.edit("two", "new");
    until(|| f.active("two", Phase::Recording)).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(f.requests("cancel"), ["one-2"]);
    assert_eq!(f.events("hide-comment").len(), 1);
    assert!(f.active("two", Phase::Recording));
    assert!(with(&f.app, |c| c.last_target.is_none()
        && c.comment.as_ref().unwrap().text() == "new"));
}

#[tokio::test]
async fn continuous_dictation_manual_silence_and_typing_only_handoff() {
    let f = Fixture::new(|path, id| match path {
        "/dictate/stop" => Reply::new(
            200,
            &json!({"session":id,"status":"complete","text":"  "}).to_string(),
        ),
        _ => reply(path, id),
    });
    f.select("one");
    f.action("one", "submit_comment");
    until(|| f.active("one", Phase::Idle)).await;
    assert!(f.events("dictation").last().unwrap()["error"].is_string());
    f.edit("one", "typed after silence");
    with(&f.app, |c| c.settings.operator_enabled = false);
    f.select("two");
    f.snapshot("one", "typed after silence", true);
    assert_eq!(f.saved("one").await["comment"], "typed after silence");
    assert!(f.active("two", Phase::Idle));
    f.edit("two", "typed only");
    f.select("invalid id");
    f.snapshot("two", "typed only", true);
    assert_eq!(f.saved("two").await["comment"], "typed only");
    let id = with(&f.app, |c| c.comment.as_ref().unwrap().key().id);
    assert!(crate::annotations::is_valid_id(&id));
    assert_eq!(f.requests("start"), ["one"]);
}

#[tokio::test]
async fn continuous_dictation_final_snapshot_and_transcript_can_arrive_in_either_order() {
    for transcript_first in [true, false] {
        let (release, gate) = std::sync::mpsc::channel();
        let gate = Mutex::new(gate);
        let f = Fixture::new(move |path, id| {
            if path == "/dictate/wait" && !transcript_first {
                gate.lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(8))
                    .unwrap();
            }
            reply(path, id)
        });
        f.select("one");
        command(
            &f.app,
            "update_comment",
            &json!({"id":"one","text":"initial","excludeScreenshot":false}),
        )
        .unwrap();
        f.select("two");
        until(|| f.active("two", Phase::Recording)).await;
        until(|| f.requests("wait") == ["one"]).await;
        if transcript_first {
            until(|| with(&f.app, |c| c.drafts.background["one"].phase == Phase::Idle)).await;
        }
        f.edit("one", "initial plus last edit");
        assert!(with(&f.app, |c| {
            let d = &c.drafts.background["one"];
            d.typed_text == "initial plus last edit"
                && d.exclude
                && (d.phase == Phase::Idle) == transcript_first
        }));
        assert!(!f.root.join("outbox/journal.json").exists());
        f.snapshot("one", "initial plus final edit", true);
        f.snapshot("one", "stale", false);
        if !transcript_first {
            release.send(()).unwrap();
        }
        f.edit("two", "current");
        assert_eq!(
            f.saved("one").await["comment"],
            "initial plus final edit spoken one"
        );
        assert_eq!(
            f.journal()["batches"][0]["pins"][0]["excludeScreenshot"],
            true
        );
        assert_eq!(f.journal()["batches"].as_array().unwrap().len(), 1);
        assert!(f.active("two", Phase::Recording));
        assert_eq!(
            with(&f.app, |c| c.comment.as_ref().unwrap().text()),
            "current"
        );
    }
}

#[tokio::test]
async fn continuous_dictation_dropped_start_and_stop_clean_up_only_the_unconfirmed_session() {
    for dropped in ["/dictate/start", "/dictate/stop"] {
        let f = Fixture::new(move |path, id| {
            if path == dropped && id == "two" {
                return Reply::disconnect();
            }
            reply(path, id)
        });
        f.select("one");
        f.select("two");
        f.snapshot("one", "first", false);
        if dropped == "/dictate/stop" {
            until(|| f.active("two", Phase::Recording)).await;
            f.action("two", "stop_dictation");
        }
        until(|| f.active("two", Phase::Idle)).await;
        assert!(f.events("dictation").last().unwrap()["error"].is_string());
        stop_annotating(&f.app);
        until(|| !f.requests("cancel").is_empty()).await;
        assert_eq!(f.saved("one").await["comment"], "first spoken one");
        assert_eq!(f.requests("cancel"), ["two"]);
        assert!(!with(&f.app, |c| c.annotating));
    }
}

#[tokio::test]
async fn continuous_dictation_dropped_wait_does_not_cancel_either_session() {
    let f = Fixture::new(|path, id| match path {
        "/dictate/wait" => Reply::disconnect(),
        _ => reply(path, id),
    });
    f.select("one");
    f.select("two");
    f.snapshot("one", "typed", true);
    assert_eq!(f.saved("one").await["comment"], "typed");
    assert_eq!(f.events("background-notice").len(), 1);
    assert!(f.active("two", Phase::Recording));
    f.action("two", "submit_comment");
    assert_eq!(f.saved("two").await["comment"], "spoken two");
    assert!(f.requests("cancel").is_empty());
}
