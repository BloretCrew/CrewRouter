// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::net::SocketAddr;
use std::path::Path;

use serde::Deserialize;
use serde_json::Value;

mod account_api;
mod agent_api;
mod connection;
mod connector_api;
mod dto;
mod events_api;
mod preferences;
mod run_api;
mod session_api;
mod transport;
mod types;
mod workspace_api;
pub use agent_api::{AgentCancelOutcome, AgentCancelResponse, AgentMutationResponse};
#[cfg(test)]
use connection::API_VERSION;
pub use connector_api::ConnectorStatus;
pub(crate) use dto::DirectoryListing;
pub(crate) use dto::PermissionShadowEvaluation;
pub use dto::{
    AgentActivityCursor, AgentActivityEntry, AgentActivityPage, AgentInboxMessage, AgentInboxPage,
    AgentListEntry, AgentListResponse, ClientLease, DaemonActiveSession, DaemonInterruptedRequest,
    DaemonRuntimeStatus, DaemonSessionSummary, DaemonTask, DaemonUsage, DaemonUsageActivity,
    Health, RecordedToolEvidence, RecoveryGuidance, RunReceipt, RunRequestStatus, SessionPreview,
    SessionSearchPage, TeamBoard, TeamBoardColumn, TeamBoardTask, TuiPreferences,
};
#[cfg(test)]
use events_api::{EventDelivery, deliver_event};
use transport::encode_query_component;
pub use types::{
    DaemonEvent, EventPage, EventStreamMessage, SessionSnapshot, SessionToolCall,
    SessionTranscriptDetails, SessionTranscriptItem,
};

#[derive(Debug, Clone)]
pub struct DaemonClient {
    connection: std::sync::Arc<std::sync::RwLock<Connection>>,
    agent: ureq::Agent,
    home: Option<std::path::PathBuf>,
}

/// Endpoint and credentials of the daemon instance this client currently talks
/// to. Every daemon start publishes a new discovery record with a possibly new
/// random port and a rotated control token, so this must stay refreshable while
/// requests keep flowing.
#[derive(Debug, Clone, Default)]
pub(super) struct Connection {
    pub(super) base_url: String,
    pub(super) instance_id: Option<String>,
    pub(super) capabilities: Vec<String>,
    pub(super) bearer_token: Option<String>,
    pub(super) control_token: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum DaemonClientError {
    #[error("daemon endpoint must be a loopback socket address")]
    NonLoopback,
    #[error("daemon API version mismatch: expected {expected}, got {actual}")]
    VersionMismatch { expected: u64, actual: u64 },
    #[error("daemon returned HTTP {status}: {message}")]
    Http { status: u16, message: String },
    #[error("daemon lacks the {capability} capability")]
    UnsupportedCapability { capability: &'static str },
    #[error("daemon request failed: {0}")]
    Transport(String),
    #[error("daemon returned invalid data: {0}")]
    Decode(String),
}

impl DaemonClientError {
    /// The daemon cannot take new connector credentials because it predates the
    /// `connector.import` endpoint or is unreachable. The one-time enrollment
    /// token must then be persisted locally so a restarted daemon can use it.
    pub fn connector_import_unavailable(&self) -> bool {
        matches!(
            self,
            Self::UnsupportedCapability { .. } | Self::Transport(_)
        )
    }
}

impl DaemonClient {
    pub fn connect_discovered(home: &Path) -> Result<Self, DaemonClientError> {
        connection::connect_discovered(home)
    }

    pub fn connect(endpoint: SocketAddr) -> Result<Self, DaemonClientError> {
        Self::connect_with_token(endpoint, None)
    }

    pub fn connect_with_token(
        endpoint: SocketAddr,
        bearer_token: Option<String>,
    ) -> Result<Self, DaemonClientError> {
        connection::connect_with_tokens(endpoint, bearer_token, None)
    }

    /// Loopback `host:port` of the daemon this client talks to.
    pub fn endpoint(&self) -> String {
        let connection = self.connection();
        connection
            .base_url
            .strip_prefix("http://")
            .map(str::to_owned)
            .unwrap_or_else(|| connection.base_url.clone())
    }

    /// Discovery home used to attach, when the client was built from `daemon.json`.
    pub fn home(&self) -> Option<&std::path::Path> {
        self.home.as_deref()
    }

    /// Whether the daemon advertised support for a capability in `/health`.
    pub fn supports(&self, capability: &str) -> bool {
        self.connection()
            .capabilities
            .iter()
            .any(|item| item == capability)
    }

    pub(super) fn connection(&self) -> std::sync::RwLockReadGuard<'_, Connection> {
        self.connection
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub(super) fn connection_snapshot(&self) -> Connection {
        self.connection().clone()
    }

    /// Adopt the endpoint, instance and tokens currently advertised by
    /// `daemon.json` and `daemon.control`. Daemons started with an ephemeral
    /// port come back on a different port after a restart, so long-lived
    /// clients must follow discovery instead of pinning the first endpoint.
    pub fn refresh_connection(&self) -> Result<(), DaemonClientError> {
        let Some(home) = self.home.as_deref() else {
            return Err(DaemonClientError::Decode(
                "daemon discovery home is unavailable; cannot reconnect".to_owned(),
            ));
        };
        let fresh = connection::connect_discovered(home)?;
        let next = fresh.connection_snapshot();
        *self
            .connection
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = next;
        Ok(())
    }

    /// Best-effort reconnect for retry paths; failures leave the cached
    /// connection untouched so the caller can retry on its next poll.
    pub(super) fn try_refresh_connection(&self) {
        if self.home.is_some() {
            let _ = self.refresh_connection();
        }
    }

    /// Whether a failed request should be retried after re-reading discovery.
    /// Status 401 means the daemon rejected the rotated control token before
    /// executing anything, so retrying is safe for any method. Transport errors
    /// are retried when the request provably never reached the server
    /// (`ConnectionFailed`/`Dns`), or for idempotent reads.
    pub(super) fn should_reconnect(&self, error: &ureq::Error, idempotent: bool) -> bool {
        if self.home.is_none() {
            return false;
        }
        match error {
            ureq::Error::Status(401, _) => true,
            ureq::Error::Transport(transport) => match transport.kind() {
                ureq::ErrorKind::ConnectionFailed | ureq::ErrorKind::Dns => true,
                ureq::ErrorKind::Io => idempotent,
                _ => false,
            },
            ureq::Error::Status(_, _) => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn connector_import_unavailable_covers_old_and_unreachable_daemons() {
        let old = DaemonClientError::UnsupportedCapability {
            capability: "connector.import",
        };
        let unreachable = DaemonClientError::Transport("connection refused".to_owned());
        let rejected = DaemonClientError::Http {
            status: 400,
            message: "连接器令牌无效".to_owned(),
        };
        let malformed = DaemonClientError::Decode("bad json".to_owned());
        assert!(old.connector_import_unavailable());
        assert!(unreachable.connector_import_unavailable());
        assert!(!rejected.connector_import_unavailable());
        assert!(!malformed.connector_import_unavailable());
    }

    #[test]
    fn session_editor_workspace_client_uses_session_scoped_authenticated_routes() {
        use std::io::Write;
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
                    "GET /api/sessions/ses_editor/tui/editor-workspace",
                    r#"{"state":"{\"version\":1,\"documents\":[],\"active\":null}"}"#,
                ),
                (
                    "PUT /api/sessions/ses_editor/tui/editor-workspace",
                    r#"{"saved":true,"session_id":"ses_editor"}"#,
                ),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_http_request(&mut stream);
                assert!(
                    request.starts_with(&format!("{path} HTTP/1.1")),
                    "{request}"
                );
                if path.contains("/api/") {
                    assert!(
                        request
                            .to_ascii_lowercase()
                            .contains("authorization: bearer editor-token")
                    );
                }
                if path.starts_with("PUT") {
                    let body: Value =
                        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
                    let state: Value =
                        serde_json::from_str(body["state"].as_str().unwrap()).unwrap();
                    assert_eq!(state["version"], 1);
                    assert_eq!(state["documents"], serde_json::json!([]));
                }
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let client =
            DaemonClient::connect_with_token(endpoint, Some("editor-token".to_owned())).unwrap();
        let state = client
            .session_editor_workspace("ses_editor")
            .unwrap()
            .unwrap();
        assert_eq!(serde_json::from_str::<Value>(&state).unwrap()["version"], 1);
        let result = client
            .update_session_editor_workspace("ses_editor", &state)
            .unwrap();
        assert_eq!(result["saved"], true);
        server.join().unwrap();
    }

    #[test]
    fn session_summary_contract_requires_backend_identity_fields() {
        let valid = serde_json::json!({
            "id":"ses_test",
            "title":"test",
            "workspace_path":"/workspace",
            "mode":"code",
            "status":"active",
            "updated_at":"2026-11-26T00:00:00Z",
            "last_sequence":7
        });
        let summary: DaemonSessionSummary = serde_json::from_value(valid.clone()).unwrap();
        assert_eq!(summary.id, "ses_test");
        assert_eq!(summary.last_sequence, 7);
        for malformed in [
            serde_json::json!({"id":"ses_test","title":"test","mode":"code","status":"active","updated_at":"now","last_sequence":7}),
            serde_json::json!({"id":"ses_test","title":"test","workspace_path":"/workspace","mode":"code","updated_at":"now","last_sequence":7}),
            serde_json::json!({"id":"ses_test","title":"test","workspace_path":"/workspace","mode":"code","status":"active","updated_at":"now","last_sequence":"7"}),
        ] {
            assert!(serde_json::from_value::<DaemonSessionSummary>(malformed).is_err());
        }
    }

    #[test]
    fn list_session_summaries_fetches_authenticated_rows() {
        use std::io::Write;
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
                    "GET /api/sessions?include_children=true",
                    r#"[{"id":"ses_one","title":"First","workspace_path":"/project/a","mode":"code","status":"active","updated_at":"2026-11-26T00:00:00Z","last_sequence":4},{"id":"ses_two","title":null,"workspace_path":"/project/b","mode":"work","status":"archived","updated_at":"2026-11-26T00:00:01Z","last_sequence":0}]"#,
                ),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_http_request(&mut stream);
                assert!(
                    request.starts_with(&format!("{path} HTTP/1.1")),
                    "{request}"
                );
                if path.starts_with("GET /api/") {
                    assert!(
                        request
                            .to_ascii_lowercase()
                            .contains("authorization: bearer list-token")
                    );
                }
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let client =
            DaemonClient::connect_with_token(endpoint, Some("list-token".to_owned())).unwrap();
        let rows = client.list_session_summaries().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].id, "ses_one");
        assert_eq!(rows[0].workspace_path, "/project/a");
        assert_eq!(rows[0].last_sequence, 4);
        assert_eq!(rows[1].status, "archived");
        server.join().unwrap();
    }

