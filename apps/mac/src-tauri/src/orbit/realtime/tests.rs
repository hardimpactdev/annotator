use super::*;
use crate::outbox::Outbox;
use crate::processor::Selection;
use crate::testutil::{serve_with, temp_dir, Reply, Server};
use futures_util::SinkExt;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio::io::AsyncReadExt;
use tokio_tungstenite::tungstenite::Message;

fn url(text: &str) -> url::Url {
    url::Url::parse(text).unwrap()
}

fn setup(url: &str) -> Value {
    json!({"data":{"url":url,"auth_endpoint":AUTH_ENDPOINT,"subjects":{"fleet":"orbit.events.>"}}})
}

#[test]
fn config_accepts_only_safe_socket_urls() {
    let https = url("https://gateway.orbit");
    let local = url("http://127.0.0.1:9000");
    assert_eq!(
        config(&https, &setup("wss://gateway.orbit:4223/")),
        Ok(Config { url: "wss://gateway.orbit:4223/".into(), subject: "orbit.events.>".into() })
    );
    // The older single subject field.
    let old = json!({"data":{"url":"wss://gateway.orbit:4223/","auth_endpoint":AUTH_ENDPOINT,"subject":"orbit.events.>"}});
    assert_eq!(config(&https, &old).unwrap().subject, "orbit.events.>");
    for bad in [
        "ws://gateway.orbit:4223/",
        "ws://127.0.0.1:4223/",
        "wss://user:pass@gateway.orbit:4223/",
        "wss://user@gateway.orbit:4223/",
        "wss://gateway.orbit:4223/?a=1",
        "wss://gateway.orbit:4223/#x",
        "wss://gateway.orbit:4223/\n",
        "wss://gate\tway.orbit/",
        "wss:gateway.orbit",
        "https://gateway.orbit/",
        "nats://gateway.orbit:4222",
        "wss:///",
        "",
    ] {
        assert!(config(&https, &setup(bad)).is_err(), "{bad:?}");
    }
    let mut wrong = setup("wss://gateway.orbit:4223/");
    wrong["data"]["auth_endpoint"] = json!("/api/v1/realtime/other");
    assert!(config(&https, &wrong).is_err());
    wrong["data"]["auth_endpoint"] = Value::Null;
    assert!(config(&https, &wrong).is_err());
    let mut empty = setup("wss://gateway.orbit:4223/");
    empty["data"]["subjects"]["fleet"] = json!("");
    assert!(config(&https, &empty).is_err());

    // Plain ws:// only on loopback, and only for a loopback http:// Gateway.
    for ok in ["ws://127.0.0.1:4223/", "ws://localhost:4223/", "ws://[::1]:4223/"] {
        assert!(config(&local, &setup(ok)).is_ok(), "{ok}");
    }
    assert!(config(&local, &setup("ws://10.0.0.1:4223/")).is_err());
    assert!(config(&url("https://localhost"), &setup("ws://127.0.0.1:4223/")).is_err());
}

#[test]
fn grants_and_refresh_times() {
    assert_eq!(grant(&json!({"data":{"token":"t","expires_at":100}})), Ok(Grant { token: "t".into(), expires_at: 100 }));
    assert!(grant(&json!({"data":{"token":"","expires_at":100}})).is_err());
    assert!(grant(&json!({"data":{"token":"t","expires_at":"100"}})).is_err());
    assert!(grant(&json!({"data":{"token":"t"}})).is_err());
    assert_eq!(refresh_after(1_000 + 3_600, 1_000), Duration::from_secs(870));
    assert_eq!(refresh_after(1_000 + 300, 1_000), Duration::from_secs(270));
    assert_eq!(refresh_after(1_000 + 40, 1_000), Duration::from_secs(30));
    assert_eq!(refresh_after(0, 1_000), Duration::from_secs(30));
}

