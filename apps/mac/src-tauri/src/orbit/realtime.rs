//! Orbit live invalidation. Hub publishes change notices on a NATS subject; this listener wakes
//! the matching accepted batches so the outbox polls them now instead of within 30 s. It only
//! speeds polling up: on any outage it logs, backs off, and the 30 s poll keeps working.
//!
//! The Gateway still authenticates this Mac by its WireGuard identity. Each NATS connection uses
//! a fresh one-use grant from the Gateway; no grant is stored.
use super::{api, gateway, send};
use crate::processor::{Destination, Failure};
use async_nats::{Auth, AuthError, ConnectOptions, Event};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;

pub const AUTH_ENDPOINT: &str = "/api/v1/realtime/auth";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// Where to listen, from `GET /api/v1/realtime`.
#[derive(Debug, PartialEq)]
pub struct Config {
    pub url: String,
    pub subject: String,
}

/// A one-use NATS token from `POST /api/v1/realtime/auth`.
#[derive(Debug, PartialEq)]
pub struct Grant {
    pub token: String,
    /// Unix seconds.
    pub expires_at: u64,
}

/// What a notice asks the outbox to poll now.
#[derive(Clone, Debug, PartialEq)]
pub enum Wake {
    All,
    Task(String),
}

pub struct Tuning {
    /// The first wait after a failure. It doubles up to `max_backoff`.
    pub backoff: Duration,
    pub max_backoff: Duration,
    /// Notices that arrive within this window wake the outbox once.
    pub coalesce: Duration,
}

impl Default for Tuning {
    fn default() -> Self {
        Self { backoff: Duration::from_secs(5), max_backoff: Duration::from_secs(30), coalesce: Duration::from_millis(250) }
    }
}

fn loopback(host: Option<url::Host<&str>>) -> bool {
    match host {
        Some(url::Host::Domain(host)) => host.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// Checks the realtime bootstrap. The socket must use `wss://`; plain `ws://` is allowed only on
/// loopback, and only for a loopback `http://` Gateway (tests).
pub fn config(gateway: &url::Url, body: &Value) -> Result<Config, String> {
    let data = &body["data"];
    if data["auth_endpoint"].as_str() != Some(AUTH_ENDPOINT) {
        return Err("The Gateway offers an unknown realtime auth endpoint.".into());
    }
    let invalid = || "The Gateway offers an invalid realtime URL.".to_owned();
    let raw = data["url"].as_str().ok_or_else(invalid)?;
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) || !(raw.starts_with("wss://") || raw.starts_with("ws://")) {
        return Err(invalid());
    }
    let url = url::Url::parse(raw).map_err(|_| invalid())?;
    let named = url.host_str().is_some_and(|host| !host.is_empty());
    if !named || !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some()
    {
        return Err(invalid());
    }
    let allowed = match url.scheme() {
        "wss" => true,
        "ws" => loopback(url.host()) && gateway.scheme() == "http" && loopback(gateway.host()),
        _ => false,
    };
    if !allowed {
        return Err(invalid());
    }
    let subject = data["subjects"]["fleet"].as_str().or(data["subject"].as_str()).unwrap_or_default();
    if subject.is_empty() || subject.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("The Gateway offers no realtime subject.".into());
    }
    Ok(Config { url: url.to_string(), subject: subject.to_owned() })
}

pub fn grant(body: &Value) -> Result<Grant, String> {
    let data = &body["data"];
    let token = data["token"].as_str().filter(|t| !t.is_empty());
    match (token, data["expires_at"].as_u64()) {
        (Some(token), Some(expires_at)) => Ok(Grant { token: token.to_owned(), expires_at }),
        _ => Err("The Gateway returned an invalid realtime grant.".into()),
    }
}

/// Reconnect with a fresh grant 30 s before it expires, at most every 15 minutes, at least 30 s apart.
pub fn refresh_after(expires_at: u64, now: u64) -> Duration {
    Duration::from_secs(expires_at.saturating_sub(now).min(15 * 60).saturating_sub(30).max(30))
}

fn task_id(value: &Value) -> Option<String> {
    match value {
        Value::Number(n) if n.is_u64() || n.is_i64() => Some(n.to_string()),
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        _ => None,
    }
}

/// Reads a notice `{type, data}`, where `data` is an object or a JSON string. Anything else is ignored.
pub fn parse(payload: &[u8]) -> Option<Wake> {
    let notice: Value = serde_json::from_slice(payload).ok()?;
    let data = match &notice["data"] {
        Value::String(text) => serde_json::from_str(text).unwrap_or(Value::Null),
        other => other.clone(),
    };
    match notice["type"].as_str()? {
        "annotation.invalidated" => Some(Wake::All),
        "task.updated" | "task.deleted" => task_id(&data["task_id"]).map(Wake::Task),
        // Not published on the fleet subject today; kept so a later Hub needs no app change.
        "tasks.updated" => Some(Wake::All),
        "agent_thread.updated" => task_id(&data["task_group_id"]).map(Wake::Task),
        _ => None,
    }
}

