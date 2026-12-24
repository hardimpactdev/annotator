//! HTTP and MCP use the same record selection, validation and mutations.
use crate::annotation_store::{status, Store};
use crate::annotations::is_valid_id;
use percent_encoding::percent_decode_str;
use serde_json::{json, Value};
use std::io;

pub const SERVICE: &str = "@nckrtl/annotator";
const OWNERS: [&str; 5] = [
    "claimedAt",
    "claimedBy",
    "claimHolder",
    "reservedAt",
    "reservedBy",
];
const SERVER_FIELDS: [&str; 9] = [
    "number",
    "status",
    "createdAt",
    "revision",
    "syncError",
    "delivery",
    "completedAt",
    "summary",
    "question",
];

#[derive(Debug)]
pub struct Error(pub u16, pub Value);
type Result<T> = std::result::Result<T, Error>;

impl From<io::Error> for Error {
    fn from(_: io::Error) -> Self {
        crate::log("Could not process an annotation. Check the store files and permissions.");
        error(500, "Could not process annotation")
    }
}

pub fn error(code: u16, message: &str) -> Error {
    Error(code, json!({"error":message}))
}

fn locked(a: &Value) -> Error {
    if reserved(a) {
        Error(
            409,
            json!({"code":"annotation_reserved","error":"This annotation is reserved. The processor must unreserve it first."}),
        )
    } else {
        let state = a["status"].as_str().unwrap().replace('_', " ");
        Error(
            409,
            json!({"code":"annotation_locked","error":format!("This annotation is {state}. It can no longer be edited.")}),
        )
    }
}

pub fn identifier(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !s.trim().is_empty())
}

fn reserved(a: &Value) -> bool {
    identifier(&a["reservedBy"])
}
fn protected(a: &Value) -> bool {
    a["status"] == "in_progress" || reserved(a)
}

pub fn matches_project(a: &Value, project: Option<&Value>) -> bool {
    project.is_none_or(|p| {
        [
            &a["native"]["project"],
            &a["project"],
            &a["metadata"]["project"],
        ]
        .into_iter()
        .find(|v| !v.is_null())
            == Some(p)
    })
}

fn decode(id: &str) -> Result<String> {
    percent_decode_str(id)
        .decode_utf8()
        .ok()
        .filter(|s| is_valid_id(s))
        .map(|s| s.into_owned())
        .ok_or_else(|| error(422, "Invalid annotation id"))
}

fn find(records: Vec<Value>, id: &str) -> Result<Value> {
    records
        .into_iter()
        .find(|a| a["id"] == id)
        .ok_or_else(|| error(404, "Annotation not found"))
}

pub fn get(store: &mut Store, id: &str) -> Result<Value> {
    find(store.list()?, id)
}

fn create(store: &mut Store, mut body: Value) -> Result<(u16, Value)> {
    let id = body["id"]
        .as_str()
        .filter(|s| is_valid_id(s))
        .ok_or_else(|| error(422, "Invalid annotation id"))?
        .to_owned();
    let records = store.list()?;
    if store.deleted.contains(&id) {
        return Err(error(410, "Annotation was removed"));
    }
    let existing = records.into_iter().find(|a| a["id"] == id);
    if let Some(a) = &existing {
        if protected(a)
            && (a["comment"] != body["comment"]
                || OWNERS
                    .iter()
                    .any(|k| body.get(*k).is_some() && body.get(*k) != a.get(*k)))
        {
            return Err(locked(a));
        }
    }
    if !identifier(&body["comment"]) {
        return Err(error(422, "A comment is required"));
    }
    for field in OWNERS.into_iter().chain(SERVER_FIELDS) {
        body.as_object_mut().unwrap().remove(field);
    }
    if let Some(mut a) = existing {
        if a["comment"] == body["comment"] {
            return Ok((200, a));
        }
        if a["status"] != "todo" {
            return Err(locked(&a));
        }
        a.as_object_mut()
            .unwrap()
            .append(body.as_object_mut().unwrap());
        return Ok((200, store.commit("todo", a)?));
    }
    if store.exists(&id)? {
        return Err(error(500, "Could not process annotation"));
    }
    body["number"] = json!(store.next_number()?);
    body["createdAt"] = now();
    body["status"] = json!("todo");
    body["syncError"] = Value::Null;
    Ok((201, store.commit("todo", body)?))
}

