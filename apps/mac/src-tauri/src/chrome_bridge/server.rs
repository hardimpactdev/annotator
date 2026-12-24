//! The authenticated loopback API the Swift capture helper calls:
//! `POST /capture/activate`, `POST /capture/deactivate` and `POST /hit-test`.
use super::host::{ActiveSurface, HitResult, Host};
use super::sanitize::{self, has_control, integer, truncate, usable_rect};
use axum::{
    body::{to_bytes, Body},
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Router,
};
use serde_json::{json, Map, Value};
use std::sync::Arc;

pub const MAX_BODY_BYTES: usize = 4096;
const MAX_CAPTURE_ID_LENGTH: usize = 128;
const MAX_WINDOW_HINTS: usize = 16;

pub fn router(host: Arc<Host>) -> Router {
    Router::new().fallback(handle).with_state(host)
}

fn reply(status: u16, body: Value) -> Response {
    let mut response = (StatusCode::from_u16(status).unwrap(), body.to_string()).into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    response
}

fn error(status: u16, code: &str) -> Response {
    reply(status, json!({"error": code}))
}

fn no_content() -> Response {
    (
        StatusCode::NO_CONTENT,
        [(header::CACHE_CONTROL, "no-store")],
    )
        .into_response()
}

fn single<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

/// Compares SHA-256 digests in constant time, so timing reveals neither the token nor its length.
fn token_matches(given: &str, token: &str) -> bool {
    use ring::digest::{digest, SHA256};
    let (a, b) = (
        digest(&SHA256, given.as_bytes()),
        digest(&SHA256, token.as_bytes()),
    );
    let difference = a
        .as_ref()
        .iter()
        .zip(b.as_ref())
        .fold(0u8, |acc, (x, y)| acc | (x ^ y));
    std::hint::black_box(difference) == 0
}

async fn handle(State(host): State<Arc<Host>>, request: Request) -> Response {
    // Run to the end even if the caller disconnects, like the extension's side of the exchange.
    tokio::spawn(route(host, request))
        .await
        .unwrap_or_else(|_| error(500, "internal_error"))
}

async fn route(host: Arc<Host>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let headers = &parts.headers;
    // 1. Browsers send Origin or Sec-Fetch-*. Refuse every browser request.
    if headers.contains_key(header::ORIGIN)
        || headers
            .keys()
            .any(|name| name.as_str().starts_with("sec-fetch-"))
    {
        return error(403, "forbidden_origin");
    }
    // 2. Only the exact loopback Host, against DNS rebinding.
    if single(headers, "host") != Some(format!("127.0.0.1:{}", host.port()).as_str()) {
        return error(403, "forbidden_host");
    }
    // 3. Exact paths, no query, POST only.
    let path = parts
        .uri
        .path_and_query()
        .map(|p| p.as_str())
        .unwrap_or_default();
    if parts.uri.scheme().is_some()
        || !matches!(
            path,
            "/hit-test" | "/capture/activate" | "/capture/deactivate"
        )
    {
        return error(404, "not_found");
    }
    if parts.method != axum::http::Method::POST {
        let mut response = error(405, "method_not_allowed");
        response
            .headers_mut()
            .insert(header::ALLOW, HeaderValue::from_static("POST"));
        return response;
    }
    // 4. The session's bearer token.
    let authorized = single(headers, "authorization")
        .and_then(|value| value.strip_prefix("Bearer "))
        .is_some_and(|given| token_matches(given, &host.token));
    if !authorized {
        return error(401, "unauthorized");
    }
    // 5. A small JSON object.
    let json_type = single(headers, "content-type")
        .is_some_and(|t| t.to_ascii_lowercase().starts_with("application/json"));
    if !json_type {
        return error(415, "unsupported_media_type");
    }
    let Ok(raw) = to_bytes(Body::new(body), MAX_BODY_BYTES).await else {
        return error(413, "payload_too_large");
    };
    let text = String::from_utf8_lossy(&raw);
    let parsed = if text.trim().is_empty() {
        json!({})
    } else {
        match serde_json::from_str::<Value>(&text) {
            Ok(value) if value.is_object() => value,
            Ok(_) => return error(400, "invalid_body"),
            Err(_) => return error(400, "invalid_json"),
        }
    };
    match path {
        "/capture/activate" => activate(&host, &parsed).await,
        "/capture/deactivate" => match capture_id(&parsed) {
            Err(()) => error(400, "invalid_capture_id"),
            Ok(id) => {
                host.capture_deactivate(id);
                reply(200, json!({"active": false, "sessionId": host.session_id}))
            }
        },
        _ => hit_test(&host, &parsed).await,
    }
}

