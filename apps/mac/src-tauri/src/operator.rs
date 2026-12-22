//! Operator's local dictation API (native Operator contract). See `~/apps/operator/README.md`.
//! `start` and `cancel` run one after another, so a late cancel never stops a new recording.

use crate::annotations::{error_message, status_text};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Clone, PartialEq)]
pub enum OperatorResult {
    Ok,
    /// 409: no active dictation.
    NoDictation,
    /// 422: Operator heard only silence.
    Silence,
    Failed(String),
    NotRunning,
    /// 401: missing or wrong Local API token.
    Unauthorized,
}

impl OperatorResult {
    pub fn name(&self) -> &'static str {
        match self {
            OperatorResult::Ok => "ok",
            OperatorResult::NoDictation => "noDictation",
            OperatorResult::Silence => "silence",
            OperatorResult::Failed(_) => "failed",
            OperatorResult::NotRunning => "notRunning",
            OperatorResult::Unauthorized => "unauthorized",
        }
    }
}

/// Where Operator keeps its Local API token. Its identity is `com.nckrtl.operator`.
pub fn token_file(bundle_id: &str, home: &Path) -> PathBuf {
    home.join(format!(
        "Library/Application Support/{bundle_id}/control.json"
    ))
}

pub fn read_token(file: &Path) -> Result<String, String> {
    let data = std::fs::read(file).map_err(|_| {
        format!(
            "No Operator Local API token at {}. Turn on Local API in Operator → Settings.",
            file.display()
        )
    })?;
    serde_json::from_slice::<Value>(&data)
        .ok()
        .and_then(|v| v["token"].as_str().map(String::from))
        .filter(|t| !t.is_empty())
        .ok_or_else(|| {
            format!(
                "Could not read the Operator Local API token in {}.",
                file.display()
            )
        })
}

#[derive(Clone)]
pub struct OperatorClient {
    base: url::Url,
    token: String,
    http: reqwest::Client,
}

/// One answer: the result, and Operator's state when it answered `/status` with 200.
#[derive(Debug, Clone, PartialEq)]
pub struct Answer {
    pub result: OperatorResult,
    pub status: Option<String>,
    pub cancelled_at: Option<f64>,
}

impl Answer {
    pub fn json(&self) -> Value {
        let message = match &self.result {
            OperatorResult::Failed(detail) => Some(detail.clone()),
            _ => None,
        };
        json!({"result": self.result.name(), "message": message,
            "status": self.status, "cancelledAt": self.cancelled_at})
    }
}

#[derive(Debug)]
pub enum SessionError {
    /// The connection ended without confirming whether Operator applied the request.
    Unconfirmed(&'static str),
    Failed(String),
}

impl SessionError {
    fn transport(error: reqwest::Error) -> Self {
        Self::Unconfirmed(if error.is_timeout() {
            "Operator timed out."
        } else {
            "The connection to Operator failed."
        })
    }

    pub fn unconfirmed(&self) -> bool {
        matches!(self, Self::Unconfirmed(_))
    }

    pub fn message(self) -> String {
        match self {
            Self::Unconfirmed(message) => message.into(),
            Self::Failed(message) => message,
        }
    }
}

impl OperatorClient {
    pub fn local() -> Result<Self, String> {
        let base = crate::settings::Settings::default()
            .operator()
            .ok_or("Invalid Operator URL.")?;
        let token = read_token(&token_file(
            crate::settings::OPERATOR,
            &crate::settings::home(),
        ))?;
        Ok(Self::new(base, token))
    }
    #[cfg(test)]
    pub fn fixture(base: url::Url) -> Self {
        Self::new(base, "t".into())
    }

    fn new(base: url::Url, token: String) -> OperatorClient {
        OperatorClient {
            base,
            token,
            http: crate::http::operator(),
        }
    }

    fn url(&self, path: &str) -> url::Url {
        let mut url = self.base.clone();
        if let Ok(mut segments) = url.path_segments_mut() {
            segments.pop_if_empty().extend(path.split('/'));
        }
        url
    }

    async fn send(&self, request: reqwest::RequestBuilder) -> (OperatorResult, Option<Vec<u8>>) {
        let response = match request.header("X-Operator-Token", &self.token).send().await {
            Ok(response) => response,
            Err(_) => return (OperatorResult::NotRunning, None),
        };
        let status = response.status().as_u16();
        let data = match response.bytes().await {
            Ok(data) => data.to_vec(),
            Err(_) => {
                return (
                    OperatorResult::Failed("Operator dropped the response.".into()),
                    None,
                )
            }
        };
        let result = match status {
            200 | 202 => OperatorResult::Ok,
            409 => OperatorResult::NoDictation,
            422 => OperatorResult::Silence,
            401 => OperatorResult::Unauthorized,
            _ => {
                let detail = error_message(&data).unwrap_or_else(|| status_text(status));
                OperatorResult::Failed(format!("{status} {detail}"))
            }
        };
        (result, Some(data).filter(|_| status == 200))
    }

