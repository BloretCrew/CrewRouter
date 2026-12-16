// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Built-in CrewRouter connector lifecycle, pairing API, and outbound WebSocket worker.

pub(crate) mod config;
mod rpc;
#[cfg(unix)]
mod terminal;
mod transport;

use crate::{ApiError, AppState};
use axum::extract::State;
use axum::routing::{get, post};
use axum::{Json, Router};
use config::{
    ConnectorConfigFile, derive_ws_url, read_config_file, redact_token, remove_config_file,
    resolve_config_path, validate_server_url, write_config_file,
};
use rpc::RpcContext;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{Notify, watch};
use transport::{SessionOutcome, run_ws_session};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ConnectorState {
    Unpaired,
    Connecting,
    Online,
    Reconnecting,
    Revoked,
    Offline,
    Error,
}

impl ConnectorState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Unpaired => "unpaired",
            Self::Connecting => "connecting",
            Self::Online => "online",
            Self::Reconnecting => "reconnecting",
            Self::Revoked => "revoked",
            Self::Offline => "offline",
            Self::Error => "error",
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectorStatusSnapshot {
    pub paired: bool,
    pub state: &'static str,
    pub connected: bool,
    pub connector_id: Option<String>,
    pub name: Option<String>,
    pub server: Option<String>,
    pub ws_url: Option<String>,
    pub token_preview: Option<String>,
    pub paired_at: Option<String>,
    pub connected_at: Option<String>,
    pub last_heartbeat_at: Option<String>,
    pub last_error: Option<String>,
    pub reconnect_attempt: u32,
    pub config_path: String,
}

struct ConnectorInner {
    config_path: PathBuf,
    config: Option<ConnectorConfigFile>,
    state: ConnectorState,
    connected_at: Option<String>,
    last_heartbeat_at: Option<String>,
    last_error: Option<String>,
    reconnect_attempt: u32,
    active_stop: Option<Arc<AtomicBool>>,
    enabled: bool,
    paused: bool,
}

pub(crate) struct ConnectorManager {
    inner: Mutex<ConnectorInner>,
    wake: Notify,
    started_at: std::time::Instant,
}

fn connector_enabled_for_home(
    enabled: bool,
    isolated_home: bool,
    explicitly_configured: bool,
) -> bool {
    enabled && (explicitly_configured || !isolated_home)
}

impl ConnectorManager {
    pub(crate) fn new(config_path: PathBuf, enabled: bool) -> Arc<Self> {
        let mut inner = ConnectorInner {
            config_path: config_path.clone(),
            config: None,
            state: ConnectorState::Unpaired,
            connected_at: None,
            last_heartbeat_at: None,
            last_error: None,
            reconnect_attempt: 0,
            active_stop: None,
            enabled,
            paused: false,
        };
        if enabled {
            reload_inner_from_disk(&mut inner);
        }
        Arc::new(Self {
            inner: Mutex::new(inner),
            wake: Notify::new(),
            started_at: std::time::Instant::now(),
        })
    }

    pub(crate) fn from_env(enabled: bool) -> Arc<Self> {
        Self::from_env_for_home(enabled, None)
    }

    /// `home` is the resolved Blora daemon home. Non-default homes are treated
    /// as isolated profiles and do not auto-connect the shared connector
    /// configured under `~/.config/blora/connector.json` unless
    /// `BLORA_CONNECTOR_CONFIG` is set explicitly.
    pub(crate) fn from_env_for_home(enabled: bool, home: Option<&Path>) -> Arc<Self> {
        let explicit_config =
            std::env::var_os("BLORA_CONNECTOR_CONFIG").is_some_and(|value| !value.is_empty());
        let isolated_home = home.is_some_and(|home| home != config::default_home());
        let connector_enabled = connector_enabled_for_home(enabled, isolated_home, explicit_config);
        let manager = Self::new(resolve_config_path(), connector_enabled);
        if enabled && !connector_enabled {
            // A throwaway/test home must not hijack the user's shared connector.
            // The TUI/web status surfaces this message instead of silently
            // connecting with the global connector.json.
            let mut inner = manager
                .inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            inner.last_error = Some(
                "临时 home 不自动连接共享连接器；如需启用请显式设置 BLORA_CONNECTOR_CONFIG"
                    .to_owned(),
            );
        }
        manager
    }

