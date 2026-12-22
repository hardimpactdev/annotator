//! One writer and one scheduler. Only metadata is rewritten on a transition. The
//! immutable capture files live outside the legacy retry directory, so no recovery
//! path can mistake a remote pin for work intended for a local agent.
use crate::annotations::{is_valid_id, without_screenshot, Item};
use crate::orbit::direct::{Delivery, Hub};
use crate::orbit::vm::{self, Door};
use crate::orbit::ORBIT;
use crate::pending::{durable_write, PendingStore};
use crate::processor::*;
use crate::settings::Settings;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Mutex;
use tokio::sync::Notify;
use uuid::Uuid;

const DIRECT_UPLOAD_RETRIES: u32 = 3;
const DONE_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;

pub fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

impl Settings {
    pub fn destination(&self) -> Destination {
        Destination {
            selection: self.processor.clone(),
            queue_url: self.server().map(|u| u.to_string()).unwrap_or_else(|| self.server_url.clone()),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Timing {
    initial_seconds: u32,
    follow_up_seconds: u32,
    max_age_seconds: u32,
}
impl Default for Timing {
    fn default() -> Self {
        Self { initial_seconds: 300, follow_up_seconds: 45, max_age_seconds: 900 }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Project {
    destination: Destination,
    id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Policy {
    project: Project,
    paused: bool,
    timing: Timing,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Saved,
    Resolving,
    HeldBatching,
    Uploading,
    Accepted,
    Retryable,
    NeedsAttention,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pin {
    id: String,
    revision: u64,
    captured_at: i64,
    exclude_screenshot: bool,
    has_screenshot: bool,
    upload_ref: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Batch {
    id: String,
    project: Project,
    name: String,
    pins: Vec<Pin>,
    phase: Phase,
    resume: Option<Phase>,
    active_interactive: bool,
    deadline: Option<i64>,
    attempts: u32,
    retry_at: Option<i64>,
    error: Option<String>,
    remote: Option<Status>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    vm: Option<Delivery>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    thread: Option<Delivery>,
    done_at: Option<i64>,
    #[serde(default)]
    releasing: bool,
}

impl Batch {
    fn new(destination: Destination, project: &str, record: &Value, exclude: bool, at: i64) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            project: Project { destination, id: project.to_owned() },
            name: record["native"]["project"].as_str().unwrap_or(crate::projects::INBOX).to_string(),
            pins: vec![Pin {
                id: record.id().to_owned(),
                revision: record["revision"].as_u64().unwrap_or(1),
                captured_at: at,
                exclude_screenshot: exclude,
                has_screenshot: record["screenshot"].is_string(),
                upload_ref: None,
            }],
            phase: Phase::Saved,
            resume: None,
            active_interactive: false,
            deadline: None,
            attempts: 0,
            retry_at: None,
            error: None,
            remote: None,
            vm: None,
            thread: None,
            done_at: None,
            releasing: false,
        }
    }

    fn direct(&self) -> Option<&Delivery> {
        self.vm.as_ref().or(self.thread.as_ref())
    }

    fn advance(&mut self, delivery: Delivery) {
        if self.vm.is_some() {
            self.vm = Some(delivery);
        } else {
            self.thread = Some(delivery);
        }
    }

    fn held_for(&self, project: &Project) -> bool {
        !self.releasing && self.phase == Phase::HeldBatching && &self.project == project
    }

    // Neither local reservation nor target resolution can have created a Hub annotation.
    fn can_enter_vm(&self) -> bool {
        matches!(self.resume.unwrap_or(self.phase), Phase::Saved | Phase::Resolving)
            && matches!(self.thread, None | Some(Delivery::Intake))
    }

    // The guest door owns VM deliveries across changes to either host URL.
    fn matches_destination(&self, destination: &Destination, guest: bool) -> bool {
        if self.vm.is_some() {
            guest
        } else {
            self.project.destination == *destination && (!guest || self.thread.is_none() || self.can_enter_vm())
        }
    }

    fn follows_queue(&self, destination: &Destination) -> bool {
        self.project.destination.local()
            && destination.local()
            && self.project.destination != *destination
            && matches!(self.phase, Phase::Saved | Phase::Retryable)
    }

    fn done(&self) -> bool {
        matches!(self.direct(), Some(Delivery::Accepted)) || self.remote.as_ref().is_some_and(|s| s.state == RemoteState::Done)
    }

    fn schedule(&mut self, timing: &Timing) {
        let delay = if self.active_interactive { timing.follow_up_seconds } else { timing.initial_seconds };
        let first = self.pins.iter().map(|p| p.captured_at).min().unwrap();
        let last = self.pins.iter().map(|p| p.captured_at).max().unwrap();
        self.deadline = Some((last + i64::from(delay) * 1000).min(first + i64::from(timing.max_age_seconds) * 1000));
    }

    fn freeze(&mut self) {
        self.phase = Phase::Uploading;
        self.deadline = None;
    }

    fn backoff(&mut self, message: String, after: Option<u64>, at: i64) {
        self.error = Some(message);
        let backoff = (5u64 << self.attempts.min(10)).min(3600);
        self.attempts = self.attempts.saturating_add(1);
        let delay = after.unwrap_or_default().max(backoff).min(i64::MAX as u64 / 1000);
        self.retry_at = Some(at.saturating_add(delay as i64 * 1000));
    }

    fn fail(&mut self, error: Failure, at: i64) {
        match error {
            Failure::Permanent(message) | Failure::Capture(message) => {
                self.error = Some(message);
                self.retry_at = None;
                if self.remote.is_none() {
                    self.phase = Phase::NeedsAttention;
                }
            }
            Failure::Unconfirmed(message) => {
                // Stay in Uploading, just as on restart after a lost reply.
                self.backoff(message, None, at);
            }
            Failure::Retry(message, after) => {
                self.backoff(message, after, at);
                if self.remote.is_none() {
                    self.resume = Some(self.phase);
                    self.phase = Phase::Retryable;
                }
            }
        }
    }
}

#[derive(Default, Clone, Serialize, Deserialize)]
struct Journal {
    batches: Vec<Batch>,
    policies: Vec<Policy>,
    last_external: Option<Selection>,
    #[serde(default)]
    thread_routing: bool,
}

impl Journal {
    // Old held batches may contain both kinds of pin. Split them before Send Now
    // or a deadline can freeze them. Never change a batch that might have reached Hub.
    fn route_threads(&mut self, files: &PendingStore) {
        if self.thread_routing {
            return;
        }
        self.thread_routing = true;
        let mut separate = Vec::new();
        for batch in &mut self.batches {
            if batch.project.destination.selection.processor_id != ORBIT || batch.releasing || batch.direct().is_some()
                || !matches!(batch.resume.unwrap_or(batch.phase), Phase::Saved | Phase::Resolving | Phase::HeldBatching)
            {
                continue;
            }
            for pin in std::mem::take(&mut batch.pins) {
                let capture = read_capture(files, &pin, false);
                if capture.as_ref().is_ok_and(|c| crate::orbit::owner(&c.record).is_none()) {
                    batch.pins.push(pin);
                    continue;
                }
                let mut single = batch.clone();
                single.id = Uuid::new_v4().to_string();
                single.pins = vec![pin];
                if let Err(error) = capture {
                    single.fail(error, now());
                } else {
                    single.thread = Some(Delivery::Intake);
                    let phase = batch.resume.unwrap_or(batch.phase);
                    if phase != Phase::Saved {
                        // Drop obsolete lookup retries, but keep unbatched captures eligible for a guest.
                        single.phase = if phase == Phase::HeldBatching { Phase::Uploading } else { Phase::Resolving };
                        single.deadline = None;
                        single.resume = None;
                        single.retry_at = None;
                        single.attempts = 0;
                        single.error = None;
                    }
                }
                separate.push(single);
            }
        }
        self.batches.retain(|b| !b.pins.is_empty());
        self.batches.extend(separate);
    }

    fn policy(&self, project: &Project) -> Policy {
        self.policies.iter().find(|p| &p.project == project).cloned().unwrap_or_else(|| Policy {
            project: project.clone(),
            paused: false,
            timing: Timing::default(),
        })
    }

    fn hold(&mut self, index: usize, target: Target) {
        let mut batch = self.batches.remove(index);
        batch.project.id = target.project_id;
        let timing = self.policy(&batch.project).timing;
        // A late resolution may run after sleep or a slow upload. Never extend a
        // batch whose deadline had already passed when this pin was captured.
        let captured = batch.pins[0].captured_at;
        for held in self.batches.iter_mut().filter(|b| b.held_for(&batch.project)) {
            if held.deadline.is_some_and(|deadline| deadline <= captured) {
                held.freeze();
            }
        }
        if let Some(held) = self.batches.iter_mut().find(|b| b.held_for(&batch.project)) {
            held.pins.append(&mut batch.pins);
            held.active_interactive = target.active_interactive;
            held.schedule(&timing);
        } else {
            batch.phase = Phase::HeldBatching;
            batch.active_interactive = target.active_interactive;
            batch.schedule(&timing);
            self.batches.push(batch);
        }
    }
}

fn read_capture(files: &PendingStore, pin: &Pin, screenshot: bool) -> Result<Capture, Failure> {
    let invalid = |reason: String| Failure::Capture(format!("Cannot read capture {}: {reason}", pin.id));
    let bytes = files.read(&pin.id).map_err(invalid)?;
    let mut record: Value = serde_json::from_slice(&bytes).map_err(|e| invalid(e.to_string()))?;
    if record.id() != pin.id || !record["comment"].is_string() {
        return Err(invalid("Invalid capture data.".into()));
    }
    if !screenshot || pin.exclude_screenshot {
        record = without_screenshot(&record);
    }
    Ok(Capture {
        id: pin.id.clone(),
        revision: pin.revision,
        record,
        exclude_screenshot: pin.exclude_screenshot,
        upload_ref: pin.upload_ref.clone(),
    })
}

pub struct Outbox {
    pub store: PendingStore,
    model_env: std::path::PathBuf,
    files: PendingStore,
    registry: Registry,
    journal: Mutex<Result<Journal, String>>,
    pub wake: Notify,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Control {
    SendNow,
    Pause { paused: bool },
    Configure { timing: Timing },
}

impl Outbox {
    pub fn open(store: PendingStore, registry: Registry, destination: &Destination) -> Self {
        let files = PendingStore { root: store.root.join("outbox") };
        let path = files.root.join("journal.json");
        let journal: Result<Journal, String> = match std::fs::read(path) {
            Ok(data) => serde_json::from_slice(&data).map_err(|e| format!("Cannot read the outbox: {e}")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Journal::default()),
            Err(e) => Err(format!("Cannot open the outbox: {e}")),
        };
        let journal = journal.and_then(|mut j| {
            if j.batches.iter().any(|b| {
                b.pins.is_empty()
                    || b.pins.iter().any(|p| !is_valid_id(&p.id))
                    || (b.phase == Phase::Accepted) != (b.remote.is_some() || matches!(b.direct(), Some(Delivery::Accepted)))
                    || b.vm.is_some() && b.thread.is_some()
                    || b.direct().is_some()
                        && (b.remote.is_some() || b.releasing || b.pins.len() != 1 || b.phase == Phase::HeldBatching
                            || b.project.destination.selection.processor_id != ORBIT)
                    || b.releasing && (b.remote.is_some() || b.project.destination.local())
                    || b.phase == Phase::Retryable
                        && !matches!(b.resume, Some(Phase::Saved | Phase::Resolving | Phase::Uploading))
                        && !(b.releasing && b.resume == Some(Phase::HeldBatching))
            }) {
                return Err("The outbox has an invalid batch. Its files have been kept.".into());
            }
            j.route_threads(&files);
            // A crash after committing the receipt can leave a redundant image.
            for b in j.batches.iter().filter(|b| {
                b.phase == Phase::Accepted && registry.contains(&b.project.destination.selection.processor_id)
            }) {
                for p in &b.pins {
                    files.remove(&p.id);
                }
            }
            Ok(j)
        });
        #[cfg(not(test))]
        let model_env = vm::model_env();
        // Offline fixtures must never use the runner's credentials.
        #[cfg(test)]
        let model_env = store.root.join(".config/orbit/model.env");
        let outbox = Self { model_env, store, files, registry, journal: Mutex::new(journal), wake: Notify::new() };
        // Pre-outbox pending files were always Local and follow the configured queue.
        let local = Destination { selection: Selection::default(), queue_url: destination.queue_url.clone() };
        for (id, body) in outbox.store.pending() {
            let Ok(record) = serde_json::from_slice::<Value>(&body) else { continue };
            if record.id() != id {
                continue;
            }
            if outbox.contains(&id) || outbox.enqueue(Batch::new(local.clone(), "legacy", &record, false, now()), &record).is_ok() {
                outbox.store.remove(&id);
            }
        }
        outbox
    }

    fn route(&self, destination: &Destination) -> (Destination, bool) {
        let mut effective = destination.clone();
        let guest = vm::select_if_configured(&mut effective.selection, &self.model_env);
        (effective, guest)
    }

    pub fn merge_settings(&self, current: &Settings, new: Settings) -> Result<Settings, String> {
        let mut merged = current.merged(new);
        vm::select_if_configured(&mut merged.processor, &self.model_env);
        self.check(&merged.destination())?;
        Ok(merged)
    }

    pub fn realtime_target(&self, destination: Destination) -> Option<Destination> {
        (destination.selection.processor_id == ORBIT && Door::read(&self.model_env).is_none()).then_some(destination)
    }

    pub fn validate(&self, selection: &Selection) -> Result<(), String> {
        self.registry.get(selection).map(|_| ())
    }

    /// Settings refuse a destination its processor cannot use, before any capture.
    pub fn check(&self, destination: &Destination) -> Result<(), String> {
        let processor = self.registry.get(&destination.selection)?;
        if destination.local() {
            return Ok(());
        }
        processor.health(destination).map_err(|failure| match failure {
            Failure::Capture(m) | Failure::Unconfirmed(m) | Failure::Retry(m, _) | Failure::Permanent(m) => m,
        })
    }

    /// The in-memory view must never get ahead of a failed commit.
    fn edit<T>(&self, change: impl FnOnce(&mut Journal) -> Result<T, String>) -> Result<T, String> {
        let mut guard = self.journal.lock().unwrap();
        let mut next = guard.as_ref().map_err(Clone::clone)?.clone();
        let result = change(&mut next)?;
        let bytes = serde_json::to_vec(&next).map_err(|e| e.to_string())?;
        durable_write(&self.files.root.join("journal.json"), &bytes)?;
        *guard = Ok(next);
        Ok(result)
    }

    fn contains(&self, id: &str) -> bool {
        self.journal.lock().unwrap().as_ref().is_ok_and(|j| j.batches.iter().any(|b| b.pins.iter().any(|p| p.id == id)))
    }

    pub fn check_delete(&self, queue_url: &str, id: &str) -> Result<(), String> {
        let guard = self.journal.lock().unwrap();
        let journal = guard.as_ref().map_err(Clone::clone)?;
        if journal.batches.iter().any(|b| {
            b.project.destination.queue_url == queue_url
                && !b.project.destination.local()
                && b.phase != Phase::Accepted
                && b.pins.iter().any(|p| p.id == id)
        }) {
            return Err("This annotation is still in the processor outbox.".into());
        }
        Ok(())
    }

    pub fn save(
        &self,
        destination: &Destination,
        project: &str,
        record: &Value,
        exclude: bool,
        at: i64,
    ) -> Result<(), String> {
        let (effective, guest) = self.route(destination);
        let mut batch = Batch::new(effective, project, record, exclude, at);
        if guest {
            batch.vm = Some(Delivery::Intake);
        } else if destination.selection.processor_id == ORBIT && crate::orbit::owner(record).is_some() {
            batch.thread = Some(Delivery::Intake);
        }
        self.enqueue(batch, record)
    }

    fn enqueue(&self, batch: Batch, record: &Value) -> Result<(), String> {
        self.validate(&batch.project.destination.selection)?;
        if !is_valid_id(record.id()) {
            return Err("Invalid capture id.".into());
        }
        self.edit(|journal| {
            if journal.batches.iter().any(|b| b.pins.iter().any(|p| p.id == record.id())) {
                return Err("This capture was already saved.".into());
            }
            self.files.save(record.id(), &serde_json::to_vec(record).map_err(|e| e.to_string())?)?;
            let destination = &batch.project.destination;
            if !destination.local() {
                journal.last_external = Some(destination.selection.clone());
            }
            journal.batches.push(batch);
            Ok(())
        })?;
        self.wake.notify_one();
        Ok(())
    }

    pub fn control(&self, destination: Destination, id: String, action: Control) -> Result<(), String> {
        if destination.local() {
            return Err("No external processor is active.".into());
        }
        let project = Project { destination, id };
        self.edit(|journal| {
            let mut policy = journal.policy(&project);
            match action {
                Control::SendNow => {
                    if policy.paused {
                        return Err("Resume this project before sending.".into());
                    }
                    let batch = journal
                        .batches
                        .iter_mut()
                        .find(|b| b.held_for(&project))
                        .ok_or("There is no pending batch.")?;
                    batch.freeze();
                    return Ok(());
                }
                Control::Pause { paused } => policy.paused = paused,
                Control::Configure { timing } => {
                    if [timing.initial_seconds, timing.follow_up_seconds, timing.max_age_seconds].contains(&0) {
                        return Err("Delivery times must be positive.".into());
                    }
                    policy.timing = timing;
                    for batch in journal.batches.iter_mut().filter(|b| b.held_for(&project)) {
                        batch.schedule(&policy.timing);
                    }
                }
            }
            journal.policies.retain(|p| p.project != project);
            journal.policies.push(policy);
            Ok(())
        })?;
        self.wake.notify_one();
        Ok(())
    }

    pub fn retry_local(&self, destination: &Destination) -> Result<(), String> {
        let (effective, guest) = self.route(destination);
        let retry = |b: &Batch| {
            b.phase == Phase::Retryable
                && b.retry_at.is_some()
                && (b.releasing && self.registry.contains(&b.project.destination.selection.processor_id)
                    || (effective.local() || b.direct().is_some()) && b.matches_destination(&effective, guest))
        };
        if self.journal.lock().unwrap().as_ref().is_ok_and(|j| j.batches.iter().any(retry)) {
            self.edit(|j| {
                for b in j.batches.iter_mut().filter(|b| retry(b)) {
                    b.retry_at = None;
                }
                Ok(())
            })?;
        }
        self.wake.notify_one();
        Ok(())
    }

    /// A remote change notice: poll the matching active receipts now. The change stays in memory;
    /// the next poll commits the result. A wake during a poll in flight is lost to that poll's
    /// 30 s reschedule, which is fine.
    pub fn wake_remote(&self, destination: &Destination, task_id: Option<&str>) -> bool {
        let mut guard = self.journal.lock().unwrap();
        let Ok(journal) = guard.as_mut() else { return false };
        let mut woke = false;
        for b in journal.batches.iter_mut().filter(|b| {
            b.project.destination == *destination
                && b.phase == Phase::Accepted
                && b.retry_at.is_some()
                && task_id.is_none_or(|id| b.remote.as_ref().is_some_and(|s| s.receipt.task_id == id))
        }) {
            b.retry_at = Some(0);
            woke = true;
        }
        drop(guard);
        if woke {
            self.wake.notify_one();
        }
        woke
    }

    /// Reconcile between requests, so a response already in flight commits
    /// before a switch to Local can release any reservations. Persist release
    /// intent before the first HTTP request, including across restart.
    fn reconcile(&self, destination: &Destination, at: i64) -> Result<bool, String> {
        let active = (!destination.local()).then_some(&destination.selection);
        let cutoff = at.saturating_sub(DONE_RETENTION_MS);
        let terminal = |b: &Batch| b.done() && self.registry.contains(&b.project.destination.selection.processor_id);
        {
            let guard = self.journal.lock().unwrap();
            let j = guard.as_ref().map_err(Clone::clone)?;
            let previous = j.last_external.as_ref().filter(|s| self.registry.contains(&s.processor_id));
            if previous == active
                && !j
                    .batches
                    .iter()
                    .any(|b| b.follows_queue(destination) || terminal(b) && b.done_at.is_none_or(|done| done < cutoff))
            {
                return Ok(false);
            }
        }
        self.edit(|j| {
            let previous = std::mem::replace(&mut j.last_external, active.cloned());
            let disabled = previous.filter(|s| destination.local() && self.registry.contains(&s.processor_id));
            j.batches.retain_mut(|b| {
                if terminal(b) {
                    // Older journals have no completion timestamp. Start their
                    // retention clock when first seen, never at capture time.
                    return *b.done_at.get_or_insert(at) >= cutoff;
                }
                if b.follows_queue(destination) {
                    b.project.destination = destination.clone();
                    b.retry_at = None;
                    b.attempts = 0;
                    b.error = None;
                } else if disabled.as_ref() == Some(&b.project.destination.selection)
                    && b.remote.is_none()
                    && b.direct().is_none()
                    && !b.releasing
                    && matches!(b.phase, Phase::Saved | Phase::Resolving | Phase::HeldBatching | Phase::Retryable)
                {
                    b.releasing = true;
                    b.deadline = None;
                    b.retry_at = None;
                    b.attempts = 0;
                }
                true
            });
            Ok(true)
        })
    }

    /// Bridge projection. The queue retains sole ownership of the local status.
    pub fn view(&self, destination: &Destination) -> Value {
        let (effective, vm) = self.route(destination);
        let destination = &effective;
        let guard = self.journal.lock().unwrap();
        let journal = match guard.as_ref() {
            Ok(j) => j,
            Err(error) => return json!({"error":error}),
        };
        let mut projects = BTreeMap::new();
        let mut pins = BTreeMap::new();
        let policies: BTreeMap<_, _> = journal
            .policies
            .iter()
            .filter(|p| p.project.destination == *destination)
            .map(|p| (&p.project.id, json!({"paused":p.paused, "timing":p.timing})))
            .collect();
        let mut pending = 0;
        let mut error = None;
        let mut attention = None;
        let mut accepted = 0;
        for batch in &journal.batches {
            if batch.releasing && !self.registry.contains(&batch.project.destination.selection.processor_id) {
                continue;
            }
            if batch.releasing || destination.local() && batch.project.destination.local() {
                if batch.phase == Phase::NeedsAttention {
                    attention = batch.error.clone();
                } else {
                    pending += batch.pins.len();
                    if batch.error.is_some() {
                        error = batch.error.clone();
                    }
                }
                continue;
            }
            if !batch.matches_destination(destination, vm) {
                continue;
            }
            // A migrated pin may have only a Hub project ID. Keep its Resume control in the library.
            let paused_thread = !vm
                && batch.thread.is_some()
                && !matches!(batch.phase, Phase::Accepted | Phase::NeedsAttention)
                && journal.policy(&batch.project).paused;
            if batch.direct().is_some() && !paused_thread {
                let phase = match batch.phase {
                    Phase::Accepted => {
                        if batch.thread.is_some() {
                            "sent_to_thread"
                        } else {
                            accepted += 1;
                            "accepted"
                        }
                    }
                    Phase::NeedsAttention => {
                        attention = batch.error.clone();
                        "failed"
                    }
                    _ => {
                        pending += 1;
                        error = batch.error.clone();
                        "sending"
                    }
                };
                let pin = &batch.pins[0];
                pins.insert(&pin.id, json!({
                    "phase":phase, "excludeScreenshot":pin.exclude_screenshot, "projectId":batch.project.id
                }));
                continue;
            }
            let policy = journal.policy(&batch.project);
            let row = projects.entry(&batch.project.id).or_insert_with(|| {
                json!({
                    "projectId":batch.project.id,"name":batch.name,"paused":policy.paused,
                    "timing":policy.timing,"pending":0,"ready":0,"attention":0
                })
            });
            if batch.phase != Phase::Accepted {
                row["pending"] = json!(row["pending"].as_u64().unwrap() + batch.pins.len() as u64);
            }
            if paused_thread {
                pending += 1;
                let pin = &batch.pins[0];
                pins.insert(&pin.id, json!({
                    "phase":"paused", "excludeScreenshot":pin.exclude_screenshot, "projectId":batch.project.id
                }));
                continue;
            }
            match batch.phase {
                Phase::HeldBatching => {
                    row["deadline"] = json!(batch.deadline);
                    row["ready"] = json!(batch.pins.len());
                }
                Phase::NeedsAttention => row["attention"] = json!(row["attention"].as_u64().unwrap() + 1),
                Phase::Retryable => row["retryAt"] = json!(batch.retry_at),
                Phase::Uploading => row["uploading"] = json!(true),
                _ => {}
            }
            if let Some(message) = &batch.error {
                row["error"] = json!(message);
            }
            for pin in &batch.pins {
                pins.insert(
                    &pin.id,
                    json!({"phase":batch.phase,"remote":batch.remote,
                    "excludeScreenshot":pin.exclude_screenshot,"projectId":batch.project.id}),
                );
            }
        }
        let visible: Vec<_> =
            projects.into_values().filter(|row| row["pending"] != 0 || row["paused"] == true).collect();
        json!({"vmMode":vm,"vmAccepted":accepted,"external":!destination.local(),"projects":visible,"pins":pins,"pending":pending,
            "destination":destination,"policies":policies,"defaults":Timing::default(),
            "failed":self.store.failed_count(),"lastError":error,"error":attention})
    }

    /// The scheduler is the only caller. Freeze under the journal lock before
    /// reading payloads or awaiting any I/O. A concurrent capture gets a new id.
    fn next(&self, destination: &Destination, guest: bool, at: i64) -> Result<Option<Batch>, String> {
        let guard = self.journal.lock().unwrap();
        let j = guard.as_ref().map_err(Clone::clone)?;
        let Some(batch) = j
            .batches
            .iter()
            .filter(|b| {
                if b.retry_at.is_some_and(|time| time > at) {
                    return false;
                }
                if b.releasing {
                    return b.phase != Phase::NeedsAttention
                        && self.registry.contains(&b.project.destination.selection.processor_id);
                }
                if !b.matches_destination(destination, guest) {
                    return false;
                }
                if b.vm.is_some() {
                    return !matches!(b.phase, Phase::Accepted | Phase::NeedsAttention);
                }
                if guest {
                    // Leave host receipts and already formed batches alone in a guest.
                    return b.can_enter_vm();
                }
                if b.phase == Phase::Accepted {
                    return b.remote.is_some() && b.retry_at.is_some();
                }
                if b.phase == Phase::NeedsAttention {
                    return false;
                }
                // Reserve locally even while paused. Both host delivery paths wait after that.
                if b.phase != Phase::Saved && b.resume != Some(Phase::Saved) && j.policy(&b.project).paused {
                    return false;
                }
                !b.deadline.is_some_and(|time| time > at)
            })
            .min_by_key(|b| match b.phase {
                Phase::Uploading => i64::MIN,
                Phase::Accepted => i64::MAX,
                Phase::HeldBatching => b.deadline.unwrap_or(at),
                _ => b.retry_at.unwrap_or(b.pins[0].captured_at),
            })
        else {
            return Ok(None);
        };
        let mut job = batch.clone();
        drop(guard);
        // Commit the route before intake. A crash or lost reply must never switch owners on retry.
        let adopt = guest && job.vm.is_none();
        let host_intake = job.thread.is_some() && job.phase == Phase::Resolving;
        if !job.releasing && (adopt || host_intake || job.phase == Phase::HeldBatching) {
            let selected = self.edit(|j| {
                // Recheck the host's pause and deadline after reacquiring the journal lock.
                if !adopt && j.policy(&job.project).paused {
                    return Ok(None);
                }
                let b = j.batches.iter_mut().find(|b| b.id == job.id).ok_or("Missing batch.")?;
                if adopt {
                    b.thread = None;
                    b.vm = Some(Delivery::Intake);
                } else {
                    if b.deadline.is_some_and(|time| time > at) {
                        return Ok(None);
                    }
                    b.freeze();
                }
                Ok(Some(b.clone()))
            })?;
            let Some(selected) = selected else { return Ok(None) };
            job = selected;
        }
        if job.phase == Phase::Retryable {
            job.phase = job.resume.take().ok_or("Missing retry phase.")?;
        }
        Ok(Some(job))
    }

    async fn perform(&self, batch: &Batch) -> Result<Progress, Failure> {
        let dest = &batch.project.destination;
        let first = &batch.pins[0];
        if batch.releasing {
            // Saved may have crashed after create or reserve. Idempotently make
            // sure the original queue has the record, then release only our owner.
            if batch.phase == Phase::Saved || batch.resume == Some(Phase::Saved) {
                Local::post(dest, &read_capture(&self.files, first, true)?.record).await?;
            }
            Local::unreserve(dest, &first.id).await?;
            return Ok(Progress::Released);
        }
        // Host captures stay visible and reserved in the local library. A VM skips the queue.
        if let Some(delivery) = batch.direct().filter(|_| batch.vm.is_some() || batch.phase != Phase::Saved) {
            let hub = if batch.vm.is_some() {
                Hub::Guest(Door::read(&self.model_env)
                    .ok_or_else(|| Failure::Retry("Waiting for Orbit services configuration.".into(), None))?)
            } else {
                Hub::Host(dest)
            };
            let next = match delivery {
                Delivery::Intake => {
                    let expected = first.has_screenshot && !first.exclude_screenshot;
                    hub.intake(&read_capture(&self.files, first, false)?, expected).await?
                }
                Delivery::Upload(owner) => {
                    hub.upload(owner, &read_capture(&self.files, first, true)?).await?;
                    Delivery::Accepted
                }
                Delivery::Missing(owner) => {
                    hub.missing(owner).await?;
                    Delivery::Accepted
                }
                Delivery::Accepted => unreachable!("accepted direct captures are never polled"),
            };
            return Ok(Progress::Direct(next));
        }
        let processor = self.registry.get(&dest.selection).map_err(Failure::Permanent)?;
        if batch.phase != Phase::Saved || dest.local() {
            processor.health(dest)?;
        }
        match batch.phase {
            Phase::Saved if !dest.local() => {
                let capture = read_capture(&self.files, first, true)?;
                Local::post(dest, &capture.record).await?;
                Local::reserve(dest, &first.id).await?;
                Ok(Progress::Reserved)
            }
            Phase::Resolving => {
                let capture = read_capture(&self.files, first, false)?;
                let target = processor.resolve_target(dest, &batch.project.id, &capture.record).await?;
                if target.project_id.is_empty() {
                    return Err(Failure::Permanent("No matching project.".into()));
                }
                Ok(Progress::Resolved(target))
            }
            Phase::Uploading | Phase::Saved => {
                if !dest.local() {
                    if let Some(pin) =
                        batch.pins.iter().find(|p| p.has_screenshot && !p.exclude_screenshot && p.upload_ref.is_none())
                    {
                        let capture = read_capture(&self.files, pin, true)?;
                        let reference = processor.upload(dest, &capture).await?;
                        return Ok(Progress::Uploaded(pin.id.clone(), reference));
                    }
                }
                let submission = Submission {
                    id: batch.id.clone(),
                    destination: dest.clone(),
                    project_id: batch.project.id.clone(),
                    captures: batch.pins.iter().map(|p| read_capture(&self.files, p, dest.local())).collect::<Result<_, _>>()?,
                };
                match processor.submit_batch(&submission).await? {
                    Accepted::Local if dest.local() => Ok(Progress::Local),
                    Accepted::Remote(status) if !dest.local() => Ok(Progress::Status(status)),
                    _ => Err(Failure::Permanent("Unexpected processor receipt.".into())),
                }
            }
            Phase::Accepted => {
                let status = processor.subscribe_status(dest, batch.remote.as_ref().unwrap()).await?;
                Ok(Progress::Status(status))
            }
            _ => unreachable!("only runnable batches reach the processor"),
        }
    }

    pub async fn step(&self, destination: &Destination, at: i64) -> Result<bool, String> {
        let (effective, guest) = self.route(destination);
        let changed = self.reconcile(&effective, at)?;
        let Some(job) = self.next(&effective, guest, at)? else { return Ok(changed) };
        let started = std::time::Instant::now();
        let result = match tokio::time::timeout(std::time::Duration::from_secs(60), self.perform(&job)).await {
            Ok(result) => result,
            Err(_) if job.direct().is_none() && !job.releasing && job.phase == Phase::Uploading => {
                Err(Failure::Unconfirmed("The processor did not confirm delivery.".into()))
            }
            Err(_) => Err(Failure::Retry("The processor timed out.".into(), None)),
        };
        let completed = at.saturating_add(started.elapsed().as_secs() as i64 * 1000);
        let remove = self.edit(|j| {
            let index = j.batches.iter().position(|b| b.id == job.id).ok_or("Missing batch.")?;
            let b = &mut j.batches[index];
            b.phase = job.phase;
            b.resume = None;
            b.retry_at = None;
            b.error = None;
            if let Err(failure) = result {
                if let Some(Delivery::Upload(owner)) = job.direct() {
                    // Commit the fallback before PATCH so a restart never replays the PUT.
                    if matches!(failure, Failure::Capture(_))
                        || matches!(failure, Failure::Retry(..)) && job.attempts >= DIRECT_UPLOAD_RETRIES
                    {
                        b.advance(Delivery::Missing(owner.clone()));
                        b.attempts = 0;
                        return Ok(false);
                    }
                }
                if job.project.destination.local() && matches!(failure, Failure::Permanent(_)) {
                    let id = &job.pins[0].id;
                    let file = self.store.failed_directory().join(format!("{id}.json"));
                    match self.files.read(id).and_then(|bytes| durable_write(&file, &bytes)) {
                        Ok(()) => {
                            j.batches.remove(index);
                            return Ok(true);
                        }
                        Err(error) => {
                            b.fail(Failure::Capture(format!("Cannot archive capture {id}: {error}")), completed);
                            return Ok(false);
                        }
                    }
                }
                b.fail(failure, completed);
                return Ok(false);
            }
            b.attempts = 0;
            match result.unwrap() {
                Progress::Direct(delivery) => {
                    b.advance(delivery);
                    if matches!(b.direct(), Some(Delivery::Accepted)) {
                        b.phase = Phase::Accepted;
                        b.done_at = Some(completed);
                        return Ok(true);
                    }
                    b.phase = Phase::Uploading;
                }
                Progress::Released => {
                    // Commit one unreserve at a time. A retry never replays a
                    // different pin or returns a released batch to dispatch.
                    b.pins.remove(0);
                    if b.pins.is_empty() {
                        j.batches.remove(index);
                    }
                    return Ok(true);
                }
                Progress::Local => {
                    j.batches.remove(index);
                    return Ok(true);
                }
                Progress::Reserved => b.phase = Phase::Resolving,
                Progress::Resolved(target) => j.hold(index, target),
                Progress::Uploaded(id, reference) => {
                    b.pins.iter_mut().find(|p| p.id == id).unwrap().upload_ref = Some(reference);
                }
                Progress::Status(status) => {
                    b.phase = Phase::Accepted;
                    if status.state == RemoteState::Done {
                        b.done_at = Some(completed);
                    } else {
                        b.retry_at = Some(completed + 30_000);
                    }
                    b.remote = Some(status);
                    return Ok(job.phase != Phase::Accepted);
                }
            }
            Ok(false)
        })?;
        if remove {
            let count = if job.releasing { 1 } else { job.pins.len() };
            for pin in &job.pins[..count] {
                self.files.remove(&pin.id);
            }
        }
        Ok(true)
    }
}

/// Test support for other modules: an Outbox with one active Accepted batch per task.
#[cfg(test)]
impl Outbox {
    pub fn with_accepted(root: std::path::PathBuf, destination: &Destination, tasks: &[&str]) -> Self {
        let mut journal = Journal::default();
        for task in tasks {
            let record = json!({"id": format!("pin-{task}"), "comment": "c"});
            let mut batch = Batch::new(destination.clone(), "p", &record, false, 0);
            batch.phase = Phase::Accepted;
            batch.retry_at = Some(i64::MAX);
            batch.remote = Some(Status {
                state: RemoteState::InProgress,
                receipt: Receipt { task_id: (*task).into(), ..Default::default() },
            });
            journal.batches.push(batch);
        }
        let files = root.join("outbox");
        std::fs::create_dir_all(&files).unwrap();
        std::fs::write(files.join("journal.json"), serde_json::to_vec(&journal).unwrap()).unwrap();
        Self::open(PendingStore { root }, Registry::builtin(), destination)
    }

    /// The retry time of the batch for `task`.
    pub fn retry_at(&self, task: &str) -> Option<i64> {
        let guard = self.journal.lock().unwrap();
        let batch = guard.as_ref().unwrap().batches.iter().find(|b| {
            b.remote.as_ref().is_some_and(|s| s.receipt.task_id == task)
        });
        batch.unwrap().retry_at
    }
}

enum Progress {
    Direct(Delivery),
    Local,
    Released,
    Reserved,
    Resolved(Target),
    Uploaded(String, String),
    Status(Status),
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod vm_tests;

#[cfg(test)]
mod direct_tests;
