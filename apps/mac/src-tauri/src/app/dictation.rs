//! Draft transitions run under the core lock. Only the FIFO worker starts or
//! cancels a recording. Long polls run independently and carry their own key.
use super::*;
use crate::{
    operator::{OperatorClient, SessionError},
    runtime::AppHandle,
};
use std::collections::{HashMap, HashSet};
use tokio::sync::mpsc::{self, UnboundedSender};

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
struct Key {
    id: String,
    attempt: u32,
}
impl Key {
    fn session(&self) -> String {
        if self.attempt == 1 {
            self.id.clone()
        } else {
            let suffix = format!("-{}", self.attempt);
            format!(
                "{}{}",
                &self.id[..self.id.len().min(200 - suffix.len())],
                suffix
            )
        }
    }
}

#[derive(Default, PartialEq)]
enum Phase {
    #[default]
    Idle,
    Starting,
    Recording,
    Transcribing,
}

#[derive(Default)]
pub(super) struct Comment {
    pub record: Value,
    typed_text: String,
    editor_final: bool,
    exclude: bool,
    attempt: u32,
    phase: Phase,
    submit: bool,
    // Keep the transcript until the editor acknowledges it. Edits already
    // in the pipe must not erase a stop reply.
    transcript: String,
}
impl Comment {
    fn key(&self) -> Key {
        Key {
            id: self.record.id().into(),
            attempt: self.attempt,
        }
    }
    fn text(&self) -> String {
        [self.typed_text.trim(), self.transcript.trim()]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ")
    }
    fn edit(&mut self, args: &Value) {
        if let Some(text) = args["text"].as_str() {
            self.typed_text = text.into();
            if let Some(exclude) = args["excludeScreenshot"].as_bool() {
                self.exclude = exclude;
            }
            if args["includedAttempt"] == self.attempt {
                self.transcript.clear();
            }
        }
    }

    fn update(&self, app: &AppHandle, error: Option<String>) {
        let phase = match self.phase {
            Phase::Idle => "idle",
            Phase::Starting => "starting",
            Phase::Recording => "recording",
            Phase::Transcribing => "transcribing",
        };
        let _ = app.emit(
            "dictation",
            json!({"id":self.record.id(),"attempt":self.attempt,"phase":phase,
            "transcript":self.transcript,"error":error,"submitting":self.submit}),
        );
    }
    fn start(&mut self, app: &AppHandle) -> Key {
        self.attempt += 1;
        self.phase = Phase::Starting;
        self.update(app, None);
        self.key()
    }
}

enum Job {
    Start(Key, Option<Key>),
    Stop(Key),
    Cancel(Key),
    Done(Key),
}
pub(super) struct Drafts {
    jobs: UnboundedSender<Job>,
    background: HashMap<String, Comment>,
    seen: HashSet<String>,
}
impl Drafts {
    pub(super) fn new(
        app: AppHandle,
        client: impl Fn() -> Result<OperatorClient, String> + Send + 'static,
    ) -> Self {
        let (jobs, mut queue) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let mut sessions = HashMap::new();
            while let Some(job) = queue.recv().await {
                match job {
                    Job::Start(key, previous) => {
                        let api = client();
                        let result = match &api {
                            Ok(api) => api.start(&key.session()).await,
                            Err(e) => Err(SessionError::Failed(e.clone())),
                        };
                        if let Some(old) = previous {
                            finish(&app, &sessions, old, result.is_ok());
                        }
                        match result {
                            Ok(()) => {
                                sessions.insert(key.clone(), api.unwrap());
                                with(&app, |core| {
                                    if let Some(d) = core
                                        .comment
                                        .as_mut()
                                        .filter(|d| d.key() == key && d.phase == Phase::Starting)
                                    {
                                        d.phase = Phase::Recording;
                                        d.update(&app, None);
                                    }
                                });
                            }
                            Err(e) => {
                                let unconfirmed = e.unconfirmed();
                                complete(&app, &key, Err(e.message()));
                                if unconfirmed {
                                    if let Ok(api) = api {
                                        api.cancel(&key.session()).await;
                                    }
                                }
                            }
                        }
                    }
                    Job::Stop(key) => finish(&app, &sessions, key, false),
                    Job::Cancel(key) => {
                        if let Some(api) = sessions.remove(&key) {
                            api.cancel(&key.session()).await;
                        }
                    }
                    Job::Done(key) => {
                        sessions.remove(&key);
                    }
                }
            }
        });
        Self {
            jobs,
            background: HashMap::new(),
            seen: HashSet::new(),
        }
    }

    fn send(&self, job: Job) {
        self.jobs.send(job).expect("dictation worker");
    }
}

