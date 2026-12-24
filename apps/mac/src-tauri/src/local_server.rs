//! The Mac app owns at most one loopback listener and one store.
mod api;
mod http;
mod legacy;
mod mcp;
#[cfg(test)]
mod tests;

use crate::annotation_store::Store;
pub(crate) use legacy::may_own_store;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{oneshot, RwLock};
use tokio::time::{sleep, Instant};

#[derive(Debug, Clone, PartialEq)]
pub struct LocalServer {
    pub port: u16,
    pub home: PathBuf,
}

// The core installs this gate before any queue or outbox task starts. Hold a
// read lease through the HTTP request so a port change cannot redirect it.
static OWNER: OnceLock<RwLock<Option<u16>>> = OnceLock::new();
// The server whose discovery file this process wrote, for exit cleanup.
static ACTIVE: std::sync::Mutex<Option<LocalServer>> = std::sync::Mutex::new(None);

pub fn enable() {
    OWNER.get_or_init(|| RwLock::new(None));
}

pub async fn lease(
    port: u16,
) -> Result<Option<tokio::sync::RwLockReadGuard<'static, Option<u16>>>, String> {
    let Some(owner) = OWNER.get() else {
        return Ok(None);
    };
    let guard = owner.read().await;
    if *guard != Some(port) {
        return Err("The built-in annotation server is unavailable.".into());
    }
    Ok(Some(guard))
}

impl LocalServer {
    pub fn new(url: &url::Url, home: &Path) -> Option<Self> {
        Self::port(url).map(|port| Self {
            port,
            home: home.to_owned(),
        })
    }

    pub fn port(url: &url::Url) -> Option<u16> {
        (url.scheme() == "http"
            && matches!(url.host_str(), Some("localhost" | "127.0.0.1"))
            && url.path().trim_end_matches('/') == "/annotations"
            && url.query().is_none()
            && url.fragment().is_none()
            && url.username().is_empty()
            && url.password().is_none())
        .then(|| url.port().unwrap_or(80))
    }

    pub fn state(&self) -> PathBuf {
        self.home
            .join(format!(".annotator/server-{}.json", self.port))
    }
    pub fn log(&self) -> PathBuf {
        self.home
            .join(format!(".annotator/server-{}.log", self.port))
    }
    pub fn store(&self) -> PathBuf {
        let existing = self.home.join(".t3/dev/annotations");
        // A migrated single-file store leaves only `annotations.legacy` and
        // `annotations.d`. Store::open finds the records from that marker.
        let migrated = self.home.join(".t3/dev/annotations.legacy");
        if existing.exists() || migrated.exists() {
            existing
        } else {
            self.home.join(".annotator/annotations")
        }
    }

    pub fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    /// The canonical queue URL. Agents and browsers get this, not the saved spelling.
    pub fn base(&self) -> String {
        format!("{}/annotations", self.origin())
    }

    /// Removes this process's discovery file. Safe to call more than once.
    fn forget(&self) {
        let mut active = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
        if active.as_ref() == Some(self) {
            *active = None;
        }
        let path = self.state();
        if std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .is_some_and(|state| state["pid"] == std::process::id())
        {
            let _ = std::fs::remove_file(path);
        }
    }

    fn record(&self, message: &str) {
        let file = self.log();
        crate::append_bounded(
            file.parent().unwrap(),
            file.file_stem().unwrap().to_str().unwrap(),
            &format!("{} {message}", chrono::Utc::now().to_rfc3339()),
            crate::LOG_LIMIT,
        );
    }

    async fn bind(&self) -> Result<TcpListener, String> {
        if self.port == 0 {
            return Err("Choose a port from 1 to 65535.".into());
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut attempted = false;
        loop {
            match TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, self.port)).await {
                Ok(listener) => return Ok(listener),
                Err(e)
                    if e.kind() == std::io::ErrorKind::AddrInUse && Instant::now() < deadline =>
                {
                    if !attempted {
                        attempted = true;
                        legacy::takeover(self).await;
                    }
                    sleep(Duration::from_millis(100)).await;
                }
                Err(e) => return Err(format!("Could not use port {}. {e}", self.port)),
            }
        }
    }

    fn open(&self) -> Result<http::Server, String> {
        let store = Store::open(self.store())
            .map_err(|e| format!("Could not open the annotation store. {e}"))?;
        let root = std::env::current_dir()
            .unwrap_or_else(|_| self.home.clone())
            .to_string_lossy()
            .into_owned();
        let base = self.base();
        let state = json!({"pid":std::process::id(),"port":self.port,"url":base,
            "skillUrl":format!("{}/skill",self.origin()),"store":store.path,"cwd":root,
            "startedAt":chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis,true)});
        crate::pending::durable_write(&self.state(), &serde_json::to_vec_pretty(&state).unwrap())?;
        *ACTIVE.lock().unwrap_or_else(|e| e.into_inner()) = Some(self.clone());
        self.record("Started the annotation server.");
        Ok(http::Server::new(store, base, root))
    }

    fn clear(&self) {
        self.forget();
        self.record("Stopped the annotation server.");
    }
}

