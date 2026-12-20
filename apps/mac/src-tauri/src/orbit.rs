//! Optional Orbit processor. Orbit Gateway authenticates this Mac by its WireGuard identity,
//! so no token or Keychain item exists. The destination key holds only the Gateway URL.
use crate::processor::*;
use base64::Engine;
use serde_json::{json, Value};

pub const ORBIT: &str = "orbit";
pub const DEFAULT_GATEWAY: &str = "https://gateway.orbit";
/// Hub's limit for the batch text.
pub const MAX_ANNOTATIONS: usize = 12_000;
const JPEG: &str = "data:image/jpeg;base64,";
/// Bundle IDs whose captures are web pages. A browser capture without a usable origin
/// must not fall back to the browser app itself.
const BROWSERS: [&str; 12] = [
    "com.google.Chrome",
    "com.google.Chrome.beta",
    "com.google.Chrome.dev",
    "com.google.Chrome.canary",
    "org.chromium.Chromium",
    "com.apple.Safari",
    "com.apple.SafariTechnologyPreview",
    "org.mozilla.firefox",
    "com.microsoft.edgemac",
    "com.brave.Browser",
    "company.thebrowser.Browser",
    "com.vivaldi.Vivaldi",
];

pub struct Orbit;

/// The Gateway base URL: HTTPS, or plain HTTP only on loopback for tests.
pub fn gateway(destination: &Destination) -> Result<url::Url, Failure> {
    let invalid = || Failure::Permanent("Use an HTTPS Orbit Gateway URL.".into());
    let url = url::Url::parse(destination.selection.destination_key.trim()).map_err(|_| invalid())?;
    let loopback = match url.host() {
        Some(url::Host::Domain(host)) => host.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => return Err(invalid()),
    };
    let secure = url.scheme() == "https" || url.scheme() == "http" && loopback;
    if !secure || !url.username().is_empty() || url.password().is_some() || url.query().is_some() {
        return Err(invalid());
    }
    Ok(url)
}

fn endpoint(destination: &Destination, path: &str) -> Result<url::Url, Failure> {
    let base = gateway(destination)?;
    url::Url::parse(&format!("{}{path}", base.as_str().trim_end_matches('/')))
        .map_err(|_| Failure::Permanent("Use an HTTPS Orbit Gateway URL.".into()))
}

fn text<'a>(value: &'a Value) -> Option<&'a str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty())
}

/// The Commander thread that owns a capture, when both halves are present.
pub fn owner(record: &Value) -> Option<(String, String)> {
    let surface = &record["native"]["surface"];
    Some((text(&surface["environmentId"])?.to_owned(), text(&surface["threadId"])?.to_owned()))
}

/// `https://<host>` for a page URL on a named host with no port. Anything else is not an origin.
fn origin(page: &str) -> Option<String> {
    let url = url::Url::parse(page).ok()?;
    if url.scheme() != "https" || url.port().is_some() || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let Some(url::Host::Domain(host)) = url.host() else { return None };
    // The url crate lowercases names, but keep the rule explicit. A bracketed or
    // numeric host is an IP literal.
    let host = host.to_ascii_lowercase();
    if host.is_empty() || host.parse::<std::net::IpAddr>().is_ok() {
        return None;
    }
    Some(format!("https://{host}"))
}

/// Capture-to-Hub target lookup, in strict precedence order. The page path never leaves the Mac.
pub fn target_lookup(record: &Value) -> Result<Value, Failure> {
    let native = &record["native"];
    let surface = &native["surface"];
    if let Some(panel) = text(&surface["panelId"]) {
        return Ok(json!({"surface":"conn_panel","panel_id":panel}));
    }
    let page = [&record["url"], &native["webUrl"]]
        .into_iter()
        .filter_map(text)
        .find(|url| url.starts_with("https://") || url.starts_with("http://"));
    if let Some(origin) = page.and_then(origin) {
        let commander = text(&surface["surfaceKind"]) == Some("browser") && owner(record).is_some();
        let surface = if commander { "commander_browser" } else { "chrome" };
        return Ok(json!({"surface":surface,"origin":origin}));
    }
    if let Some(bundle) = text(&native["app"]["bundleId"]).filter(|b| !BROWSERS.contains(b)) {
        return Ok(json!({"surface":"native_app","app_bundle_id":bundle}));
    }
    Err(Failure::Permanent("Orbit cannot tell which project this capture belongs to.".into()))
}

