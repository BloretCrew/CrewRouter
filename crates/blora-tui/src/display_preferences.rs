// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session-independent display preferences shared by local and daemon TUI backends.

pub trait DisplayPreferencesBackend {
    fn reduce_motion(&self) -> Result<bool, String>;
    fn set_reduce_motion(&self, enabled: bool) -> Result<(), String>;
    fn message_roles(&self) -> Result<bool, String>;
    fn set_message_roles(&self, enabled: bool) -> Result<(), String>;
    fn permission_mode(&self) -> Result<Option<blora_policy::PermissionMode>, String> {
        Ok(None)
    }
    fn set_permission_mode(&self, mode: blora_policy::PermissionMode) -> Result<(), String> {
        let _ = mode;
        Ok(())
    }
    fn permission_shadow_evaluation(&self) -> Result<bool, String> {
        Ok(false)
    }
    fn set_permission_shadow_evaluation(&self, enabled: bool) -> Result<(), String> {
        let _ = enabled;
        Ok(())
    }

    fn label_permission_shadow_evaluation(
        &self,
        candidate_id: &str,
        verdict: &str,
    ) -> Result<(), String> {
        let _ = (candidate_id, verdict);
        Err("shadow labels are unavailable".to_owned())
    }
    fn permission_shadow_evaluations(
        &self,
    ) -> Result<Vec<crate::daemon_client::PermissionShadowEvaluation>, String> {
        Ok(Vec::new())
    }
    /// Provider/model new sessions in `workspace` should inherit. Backends
    /// without persistence return `None`.
    fn workspace_default(&self, workspace: &str) -> Result<Option<(String, String)>, String> {
        let _ = workspace;
        Ok(None)
    }
    fn set_workspace_default(
        &self,
        workspace: &str,
        provider: &str,
        model: &str,
    ) -> Result<(), String> {
        let _ = (workspace, provider, model);
        Ok(())
    }
}

impl DisplayPreferencesBackend for blora_runtime::Runtime {
    fn reduce_motion(&self) -> Result<bool, String> {
        blora_runtime::Runtime::tui_reduce_motion(self).map_err(|error| error.to_string())
    }

    fn set_reduce_motion(&self, enabled: bool) -> Result<(), String> {
        blora_runtime::Runtime::set_tui_reduce_motion(self, enabled)
            .map_err(|error| error.to_string())
    }

    fn message_roles(&self) -> Result<bool, String> {
        blora_runtime::Runtime::tui_message_roles(self).map_err(|error| error.to_string())
    }

    fn set_message_roles(&self, enabled: bool) -> Result<(), String> {
        blora_runtime::Runtime::set_tui_message_roles(self, enabled)
            .map_err(|error| error.to_string())
    }

    fn permission_mode(&self) -> Result<Option<blora_policy::PermissionMode>, String> {
        let stored =
            blora_runtime::Runtime::tui_permission_mode(self).map_err(|error| error.to_string())?;
        match stored {
            Some(value) => blora_policy::PermissionMode::parse(&value)
                .map(Some)
                .ok_or_else(|| format!("unknown stored permission mode: {value}")),
            None => Ok(None),
        }
    }

    fn set_permission_mode(&self, mode: blora_policy::PermissionMode) -> Result<(), String> {
        blora_runtime::Runtime::set_tui_permission_mode(self, mode.as_str())
            .map_err(|error| error.to_string())
    }

    fn permission_shadow_evaluation(&self) -> Result<bool, String> {
        blora_runtime::Runtime::tui_shadow_evaluation(self).map_err(|error| error.to_string())
    }

    fn set_permission_shadow_evaluation(&self, enabled: bool) -> Result<(), String> {
        blora_runtime::Runtime::set_tui_shadow_evaluation(self, enabled)
            .map_err(|error| error.to_string())
    }
    fn label_permission_shadow_evaluation(
        &self,
        candidate_id: &str,
        verdict: &str,
    ) -> Result<(), String> {
        blora_runtime::Runtime::label_shadow_evaluation(self, candidate_id, verdict)
            .map_err(|error| error.to_string())
    }
    fn permission_shadow_evaluations(
        &self,
    ) -> Result<Vec<crate::daemon_client::PermissionShadowEvaluation>, String> {
        blora_runtime::Runtime::list_shadow_evaluations(self, 3)
            .map(|records| records.into_iter().map(Into::into).collect())
            .map_err(|error| error.to_string())
    }
    fn workspace_default(&self, workspace: &str) -> Result<Option<(String, String)>, String> {
        blora_runtime::Runtime::tui_workspace_default(self, workspace)
            .map(|default| default.map(|item| (item.provider, item.model)))
            .map_err(|error| error.to_string())
    }