    /// Milliseconds since this manager (that is, the daemon process) started.
    pub(crate) fn uptime_ms(&self) -> u64 {
        u64::try_from(self.started_at.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    pub(crate) fn snapshot(&self) -> ConnectorStatusSnapshot {
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let cfg = inner.config.as_ref();
        let paired = cfg.is_some_and(|c| c.token.as_deref().is_some_and(|t| !t.is_empty()));
        ConnectorStatusSnapshot {
            paired,
            state: inner.state.as_str(),
            connected: inner.state == ConnectorState::Online,
            connector_id: cfg.and_then(|c| c.connector_id.clone()),
            name: cfg.and_then(|c| c.name.clone()),
            server: cfg.and_then(|c| c.server.clone()),
            ws_url: cfg.and_then(|c| c.ws_url.clone()),
            token_preview: cfg
                .and_then(|c| c.token.as_deref())
                .filter(|t| !t.is_empty())
                .map(redact_token),
            paired_at: cfg.and_then(|c| c.paired_at.clone()),
            connected_at: inner.connected_at.clone(),
            last_heartbeat_at: inner.last_heartbeat_at.clone(),
            last_error: inner.last_error.clone(),
            reconnect_attempt: inner.reconnect_attempt,
            config_path: inner.config_path.display().to_string(),
        }
    }

    /// Import credentials obtained elsewhere (OAuth enrollment) and start the
    /// managed connection. Shared by the HTTP endpoint and the Web workbench.
    pub(crate) fn import_credentials(
        &self,
        server: &str,
        connector_id: &str,
        token: &str,
        ws_url: Option<&str>,
        name: Option<&str>,
    ) -> Result<(), String> {
        let server = validate_server_url(server)?;
        let connector_id = connector_id.trim();
        if !valid_connector_id(connector_id) {
            return Err("连接器 ID 格式无效".to_owned());
        }
        let token = token.trim();
        if token.is_empty() || token.len() > 4096 || token.chars().any(char::is_control) {
            return Err("连接器令牌无效".to_owned());
        }
        let ws_url = derive_ws_url(&server, ws_url)?;
        let name = name
            .map(|name| name.trim().to_owned())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| {
                std::env::var("HOSTNAME")
                    .or_else(|_| std::env::var("COMPUTERNAME"))
                    .unwrap_or_else(|_| "blora-workstation".to_owned())
            });
        let config_path = {
            let inner = self
                .inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            inner.config_path.clone()
        };
        let cfg = ConnectorConfigFile {
            server: Some(server),
            ws_url: Some(ws_url),
            connector_id: Some(connector_id.to_owned()),
            name: Some(name),
            token: Some(token.to_owned()),
            paired_at: Some(chrono::Utc::now().to_rfc3339()),
        };
        write_config_file(&config_path, &cfg)?;
        self.apply_paired_config(cfg);
        Ok(())
    }

    pub(crate) fn trigger_reconnect(&self) {
        {
            let mut inner = self
                .inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            reload_inner_from_disk(&mut inner);
            inner.reconnect_attempt = 0;
            inner.last_error = None;
            inner.paused = false;
            if inner.config.is_some() {
                inner.state = ConnectorState::Connecting;
            }
            if let Some(flag) = inner.active_stop.take() {
                flag.store(true, Ordering::Relaxed);
            }
        }
        self.wake.notify_one();
    }

    fn apply_paired_config(&self, cfg: ConnectorConfigFile) {
        {
            let mut inner = self
                .inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            inner.config = Some(cfg);
            inner.state = ConnectorState::Connecting;
            inner.connected_at = None;
            inner.last_heartbeat_at = None;
            inner.last_error = None;
            inner.reconnect_attempt = 0;
            inner.paused = false;
            if let Some(flag) = inner.active_stop.take() {
                flag.store(true, Ordering::Relaxed);
            }
        }
        self.wake.notify_one();
    }

    fn clear_config(&self) -> Result<(), String> {
        let path = {
            let mut inner = self
                .inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            inner.config = None;
            inner.state = ConnectorState::Unpaired;
            inner.connected_at = None;
            inner.last_heartbeat_at = None;
            inner.last_error = None;
            inner.reconnect_attempt = 0;
            inner.paused = false;
            if let Some(flag) = inner.active_stop.take() {
                flag.store(true, Ordering::Relaxed);
            }
            inner.config_path.clone()
        };
        remove_config_file(&path)?;
        self.wake.notify_one();
        Ok(())
    }

    /// Stop the WebSocket but keep credentials, so `connector start` can
    /// reconnect later. Distinct from unpair, which deletes `connector.json`.
    pub(crate) fn pause(&self) -> Result<(), String> {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if inner.config.is_none() {
            return Err("尚未配对 CrewRouter 连接器".to_owned());
        }
        inner.paused = true;
        if let Some(flag) = inner.active_stop.take() {
            flag.store(true, Ordering::Relaxed);
        }
        inner.state = ConnectorState::Offline;
        inner.connected_at = None;
        drop(inner);
        self.wake.notify_one();
        Ok(())
    }

    pub(crate) fn stop_active(&self) {
        let mut inner = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(flag) = inner.active_stop.take() {
            flag.store(true, Ordering::Relaxed);
        }
        if inner.config.is_some() {
            inner.state = ConnectorState::Offline;
        }
        self.wake.notify_one();
    }
}

fn reload_inner_from_disk(inner: &mut ConnectorInner) {
    match read_config_file(&inner.config_path) {
        Ok(Some(cfg)) if cfg.token.as_deref().is_some_and(|t| !t.is_empty()) => {
            inner.config = Some(cfg);
            if matches!(
                inner.state,
                ConnectorState::Unpaired | ConnectorState::Error
            ) {
                inner.state = ConnectorState::Connecting;
            }
            inner.last_error = None;
        }
        Ok(_) => {
            inner.config = None;
            inner.state = ConnectorState::Unpaired;
            inner.connected_at = None;
            inner.last_heartbeat_at = None;
            inner.last_error = None;
        }
        Err(err) => {
            inner.config = None;
            inner.state = ConnectorState::Error;
            inner.last_error = Some(err);
        }
    }
}

pub(crate) fn spawn_connector_task(
    state: AppState,
    mut shutdown: watch::Receiver<bool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let manager = state.connector.clone();
        loop {
            if *shutdown.borrow() {
                manager.stop_active();
                break;
            }

            let target = {
                let mut inner = manager
                    .inner
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if !inner.enabled || inner.paused || matches!(inner.state, ConnectorState::Revoked)
                {
                    None
                } else if let Some(cfg) = inner.config.clone() {
                    let token = cfg.token.clone().unwrap_or_default();
                    let ws_url = cfg.ws_url.clone().or_else(|| {
                        cfg.server
                            .as_deref()
                            .and_then(|s| derive_ws_url(s, None).ok())
                    });
                    match (token.is_empty(), ws_url) {
                        (false, Some(ws)) => {
                            let stop_flag = Arc::new(AtomicBool::new(false));
                            inner.active_stop = Some(stop_flag.clone());
                            inner.state = if inner.reconnect_attempt > 0 {
                                ConnectorState::Reconnecting
                            } else {
                                ConnectorState::Connecting
                            };
                            Some((
                                ws,
                                token,
                                cfg.connector_id.unwrap_or_else(|| "conn_local".to_owned()),
                                cfg.name.unwrap_or_else(|| "blora-workstation".to_owned()),
                                stop_flag,
                            ))
                        }
                        _ => {
                            inner.state = ConnectorState::Error;
                            inner.last_error = Some("连接器配置缺少 token 或 wsUrl".to_owned());
                            None
                        }
                    }
                } else {
                    None
                }
            };

            let Some((ws_url, token, connector_id, connector_name, stop_flag)) = target else {
                tokio::select! {
                    _ = manager.wake.notified() => {},
                    res = shutdown.changed() => {
                        if res.is_err() || *shutdown.borrow() {
                            manager.stop_active();
                            break;
                        }
                    }
                }
                continue;
            };

            let app_clone = state.clone();
            let mgr_online = manager.clone();
            let mgr_hb = manager.clone();
            let stop_for_task = stop_flag.clone();

            let mut session_handle = tokio::task::spawn_blocking(move || {
                let mut rpc = RpcContext::new(app_clone, connector_id, connector_name);
                run_ws_session(
                    &ws_url,
                    &token,
                    &mut rpc,
                    &stop_for_task,
                    &|| {
                        let mut inner = mgr_online
                            .inner
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        inner.state = ConnectorState::Online;
                        inner.connected_at = Some(chrono::Utc::now().to_rfc3339());
                        inner.last_heartbeat_at = inner.connected_at.clone();
                        inner.last_error = None;
                        inner.reconnect_attempt = 0;
                    },
                    &|| {
                        let mut inner = mgr_hb
                            .inner
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        inner.last_heartbeat_at = Some(chrono::Utc::now().to_rfc3339());
                    },
                )
            });

            let outcome = loop {
                tokio::select! {
                    res = &mut session_handle => {
                        break res.unwrap_or_else(|e| SessionOutcome::Disconnected(e.to_string()));
                    }
                    res = shutdown.changed() => {
                        if res.is_err() || *shutdown.borrow() {
                            stop_flag.store(true, Ordering::Relaxed);
                            let out = session_handle.await.unwrap_or(SessionOutcome::Stopped);
                            break out;
                        }
                    }
                }
            };

            let backoff = {
                let mut inner = manager
                    .inner
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                inner.active_stop = None;
                inner.connected_at = None;
                match outcome {
                    SessionOutcome::Stopped => None,
                    SessionOutcome::Revoked(reason) => {
                        inner.state = ConnectorState::Revoked;
                        inner.last_error = Some(reason);
                        None
                    }
                    SessionOutcome::Disconnected(reason) => {
                        if inner.config.is_none() || *shutdown.borrow() {
                            None
                        } else {
                            inner.reconnect_attempt = inner.reconnect_attempt.saturating_add(1);
                            inner.state = ConnectorState::Reconnecting;
                            inner.last_error = Some(reason);
                            let shift = inner.reconnect_attempt.saturating_sub(1).min(5);
                            let base_ms = 1000u64.saturating_mul(1u64 << shift).min(30_000);
                            let jitter_ms =
                                u64::from((chrono::Utc::now().timestamp_subsec_millis()) % 500);
                            Some(Duration::from_millis(base_ms + jitter_ms))
                        }
                    }
                }
            };

            if let Some(delay) = backoff {
                tokio::select! {
                    _ = tokio::time::sleep(delay) => {},
                    _ = manager.wake.notified() => {},
                    res = shutdown.changed() => {
                        if res.is_err() || *shutdown.borrow() {
                            manager.stop_active();
                            break;
                        }
                    }
                }
            }
        }
    })
}

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/connector/status", get(status_handler))
        .route(
            "/api/connector/pair",
            post(pair_handler).delete(unpair_handler),
        )
        .route("/api/connector/reconnect", post(reconnect_handler))
        .route("/api/connector/import", post(import_handler))
        .route("/api/connector/pause", post(pause_handler))
}