/// `Ok(None)` when absent. `Err` when present but not a short, plain string.
fn capture_id(body: &Value) -> Result<Option<String>, ()> {
    let Some(raw) = body.get("captureId") else {
        return Ok(None);
    };
    let id = raw.as_str().ok_or(())?.trim();
    if id.is_empty() || id.chars().count() > MAX_CAPTURE_ID_LENGTH || has_control(id) {
        return Err(());
    }
    Ok(Some(id.to_owned()))
}

/// Front-to-back window hints from the capture helper, with only known fields.
pub fn window_hints(raw: Option<&Value>) -> Option<Vec<Value>> {
    let Some(raw) = raw else {
        return Some(Vec::new());
    };
    let mut hints = Vec::new();
    for item in raw.as_array()?.iter().take(MAX_WINDOW_HINTS) {
        item.as_object()?;
        usable_rect(&item["frame"])?;
        let mut hint = Map::new();
        if let Some(id) = item.get("windowId") {
            integer(id).filter(|n| *n > 0.0)?;
            hint.insert("windowId".into(), id.clone());
        }
        if let Some(focused) = item.get("focused") {
            hint.insert("focused".into(), Value::Bool(focused.as_bool()?));
        }
        hint.insert("frame".into(), sanitize::rect_json(&item["frame"]));
        hints.push(Value::Object(hint));
    }
    Some(hints)
}

async fn activate(host: &Arc<Host>, body: &Value) -> Response {
    let Ok(capture) = capture_id(body) else {
        return error(400, "invalid_capture_id");
    };
    let caller = match body.get("callerPid") {
        None => None,
        Some(pid) => match integer(pid).filter(|n| *n > 0.0 && *n <= i32::MAX as f64) {
            Some(pid) => Some(pid as i32),
            None => return error(400, "invalid_caller_pid"),
        },
    };
    let Some(windows) = window_hints(body.get("windows")) else {
        return error(400, "invalid_windows");
    };
    let capture = capture.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    reply(200, host.capture_activate(capture, caller, windows).await)
}

pub struct HitQuery {
    pub screen_x: Value,
    pub screen_y: Value,
    pub local_x: Value,
    pub local_y: Value,
}

async fn hit_test(host: &Arc<Host>, body: &Value) -> Response {
    let surface_id = body["surfaceId"]
        .as_str()
        .map(str::trim)
        .unwrap_or_default();
    let or = |key: &str, fallback: &str| match body.get(key) {
        Some(Value::Null) | None => body[fallback].clone(),
        Some(value) => value.clone(),
    };
    let query = HitQuery {
        screen_x: or("screenX", "x"),
        screen_y: or("screenY", "y"),
        local_x: body["localX"].clone(),
        local_y: body["localY"].clone(),
    };
    let numbers = [
        &body["x"],
        &body["y"],
        &query.screen_x,
        &query.screen_y,
        &query.local_x,
        &query.local_y,
    ];
    if surface_id.is_empty() || !numbers.iter().all(|v| v.is_number()) {
        return error(400, "invalid_coordinates");
    }
    // 6. Only the active surface.
    let Some(before) = host.active_surface().filter(|s| s.surface_id == surface_id) else {
        return error(409, "stale_surface");
    };
    let result = host.hit_test(&query, &before).await;
    // A viewport or permission refusal often arrives together with the surface update
    // that ends the capture. Keep the specific reason.
    if let HitResult::Failed(reason) = &result {
        if matches!(reason.as_str(), "ambiguous_viewport" | "unauthorized") {
            return error(409, reason);
        }
    }
    // 7. Recheck after the round trip, so a navigation or tab switch never leaks a stale hit.
    if host.active_surface().as_ref() != Some(&before) {
        return error(409, "stale_surface");
    }
    match result {
        HitResult::Failed(reason) => match reason.as_str() {
            "timeout" => error(504, "timeout"),
            "stale" => error(409, "stale"),
            _ => no_content(),
        },
        HitResult::Hit(hit) => match sanitize_hit(&hit, &host.session_id, &before) {
            Some(hit) => reply(200, hit),
            None => error(409, "invalid_hit"),
        },
    }
}

