use super::{api, mcp};
use crate::annotation_store::Store;
use axum::{
    body::to_bytes,
    extract::{Request, State},
    http::{HeaderMap, Method, StatusCode},
    response::{
        sse::{Event, KeepAlive},
        IntoResponse, Response, Sse,
    },
    Json, Router,
};
use futures_util::stream;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::{convert::Infallible, sync::Arc, time::Duration};
use tokio::sync::{watch, Mutex};

const LIMIT: usize = 10 * 1024 * 1024;
const SKILL: &str = include_str!("../../../../../packages/annotator/bin/SKILL.md");
const QUEUE: &str = include_str!("../../../../../packages/annotator/bin/QUEUE-SKILL.md");

#[derive(Clone)]
pub struct Server {
    store: Arc<Mutex<Option<Store>>>,
    closing: Arc<AtomicBool>,
    events: watch::Sender<bool>,
    base: String,
    root: String,
}

impl Server {
    pub fn new(store: Store, base: String, root: String) -> Self {
        Self {
            store: Arc::new(Mutex::new(Some(store))),
            closing: Arc::new(AtomicBool::new(false)),
            events: watch::channel(true).0,
            base,
            root,
        }
    }

    pub fn router(&self) -> Router {
        Router::new().fallback(handle).with_state(self.clone())
    }

    /// Ends streams and closes the store. Requests still waiting for the store
    /// get 503 without doing work, so only the running one can delay this.
    /// After `budget`, the store stays open; exit cleanup removes the lock.
    pub async fn close(&self, budget: Duration) {
        self.closing.store(true, Ordering::SeqCst);
        self.events.send_replace(false);
        let store = self.store.clone();
        let _ = tokio::time::timeout(budget, async move {
            let mut guard = store.lock_owned().await;
            let _ = tokio::task::spawn_blocking(move || drop(guard.take())).await;
        })
        .await;
    }

    #[cfg(test)]
    pub async fn hold(&self) -> tokio::sync::OwnedMutexGuard<Option<Store>> {
        self.store.clone().lock_owned().await
    }

    fn stream(&self) -> Response {
        let mut events = self.events.subscribe();
        events.mark_changed();
        let updates = stream::unfold(events, |mut events| async move {
            events.changed().await.ok()?;
            if !*events.borrow_and_update() {
                return None;
            }
            Some((Ok::<_, Infallible>(Event::default().data("{}")), events))
        });
        Sse::new(updates)
            .keep_alive(
                KeepAlive::new()
                    .interval(Duration::from_secs(15))
                    .text("heartbeat"),
            )
            .into_response()
    }
}

fn response(code: u16, body: Value) -> Response {
    if code == 204 {
        return StatusCode::NO_CONTENT.into_response();
    }
    (StatusCode::from_u16(code).unwrap(), Json(body)).into_response()
}

fn error(code: u16, message: &str) -> Response {
    response(code, json!({"error":message}))
}

fn allowed(origin: &str, host: &str) -> bool {
    if origin == format!("http://{host}") {
        return true;
    }
    let Ok(url) = url::Url::parse(origin) else {
        return false;
    };
    matches!(url.scheme(), "http" | "https")
        && match url.host() {
            Some(url::Host::Domain("localhost")) => true,
            Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
            Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
            _ => false,
        }
}

fn single<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

async fn handle(State(server): State<Server>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let host = single(&parts.headers, "host").unwrap_or("");
    let trusted = host.parse::<axum::http::uri::Authority>().is_ok_and(|a| {
        !host.contains('@')
            && (a.host().eq_ignore_ascii_case("localhost")
                || a.host()
                    .trim_matches(['[', ']'])
                    .parse::<std::net::IpAddr>()
                    .is_ok())
    });
    if !trusted {
        return error(403, "Host not allowed");
    }
    let origin = single(&parts.headers, "origin");
    if parts.headers.contains_key("origin") && !origin.is_some_and(|o| allowed(o, host)) {
        return error(
            403,
            "Origin not allowed. Start with --allow-origin ORIGIN or use the Vite proxy.",
        );
    }
    if origin.is_none()
        && parts
            .headers
            .get_all("sec-fetch-site")
            .iter()
            .any(|v| v == "cross-site")
    {
        return error(403, "Cross-site browser request not allowed");
    }
    let path = parts.uri.path();
    if !path.starts_with("/annotations/")
        && !matches!(
            path,
            "/annotations"
                | "/claim"
                | "/complete"
                | "/release"
                | "/reserve"
                | "/unreserve"
                | "/skill"
                | "/health"
                | "/mcp"
        )
    {
        return error(404, "Not found");
    }
    let mut result = route(server, &parts, body, origin).await;
    let headers = result.headers_mut();
    headers.insert("vary", "Origin".parse().unwrap());
    headers
        .entry("cache-control")
        .or_insert("no-store".parse().unwrap());
    if let Some(value) = parts.headers.get("origin") {
        headers.insert("access-control-allow-origin", value.clone());
        headers.insert(
            "access-control-allow-private-network",
            "true".parse().unwrap(),
        );
    }
    headers.insert(
        "access-control-allow-methods",
        "GET, HEAD, POST, DELETE, OPTIONS".parse().unwrap(),
    );
    let allow = if path == "/mcp" {
        headers.insert(
            "access-control-expose-headers",
            "Mcp-Session-Id".parse().unwrap(),
        );
        "Content-Type, Mcp-Session-Id, MCP-Protocol-Version"
    } else {
        "Content-Type"
    };
    headers.insert("access-control-allow-headers", allow.parse().unwrap());
    result
}