async fn status_handler(State(state): State<AppState>) -> Json<ConnectorStatusSnapshot> {
    Json(state.connector.snapshot())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairRequestBody {
    server: String,
    code: String,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairServerResponse {
    connector_id: Option<String>,
    token: Option<String>,
    ws_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImportRequestBody {
    server: String,
    connector_id: String,
    token: String,
    #[serde(default)]
    ws_url: Option<String>,
    #[serde(default)]
    name: Option<String>,
}

fn valid_connector_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Import credentials registered by an OAuth login (`/api/user/connectors/enroll`)
/// without a pairing code. The token is only available once, so the caller
/// hands it over directly.
async fn import_handler(
    State(state): State<AppState>,
    Json(body): Json<ImportRequestBody>,
) -> Result<Json<ConnectorStatusSnapshot>, ApiError> {
    state
        .connector
        .import_credentials(
            &body.server,
            &body.connector_id,
            &body.token,
            body.ws_url.as_deref(),
            body.name.as_deref(),
        )
        .map_err(ApiError)?;
    Ok(Json(state.connector.snapshot()))
}

async fn pair_handler(
    State(state): State<AppState>,
    Json(body): Json<PairRequestBody>,
) -> Result<Json<ConnectorStatusSnapshot>, ApiError> {
    let server_origin = validate_server_url(&body.server).map_err(ApiError)?;
    let code = body.code.trim().to_owned();
    if code.is_empty() {
        return Err(ApiError("配对码不能为空".to_owned()));
    }
    let name = body
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            std::env::var("HOSTNAME")
                .or_else(|_| std::env::var("COMPUTERNAME"))
                .unwrap_or_else(|_| "blora-workstation".to_owned())
        });

    let config_path = {
        let inner = state
            .connector
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        inner.config_path.clone()
    };

    let pair_server = server_origin.clone();
    let pair_name = name.clone();
    let cfg = tokio::task::spawn_blocking(move || -> Result<ConnectorConfigFile, String> {
        let pair_url = format!("{pair_server}/api/connectors/pair");
        let payload = serde_json::json!({
            "code": code,
            "name": pair_name,
            "platform": std::env::consts::OS,
            "version": env!("CARGO_PKG_VERSION"),
        });
        let response = match ureq::post(&pair_url)
            .timeout(Duration::from_secs(15))
            .set("content-type", "application/json")
            .set("accept", "application/json")
            .send_json(payload)
        {
            Ok(resp) => resp,
            Err(ureq::Error::Status(status, resp)) => {
                let text = resp.into_string().unwrap_or_default();
                let detail = serde_json::from_str::<serde_json::Value>(&text)
                    .ok()
                    .and_then(|v| {
                        v.get("message")
                            .or_else(|| v.get("error"))
                            .and_then(|m| m.as_str())
                            .map(str::to_owned)
                    })
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| {
                        if text.trim().is_empty() {
                            format!("HTTP {status}")
                        } else {
                            text
                        }
                    });
                return Err(format!("配对被服务端拒绝 ({status}): {detail}"));
            }
            Err(err) => return Err(format!("配对请求失败: {err}")),
        };
        let parsed: PairServerResponse = response
            .into_json()
            .map_err(|err| format!("解析配对响应失败: {err}"))?;
        let connector_id = parsed
            .connector_id
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "配对响应缺少 connectorId".to_owned())?;
        let token = parsed
            .token
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "配对响应缺少 token".to_owned())?;
        let ws_url = derive_ws_url(&pair_server, parsed.ws_url.as_deref())?;
        let cfg = ConnectorConfigFile {
            server: Some(pair_server),
            ws_url: Some(ws_url),
            connector_id: Some(connector_id),
            name: Some(pair_name),
            token: Some(token),
            paired_at: Some(chrono::Utc::now().to_rfc3339()),
        };
        write_config_file(&config_path, &cfg)?;
        Ok(cfg)
    })
    .await
    .map_err(|e| ApiError(e.to_string()))?
    .map_err(ApiError)?;

    state.connector.apply_paired_config(cfg);
    Ok(Json(state.connector.snapshot()))
}