pub struct Running {
    local: LocalServer,
    server: http::Server,
    stop: oneshot::Sender<()>,
    task: tokio::task::JoinHandle<()>,
}

impl Running {
    async fn start(local: LocalServer, listener: TcpListener) -> Result<Self, String> {
        let config = local.clone();
        let server = tokio::task::spawn_blocking(move || config.open())
            .await
            .map_err(|e| e.to_string())??;
        let (stop, stopped) = oneshot::channel();
        let router = server.router();
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, router)
                .with_graceful_shutdown(async {
                    let _ = stopped.await;
                })
                .await;
        });
        Ok(Self {
            local,
            server,
            stop,
            task,
        })
    }

    /// Clears discovery first, so agents stop finding this server. Then it ends
    /// streams and waits up to `budget` for queued store work before it closes
    /// the store. Queued requests that have not started get 503.
    pub async fn shutdown(self, budget: Duration) {
        let _ = self.stop.send(());
        let local = self.local.clone();
        let _ = tokio::task::spawn_blocking(move || local.forget()).await;
        self.server.close(budget).await;
        let _ = tokio::task::spawn_blocking(move || self.local.clear()).await;
        let _ = tokio::time::timeout(Duration::from_millis(300), self.task).await;
    }

    #[cfg(test)]
    pub async fn fixture(home: PathBuf) -> (Self, String) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let local = LocalServer {
            port: listener.local_addr().unwrap().port(),
            home,
        };
        let url = local.base();
        (Self::start(local, listener).await.unwrap(), url)
    }
}

#[derive(Clone)]
pub enum Target {
    Set(Option<LocalServer>),
    Quit,
}
pub type Control = tokio::sync::watch::Sender<Target>;

/// How long quitting waits for store work that already started.
const QUIT_BUDGET: Duration = Duration::from_secs(2);

/// The last step before exit. Removes the discovery file and lock files this
/// process still owns, unless a file change is still in progress.
pub fn abandon() {
    let active = ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some(local) = active {
        local.forget();
    }
    crate::annotation_store::abandon(Duration::from_millis(500));
}

pub async fn supervise(
    mut changes: tokio::sync::watch::Receiver<Target>,
    update: impl Fn(&LocalServer, Option<String>),
) {
    let owner = OWNER.get().unwrap();
    loop {
        let next = changes.borrow_and_update().clone();
        let local = match next {
            Target::Quit => break,
            Target::Set(None) => {
                if changes.changed().await.is_err() {
                    break;
                }
                continue;
            }
            Target::Set(Some(local)) => local,
        };
        let bind = tokio::select! {
            result = local.bind() => result,
            _ = changes.changed() => continue,
        };
        let result = match bind {
            Ok(listener) => Running::start(local.clone(), listener).await,
            Err(e) => Err(e),
        };
        match result {
            Ok(running) => {
                *owner.write().await = Some(local.port);
                update(&local, None);
                let closed = changes.changed().await.is_err();
                let quit = closed || matches!(*changes.borrow(), Target::Quit);
                // A port change waits for in-flight app requests. Quitting does
                // not: the exit budget is short and the server ends anyway.
                if quit {
                    if let Ok(mut gate) =
                        tokio::time::timeout(Duration::from_millis(200), owner.write()).await
                    {
                        *gate = None;
                    }
                    running.shutdown(QUIT_BUDGET).await;
                    break;
                }
                *owner.write().await = None;
                running.shutdown(Duration::from_secs(15)).await;
            }
            Err(error) => {
                let target = local.clone();
                let message = error.clone();
                let _ = tokio::task::spawn_blocking(move || target.record(&message)).await;
                update(&local, Some(error));
                tokio::select! {
                    _ = sleep(Duration::from_secs(3)) => {},
                    _ = changes.changed() => {},
                }
            }
        }
    }
}