async fn route(
    server: Server,
    parts: &axum::http::request::Parts,
    body: axum::body::Body,
    origin: Option<&str>,
) -> Response {
    let method = &parts.method;
    let path = parts.uri.path();
    let query = parts.uri.query().unwrap_or("");
    if method == Method::OPTIONS {
        return StatusCode::NO_CONTENT.into_response();
    }
    if matches!(path, "/health" | "/skill" | "/annotations/skill") {
        if method != Method::GET && method != Method::HEAD {
            return error(405, "Method not allowed");
        }
        if path == "/health" {
            return (
                [("annotator-claim-holders", "1")],
                Json(json!({"ok":true,"service":api::SERVICE})),
            )
                .into_response();
        }
        let queue = url::form_urlencoded::parse(query.as_bytes())
            .find(|(k, _)| k == "mode")
            .is_some_and(|(_, v)| v == "queue");
        let text = if queue { QUEUE } else { SKILL }
            .replace("{{ANNOTATIONS_URL}}", &server.base)
            .replace("{{PROJECT_ROOT}}", &server.root.replace('\'', "'\\''"));
        return ([("content-type", "text/markdown; charset=utf-8")], text).into_response();
    }
    if path == "/annotations/events" && method == Method::GET {
        return server.stream();
    }
    let session = single(&parts.headers, "mcp-session-id");
    if path == "/mcp" {
        if method != Method::POST {
            return error(405, "Method not allowed");
        }
        if parts.headers.contains_key("mcp-session-id")
            && !session.is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic()))
        {
            return error(400, "Invalid Mcp-Session-Id");
        }
    }
    let raw = if method == Method::POST {
        match to_bytes(body, LIMIT).await {
            Ok(raw) => raw,
            Err(_) => return error(413, "Annotation exceeds 10 MiB"),
        }
    } else {
        Default::default()
    };
    let (method, path, query, origin, session) = (
        method.clone(),
        path.to_owned(),
        query.to_owned(),
        origin.map(str::to_owned),
        session.map(str::to_owned),
    );
    // Wait asynchronously for our turn. The blocking task holds the lock through commit
    // even if the caller disconnects while a write is in flight.
    if server.closing.load(Ordering::SeqCst) {
        return error(503, "Server stopped");
    }
    let mut guard = server.store.clone().lock_owned().await;
    tokio::task::spawn_blocking(move || {
        let Some(store) = guard
            .as_mut()
            .filter(|_| !server.closing.load(Ordering::SeqCst))
        else {
            return error(503, "Server stopped");
        };
        let before = store.changes;
        let result = if path == "/mcp" {
            mcp::dispatch(store, &raw, session.as_deref())
        } else {
            let body = if raw.iter().all(u8::is_ascii_whitespace) {
                json!({})
            } else if let Ok(value) = serde_json::from_slice(&raw) {
                value
            } else {
                return error(400, "Invalid JSON");
            };
            match api::request(
                store,
                method.as_str(),
                &path,
                &query,
                origin.as_deref(),
                body,
            ) {
                Ok((code, data)) | Err(api::Error(code, data)) => response(code, data),
            }
        };
        if store.changes != before && method != Method::GET {
            server.events.send_if_modified(|running| *running);
        }
        result
    })
    .await
    .unwrap_or_else(|_| error(500, "Could not process annotation"))
}
