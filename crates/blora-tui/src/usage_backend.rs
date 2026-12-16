// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Backend contract for the Context Usage activity view.

use blora_storage::UsageActivity;

pub trait UsageActivityBackend {
    fn usage_activity(&self, limit: usize) -> Result<UsageActivity, String>;
}

impl UsageActivityBackend for blora_runtime::Runtime {
    fn usage_activity(&self, limit: usize) -> Result<UsageActivity, String> {
        let activity =
            blora_runtime::Runtime::usage_activity(self).map_err(|error| error.to_string())?;
        if activity.samples.len() > limit || activity.sessions.len() > limit {
            return Err(format!(
                "local usage activity exceeds the requested {limit} row limit"
            ));
        }
        Ok(activity)
    }
}

impl UsageActivityBackend for crate::daemon_client::DaemonClient {
    fn usage_activity(&self, limit: usize) -> Result<UsageActivity, String> {
        crate::daemon_client::DaemonClient::usage_activity(self, limit)
            .map(|activity| UsageActivity {
                samples: activity.samples,
                sessions: activity.sessions,
            })
            .map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use blora_storage::SqliteStore;
    use std::io::Read;

    #[test]
    fn runtime_usage_backend_preserves_complete_empty_activity() {
        let runtime = blora_runtime::Runtime::new(SqliteStore::open_in_memory().unwrap());
        let activity = UsageActivityBackend::usage_activity(&runtime, 1).unwrap();
        assert!(activity.samples.is_empty());
        assert!(activity.sessions.is_empty());
    }

    #[test]
    fn runtime_usage_backend_allows_empty_activity_at_zero_limit() {
        let runtime = blora_runtime::Runtime::new(SqliteStore::open_in_memory().unwrap());
        let activity = UsageActivityBackend::usage_activity(&runtime, 0).unwrap();
        assert!(activity.samples.is_empty());
        assert!(activity.sessions.is_empty());
    }

    fn read_http_request(stream: &mut std::net::TcpStream) -> String {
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
    fn daemon_usage_backend_decodes_shared_context_activity_and_errors_on_truncation() {
        use std::io::Write;
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for (expected_path, body) in [
                (
                    "GET /health",
                    r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#,
                ),
                (
                    "GET /api/usage/activity?limit=8",
                    r#"{"truncated":false,"samples":[{"day":"2026-11-25","model":"test-model","session_id":"ses_usage","input_tokens":4,"output_tokens":2,"cached_tokens":1}],"sessions":[{"id":"ses_usage","created_at":"2026-11-01T00:00:00Z","updated_at":"2026-11-25T00:00:00Z"}]}"#,
                ),
                (
                    "GET /api/usage/activity?limit=1",
                    r#"{"truncated":true,"limit":1}"#,
                ),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_http_request(&mut stream);
                assert!(request.starts_with(expected_path), "{request}");
                if expected_path.contains("/api/") {
                    assert!(
                        request
                            .to_ascii_lowercase()
                            .contains("authorization: bearer usage-token")
                    );
                }
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let client = crate::daemon_client::DaemonClient::connect_with_token(
            endpoint,
            Some("usage-token".to_owned()),
        )
        .unwrap();
        let activity = UsageActivityBackend::usage_activity(&client, 8).unwrap();
        assert_eq!(activity.samples.len(), 1);
        assert_eq!(activity.samples[0].day.to_string(), "2026-11-25");
        assert_eq!(activity.sessions[0].id, "ses_usage");
        assert!(UsageActivityBackend::usage_activity(&client, 1).is_err());
        server.join().unwrap();
    }
}
