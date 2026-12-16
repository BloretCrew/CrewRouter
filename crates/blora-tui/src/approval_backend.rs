// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Approval resolution capability shared by local and daemon TUI backends.

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApprovalSummary {
    pub id: blora_types::ApprovalId,
    pub session_id: blora_types::SessionId,
    pub summary: String,
    pub status: String,
}

pub trait ApprovalBackend {
    fn pending_approvals(&self, session_id: &str) -> Result<Vec<ApprovalSummary>, String>;
    fn resolve_approval(&self, approval_id: &str, allow: bool) -> Result<(), String>;
}

pub(super) fn pending_for_frame(
    backend: Option<&dyn ApprovalBackend>,
    daemon_pending: &[ApprovalSummary],
    panel: &crate::right_panel::RightPanel,
    session: Option<&blora_types::SessionId>,
) -> Vec<ApprovalSummary> {
    match backend {
        Some(backend) => panel.approvals(backend, session),
        None => daemon_pending.to_vec(),
    }
}

pub(super) fn resolve_pointer(
    backend: &dyn ApprovalBackend,
    hit: Option<&crate::view::Hit>,
    pending: &[ApprovalSummary],
) -> bool {
    let allow = match hit {
        Some(crate::view::Hit::Allow | crate::view::Hit::Hint(crate::view::HintAction::Allow)) => {
            true
        }
        Some(crate::view::Hit::Deny | crate::view::Hit::Hint(crate::view::HintAction::Deny)) => {
            false
        }
        _ => return false,
    };
    if let Some(first) = pending.first() {
        let _ = backend.resolve_approval(first.id.as_str(), allow);
    }
    true
}

pub(super) fn dispatch_quick_key(
    backend: &dyn ApprovalBackend,
    top: Option<crate::dialogs::DialogId>,
    key: crossterm::event::KeyCode,
    input_empty: bool,
    pending: &[ApprovalSummary],
) -> bool {
    if top.is_some() || pending.is_empty() {
        return false;
    }
    let Some(allow) = crate::input_routing::quick_approval_action(key, input_empty) else {
        return false;
    };
    let _ = backend.resolve_approval(pending[0].id.as_str(), allow);
    true
}

impl ApprovalBackend for blora_runtime::Runtime {
    fn pending_approvals(&self, session_id: &str) -> Result<Vec<ApprovalSummary>, String> {
        let session_id =
            blora_types::SessionId::parse(session_id).map_err(|error| error.to_string())?;
        blora_runtime::Runtime::pending_approvals(self, &session_id)
            .map(|rows| {
                rows.into_iter()
                    .map(|row| ApprovalSummary {
                        id: row.id,
                        session_id: row.session_id,
                        summary: row.summary,
                        status: row.status,
                    })
                    .collect()
            })
            .map_err(|error| error.to_string())
    }