/// Wakes collected over one coalescing window.
#[derive(Default, Debug, PartialEq)]
pub struct Pending {
    all: bool,
    tasks: BTreeSet<String>,
}

impl Pending {
    pub fn add(&mut self, wake: Wake) {
        match wake {
            Wake::All => self.all = true,
            Wake::Task(id) => {
                self.tasks.insert(id);
            }
        }
    }

    pub fn flush(&mut self, destination: &Destination, wake: &impl Fn(&Destination, Option<&str>) -> bool) {
        let pending = std::mem::take(self);
        if pending.all {
            wake(destination, None);
        } else {
            for id in &pending.tasks {
                wake(destination, Some(id));
            }
        }
    }
}

pub fn platform_tls_config() -> Result<rustls::ClientConfig, String> {
    use rustls_platform_verifier::BuilderVerifierExt;
    let error = |e: rustls::Error| format!("Cannot set up TLS: {e}");
    Ok(rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(error)?
        .with_platform_verifier()
        .map_err(error)?
        .with_no_client_auth())
}

fn message(failure: Failure) -> String {
    match failure {
        Failure::Retry(m, _) | Failure::Permanent(m) | Failure::Unconfirmed(m) | Failure::Capture(m) => m,
    }
}

async fn bootstrap(destination: &Destination) -> Result<Config, String> {
    let base = gateway(destination).map_err(message)?;
    let body = send(crate::http::short().get(api(destination, &["realtime"])?), "Realtime setup").await.map_err(message)?;
    config(&base, &body)
}

async fn mint(destination: &Destination) -> Result<Grant, String> {
    let url = api(destination, &["realtime", "auth"])?;
    let body = send(crate::http::short().post(url).json(&json!({})), "Realtime grant").await.map_err(message)?;
    grant(&body)
}

fn options(config: &Config, token: String, events: mpsc::UnboundedSender<Event>) -> Result<ConnectOptions, String> {
    let token = Arc::new(Mutex::new(Some(token)));
    let options = ConnectOptions::with_auth_callback(move |_nonce| {
        let token = token.lock().unwrap().take();
        async move {
            let mut auth = Auth::new();
            auth.token = Some(token.ok_or_else(|| AuthError::new("The realtime grant was already used."))?);
            Ok(auth)
        }
    })
    .ignore_discovered_servers()
    .connection_timeout(CONNECT_TIMEOUT)
    .max_reconnects(1)
    .name("annotator")
    .event_callback(move |event| {
        let _ = events.send(event);
        async {}
    });
    if config.url.starts_with("wss://") {
        return Ok(options.tls_client_config(platform_tls_config()?));
    }
    Ok(options)
}

fn unix_now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or_default()
}

fn note(message: &str) {
    #[cfg(not(test))]
    crate::log(message);
    #[cfg(test)]
    eprintln!("{message}");
}

/// Why a session ended.
enum End {
    /// The settings sender is gone: the app is quitting.
    Stopped,
    /// Local was selected or the Gateway URL changed.
    Changed,
    /// The grant is about to expire. Reconnect now with a fresh one.
    Refresh,
    Failed { live: bool, error: String },
}

/// Follows a settings change. A new queue URL for the same Gateway only updates `current`.
fn follow(target: &mut watch::Receiver<Option<Destination>>, current: &mut Destination) -> Result<(), End> {
    match &*target.borrow_and_update() {
        Some(next) if next.selection == current.selection => {
            *current = next.clone();
            Ok(())
        }
        _ => Err(End::Changed),
    }
}

/// Runs `work` until it ends or the settings leave this Gateway. Dropping `work` cancels it.
async fn guard<T>(
    target: &mut watch::Receiver<Option<Destination>>,
    current: &mut Destination,
    work: impl Future<Output = T>,
) -> Result<T, End> {
    tokio::pin!(work);
    loop {
        tokio::select! {
            biased;
            changed = target.changed() => {
                if changed.is_err() {
                    return Err(End::Stopped);
                }
                follow(target, current)?;
            }
            out = &mut work => return Ok(out),
        }
    }
}

macro_rules! step {
    ($target:expr, $current:expr, $work:expr, $live:expr) => {
        match guard($target, $current, $work).await {
            Ok(Ok(value)) => value,
            Ok(Err(error)) => return End::Failed { live: $live, error: error.to_string() },
            Err(end) => return end,
        }
    };
}

