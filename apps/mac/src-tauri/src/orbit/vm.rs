//! Guest intake. Only the upload coordinates cross the journal boundary.
use super::{code, details, id, target_lookup, JPEG};
use crate::processor::{Capture, Failure, Selection};
use base64::Engine;
use reqwest::{Method, RequestBuilder};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;
use url::{Host, Url};

pub struct Door {
    base: String,
    key: String,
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

pub fn model_env() -> std::path::PathBuf {
    crate::settings::home().join(".config/orbit/model.env")
}

/// Use the same route at launch, on settings edits and for each capture.
pub fn select_if_configured(selection: &mut Selection, path: &Path) -> bool {
    if Door::read(path).is_none() {
        return false;
    }
    if selection.processor_id == crate::processor::LOCAL {
        selection.processor_id = super::ORBIT.into();
        selection.destination_key = super::DEFAULT_GATEWAY.into();
    }
    selection.processor_id == super::ORBIT
}

impl Door {
    pub fn read(path: &Path) -> Option<Self> {
        let file = std::fs::read_to_string(path).ok()?;
        let get = |name| {
            file.lines()
                .filter_map(|line| line.split_once('='))
                .find(|(k, _)| *k == name)
                .map(|(_, v)| v.trim().to_owned())
                .filter(|v| !v.is_empty())
        };
        Some(Self { base: get("ORBIT_SERVICES_URL")?, key: get("ORBIT_MODEL_KEY")? })
    }

    fn request(&self, method: Method, path: &[&str]) -> Result<RequestBuilder, Failure> {
        let invalid = || Failure::Permanent("Invalid Orbit services URL in model.env.".into());
        let mut url = Url::parse(&self.base).map_err(|_| invalid())?;
        let private = matches!(url.host(), Some(Host::Ipv4(ip)) if ip.is_private() || cfg!(test) && ip.is_loopback());
        if !(url.scheme() == "https" || url.scheme() == "http" && private)
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(invalid());
        }
        url.path_segments_mut()
            .map_err(|_| invalid())?
            .pop_if_empty()
            .extend(["api", "v1", "annotations"])
            .extend(path);
        Ok(crate::http::short().request(method, url).bearer_auth(&self.key))
    }

    // Never propagate request diagnostics or arbitrary error text from the door.
    async fn send(request: RequestBuilder, refused: fn(String) -> Failure) -> Result<Value, Failure> {
        let response = request.send().await.map_err(|_| Failure::Retry("Cannot reach Orbit services.".into(), None))?;
        let status = response.status().as_u16();
        let delay = crate::annotations::retry_after(&response);
        let body = response.json().await.unwrap_or(Value::Null);
        match status {
            200..=299 => Ok(body),
            409 if code(&body) == "annotations.owner_required" => {
                Err(Failure::Permanent("No active Orbit task owns this VM. Start a task and capture again.".into()))
            }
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
        // A target gives context. Hub assigns ownership even for an unknown surface.
        if let Ok(target) = target_lookup(record) {
            body["target"] = target;
        }
        let request = self.request(Method::POST, &[])?.header("Idempotency-Key", &capture.id).json(&body);
        let created = Self::send(request, Failure::Permanent).await?;
        if !expected {
            return Ok(Delivery::Accepted);
        }
        let data = &created["data"];
        let owner = &data["owner"];
        let field = |value: &Value| {
            id(value)
                .filter(|s| !s.contains(&self.key) && s != "." && s != "..")
                .ok_or_else(|| Failure::Retry("Hub did not return the screenshot destination.".into(), None))
        };
        Ok(Delivery::Upload(Owner {
            id: field(&data["id"])?,
            environment_id: field(&owner["environment_id"])?,
            thread_id: field(&owner["thread_id"])?,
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
            .query(&[("environment_id", &owner.environment_id), ("thread_id", &owner.thread_id)])
            .header("Content-Type", "image/jpeg")
            .body(jpeg);
        // An image refusal can fall back to text. A missing owner fails the whole delivery.
        Self::send(request, Failure::Capture).await.map(|_| ())
    }

    pub async fn missing(&self, owner: &Owner) -> Result<(), Failure> {
        let request = self.request(Method::PATCH, &[&owner.id])?.json(&json!({
            "environment_id": owner.environment_id, "thread_id": owner.thread_id, "screenshot": "missing"
        }));
        Self::send(request, Failure::Permanent).await.map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vm_mode_limits_http_to_private_ipv4() {
        let allowed = |base: &str| Door { base: base.into(), key: "fake".into() }.request(Method::POST, &[]).is_ok();
        for base in ["https://example.test", "http://192.168.64.1:8319", "http://10.1.2.3", "http://172.31.0.1"] {
            assert!(allowed(base));
        }
        for base in [
            "http://localhost",
            "http://example.test",
            "http://[::1]",
            "http://172.32.0.1",
            "http://169.254.1.2",
            "http://user@192.168.64.1",
            "http://192.168.64.1/?query",
            "https://example.test/#fragment",
        ] {
            assert!(!allowed(base));
        }
    }
}