    fn set_workspace_default(
        &self,
        workspace: &str,
        provider: &str,
        model: &str,
    ) -> Result<(), String> {
        blora_runtime::Runtime::set_tui_workspace_default(self, workspace, provider, model)
            .map_err(|error| error.to_string())
    }
}

impl DisplayPreferencesBackend for crate::daemon_client::DaemonClient {
    fn reduce_motion(&self) -> Result<bool, String> {
        self.tui_preferences()
            .map(|preferences| preferences.reduce_motion)
            .map_err(|error| error.to_string())
    }

    fn set_reduce_motion(&self, enabled: bool) -> Result<(), String> {
        self.update_tui_preferences(Some(enabled), None, None, None)
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    fn message_roles(&self) -> Result<bool, String> {
        self.tui_preferences()
            .map(|preferences| preferences.message_roles)
            .map_err(|error| error.to_string())
    }

    fn set_message_roles(&self, enabled: bool) -> Result<(), String> {
        self.update_tui_preferences(None, Some(enabled), None, None)
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    fn permission_mode(&self) -> Result<Option<blora_policy::PermissionMode>, String> {
        let stored = self
            .tui_preferences()
            .map_err(|error| error.to_string())?
            .permission_mode;
        match stored {
            Some(value) => blora_policy::PermissionMode::parse(&value)
                .map(Some)
                .ok_or_else(|| format!("unknown stored permission mode: {value}")),
            None => Ok(None),
        }
    }

    fn set_permission_mode(&self, mode: blora_policy::PermissionMode) -> Result<(), String> {
        let preferences = self
            .update_tui_preferences(None, None, None, Some(mode.as_str()))
            .map_err(|error| error.to_string())?;
        match preferences.permission_mode.as_deref() {
            Some(saved) if blora_policy::PermissionMode::parse(saved) == Some(mode) => Ok(()),
            _ => Err("daemon did not confirm the saved permission mode".to_owned()),
        }
    }

    fn permission_shadow_evaluation(&self) -> Result<bool, String> {
        self.tui_preferences()
            .map(|preferences| preferences.permission_shadow_evaluation)
            .map_err(|error| error.to_string())
    }

    fn set_permission_shadow_evaluation(&self, enabled: bool) -> Result<(), String> {
        let preferences =
            crate::daemon_client::DaemonClient::set_permission_shadow_evaluation(self, enabled)
                .map_err(|error| error.to_string())?;
        if preferences.permission_shadow_evaluation == enabled {
            Ok(())
        } else {
            Err("daemon did not confirm shadow preference".to_owned())
        }
    }

    fn label_permission_shadow_evaluation(
        &self,
        candidate_id: &str,
        verdict: &str,
    ) -> Result<(), String> {
        crate::daemon_client::DaemonClient::label_permission_shadow_evaluation(
            self,
            candidate_id,
            verdict,
        )
        .map_err(|error| error.to_string())
    }

    fn permission_shadow_evaluations(
        &self,
    ) -> Result<Vec<crate::daemon_client::PermissionShadowEvaluation>, String> {
        self.tui_preferences()
            .map(|preferences| preferences.permission_shadow_evaluations)
            .map_err(|error| error.to_string())
    }

    fn workspace_default(&self, workspace: &str) -> Result<Option<(String, String)>, String> {
        self.tui_workspace_default(workspace)
            .map_err(|error| error.to_string())
    }

    fn set_workspace_default(
        &self,
        workspace: &str,
        provider: &str,
        model: &str,
    ) -> Result<(), String> {
        self.update_tui_workspace_default(workspace, provider, model)
            .map(|_| ())
            .map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use blora_storage::SqliteStore;
    use std::io::{Read, Write};

    #[test]
    fn old_daemon_preference_response_without_permission_mode_uses_no_override() {
        let old_response = serde_json::json!({
            "reduce_motion": false,
            "message_roles": true,
            "onboarding_version": 0
        });
        let preferences: crate::daemon_client::TuiPreferences =
            serde_json::from_value(old_response).unwrap();
        assert_eq!(preferences.permission_mode, None);
    }

    fn read_http_request(stream: &mut std::net::TcpStream) -> String {
        let mut bytes = Vec::new();
        let mut request_terminator_found = false;
        while !request_terminator_found {
            let mut byte = [0u8; 1];
            if stream.read_exact(&mut byte).is_err() {
                break;
            }
            bytes.push(byte[0]);
            request_terminator_found = bytes.ends_with(b"\r\n\r\n");
        }
        let headers = String::from_utf8_lossy(&bytes);
        let body_len = headers
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        let start = bytes.len();
        bytes.resize(start + body_len, 0);
        stream.read_exact(&mut bytes[start..]).unwrap();
        String::from_utf8(bytes).unwrap()
    }

    #[test]
    fn daemon_display_preferences_get_and_patch_only_requested_fields() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let cases = [
                (
                    "GET /health",
                    None,
                    r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#,
                ),
                (
                    "GET /api/tui/preferences",
                    None,
                    r#"{"reduce_motion":false,"message_roles":true,"onboarding_version":4,"permission_mode":null}"#,
                ),
                (
                    "GET /api/tui/preferences",
                    None,
                    r#"{"reduce_motion":false,"message_roles":true,"onboarding_version":4,"permission_mode":null}"#,
                ),
                (
                    "POST /api/tui/preferences",
                    Some("reduce_motion"),
                    r#"{"reduce_motion":true,"message_roles":true,"onboarding_version":4}"#,
                ),
                (
                    "POST /api/tui/preferences",
                    Some("message_roles"),
                    r#"{"reduce_motion":true,"message_roles":false,"onboarding_version":4}"#,
                ),
                (
                    "GET /api/tui/preferences",
                    None,
                    r#"{"reduce_motion":false,"message_roles":true,"onboarding_version":4}"#,
                ),
                (
                    "POST /api/tui/preferences",
                    Some("permission_mode"),
                    r#"{"reduce_motion":true,"message_roles":false,"onboarding_version":4}"#,
                ),
            ];
            for (path, changed_field, response) in cases {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_http_request(&mut stream);
                assert!(request.starts_with(path), "{request}");
                assert!(
                    request
                        .to_ascii_lowercase()
                        .contains("authorization: bearer prefs-token")
                );
                if path.starts_with("POST") {
                    let body: serde_json::Value =
                        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
                    match changed_field.unwrap() {
                        "reduce_motion" => {
                            assert_eq!(body["reduce_motion"], true);
                            assert!(body["message_roles"].is_null());
                        }
                        "message_roles" => {
                            assert!(body["reduce_motion"].is_null());
                            assert_eq!(body["message_roles"], false);
                        }
                        "permission_mode" => {
                            assert!(body["reduce_motion"].is_null());
                            assert!(body["message_roles"].is_null());
                            assert_eq!(body["permission_mode"], "auto");
                        }
                        _ => unreachable!(),
                    }
                }
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
                stream.flush().unwrap();
            }
        });
        let client = crate::daemon_client::DaemonClient::connect_with_token(
            endpoint,
            Some("prefs-token".to_owned()),
        )
        .unwrap();
        assert!(!DisplayPreferencesBackend::reduce_motion(&client).unwrap());
        assert!(DisplayPreferencesBackend::message_roles(&client).unwrap());
        DisplayPreferencesBackend::set_reduce_motion(&client, true).unwrap();
        DisplayPreferencesBackend::set_message_roles(&client, false).unwrap();
        assert_eq!(
            DisplayPreferencesBackend::permission_mode(&client).unwrap(),
            None
        );
        assert!(
            DisplayPreferencesBackend::set_permission_mode(
                &client,
                blora_policy::PermissionMode::Auto
            )
            .is_err()
        );
        server.join().unwrap();
    }