/// Keeps only the known hit fields. Drops raw HTML, cuts long text, strips the URL to
/// origin and path, checks the web anchor and stamps this session's identity.
pub fn sanitize_hit(raw: &Value, session_id: &str, expected: &ActiveSurface) -> Option<Value> {
    let tag = raw["tag"]
        .as_str()
        .map(|t| t.trim().to_lowercase())
        .filter(|t| !t.is_empty())?;
    usable_rect(&raw["frame"])?;
    let clean = sanitize::document_url(&raw["documentUrl"])?;
    if clean.origin != expected.origin || clean.pathname != expected.pathname {
        return None;
    }
    let text = |key: &str, limit: usize| {
        raw[key]
            .as_str()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(|t| json!(truncate(t, limit)))
    };
    let mut hit = Map::new();
    hit.insert("tag".into(), json!(truncate(&tag, 60)));
    let mut add = |key: &str, value: Option<Value>| {
        if let Some(value) = value {
            hit.insert(key.into(), value);
        }
    };
    add("selector", text("selector", 300));
    add("elementPath", text("elementPath", 300));
    add("id", text("id", 120));
    let classes: Vec<Value> = raw["classes"]
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|c| !c.is_empty())
                .take(32)
                .map(|c| json!(truncate(c, 80)))
                .collect()
        })
        .unwrap_or_default();
    add(
        "classes",
        (!classes.is_empty()).then(|| Value::Array(classes)),
    );
    let visible = raw["text"]
        .as_str()
        .map(|t| t.split_whitespace().collect::<Vec<_>>().join(" "));
    add(
        "text",
        visible
            .filter(|t| !t.is_empty())
            .map(|t| json!(truncate(&t, 120))),
    );
    add("a11yId", text("a11yId", 120));
    add("documentUrl", Some(json!(clean.document_url)));
    add("webAnchor", web_anchor(&raw["webAnchor"], &clean.pathname));
    add("frame", Some(sanitize::rect_json(&raw["frame"])));
    add("frameCoordinateSpace", Some(json!("surface")));
    add("sessionId", Some(json!(session_id)));
    add("generation", Some(expected.generation.clone()));
    add(
        "documentGeneration",
        Some(expected.document_generation.clone()),
    );
    add("surfaceKind", Some(json!("browser")));
    Some(Value::Object(hit))
}

/// A `webAnchor` v1 for the expected path, or nothing.
fn web_anchor(anchor: &Value, pathname: &str) -> Option<Value> {
    anchor.as_object()?;
    let n = |v: &Value| v.as_f64();
    if anchor["version"].as_f64() != Some(1.0)
        || anchor["pathname"].as_str() != Some(pathname)
        || !pathname.starts_with('/')
    {
        return None;
    }
    let bounding = &anchor["boundingBox"];
    let sizes = ["x", "y", "width", "height"].map(|k| n(&bounding[k]));
    if !bounding.is_object()
        || sizes.iter().any(Option::is_none)
        || sizes[2]? <= 0.0
        || sizes[3]? <= 0.0
    {
        return None;
    }
    let fields = [
        "x",
        "y",
        "fx",
        "fy",
        "scrollX",
        "scrollY",
        "viewportWidth",
        "viewportHeight",
    ];
    let [x, _, fx, fy, _, _, width, height] = fields.map(|k| n(&anchor[k]));
    if fields.iter().any(|k| !anchor[*k].is_number()) {
        return None;
    }
    let (x, fx, fy, width, height) = (x?, fx?, fy?, width?, height?);
    let valid = (0.0..=100.0).contains(&x)
        && (0.0..=1.0).contains(&fx)
        && (0.0..=1.0).contains(&fy)
        && width > 0.0
        && height > 0.0
        && anchor["isFixed"].is_boolean();
    valid.then(|| anchor.clone())
}