    /// Ok when Operator answers and accepts the token, with its state: `loading`, `arming`,
    /// `recording`, `transcribing`, `ready`, or an error.
    pub async fn status(&self) -> Answer {
        let (result, data) = self
            .send(
                self.http
                    .get(self.url("status"))
                    .timeout(Duration::from_secs(2)),
            )
            .await;
        let state = data.and_then(|d| serde_json::from_slice::<Value>(&d).ok());
        let result = if result == OperatorResult::Ok {
            match state.as_ref() {
                Some(s) if s["error"].as_str().is_some_and(|e| !e.is_empty()) => {
                    OperatorResult::Failed(
                        "Operator could not record or transcribe. Check Operator and try again."
                            .into(),
                    )
                }
                Some(s) if s["status"].as_str().is_some() => result,
                _ => OperatorResult::Failed("Operator sent an invalid status.".into()),
            }
        } else {
            result
        };
        Answer {
            result,
            status: state
                .as_ref()
                .and_then(|s| s["status"].as_str().map(String::from)),
            cancelled_at: state.as_ref().and_then(|s| s["cancelledAt"].as_f64()),
        }
    }

    async fn post(
        &self,
        action: &str,
        session: &str,
        seconds: u64,
    ) -> Result<String, SessionError> {
        let response = self
            .http
            .post(self.url(&format!("dictate/{action}")))
            .header("X-Operator-Token", &self.token)
            .json(&json!({"session":session}))
            .timeout(Duration::from_secs(seconds))
            .send()
            .await
            .map_err(SessionError::transport)?;
        let code = response.status().as_u16();
        match (action, code) {
            ("cancel", 200 | 202 | 404) | ("start", 200 | 202) => Ok(String::new()),
            ("wait" | "stop", 422) => Ok(String::new()),
            ("wait" | "stop", 200) => {
                let bytes = response.bytes().await.map_err(SessionError::transport)?;
                let body: Value = serde_json::from_slice(&bytes)
                    .map_err(|_| SessionError::Failed("Invalid Operator reply.".into()))?;
                if body["session"] != session || body["status"] != "complete" {
                    return Err(SessionError::Failed("Invalid Operator transcript.".into()));
                }
                body["text"]
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| SessionError::Failed("Missing Operator transcript.".into()))
            }
            _ => Err(SessionError::Failed(format!(
                "Operator could not {action} dictation ({code})."
            ))),
        }
    }

    pub async fn start(&self, id: &str) -> Result<(), SessionError> {
        self.post("start", id, 5).await.map(|_| ())
    }
    pub async fn cancel(&self, id: &str) {
        let _ = self.post("cancel", id, 3).await;
    }
    pub async fn finish(&self, id: &str, detached: bool) -> Result<String, SessionError> {
        self.post(if detached { "wait" } else { "stop" }, id, 125)
            .await
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{closed_url, serve, temp_dir, Reply};

    fn client(base: url::Url) -> OperatorClient {
        OperatorClient::new(base, "t".into())
    }

    #[tokio::test]
    async fn status_errors_and_malformed_responses_are_failures() {
        for body in [
            r#"{"status":"ready","error":"Speech worker stopped"}"#,
            "{}",
            "not json",
        ] {
            let server = serve(vec![Reply::new(200, body)]);
            assert!(matches!(
                client(server.url("")).status().await.result,
                OperatorResult::Failed(_)
            ));
        }
    }

    #[tokio::test]
    async fn continuous_dictation_caller_session_wire_contract() {
        let done = Reply::new(
            200,
            r#"{"status":"complete","session":"a-2","text":"Hello"}"#,
        );
        let server = serve(vec![
            Reply::new(202, ""),
            done.clone(),
            done,
            Reply::new(404, ""),
            Reply::new(
                200,
                r#"{"status":"complete","session":"other","text":"wrong"}"#,
            ),
        ]);
        let api = client(server.url(""));
        api.start("a-2").await.unwrap();
        assert_eq!(api.finish("a-2", false).await.unwrap(), "Hello");
        assert_eq!(api.finish("a-2", true).await.unwrap(), "Hello");
        api.cancel("a-2").await;
        assert!(api.finish("a-2", true).await.is_err());
        assert_eq!(
            server.paths(),
            [
                "/dictate/start",
                "/dictate/stop",
                "/dictate/wait",
                "/dictate/cancel",
                "/dictate/wait"
            ]
        );
        for i in 0..5 {
            let req = server.request(i);
            assert_eq!(req.method, "POST");
            assert_eq!(req.header("x-operator-token"), Some("t"));
            assert_eq!(
                serde_json::from_slice::<Value>(&req.body).unwrap(),
                json!({"session":"a-2"})
            );
        }
        let target = serve(vec![]);
        let redirect = serve(vec![
            Reply::new(307, "").header("Location", target.url("/").as_str())
        ]);
        assert!(client(redirect.url("")).start("a").await.is_err());
        assert!(target.paths().is_empty());
    }
    #[tokio::test]
    async fn state_and_cancellation() {
        let server = serve(vec![Reply::new(
            200,
            r#"{"status":"ready","cancelledAt":1791400000000}"#,
        )]);
        let answer = client(server.url("")).status().await;
        assert_eq!(answer.result, OperatorResult::Ok);
        assert_eq!(answer.status.as_deref(), Some("ready"));
        assert_eq!(answer.cancelled_at, Some(1791400000000.0));
        assert_eq!(server.request(0).header("x-operator-token"), Some("t"));
        assert_eq!(client(closed_url("")).status().await.status, None);
    }

    #[test]
    fn reads_the_token() {
        let home = temp_dir("operator");
        let file = token_file("com.nckrtl.operator", &home);
        assert_eq!(
            read_token(&file).unwrap_err(),
            format!(
                "No Operator Local API token at {}. Turn on Local API in Operator → Settings.",
                file.display()
            )
        );
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, r#"{"enabled":true,"token":"abc"}"#).unwrap();
        assert_eq!(read_token(&file).unwrap(), "abc");
    }
}
