// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Durable session inputs. Admission and the final empty check share one lock;
//! model execution never holds it.
use super::*;
use session_runs::CancelMapCleanup;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sessions/{id}/steer", post(steer))
        .route("/api/sessions/{id}/inputs", get(list).post(submit))
        .route(
            "/api/sessions/{id}/inputs/{input_id}",
            axum::routing::patch(edit).delete(cancel),
        )
        .route(
            "/api/sessions/{id}/inputs/{input_id}/promote",
            post(promote),
        )
        .route("/api/sessions/{id}/inputs/clear", post(clear))
        .route("/api/sessions/{id}/inputs/resume", post(resume))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Submission {
    text: String,
    mode: String,
    client_message_id: String,
    #[serde(default)]
    attachments: Vec<blora_content::AttachmentRef>,
    #[serde(default)]
    confirmed: bool,
}

#[derive(Deserialize)]
struct LegacySteer {
    message: String,
    #[serde(default)]
    confirmed: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    text: String,
    #[serde(default)]
    confirmed: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Confirmation {
    #[serde(default)]
    confirmed: bool,
}

async fn list(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let session = SessionId::parse(&id)?;
    ensure_session(&state, &headers, &session)?;
    Ok(Json(
        json!({"inputs": state.runtime.pending_inputs(&session)?, "paused": state.runtime.inbox_paused(&session)?}),
    ))
}

async fn steer(
    state: State<AppState>,
    headers: HttpHeaderMap,
    id: Path<String>,
    Json(body): Json<LegacySteer>,
) -> Result<Json<Value>, ApiError> {
    let _ = submit(
        state,
        headers,
        id,
        Json(Submission {
            mode: "steer".into(),
            text: body.message,
            client_message_id: SessionId::generate().to_string(),
            attachments: vec![],
            confirmed: body.confirmed,
        }),
    )
    .await?;
    Ok(Json(json!({"queued": true})))
}

async fn submit(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Submission>,
) -> Result<Json<blora_storage::InboxItem>, ApiError> {
    let session = SessionId::parse(&id)?;
    ensure_session(&state, &headers, &session)?;
    if body.client_message_id.trim().is_empty()
        || body.client_message_id.chars().any(char::is_control)
    {
        return Err(ApiError("invalid client_message_id".into()));
    }
    attachments::validate(&state, &session, &body.attachments).await?;
    let _guard = admission(&state)?;
    let worker = check_worker(&state, &headers, &session, body.confirmed, false)?;
    let item = state
        .runtime
        .submit_input(
            &session,
            &body.mode,
            &body.text,
            body.attachments,
            &body.client_message_id,
        )
        .map_err(|error| {
            if error.to_string().contains("client_message_id conflict") {
                ApiError::conflict("client_message_id was already used with a different input")
            } else {
                error.into()
            }
        })?;
    if item.status == "pending" {
        start_idle(&state, &session, worker)?;
    }
    Ok(Json(item))
}

async fn edit(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path((id, item)): Path<(String, i64)>,
    Json(body): Json<Edit>,
) -> Result<Json<Value>, ApiError> {
    update(
        &state,
        &headers,
        &id,
        item,
        "edit",
        Some(&body.text),
        body.confirmed,
    )
}

async fn cancel(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path((id, item)): Path<(String, i64)>,
) -> Result<Json<Value>, ApiError> {
    update(&state, &headers, &id, item, "cancel", None, false)
}

async fn promote(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path((id, item)): Path<(String, i64)>,
    body: Option<Json<Confirmation>>,
) -> Result<Json<Value>, ApiError> {
    update(
        &state,
        &headers,
        &id,
        item,
        "promote",
        None,
        body.is_some_and(|b| b.confirmed),
    )
}

async fn clear(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    update(&state, &headers, &id, 0, "clear", None, false)
}

async fn resume(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    body: Option<Json<Confirmation>>,
) -> Result<Json<Value>, ApiError> {
    update(
        &state,
        &headers,
        &id,
        0,
        "resume",
        None,
        body.is_some_and(|b| b.confirmed),
    )
}

fn update(
    state: &AppState,
    headers: &HttpHeaderMap,
    id: &str,
    item: i64,
    action: &str,
    text: Option<&str>,
    confirmed: bool,
) -> Result<Json<Value>, ApiError> {
    let session = SessionId::parse(id)?;
    ensure_session(state, headers, &session)?;
    if item <= 0 && !matches!(action, "clear" | "resume") {
        return Err(ApiError("invalid input_id".into()));
    }
    let _guard = admission(state)?;
    let worker = if matches!(action, "edit" | "promote" | "resume") {
        check_worker(state, headers, &session, confirmed, action == "resume")?
    } else {
        None
    };
    let changed = state.runtime.update_input(&session, item, action, text)?;
    if !changed && action != "clear" {
        return Err(ApiError::conflict(
            "input is not pending or action conflicts with its current state",
        ));
    }
    if action == "resume" {
        start_idle(state, &session, worker)?;
    }
    Ok(Json(json!({"updated":changed})))
}

fn admission(state: &AppState) -> Result<std::sync::MutexGuard<'_, ()>, ApiError> {
    let guard = state
        .run_admission
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if state.stopping.load(std::sync::atomic::Ordering::SeqCst) {
        return Err(ApiError::conflict("daemon is stopping"));
    }
    Ok(guard)
}