fn now() -> Value {
    json!(chrono::Utc::now().timestamp_millis())
}

fn transition(
    store: &mut Store,
    mut a: Value,
    to: &str,
    summary: Option<&Value>,
    question: bool,
    holder: Option<&Value>,
) -> Result<Value> {
    let from = status(&a["status"]).unwrap();
    a["status"] = json!(to);
    if let Some(s) = summary {
        a["summary"] = s.clone();
    }
    let fields = a.as_object_mut().unwrap();
    match to {
        "in_progress" => {
            fields.insert("claimedAt".into(), now());
            fields.remove("claimedBy");
            if let Some(h) = holder {
                fields.insert("claimedBy".into(), h.clone());
            }
            fields.remove("completedAt");
            if fields.remove("question") == Some(json!(true)) {
                fields.remove("summary");
            }
        }
        "todo" => {
            for field in ["claimedBy", "claimedAt", "completedAt", "question"] {
                fields.remove(field);
            }
            if question {
                fields.insert("question".into(), json!(true));
            }
        }
        "done" => {
            fields.insert("completedAt".into(), now());
        }
        _ => {}
    }
    Ok(store.commit(from, a)?)
}

fn reserve(store: &mut Store, body: &Value, reserve: bool) -> Result<Value> {
    let owner = &body["reservedBy"];
    let Some(id) = body["id"]
        .as_str()
        .filter(|id| is_valid_id(id) && identifier(owner))
    else {
        return Err(error(422, "A valid id and reservedBy are required"));
    };
    let mut a = get(store, id)?;
    if a["status"] != "todo" {
        return Err(error(409, "Only todo annotations can be reserved"));
    }
    if reserved(&a) && &a["reservedBy"] != owner {
        return Err(error(409, "Reserved by another processor"));
    }
    if reserved(&a) == reserve {
        return Ok(a);
    }
    if reserve {
        a["reservedBy"] = owner.clone();
        a["reservedAt"] = now();
    } else {
        a.as_object_mut().unwrap().remove("reservedBy");
        a.as_object_mut().unwrap().remove("reservedAt");
    }
    Ok(store.commit("todo", a)?)
}

fn claim(store: &mut Store, body: &Value) -> Result<Value> {
    if body
        .get("id")
        .is_some_and(|id| !id.as_str().is_some_and(is_valid_id))
    {
        return Err(error(422, "Invalid annotation id"));
    }
    let project = body.get("project");
    if project.is_some_and(|p| !identifier(p)) {
        return Err(error(422, "Invalid project"));
    }
    let records = store.list()?;
    let a = if let Some(id) = body["id"].as_str() {
        let a = find(records, id)?;
        if reserved(&a) {
            return Err(locked(&a));
        }
        if !matches_project(&a, project) {
            return Err(error(409, "Annotation belongs to another project"));
        }
        if a["status"] != "todo" {
            return Err(error(409, "Annotation must be todo"));
        }
        a
    } else {
        let Some(a) = records.into_iter().find(|a| {
            a["status"] == "todo"
                && !reserved(a)
                && a["question"] != true
                && matches_project(a, project)
        }) else {
            return Ok(Value::Null);
        };
        a
    };
    transition(
        store,
        a,
        "in_progress",
        None,
        false,
        body.get("claimHolder"),
    )
}

fn finish(store: &mut Store, body: &Value, release: bool) -> Result<Value> {
    let question = body["question"] == true;
    if !body["id"].as_str().is_some_and(is_valid_id)
        || body.get("summary").is_some_and(|s| !s.is_string())
        || body.get("question").is_some_and(|s| !s.is_boolean())
        || (question && (!release || !identifier(&body["summary"])))
    {
        return Err(error(
            422,
            "A valid id, optional summary and question are required",
        ));
    }
    let a = get(store, body["id"].as_str().unwrap())?;
    if reserved(&a) {
        return Err(locked(&a));
    }
    if identifier(&a["claimedBy"]) && a["claimedBy"] != body["claimHolder"] && body["force"] != true
    {
        return Err(Error(
            409,
            json!({"code":"claim_holder_mismatch","error":"The claim holder does not match. Supply the original claimHolder."}),
        ));
    }
    let to = if release { "todo" } else { "done" };
    if a["status"] == to {
        return Ok(a);
    }
    if a["status"] != "in_progress" {
        return Err(error(409, "Annotation must be in progress"));
    }
    transition(store, a, to, body.get("summary"), question, None)
}

