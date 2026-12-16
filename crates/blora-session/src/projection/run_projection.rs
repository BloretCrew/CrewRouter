// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Run and session record mutation helpers for event projection.

use super::*;
use crate::machine::transition_run;

pub(super) fn set_run_status(
    projection: &mut SessionProjection,
    event: &EventEnvelope,
    status: RunStatus,
) -> Result<()> {
    if event.run_id.is_none() {
        return Ok(());
    }
    let run = run_mut(projection, event)?;
    if !run.status.is_terminal() {
        run.status = status;
    }
    run.updated_at = event.timestamp;
    Ok(())
}

pub(super) fn apply_run_event(
    projection: &mut SessionProjection,
    event: &EventEnvelope,
    payload: KnownPayload,
) -> Result<bool> {
    match payload {
        KnownPayload::RunCreated(created) => {
            let run_id = event
                .run_id
                .clone()
                .ok_or_else(|| BloraError::event("run.created requires run_id"))?;
            if created.permission_mode.is_some() {
                projection
                    .permission_mode
                    .clone_from(&created.permission_mode);
            }
            projection.runs.push(RunRecord {
                id: run_id,
                session_id: event.session_id.clone(),
                status: RunStatus::Queued,
                mode: created.mode,
                model: created.model,
                turn_id: event.turn_id.clone(),
                cancel_requested: false,
                created_at: event.timestamp,
                updated_at: event.timestamp,
            });
        }
        KnownPayload::RunCancelRequested(_) => {
            let run = run_mut(projection, event)?;
            run.cancel_requested = true;
            run.updated_at = event.timestamp;
        }
        _ => return Ok(false),
    }
    Ok(true)
}

pub(super) fn apply_run_transition(
    projection: &mut SessionProjection,
    event: &EventEnvelope,
    payload: &KnownPayload,
) -> Result<()> {
    if event.run_id.is_none() {
        return Ok(());
    }
    let run = run_mut(projection, event)?;
    if let Some(next) = transition_run(run.status, payload)? {
        run.status = next;
        run.updated_at = event.timestamp;
        if let KnownPayload::RunStarted(started) = payload {
            if started.model.is_some() {
                run.model.clone_from(&started.model);
            }
            run.turn_id.clone_from(&event.turn_id);
        }
    }
    Ok(())
}

pub(super) fn touch_run(projection: &mut SessionProjection, event: &EventEnvelope) -> Result<()> {
    if event.run_id.is_none() {
        return Ok(());
    }
    let run = run_mut(projection, event)?;
    run.updated_at = event.timestamp;
    Ok(())
}

pub(super) fn touch_session(
    projection: &mut SessionProjection,
    timestamp: DateTime<Utc>,
) -> Result<()> {
    session_mut(projection)?.updated_at = timestamp;
    Ok(())
}

pub(super) fn session_mut(projection: &mut SessionProjection) -> Result<&mut SessionRecord> {
    projection
        .session
        .as_mut()
        .ok_or_else(|| BloraError::event("session event before session.created"))
}

pub(super) fn run_mut<'a>(
    projection: &'a mut SessionProjection,
    event: &EventEnvelope,
) -> Result<&'a mut RunRecord> {
    let run_id = event
        .run_id
        .as_ref()
        .ok_or_else(|| BloraError::event("run-scoped event missing run_id"))?;
    projection
        .runs
        .iter_mut()
        .find(|run| run.id == *run_id)
        .ok_or_else(|| BloraError::RunNotFound(run_id.to_string()))
}
