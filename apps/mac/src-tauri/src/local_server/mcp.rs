//! Stateless Streamable HTTP. A session ID is a claim holder, never a credential.
use super::api;
use crate::annotation_store::Store;
use crate::annotations::is_valid_id;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};
use std::sync::LazyLock;

const VERSIONS: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

static TOOLS: LazyLock<Vec<Value>> = LazyLock::new(|| {
    let string = json!({"type":"string","pattern":"\\S"});
    let id = json!({"type":"string","pattern":"^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$"});
    let mut holder = string.clone();
    holder["description"] =
        json!("Defaults to this MCP session. Reuse an explicit holder on subsequent calls.");
    let mut project = string.clone();
    project["description"] = json!(
        "Exact project name from native.project, project or metadata.project, in that order."
    );
    let flag = json!({"type":"boolean","default":false});
    let tool = |name: &str, description: &str, properties: Value, required: &[&str]| json!({"name":name,"description":description,"inputSchema":{"type":"object","properties":properties,"required":required,"additionalProperties":false}});
    vec![
        tool(
            "annotations_list",
            "List annotations in queue order.",
            json!({
            "status":{"type":"string","enum":["todo","in_progress","done","cancelled"]},
            "project":project,"includeScreenshots":flag}),
            &[],
        ),
        tool(
            "annotations_get",
            "Read one annotation.",
            json!({"id":id,"includeScreenshot":flag}),
            &["id"],
        ),
        tool(
            "annotations_claim",
            "Claim by ID or take the oldest eligible todo. Returns null when empty.",
            json!({"id":id,"project":project,"holder":holder}),
            &[],
        ),
        tool(
            "annotations_complete",
            "Finish a claim and record the result.",
            json!({"id":id,"summary":string,"holder":holder}),
            &["id", "summary"],
        ),
        tool(
            "annotations_release",
            "Return a claim to todo. Set question to pause automatic claims until answered.",
            json!({"id":id,"summary":string,"question":flag,"holder":holder}),
            &["id", "summary"],
        ),
    ]
});

fn valid(schema: &Value, args: &Value) -> bool {
    let Some(fields) = args.as_object() else {
        return false;
    };
    schema["required"]
        .as_array()
        .unwrap()
        .iter()
        .all(|k| fields.contains_key(k.as_str().unwrap()))
        && fields.iter().all(|(key, value)| {
            let rule = &schema["properties"][key];
            if rule["type"] == "boolean" {
                return value.is_boolean();
            }
            if rule["type"] != "string" || !api::identifier(value) {
                return false;
            }
            if key == "id" {
                return is_valid_id(value.as_str().unwrap());
            }
            rule["enum"]
                .as_array()
                .is_none_or(|options| options.contains(value))
        })
}

fn strip_images(data: &mut Value) {
    match data {
        Value::Array(items) => items.iter_mut().for_each(strip_images),
        Value::Object(fields) => {
            fields.remove("screenshot");
            fields.values_mut().for_each(strip_images);
        }
        _ => {}
    }
}

fn call(
    store: &mut Store,
    name: &str,
    mut args: Value,
    session: Option<&str>,
) -> Result<Value, api::Error> {
    match name {
        "annotations_list" => Ok(Value::Array(
            store
                .list()?
                .into_iter()
                .filter(|a| {
                    args.get("status").is_none_or(|s| s == &a["status"])
                        && api::matches_project(a, args.get("project"))
                })
                .collect(),
        )),
        "annotations_get" => api::get(store, args["id"].as_str().unwrap()),
        _ => {
            let holder = args
                .as_object_mut()
                .unwrap()
                .remove("holder")
                .or_else(|| session.map(Value::from))
                .ok_or_else(|| api::error(400, "Send an Mcp-Session-Id or a holder."))?;
            args["claimHolder"] = holder;
            api::post(store, &format!("/{}", &name["annotations_".len()..]), args)
                .map(|(_, data)| data)
        }
    }
}

fn error(code: i32, message: &str) -> Value {
    json!({"error":{"code":code,"message":message}})
}

fn invoke(store: &mut Store, params: &Value, session: Option<&str>) -> Value {
    let args = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let Some(tool) = TOOLS
        .iter()
        .find(|t| t["name"] == params["name"] && valid(&t["inputSchema"], &args))
    else {
        return error(-32602, "Unknown tool or invalid tool arguments");
    };
    let include = args["includeScreenshot"] == true || args["includeScreenshots"] == true;
    match call(store, tool["name"].as_str().unwrap(), args, session) {
        Ok(mut data) => {
            if !include {
                strip_images(&mut data);
            }
            json!({"result":{"content":[{"type":"text","text":data.to_string()}]}})
        }
        Err(api::Error(code, body)) => {
            let text = format!("HTTP {code}: {}", body["error"].as_str().unwrap());
            json!({"result":{"isError":true,"content":[{"type":"text","text":text}]}})
        }
    }
}

fn reply(id: &Value, mut body: Value) -> Response {
    body["jsonrpc"] = json!("2.0");
    body["id"] = id.clone();
    Json(body).into_response()
}

pub fn dispatch(store: &mut Store, raw: &[u8], session: Option<&str>) -> Response {
    let Ok(message) = serde_json::from_slice::<Value>(raw) else {
        return reply(&Value::Null, error(-32700, "Parse error"));
    };
    if message["jsonrpc"] != "2.0"
        || !message["method"].is_string()
        || message
            .get("id")
            .is_some_and(|id| !id.is_string() && !id.is_i64() && !id.is_u64())
    {
        return reply(&Value::Null, error(-32600, "Invalid Request"));
    }
    let Some(id) = message.get("id") else {
        return StatusCode::ACCEPTED.into_response();
    };
    let params = &message["params"];
    let result = match message["method"].as_str().unwrap() {
        "initialize" => {
            let version = params["protocolVersion"]
                .as_str()
                .filter(|v| VERSIONS.contains(v))
                .unwrap_or(VERSIONS[0]);
            let mut response = reply(
                id,
                json!({"result":{
                    "protocolVersion":version,"capabilities":{"tools":{}},
                    "serverInfo":{"name":"annotator-mcp","version":env!("CARGO_PKG_VERSION")}
                }}),
            );
            response.headers_mut().insert(
                "mcp-session-id",
                format!("mcp-{}", uuid::Uuid::new_v4()).parse().unwrap(),
            );
            return response;
        }
        "ping" => json!({"result":{}}),
        "tools/list" => json!({"result":{"tools":*TOOLS}}),
        "tools/call" => invoke(store, params, session),
        _ => error(-32601, "Method not found"),
    };
    reply(id, result)
}
