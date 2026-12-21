//! Processor boundary. A destination key identifies an installation/account, never a credential.
use crate::annotations::{AnnotationClient, PostResult};
use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;

pub const LOCAL: &str = "local";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    pub processor_id: String,
    #[serde(default)]
    pub destination_key: String,
}
impl Default for Selection {
    fn default() -> Self {
        Self { processor_id: LOCAL.into(), destination_key: String::new() }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Destination {
    #[serde(flatten)]
    pub selection: Selection,
    pub queue_url: String,
}

impl Destination {
    pub fn local(&self) -> bool {
        self.selection.processor_id == LOCAL
    }
    pub fn client(&self) -> Result<AnnotationClient, Failure> {
        crate::service_url::parse(&self.queue_url)
            .map(AnnotationClient::new)
            .ok_or_else(|| Failure::Permanent("The annotation queue URL is invalid.".into()))
    }
}

/// Fields added after 8F-1 are optional, so older `outbox/journal.json` files still load.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub task_id: String,
    pub instance_id: Option<String>,
    pub instance_url: Option<String>,
    /// The implementer agent's Commander thread.
    pub environment_id: Option<String>,
    pub thread_id: Option<String>,
    /// Canonical `orbit://thread/<env>/<thread>` link to the implementer thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_link: Option<String>,
    /// The latest Hub annotation summary or question, else the task's attention message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    /// The Commander thread that owns the captures. Never the implementer's thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_environment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_thread_id: Option<String>,
    /// Hub annotation IDs of the batch's uploaded captures.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub uploaded_ids: Vec<String>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum RemoteState {
    HandedOff,
    InProgress,
    NeedsInput,
    Done,
    NeedsAttention,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub state: RemoteState,
    pub receipt: Receipt,
}

#[derive(Debug)]
pub enum Failure {
    /// The payload cannot be archived as a valid refused queue record.
    Capture(String),
    /// Intake may have succeeded. Replay the same batch, never release it to MCP.
    Unconfirmed(String),
    /// A retryable refusal, with an optional delay in seconds.
    Retry(String, Option<u64>),
    Permanent(String),
}

impl Failure {
    fn from_post(result: PostResult) -> Self {
        if let PostResult::RateLimited(after) = result {
            Self::Retry(result.message(), after)
        } else if result.is_retryable() {
            Self::Retry(result.message(), None)
        } else {
            Self::Permanent(result.message())
        }
    }
}

pub type Response<'a, T> = BoxFuture<'a, Result<T, Failure>>;

#[derive(Clone, Debug)]
pub struct Capture {
    pub id: String,
    pub revision: u64,
    pub record: Value,
    pub exclude_screenshot: bool,
    pub upload_ref: Option<String>,
}

#[derive(Debug)]
pub struct Submission {
    pub id: String,
    pub destination: Destination,
    pub project_id: String,
    pub captures: Vec<Capture>,
}

pub struct Target {
    pub project_id: String,
    /// Only a processor which verified an active interactive task can shorten the deadline.
    pub active_interactive: bool,
}

pub enum Accepted {
    Local,
    Remote(Status),
}

/// Implementations must scope all requests to the supplied destination and replay the
/// same submission id idempotently. Resolution receives no screenshot. Status reads
/// return the latest snapshot, including receipt fields populated after admission.
pub trait AnnotationProcessor: Send + Sync {
    fn id(&self) -> &'static str;
    fn health(&self, destination: &Destination) -> Result<(), Failure>;
    fn resolve_target<'a>(
        &'a self,
        destination: &'a Destination,
        project: &'a str,
        record: &'a Value,
    ) -> Response<'a, Target>;
    fn upload<'a>(&'a self, destination: &'a Destination, capture: &'a Capture) -> Response<'a, String>;
    fn submit_batch<'a>(&'a self, batch: &'a Submission) -> Response<'a, Accepted>;
    fn subscribe_status<'a>(&'a self, destination: &'a Destination, status: &'a Status) -> Response<'a, Status>;
}

