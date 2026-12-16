// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! CrewRouter OAuth device-code flow (kept separate from Bloret PassPort).
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::{Duration, Instant};

use crate::{CrewError, OAuthCredential, normalize_base_url};

pub const CLIENT_ID: &str = "blora-agent";
pub const DEFAULT_SCOPE: &str = "gateway:invoke console:read keys:manage connector:manage";
pub const MODEL_ONLY_SCOPE: &str = "gateway:invoke console:read keys:manage";
pub const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
pub const DEVICE_CODE_PATH: &str = "/oauth/device/code";
pub const LEGACY_DEVICE_CODE_PATH: &str = "/oauth/device/authorize";

/// Scope set for a login. `remote = false` skips the high-risk connector scope.
#[must_use]
pub fn scope_for(remote: bool) -> &'static str {
    if remote {
        DEFAULT_SCOPE
    } else {
        MODEL_ONLY_SCOPE
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeviceCode {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub verification_uri_complete: String,
    pub expires_in: u64,
    pub interval: u64,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PollResult {
    Pending,
    SlowDown,
    Authorized(OAuthCredential),
}
/// Credentials for a connector registered through `/api/user/connectors/enroll`.
/// The raw `token` is only returned once by the server.
#[derive(Clone, PartialEq, Eq)]
pub struct ConnectorEnrollment {
    pub connector_id: String,
    pub token: String,
    pub ws_url: String,
    pub replaced_connector_id: Option<String>,
}
impl std::fmt::Debug for ConnectorEnrollment {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConnectorEnrollment")
            .field("connector_id", &self.connector_id)
            .field("token", &"[REDACTED]")
            .field("ws_url", &self.ws_url)
            .field("replaced_connector_id", &self.replaced_connector_id)
            .finish()
    }
}
fn form(s: &str) -> String {
    s.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}
fn json_response(
    response: Result<ureq::Response, ureq::Error>,
) -> std::result::Result<Value, CrewError> {
    let response = response.map_err(|e| match e {
        ureq::Error::Status(status, res) => {
            let body = res.into_string().unwrap_or_default();
            let value: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            CrewError {
                status,
                code: value
                    .get("error")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                message: value
                    .get("error_description")
                    .or_else(|| value.get("error"))
                    .and_then(Value::as_str)
                    .unwrap_or("OAuth request rejected")
                    .to_owned(),
            }
        }
        ureq::Error::Transport(e) => CrewError {
            status: 0,
            code: None,
            message: format!("Network error: {e}"),
        },
    })?;
    response.into_json().map_err(|e| CrewError {
        status: 0,
        code: None,
        message: e.to_string(),
    })
}
fn post_form(base: &str, path: &str, body: &str) -> std::result::Result<Value, CrewError> {
    post_form_with_timeout(base, path, body, std::time::Duration::from_secs(10))
}
fn post_form_with_timeout(
    base: &str,
    path: &str,
    body: &str,
    timeout: std::time::Duration,
) -> std::result::Result<Value, CrewError> {
    let url = format!("{}{}", base, path);
    let result = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(timeout)
        .build()
        .post(&url)
        .set("Content-Type", "application/x-www-form-urlencoded")
        .set("Accept", "application/json")
        .set("Origin", base)
        .set("Referer", &format!("{base}/"))
        .timeout(timeout)
        .send_string(body);
    if let Ok(response) = &result {
        if !(200..300).contains(&response.status()) {
            return Err(CrewError {
                status: response.status(),
                code: None,
                message: "OAuth request redirected".into(),
            });
        }
    }
    json_response(result)
}
fn post_json_bearer(
    base: &str,
    path: &str,
    bearer: &str,
    body: &Value,
) -> std::result::Result<Value, CrewError> {
    let url = format!("{}{}", base, path);
    let result = ureq::post(&url)
        .set("Content-Type", "application/json")
        .set("Accept", "application/json")
        .set("Authorization", &format!("Bearer {bearer}"))
        .set("User-Agent", "blora-agent/0.1 CrewRouter-client")
        .timeout(std::time::Duration::from_secs(15))
        .send_json(body.clone());
    json_response(result)
}
pub fn request_device_code(base_url: &str) -> std::result::Result<DeviceCode, CrewError> {
    request_device_code_with_scope(base_url, DEFAULT_SCOPE)
}
pub fn request_device_code_with_scope(
    base_url: &str,
    scope: &str,
) -> std::result::Result<DeviceCode, CrewError> {
    let base = normalize_base_url(base_url).map_err(|e| CrewError {
        status: 0,
        code: None,
        message: e.to_string(),
    })?;
    let body = format!("client_id={}&scope={}", form(CLIENT_ID), form(scope));
    let value = match post_form(&base, DEVICE_CODE_PATH, &body) {
        // Servers older than the consolidated OAuth contract only expose the
        // authorize path. Keep the fallback so mixed deployments still work.
        Err(error) if error.status == 404 => post_form(&base, LEGACY_DEVICE_CODE_PATH, &body)?,
        other => other?,
    };
    serde_json::from_value(value).map_err(|e| CrewError {
        status: 0,
        code: None,
        message: format!("Invalid device authorization response: {e}"),
    })
}

fn parse_credential(
    value: &Value,
    fallback_refresh: Option<String>,
) -> std::result::Result<OAuthCredential, CrewError> {
    let access = value
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| CrewError {
            status: 0,
            code: None,
            message: "OAuth response omitted access_token".into(),
        })?
        .to_owned();
    let refresh = value
        .get("refresh_token")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or(fallback_refresh);
    let expires = value
        .get("expires_in")
        .and_then(Value::as_i64)
        .map(|n| chrono::Utc::now().timestamp().saturating_add(n));
    let scope = value
        .get("scope")
        .and_then(Value::as_str)
        .unwrap_or(DEFAULT_SCOPE)
        .to_owned();
    let api_key_id = value
        .get("api_key_id")
        .and_then(Value::as_i64)
        .map(|id| id.to_string())
        .or_else(|| {
            value
                .get("api_key_id")
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
    Ok(OAuthCredential {
        client_id: CLIENT_ID.into(),
        access_token: access,
        refresh_token: refresh,
        expires_at: expires,
        scope,
        api_key_id,
    })
}

/// Exchange a refresh token for a fresh access token.
/// On success the rotated refresh token (when present) replaces the old one.
pub fn refresh_oauth(
    base_url: &str,
    credential: &OAuthCredential,
) -> std::result::Result<OAuthCredential, CrewError> {
    refresh_oauth_with_timeout(base_url, credential, std::time::Duration::from_secs(10))
}
pub(crate) fn refresh_oauth_with_timeout(
    base_url: &str,
    credential: &OAuthCredential,
    timeout: std::time::Duration,
) -> std::result::Result<OAuthCredential, CrewError> {
    let base = normalize_base_url(base_url).map_err(|e| CrewError {
        status: 0,
        code: None,
        message: e.to_string(),
    })?;
    let refresh = credential
        .refresh_token
        .as_deref()
        .ok_or_else(|| CrewError {
            status: 0,
            code: Some("invalid_grant".into()),
            message: "OAuth credential has no refresh token; sign in again".into(),
        })?;
    let body = format!(
        "client_id={}&grant_type=refresh_token&refresh_token={}",
        form(CLIENT_ID),
        form(refresh)
    );
    let value =
        post_form_with_timeout(&base, "/oauth/token", &body, timeout).map_err(|mut e| {
            // Never echo the refresh token in errors.
            e.message = e.message.replace(refresh, "[REDACTED]");
            e
        })?;
    parse_credential(&value, credential.refresh_token.clone())
}

/// Register a connector for this machine with the signed-in OAuth account.
pub fn enroll_connector(
    base_url: &str,
    access_token: &str,
    name: &str,
    platform: &str,
    version: &str,
    previous_connector_id: Option<&str>,
) -> std::result::Result<ConnectorEnrollment, CrewError> {
    let base = normalize_base_url(base_url).map_err(|e| CrewError {
        status: 0,
        code: None,
        message: e.to_string(),
    })?;
    let mut body = serde_json::json!({
        "name": name,
        "platform": platform,
        "version": version,
    });
    if let Some(previous) = previous_connector_id.filter(|id| !id.is_empty()) {
        body["previousConnectorId"] = Value::String(previous.to_owned());
    }
    let value = post_json_bearer(&base, "/api/user/connectors/enroll", access_token, &body)?;
    let field = |key: &str| {
        value
            .get(key)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    let connector_id = field("connectorId").ok_or_else(|| CrewError {
        status: 0,
        code: None,
        message: "Connector enrollment response omitted connectorId".into(),
    })?;
    let token = field("token").ok_or_else(|| CrewError {
        status: 0,
        code: None,
        message: "Connector enrollment response omitted token".into(),
    })?;
    let ws_url = field("wsUrl").unwrap_or_else(|| {
        format!(
            "{}/api/connectors/ws",
            base.replacen("http://", "ws://", 1)
                .replacen("https://", "wss://", 1)
        )
    });
    Ok(ConnectorEnrollment {
        connector_id,
        token,
        ws_url,
        replaced_connector_id: field("replacedConnectorId"),
    })
}
pub fn poll_device_code(
    base_url: &str,
    device: &DeviceCode,
) -> std::result::Result<PollResult, CrewError> {
    let base = normalize_base_url(base_url).map_err(|e| CrewError {
        status: 0,
        code: None,
        message: e.to_string(),
    })?;
    let body = format!(
        "client_id={}&device_code={}&grant_type={}",
        form(CLIENT_ID),
        form(&device.device_code),
        form(DEVICE_GRANT)
    );
    match post_form(&base, "/oauth/token", &body) {
        Ok(v) => Ok(PollResult::Authorized(parse_credential(&v, None)?)),
        Err(e) => match e.code.as_deref() {
            Some("authorization_pending") => Ok(PollResult::Pending),
            Some("slow_down") => Ok(PollResult::SlowDown),
            _ => Err(e),
        },
    }
}
pub fn poll_until_authorized(
    base: &str,
    device: &DeviceCode,
    cancel: &std::sync::atomic::AtomicBool,
) -> std::result::Result<OAuthCredential, CrewError> {
    let deadline = Instant::now() + Duration::from_secs(device.expires_in);
    let mut interval = device.interval.max(1);
    while Instant::now() < deadline {
        let until = Instant::now() + Duration::from_secs(interval);
        while Instant::now() < until {
            if cancel.load(std::sync::atomic::Ordering::Relaxed) {
                return Err(CrewError {
                    status: 0,
                    code: Some("cancelled".into()),
                    message: "Device authorization cancelled".into(),
                });
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        match poll_device_code(base, device)? {
            PollResult::Pending => {}
            PollResult::SlowDown => interval = interval.saturating_add(5),
            PollResult::Authorized(token) => return Ok(token),
        }
    }
    Err(CrewError {
        status: 400,
        code: Some("expired_token".into()),
        message: "Device code expired".into(),
    })
}
