// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session-authorized task API handlers.

use super::*;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/tasks", get(list_tasks).post(create_task))
        .route("/api/tasks/{id}/cancel", post(cancel_task))
        .route("/api/tasks/{id}/pause", post(pause_task))
        .route("/api/tasks/{id}/resume", post(resume_task))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct TaskBody {
    session_id: String,
    title: String,
    prompt: String,
    #[serde(default)]
    delay_seconds: u64,
    #[serde(default)]
    auto_approve: bool,
    #[serde(default)]
    cron: Option<String>,
    #[serde(default)]
    confirmed: bool,
}

pub(super) async fn list_tasks(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Query(query): Query<TaskQuery>,
) -> Result<Json<Vec<TaskJson>>, ApiError> {
    let session_id = query.session.as_deref().map(SessionId::parse).transpose()?;
    let runtime = state.runtime.clone();
    let tasks = tokio::task::spawn_blocking(move || runtime.list_tasks(session_id.as_ref()))
        .await
        .map_err(|error| ApiError(error.to_string()))?
        .map_err(ApiError::from)?;
    let mut allowed: std::collections::HashMap<SessionId, bool> = std::collections::HashMap::new();
    let mut out = Vec::with_capacity(tasks.len());
    for row in tasks {
        let is_allowed = match allowed.get(&row.session_id) {
            Some(&ok) => ok,
            None => {
                let ok = ensure_session(&state, &headers, &row.session_id).is_ok();
                allowed.insert(row.session_id.clone(), ok);
                ok
            }
        };
        if is_allowed {
            out.push(task_json(row));
        }
    }
    Ok(Json(out))
}

pub(super) async fn create_task(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Json(body): Json<TaskBody>,
) -> Result<Json<TaskJson>, ApiError> {
    ensure_session(&state, &headers, &SessionId::parse(&body.session_id)?)?;
    if body.auto_approve && !body.confirmed {
        return Err(ApiError(
            "confirmed: true is required for task auto approval".to_owned(),
        ));
    }
    let delay_until = if body.delay_seconds == 0 {
        None
    } else {
        Some(
            chrono::Utc::now()
                .checked_add_signed(
                    chrono::Duration::try_seconds(
                        i64::try_from(body.delay_seconds)
                            .map_err(|_| ApiError("invalid delay_seconds".to_owned()))?,
                    )
                    .ok_or_else(|| ApiError("invalid delay_seconds".to_owned()))?,
                )
                .ok_or_else(|| ApiError("invalid delay_seconds".to_owned()))?,
        )
    };
    let id = state
        .runtime
        .create_task(CreateTask {
            session_id: SessionId::parse(&body.session_id)?,
            title: body.title,
            prompt: body.prompt,
            delay_until,
            max_attempts: 3,
            auto_approve: body.auto_approve,
            cron: body.cron,
        })
        .map_err(ApiError::from)?;
    Ok(Json(task_json(
        state.runtime.get_task(&id).map_err(ApiError::from)?,
    )))
}

pub(super) async fn cancel_task(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let task_id = TaskId::parse(&id)?;
    let task = state.runtime.get_task(&task_id)?;
    ensure_session(&state, &headers, &task.session_id)?;
    state
        .runtime
        .cancel_task(&task_id)
        .map_err(ApiError::from)?;
    Ok(Json(serde_json::json!({ "cancelled": id })))
}

pub(super) async fn pause_task(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let task_id = TaskId::parse(&id)?;
    let task = state.runtime.get_task(&task_id)?;
    ensure_session(&state, &headers, &task.session_id)?;
    state.runtime.pause_task(&task_id).map_err(ApiError::from)?;
    Ok(Json(serde_json::json!({ "paused": id })))
}

pub(super) async fn resume_task(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let task_id = TaskId::parse(&id)?;
    let task = state.runtime.get_task(&task_id)?;
    ensure_session(&state, &headers, &task.session_id)?;
    state
        .runtime
        .resume_task(&task_id)
        .map_err(ApiError::from)?;
    Ok(Json(serde_json::json!({ "resumed": id })))
}
