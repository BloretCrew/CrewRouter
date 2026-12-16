// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Daemon status and graceful shutdown control endpoints.

use super::*;
use crate::auth_policy::daemon_control_authorized;

pub(super) async fn status(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    if !daemon_control_authorized(&state, &headers) {
        return Err(ApiError::unauthorized());
    }
    let mut active_runs = state
        .cancels
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .keys()
        .cloned()
        .collect::<Vec<_>>();
    active_runs.sort();
    let mut active_sessions = Vec::new();
    let mut waiting_sessions = Vec::new();
    let mut interrupted_requests = Vec::new();
    for session in state.runtime.list_sessions().map_err(ApiError::from)? {
        let id = session.id.as_str();
        if active_runs
            .binary_search_by(|active| active.as_str().cmp(id))
            .is_ok()
        {
            let projection = state
                .runtime
                .show_session(&session.id)
                .map_err(ApiError::from)?;
            let run = projection
                .runs
                .last()
                .filter(|run| !run.status.is_terminal());
            let status = run.map_or("starting_or_finalizing", |run| run.status.as_str());
            if matches!(status, "waiting_approval" | "waiting_input") {
                waiting_sessions.push(id.to_owned());
            }
            active_sessions.push(
                json!({"session_id": id, "status": status, "run_id": run.map(|run| &run.id)}),
            );
        }
        if state.daemon_mode {
            for request in state
                .runtime
                .list_run_requests(&session.id)
                .map_err(ApiError::from)?
            {
                if request.status == "interrupted" {
                    interrupted_requests.push(json!({"session_id": id, "request_id": request.request_id, "run_id": request.run_id}));
                }
            }
        }
    }
    Ok(Json(
        json!({"active_runs": active_runs, "waiting_sessions": waiting_sessions,
        "active_sessions": active_sessions, "interrupted_requests": interrupted_requests}),
    ))
}

#[derive(Deserialize)]
pub(super) struct DaemonStopBody {
    #[serde(default)]
    pub(super) stop_running: bool,
}

pub(super) async fn stop(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Json(body): Json<DaemonStopBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    if !daemon_control_authorized(&state, &headers) {
        return Err(ApiError::unauthorized());
    }
    drain(&state, body.stop_running).await?;
    Ok(Json(json!({"stopping": true})))
}

pub(super) async fn drain(state: &AppState, stop_running: bool) -> Result<(), ApiError> {
    drain_with_timeout(state, stop_running, Duration::from_secs(30)).await
}

pub(super) async fn drain_with_timeout(
    state: &AppState,
    stop_running: bool,
    timeout: Duration,
) -> Result<(), ApiError> {
    {
        let _admission = state
            .run_admission
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.stopping.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(ApiError::conflict("daemon is already stopping"));
        }
        let active = state
            .cancels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        if !active.is_empty() && !stop_running {
            return Err(ApiError::conflict(format!(
                "daemon has active runs: {}",
                active.join(", ")
            )));
        }
        if !stop_running
            && state
                .runtime
                .subagent_shutdown_pending()
                .map_err(ApiError::from)?
        {
            return Err(ApiError::conflict("daemon has active subagents"));
        }
        state
            .stopping
            .store(true, std::sync::atomic::Ordering::SeqCst);
        if stop_running {
            let tokens = state
                .cancels
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .values()
                .cloned()
                .collect::<Vec<_>>();
            for token in &tokens {
                token.cancel();
            }
        }
        state.runtime.request_subagent_shutdown();
    }
    let completed = tokio::time::timeout(timeout, async {
        loop {
            let idle = state
                .cancels
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .is_empty();
            if idle
                && !state
                    .runtime
                    .subagent_shutdown_pending()
                    .map_err(ApiError::from)?
            {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await;
    if !matches!(completed, Ok(Ok(()))) {
        state
            .stopping
            .store(false, std::sync::atomic::Ordering::SeqCst);
        return completed.unwrap_or_else(|_| {
            Err(ApiError::conflict(format!(
                "cancel requested, but active runs or subagents did not stop within {} seconds",
                timeout.as_secs_f64()
            )))
        });
    }
    state.runtime.shutdown_mcp_managers();
    if let Some(shutdown) = &state.shutdown {
        shutdown.send_replace(true);
    }
    Ok(())
}