pub fn post(store: &mut Store, action: &str, body: Value) -> Result<(u16, Value)> {
    if matches!(action, "/claim" | "/complete" | "/release")
        && body.get("claimHolder").is_some_and(|v| !identifier(v))
    {
        return Err(error(422, "Invalid claimHolder"));
    }
    let a = match action {
        "" => return create(store, body),
        "/reserve" | "/unreserve" => reserve(store, &body, action == "/reserve")?,
        "/claim" => claim(store, &body)?,
        "/release" | "/complete" => finish(store, &body, action == "/release")?,
        _ => {
            let id = action
                .strip_prefix('/')
                .and_then(|s| s.strip_suffix("/status"))
                .filter(|s| !s.is_empty() && !s.contains('/'))
                .ok_or_else(|| error(404, "Not found"))?;
            let a = get(store, &decode(id)?)?;
            let to = status(&body["status"])
                .filter(|_| body.get("summary").is_none_or(Value::is_string))
                .ok_or_else(|| error(422, "Invalid status or summary"))?;
            if protected(&a) {
                return Err(locked(&a));
            }
            transition(store, a, to, body.get("summary"), false, None)?
        }
    };
    Ok((if a.is_null() { 204 } else { 200 }, a))
}

pub fn request(
    store: &mut Store,
    method: &str,
    path: &str,
    query: &str,
    origin: Option<&str>,
    body: Value,
) -> Result<(u16, Value)> {
    if !path.starts_with("/annotations") {
        if method == "GET" {
            return Err(error(404, "Annotation not found"));
        }
        if method == "DELETE" {
            return Err(error(422, "Invalid annotation id"));
        }
    }
    let action = path.strip_prefix("/annotations").unwrap_or(path);
    let param = |name: &str| {
        url::form_urlencoded::parse(query.as_bytes())
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
    };
    let data = match method {
        "GET" if action.is_empty() => {
            let mut items = store.list()?;
            if param("screenshots").as_deref() == Some("0") {
                for item in &mut items {
                    item.as_object_mut().unwrap().remove("screenshot");
                }
            }
            return Ok((
                200,
                json!({"data":items,"meta":{"service":SERVICE,"eventsUrl":"annotations/events","skillUrl":"annotations/skill",
                "removesBySite":true,"removesWebPages":true,"lastNumber":store.last_number,"deletedIds":store.deleted}}),
            ));
        }
        "GET" => {
            let id = decode(&action[1..]).map_err(|_| error(404, "Annotation not found"))?;
            get(store, &id)?
        }
        "DELETE" => {
            let id = action.strip_prefix('/').map(decode).transpose()?;
            let pathname = param("pathname");
            let site = param("origin").or_else(|| {
                if pathname.is_some() {
                    origin.map(str::to_owned)
                } else {
                    None
                }
            });
            let items = store
                .list()?
                .into_iter()
                .filter(|a| {
                    if let Some(id) = &id {
                        return a["id"] == *id;
                    }
                    if let Some(path) = &pathname {
                        if !a["native"].is_null() || a["pathname"] != *path {
                            return false;
                        }
                        if site.is_none() {
                            return !identifier(&a["url"]);
                        }
                    }
                    site.as_ref().is_none_or(|s| {
                        a["url"]
                            .as_str()
                            .and_then(|u| url::Url::parse(u).ok())
                            .is_some_and(|u| {
                                matches!(u.origin(), url::Origin::Tuple(..))
                                    && u.origin().ascii_serialization() == *s
                            })
                    })
                })
                .collect();
            json!({"removedIds":store.remove(items)?})
        }
        "POST" => {
            if !body.is_object() {
                return Err(error(422, "Expected an object"));
            }
            let (code, a) = post(store, action, body)?;
            return Ok((code, json!({"data":a})));
        }
        _ => return Err(error(405, "Method not allowed")),
    };
    Ok((200, json!({"data":data})))
}
