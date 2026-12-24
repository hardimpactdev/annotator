//! One helper session: the state between Chrome's extension, the loopback API and the
//! surface file. Ported from the former `apps/chrome/src/companion/host.ts`.
use super::framing::{self, Decoder};
use super::sanitize::{self, integer, usable_rect, Rect};
use super::surface::SurfaceFile;
use super::{server, Config, PROTOCOL_VERSION, SURFACE_ID_PREFIX};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot, watch};

/// Normal macOS Chrome has at most this much toolbar and tab strip above the page.
/// More suggests bottom-docked DevTools or a panel (`shared/viewport.ts`).
const MAX_NORMAL_TOP_CHROME_PT: f64 = 152.0;
const WINDOW_BOUNDS_TOLERANCE_PT: f64 = 6.0;

pub enum HitResult {
    Hit(Value),
    Failed(String),
}

enum Activation {
    Active {
        surface: Value,
        matched_window: Option<f64>,
    },
    Declined(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct ActiveSurface {
    pub surface_id: String,
    /// Generations stay as sent, so replies echo them unchanged.
    pub generation: Value,
    pub document_generation: Value,
    pub origin: String,
    pub pathname: String,
}

#[derive(Default)]
struct State {
    capture: Option<String>,
    caller: Option<i32>,
    surface: Option<ActiveSurface>,
    pending_hits: HashMap<String, oneshot::Sender<HitResult>>,
    pending_activations: HashMap<String, (String, oneshot::Sender<Activation>)>,
    window_ids: HashMap<String, Option<u64>>,
    sequence: u64,
    lease: Option<tokio::task::JoinHandle<()>>,
    shutdown: Option<oneshot::Sender<()>>,
}

pub struct Host {
    pub session_id: String,
    pub chrome_pid: u32,
    pub(super) token: String,
    port: u16,
    config: Config,
    file: SurfaceFile,
    out: mpsc::UnboundedSender<Vec<u8>>,
    stopped: AtomicBool,
    done: watch::Sender<bool>,
    state: Mutex<State>,
}

impl Host {
    /// Binds the loopback API, writes the idle surface file and sends `ready`.
    pub async fn start<W>(config: Config, output: W) -> std::io::Result<Arc<Host>>
    where
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
        let port = listener.local_addr()?.port();
        let session_id = uuid::Uuid::new_v4().to_string();
        let (out, frames) = mpsc::unbounded_channel();
        let host = Arc::new(Host {
            token: super::random_token()?,
            file: SurfaceFile::new(&config.surfaces_dir, config.chrome_pid, &session_id),
            chrome_pid: config.chrome_pid,
            session_id,
            port,
            config,
            out,
            stopped: AtomicBool::new(false),
            done: watch::channel(false).0,
            state: Mutex::default(),
        });
        tokio::spawn(write_frames(Arc::downgrade(&host), frames, output));
        let (shutdown, stopped) = oneshot::channel();
        host.lock().shutdown = Some(shutdown);
        let router = server::router(host.clone());
        tokio::spawn(async move {
            let _ = axum::serve(listener, router)
                .with_graceful_shutdown(async {
                    let _ = stopped.await;
                })
                .await;
        });
        if let Err(error) = host.file.write_idle(&host.control()) {
            host.stop();
            return Err(error);
        }
        host.send(host.ready());
        Ok(host)
    }

    /// Reads native messages until Chrome closes the pipe, then stops.
    pub async fn read<R: AsyncRead + Unpin>(self: &Arc<Self>, mut input: R) {
        let mut decoder = Decoder::default();
        let mut buffer = vec![0u8; 16 * 1024];
        loop {
            let read = tokio::select! {
                read = input.read(&mut buffer) => read,
                _ = self.stopped() => return,
            };
            let Ok(count @ 1..) = read else { break };
            let (messages, error) = decoder.push(&buffer[..count]);
            for message in messages {
                self.receive(message);
            }
            if let Some(error) = error {
                eprintln!(
                    "annotator-core: bad native message ({error:?}); stopping the Chrome helper"
                );
                break;
            }
        }
        self.stop();
    }

    /// Resolves once the helper has stopped.
    pub async fn stopped(&self) {
        let mut done = self.done.subscribe();
        let _ = done.wait_for(|stopped| *stopped).await;
    }

    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }

    #[cfg(test)]
    pub fn manifest_path(&self) -> &std::path::Path {
        &self.file.path
    }