/// One connection: bootstrap, grant, connect, subscribe, then wake on notices. Returning drops
/// the subscriber and the client, which closes the socket.
async fn session(
    target: &mut watch::Receiver<Option<Destination>>,
    current: &mut Destination,
    wake: &impl Fn(&Destination, Option<&str>) -> bool,
    tuning: &Tuning,
) -> End {
    let gateway = current.clone();
    let config = step!(target, current, bootstrap(&gateway), false);
    let grant = step!(target, current, mint(&gateway), false);
    let (events_tx, mut events) = mpsc::unbounded_channel();
    let options = match options(&config, grant.token, events_tx) {
        Ok(options) => options,
        Err(error) => return End::Failed { live: false, error },
    };
    let client = step!(target, current, options.connect(config.url.as_str()), false);
    let mut subscriber = step!(target, current, client.subscribe(config.subject.clone()), false);
    note("Orbit realtime connected.");
    // Anything may have changed while the socket was down.
    wake(current, None);
    let refresh = tokio::time::sleep(refresh_after(grant.expires_at, unix_now()));
    tokio::pin!(refresh);
    let mut pending = Pending::default();
    let mut flush_at: Option<Instant> = None;
    loop {
        tokio::select! {
            biased;
            changed = target.changed() => {
                if changed.is_err() {
                    return End::Stopped;
                }
                if let Err(end) = follow(target, current) {
                    return end;
                }
            }
            event = events.recv() => match event {
                Some(Event::Disconnected | Event::Closed) | None => {
                    return End::Failed { live: true, error: "The connection closed.".into() };
                }
                Some(_) => {}
            },
            notice = subscriber.next() => match notice {
                Some(notice) => {
                    if let Some(next) = parse(&notice.payload) {
                        pending.add(next);
                        flush_at.get_or_insert_with(|| Instant::now() + tuning.coalesce);
                    }
                }
                None => return End::Failed { live: true, error: "The subscription ended.".into() },
            },
            _ = tokio::time::sleep_until(flush_at.unwrap_or_else(Instant::now)), if flush_at.is_some() => {
                flush_at = None;
                pending.flush(current, wake);
            }
            _ = &mut refresh => return End::Refresh,
        }
    }
}

/// Listens while `target` holds an Orbit destination, and parks while it holds `None` (Local).
/// `wake` is `Outbox::wake_remote`.
pub async fn run(
    mut target: watch::Receiver<Option<Destination>>,
    wake: impl Fn(&Destination, Option<&str>) -> bool,
    tuning: Tuning,
) {
    let mut delay = tuning.backoff;
    loop {
        let Some(mut current) = target.borrow_and_update().clone() else {
            if target.changed().await.is_err() {
                return;
            }
            continue;
        };
        match session(&mut target, &mut current, &wake, &tuning).await {
            End::Stopped => return,
            End::Changed => delay = tuning.backoff,
            End::Refresh => {}
            End::Failed { live, error } => {
                if live {
                    delay = tuning.backoff;
                }
                note(&format!("Orbit realtime: {error} Retrying in {delay:?}; status polling continues."));
                let wait = delay;
                delay = (delay * 2).min(tuning.max_backoff);
                match guard(&mut target, &mut current, tokio::time::sleep(wait)).await {
                    Err(End::Stopped) => return,
                    Err(_) => delay = tuning.backoff,
                    Ok(()) => {}
                }
            }
        }
    }
}

#[cfg(test)]
mod tests;

/// Live smoke test against the real Gateway. Run with `-- --ignored live_` from a Mac on the fleet.
#[cfg(test)]
mod live {
    use super::*;
    use crate::outbox::Outbox;
    use crate::processor::Selection;

    #[tokio::test]
    #[ignore]
    async fn live_task_update_wakes_an_accepted_batch() {
        let destination = Destination {
            selection: Selection { processor_id: super::super::ORBIT.into(), destination_key: super::super::DEFAULT_GATEWAY.into() },
            queue_url: "http://127.0.0.1:29703/annotations".into(),
        };
        let config = bootstrap(&destination).await.expect("realtime setup");
        eprintln!("live realtime config: {config:?}");
        let wait: u64 = std::env::var("ANNOTATOR_LIVE_WAIT").ok().and_then(|s| s.parse().ok()).unwrap_or(300);
        let (tx, rx) = watch::channel(Some(destination.clone()));
        let (woke, mut woken) = mpsc::unbounded_channel();
        let root = crate::testutil::temp_dir("live-realtime");
        let listener = tokio::spawn(run(
            rx,
            move |dest: &Destination, task: Option<&str>| {
                let _ = woke.send((dest.clone(), task.map(str::to_owned)));
                true
            },
            Tuning::default(),
        ));
        let deadline = Instant::now() + Duration::from_secs(wait);
        let mut connected = false;
        let mut task = None;
        while task.is_none() {
            let Ok(Some((_, id))) = tokio::time::timeout_at(deadline, woken.recv()).await else { break };
            match id {
                None => connected = true,
                Some(id) => task = Some(id),
            }
        }
        assert!(connected, "the listener never connected to {}", config.url);
        let task = task.expect("no live task.updated arrived; update any task and run again");
        eprintln!("live task.updated for task {task}");
        let outbox = Outbox::with_accepted(root.clone(), &destination, &[&task]);
        assert!(outbox.wake_remote(&destination, Some(&task)));
        assert_eq!(outbox.retry_at(&task), Some(0));
        drop(tx);
        listener.await.unwrap();
        let _ = std::fs::remove_dir_all(root);
    }
}
