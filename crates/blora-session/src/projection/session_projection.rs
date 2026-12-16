// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session metadata lifecycle projection.

use super::*;
use crate::projection::run_projection::{session_mut, touch_session};

pub(super) fn apply_session_event(
    projection: &mut SessionProjection,
    event: &EventEnvelope,
    payload: KnownPayload,
) -> Result<bool> {
    match payload {
        KnownPayload::SessionCreated(created) => {
            if projection.session.is_some() {
                return Err(BloraError::event("session.created emitted twice"));
            }
            projection.session = Some(SessionRecord {
                id: event.session_id.clone(),
                title: created.title,
                workspace_path: created.workspace_path,
                mode: created.mode,
                status: SessionStatus::Active,
                parent_session_id: created.parent_session_id,
                created_at: event.timestamp,
                updated_at: event.timestamp,
            });
        }
        KnownPayload::SessionResumed(_) => touch_session(projection, event.timestamp)?,
        KnownPayload::SessionTitleChanged(changed) => {
            let session = session_mut(projection)?;
            session.title = Some(changed.title);
            session.updated_at = event.timestamp;
        }
        KnownPayload::HarnessChanged(changed) => {
            projection.harness = changed.harness;
            projection.external_model = None;
            touch_session(projection, event.timestamp)?;
        }
        KnownPayload::ExternalSessionBound(bound) => {
            projection
                .external_sessions
                .retain(|binding| binding.harness != bound.harness);
            if !bound.external_session_id.is_empty() {
                projection.external_sessions.push(ExternalSessionBinding {
                    harness: bound.harness,
                    external_session_id: bound.external_session_id,
                    cwd: bound.cwd,
                    synced_sequence: bound.synced_sequence,
                });
            }
            touch_session(projection, event.timestamp)?;
        }
        KnownPayload::ModeChanged(changed) => {
            let session = session_mut(projection)?;
            session.mode = changed.to;
            session.updated_at = event.timestamp;
        }
        KnownPayload::SessionForked(forked) => {
            projection.external_sessions.clear();
            if let Some(session) = projection.session.as_mut() {
                session.parent_session_id = Some(forked.source_session_id);
                session.updated_at = event.timestamp;
            }
        }
        KnownPayload::SessionArchived(_) => {
            let session = session_mut(projection)?;
            session.status = SessionStatus::Archived;
            session.updated_at = event.timestamp;
        }
        _ => return Ok(false),
    }
    Ok(true)
}
