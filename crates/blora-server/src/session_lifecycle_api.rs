// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session lifecycle operations backed by canonical runtime events.

use super::*;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sessions/{id}/fork", post(fork_session))
        .route("/api/sessions/{id}/export", get(export_session))
        .route("/api/sessions/{id}/archive", post(archive_session))
        .route("/api/sessions/{id}/resume", post(resume_session))
        .route("/api/sessions/{id}/compact", post(compact_session))
}

pub(super) async fn compact_session(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    ensure_session(&state, &headers, &SessionId::parse(&id)?)?;
    let session_id = SessionId::parse(&id)?;
    let runtime = state.runtime.clone();
    let summary = tokio::task::spawn_blocking(move || runtime.compact(&session_id))
        .await
        .map_err(|err| ApiError(err.to_string()))?
        .map_err(ApiError::from)?;
    Ok(Json(serde_json::json!({ "summary": summary })))
}

#[derive(Deserialize)]
pub(super) struct CheckpointBody {
    note: Option<String>,
}

pub(super) async fn checkpoint(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<CheckpointBody>,
) -> Result<Json<SessionJson>, ApiError> {
    let (id, _) = workbench::session(&state, &headers, &id)?;
    workbench::idle(&state, &id)?;
    state
        .runtime
        .checkpoint(&id, None, body.note.as_deref().or(Some("manual")))?;
    to_json(&state, &id).map(Json)
}

pub(super) async fn fork_session(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<SessionJson>, ApiError> {
    let source = SessionId::parse(&id)?;
    ensure_session(&state, &headers, &source)?;
    let child = state
        .runtime
        .fork_session(&source)
        .map_err(ApiError::from)?;
    if let Some(user) = current_user(&state, &headers)? {
        state.runtime.set_session_user(&child, &user.id)?;
    }
    to_json(&state, &child).map(Json)
}

pub(super) async fn export_session(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let session_id = SessionId::parse(&id)?;
    ensure_session(&state, &headers, &session_id)?;
    state
        .runtime
        .export_session(&session_id)
        .map(Json)
        .map_err(ApiError::from)
}

pub(super) async fn archive_session(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let session_id = SessionId::parse(&id)?;
    ensure_session(&state, &headers, &session_id)?;
    state
        .runtime
        .archive_session(&session_id)
        .map_err(ApiError::from)?;
    Ok(Json(serde_json::json!({ "archived": id })))
}

pub(super) async fn resume_session(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let session_id = SessionId::parse(&id)?;
    ensure_session(&state, &headers, &session_id)?;
    state
        .runtime
        .resume_session(&session_id)
        .map_err(ApiError::from)?;
    Ok(Json(serde_json::json!({ "resumed": id })))
}