    #[test]
    fn daemon_control_lists_runtime_work_and_stops_with_the_control_token() {
        use std::io::Write;
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let request = read_http_request(&mut stream);
            assert!(request.starts_with("GET /daemon/status HTTP/1.1"));
            assert!(
                request
                    .to_ascii_lowercase()
                    .contains("x-blora-daemon-control: control-token")
            );
            let body = r#"{"active_runs":["ses_a"],"waiting_sessions":["ses_b"],"active_sessions":[{"session_id":"ses_a","status":"running"}],"interrupted_requests":[{"session_id":"ses_c","request_id":"req_1"}]}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();

            let (mut stream, _) = listener.accept().unwrap();
            let request = read_http_request(&mut stream);
            assert!(request.starts_with("POST /daemon/stop HTTP/1.1"));
            assert!(
                request
                    .to_ascii_lowercase()
                    .contains("x-blora-daemon-control: control-token")
            );
            assert!(request.contains(r#"{"stop_running":true}"#));
            let body = r#"{"stopping":true}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        let client = DaemonClient {
            connection: std::sync::Arc::new(std::sync::RwLock::new(Connection {
                base_url: format!("http://{endpoint}"),
                control_token: Some("control-token".to_owned()),
                ..Connection::default()
            })),
            agent: ureq::AgentBuilder::new()
                .redirects(0)
                .timeout_connect(Duration::from_secs(2))
                .timeout_read(Duration::from_secs(5))
                .build(),
            home: None,
        };
        let status = client.runtime_status().unwrap();
        assert_eq!(status.active_runs, vec!["ses_a"]);
        assert_eq!(status.waiting_sessions, vec!["ses_b"]);
        assert_eq!(status.active_sessions[0].status, "running");
        assert_eq!(status.interrupted_requests[0].request_id, "req_1");
        assert_eq!(client.endpoint(), endpoint.to_string());
        client.stop_daemon(true).unwrap();
        server.join().unwrap();
    }

    fn read_http_request(stream: &mut std::net::TcpStream) -> String {
        use std::io::Read;
        let mut bytes = Vec::new();
        while !bytes.ends_with(b"\r\n\r\n") {
            let mut byte = [0u8; 1];
            stream.read_exact(&mut byte).unwrap();
            bytes.push(byte[0]);
        }
        let headers = String::from_utf8_lossy(&bytes);
        let content_length = headers
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        let body_start = bytes.len();
        bytes.resize(body_start + content_length, 0);
        stream.read_exact(&mut bytes[body_start..]).unwrap();
        String::from_utf8(bytes).unwrap()
    }

    #[test]
    fn event_history_rejects_missing_sequence_or_event_type() {
        assert!(
            serde_json::from_value::<DaemonEvent>(serde_json::json!({
                "type":"message.created",
                "payload":{}
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<DaemonEvent>(serde_json::json!({
                "sequence":4,
                "payload":{}
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<DaemonEvent>(serde_json::json!({
                "sequence":4,
                "type":"message.created",
                "payload":{}
            }))
            .is_ok()
        );
    }

    #[test]
    fn rejects_non_loopback_before_network_access() {
        let endpoint: SocketAddr = "192.0.2.1:8787".parse().unwrap();
        assert!(matches!(
            DaemonClient::connect(endpoint),
            Err(DaemonClientError::NonLoopback)
        ));
    }

    #[test]
    fn approvals_answers_and_steer_use_the_daemon_api_with_bearer() {
        use std::io::Write;
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for (index, (method_path, response_body)) in [
                (
                    "GET /health",
                    r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#,
                ),
                ("GET /api/approvals?session=ses_test%26other%3D1", "[]"),
                (
                    "POST /api/approvals/apr_test%2Fother%3Fx/resolve",
                    r#"{"resolved":"apr_test","allow":true}"#,
                ),
                ("POST /api/sessions/ses_test/input", r#"{"answered":true}"#),
                ("POST /api/sessions/ses_test/input", r#"{"answered":true}"#),
                ("POST /api/sessions/ses_test/steer", r#"{"queued":true}"#),
            ].into_iter().enumerate() {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_http_request(&mut stream);
                assert!(request.starts_with(&format!("{method_path} HTTP/1.1")));
                if method_path.ends_with("/input") {
                    let (_, body) = request.split_once("\r\n\r\n").unwrap();
                    let body: Value = serde_json::from_str(body).unwrap();
                    assert_eq!(body["request_id"], "ask_test");
                    if index == 3 {
                        assert_eq!(body["answer"], "answer");
                    } else {
                        assert_eq!(body.get("answer"), Some(&Value::Null));
                    }
                }
                assert!(
                    request
                        .to_ascii_lowercase()
                        .contains("authorization: bearer daemon-token")
                );
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", response_body.len(), response_body).unwrap();
            }
        });
        let client =
            DaemonClient::connect_with_token(endpoint, Some("daemon-token".to_owned())).unwrap();
        assert!(
            client
                .pending_approvals("ses_test&other=1")
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            client.resolve_approval("apr_test/other?x", true).unwrap()["allow"],
            true
        );
        use crate::session_actions::SessionInputBackend;
        assert!(client.submit_answer("invalid", "ask_test", None).is_err());
        client
            .submit_answer("ses_test", "ask_test", Some("answer"))
            .unwrap();
        client.submit_answer("ses_test", "ask_test", None).unwrap();
        assert_eq!(
            client.steer("ses_test", "next turn").unwrap()["queued"],
            true
        );
        server.join().unwrap();
    }

    #[test]
    fn create_session_uses_daemon_and_preserves_optional_title() {
        use std::io::Write;
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for (expected, body, expected_title) in [
                (
                    "GET /health",
                    r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#,
                    None,
                ),
                (
                    "POST /api/sessions",
                    r#"{"id":"ses_created","title":"New work","workspace_path":"/workspace","run_status":null}"#,
                    Some("New work"),
                ),
                (
                    "POST /api/sessions",
                    r#"{"id":"ses_untitled","title":null,"workspace_path":"/workspace","run_status":null}"#,
                    None,
                ),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_http_request(&mut stream);
                assert!(request.starts_with(expected));
                if expected.starts_with("POST") {
                    assert!(
                        request
                            .to_ascii_lowercase()
                            .contains("authorization: bearer create-token")
                    );
                    let body = request.split_once("\r\n\r\n").unwrap().1;
                    let actual_title = serde_json::from_str::<Value>(body).unwrap()["title"]
                        .as_str()
                        .map(str::to_owned);
                    assert_eq!(actual_title.as_deref(), expected_title);
                }
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let client =
            DaemonClient::connect_with_token(endpoint, Some("create-token".to_owned())).unwrap();
        let session = client.create_session(Some("New work")).unwrap();
        assert_eq!(session["id"], "ses_created");
        let untitled = client.create_session(None).unwrap();
        assert_eq!(untitled["id"], "ses_untitled");
        assert!(untitled["title"].is_null());
        server.join().unwrap();
    }

    #[test]
    fn session_lifecycle_methods_use_authenticated_daemon_endpoints() {
        use std::io::Write;
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let cases = [
                ("GET /health", None),
                ("POST /api/sessions", Some(("workspace", "/repo"))),
                (
                    "POST /api/sessions/ses_test/harness",
                    Some(("harness", "blora")),
                ),
                (
                    "POST /api/sessions/ses_test/routing",
                    Some(("provider", "openai")),
                ),
                ("POST /api/sessions/ses_test/mode", Some(("mode", "agent"))),
                ("POST /api/sessions/ses_test/fork", None),
                ("POST /api/sessions/ses_test/archive", None),
                ("POST /api/sessions/ses_test/resume", None),
            ];
            for (path, expected_field) in cases {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_http_request(&mut stream);
                assert!(
                    request.starts_with(&format!("{path} HTTP/1.1")),
                    "{request}"
                );
                if path != "GET /health" {
                    assert!(
                        request
                            .to_ascii_lowercase()
                            .contains("authorization: bearer lifecycle-token")
                    );
                }
                if let Some((key, value)) = expected_field {
                    let body: Value =
                        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
                    assert_eq!(body[key], value);
                    if path == "POST /api/sessions/ses_test/routing" {
                        assert_eq!(body["model"], "gpt-test");
                    }
                }
                let body = if path == "GET /health" {
                    r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#
                } else {
                    r#"{"id":"ses_test","run_status":null}"#
                };
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let client =
            DaemonClient::connect_with_token(endpoint, Some("lifecycle-token".to_owned())).unwrap();
        client
            .create_session_with_options(Some("work"), Some("/repo"), Some("agent"))
            .unwrap();
        client.set_session_harness("ses_test", "blora").unwrap();
        client
            .set_session_routing("ses_test", "openai", "gpt-test")
            .unwrap();
        client.set_session_mode("ses_test", "agent").unwrap();
        client.fork_session("ses_test").unwrap();
        client.archive_session("ses_test").unwrap();
        client.resume_session("ses_test").unwrap();
        server.join().unwrap();
    }

    #[test]
    fn task_client_lists_and_mutates_tasks_through_authenticated_endpoints() {
        use std::io::Write;
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let cases = [
                ("GET /health", false),
                ("GET /api/tasks?session=ses_task", true),
                ("POST /api/tasks/task_1/pause", true),
                ("POST /api/tasks/task_1/resume", true),
                ("POST /api/tasks/task_1/cancel", true),
            ];
            for (path, authenticated) in cases {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_http_request(&mut stream);
                assert!(
                    request.starts_with(&format!("{path} HTTP/1.1")),
                    "{request}"
                );
                if authenticated {
                    assert!(
                        request
                            .to_ascii_lowercase()
                            .contains("authorization: bearer task-token")
                    );
                }
                let body = match path {
                    "GET /health" => {
                        r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#
                    }
                    "GET /api/tasks?session=ses_task" => {
                        r#"[{"id":"task_1","title":"Backup","status":"pending","session_id":"ses_task","attempt":0,"cron":null}]"#
                    }
                    _ => r#"{"ok":true}"#,
                };
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let client =
            DaemonClient::connect_with_token(endpoint, Some("task-token".to_owned())).unwrap();
        let tasks = client.list_tasks(Some("ses_task")).unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].id, "task_1");
        assert_eq!(tasks[0].status, "pending");
        assert_eq!(client.pause_task("task_1").unwrap()["ok"], true);
        assert_eq!(client.resume_task("task_1").unwrap()["ok"], true);
        assert_eq!(client.cancel_task("task_1").unwrap()["ok"], true);
        server.join().unwrap();
    }

    #[test]
    fn workspace_client_encodes_session_and_file_paths() {
        use std::io::Write;
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for (expected, body) in [
                (
                    "GET /health",
                    r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#,
                ),
                (
                    "GET /api/workspace?session=ses_work",
                    r#"{"path":"/repo","entries":[]}"#,
                ),
                (
                    "GET /api/workspace/list?session=ses_work&path=src%20file",
                    r#"{"path":"src file","entries":[]}"#,
                ),
                (
                    "GET /api/workspace/file?session=ses_work&path=src%2Fmain%20file.rs",
                    r#"{"path":"src/main file.rs","contents":"ok"}"#,
                ),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_http_request(&mut stream);
                assert!(
                    request.starts_with(&format!("{expected} HTTP/1.1")),
                    "{request}"
                );
                if expected != "GET /health" {
                    assert!(
                        request
                            .to_ascii_lowercase()
                            .contains("authorization: bearer workspace-token")
                    );
                }
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let client =
            DaemonClient::connect_with_token(endpoint, Some("workspace-token".to_owned())).unwrap();
        assert_eq!(
            client.workspace_snapshot("ses_work").unwrap()["path"],
            "/repo"
        );
        assert_eq!(
            client.workspace_list("ses_work", "src file").unwrap()["path"],
            "src file"
        );
        assert_eq!(
            client
                .workspace_file("ses_work", "src/main file.rs")
                .unwrap()["contents"],
            "ok"
        );
        server.join().unwrap();
    }

    #[test]
    fn workspace_put_client_sends_session_path_and_expected_revision() {
        use std::io::Write;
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
                    "PUT /api/workspace/file",
                    r#"{"path":"notes.txt","revision":"new-revision","written":true}"#,
                ),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_http_request(&mut stream);
                assert!(
                    request.starts_with(&format!("{path} HTTP/1.1")),
                    "{request}"
                );
                if path.starts_with("PUT") {
                    assert!(
                        request
                            .to_ascii_lowercase()
                            .contains("authorization: bearer write-token")
                    );
                    let payload: Value =
                        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
                    assert_eq!(payload["session"], "ses_write");
                    assert_eq!(payload["path"], "notes.txt");
                    assert_eq!(payload["contents"], "updated");
                    assert_eq!(payload["expected_revision"], "old-revision");
                }
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let client =
            DaemonClient::connect_with_token(endpoint, Some("write-token".to_owned())).unwrap();
        let result = client
            .write_workspace_file("ses_write", "notes.txt", "updated", "old-revision")
            .unwrap();
        assert_eq!(result["written"], true);
        assert_eq!(result["revision"], "new-revision");
        server.join().unwrap();
    }

    #[test]
    fn git_read_client_uses_session_scoped_workbench_routes() {
        use std::io::Write;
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
                    "GET /api/sessions/ses_git/git/status",
                    r#"{"branch":"main","clean":false}"#,
                ),
                (
                    "GET /api/sessions/ses_git/git/files",
                    r#"{"files":[{"path":"src/lib.rs"}]}"#,
                ),
                (
                    "GET /api/sessions/ses_git/git/diff?file=src%2Fnew%20file.rs",
                    r#"{"diff":"diff --git a/src/new file.rs"}"#,
                ),
                (
                    "GET /api/sessions/ses_git/git/log",
                    r#"{"log":"commit abc"}"#,
                ),
                (
                    "POST /api/sessions/ses_git/git/commit",
                    r#"{"output":"[main 123] viewer commit"}"#,
                ),
                (
                    "POST /api/sessions/ses_git/git/sync",
                    r#"{"output":"Already up to date."}"#,
                ),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_http_request(&mut stream);
                assert!(
                    request.starts_with(&format!("{path} HTTP/1.1")),
                    "{request}"
                );
                if path != "GET /health" {
                    assert!(
                        request
                            .to_ascii_lowercase()
                            .contains("authorization: bearer git-token")
                    );
                }
                if path == "POST /api/sessions/ses_git/git/commit" {
                    let body: Value =
                        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
                    assert_eq!(body["confirmed"], true);
                    assert_eq!(body["message"], "viewer commit");
                    assert_eq!(body["files"][0], "src/lib.rs");
                }
                if path == "POST /api/sessions/ses_git/git/sync" {
                    let body: Value =
                        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
                    assert_eq!(body["confirmed"], true);
                    assert_eq!(body["direction"], "push");
                }
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let client =
            DaemonClient::connect_with_token(endpoint, Some("git-token".to_owned())).unwrap();
        assert_eq!(
            client.git_read("ses_git", "status", None).unwrap()["branch"],
            "main"
        );
        assert_eq!(
            client.git_read("ses_git", "files", None).unwrap()["files"][0]["path"],
            "src/lib.rs"
        );
        assert!(
            client
                .git_read("ses_git", "diff", Some("src/new file.rs"))
                .unwrap()["diff"]
                .as_str()
                .unwrap()
                .contains("diff --git")
        );
        assert_eq!(
            client.git_read("ses_git", "log", None).unwrap()["log"],
            "commit abc"
        );
        let output = client
            .git_commit("ses_git", "viewer commit", &["src/lib.rs".to_owned()])
            .unwrap();
        assert!(output["output"].as_str().unwrap().contains("viewer commit"));
        assert!(
            client.git_sync("ses_git", "push").unwrap()["output"]
                .as_str()
                .unwrap()
                .contains("up to date")
        );
        assert!(client.git_sync("ses_git", "invalid").is_err());
        server.join().unwrap();
    }

    #[test]
    fn runtime_panels_use_authenticated_daemon_usage_plugins_and_settings() {
        use std::io::Write;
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
                    r#"{"input_tokens":10,"output_tokens":20,"cached_tokens":3}"#,
                ),
                (
                    "GET /api/usage/activity?limit=8",
                    r#"{"truncated":false,"samples":[{"day":"2026-11-25","model":"model-a","session_id":"ses_usage","input_tokens":10,"output_tokens":20,"cached_tokens":3}],"sessions":[{"id":"ses_usage","created_at":"2026-11-01T00:00:00Z","updated_at":"2026-11-25T00:00:00Z"}]}"#,
                ),
                (
                    "GET /api/usage/activity?limit=1",
                    r#"{"truncated":true,"limit":1}"#,
                ),
                ("GET /api/plugins", r#"{"plugins":["lint"]}"#),
                (
                    "GET /api/web-access?session=ses_usage",
                    r#"{"version":4,"search":"deny","fetch":"ask","backend":"auto","background":false,"fallback":false,"diagnostic":"test"}"#,
                ),
                (
                    "PUT /api/web-access?session=ses_usage",
                    r#"{"version":5,"search":"ask"}"#,
                ),
                (
                    "GET /api/settings",
                    r#"{"provider":"openai","model":"gpt-test","has_api_key":true,"plugins":["lint"]}"#,
                ),
                (
                    "GET /api/tui/preferences",
                    r#"{"reduce_motion":false,"message_roles":true,"onboarding_version":0,"permission_mode":null}"#,
                ),
                (
                    "POST /api/tui/preferences",
                    r#"{"reduce_motion":true,"message_roles":false,"onboarding_version":2,"permission_mode":"auto"}"#,
                ),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_http_request(&mut stream);
                assert!(
                    request.starts_with(&format!("{path} HTTP/1.1")),
                    "{request}"
                );
                if path != "GET /health" {
                    assert!(
                        request
                            .to_ascii_lowercase()
                            .contains("authorization: bearer panel-token")
                    );
                }
                if path.starts_with("PUT /api/web-access") {
                    let body: Value =
                        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
                    assert_eq!(
                        body,
                        serde_json::json!({"version":4,"search":"ask","fetch":"ask","backend":"auto","background":false,"fallback":false})
                    );
                }
                if path == "POST /api/tui/preferences" {
                    let body: Value =
                        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
                    assert_eq!(body["reduce_motion"], true);
                    assert_eq!(body["message_roles"], false);
                    assert_eq!(body["onboarding_version"], 2);
                    assert_eq!(body["permission_mode"], "auto");
                }
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let client =
            DaemonClient::connect_with_token(endpoint, Some("panel-token".to_owned())).unwrap();
        let usage = client.usage(Some("ses_usage")).unwrap();
        assert_eq!(usage.input_tokens, 10);
        assert_eq!(usage.output_tokens, 20);
        assert_eq!(usage.cached_tokens, 3);
        let activity = client.usage_activity(8).unwrap();
        assert_eq!(activity.samples.len(), 1);
        assert_eq!(activity.samples[0].model, "model-a");
        assert_eq!(activity.samples[0].day.to_string(), "2026-11-25");
        assert_eq!(activity.sessions[0].id, "ses_usage");
        assert!(client.usage_activity(1).is_err());
        assert_eq!(client.plugins().unwrap()["plugins"][0], "lint");
        let status = client.web_access_status("ses_usage").unwrap();
        let view = crate::web_access::run("daemon", "search=ask", status, |body| {
            client
                .set_web_access("ses_usage", body)
                .map_err(crate::web_access::daemon_error)
        })
        .unwrap();
        assert!(view.contains("v5"));
        let settings = client.settings().unwrap();
        assert_eq!(settings["provider"], "openai");
        assert_eq!(settings["has_api_key"], true);
        assert!(settings.get("api_key").is_none());
        let preferences = client.tui_preferences().unwrap();
        assert!(!preferences.reduce_motion);
        assert!(preferences.message_roles);
        assert_eq!(preferences.onboarding_version, 0);
        let preferences = client
            .update_tui_preferences(Some(true), Some(false), Some(2), Some("auto"))
            .unwrap();
        assert!(preferences.reduce_motion);
        assert!(!preferences.message_roles);
        assert_eq!(preferences.onboarding_version, 2);
        server.join().unwrap();
    }

    #[test]
    fn tui_preferences_accept_older_responses_without_permission_mode() {
        let preferences: super::dto::TuiPreferences = serde_json::from_str(
            r#"{"reduce_motion":false,"message_roles":true,"onboarding_version":0}"#,
        )
        .unwrap();
        assert_eq!(preferences.permission_mode, None);
    }

    #[test]
    fn remote_picker_backend_preserves_search_cursor_and_preview_sequence() {
        use std::io::Write;
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let responses = [
                (
                    "GET /health",
                    r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#,
                ),
                (
                    "POST /api/sessions/previews",
                    r#"{"previews":[{"id":"ses_picker","last_sequence":12,"preview":"latest message"}]}"#,
                ),
                (
                    "GET /api/sessions/search?q=needle&limit=20",
                    r#"{"hits":[{"session_id":"ses_picker","title":"Picker","kind":"user","at":"2026-01-01T00:00:00Z","snippet":"needle in message"}],"next_cursor":"cursor-next"}"#,
                ),
                (
                    "GET /api/sessions/search?q=needle&limit=20&cursor=cursor-next",
                    r#"{"hits":[],"next_cursor":null}"#,
                ),
            ];
            for (request_prefix, body) in responses {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_http_request(&mut stream);
                assert!(request.starts_with(request_prefix));
                assert!(
                    request
                        .to_ascii_lowercase()
                        .contains("authorization: bearer picker-token")
                );
                if request_prefix.starts_with("POST") {
                    let body: Value =
                        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
                    assert_eq!(body["ids"][0], "ses_picker");
                }
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
            }
        });
        let client =
            DaemonClient::connect_with_token(endpoint, Some("picker-token".to_owned())).unwrap();
        let picker_ids = [blora_types::SessionId::parse("ses_picker").unwrap()];
        let previews = crate::session_picker::SessionPickerBackend::session_message_previews(
            &client,
            &picker_ids,
        )
        .unwrap();
        assert_eq!(previews[0].1, 12);
        assert_eq!(previews[0].2.as_deref(), Some("latest message"));
        let (hits, cursor) = crate::session_picker::SessionPickerBackend::session_search_page(
            &client, "needle", 20, None,
        )
        .unwrap();
        assert_eq!(hits[0].snippet, "needle in message");
        assert!(matches!(
            cursor,
            Some(crate::session_picker::SearchCursor::Opaque(_))
        ));
        let (hits, cursor) = crate::session_picker::SessionPickerBackend::session_search_page(
            &client,
            "needle",
            20,
            cursor.as_ref(),
        )
        .unwrap();
        assert!(hits.is_empty());
        assert!(cursor.is_none());
        let runtime_cursor = crate::session_picker::SearchCursor::Runtime {
            at: "2026-01-01T00:00:00Z".to_owned(),
            rowid: 1,
        };
        assert!(
            crate::session_picker::SessionPickerBackend::session_search_page(
                &client,
                "needle",
                20,
                Some(&runtime_cursor),
            )
            .is_err()
        );
        server.join().unwrap();
    }

    #[test]
    fn connector_routes_require_advertised_capability() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 2048];
            let _ = stream.read(&mut request).unwrap();
            let body = r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        let client = DaemonClient::connect_with_token(endpoint, None).unwrap();
        let error = client.connector_status().unwrap_err();
        assert!(matches!(
            error,
            DaemonClientError::UnsupportedCapability {
                capability: "connector.status"
            }
        ));
        server.join().unwrap();
    }

    #[test]
    fn rejects_daemon_without_session_create_capability() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 2048];
            let _ = stream.read(&mut request).unwrap();
            let body = r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        let error = DaemonClient::connect_with_token(endpoint, None).unwrap_err();
        assert!(error.to_string().contains("sessions.create"));
        server.join().unwrap();
    }

    #[test]
    fn sse_subscription_reconnects_from_the_last_sequence() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 2048];
            let size = stream.read(&mut request).unwrap();
            assert!(String::from_utf8_lossy(&request[..size]).starts_with("GET /health HTTP/1.1"));
            let body = r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            for (expected_path, response) in [
                (
                    "/api/sessions/ses_stream/events?after=3",
                    "data: {\"sequence\":4,\"type\":\"user.message\",\"payload\":{}}\n\n",
                ),
                (
                    "/api/sessions/ses_stream/events?after=4",
                    "data: {\"sequence\":5,\"type\":\"heartbeat\",\"payload\":{}}\n\n",
                ),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0u8; 2048];
                let size = stream.read(&mut request).unwrap();
                let request = String::from_utf8_lossy(&request[..size]);
                assert!(request.starts_with(&format!("GET {expected_path} HTTP/1.1")));
                assert!(
                    request
                        .to_ascii_lowercase()
                        .contains("authorization: bearer stream-token")
                );
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{response}"
                )
                .unwrap();
            }
        });
        let client =
            DaemonClient::connect_with_token(endpoint, Some("stream-token".to_owned())).unwrap();
        let receiver = client.subscribe_events("ses_stream".to_owned(), 3);
        let mut received = Vec::new();
        while received.len() < 2 {
            match receiver.recv_timeout(Duration::from_secs(3)).unwrap() {
                EventStreamMessage::Event(value) => {
                    received.push(value["sequence"].as_u64().unwrap())
                }
                EventStreamMessage::Disconnected(_) => {}
            }
        }
        assert_eq!(received, [4, 5]);
        server.join().unwrap();
    }

    #[test]
    fn sse_control_frames_and_gaps_cannot_skip_the_reconnect_cursor() {
        let (sender, _receiver) = mpsc::sync_channel(8);
        let mut cursor = 7;
        for value in [
            serde_json::json!({"sequence":10,"type":"heartbeat"}),
            serde_json::json!({"sequence":10,"type":"resync_required"}),
            serde_json::json!({"sequence":10,"type":"user.input"}),
        ] {
            assert!(matches!(
                deliver_event(&sender, value, &mut cursor),
                EventDelivery::Delivered
            ));
            assert_eq!(cursor, 7);
        }
        let reset = serde_json::json!({"sequence":3,"type":"snapshot","payload":{"cursor_reset":true,"after":3}});
        assert!(matches!(
            deliver_event(&sender, reset, &mut cursor),
            EventDelivery::Delivered
        ));
        assert_eq!(cursor, 3);
    }

    #[test]
    fn sse_backpressure_does_not_advance_cursor_for_dropped_event() {
        let (sender, _receiver) = mpsc::sync_channel(1);
        let mut cursor = 7;
        assert!(matches!(
            deliver_event(
                &sender,
                serde_json::json!({"sequence":8,"type":"event"}),
                &mut cursor,
            ),
            EventDelivery::Delivered
        ));
        assert_eq!(cursor, 8);
        assert!(matches!(
            deliver_event(
                &sender,
                serde_json::json!({"sequence":9,"type":"event"}),
                &mut cursor,
            ),
            EventDelivery::Backpressure
        ));
        assert_eq!(cursor, 8);
    }

    #[test]
    fn discovery_rejects_non_loopback_endpoint_and_protocol_mismatch() {
        let dir = tempfile::tempdir().unwrap();
        let discovery = dir.path().join("daemon.json");
        std::fs::write(
            &discovery,
            br#"{"pid":1,"endpoint":"192.0.2.1:8787","protocol_version":1}"#,
        )
        .unwrap();
        assert!(matches!(
            DaemonClient::connect_discovered(dir.path()),
            Err(DaemonClientError::NonLoopback)
        ));
        std::fs::write(
            &discovery,
            br#"{"pid":1,"endpoint":"127.0.0.1:8787","protocol_version":99}"#,
        )
        .unwrap();
        assert!(matches!(
            DaemonClient::connect_discovered(dir.path()),
            Err(DaemonClientError::VersionMismatch { .. })
        ));
    }

    #[cfg(unix)]
    #[test]
    fn discovered_endpoint_is_verified_before_control_token_is_read_or_sent() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        std::fs::write(
            dir.path().join("daemon.json"),
            serde_json::json!({
                "pid": 1,
                "endpoint": endpoint.to_string(),
                "protocol_version": API_VERSION,
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(dir.path().join("daemon.control"), "sensitive-control-token").unwrap();
        std::fs::set_permissions(
            dir.path().join("daemon.control"),
            std::fs::Permissions::from_mode(0o600),
        )
        .unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let size = stream.read(&mut request).unwrap();
            let request = String::from_utf8_lossy(&request[..size]);
            assert!(request.starts_with("GET /health HTTP/1.1"));
            assert!(!request.to_ascii_lowercase().contains("authorization:"));
            assert!(!request.contains("sensitive-control-token"));
            let body = r#"{"service":"not-blora","protocol_version":1,"status":"ready","capabilities":[]}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });

        let error = DaemonClient::connect_discovered(dir.path()).unwrap_err();
        assert!(matches!(error, DaemonClientError::Decode(_)));
        server.join().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn discovery_rejects_token_symlink_or_broad_permissions() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("daemon.json"),
            br#"{"pid":1,"endpoint":"127.0.0.1:8787","protocol_version":1}"#,
        )
        .unwrap();
        let target = dir.path().join("token-target");
        std::fs::write(&target, "secret").unwrap();
        symlink(&target, dir.path().join("daemon.control")).unwrap();
        assert!(matches!(
            DaemonClient::connect_discovered(dir.path()),
            Err(DaemonClientError::Decode(_))
        ));
        std::fs::remove_file(dir.path().join("daemon.control")).unwrap();
        std::fs::write(dir.path().join("daemon.control"), "secret").unwrap();
        std::fs::set_permissions(
            dir.path().join("daemon.control"),
            std::fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        assert!(matches!(
            DaemonClient::connect_discovered(dir.path()),
            Err(DaemonClientError::Decode(_))
        ));
    }

    #[test]
    fn run_status_encodes_request_id_as_single_path_segment() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for expected_path in ["/health", "/api/sessions/ses_test/runs/req%2Fpart%20one"] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut bytes = [0u8; 4096];
                let size = stream.read(&mut bytes).unwrap();
                let request = String::from_utf8_lossy(&bytes[..size]);
                assert!(request.starts_with(&format!("GET {expected_path} HTTP/1.1")));
                let body = if expected_path == "/health" {
                    r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#
                } else {
                    r#"{"session_id":"ses_test","request_id":"req/part one","run_id":"run_test","status":"interrupted"}"#
                };
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let client = DaemonClient::connect_with_token(endpoint, None).unwrap();
        let status = client.run_status("ses_test", "req/part one").unwrap();
        assert_eq!(status.request_id, "req/part one");
        assert_eq!(status.run_id.as_deref(), Some("run_test"));
        assert_eq!(status.status, "interrupted");
        server.join().unwrap();
    }

    #[test]
    fn recovery_acknowledgment_sends_request_binding_and_decodes_audit_receipt() {
        use std::io::Write;
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for request_index in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_http_request(&mut stream);
                if request_index == 0 {
                    assert!(request.starts_with("GET /health HTTP/1.1"));
                } else {
                    assert!(request.starts_with(
                        "POST /api/sessions/ses_test/runs/req_old/recovery-ack HTTP/1.1"
                    ));
                    let body: Value =
                        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
                    assert_eq!(body["client_id"], "client_live");
                    assert_eq!(body["replacement_request_id"], "req_new");
                    assert_eq!(body["history_reviewed"], true);
                    assert_eq!(body["tool_evidence_reviewed"], true);
                    assert_eq!(body["workspace_reviewed"], true);
                    assert_eq!(body["external_systems_reviewed"], true);
                }
                let body = if request_index == 0 {
                    r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#
                } else {
                    r#"{"acknowledged":true,"side_effects_verified":false,"sequence":42,"history_reviewed":true,"tool_evidence_reviewed":true,"workspace_reviewed":true,"external_systems_reviewed":true}"#
                };
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let client = DaemonClient::connect_with_token(endpoint, None).unwrap();
        let receipt = client
            .acknowledge_interrupted_run(
                "ses_test",
                "req_old",
                "client_live",
                "req_new",
                true,
                true,
                true,
                true,
            )
            .unwrap();
        assert_eq!(receipt["acknowledged"], true);
        assert_eq!(receipt["side_effects_verified"], false);
        assert_eq!(receipt["sequence"], 42);
        assert_eq!(receipt["history_reviewed"], true);
        assert_eq!(receipt["tool_evidence_reviewed"], true);
        assert_eq!(receipt["workspace_reviewed"], true);
        assert_eq!(receipt["external_systems_reviewed"], true);
        server.join().unwrap();
    }

    #[test]
    fn sends_daemon_bearer_and_limits_event_pages() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for expected_path in [
                "/health",
                "/api/sessions",
                "/api/sessions/ses_test/events/history?after=0&limit=2000",
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut bytes = [0u8; 4096];
                let size = stream.read(&mut bytes).unwrap();
                let request = String::from_utf8_lossy(&bytes[..size]);
                assert!(request.starts_with(&format!("GET {expected_path} HTTP/1.1")));
                if expected_path != "/health" {
                    assert!(
                        request
                            .to_ascii_lowercase()
                            .contains("authorization: bearer daemon-token")
                    );
                }
                let body = if expected_path == "/health" {
                    r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#
                } else if expected_path == "/api/sessions" {
                    "[]"
                } else {
                    r#"{"events":[],"after":0,"next_after":0,"has_more":false}"#
                };
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
            }
        });
        let client =
            DaemonClient::connect_with_token(endpoint, Some("daemon-token".to_owned())).unwrap();
        assert!(client.list_sessions().unwrap().is_empty());
        assert_eq!(
            client
                .event_page("ses_test", 0, usize::MAX)
                .unwrap()
                .next_after,
            0
        );
        server.join().unwrap();
    }

    #[cfg(unix)]
    const HEALTH_BODY: &str = r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#;

    #[cfg(unix)]
    fn write_discovery(home: &std::path::Path, endpoint: std::net::SocketAddr, token: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(
            home.join("daemon.json"),
            serde_json::json!({
                "pid": 1,
                "endpoint": endpoint.to_string(),
                "protocol_version": API_VERSION,
            })
            .to_string(),
        )
        .unwrap();
        let token_path = home.join("daemon.control");
        std::fs::write(&token_path, token).unwrap();
        std::fs::set_permissions(&token_path, std::fs::Permissions::from_mode(0o600)).unwrap();
    }

    #[cfg(unix)]
    struct StubExpectation {
        path_prefix: &'static str,
        bearer: Option<&'static str>,
        status: u16,
        content_type: &'static str,
        body: &'static str,
    }

    #[cfg(unix)]
    fn health(bearer: Option<&'static str>) -> StubExpectation {
        StubExpectation {
            path_prefix: "/health",
            bearer,
            status: 200,
            content_type: "application/json",
            body: HEALTH_BODY,
        }
    }

    #[cfg(unix)]
    fn json(bearer: Option<&'static str>, status: u16, body: &'static str) -> StubExpectation {
        StubExpectation {
            path_prefix: "/api/sessions",
            bearer,
            status,
            content_type: "application/json",
            body,
        }
    }

    #[cfg(unix)]
    fn stub_daemon(
        listener: std::net::TcpListener,
        expectations: Vec<StubExpectation>,
    ) -> std::thread::JoinHandle<()> {
        std::thread::spawn(move || {
            use std::io::Write;
            for expectation in expectations {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_http_request(&mut stream);
                assert!(
                    request.starts_with(&format!("GET {} HTTP/1.1", expectation.path_prefix)),
                    "{request}"
                );
                let lower = request.to_ascii_lowercase();
                match expectation.bearer {
                    Some(token) => assert!(
                        lower.contains(&format!("authorization: bearer {token}")),
                        "{request}"
                    ),
                    None => assert!(!lower.contains("authorization:"), "{request}"),
                }
                let status = match expectation.status {
                    200 => "200 OK",
                    401 => "401 Unauthorized",
                    other => panic!("unsupported stub status {other}"),
                };
                write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    expectation.content_type,
                    expectation.body.len(),
                    expectation.body
                )
                .unwrap();
            }
        })
    }

    /// A daemon restarted on an ephemeral port publishes a new discovery
    /// record; the next request must follow it instead of failing forever.
    #[cfg(unix)]
    #[test]
    fn client_follows_discovery_to_a_new_daemon_endpoint() {
        let dir = tempfile::tempdir().unwrap();
        let listener_a = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint_a = listener_a.local_addr().unwrap();
        let server_a = stub_daemon(
            listener_a,
            vec![
                health(None),
                health(Some("token-a")),
                json(Some("token-a"), 200, "[]"),
            ],
        );
        write_discovery(dir.path(), endpoint_a, "token-a");
        let client = DaemonClient::connect_discovered(dir.path()).unwrap();
        assert!(client.list_sessions().unwrap().is_empty());
        server_a.join().unwrap();

        let listener_b = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint_b = listener_b.local_addr().unwrap();
        let server_b = stub_daemon(
            listener_b,
            vec![
                health(None),
                health(Some("token-b")),
                json(Some("token-b"), 200, "[]"),
            ],
        );
        write_discovery(dir.path(), endpoint_b, "token-b");

        assert!(client.list_sessions().unwrap().is_empty());
        assert_eq!(client.endpoint(), endpoint_b.to_string());
        server_b.join().unwrap();
    }

    /// Every daemon start rotates the control token. A 401 must trigger a
    /// discovery refresh and a retry even though the endpoint is unchanged.
    #[cfg(unix)]
    #[test]
    fn client_retries_with_the_rotated_control_token() {
        let dir = tempfile::tempdir().unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let unauthorized = r#"{"error":"unauthorized"}"#;
        let server = stub_daemon(
            listener,
            vec![
                health(None),
                health(Some("old-token")),
                json(Some("old-token"), 401, unauthorized),
                health(None),
                health(Some("new-token")),
                json(Some("new-token"), 200, "[]"),
            ],
        );
        write_discovery(dir.path(), endpoint, "old-token");
        let client = DaemonClient::connect_discovered(dir.path()).unwrap();
        write_discovery(dir.path(), endpoint, "new-token");

        assert!(client.list_sessions().unwrap().is_empty());
        assert_eq!(client.endpoint(), endpoint.to_string());
        server.join().unwrap();
    }

    /// The SSE stream must also follow discovery across a daemon restart;
    /// reconnecting to the old port forever would freeze the transcript.
    #[cfg(unix)]
    #[test]
    fn sse_subscription_follows_discovery_after_restart() {
        let dir = tempfile::tempdir().unwrap();
        let listener_a = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint_a = listener_a.local_addr().unwrap();
        let server_a = stub_daemon(listener_a, vec![health(None), health(Some("token-a"))]);
        write_discovery(dir.path(), endpoint_a, "token-a");
        let client = DaemonClient::connect_discovered(dir.path()).unwrap();
        server_a.join().unwrap();

        let listener_b = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint_b = listener_b.local_addr().unwrap();
        let server_b = stub_daemon(
            listener_b,
            vec![
                health(None),
                health(Some("token-b")),
                StubExpectation {
                    path_prefix: "/api/sessions/ses_stream/events?after=3",
                    bearer: Some("token-b"),
                    status: 200,
                    content_type: "text/event-stream",
                    body: "data: {\"sequence\":4,\"type\":\"user.message\",\"payload\":{}}\n\n",
                },
            ],
        );
        write_discovery(dir.path(), endpoint_b, "token-b");

        let receiver = client.subscribe_events("ses_stream".to_owned(), 3);
        let mut sequence = None;
        while sequence.is_none() {
            match receiver.recv_timeout(Duration::from_secs(5)).unwrap() {
                EventStreamMessage::Event(value) => sequence = value["sequence"].as_u64(),
                EventStreamMessage::Disconnected(_) => {}
            }
        }
        assert_eq!(sequence, Some(4));
        assert_eq!(client.endpoint(), endpoint_b.to_string());
        server_b.join().unwrap();
    }
}
