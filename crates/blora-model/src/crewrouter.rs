// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::io::BufReader;

use blora_crewrouter::Connection;
use blora_types::{BloraError, CancelToken, Result};
use serde_json::Value;

use crate::{Completion, CompletionRequest, Provider, StreamEvent, http, openai};

/// CrewRouter's OpenAI-compatible gateway. The server-side Key queue is authoritative.
pub struct CrewRouterProvider {
    pub connection: Connection,
    /// Credential file used for OAuth refresh; defaults to the standard config
    /// path when `None`. Embedders and tests may point this elsewhere.
    pub config_path: Option<std::path::PathBuf>,
}

impl CrewRouterProvider {
    #[must_use]
    pub fn new(connection: Connection) -> Self {
        Self {
            connection,
            config_path: None,
        }
    }
}

/// CrewRouter routes an unspecified model through the Key queue.
const DEFAULT_MODEL: &str = "auto";

impl Provider for CrewRouterProvider {
    fn name(&self) -> &str {
        "crewrouter"
    }

    fn default_model(&self) -> Option<&str> {
        Some(DEFAULT_MODEL)
    }

    fn complete(
        &self,
        request: &CompletionRequest,
        cancel: &CancelToken,
        on_event: &mut dyn FnMut(StreamEvent) -> Result<()>,
    ) -> Result<Completion> {
        if cancel.is_cancelled() {
            return Err(BloraError::Cancelled);
        }
        let model = if request.model.is_empty() {
            DEFAULT_MODEL
        } else {
            request.model.as_str()
        };
        let body = openai::chat_completions_body_with_tools(request, model);
        self.send(body, cancel, on_event)
    }
}

impl CrewRouterProvider {
    fn send(
        &self,
        body: Value,
        cancel: &CancelToken,
        on_event: &mut dyn FnMut(StreamEvent) -> Result<()>,
    ) -> Result<Completion> {
        let connection = self.prepared_connection()?;
        let used_token = bearer_token(&connection).map(str::to_owned);
        match self.post(&connection, &body) {
            Ok(response) => finish(response, cancel, on_event),
            Err(error)
                if connection.oauth.is_some()
                    && matches!(error.as_ref(), ureq::Error::Status(401, _)) =>
            {
                let used = used_token.as_deref().unwrap_or_default();
                // Another Blora process may have refreshed while this request
                // was in flight; adopt its credential and retry once.
                let refreshed = match self.config_path.as_deref() {
                    Some(path) => blora_crewrouter::refresh_connection_if_stale_at(path, used),
                    None => blora_crewrouter::refresh_connection_if_stale(used),
                }
                .map_err(|error| {
                    BloraError::provider(format!("CrewRouter 刷新登录失败：{error}"))
                })?;
                let Some(refreshed) = refreshed else {
                    return Err(login_expired());
                };
                if bearer_token(&refreshed) == Some(used) {
                    return Err(login_expired());
                }
                match self.post(&refreshed, &body) {
                    Ok(response) => finish(response, cancel, on_event),
                    Err(error) => match error.as_ref() {
                        ureq::Error::Status(401, _) => Err(login_expired()),
                        _ => Err(http::map_error(*error)),
                    },
                }
            }
            Err(error) => Err(http::map_error(*error)),
        }
    }

    fn prepared_connection(&self) -> Result<Connection> {
        if self.connection.oauth.is_some() {
            blora_crewrouter::ensure_fresh(&self.connection, 60)
                .map_err(|error| BloraError::provider(format!("CrewRouter 刷新登录失败：{error}")))
        } else {
            Ok(self.connection.clone())
        }
    }

    fn post(
        &self,
        connection: &Connection,
        body: &Value,
    ) -> std::result::Result<ureq::Response, Box<ureq::Error>> {
        let url = chat_completions_url(&connection.base_url);
        let mut request = http::agent()
            .post(&url)
            .set("Content-Type", "application/json")
            .set("Accept", "text/event-stream")
            .set("x-crewrouter-client", "blora")
            .set("User-Agent", "blora-agent/0.1");
        if let Some(token) = bearer_token(connection) {
            request = request.set("Authorization", &format!("Bearer {token}"));
        }
        request.send_json(body.clone()).map_err(Box::new)
    }
}

fn finish(
    response: ureq::Response,
    cancel: &CancelToken,
    on_event: &mut dyn FnMut(StreamEvent) -> Result<()>,
) -> Result<Completion> {
    let _request_id = response
        .header("x-crewrouter-request-id")
        .map(str::to_owned);
    let _signature = response.header("x-crewrouter-signature").map(str::to_owned);
    openai::parse_sse(BufReader::new(response.into_reader()), cancel, on_event)
}

fn bearer_token(connection: &Connection) -> Option<&str> {
    connection
        .oauth
        .as_ref()
        .map(|oauth| oauth.access_token.as_str())
        .filter(|token| !token.is_empty())
        .or_else(|| (!connection.api_key.is_empty()).then_some(connection.api_key.as_str()))
}

fn login_expired() -> BloraError {
    BloraError::provider(
        "HTTP 401: CrewRouter 登录已过期或被撤销，请重新登录（blora connect login）",
    )
}

fn chat_completions_url(base_url: &str) -> String {
    let base = base_url.trim_end_matches('/');
    if base.ends_with("/v1") || base.contains("/v1/") {
        format!("{base}/chat/completions")
    } else {
        format!("{base}/v1/chat/completions")
    }
}

#[cfg(test)]
mod tests {
    use super::{Provider, chat_completions_url};

    #[test]
    fn default_model_uses_the_key_queue() {
        let provider = super::CrewRouterProvider::new(blora_crewrouter::Connection {
            base_url: "https://router.example.com".to_owned(),
            api_key: "key".to_owned(),
            key_id: None,
            oauth: None,
        });
        assert_eq!(provider.default_model(), Some("auto"));
    }

    #[test]
    fn instance_root_uses_the_versioned_gateway_path() {
        assert_eq!(
            chat_completions_url("https://router.example.com"),
            "https://router.example.com/v1/chat/completions"
        );
        assert_eq!(
            chat_completions_url("https://router.example.com/"),
            "https://router.example.com/v1/chat/completions"
        );
    }

    #[test]
    fn identifies_as_blora_to_crewrouter() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut buf = [0u8; 1024];
            loop {
                let n = stream.read(&mut buf).unwrap();
                if n == 0 {
                    break;
                }
                request.extend_from_slice(&buf[..n]);
                if request.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .unwrap();
            String::from_utf8_lossy(&request).to_ascii_lowercase()
        });

        let provider = super::CrewRouterProvider::new(blora_crewrouter::Connection {
            base_url: format!("http://{addr}"),
            api_key: "key".to_owned(),
            key_id: None,
            oauth: None,
        });
        let response = provider
            .post(
                &provider.connection,
                &serde_json::json!({"model": "auto", "messages": []}),
            )
            .unwrap();
        assert_eq!(response.status(), 200);

        let request = server.join().unwrap();
        assert!(
            request.contains("x-crewrouter-client: blora"),
            "unexpected CrewRouter client header: {request}"
        );
        assert!(!request.contains("x-crewrouter-client: dsh"), "{request}");
    }

    #[test]
    fn versioned_base_is_not_duplicated() {
        assert_eq!(
            chat_completions_url("https://router.example.com/v1"),
            "https://router.example.com/v1/chat/completions"
        );
    }
}
