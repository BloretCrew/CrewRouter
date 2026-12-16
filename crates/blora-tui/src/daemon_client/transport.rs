// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Authenticated JSON transport primitives for daemon API operations.

use super::*;

pub(super) fn encode_query_component(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(char::from(byte));
        } else {
            use std::fmt::Write;
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    encoded
}

impl DaemonClient {
    /// Run one request against the current connection. When the daemon moved
    /// (restart on an ephemeral port) or rotated its control token, re-read
    /// discovery once and retry so callers never observe a daemon restart.
    pub(super) fn execute<T>(
        &self,
        idempotent: bool,
        send: impl Fn(&Connection) -> Result<ureq::Response, ureq::Error>,
    ) -> Result<T, DaemonClientError>
    where
        T: for<'de> Deserialize<'de>,
    {
        let first = send(&self.connection_snapshot());
        match first {
            Ok(response) => decode_response(response),
            Err(error) if self.should_reconnect(&error, idempotent) => {
                if self.refresh_connection().is_ok() {
                    decode_result(send(&self.connection_snapshot()))
                } else {
                    decode_result(Err(error))
                }
            }
            Err(error) => decode_result(Err(error)),
        }
    }

    pub(super) fn get_json<T: for<'de> Deserialize<'de>>(
        &self,
        path: &str,
    ) -> Result<T, DaemonClientError> {
        self.execute(true, |connection| {
            let mut request = self.agent.get(&format!("{}{path}", connection.base_url));
            if let Some(token) = &connection.bearer_token {
                request = request.set("Authorization", &format!("Bearer {token}"));
            }
            request.call()
        })
    }

    pub(super) fn post_json<T: for<'de> Deserialize<'de>>(
        &self,
        path: &str,
        body: &Value,
    ) -> Result<T, DaemonClientError> {
        self.execute(false, |connection| {
            let mut request = self.agent.post(&format!("{}{path}", connection.base_url));
            if let Some(token) = &connection.bearer_token {
                request = request.set("Authorization", &format!("Bearer {token}"));
            }
            request.send_json(body)
        })
    }

    pub(super) fn put_json<T: for<'de> Deserialize<'de>>(
        &self,
        path: &str,
        body: &Value,
    ) -> Result<T, DaemonClientError> {
        self.execute(false, |connection| {
            let mut request = self.agent.put(&format!("{}{path}", connection.base_url));
            if let Some(token) = &connection.bearer_token {
                request = request.set("Authorization", &format!("Bearer {token}"));
            }
            request.send_json(body)
        })
    }

    pub(super) fn post_empty_json<T: for<'de> Deserialize<'de>>(
        &self,
        path: &str,
    ) -> Result<T, DaemonClientError> {
        self.execute(false, |connection| {
            let mut request = self.agent.post(&format!("{}{path}", connection.base_url));
            if let Some(token) = &connection.bearer_token {
                request = request.set("Authorization", &format!("Bearer {token}"));
            }
            request.send_string("{}")
        })
    }

    pub(super) fn delete_json<T: for<'de> Deserialize<'de>>(
        &self,
        path: &str,
    ) -> Result<T, DaemonClientError> {
        self.execute(false, |connection| {
            let mut request = self
                .agent
                .request("DELETE", &format!("{}{path}", connection.base_url));
            if let Some(token) = &connection.bearer_token {
                request = request.set("Authorization", &format!("Bearer {token}"));
            }
            request.call()
        })
    }
}

fn decode_result<T: for<'de> Deserialize<'de>>(
    response: Result<ureq::Response, ureq::Error>,
) -> Result<T, DaemonClientError> {
    match response {
        Ok(response) => decode_response(response),
        Err(ureq::Error::Status(status, response)) => Err(DaemonClientError::Http {
            status,
            message: response.into_string().unwrap_or_default(),
        }),
        Err(error) => Err(DaemonClientError::Transport(error.to_string())),
    }
}

fn decode_response<T: for<'de> Deserialize<'de>>(
    response: ureq::Response,
) -> Result<T, DaemonClientError> {
    response
        .into_json()
        .map_err(|error| DaemonClientError::Decode(error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::encode_query_component;

    #[test]
    fn query_component_encodes_utf8_and_reserved_bytes() {
        assert_eq!(
            encode_query_component("a b/中文?"),
            "a%20b%2F%E4%B8%AD%E6%96%87%3F"
        );
        assert_eq!(encode_query_component("safe-_.~09"), "safe-_.~09");
    }
}