async fn reconnect_handler(
    State(state): State<AppState>,
) -> Result<Json<ConnectorStatusSnapshot>, ApiError> {
    state.connector.trigger_reconnect();
    let snap = state.connector.snapshot();
    if !snap.paired {
        return Err(ApiError("尚未配对 CrewRouter 连接器".to_owned()));
    }
    Ok(Json(snap))
}

async fn pause_handler(
    State(state): State<AppState>,
) -> Result<Json<ConnectorStatusSnapshot>, ApiError> {
    state.connector.pause().map_err(ApiError)?;
    Ok(Json(state.connector.snapshot()))
}

async fn unpair_handler(
    State(state): State<AppState>,
) -> Result<Json<ConnectorStatusSnapshot>, ApiError> {
    state.connector.clear_config().map_err(ApiError)?;
    Ok(Json(state.connector.snapshot()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isolated_home_does_not_connect_the_shared_connector() {
        assert!(connector_enabled_for_home(true, false, false));
        assert!(!connector_enabled_for_home(true, true, false));
        assert!(connector_enabled_for_home(true, true, true));
        assert!(!connector_enabled_for_home(false, false, true));
    }

    #[test]
    fn default_home_is_dot_blora() {
        assert_eq!(
            config::default_home()
                .file_name()
                .and_then(|name| name.to_str()),
            Some(".blora")
        );
    }
    use axum::extract::ws::{Message as AxumWsMsg, WebSocketUpgrade};
    use axum::http::HeaderMap;
    use axum::response::IntoResponse;
    use blora_runtime::Runtime;
    use blora_storage::SqliteStore;
    use std::collections::HashMap;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn built_in_connector_pairs_connects_and_serves_rpc() {
        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("connector.json");
        let saw_auth = Arc::new(Mutex::new(None::<String>));
        let saw_hello = Arc::new(AtomicBool::new(false));
        let saw_sessions = Arc::new(AtomicBool::new(false));

        let saw_auth_srv = saw_auth.clone();
        let saw_hello_srv = saw_hello.clone();
        let saw_sessions_srv = saw_sessions.clone();

        let relay_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay_addr = relay_listener.local_addr().unwrap();
        let relay_origin = format!("http://{relay_addr}");
        let ws_url = format!("ws://{relay_addr}/api/connectors/ws");

        let relay_router = Router::new()
            .route(
                "/api/connectors/pair",
                post(move || {
                    let ws_url = ws_url.clone();
                    async move {
                        Json(serde_json::json!({
                            "connectorId": "conn_test_1",
                            "token": "crc_test_secret_token",
                            "wsUrl": ws_url,
                        }))
                    }
                }),
            )
            .route(
                "/api/connectors/ws",
                get(move |headers: HeaderMap, ws: WebSocketUpgrade| {
                    let auth = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned);
                    *saw_auth_srv.lock().unwrap() = auth;
                    let saw_hello = saw_hello_srv.clone();
                    let saw_sessions = saw_sessions_srv.clone();
                    async move {
                        ws.on_upgrade(move |mut socket| async move {
                            while let Some(Ok(msg)) = socket.recv().await {
                                if let AxumWsMsg::Text(text) = msg {
                                    let val: serde_json::Value =
                                        serde_json::from_str(&text).unwrap();
                                    if val["method"] == "hello" {
                                        saw_hello.store(true, Ordering::SeqCst);
                                        let resp = serde_json::json!({
                                            "type": "response",
                                            "id": val["id"],
                                            "ok": true,
                                            "result": { "protocolVersion": "1.0" }
                                        });
                                        let _ = socket
                                            .send(AxumWsMsg::Text(resp.to_string().into()))
                                            .await;
                                        let list_req = serde_json::json!({
                                            "type": "request",
                                            "id": "req_list_1",
                                            "method": "sessions.list",
                                            "params": {}
                                        });
                                        let _ = socket
                                            .send(AxumWsMsg::Text(list_req.to_string().into()))
                                            .await;
                                    } else if val["type"] == "response"
                                        && val["id"] == "req_list_1"
                                        && val["ok"] == true
                                    {
                                        saw_sessions.store(true, Ordering::SeqCst);
                                    }
                                }
                            }
                        })
                        .into_response()
                    }
                }),
            );

        let relay_task = tokio::spawn(async move {
            axum::serve(relay_listener, relay_router).await.unwrap();
        });

        let store = SqliteStore::open_in_memory().unwrap();
        let runtime = Arc::new(Runtime::new(store));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let state = AppState {
            runtime,
            workspace: dir.path().to_path_buf(),
            cancels: Arc::new(Mutex::new(HashMap::new())),
            require_auth: false,
            passport: None,
            device_attempts: Arc::new(Mutex::new(HashMap::new())),
            passport_sessions: Arc::new(Mutex::new(HashMap::new())),
            clients: Arc::new(Mutex::new(HashMap::new())),
            run_admission: Arc::new(Mutex::new(())),
            shutdown: Some(shutdown_tx.clone()),
            control_token: None,
            daemon_mode: false,
            stopping: Arc::new(AtomicBool::new(false)),
            connector: ConnectorManager::new(config_path.clone(), true),
        };
        let connector_task = spawn_connector_task(state.clone(), shutdown_rx);

        assert_eq!(state.connector.snapshot().state, "unpaired");

        let Json(paired_snap) = pair_handler(
            State(state.clone()),
            Json(PairRequestBody {
                server: relay_origin,
                code: "123456".to_owned(),
                name: Some("dev-box".to_owned()),
            }),
        )
        .await
        .unwrap_or_else(|e| panic!("pair failed: {}", e.0));
        assert!(paired_snap.paired);
        assert!(config_path.exists());

        let mut became_online = false;
        for _ in 0..40 {
            if state.connector.snapshot().connected && saw_sessions.load(Ordering::SeqCst) {
                became_online = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            became_online,
            "connector did not come online and handle RPC"
        );
        assert_eq!(
            saw_auth.lock().unwrap().as_deref(),
            Some("Bearer crc_test_secret_token")
        );
        assert!(saw_hello.load(Ordering::SeqCst));

        let Json(unpaired_snap) = unpair_handler(State(state.clone()))
            .await
            .unwrap_or_else(|e| panic!("unpair failed: {}", e.0));
        assert!(!unpaired_snap.paired);
        assert_eq!(unpaired_snap.state, "unpaired");
        assert!(!config_path.exists());

        shutdown_tx.send_replace(true);
        let _ = connector_task.await;
        relay_task.abort();
    }

    fn state_with(dir: &std::path::Path, config_path: PathBuf) -> AppState {
        let store = SqliteStore::open_in_memory().unwrap();
        AppState {
            runtime: Arc::new(Runtime::new(store)),
            workspace: dir.to_path_buf(),
            cancels: Arc::new(Mutex::new(HashMap::new())),
            require_auth: false,
            passport: None,
            device_attempts: Arc::new(Mutex::new(HashMap::new())),
            passport_sessions: Arc::new(Mutex::new(HashMap::new())),
            clients: Arc::new(Mutex::new(HashMap::new())),
            run_admission: Arc::new(Mutex::new(())),
            shutdown: None,
            control_token: None,
            daemon_mode: false,
            stopping: Arc::new(AtomicBool::new(false)),
            connector: ConnectorManager::new(config_path, true),
        }
    }

    #[tokio::test]
    async fn import_writes_private_config_and_marks_paired() {
        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("connector.json");
        let state = state_with(dir.path(), config_path.clone());
        let Json(snapshot) = import_handler(
            State(state.clone()),
            Json(ImportRequestBody {
                server: "https://crew.example.com".into(),
                connector_id: "conn_imported".into(),
                token: "crc_imported_secret".into(),
                ws_url: None,
                name: Some("imported-box".into()),
            }),
        )
        .await
        .unwrap_or_else(|error| panic!("import failed: {}", error.0));
        assert!(snapshot.paired);
        assert_eq!(snapshot.state, "connecting");
        assert_eq!(snapshot.connector_id.as_deref(), Some("conn_imported"));
        assert_eq!(
            snapshot.ws_url.as_deref(),
            Some("wss://crew.example.com/api/connectors/ws")
        );
        assert!(
            !snapshot
                .token_preview
                .as_deref()
                .unwrap_or_default()
                .contains("secret")
        );
        let raw = std::fs::read_to_string(&config_path).unwrap();
        assert!(raw.contains("crc_imported_secret"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&config_path)
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
    }

    #[tokio::test]
    async fn pause_keeps_credentials_and_reconnect_resumes() {
        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("connector.json");
        let state = state_with(dir.path(), config_path.clone());
        let Json(_) = import_handler(
            State(state.clone()),
            Json(ImportRequestBody {
                server: "https://crew.example.com".into(),
                connector_id: "conn_paused".into(),
                token: "crc_paused".into(),
                ws_url: None,
                name: Some("paused-box".into()),
            }),
        )
        .await
        .unwrap_or_else(|error| panic!("import failed: {}", error.0));
        assert_eq!(state.connector.snapshot().state, "connecting");

        let Json(paused) = pause_handler(State(state.clone()))
            .await
            .unwrap_or_else(|error| panic!("pause failed: {}", error.0));
        assert_eq!(paused.state, "offline");
        assert!(paused.paired);
        assert!(config_path.exists());

        state.connector.trigger_reconnect();
        assert_eq!(state.connector.snapshot().state, "connecting");
    }

    #[tokio::test]
    async fn import_rejects_invalid_urls_ids_and_tokens() {
        let dir = tempfile::tempdir().unwrap();
        let state = state_with(dir.path(), dir.path().join("connector.json"));
        let body = |server: &str, connector_id: &str, token: &str, ws_url: Option<&str>| {
            ImportRequestBody {
                server: server.into(),
                connector_id: connector_id.into(),
                token: token.into(),
                ws_url: ws_url.map(str::to_owned),
                name: None,
            }
        };
        assert!(
            import_handler(
                State(state.clone()),
                Json(body("http://remote.example.com", "conn_x", "crc", None))
            )
            .await
            .is_err()
        );
        assert!(
            import_handler(
                State(state.clone()),
                Json(body("https://crew.example.com", "bad id", "crc", None))
            )
            .await
            .is_err()
        );
        assert!(
            import_handler(
                State(state.clone()),
                Json(body(
                    "https://crew.example.com",
                    "conn_x",
                    "crc",
                    Some("ws://remote.example.com/ws")
                ))
            )
            .await
            .is_err()
        );
        assert!(
            import_handler(
                State(state),
                Json(body("https://crew.example.com", "conn_x", "   ", None))
            )
            .await
            .is_err()
        );
    }
}
