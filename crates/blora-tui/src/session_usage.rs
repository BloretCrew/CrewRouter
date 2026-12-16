// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session-scoped token usage queries shared by local and daemon TUI backends.

use blora_storage::UsageTotals;
use blora_types::SessionId;

pub trait SessionUsageBackend {
    fn session_usage(&self, session_id: &SessionId) -> Result<UsageTotals, String>;
}

pub fn format_session_usage<B: SessionUsageBackend + ?Sized>(
    backend: &B,
    session_id: &SessionId,
) -> Result<String, String> {
    backend.session_usage(session_id).map(|totals| {
        format!(
            "in={} out={} cached={}",
            totals.input_tokens, totals.output_tokens, totals.cached_tokens
        )
    })
}

impl SessionUsageBackend for blora_runtime::Runtime {
    fn session_usage(&self, session_id: &SessionId) -> Result<UsageTotals, String> {
        blora_runtime::Runtime::usage(self, Some(session_id)).map_err(|error| error.to_string())
    }
}

impl SessionUsageBackend for crate::daemon_client::DaemonClient {
    fn session_usage(&self, session_id: &SessionId) -> Result<UsageTotals, String> {
        crate::daemon_client::DaemonClient::usage(self, Some(session_id.as_str()))
            .map(|totals| UsageTotals {
                input_tokens: totals.input_tokens,
                output_tokens: totals.output_tokens,
                cached_tokens: totals.cached_tokens,
            })
            .map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use blora_events::{KnownPayload, RunCreated, UsageRecorded};
    use blora_storage::{CreateSession, SqliteStore};
    use blora_types::{Mode, RunId};

    struct FakeUsageBackend {
        expected: SessionId,
    }

    impl SessionUsageBackend for FakeUsageBackend {
        fn session_usage(&self, session_id: &SessionId) -> Result<UsageTotals, String> {
            if session_id != &self.expected {
                return Err("wrong session routed to usage backend".to_owned());
            }
            Ok(UsageTotals {
                input_tokens: 11,
                output_tokens: 7,
                cached_tokens: 3,
            })
        }
    }

    #[test]
    fn slash_usage_formatter_preserves_selected_session_and_output_shape() {
        let session_id = SessionId::generate();
        let backend = FakeUsageBackend {
            expected: session_id.clone(),
        };
        assert_eq!(
            format_session_usage(&backend, &session_id).unwrap(),
            "in=11 out=7 cached=3"
        );
    }

    #[test]
    fn daemon_usage_backend_maps_totals_for_the_explicit_session_id() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for (path, body) in [
                (
                    "GET /health",
                    r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#,
                ),
                (
                    "GET /api/usage?session=ses_usage",
                    r#"{"input_tokens":13,"output_tokens":8,"cached_tokens":3}"#,
                ),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut byte = [0u8; 1];
                while !request.ends_with(b"\r\n\r\n") {
                    stream.read_exact(&mut byte).unwrap();
                    request.push(byte[0]);
                }
                let request = String::from_utf8(request).unwrap();
                assert!(request.starts_with(path), "{request}");
                if path.contains("/api/") {
                    assert!(
                        request
                            .to_ascii_lowercase()
                            .contains("authorization: bearer session-usage-token")
                    );
                }
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let client = crate::daemon_client::DaemonClient::connect_with_token(
            endpoint,
            Some("session-usage-token".to_owned()),
        )
        .unwrap();
        let session_id = SessionId::parse("ses_usage").unwrap();
        let totals = SessionUsageBackend::session_usage(&client, &session_id).unwrap();
        assert_eq!(
            (
                totals.input_tokens,
                totals.output_tokens,
                totals.cached_tokens
            ),
            (13, 8, 3)
        );
        server.join().unwrap();
    }

    #[test]
    fn runtime_usage_backend_is_scoped_to_the_explicit_session() {
        let runtime = blora_runtime::Runtime::new(SqliteStore::open_in_memory().unwrap());
        let create = |title: &str| {
            runtime
                .create_session(CreateSession {
                    title: Some(title.to_owned()),
                    workspace_path: "/tmp/session-usage".to_owned(),
                    mode: Mode::Code,
                    parent_session_id: None,
                })
                .unwrap()
        };
        let first = create("usage-one");
        let second = create("usage-two");
        let append_usage = |session: &SessionId, input_tokens: u64| {
            let run_id = RunId::generate();
            runtime
                .append_event(
                    session,
                    Some(&run_id),
                    KnownPayload::RunCreated(RunCreated {
                        mode: Mode::Code,
                        model: None,
                        permission_mode: None,
                    }),
                )
                .unwrap();
            runtime
                .append_event(
                    session,
                    Some(&run_id),
                    KnownPayload::UsageRecorded(UsageRecorded {
                        input_tokens,
                        output_tokens: 2,
                        cached_tokens: 1,
                    }),
                )
                .unwrap();
        };
        append_usage(&first, 7);
        append_usage(&second, 99);
        let totals = SessionUsageBackend::session_usage(&runtime, &first).unwrap();
        assert_eq!(
            (
                totals.input_tokens,
                totals.output_tokens,
                totals.cached_tokens
            ),
            (7, 2, 1)
        );
    }
}