    #[test]
    fn runtime_display_preferences_read_and_update_both_fields() {
        let runtime = blora_runtime::Runtime::new(SqliteStore::open_in_memory().unwrap());
        assert!(!DisplayPreferencesBackend::reduce_motion(&runtime).unwrap());
        assert!(DisplayPreferencesBackend::message_roles(&runtime).unwrap());
        assert_eq!(
            DisplayPreferencesBackend::permission_mode(&runtime).unwrap(),
            None
        );
        DisplayPreferencesBackend::set_permission_mode(
            &runtime,
            blora_policy::PermissionMode::AutoEdit,
        )
        .unwrap();
        assert_eq!(
            DisplayPreferencesBackend::permission_mode(&runtime).unwrap(),
            Some(blora_policy::PermissionMode::AutoEdit)
        );
        blora_runtime::Runtime::set_tui_permission_mode(&runtime, "not-a-mode").unwrap();
        assert!(DisplayPreferencesBackend::permission_mode(&runtime).is_err());
        DisplayPreferencesBackend::set_reduce_motion(&runtime, true).unwrap();
        DisplayPreferencesBackend::set_message_roles(&runtime, false).unwrap();
        assert!(DisplayPreferencesBackend::reduce_motion(&runtime).unwrap());
        assert!(!DisplayPreferencesBackend::message_roles(&runtime).unwrap());
        assert!(!DisplayPreferencesBackend::permission_shadow_evaluation(&runtime).unwrap());
        DisplayPreferencesBackend::set_permission_shadow_evaluation(&runtime, true).unwrap();
        assert!(DisplayPreferencesBackend::permission_shadow_evaluation(&runtime).unwrap());
    }

