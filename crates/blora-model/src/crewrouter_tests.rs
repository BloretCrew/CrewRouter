// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

#[cfg(test)]
mod tests {
    use super::super::*;
    use serde_json::Value;

    #[test]
    fn chat_body_preserves_tool_contract_and_is_streaming() {
        let request = CompletionRequest {
            model: "auto".into(),
            messages: vec![ChatMessage::text("user", "hello")],
            tools: vec![ToolDeclaration {
                name: "read_file".into(),
                description: "read".into(),
                parameters: serde_json::json!({"type":"object"}),
            }],
            cache_key: Some("session".into()),
            ..CompletionRequest::default()
        };
        let body = crate::openai::chat_completions_body_with_tools(&request, "auto");
        assert_eq!(body["model"], "auto");
        assert_eq!(body["stream"], true);
        assert_eq!(body["tools"][0]["function"]["name"], "read_file");
        assert_eq!(body["prompt_cache_key"], "session");
        let _typed: Value = body;
    }
}

#[cfg(test)]
mod oauth_tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};
    use std::thread;
    use std::time::Duration;

    use blora_crewrouter::{Connection, OAuthCredential};
    use blora_types::CancelToken;

    use crate::crewrouter::CrewRouterProvider;
    use crate::{ChatMessage, CompletionRequest, Provider};

    fn oauth(access: &str) -> OAuthCredential {
        OAuthCredential {
            client_id: "blora-agent".into(),
            access_token: access.into(),
            refresh_token: Some("refresh".into()),
            expires_at: Some(chrono::Utc::now().timestamp() + 3600),
            scope: blora_crewrouter::DEFAULT_SCOPE.into(),
            api_key_id: None,
        }
    }

    fn connection(base: &str, api_key: &str, oauth: Option<OAuthCredential>) -> Connection {
        Connection {
            base_url: base.into(),
            api_key: api_key.into(),
            key_id: None,
            oauth,
        }
    }

    fn request() -> CompletionRequest {
        CompletionRequest {
            model: "auto".into(),
            messages: vec![ChatMessage::text("user", "hello")],
            ..CompletionRequest::default()
        }
    }

    /// Serves `responses` in order, one per accepted connection, and returns
    /// the request heads each connection saw.
    fn serve(
        listener: TcpListener,
        responses: Vec<(String, String)>,
    ) -> (thread::JoinHandle<Vec<String>>, Arc<Mutex<Vec<String>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let recorder = seen.clone();
        let handle = thread::spawn(move || {
            let mut heads = Vec::new();
            for (status, body) in responses {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut buffer = Vec::new();
                let mut chunk = [0u8; 8192];
                loop {
                    match stream.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(n) => {
                            buffer.extend_from_slice(&chunk[..n]);
                            if let Some(end) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                                let head =
                                    String::from_utf8_lossy(&buffer[..end]).to_ascii_lowercase();
                                let length = head
                                    .lines()
                                    .find_map(|line| line.strip_prefix("content-length:"))
                                    .and_then(|value| value.trim().parse::<usize>().ok())
                                    .unwrap_or(0);
                                if buffer.len() >= end + 4 + length {
                                    break;
                                }
                            } else if buffer.len() > 64 * 1024 {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                let head = String::from_utf8_lossy(&buffer).to_ascii_lowercase();
                heads.push(head.clone());
                recorder.lock().unwrap().push(head);
                write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    if status.starts_with("200") {
                        "text/event-stream"
                    } else {
                        "application/json"
                    },
                    body.len(),
                    body
                )
                .unwrap();
            }
            heads
        });
        (handle, seen)
    }

    fn sse_body() -> String {
        concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"},\"finish_reason\":null}]}\n\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
            "data: [DONE]\n\n"
        )
        .to_owned()
    }

    fn write_credential(dir: &tempfile::TempDir, connection: &Connection) -> std::path::PathBuf {
        let path = dir.path().join("crewrouter.json");
        std::fs::write(&path, serde_json::to_vec(connection).unwrap()).unwrap();
        path
    }

    #[test]
    fn oauth_401_adopts_credential_refreshed_by_another_process() {
        let dir = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let path = write_credential(&dir, &connection(&base, "", Some(oauth("new-token"))));
        let (server, seen) = serve(
            listener,
            vec![
                (
                    "401 Unauthorized".into(),
                    r#"{"error":"unauthorized"}"#.into(),
                ),
                ("200 OK".into(), sse_body()),
            ],
        );
        let mut provider = CrewRouterProvider::new(connection(&base, "", Some(oauth("old-token"))));
        provider.config_path = Some(path);
        let completion = provider
            .complete(&request(), &CancelToken::new(), &mut |_| Ok(()))
            .unwrap();
        let heads = server.join().unwrap();
        assert_eq!(seen.lock().unwrap().len(), 2);
        assert!(
            heads[0].contains("authorization: bearer old-token"),
            "{}",
            heads[0]
        );
        assert!(
            heads[1].contains("authorization: bearer new-token"),
            "{}",
            heads[1]
        );
        assert_eq!(completion.text, "hi");
    }

    #[test]
    fn oauth_401_without_newer_credential_asks_to_sign_in_again() {
        let dir = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let path = write_credential(&dir, &connection(&base, "", Some(oauth("old-token"))));
        let (server, _seen) = serve(
            listener,
            vec![(
                "401 Unauthorized".into(),
                r#"{"error":"unauthorized"}"#.into(),
            )],
        );
        let mut provider = CrewRouterProvider::new(connection(&base, "", Some(oauth("old-token"))));
        provider.config_path = Some(path);
        let error = provider
            .complete(&request(), &CancelToken::new(), &mut |_| Ok(()))
            .unwrap_err();
        server.join().unwrap();
        assert!(format!("{error}").contains("重新登录"), "{error}");
    }

    #[test]
    fn api_key_connection_still_uses_the_key_as_bearer() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (server, seen) = serve(listener, vec![("200 OK".into(), sse_body())]);
        let provider = CrewRouterProvider::new(connection(&base, "sk-fixture", None));
        let completion = provider
            .complete(&request(), &CancelToken::new(), &mut |_| Ok(()))
            .unwrap();
        let heads = server.join().unwrap();
        assert!(
            heads[0].contains("authorization: bearer sk-fixture"),
            "{}",
            heads[0]
        );
        assert_eq!(seen.lock().unwrap().len(), 1);
        assert_eq!(completion.text, "hi");
    }
}