type IdleWorker = Option<(String, RunOptions)>;

// Called before mutating the inbox under run_admission. Don't let HTTP traffic
// piggyback on another principal's active run or an unconfirmed bypass.
fn check_worker(
    state: &AppState,
    headers: &HttpHeaderMap,
    session: &SessionId,
    confirmed: bool,
    resuming: bool,
) -> Result<IdleWorker, ApiError> {
    let (subject, options) = session_runs::input_options(state, headers, session, confirmed)?;
    let active = state
        .cancels
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(session.as_str())
        .cloned();
    if let Some(active) = active {
        if active.subject.as_deref() != Some(subject.as_str()) {
            return Err(ApiError::forbidden());
        }
        if active.cancel.is_cancelled()
            || active.permission != options.permission_mode()
            || resuming
        {
            return Err(ApiError::conflict(
                "active run is stopping, has different permissions or cannot resume yet",
            ));
        }
        return Ok(None);
    }
    if state
        .runtime
        .session_id_as_agent(session)?
        .is_some_and(|agent| agent.depth > 0)
    {
        return Err(ApiError::conflict(
            "use the agent controls for a subagent session",
        ));
    }
    if state
        .runtime
        .show_session(session)?
        .runs
        .iter()
        .any(|run| !run.status.is_terminal())
    {
        return Err(ApiError::conflict(
            "resume or finish the outstanding run first",
        ));
    }
    Ok(Some((subject, options)))
}

fn start_idle(state: &AppState, session: &SessionId, worker: IdleWorker) -> Result<(), ApiError> {
    let Some((subject, options)) = worker else {
        return Ok(());
    };
    if state.runtime.inbox_paused(session)? {
        return Ok(());
    }
    let (cancel, cleanup) = session_runs::reserve_active(state, session, Some(&subject), &options)?;
    let state = state.clone();
    let session = session.clone();
    tokio::task::spawn_blocking(move || {
        finish_worker(&state, &session, &cancel, &options, cleanup, true)
    });
    Ok(())
}

/// The submitter either saw an active consumer and committed before this check,
/// or sees no consumer after cleanup and starts its own. Never drop the active
/// entry between the check and the decision to continue draining.
pub(super) fn finish_worker(
    state: &AppState,
    session: &SessionId,
    cancel: &CancelToken,
    options: &RunOptions,
    cleanup: CancelMapCleanup,
    mut succeeded: bool,
) {
    loop {
        let guard = state
            .run_admission
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let ready = (|| -> blora_types::Result<bool> {
            let inputs = state.runtime.pending_inputs(session)?;
            if inputs.is_empty() || state.runtime.inbox_paused(session)? {
                return Ok(false);
            }
            if !succeeded
                || cancel.is_cancelled()
                || state.stopping.load(std::sync::atomic::Ordering::SeqCst)
                || state
                    .runtime
                    .show_session(session)?
                    .runs
                    .iter()
                    .any(|run| !run.status.is_terminal())
                || state
                    .runtime
                    .session_permission_setting(session)?
                    .is_some_and(|mode| mode != options.permission_mode())
            {
                state.runtime.update_input(session, 0, "pause", None)?;
                return Ok(false);
            }
            Ok(inputs.iter().all(|input| input.status == "pending"))
        })();
        if !matches!(ready, Ok(true)) {
            if let Err(error) = ready {
                tracing::warn!(%session, %error, "failed to check session inbox");
            }
            drop(cleanup);
            return;
        }
        drop(guard);
        if let Err(error) = state.runtime.run_pending_inputs(session, cancel, options) {
            tracing::warn!(%session, %error, "session inbox run failed");
            succeeded = false;
        }
    }
}
