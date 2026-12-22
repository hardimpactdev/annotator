//! One annotation per capture. Only the upload coordinates enter the journal.
use super::{code, details, gateway, id, owner, target_lookup, vm::Door, JPEG};
use crate::processor::{Capture, Destination, Failure};
use base64::Engine;
use reqwest::{Method, RequestBuilder};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub enum Hub<'a> {
    Host(&'a Destination),
    Guest(Door),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum Delivery {
    Intake,
    Upload(Owner),
    Missing(Owner),
    Accepted,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Owner {
    id: String,
    environment_id: String,
    thread_id: String,
}

impl Hub<'_> {
    fn request(&self, method: Method, path: &[&str]) -> Result<RequestBuilder, Failure> {
        match self {
            Self::Guest(door) => door.request(method, path),
            Self::Host(destination) => {
                let mut url = gateway(destination)?;
                url.path_segments_mut()
                    .map_err(|_| Failure::Permanent("Use an HTTPS Orbit Gateway URL.".into()))?
                    .pop_if_empty()
                    .extend(["api", "v1", "annotations"])
                    .extend(path);
                Ok(crate::http::short().request(method, url))
            }
        }
    }

    // Never propagate request diagnostics or arbitrary error text from the door.
    async fn send(&self, request: RequestBuilder, refused: fn(String) -> Failure) -> Result<Value, Failure> {
        let response = request
            .send()
            .await
            .map_err(|_| Failure::Retry("Cannot reach Orbit services.".into(), None))?;
        let status = response.status().as_u16();
        let delay = crate::annotations::retry_after(&response);
        let body = response.json().await.unwrap_or(Value::Null);
        match status {
            200..=299 => Ok(body),
            409 if matches!(self, Self::Guest(_)) && code(&body) == "annotations.owner_required" => Err(
                Failure::Permanent("No active Orbit task owns this VM. Start a task and capture again.".into()),
            ),
            408 | 429 | 500..=599 => Err(Failure::Retry(format!("Hub request failed ({status})."), delay)),
            _ => Err(refused(format!("Hub refused the annotation request ({status})."))),
        }
    }

    pub async fn intake(&self, capture: &Capture, expected: bool) -> Result<Delivery, Failure> {
        let record = &capture.record;
        let mut body = json!({
            "capture": {"capture_id": capture.id, "comment": record["comment"], "details": details(record)},
            "screenshot": if expected { "expected" } else { "none" },
        });
        let thread = match self {
            Self::Guest(_) => None,
            Self::Host(_) => {
                let (environment, thread) =
                    owner(record).ok_or_else(|| Failure::Permanent("The capture has no Commander thread.".into()))?;
                body["environment_id"] = json!(environment);
                body["thread_id"] = json!(thread);
                body["capture"]["environment_id"] = json!(environment);
                body["notify_owner"] = json!(true);
                Some((environment, thread))
            }
        };
        // A target gives context. Ownership does not require a project lookup.
        if let Ok(target) = target_lookup(record) {
            body["target"] = target;
        }
        let request = self
            .request(Method::POST, &[])?
            .header("Idempotency-Key", &capture.id)
            .json(&body);
        let created = self.send(request, Failure::Permanent).await?;
        if !expected {
            return Ok(Delivery::Accepted);
        }
        let data = &created["data"];
        let owner = &data["owner"];
        let field = |value: &Value| {
            id(value)
                .filter(|s| !matches!(self, Self::Guest(door) if door.contains_key(s)) && s != "." && s != "..")
                .ok_or_else(|| Failure::Retry("Hub did not return the screenshot destination.".into(), None))
        };
        // The Mac knows its capture owner. Only a guest needs Hub to assign one.
        let (environment_id, thread_id) = match thread {
            Some(pair) => pair,
            None => (field(&owner["environment_id"])?, field(&owner["thread_id"])?),
        };
        Ok(Delivery::Upload(Owner {
            id: field(&data["id"])?,
            environment_id,
            thread_id,
        }))
    }

    pub async fn upload(&self, owner: &Owner, capture: &Capture) -> Result<(), Failure> {
        let jpeg = capture.record["screenshot"]
            .as_str()
            .and_then(|v| v.strip_prefix(JPEG))
            .and_then(|v| base64::engine::general_purpose::STANDARD.decode(v).ok())
            .ok_or_else(|| Failure::Capture("Cannot decode the screenshot.".into()))?;
        let request = self
            .request(Method::PUT, &[&owner.id, "screenshot"])?
            .query(&[
                ("environment_id", &owner.environment_id),
                ("thread_id", &owner.thread_id),
            ])
            .header("Content-Type", "image/jpeg")
            .body(jpeg);
        // An image refusal can fall back to text. A missing owner fails the whole delivery.
        self.send(request, Failure::Capture).await.map(|_| ())
    }

    pub async fn missing(&self, owner: &Owner) -> Result<(), Failure> {
        let request = self.request(Method::PATCH, &[&owner.id])?.json(&json!({
            "environment_id": owner.environment_id, "thread_id": owner.thread_id, "screenshot": "missing"
        }));
        self.send(request, Failure::Permanent).await.map(|_| ())
    }
}