#[test]
fn notices_map_to_wakes() {
    let wake = |v: Value| parse(v.to_string().as_bytes());
    assert_eq!(wake(json!({"type":"annotation.invalidated","data":{}})), Some(Wake::All));
    assert_eq!(wake(json!({"type":"annotation.invalidated"})), Some(Wake::All));
    assert_eq!(wake(json!({"type":"tasks.updated","data":{}})), Some(Wake::All));
    assert_eq!(wake(json!({"type":"task.updated","data":{"task_id":77}})), Some(Wake::Task("77".into())));
    assert_eq!(wake(json!({"type":"task.deleted","data":{"task_id":"78"}})), Some(Wake::Task("78".into())));
    assert_eq!(wake(json!({"type":"task.updated","data":"{\"task_id\":79}"})), Some(Wake::Task("79".into())));
    assert_eq!(wake(json!({"type":"agent_thread.updated","data":{"task_group_id":80}})), Some(Wake::Task("80".into())));
    assert_eq!(wake(json!({"type":"task.updated","data":{"task_id":""}})), None);
    assert_eq!(wake(json!({"type":"task.updated","data":{"task_id":1.5}})), None);
    assert_eq!(wake(json!({"type":"task.updated","data":{}})), None);
    assert_eq!(wake(json!({"type":"task.updated","data":"not json"})), None);
    assert_eq!(wake(json!({"type":"agent_thread.updated","data":{"task_id":80}})), None);
    assert_eq!(wake(json!({"type":"environment.updated","data":{"task_id":1}})), None);
    assert_eq!(wake(json!({"data":{"task_id":1}})), None);
    assert_eq!(parse(b"{not json"), None);
    assert_eq!(parse(b""), None);
}

#[test]
fn pending_wakes_coalesce() {
    let dest = destination("https://gateway.orbit", "q");
    let calls = Mutex::new(Vec::new());
    let record = |_: &Destination, task: Option<&str>| {
        calls.lock().unwrap().push(task.map(str::to_owned));
        true
    };
    let mut pending = Pending::default();
    pending.add(Wake::Task("2".into()));
    pending.add(Wake::Task("1".into()));
    pending.add(Wake::Task("2".into()));
    pending.flush(&dest, &record);
    assert_eq!(*calls.lock().unwrap(), [Some("1".into()), Some("2".into())]);
    pending.flush(&dest, &record);
    assert_eq!(calls.lock().unwrap().len(), 2);
    // An all-wake covers every task.
    pending.add(Wake::Task("1".into()));
    pending.add(Wake::All);
    pending.flush(&dest, &record);
    assert_eq!(calls.lock().unwrap()[2..], [None]);
}

// MARK: - A fake NATS server over WebSocket

enum Command {
    Push(String),
    Close,
}

#[derive(Default)]
struct Nats {
    port: u16,
    /// `auth_token` of every CONNECT, in order.
    tokens: Mutex<Vec<String>>,
    /// TCP connections accepted and still open.
    accepted: AtomicUsize,
    open: AtomicUsize,
    subscribed: AtomicUsize,
    /// Accept TCP but never answer the WebSocket handshake.
    stall: AtomicBool,
    current: Mutex<Option<mpsc::UnboundedSender<Command>>>,
}