fn finish(app: &AppHandle, sessions: &HashMap<Key, OperatorClient>, key: Key, detached: bool) {
    let Some(api) = sessions.get(&key).cloned() else {
        return;
    };
    let app = app.clone();
    tokio::spawn(async move {
        let result = api.finish(&key.session(), detached).await;
        // A dropped stop may have left the mic running. A wait only observes
        // an already detached session. Queue cleanup before exposing Retry.
        let cleanup = !detached && result.as_ref().is_err_and(SessionError::unconfirmed);
        with(&app, |core| {
            core.drafts.send(if cleanup {
                Job::Cancel(key.clone())
            } else {
                Job::Done(key.clone())
            })
        });
        complete(&app, &key, result.map_err(SessionError::message));
    });
}

pub(super) fn discard(core: &mut Core, app: &AppHandle) {
    if let Some(d) = core.comment.take() {
        if d.phase != Phase::Idle {
            core.drafts.send(Job::Cancel(d.key()));
        }
        panels::hide_comment(app);
    }
}

pub(super) fn selected(app: &AppHandle, event: Value) {
    let Some(mut record) = event.get("record").filter(|r| r.is_object()).cloned() else {
        return;
    };
    with(app, |core| {
        if !core.annotating {
            return;
        }
        if !crate::annotations::is_valid_id(record.id()) {
            record["id"] = json!(uuid::Uuid::new_v4().to_string());
        }
        if !core.drafts.seen.insert(record.id().to_owned()) {
            return;
        }
        let mut previous = None;
        if let Some(old) = core.comment.take() {
            // A manual stop already has its own poll. Only a live recording
            // needs to be detached by the next start (or explicitly stopped).
            if matches!(old.phase, Phase::Starting | Phase::Recording) {
                previous = Some(old.key());
            }
            core.drafts
                .background
                .insert(old.record.id().to_owned(), old);
        }
        let settings = &core.settings;
        let target = json!({"id":record.id(),"label":event["label"],"mode":event["mode"],
            "bundleId":record["native"]["app"]["bundleId"],"captureError":event["captureError"],
            "dictation":settings.operator_enabled.then(||json!({"autoStart":settings.operator_auto_start}))});
        let _ = app.emit("comment-opened", target);
        let frame =
            serde_json::from_value(event["frame"].clone()).unwrap_or(Rect::new(0., 0., 0., 0.));
        panels::show_comment(app, frame);
        let mut d = Comment {
            record,
            ..Default::default()
        };
        if settings.operator_enabled && settings.operator_auto_start {
            core.drafts.send(Job::Start(d.start(app), previous));
        } else if let Some(key) = previous {
            core.drafts.send(Job::Stop(key));
        }
        core.comment = Some(d);
    });
    emit_state(app);
}