/// The capture fields Hub may read. Never the screenshot, the full record or local paths.
fn details(record: &Value) -> Value {
    let native = &record["native"];
    let mut details = serde_json::Map::new();
    for (key, value) in [
        ("element", &record["element"]),
        ("element_path", &record["elementPath"]),
        ("url", &record["url"]),
        ("pathname", &record["pathname"]),
        ("bounding_box", &record["boundingBox"]),
        ("screen_size", &record["screenSize"]),
        ("mode", &native["mode"]),
        ("app_name", &native["app"]["name"]),
        ("app_bundle_id", &native["app"]["bundleId"]),
    ] {
        if !value.is_null() {
            details.insert(key.into(), value.clone());
        }
    }
    Value::Object(details)
}

/// One string or number field as text.
fn id(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if !s.trim().is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn code(body: &Value) -> String {
    let error = &body["error"];
    text(&error["code"]).or_else(|| text(error)).or_else(|| text(&body["code"])).unwrap_or_default().to_owned()
}

/// Failures before Hub admits anything: retry on rate limits, server errors and the network.
async fn send(request: reqwest::RequestBuilder, what: &str) -> Result<Value, Failure> {
    let response =
        request.send().await.map_err(|e| Failure::Retry(format!("{what}: {}", crate::annotations::describe(&e)), None))?;
    let status = response.status().as_u16();
    let delay = crate::annotations::retry_after(&response);
    let body: Value = response.json().await.unwrap_or(Value::Null);
    match status {
        200..=299 => Ok(body),
        408 | 429 | 500..=599 => Err(Failure::Retry(format!("{what} failed ({status})."), delay)),
        _ => {
            let code = code(&body);
            let reason = if code.is_empty() { String::new() } else { format!(": {code}") };
            Err(Failure::Permanent(format!("{what} was refused ({status}{reason}).")))
        }
    }
}

pub fn state(status: &str, needs_attention: bool) -> Option<RemoteState> {
    if needs_attention {
        return Some(RemoteState::NeedsAttention);
    }
    Some(match status {
        "failed" => RemoteState::NeedsAttention,
        "backlog" | "todo" => RemoteState::HandedOff,
        "running" | "reviewing" | "waiting_for_review" => RemoteState::InProgress,
        "completed" | "cancelled" => RemoteState::Done,
        _ => return None,
    })
}

fn optional(task: &Value, key: &str) -> Option<String> {
    text(&task[key]).map(str::to_owned)
}

/// The latest task snapshot. Fields Hub leaves out keep their previous value.
fn status(task: &Value, previous: Option<&Receipt>) -> Result<Status, Failure> {
    let task_id = id(&task["task_id"])
        .or_else(|| id(&task["id"]))
        .or_else(|| previous.map(|r| r.task_id.clone()))
        .ok_or_else(|| Failure::Permanent("Orbit returned no task.".into()))?;
    let name = task["status"].as_str().unwrap_or("todo");
    let state = state(name, task["needs_attention"] == true)
        .ok_or_else(|| Failure::Retry(format!("Orbit reported an unknown task status {name:?}."), None))?;
    let keep = |key: &str, old: Option<&Option<String>>| optional(task, key).or_else(|| old.cloned().flatten());
    Ok(Status {
        state,
        receipt: Receipt {
            task_id,
            instance_id: keep("instance_id", previous.map(|r| &r.instance_id)),
            instance_url: keep("instance_url", previous.map(|r| &r.instance_url)),
            environment_id: keep("environment_id", previous.map(|r| &r.environment_id)),
            thread_id: keep("thread_id", previous.map(|r| &r.thread_id)),
        },
    })
}

/// The task text for Hub, cut on a character boundary to the batch limit.
pub fn annotations(captures: &[Capture]) -> String {
    let mut text = String::new();
    for (index, capture) in captures.iter().enumerate() {
        let record = &capture.record;
        let mut entry = format!("{}. {}\n", index + 1, record["comment"].as_str().unwrap_or_default().trim());
        for (label, value) in [
            ("App", &record["native"]["app"]["name"]),
            ("Window", &record["pathname"]),
            ("URL", &record["url"]),
            ("Element", &record["element"]),
            ("Path", &record["elementPath"]),
        ] {
            if let Some(value) = self::text(value) {
                entry.push_str(&format!("   {label}: {value}\n"));
            }
        }
        if let Some(reference) = capture.upload_ref.as_deref().filter(|r| !r.is_empty()) {
            entry.push_str(&format!("   Hub annotation: {reference}\n"));
        }
        if index > 0 {
            text.push('\n');
        }
        text.push_str(&entry);
    }
    let text = text.trim_end();
    if text.chars().count() <= MAX_ANNOTATIONS {
        return text.to_owned();
    }
    let mut cut: String = text.chars().take(MAX_ANNOTATIONS - 1).collect();
    cut.push('…');
    cut
}

impl AnnotationProcessor for Orbit {
    fn id(&self) -> &'static str {
        ORBIT
    }

    fn health(&self, destination: &Destination) -> Result<(), Failure> {
        gateway(destination).map(|_| ())
    }

    fn resolve_target<'a>(&'a self, destination: &'a Destination, _: &'a str, record: &'a Value) -> Response<'a, Target> {
        Box::pin(async move {
            let url = endpoint(destination, "/api/v1/annotations/resolve-target")?;
            let target = target_lookup(record)?;
            let body = send(crate::http::short().post(url).json(&target), "Target resolution").await?;
            let data = &body["data"];
            match data["outcome"].as_str() {
                Some("resolved") => {
                    let project = data["target"]["project_id"]
                        .as_u64()
                        .ok_or_else(|| Failure::Permanent("Orbit returned no project.".into()))?;
                    Ok(Target { project_id: project.to_string(), active_interactive: false })
                }
                Some(outcome @ ("unresolved" | "ambiguous" | "stale" | "unauthorized")) => {
                    Err(Failure::Permanent(format!("Orbit could not choose a project ({outcome}).")))
                }
                _ => Err(Failure::Permanent("Orbit returned an unknown target outcome.".into())),
            }
        })
    }

    fn upload<'a>(&'a self, destination: &'a Destination, capture: &'a Capture) -> Response<'a, String> {
        Box::pin(async move {
            let record = &capture.record;
            // 8F-1 limit: captures outside a Commander thread go to Hub as text only.
            let Some((environment, thread)) = owner(record) else { return Ok(String::new()) };
            if capture.exclude_screenshot {
                return Ok(String::new());
            }
            let Some(encoded) = record["screenshot"].as_str() else { return Ok(String::new()) };
            let jpeg = encoded
                .strip_prefix(JPEG)
                .and_then(|data| base64::engine::general_purpose::STANDARD.decode(data).ok())
                .ok_or_else(|| Failure::Permanent("The screenshot is not a JPEG data URL.".into()))?;
            let target = target_lookup(record)?;
            let create = endpoint(destination, "/api/v1/annotations")?;
            let body = json!({
                "environment_id": environment,
                "thread_id": thread,
                "capture": {
                    "environment_id": environment,
                    "capture_id": capture.id,
                    "comment": record["comment"],
                    "details": details(record),
                },
                "target": target,
            });
            let request = crate::http::short().post(create).header("Idempotency-Key", &capture.id).json(&body);
            let created = send(request, "Hub annotation").await?;
            // Hub returns the new annotation as `data.id`, a positive integer.
            let hub = id(&created["data"]["id"])
                .ok_or_else(|| Failure::Permanent("Hub returned no annotation ID.".into()))?;
            let mut put = gateway(destination)?;
            put.path_segments_mut()
                .map_err(|_| Failure::Permanent("Use an HTTPS Orbit Gateway URL.".into()))?
                .pop_if_empty()
                .extend(["api", "v1", "annotations", &hub, "screenshot"]);
            // Hub checks the thread owner on the screenshot PUT too.
            put.query_pairs_mut().append_pair("environment_id", &environment).append_pair("thread_id", &thread);
            let request = crate::http::short().put(put).header("Content-Type", "image/jpeg").body(jpeg);
            send(request, "Screenshot upload").await?;
            Ok(hub)
        })
    }

    fn submit_batch<'a>(&'a self, batch: &'a Submission) -> Response<'a, Accepted> {
        Box::pin(async move {
            let url = endpoint(&batch.destination, "/api/v1/tasks/annotator-batches")?;
            let project: u64 =
                batch.project_id.parse().map_err(|_| Failure::Permanent("The Orbit project ID is invalid.".into()))?;
            let owners: Vec<_> = batch.captures.iter().map(|c| owner(&c.record)).collect();
            let thread = match owners.first() {
                Some(Some(first)) if owners.iter().all(|o| o.as_ref() == Some(first)) => Some(first.clone()),
                _ => None,
            };
            let mut body = json!({
                "project_id": project,
                "batch_id": batch.id,
                "entry": if thread.is_some() { "thread" } else { "annotator" },
                "annotations": annotations(&batch.captures),
            });
            if let Some((environment, thread)) = thread {
                body["source_environment_id"] = json!(environment);
                body["source_thread_id"] = json!(thread);
            }
            let request = crate::http::short().post(url).header("Idempotency-Key", &batch.id).json(&body);
            // Hub may have admitted the batch when the reply is lost or a server error
            // follows. Replay the same batch id; never treat it as refused.
            let response = request
                .send()
                .await
                .map_err(|e| Failure::Unconfirmed(format!("Orbit did not confirm the batch: {}", crate::annotations::describe(&e))))?;
            let code = response.status().as_u16();
            let delay = crate::annotations::retry_after(&response);
            let reply: Value = response.json().await.unwrap_or(Value::Null);
            match code {
                200..=299 => status(&reply["data"], None).map(Accepted::Remote).map_err(|e| match e {
                    Failure::Retry(message, _) => Failure::Unconfirmed(message),
                    other => other,
                }),
                429 => Err(Failure::Retry(format!("Orbit is rate limiting batches ({code})."), delay)),
                408 | 500..=599 => Err(Failure::Unconfirmed(format!("Orbit did not confirm the batch ({code})."))),
                _ => {
                    let reason = self::code(&reply);
                    let reason = if reason.is_empty() { String::new() } else { format!(": {reason}") };
                    Err(Failure::Permanent(format!("Orbit refused the batch ({code}{reason}).")))
                }
            }
        })
    }

    fn subscribe_status<'a>(&'a self, destination: &'a Destination, previous: &'a Status) -> Response<'a, Status> {
        Box::pin(async move {
            let mut url = gateway(destination)?;
            url.path_segments_mut()
                .map_err(|_| Failure::Permanent("Use an HTTPS Orbit Gateway URL.".into()))?
                .pop_if_empty()
                .extend(["api", "v1", "tasks", &previous.receipt.task_id]);
            let body = send(crate::http::short().get(url), "Task status").await?;
            status(&body["data"], Some(&previous.receipt))
        })
    }
}

#[cfg(test)]
mod tests;