    pub fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{path}", self.port)
    }

    pub(super) fn port(&self) -> u16 {
        self.port
    }

    /// Ends the session: fails waiting requests, removes the surface file and closes the API.
    pub fn stop(&self) {
        let mut state = self.lock();
        self.stop_locked(&mut state);
    }

    fn stop_locked(&self, state: &mut State) {
        if self.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        clear_lease(state);
        for (_, (_, pending)) in state.pending_activations.drain() {
            let _ = pending.send(Activation::Declined("stopped".into()));
        }
        cancel_hits(state, "stale");
        state.capture = None;
        state.caller = None;
        state.surface = None;
        self.file.clear();
        if let Some(shutdown) = state.shutdown.take() {
            let _ = shutdown.send(());
        }
        self.done.send_replace(true);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn ready(&self) -> Value {
        json!({"type": "ready", "version": PROTOCOL_VERSION, "sessionId": self.session_id, "chromePid": self.chrome_pid})
    }

    fn control(&self) -> Value {
        json!({
            "sessionId": self.session_id,
            "activateUrl": self.url("/capture/activate"),
            "deactivateUrl": self.url("/capture/deactivate"),
            "token": self.token,
            "surfaceKind": "browser",
            // Marks the file as this helper's, so Settings removes and counts only its own.
            "owner": super::NATIVE_HOST_NAME,
        })
    }

    /// Writes the idle surface file. If that fails, an older active entry may still be on
    /// disk, so this removes the session's file and ends the session. Chrome then starts a
    /// new helper. Returns whether the session goes on.
    fn publish_idle(&self, state: &mut State) -> bool {
        if self.is_stopped() {
            return false;
        }
        match self.file.write_idle(&self.control()) {
            Ok(()) => true,
            Err(error) => {
                eprintln!("annotator-core: could not write the Chrome surface file ({error}); ending the session");
                self.stop_locked(state);
                false
            }
        }
    }

    #[cfg(test)]
    pub fn fail_surface_writes(&self, idle: bool, active: bool) {
        self.file.fail_idle.store(idle, Ordering::SeqCst);
        self.file.fail_active.store(active, Ordering::SeqCst);
    }

    fn send(&self, message: Value) {
        if self.is_stopped() {
            return;
        }
        match framing::encode(&message) {
            Ok(frame) => {
                let _ = self.out.send(frame);
            }
            Err(error) => {
                eprintln!("annotator-core: {error}");
                self.stop();
            }
        }
    }

    /// The surface the API may hit-test, while a capture is active.
    pub fn active_surface(&self) -> Option<ActiveSurface> {
        let state = self.lock();
        state.capture.as_ref().and(state.surface.clone())
    }

    // MARK: Capture control

    fn deactivate(&self, state: &mut State, capture: &str, reason: &str, notify: bool) {
        clear_lease(state);
        state.sequence += 1;
        let previous = state.capture.take();
        state.caller = None;
        state.surface = None;
        cancel_hits(state, "stale");
        if !self.publish_idle(state) {
            return;
        }
        if notify {
            let id = if capture.is_empty() {
                previous.unwrap_or_default()
            } else {
                capture.to_owned()
            };
            self.send(json!({"type": "capture_deactivate", "captureId": id, "reason": reason}));
        }
    }

    pub fn capture_deactivate(&self, capture: Option<String>) {
        let mut state = self.lock();
        match &capture {
            Some(id) => {
                let ids: Vec<String> = state
                    .pending_activations
                    .iter()
                    .filter(|(_, (pending, _))| pending == id)
                    .map(|(request, _)| request.clone())
                    .collect();
                for request in ids {
                    if let Some((_, pending)) = state.pending_activations.remove(&request) {
                        let _ = pending.send(Activation::Declined("deactivated".into()));
                    }
                }
                if state.capture.as_ref().is_some_and(|active| active != id) {
                    return;
                }
            }
            None => cancel_activations(&mut state, "deactivated"),
        }
        let id = capture
            .or_else(|| state.capture.clone())
            .unwrap_or_default();
        self.deactivate(&mut state, &id, "deactivated", true);
    }

    pub async fn capture_activate(
        self: &Arc<Self>,
        capture: String,
        caller: Option<i32>,
        windows: Vec<Value>,
    ) -> Value {
        let inactive = |reason: &str| json!({"active": false, "sessionId": self.session_id, "captureId": capture, "reason": reason});
        let (sequence, request, reply) = {
            let mut state = self.lock();
            if self.is_stopped() {
                return inactive("stopped");
            }
            // A new capture supersedes any earlier capture or activation.
            cancel_activations(&mut state, "superseded");
            clear_lease(&mut state);
            state.capture = None;
            state.caller = None;
            state.surface = None;
            cancel_hits(&mut state, "stale");
            if !self.publish_idle(&mut state) {
                return inactive("surface_write_failed");
            }
            // Only the front window counts. Never fall through to lower windows.
            let front = windows.into_iter().next();
            if front.as_ref().is_some_and(|f| f["focused"] == json!(false)) {
                return inactive("window-not-focused");
            }
            state.sequence += 1;
            let request = uuid::Uuid::new_v4().to_string();
            let (sender, reply) = oneshot::channel();
            state
                .pending_activations
                .insert(request.clone(), (capture.clone(), sender));
            let mut message =
                json!({"type": "capture_activate", "requestId": request, "captureId": capture});
            if let Some(front) = &front {
                message["targetWindows"] = json!([front]);
            }
            self.send(message);
            (state.sequence, request, (reply, front))
        };
        let (reply, front) = reply;
        let reply = match tokio::time::timeout(self.config.activate_timeout, reply).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => Activation::Declined("stopped".into()),
            Err(_) => {
                self.lock().pending_activations.remove(&request);
                Activation::Declined("timeout".into())
            }
        };
        let (surface, matched_window) = {
            let mut state = self.lock();
            if self.is_stopped() || state.sequence != sequence {
                if matches!(reply, Activation::Active { .. }) {
                    self.send(json!({"type": "capture_deactivate", "captureId": capture, "reason": "superseded"}));
                }
                return inactive("superseded");
            }
            match reply {
                Activation::Active {
                    surface,
                    matched_window,
                } => (surface, matched_window),
                Activation::Declined(reason) => {
                    if reason == "timeout" {
                        self.send(json!({"type": "capture_deactivate", "captureId": capture, "reason": "timeout"}));
                    }
                    self.publish_idle(&mut state);
                    return inactive(&reason);
                }
            }
        };
        let hints: Vec<Value> = front.into_iter().collect();
        match self
            .apply(sequence, &capture, caller, &hints, &surface, matched_window)
            .await
        {
            Ok((surface_id, generation, window)) => {
                let mut result = json!({"active": true, "sessionId": self.session_id, "captureId": capture,
                    "surfaceId": surface_id, "generation": generation});
                if let Some(window) = window {
                    result["windowId"] = json!(window);
                }
                result
            }
            Err(reason) => {
                self.send(
                    json!({"type": "capture_deactivate", "captureId": capture, "reason": reason}),
                );
                self.publish_idle(&mut self.lock());
                inactive(reason)
            }
        }
    }

    /// Checks the surface the extension measured, then publishes it. Fails with
    /// `invalid_surface`, or `surface_write_failed` when the file could not be written.
    async fn apply(
        self: &Arc<Self>,
        sequence: u64,
        capture: &str,
        caller: Option<i32>,
        hints: &[Value],
        descriptor: &Value,
        matched_window: Option<f64>,
    ) -> Result<(String, Value, Option<u64>), &'static str> {
        const INVALID: &str = "invalid_surface";
        let clean = sanitize::document_url(&descriptor["documentUrl"]).ok_or(INVALID)?;
        let frame = usable_rect(&descriptor["frame"]).ok_or(INVALID)?;
        let bounds = usable_rect(&descriptor["windowBounds"]).ok_or(INVALID)?;
        let surface_id = descriptor["surfaceId"]
            .as_str()
            .filter(|id| id.starts_with(SURFACE_ID_PREFIX))
            .ok_or(INVALID)?;
        integer(&descriptor["generation"])
            .filter(|g| *g >= 0.0)
            .ok_or(INVALID)?;
        integer(&descriptor["documentGeneration"])
            .filter(|g| *g >= 0.0)
            .ok_or(INVALID)?;
        let zoom = descriptor["zoom"]
            .as_f64()
            .filter(|z| *z != 0.0)
            .unwrap_or(1.0);
        let tolerance = (zoom.ceil() + 2.0).max(4.0);
        let horizontal = (bounds.width - frame.width).abs();
        let vertical = bounds.height - frame.height;
        if descriptor["origin"].as_str() != Some(clean.origin.as_str())
            || descriptor["pathname"].as_str() != Some(clean.pathname.as_str())
            || horizontal > tolerance
            || vertical < -tolerance
            || vertical > MAX_NORMAL_TOP_CHROME_PT
        {
            return Err(INVALID);
        }
        let mut window = match hints.first() {
            None => None,
            Some(front) => {
                let frame = usable_rect(&front["frame"]).ok_or(INVALID)?;
                if front["focused"] == json!(false)
                    || !frame.matches(&bounds, WINDOW_BOUNDS_TOLERANCE_PT)
                {
                    return Err(INVALID);
                }
                let hinted = front["windowId"].as_f64();
                if let (Some(matched), Some(hinted)) = (matched_window, hinted) {
                    if matched != hinted {
                        return Err(INVALID);
                    }
                }
                front["windowId"].as_u64()
            }
        };
        if window.is_none() && hints.is_empty() {
            window = self.window_id(descriptor, bounds).await;
        }

        let mut state = self.lock();
        if self.is_stopped() || state.sequence != sequence {
            return Err(INVALID);
        }
        cancel_hits(&mut state, "stale");
        state.capture = Some(capture.to_owned());
        state.caller = caller;
        state.surface = Some(ActiveSurface {
            surface_id: surface_id.to_owned(),
            generation: descriptor["generation"].clone(),
            document_generation: descriptor["documentGeneration"].clone(),
            origin: clean.origin,
            pathname: clean.pathname,
        });
        let label = descriptor["label"]
            .as_str()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .unwrap_or("Chrome");
        let mut entry = Map::new();
        entry.insert("id".into(), json!(surface_id));
        entry.insert("label".into(), json!(label));
        if let Some(window) = window {
            entry.insert("windowId".into(), json!(window));
        }
        entry.insert("frame".into(), sanitize::rect_json(&descriptor["frame"]));
        entry.insert("hitTestUrl".into(), json!(self.url("/hit-test")));
        entry.insert("token".into(), json!(self.token));
        entry.insert("sessionId".into(), json!(self.session_id));
        entry.insert("generation".into(), descriptor["generation"].clone());
        entry.insert("surfaceKind".into(), json!("browser"));
        entry.insert("zIndex".into(), json!(0));
        if let Err(error) = self
            .file
            .write_active(Value::Object(entry), &self.control())
        {
            // Swift cannot see an unpublished surface. Do not report it as active.
            eprintln!("annotator-core: could not publish the Chrome surface: {error}");
            state.capture = None;
            state.caller = None;
            state.surface = None;
            return Err("surface_write_failed");
        }
        self.reset_lease(&mut state);
        Ok((
            surface_id.to_owned(),
            descriptor["generation"].clone(),
            window,
        ))
    }

    /// The CoreGraphics window for these bounds, cached per Chrome window and frame.
    async fn window_id(&self, descriptor: &Value, bounds: Rect) -> Option<u64> {
        let key = format!(
            "{}:{}:{}:{}:{}",
            descriptor["chromeWindowId"],
            bounds.x.round(),
            bounds.y.round(),
            bounds.width.round(),
            bounds.height.round()
        );
        if let Some(cached) = self.lock().window_ids.get(&key) {
            return *cached;
        }
        let window = (self.config.window_ids)(self.chrome_pid, bounds).await;
        let mut state = self.lock();
        if state.window_ids.len() > 32 {
            state.window_ids.clear();
        }
        state.window_ids.insert(key, window);
        window
    }

    fn reset_lease(self: &Arc<Self>, state: &mut State) {
        clear_lease(state);
        let Some(capture) = state.capture.clone() else {
            return;
        };
        if self.is_stopped() {
            return;
        }
        let host = Arc::downgrade(self);
        let caller = state.caller;
        let (lease, poll) = (self.config.lease, self.config.caller_poll);
        state.lease = Some(tokio::spawn(async move {
            let expired = tokio::time::sleep(lease);
            tokio::pin!(expired);
            let mut ticks = tokio::time::interval_at(tokio::time::Instant::now() + poll, poll);
            let reason = loop {
                tokio::select! {
                    _ = &mut expired => break "lease_expired",
                    _ = ticks.tick(), if caller.is_some() => {
                        if !crate::surfaces::process_exists(caller.unwrap_or_default()) {
                            break "caller_exited";
                        }
                    }
                }
            };
            let Some(host) = host.upgrade() else { return };
            let mut state = host.lock();
            if state.capture.as_deref() == Some(capture.as_str()) {
                // Leave the handle alone: this task is ending anyway.
                state.lease = None;
                host.deactivate(&mut state, &capture, reason, true);
            }
        }));
    }

    // MARK: Hit tests

    pub async fn hit_test(
        self: &Arc<Self>,
        query: &server::HitQuery,
        surface: &ActiveSurface,
    ) -> HitResult {
        let (request, reply) = {
            let mut state = self.lock();
            let Some(capture) = state.capture.clone().filter(|_| !self.is_stopped()) else {
                return HitResult::Failed("stale".into());
            };
            self.reset_lease(&mut state);
            let request = uuid::Uuid::new_v4().to_string();
            let (sender, reply) = oneshot::channel();
            state.pending_hits.insert(request.clone(), sender);
            self.send(json!({
                "type": "hit_test_request", "requestId": request, "captureId": capture,
                "surfaceId": surface.surface_id, "generation": surface.generation,
                "localX": query.local_x, "localY": query.local_y,
                "screenX": query.screen_x, "screenY": query.screen_y,
            }));
            (request, reply)
        };
        match tokio::time::timeout(self.config.hit_timeout, reply).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => HitResult::Failed("stale".into()),
            Err(_) => {
                self.lock().pending_hits.remove(&request);
                HitResult::Failed("timeout".into())
            }
        }
    }

    // MARK: Extension messages

    pub fn receive(&self, message: Value) {
        if self.is_stopped() || !message.is_object() {
            return;
        }
        let text = |key: &str| message[key].as_str().unwrap_or_default().to_owned();
        let truthy = |key: &str| truthy(&message[key]);
        match message["type"].as_str().unwrap_or_default() {
            "hello" => {
                if self.publish_idle(&mut self.lock()) {
                    self.send(self.ready());
                }
            }
            "capture_activated" => {
                let Some((_, pending)) = self.lock().pending_activations.remove(&text("requestId"))
                else {
                    return;
                };
                let reply = if truthy("active") {
                    // A value that is not a number never matches a window.
                    let matched_window = message
                        .get("matchedWindowId")
                        .map(|value| value.as_f64().unwrap_or(f64::NAN));
                    Activation::Active {
                        surface: message["surface"].clone(),
                        matched_window,
                    }
                } else {
                    Activation::Declined(
                        Some(text("reason"))
                            .filter(|r| !r.is_empty())
                            .unwrap_or("declined".into()),
                    )
                };
                let _ = pending.send(reply);
            }
            "surface_update" if !truthy("active") => {
                let mut state = self.lock();
                if let (Some(id), Some(active)) = (message.get("captureId"), &state.capture) {
                    if id.as_str() != Some(active.as_str()) {
                        return;
                    }
                }
                let capture = state.capture.clone().unwrap_or_default();
                let reason = Some(text("reason"))
                    .filter(|r| !r.is_empty())
                    .unwrap_or("invalidated".into());
                self.deactivate(&mut state, &capture, &reason, false);
            }
            "hit_test_response" => {
                let Some(pending) = self.lock().pending_hits.remove(&text("requestId")) else {
                    return;
                };
                let result = if truthy("ok") {
                    HitResult::Hit(message["hit"].clone())
                } else {
                    HitResult::Failed(text("reason"))
                };
                let _ = pending.send(result);
            }
            _ => {}
        }
    }
}

/// JavaScript truthiness for a JSON value.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn clear_lease(state: &mut State) {
    if let Some(lease) = state.lease.take() {
        lease.abort();
    }
}

fn cancel_hits(state: &mut State, reason: &str) {
    for (_, pending) in state.pending_hits.drain() {
        let _ = pending.send(HitResult::Failed(reason.into()));
    }
}

fn cancel_activations(state: &mut State, reason: &str) {
    for (_, (_, pending)) in state.pending_activations.drain() {
        let _ = pending.send(Activation::Declined(reason.into()));
    }
}

/// Writes frames to Chrome in order. A failed write ends the session.
async fn write_frames<W: AsyncWrite + Unpin>(
    host: Weak<Host>,
    mut frames: mpsc::UnboundedReceiver<Vec<u8>>,
    mut output: W,
) {
    while let Some(frame) = frames.recv().await {
        if output.write_all(&frame).await.is_err() || output.flush().await.is_err() {
            if let Some(host) = host.upgrade() {
                host.stop();
            }
            return;
        }
    }
}