pub fn command(app: &AppHandle, action: &str, args: &Value) -> Result<(), String> {
    let final_edit = action == "update_comment" && args["final"] == true;
    let result = with(app, |core| {
        let Some(id) = args["id"].as_str() else {
            return Err("Missing draft ID.".into());
        };
        if action == "update_comment" {
            if let Some(d) = core.drafts.background.get_mut(id) {
                if d.editor_final {
                    return Ok(());
                }
                if final_edit
                    && (!args["text"].is_string() || !args["excludeScreenshot"].is_boolean())
                {
                    return Err("Incomplete final comment.".into());
                }
                d.edit(args);
                d.editor_final = final_edit;
                save_background_if_ready(app, core, id);
                return Ok(());
            }
        }
        let Some(d) = core.comment.as_mut().filter(|d| id == d.record.id()) else {
            return Ok(());
        };
        if matches!(action, "start_dictation" | "stop_dictation")
            && args["attempt"]
                .as_u64()
                .is_some_and(|n| n != u64::from(d.attempt))
        {
            return Ok(());
        }
        d.edit(args);
        match action {
            "start_dictation" if core.settings.operator_enabled && d.phase == Phase::Idle => {
                core.drafts.send(Job::Start(d.start(app), None));
            }
            "stop_dictation" | "submit_comment" => {
                d.submit |= action == "submit_comment";
                if d.phase == Phase::Idle {
                    if d.submit {
                        return save_active(app, core);
                    }
                } else {
                    if d.phase != Phase::Transcribing {
                        d.phase = Phase::Transcribing;
                        core.drafts.send(Job::Stop(d.key()));
                    }
                    d.update(app, None);
                }
            }
            _ => (),
        }
        Ok(())
    });
    if action == "submit_comment" || final_edit {
        emit_state(app);
    }
    result
}

fn save_active(app: &AppHandle, core: &mut Core) -> Result<(), String> {
    let d = core.comment.as_mut().unwrap();
    d.submit = false;
    let id = d.record.id().to_owned();
    let (text, exclude) = (d.text(), d.exclude);
    core.last_target = save_comment(
        &mut core.comment,
        &mut core.projects,
        &core.settings,
        &shared(app).outbox,
        &text,
        exclude,
    )?;
    panels::hide_comment(app);
    let _ = helper::send(app, &json!({"action":"resume","id":id}));
    Ok(())
}

fn notice(app: &AppHandle, message: String) {
    let _ = app.emit("background-notice", message);
}

/// The helper and editor use separate pipes. Either the transcript or
/// the editor's last snapshot can arrive first. Consume the pair just once.
fn save_background_if_ready(app: &AppHandle, core: &mut Core, id: &str) {
    let drafts = &mut core.drafts.background;
    if !drafts
        .get(id)
        .is_some_and(|d| d.editor_final && d.phase == Phase::Idle)
    {
        return;
    }
    let d = drafts.remove(id).unwrap();
    let (text, exclude) = (d.text(), d.exclude);
    if text.is_empty() {
        return;
    }
    match save_comment(
        &mut Some(d),
        &mut core.projects,
        &core.settings,
        &shared(app).outbox,
        &text,
        exclude,
    ) {
        Ok(record) => core.last_target = record,
        Err(e) => notice(app, format!("Could not save an earlier comment. {e}")),
    }
}

fn complete(app: &AppHandle, key: &Key, result: Result<String, String>) {
    with(app, |core| {
        if let Some(d) = core.drafts.background.get_mut(&key.id) {
            if d.attempt != key.attempt || d.phase == Phase::Idle {
                return;
            }
            d.phase = Phase::Idle;
            match result {
                Ok(text) => d.transcript = text,
                Err(e) => notice(app, format!("Earlier dictation failed. {e}")),
            }
            save_background_if_ready(app, core, &key.id);
            return;
        }
        let Some(d) = core
            .comment
            .as_mut()
            .filter(|d| d.key() == *key && d.phase != Phase::Idle)
        else {
            return;
        };
        d.phase = Phase::Idle;
        let submit = std::mem::take(&mut d.submit);
        match result {
            Err(e) => d.update(app, Some(e)),
            Ok(text) => {
                d.transcript = text;
                if submit {
                    if let Err(e) = save_active(app, core) {
                        core.comment.as_ref().unwrap().update(app, Some(e));
                    }
                } else {
                    d.update(app, None);
                }
            }
        }
    });
    emit_state(app);
}

#[cfg(test)]
mod tests;