impl Nats {
    async fn start() -> Arc<Nats> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let nats = Arc::new(Nats { port: listener.local_addr().unwrap().port(), ..Default::default() });
        let server = nats.clone();
        tokio::spawn(async move {
            while let Ok((tcp, _)) = listener.accept().await {
                server.accepted.fetch_add(1, Ordering::SeqCst);
                server.open.fetch_add(1, Ordering::SeqCst);
                let server = server.clone();
                tokio::spawn(async move {
                    server.clone().connection(tcp).await;
                    server.open.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });
        nats
    }

    async fn connection(self: Arc<Self>, mut tcp: tokio::net::TcpStream) {
        if self.stall.load(Ordering::SeqCst) {
            let mut buffer = [0; 1024];
            while matches!(tcp.read(&mut buffer).await, Ok(n) if n > 0) {}
            return;
        }
        let Ok(socket) = tokio_tungstenite::accept_async(tcp).await else { return };
        let (mut sink, mut stream) = socket.split();
        let info = r#"INFO {"server_id":"fake","server_name":"fake","version":"2.10.0","proto":1,"max_payload":1048576,"headers":true,"auth_required":true}"#;
        if sink.send(Message::binary(format!("{info}\r\n").into_bytes())).await.is_err() {
            return;
        }
        let (tx, mut commands) = mpsc::unbounded_channel();
        *self.current.lock().unwrap() = Some(tx);
        let mut buffer = String::new();
        let mut subscription: Option<(String, String)> = None;
        loop {
            tokio::select! {
                frame = stream.next() => {
                    let Some(Ok(frame)) = frame else { return };
                    if frame.is_close() {
                        return;
                    }
                    buffer.push_str(&String::from_utf8_lossy(&frame.into_data()));
                    while let Some(end) = buffer.find("\r\n") {
                        let line: String = buffer.drain(..end + 2).collect();
                        let line = line.trim_end();
                        if let Some(connect) = line.strip_prefix("CONNECT ") {
                            let info: Value = serde_json::from_str(connect).unwrap();
                            self.tokens.lock().unwrap().push(info["auth_token"].as_str().unwrap_or_default().into());
                        } else if line == "PING" {
                            let _ = sink.send(Message::binary(b"PONG\r\n".to_vec())).await;
                        } else if let Some(sub) = line.strip_prefix("SUB ") {
                            let parts: Vec<_> = sub.split_whitespace().collect();
                            subscription = Some((parts[0].into(), parts[parts.len() - 1].into()));
                            self.subscribed.fetch_add(1, Ordering::SeqCst);
                        }
                    }
                }
                command = commands.recv() => match command {
                    Some(Command::Push(payload)) => {
                        let (subject, sid) = subscription.clone().expect("subscribed");
                        let subject = subject.replace('>', "task");
                        let frame = format!("MSG {subject} {sid} {}\r\n{payload}\r\n", payload.len());
                        let _ = sink.send(Message::binary(frame.into_bytes())).await;
                    }
                    Some(Command::Close) | None => {
                        let _ = sink.close().await;
                        return;
                    }
                },
            }
        }
    }

    fn command(&self, command: Command) {
        self.current.lock().unwrap().as_ref().expect("a connection").send(command).unwrap();
    }

    fn push(&self, notice: Value) {
        self.command(Command::Push(notice.to_string()));
    }
}

/// A fake Gateway: realtime setup pointing at `nats`, and numbered one-use grants.
fn fake_gateway(nats: &Nats, prefix: &'static str) -> Server {
    let socket = format!("ws://127.0.0.1:{}/", nats.port);
    let minted = AtomicUsize::new(0);
    serve_with(std::net::TcpListener::bind("127.0.0.1:0").unwrap(), move |request| match request.path.as_str() {
        "/api/v1/realtime" => Reply::new(200, &setup(&socket).to_string()),
        "/api/v1/realtime/auth" if request.method == "POST" => {
            let n = minted.fetch_add(1, Ordering::SeqCst) + 1;
            let body = json!({"data":{"token":format!("{prefix}-{n}"),"expires_at":unix_now() + 3600}});
            Reply::new(200, &body.to_string())
        }
        _ => Reply::new(404, "{}"),
    })
}

fn grants(gateway: &Server) -> usize {
    gateway.paths().iter().filter(|p| *p == "/api/v1/realtime/auth").count()
}

fn destination(key: &str, queue: &str) -> Destination {
    Destination {
        selection: Selection { processor_id: super::super::ORBIT.into(), destination_key: key.into() },
        queue_url: queue.into(),
    }
}

fn gateway_destination(gateway: &Server, queue: &str) -> Destination {
    destination(&format!("http://127.0.0.1:{}", gateway.port), queue)
}

type Calls = Arc<Mutex<Vec<(Destination, Option<String>, Instant)>>>;

fn tuning() -> Tuning {
    Tuning { backoff: Duration::from_millis(100), max_backoff: Duration::from_millis(400), coalesce: Duration::from_millis(250) }
}

fn listen(target: watch::Receiver<Option<Destination>>, outbox: Option<Arc<Outbox>>) -> (Calls, tokio::task::JoinHandle<()>) {
    let calls: Calls = Arc::default();
    let recorded = calls.clone();
    let wake = move |dest: &Destination, task: Option<&str>| {
        recorded.lock().unwrap().push((dest.clone(), task.map(str::to_owned), Instant::now()));
        outbox.as_ref().is_some_and(|o| o.wake_remote(dest, task))
    };
    (calls, tokio::spawn(run(target, wake, tuning())))
}

async fn until(what: &str, within: Duration, check: impl Fn() -> bool) {
    let deadline = Instant::now() + within;
    while !check() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn listener_wakes_the_outbox_and_follows_settings() {
    let nats = Nats::start().await;
    let gateway = fake_gateway(&nats, "grant");
    let dest = gateway_destination(&gateway, "http://127.0.0.1:29703/annotations");
    let root = temp_dir("realtime");
    let outbox = Arc::new(Outbox::with_accepted(root.clone(), &dest, &["77", "78"]));
    let (tx, rx) = watch::channel(Some(dest.clone()));
    let (calls, listener) = listen(rx, Some(outbox.clone()));
    let count = |task: Option<&str>| calls.lock().unwrap().iter().filter(|c| c.1.as_deref() == task).count();

    // Connect: one-use grant, subscribe, and wake every active batch.
    until("subscribe", Duration::from_secs(5), || nats.subscribed.load(Ordering::SeqCst) == 1).await;
    until("connect wake", Duration::from_secs(1), || count(None) == 1).await;
    assert_eq!(*nats.tokens.lock().unwrap(), ["grant-1"]);
    assert_eq!((outbox.retry_at("77"), outbox.retry_at("78")), (Some(0), Some(0)));
    assert!(!root.join("outbox/journal.json").exists() || {
        // The journal on disk still has the original retry time.
        let journal: Value = serde_json::from_slice(&std::fs::read(root.join("outbox/journal.json")).unwrap()).unwrap();
        journal["batches"].as_array().unwrap().iter().all(|b| b["retryAt"] == json!(i64::MAX))
    });

    // A task notice wakes within the coalescing window.
    let pushed = Instant::now();
    nats.push(json!({"type":"task.updated","data":{"task_id":77}}));
    until("task wake", Duration::from_secs(1), || count(Some("77")) == 1).await;
    let elapsed = calls.lock().unwrap().last().unwrap().2 - pushed;
    assert!(elapsed >= Duration::from_millis(200) && elapsed < Duration::from_millis(400), "{elapsed:?}");

    // A burst wakes once. Unrelated and malformed notices do nothing.
    nats.push(json!({"type":"environment.updated","data":{}}));
    nats.command(Command::Push("{oops".into()));
    nats.push(json!({"type":"task.deleted","data":{"task_id":"78"}}));
    nats.push(json!({"type":"annotation.invalidated","data":{}}));
    nats.push(json!({"type":"tasks.updated","data":{}}));
    until("burst wake", Duration::from_secs(1), || count(None) == 2).await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!((count(None), count(Some("78")), calls.lock().unwrap().len()), (2, 0, 3));

    // A dropped socket reconnects with a fresh grant and wakes again.
    nats.command(Command::Close);
    until("reconnect", Duration::from_secs(5), || nats.subscribed.load(Ordering::SeqCst) == 2).await;
    assert_eq!(*nats.tokens.lock().unwrap(), ["grant-1", "grant-2"]);
    until("reconnect wake", Duration::from_secs(1), || count(None) == 3).await;
    assert_eq!(nats.open.load(Ordering::SeqCst), 1);

    // A new queue URL for the same Gateway keeps the socket and wakes the new destination.
    // async-nats's own single reconnect fails without a grant; it never sends CONNECT.
    let moved = gateway_destination(&gateway, "http://127.0.0.1:29704/annotations");
    let accepted = nats.accepted.load(Ordering::SeqCst);
    let minted = grants(&gateway);
    tx.send_replace(Some(moved.clone()));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!((nats.accepted.load(Ordering::SeqCst), nats.open.load(Ordering::SeqCst)), (accepted, 1));
    assert_eq!((grants(&gateway), nats.tokens.lock().unwrap().len()), (minted, 2));
    nats.push(json!({"type":"agent_thread.updated","data":{"task_group_id":78}}));
    until("moved wake", Duration::from_secs(1), || count(Some("78")) == 1).await;
    assert_eq!(calls.lock().unwrap().last().unwrap().0, moved);

    // Local drops the socket at once, and mints no more grants.
    let minted = grants(&gateway);
    let wakes = calls.lock().unwrap().len();
    tx.send_replace(None);
    until("close on Local", Duration::from_secs(1), || nats.open.load(Ordering::SeqCst) == 0).await;
    tokio::time::sleep(Duration::from_millis(1000)).await;
    assert_eq!((grants(&gateway), nats.accepted.load(Ordering::SeqCst)), (minted, accepted));
    assert_eq!(calls.lock().unwrap().len(), wakes);

    // Orbit again connects again.
    tx.send_replace(Some(moved));
    until("resume", Duration::from_secs(5), || nats.subscribed.load(Ordering::SeqCst) == 3).await;
    drop(tx);
    tokio::time::timeout(Duration::from_secs(1), listener).await.unwrap().unwrap();
    until("close on quit", Duration::from_secs(1), || nats.open.load(Ordering::SeqCst) == 0).await;
    let _ = std::fs::remove_dir_all(root);
}

#[tokio::test]
async fn local_cancels_a_connect_in_flight() {
    let nats = Nats::start().await;
    nats.stall.store(true, Ordering::SeqCst);
    let gateway = fake_gateway(&nats, "grant");
    let (tx, rx) = watch::channel(Some(gateway_destination(&gateway, "q")));
    let (calls, _listener) = listen(rx, None);
    until("stalled connect", Duration::from_secs(5), || nats.open.load(Ordering::SeqCst) == 1).await;
    assert_eq!(grants(&gateway), 1);
    tx.send_replace(None);
    until("close on Local", Duration::from_secs(1), || nats.open.load(Ordering::SeqCst) == 0).await;
    tokio::time::sleep(Duration::from_millis(1000)).await;
    assert_eq!((grants(&gateway), nats.accepted.load(Ordering::SeqCst)), (1, 1));
    assert!(calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_new_gateway_reconnects_and_outages_back_off() {
    let nats = Nats::start().await;
    let first = fake_gateway(&nats, "first");
    let second = fake_gateway(&nats, "second");
    let (tx, rx) = watch::channel(Some(gateway_destination(&first, "q")));
    let (calls, _listener) = listen(rx, None);
    until("subscribe", Duration::from_secs(5), || nats.subscribed.load(Ordering::SeqCst) == 1).await;
    tx.send_replace(Some(gateway_destination(&second, "q")));
    until("second gateway", Duration::from_secs(5), || nats.subscribed.load(Ordering::SeqCst) == 2).await;
    assert_eq!(*nats.tokens.lock().unwrap(), ["first-1", "second-1"]);
    until("old socket closed", Duration::from_secs(1), || nats.open.load(Ordering::SeqCst) == 1).await;
    let second_dest = gateway_destination(&second, "q");
    until("wake on the new gateway", Duration::from_secs(1), || {
        calls.lock().unwrap().last().is_some_and(|c| c.0 == second_dest)
    })
    .await;

    // A Gateway without realtime fails soft and retries with growing waits.
    let down = crate::testutil::serve(vec![Reply::new(503, "{}")]);
    tx.send_replace(Some(gateway_destination(&down, "q")));
    until("old socket closed", Duration::from_secs(1), || nats.open.load(Ordering::SeqCst) == 0).await;
    tokio::time::sleep(Duration::from_millis(1200)).await;
    // 100 + 200 + 400 + 400 ms of backoff fits about five tries; without backoff there would be dozens.
    let tries = down.paths().len();
    assert!((3..=6).contains(&tries), "{tries}");
    assert!(down.paths().iter().all(|p| p == "/api/v1/realtime"));
}
