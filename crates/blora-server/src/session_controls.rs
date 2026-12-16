// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sessions/{id}", get(show_session))
        .route("/api/sessions/{id}/mode", post(set_session_mode))
        .route("/api/sessions/{id}/permission", post(set_permission))
        .route("/api/sessions/{id}/goals", get(session_goals))
        .route("/api/goals/{id}", post(update_goal))
        .route("/api/sessions/{id}/workflows", get(session_workflows))
}

#[derive(Deserialize)]
pub(super) struct ModeBody {
    mode: String,
    expected_sequence: Option<u64>,
}

#[derive(Deserialize)]
pub(super) struct PermissionBody {
    permission_mode: String,
    #[serde(default)]
    confirmed: bool,
    expected_sequence: Option<u64>,
}

#[derive(Debug)]
pub(crate) struct SessionEditError(Response);

impl From<ApiError> for SessionEditError {
    fn from(error: ApiError) -> Self {
        Self(error.into_response())
    }
}

impl From<blora_types::BloraError> for SessionEditError {
    fn from(error: blora_types::BloraError) -> Self {
        ApiError::from(error).into()
    }
}

impl IntoResponse for SessionEditError {
    fn into_response(self) -> Response {
        self.0
    }
}

pub(super) fn session_edit_guard<'a>(
    state: &'a AppState,
    id: &SessionId,
    expected: Option<u64>,
) -> Result<std::sync::MutexGuard<'a, ()>, SessionEditError> {
    let guard = state
        .run_admission
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if state.stopping.load(std::sync::atomic::Ordering::SeqCst) {
        return Err(ApiError::conflict("daemon is stopping").into());
    }
    if let Some(expected) = expected {
        let current = state.runtime.show_session(id)?;
        if current.last_sequence != expected {
            let run = current.runs.last().filter(|run| !run.status.is_terminal());
            return Err(SessionEditError((
                StatusCode::CONFLICT,
                Json(json!({
                    "code": "stale_session_sequence",
                    "session_id": id,
                    "current_sequence": current.last_sequence,
                    "current_state": current.session.as_ref().map(|session| session.status.as_str()),
                    "run_id": run.map(|run| &run.id),
                })),
            ).into_response()));
        }
    }
    Ok(guard)
}

pub(super) async fn set_permission(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<PermissionBody>,
) -> Result<Json<Value>, SessionEditError> {
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &session_id)?;
    let mode = PermissionMode::parse(&body.permission_mode)
        .ok_or_else(|| ApiError(format!("unknown permission_mode: {}", body.permission_mode)))?;
    if mode == PermissionMode::Yolo && !body.confirmed {
        return Err(
            ApiError("confirmed: true is required for bypassPermissions".to_owned()).into(),
        );
    }
    let _guard = session_edit_guard(&state, &session_id, body.expected_sequence)?;
    if body.expected_sequence.is_some() {
        workbench::idle(&state, &session_id)?;
    }
    state
        .runtime
        .set_permission_mode(&session_id, mode, "user")
        .map_err(ApiError::from)?;
    Ok(Json(json!({"permission_mode": mode.as_str()})))
}

pub(super) async fn session_goals(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &session_id)?;
    let goals = state
        .runtime
        .list_goals(&session_id)
        .map_err(ApiError::from)?;
    Ok(Json(json!({
        "goals": goals.iter().map(|goal| json!({
            "id": goal.id,
            "title": goal.title,
            "description": goal.description,
            "status": goal.status,
            "priority": goal.priority,
            "progress": goal.progress,
            "due_at": goal.due_at,
            "updated_at": goal.updated_at,
        })).collect::<Vec<_>>()
    })))
}

#[derive(Deserialize)]
pub(super) struct UpdateGoalRequest {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    progress: Option<i64>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    priority: Option<i64>,
}

pub(super) async fn update_goal(
    State(state): State<AppState>,
    _headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<UpdateGoalRequest>,
) -> Result<Json<Value>, ApiError> {
    let goal_id = blora_types::GoalId::parse(&id).map_err(ApiError::from)?;
    let changed = state
        .runtime
        .update_goal_from_api(
            &goal_id,
            body.status.as_deref(),
            body.progress,
            body.title.as_deref(),
            body.priority,
        )
        .map_err(ApiError::from)?;
    if !changed {
        return Err(ApiError("goal not found".to_owned()));
    }
    Ok(Json(json!({ "updated": true })))
}

pub(super) async fn session_workflows(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &session_id)?;
    let workflows = state
        .runtime
        .list_workflows(&session_id)
        .map_err(ApiError::from)?;
    Ok(Json(json!({
        "workflows": workflows.iter().map(|workflow| {
            let (steps, run) = state.runtime.workflow_progress(&workflow.id).unwrap_or_default();
            json!({
                "id": workflow.id,
                "name": workflow.name,
                "status": workflow.status,
                "updated_at": workflow.updated_at,
                "steps": steps,
                "current_step": run.as_ref().map_or(0, |run| run.current_step),
                "run_status": run.as_ref().map(|run| run.status.as_str()),
            })
        }).collect::<Vec<_>>()
    })))
}

pub(super) async fn set_session_mode(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<ModeBody>,
) -> Result<Json<SessionJson>, SessionEditError> {
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &session_id)?;
    let guard = session_edit_guard(&state, &session_id, body.expected_sequence)?;
    workbench::idle(&state, &session_id)?;
    let mode = Mode::parse(&body.mode).map_err(ApiError::from)?;
    state
        .runtime
        .set_session_mode(&session_id, mode)
        .map_err(ApiError::from)?;
    drop(guard);
    Ok(Json(to_json(&state, &session_id)?))
}

pub(crate) async fn show_session(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<SessionJson>, ApiError> {
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &session_id)?;
    let blocking_state = state.clone();
    tokio::task::spawn_blocking(move || to_json(&blocking_state, &session_id))
        .await
        .map_err(|error| ApiError(error.to_string()))?
        .map(Json)
}
