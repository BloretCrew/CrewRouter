// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;
use blora_types::ApprovalId;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sessions/{id}/cancel", post(cancel_session))
        .merge(session_inputs::routes())
        .route("/api/sessions/{id}/input", post(answer_input))
        .route("/api/tasks/pump", post(pump_tasks))
        .route("/api/artifacts", get(list_artifacts))
        .route("/api/approvals", get(list_approvals))
        .route("/api/approvals/{id}/resolve", post(resolve_approval))
}

#[derive(Deserialize)]
pub(crate) struct SteerBody {
    pub(crate) message: String,
}

#[derive(Deserialize)]
pub(super) struct InputBody {
    request_id: String,
    #[serde(default)]
    answer: Option<String>,
}

#[derive(Serialize)]
pub(super) struct ApprovalJson {
    id: String,
    summary: String,
    status: String,
    session_id: String,
    run_id: Option<String>,
    capability: String,
}

#[derive(Deserialize)]
pub(super) struct ResolveBody {
    allow: bool,
}

pub(super) async fn answer_input(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<InputBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &session_id)?;
    if state.daemon_mode
        && !state
            .cancels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(session_id.as_str())
    {
        return Err(ApiError::conflict(
            "run is not active; an interrupted question cannot be answered until recovery",
        ));
    }
    if body
        .answer
        .as_deref()
        .is_some_and(|text| text.chars().count() > 16_000)
    {
        return Err(ApiError("answer too long".to_owned()));
    }
    let runtime = state.runtime.clone();
    tokio::task::spawn_blocking(move || {
        runtime.answer_input(&session_id, &body.request_id, body.answer)
    })
    .await
    .map_err(|error| ApiError(error.to_string()))?
    .map_err(ApiError::from)?;
    Ok(Json(serde_json::json!({ "answered": true })))
}

pub(super) async fn pump_tasks(
    State(state): State<AppState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    if state.require_auth {
        return Err(ApiError::forbidden());
    }
    let runtime = state.runtime.clone();
    let finished = tokio::task::spawn_blocking(move || runtime.pump())
        .await
        .map_err(|error| ApiError(error.to_string()))?
        .map_err(ApiError::from)?;
    Ok(Json(serde_json::json!({
        "pumped": finished.iter().map(ToString::to_string).collect::<Vec<_>>()
    })))
}

pub(super) async fn list_approvals(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Query(query): Query<TaskQuery>,
) -> Result<Json<Vec<ApprovalJson>>, ApiError> {
    let rows = if let Some(session) = query.session {
        state
            .runtime
            .pending_approvals(&SessionId::parse(&session)?)
            .map_err(ApiError::from)?
    } else {
        state
            .runtime
            .pending_approvals_all()
            .map_err(ApiError::from)?
    };
    let rows = rows
        .into_iter()
        .filter(|row| ensure_session(&state, &headers, &row.session_id).is_ok())
        .map(|row| ApprovalJson {
            id: row.id.to_string(),
            summary: row.summary,
            status: row.status,
            session_id: row.session_id.to_string(),
            run_id: row.run_id.map(|run_id| run_id.to_string()),
            capability: row.capability,
        })
        .collect();
    Ok(Json(rows))
}

pub(super) async fn resolve_approval(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<ResolveBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let approval = state
        .runtime
        .pending_approvals_all()?
        .into_iter()
        .find(|row| row.id.as_str() == id)
        .ok_or_else(|| ApiError("approval not pending".to_owned()))?;
    ensure_session(&state, &headers, &approval.session_id)?;
    if state.daemon_mode
        && !state
            .cancels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(approval.session_id.as_str())
    {
        return Err(ApiError::conflict(
            "run is not active; approval cannot resume an interrupted run",
        ));
    }
    state
        .runtime
        .resolve_approval(&ApprovalId::parse(&id)?, body.allow)
        .map_err(ApiError::from)?;
    Ok(Json(
        serde_json::json!({ "resolved": id, "allow": body.allow }),
    ))
}

pub(super) async fn list_artifacts(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Query(query): Query<TaskQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let session_id = query.session.as_deref().map(SessionId::parse).transpose()?;
    let rows = state
        .runtime
        .list_artifacts(session_id.as_ref())
        .map_err(ApiError::from)?;
    let rows = rows
        .into_iter()
        .filter(|row| ensure_session(&state, &headers, &row.session_id).is_ok())
        .map(|row| {
            serde_json::json!({
                "id": row.id.to_string(), "session_id": row.session_id.to_string(),
                "kind": row.kind, "path": row.path,
                "content": row.content.map(|text| if text.len() > 2000 {
                    format!("{}…", &text[..2000])
                } else { text }),
                "created_at": row.created_at.to_rfc3339(),
            })
        })
        .collect::<Vec<_>>();
    Ok(Json(serde_json::json!({ "artifacts": rows })))
}

/// Legacy session-wide cancellation: cancels whichever run is active now and
/// cannot locate a historical run. Prefer `POST /api/sessions/{id}/runs/{request_id}/cancel`.
pub(crate) async fn cancel_session(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    ensure_session(&state, &headers, &SessionId::parse(&id)?)?;
    let token = state
        .cancels
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&id)
        .cloned();
    if let Some(token) = token {
        token.cancel();
        Ok(Json(serde_json::json!({ "cancelled": id })))
    } else {
        Err(ApiError("no running turn for this session".to_owned()))
    }
}
