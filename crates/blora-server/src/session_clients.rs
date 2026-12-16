// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session-scoped client lease registration and heartbeat APIs.

use super::*;

#[derive(Clone)]
pub(crate) struct ClientLease {
    pub(crate) session_id: String,
    pub(crate) expires_at: std::time::Instant,
}

pub(crate) const CLIENT_LEASE_TTL: Duration = Duration::from_secs(30);

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/sessions/{id}/clients",
            get(session_clients).post(connect_session_client),
        )
        .route(
            "/api/sessions/{id}/clients/{client_id}",
            post(heartbeat_session_client).delete(disconnect_session_client),
        )
        .route(
            "/api/sessions/{id}/clients/{client_id}/leave",
            axum::routing::on(
                axum::routing::MethodFilter::DELETE,
                disconnect_and_count_session_clients,
            ),
        )
        .route(
            "/api/sessions/{id}/clients/{client_id}/exit",
            post(exit_session_client),
        )
}

#[derive(Serialize)]
pub(super) struct ClientCount {
    session_id: String,
    clients: usize,
}

#[derive(Serialize)]
pub(super) struct ClientId {
    client_id: String,
    lease_seconds: u64,
}

pub(super) async fn connect_session_client(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<ClientId>, ApiError> {
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &session_id)?;
    let client_id = SessionId::generate().to_string();
    let mut clients = state
        .clients
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let now = std::time::Instant::now();
    clients.retain(|_, lease| lease.expires_at > now);
    clients.insert(
        client_id.clone(),
        ClientLease {
            session_id: id,
            expires_at: now + CLIENT_LEASE_TTL,
        },
    );
    Ok(Json(ClientId {
        client_id,
        lease_seconds: CLIENT_LEASE_TTL.as_secs(),
    }))
}

pub(super) async fn heartbeat_session_client(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path((id, client_id)): Path<(String, String)>,
) -> Result<Json<ClientId>, ApiError> {
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &session_id)?;
    let mut clients = state
        .clients
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let now = std::time::Instant::now();
    clients.retain(|_, lease| lease.expires_at > now);
    let lease = clients
        .get_mut(&client_id)
        .filter(|lease| lease.session_id == id)
        .ok_or_else(|| ApiError("client lease expired or unknown".to_owned()))?;
    lease.expires_at = now + CLIENT_LEASE_TTL;
    Ok(Json(ClientId {
        client_id,
        lease_seconds: CLIENT_LEASE_TTL.as_secs(),
    }))
}

pub(super) async fn disconnect_session_client(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path((id, client_id)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &session_id)?;
    let mut clients = state
        .clients
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let removed = clients
        .get(&client_id)
        .is_some_and(|lease| lease.session_id == id);
    if removed {
        clients.remove(&client_id);
    }
    Ok(Json(serde_json::json!({"disconnected": removed})))
}

pub(super) async fn session_clients(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<ClientCount>, ApiError> {
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &session_id)?;
    let mut clients = state
        .clients
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    clients.retain(|_, lease| lease.expires_at > std::time::Instant::now());
    let count = clients
        .values()
        .filter(|lease| lease.session_id == id)
        .count();
    Ok(Json(ClientCount {
        session_id: id,
        clients: count,
    }))
}

pub(super) async fn disconnect_and_count_session_clients(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path((id, client_id)): Path<(String, String)>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &session_id)?;
    let now = std::time::Instant::now();
    let mut clients = state
        .clients
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    clients.retain(|_, lease| lease.expires_at > now);
    let removed = clients
        .get(&client_id)
        .is_some_and(|lease| lease.session_id == id);
    if removed {
        clients.remove(&client_id);
    }
    let remaining = clients
        .values()
        .filter(|lease| lease.session_id == id)
        .count();
    Ok(Json(serde_json::json!({
        "disconnected": removed,
        "remaining_clients": remaining,
        "last_client": remaining == 0,
    })))
}

#[derive(Deserialize)]
pub(super) struct ClientExitBody {
    decision: String,
}

pub(super) async fn exit_session_client(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path((id, client_id)): Path<(String, String)>,
    Json(body): Json<ClientExitBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &session_id)?;
    if !matches!(body.decision.as_str(), "stop" | "continue" | "cancel") {
        return Err(ApiError(
            "decision must be stop, continue, or cancel".to_owned(),
        ));
    }
    let _admission = state
        .run_admission
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let now = std::time::Instant::now();
    let mut clients = state
        .clients
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    clients.retain(|_, lease| lease.expires_at > now);
    let Some(lease) = clients
        .get_mut(&client_id)
        .filter(|lease| lease.session_id == id)
    else {
        return Err(ApiError::not_found("client lease expired or unknown"));
    };
    if body.decision == "cancel" {
        lease.expires_at = now + CLIENT_LEASE_TTL;
        return Ok(Json(serde_json::json!({
            "exit_cancelled": true,
            "remaining_clients": clients.values().filter(|lease| lease.session_id == id).count(),
            "work_cancelled": false
        })));
    }
    clients.remove(&client_id);
    let remaining = clients
        .values()
        .filter(|lease| lease.session_id == id)
        .count();
    let mut work_cancelled = false;
    if body.decision == "stop" && remaining == 0 {
        if let Some(cancel) = state
            .cancels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&id)
        {
            cancel.cancel();
            work_cancelled = true;
        }
    }
    Ok(Json(serde_json::json!({
        "exit_cancelled": false,
        "disconnected": true,
        "remaining_clients": remaining,
        "last_client": remaining == 0,
        "work_cancelled": work_cancelled
    })))
}
