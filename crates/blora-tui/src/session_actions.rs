// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session-scoped write capabilities shared by local and daemon UI backends.

use blora_types::Mode;

pub trait SessionModeBackend {
    fn session_mode(&self, session_id: &str) -> Result<Mode, String>;
    fn set_session_mode(&self, session_id: &str, mode: Mode) -> Result<(), String>;
}

impl SessionModeBackend for blora_runtime::Runtime {
    fn session_mode(&self, session_id: &str) -> Result<Mode, String> {
        let id = blora_types::SessionId::parse(session_id).map_err(|error| error.to_string())?;
        blora_runtime::Runtime::show_session(self, &id)
            .map_err(|error| error.to_string())?
            .session
            .map(|session| session.mode)
            .ok_or_else(|| format!("session {session_id} is missing from its projection"))
    }

    fn set_session_mode(&self, session_id: &str, mode: Mode) -> Result<(), String> {
        let id = blora_types::SessionId::parse(session_id).map_err(|error| error.to_string())?;
        blora_runtime::Runtime::set_session_mode(self, &id, mode).map_err(|error| error.to_string())
    }
}

pub(crate) trait SessionInputBackend {
    fn submit_answer(
        &self,
        session_id: &str,
        request_id: &str,
        answer: Option<&str>,
    ) -> Result<(), String>;
}

impl SessionInputBackend for blora_runtime::Runtime {
    fn submit_answer(
        &self,
        session_id: &str,
        request_id: &str,
        answer: Option<&str>,
    ) -> Result<(), String> {
        let id = blora_types::SessionId::parse(session_id).map_err(|error| error.to_string())?;
        self.answer_input(&id, request_id, answer.map(str::to_owned))
            .map_err(|error| error.to_string())
    }
}

impl SessionInputBackend for crate::daemon_client::DaemonClient {
    fn submit_answer(
        &self,
        session_id: &str,
        request_id: &str,
        answer: Option<&str>,
    ) -> Result<(), String> {
        let id = blora_types::SessionId::parse(session_id).map_err(|error| error.to_string())?;
        self.answer_input(id.as_str(), request_id, answer)
            .map(|_| ())
            .map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use blora_storage::{CreateSession, SqliteStore};

    #[test]
    fn runtime_input_backend_does_not_answer_another_sessions_question() {
        let runtime = blora_runtime::Runtime::new(SqliteStore::open_in_memory().unwrap());
        let make_session = || {
            runtime
                .create_session(CreateSession {
                    title: None,
                    workspace_path: "/tmp/input-backend".to_owned(),
                    mode: Mode::Agent,
                    parent_session_id: None,
                })
                .unwrap()
        };
        let first = make_session();
        let second = make_session();
        runtime
            .append_event(
                &first,
                None,
                blora_events::KnownPayload::InputRequested(blora_events::InputRequested {
                    request_id: "ask_test".to_owned(),
                    question: "Continue?".to_owned(),
                    options: Vec::new(),
                    call_id: None,
                    questions: Vec::new(),
                }),
            )
            .unwrap();
        assert!(
            runtime
                .submit_answer(second.as_str(), "ask_test", None)
                .is_err()
        );
        assert!(
            runtime
                .show_session(&first)
                .unwrap()
                .pending_input
                .is_some()
        );
        runtime
            .submit_answer(first.as_str(), "ask_test", None)
            .unwrap();
        assert!(
            runtime
                .show_session(&first)
                .unwrap()
                .pending_input
                .is_none()
        );
    }

    #[test]
    fn runtime_mode_backend_reads_and_updates_only_the_requested_session() {
        let runtime = blora_runtime::Runtime::new(SqliteStore::open_in_memory().unwrap());
        let make_session = |title: &str| {
            runtime
                .create_session(CreateSession {
                    title: Some(title.to_owned()),
                    workspace_path: "/tmp/mode-backend".to_owned(),
                    mode: Mode::Code,
                    parent_session_id: None,
                })
                .unwrap()
        };
        let first = make_session("first");
        let second = make_session("second");
        assert_eq!(
            SessionModeBackend::session_mode(&runtime, first.as_str()).unwrap(),
            Mode::Code
        );
        SessionModeBackend::set_session_mode(&runtime, first.as_str(), Mode::Agent).unwrap();
        assert_eq!(
            SessionModeBackend::session_mode(&runtime, first.as_str()).unwrap(),
            Mode::Agent
        );
        assert_eq!(
            SessionModeBackend::session_mode(&runtime, second.as_str()).unwrap(),
            Mode::Code
        );
        assert!(SessionModeBackend::session_mode(&runtime, "not-a-session-id").is_err());
    }
}

impl SessionModeBackend for crate::daemon_client::DaemonClient {
    fn session_mode(&self, session_id: &str) -> Result<Mode, String> {
        let snapshot = self
            .show_session(session_id)
            .map_err(|error| error.to_string())?;
        Mode::parse(&snapshot.mode).map_err(|error| error.to_string())
    }

    fn set_session_mode(&self, session_id: &str, mode: Mode) -> Result<(), String> {
        crate::daemon_client::DaemonClient::set_session_mode(self, session_id, mode.as_str())
            .map(|_| ())
            .map_err(|error| error.to_string())
    }
}
