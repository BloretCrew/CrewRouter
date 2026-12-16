// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Local HTTP API. The Web UI only talks to this surface.

mod agents_api;
mod api_types;
mod app_routes;
mod assets;
mod attachments;
mod auth_api;
mod auth_policy;
mod client_state_api;
mod connector;
mod daemon_api;
mod error;
pub(crate) use api_types::{RunAccepted, TaskQuery};
pub(crate) use error::ApiError;
mod marketplace_api;
mod process_api;
mod run_controls;
mod run_recovery;
mod sdk;
mod server_runtime;
mod session_clients;
mod session_collection;
mod session_controls;
mod session_editor_workspace;
mod session_events;
mod session_inputs;
mod session_json;
mod session_lifecycle_api;
mod session_runs;
mod system_api;
mod tasks_api;
mod teams_api;
pub(crate) use session_collection::CreateBody;
use session_collection::{create_session, list_sessions};
use session_events::session_event_history;
pub(crate) use session_json::{SessionJson, TaskJson, task_json, to_json};
use session_runs::session_run_status;
mod usage_api;
mod web_access_api;
mod websocket;
mod workbench;
#[cfg(test)]
use daemon_api::{DaemonStopBody, status as daemon_status, stop as daemon_stop};
pub use sdk::serve_sdk_gateway;

use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::{Component, Path as FsPath, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Json;
use axum::Router;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap as HttpHeaderMap;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use blora_auth::PassportConfig;
use blora_runtime::{CancelToken, PermissionMode, RunOptions, Runtime};
use blora_session::{TranscriptItem, format_routing_switch, relative_zh};
#[cfg(test)]
use blora_storage::CreateSession;
use blora_storage::CreateTask;
use blora_types::{Mode, RunId, SessionId, TaskId};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::Digest;
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;
use tower_http::cors::CorsLayer;

#[derive(Clone)]
pub(crate) struct AppState {
    runtime: Arc<Runtime>,
    workspace: PathBuf,
    cancels: Arc<Mutex<HashMap<String, session_runs::ActiveRun>>>,
    require_auth: bool,
    passport: Option<PassportConfig>,
    device_attempts: Arc<Mutex<HashMap<String, auth_api::DeviceAttempt>>>,
    passport_sessions: Arc<Mutex<HashMap<String, (String, std::time::Instant)>>>,
    pub(crate) clients: Arc<Mutex<HashMap<String, session_clients::ClientLease>>>,
    run_admission: Arc<Mutex<()>>,
    shutdown: Option<tokio::sync::watch::Sender<bool>>,
    control_token: Option<String>,
    daemon_mode: bool,
    stopping: Arc<std::sync::atomic::AtomicBool>,
    pub(crate) connector: Arc<connector::ConnectorManager>,
}

pub async fn serve(
    runtime: Arc<Runtime>,
    bind: SocketAddr,
    workspace: PathBuf,
    require_auth: bool,
) -> Result<(), String> {
    server_runtime::serve_with_shutdown(
        runtime,
        bind,
        workspace,
        require_auth,
        std::future::pending(),
        None,
    )
    .await
}

pub async fn serve_with_shutdown<F>(
    runtime: Arc<Runtime>,
    bind: SocketAddr,
    workspace: PathBuf,
    require_auth: bool,
    shutdown: F,
) -> Result<(), String>
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    server_runtime::serve_with_shutdown(runtime, bind, workspace, require_auth, shutdown, None)
        .await
}

pub async fn serve_with_listener(
    runtime: Arc<Runtime>,
    listener: TcpListener,
    workspace: PathBuf,
    require_auth: bool,
) -> Result<(), String> {
    serve_with_listener_at(runtime, listener, workspace, require_auth, None).await
}

/// Home-aware variant: a non-default `connector_home` keeps the built-in
/// connector offline unless `BLORA_CONNECTOR_CONFIG` is set explicitly.
pub async fn serve_with_listener_at(
    runtime: Arc<Runtime>,
    listener: TcpListener,
    workspace: PathBuf,
    require_auth: bool,
    connector_home: Option<PathBuf>,
) -> Result<(), String> {
    server_runtime::serve_with_listener_and_control(
        runtime,
        listener,
        workspace,
        require_auth,
        std::future::pending(),
        None::<String>,
        None::<String>,
        connector_home,
    )
    .await
}

pub async fn serve_with_listener_and_control<F>(
    runtime: Arc<Runtime>,
    listener: TcpListener,
    workspace: PathBuf,
    require_auth: bool,
    shutdown: F,
    control_token: String,
    instance_id: String,
) -> Result<(), String>
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    serve_with_listener_and_control_at(
        runtime,
        listener,
        workspace,
        require_auth,
        shutdown,
        control_token,
        instance_id,
        None,
    )
    .await
}

/// Home-aware daemon variant used by the CLI.
pub async fn serve_with_listener_and_control_at<F>(
    runtime: Arc<Runtime>,
    listener: TcpListener,
    workspace: PathBuf,
    require_auth: bool,
    shutdown: F,
    control_token: String,
    instance_id: String,
    connector_home: Option<PathBuf>,
) -> Result<(), String>
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    server_runtime::serve_with_listener_and_control(
        runtime,
        listener,
        workspace,
        require_auth,
        shutdown,
        control_token,
        instance_id,
        connector_home,
    )
    .await
}

#[cfg(test)]
fn app(state: AppState) -> Router {
    app_with_instance(state, None)
}

#[cfg(test)]
fn app_with_instance(state: AppState, instance_id: Option<String>) -> Router {
    app_routes::build(state, instance_id)
}

pub(crate) use auth_policy::{
    cookie_value, current_user, ensure_session, passport_session_username,
};

#[cfg(test)]
#[path = "server/tests.rs"]
mod tests;
