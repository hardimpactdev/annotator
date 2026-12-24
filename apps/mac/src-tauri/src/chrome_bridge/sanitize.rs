//! Value checks shared by the loopback server and the host. They match
//! `apps/chrome/src/shared/sanitize.ts`, which the extension uses.
use serde_json::{json, Value};

const MAX_DOCUMENT_URL_LENGTH: usize = 1000;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub fn matches(&self, other: &Rect, tolerance: f64) -> bool {
        (self.x - other.x).abs() <= tolerance
            && (self.y - other.y).abs() <= tolerance
            && (self.width - other.width).abs() <= tolerance
            && (self.height - other.height).abs() <= tolerance
    }
}

/// An object with numeric `x`, `y`, `width` and `height`, at least 2 × 2.
pub fn usable_rect(value: &Value) -> Option<Rect> {
    let n = |key: &str| value.get(key).and_then(Value::as_f64);
    let rect = Rect {
        x: n("x")?,
        y: n("y")?,
        width: n("width")?,
        height: n("height")?,
    };
    (rect.width >= 2.0 && rect.height >= 2.0).then_some(rect)
}

/// The four rect fields of `value`, copied as sent. Call only after `usable_rect`.
pub fn rect_json(value: &Value) -> Value {
    json!({"x": value["x"], "y": value["y"], "width": value["width"], "height": value["height"]})
}

/// A JSON number with no fraction, like `Number.isInteger`.
pub fn integer(value: &Value) -> Option<f64> {
    value.as_f64().filter(|n| n.fract() == 0.0)
}

pub fn has_control(text: &str) -> bool {
    text.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
}

/// Cuts `text` to `limit` characters, ending with an ellipsis when cut.
pub fn truncate(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(limit.saturating_sub(1)).collect();
    out.push('…');
    out
}

#[derive(Clone, Debug, PartialEq)]
pub struct CleanUrl {
    pub origin: String,
    pub pathname: String,
    pub document_url: String,
}

/// Accepts only http(s) URLs. Keeps the origin and path, and drops userinfo, query and
/// fragment. The result is at most 1000 characters and never splits a percent escape.
pub fn document_url(raw: &Value) -> Option<CleanUrl> {
    let text = raw.as_str()?.trim();
    if text.is_empty() || has_control(text) {
        return None;
    }
    let url = url::Url::parse(text).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none_or(str::is_empty) {
        return None;
    }
    let origin = url.origin().ascii_serialization();
    if origin == "null" {
        return None;
    }
    let mut pathname = url.path().to_owned();
    if !pathname.starts_with('/') {
        pathname.insert(0, '/');
    }
    if pathname.contains(['?', '#', '\\']) || has_control(&pathname) {
        return None;
    }
    if origin.len() + pathname.len() > MAX_DOCUMENT_URL_LENGTH {
        let available = MAX_DOCUMENT_URL_LENGTH
            .checked_sub(origin.len())
            .filter(|n| *n >= 1)?;
        // A serialized URL path is ASCII, so byte offsets are character offsets.
        pathname.truncate(available);
        while pathname.len() > 1 && !decodes(&pathname) {
            pathname.pop();
        }
    }
    let document_url = format!("{origin}{pathname}");
    Some(CleanUrl {
        origin,
        pathname,
        document_url,
    })
}

/// Whether `decodeURIComponent` accepts `text`: complete escapes that form UTF-8.
fn decodes(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes
                .get(i + 1..i + 3)
                .filter(|h| h.iter().all(u8::is_ascii_hexdigit))
                .and_then(|h| std::str::from_utf8(h).ok());
            match hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                Some(byte) => out.push(byte),
                None => return false,
            }
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).is_ok()
}