#[derive(Default)]
pub struct Registry(HashMap<&'static str, Arc<dyn AnnotationProcessor>>);
impl Registry {
    pub fn builtin() -> Self {
        let mut registry = Self::default();
        registry.register(Arc::new(Local));
        registry.register(Arc::new(crate::orbit::Orbit::default()));
        registry
    }
    pub fn register(&mut self, processor: Arc<dyn AnnotationProcessor>) {
        self.0.insert(processor.id(), processor);
    }
    pub fn contains(&self, id: &str) -> bool {
        self.0.contains_key(id)
    }
    pub fn get(&self, selection: &Selection) -> Result<Arc<dyn AnnotationProcessor>, String> {
        if selection.processor_id != LOCAL && selection.destination_key.trim().is_empty() {
            return Err("Choose a processor destination.".into());
        }
        self.0
            .get(selection.processor_id.as_str())
            .cloned()
            .ok_or_else(|| "The selected processor is unavailable.".into())
    }
}

/// Local / MCP uses only the existing queue. It needs no task, status stream or upload.
pub struct Local;

impl Local {
    pub async fn post(destination: &Destination, record: &Value) -> Result<(), Failure> {
        let result = destination
            .client()?
            .post(serde_json::to_vec(record).map_err(|e| Failure::Permanent(e.to_string()))?)
            .await;
        if result.is_stored() {
            Ok(())
        } else {
            Err(Failure::from_post(result))
        }
    }

    /// The queue grants ownership only to a todo item. A local claim between create
    /// and reserve wins. Never hand off unless the server echoes our reservation.
    pub async fn reserve(destination: &Destination, id: &str) -> Result<(), Failure> {
        Self::reservation(destination, id, true).await
    }

    pub async fn unreserve(destination: &Destination, id: &str) -> Result<(), Failure> {
        Self::reservation(destination, id, false).await
    }

    async fn reservation(destination: &Destination, id: &str, reserve: bool) -> Result<(), Failure> {
        let action = if reserve { "reserve" } else { "unreserve" };
        let owner = format!("annotator:{id}");
        let mut url = destination.client()?.base;
        url.path_segments_mut().unwrap().pop_if_empty().push(action);
        let response = crate::http::short()
            .post(url)
            .json(&json!({"id":id,"reservedBy":owner}))
            .send()
            .await
            .map_err(|e| Failure::Retry(crate::annotations::describe(&e), None))?;
        let code = response.status().as_u16();
        let message = format!("Could not {action} the local annotation ({code}).");
        if code == 408 || code == 429 || code >= 500 {
            let delay = crate::annotations::retry_after(&response);
            return Err(Failure::Retry(message, delay));
        }
        if code != 200 {
            return Err(Failure::Permanent(message));
        }
        let value: Value = response.json().await.map_err(|_| Failure::Retry(message.clone(), None))?;
        let data = &value["data"];
        let expected_owner = if reserve { Value::String(owner) } else { Value::Null };
        if data["id"] != id || data["status"] != "todo" || data["reservedBy"] != expected_owner {
            return Err(Failure::Permanent(message));
        }
        Ok(())
    }
}

impl AnnotationProcessor for Local {
    fn id(&self) -> &'static str {
        LOCAL
    }
    fn health(&self, destination: &Destination) -> Result<(), Failure> {
        destination.client().map(|_| ())
    }
    fn resolve_target<'a>(&'a self, _: &'a Destination, project: &'a str, _: &'a Value) -> Response<'a, Target> {
        Box::pin(async move { Ok(Target { project_id: project.into(), active_interactive: false }) })
    }
    fn upload<'a>(&'a self, _: &'a Destination, _: &'a Capture) -> Response<'a, String> {
        Box::pin(async { Err(Failure::Permanent("The local queue stores screenshots inline.".into())) })
    }
    fn submit_batch<'a>(&'a self, batch: &'a Submission) -> Response<'a, Accepted> {
        Box::pin(async move {
            for capture in &batch.captures {
                Self::post(&batch.destination, &capture.record).await?;
            }
            Ok(Accepted::Local)
        })
    }
    fn subscribe_status<'a>(&'a self, _: &'a Destination, _: &'a Status) -> Response<'a, Status> {
        Box::pin(async { Err(Failure::Permanent("Read local status from the queue.".into())) })
    }
}