    #[test]
    fn invalid_stored_permission_preference_returns_a_load_warning() {
        let runtime = blora_runtime::Runtime::new(SqliteStore::open_in_memory().unwrap());
        blora_runtime::Runtime::set_tui_permission_mode(&runtime, "corrupt-mode").unwrap();

        let error = DisplayPreferencesBackend::permission_mode(&runtime).unwrap_err();
        assert!(error.contains("corrupt-mode"));
    }

    #[test]
    fn runtime_display_preferences_round_trip_workspace_default() {
        let runtime = blora_runtime::Runtime::new(SqliteStore::open_in_memory().unwrap());
        assert_eq!(
            DisplayPreferencesBackend::workspace_default(&runtime, "/work/a").unwrap(),
            None
        );
        DisplayPreferencesBackend::set_workspace_default(&runtime, "/work/a", "crewrouter", "m1")
            .unwrap();
        assert_eq!(
            DisplayPreferencesBackend::workspace_default(&runtime, "/work/a").unwrap(),
            Some(("crewrouter".to_owned(), "m1".to_owned()))
        );
        assert_eq!(
            DisplayPreferencesBackend::workspace_default(&runtime, "/work/b").unwrap(),
            None
        );
    }

    #[test]
    fn daemon_workspace_default_round_trips_through_preferences_api() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let cases = [
                (
                    "GET /health",
                    r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist","tui.workspace_routing"]}"#,
                ),
                (
                    "GET /api/tui/preferences?workspace=%2Fwork%2Fa",
                    r#"{"reduce_motion":false,"message_roles":true,"onboarding_version":0,"workspace_provider":"crewrouter","workspace_model":"m1"}"#,
                ),
                (
                    "POST /api/tui/preferences",
                    r#"{"reduce_motion":false,"message_roles":true,"onboarding_version":0,"workspace_provider":"blora","workspace_model":"blora"}"#,
                ),
            ];
            for (path, response) in cases {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_http_request(&mut stream);
                assert!(request.starts_with(path), "{request}");
                if path.starts_with("POST") {
                    let body: serde_json::Value =
                        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap();
                    assert_eq!(body["workspace"], "/work/a");
                    assert_eq!(body["provider"], "blora");
                    assert_eq!(body["model"], "blora");
                }
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
            }
        });
        let client = crate::daemon_client::DaemonClient::connect_with_token(
            endpoint,
            Some("prefs-token".to_owned()),
        )
        .unwrap();
        assert_eq!(
            DisplayPreferencesBackend::workspace_default(&client, "/work/a").unwrap(),
            Some(("crewrouter".to_owned(), "m1".to_owned()))
        );
        DisplayPreferencesBackend::set_workspace_default(&client, "/work/a", "blora", "blora")
            .unwrap();
        server.join().unwrap();
    }

    #[test]
    fn daemon_without_workspace_capability_skips_preference_round_trip() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let request = read_http_request(&mut stream);
            assert!(request.starts_with("GET /health"), "{request}");
            let response = r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
        });
        let client = crate::daemon_client::DaemonClient::connect_with_token(
            endpoint,
            Some("prefs-token".to_owned()),
        )
        .unwrap();
        assert_eq!(
            DisplayPreferencesBackend::workspace_default(&client, "/work/a").unwrap(),
            None
        );
        assert!(
            DisplayPreferencesBackend::set_workspace_default(&client, "/work/a", "p", "m").is_err()
        );
        server.join().unwrap();
    }
}