    fn resolve_approval(&self, approval_id: &str, allow: bool) -> Result<(), String> {
        let id = blora_types::ApprovalId::parse(approval_id).map_err(|error| error.to_string())?;
        blora_runtime::Runtime::resolve_approval(self, &id, allow)
            .map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use blora_runtime::Runtime;
    use blora_storage::{CreateSession, SqliteStore};
    use blora_types::{ApprovalId, Mode};

    #[test]
    fn frame_approval_source_uses_daemon_snapshot_without_runtime_backend() {
        let session_id = blora_types::SessionId::generate();
        let snapshot = vec![ApprovalSummary {
            id: ApprovalId::generate(),
            session_id: session_id.clone(),
            summary: "daemon approval".to_owned(),
            status: "pending".to_owned(),
        }];
        let panel = crate::right_panel::RightPanel::default();
        let pending = pending_for_frame(None, &snapshot, &panel, Some(&session_id));
        assert_eq!(pending, snapshot);
    }

    #[test]
    fn frame_approval_source_uses_backend_and_panel_aggregation_when_available() {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        let session_id = runtime
            .create_session(CreateSession {
                title: Some("approval frame".to_owned()),
                workspace_path: "/tmp/approval-frame".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let panel = crate::right_panel::RightPanel::default();
        let pending = pending_for_frame(Some(&runtime), &[], &panel, Some(&session_id));
        assert!(pending.is_empty());
    }

    #[test]
    fn pointer_resolution_consumes_allow_and_deny_hits_even_without_pending_rows() {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        assert!(resolve_pointer(
            &runtime,
            Some(&crate::view::Hit::Allow),
            &[],
        ));
        assert!(resolve_pointer(
            &runtime,
            Some(&crate::view::Hit::Hint(crate::view::HintAction::Deny)),
            &[],
        ));
        assert!(!resolve_pointer(
            &runtime,
            Some(&crate::view::Hit::ProviderTarget),
            &[],
        ));
    }

    #[test]
    fn quick_key_dispatch_requires_no_modal_and_a_pending_approval() {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        assert!(!dispatch_quick_key(
            &runtime,
            Some(crate::dialogs::DialogId::Git),
            crossterm::event::KeyCode::Char('y'),
            true,
            &[],
        ));
        let pending = vec![ApprovalSummary {
            id: ApprovalId::generate(),
            session_id: blora_types::SessionId::generate(),
            summary: "pending".to_owned(),
            status: "pending".to_owned(),
        }];
        assert!(dispatch_quick_key(
            &runtime,
            None,
            crossterm::event::KeyCode::Char('y'),
            true,
            &pending,
        ));
        assert!(!dispatch_quick_key(
            &runtime,
            None,
            crossterm::event::KeyCode::Char('y'),
            false,
            &pending,
        ));
    }

    #[test]
    fn daemon_approval_backend_decodes_only_matching_session_rows() {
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
                    "GET /api/approvals?session=ses_approval",
                    r#"[{"id":"apr_approval","session_id":"ses_approval","summary":"write file","status":"pending"}]"#,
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
                            .contains("authorization: bearer approval-token")
                    );
                }
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let client = crate::daemon_client::DaemonClient::connect_with_token(
            endpoint,
            Some("approval-token".to_owned()),
        )
        .unwrap();
        let rows = ApprovalBackend::pending_approvals(&client, "ses_approval").unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id.as_str(), "apr_approval");
        assert_eq!(rows[0].session_id.as_str(), "ses_approval");
        assert_eq!(rows[0].summary, "write file");
        assert_eq!(rows[0].status, "pending");
        server.join().unwrap();
    }

    #[test]
    fn runtime_approval_backend_lists_only_the_explicit_session() {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        let session_id = runtime
            .create_session(CreateSession {
                title: Some("approval backend".to_owned()),
                workspace_path: "/tmp/approval-backend".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        assert!(
            ApprovalBackend::pending_approvals(&runtime, session_id.as_str())
                .unwrap()
                .is_empty()
        );
        assert!(ApprovalBackend::pending_approvals(&runtime, "invalid-session").is_err());
    }

    #[test]
    fn runtime_approval_backend_resolves_only_the_explicit_approval_id() {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        assert!(ApprovalBackend::resolve_approval(&runtime, "invalid-id", true).is_err());
        let id = ApprovalId::generate();
        assert!(ApprovalBackend::resolve_approval(&runtime, id.as_str(), true).is_err());
    }
}

impl ApprovalBackend for crate::daemon_client::DaemonClient {
    fn pending_approvals(&self, session_id: &str) -> Result<Vec<ApprovalSummary>, String> {
        self.pending_approvals(session_id)
            .map_err(|error| error.to_string())?
            .into_iter()
            .map(|row| {
                let id = row
                    .get("id")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| "daemon approval is missing id".to_owned())?;
                let owner = row
                    .get("session_id")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| "daemon approval is missing session_id".to_owned())?;
                if owner != session_id {
                    return Err("daemon returned an approval for another session".to_owned());
                }
                Ok(ApprovalSummary {
                    id: blora_types::ApprovalId::parse(id).map_err(|error| error.to_string())?,
                    session_id: blora_types::SessionId::parse(owner)
                        .map_err(|error| error.to_string())?,
                    summary: row
                        .get("summary")
                        .and_then(serde_json::Value::as_str)
                        .ok_or_else(|| "daemon approval is missing summary".to_owned())?
                        .to_owned(),
                    status: row
                        .get("status")
                        .and_then(serde_json::Value::as_str)
                        .ok_or_else(|| "daemon approval is missing status".to_owned())?
                        .to_owned(),
                })
            })
            .collect()
    }

    fn resolve_approval(&self, approval_id: &str, allow: bool) -> Result<(), String> {
        crate::daemon_client::DaemonClient::resolve_approval(self, approval_id, allow)
            .map(|_| ())
            .map_err(|error| error.to_string())
    }
}
