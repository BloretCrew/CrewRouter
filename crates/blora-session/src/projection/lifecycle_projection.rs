// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_events::{EventEnvelope, KnownPayload};
use blora_types::Result;

use super::run_projection::apply_run_transition;
use super::{SessionProjection, TranscriptItem};

pub(super) fn apply_lifecycle_event(
    projection: &mut SessionProjection,
    event: &EventEnvelope,
    payload: &KnownPayload,
) -> Result<()> {
    if matches!(payload, KnownPayload::ContextCompactionCompleted(_)) {
        projection.compaction_count += 1;
    }
    // A new execution segment (fresh run or resume) invalidates the previous
    // review result; the reviewer will produce a new one before this run ends.
    if matches!(payload, KnownPayload::RunStarted(_)) {
        projection.recap = None;
    }
    if matches!(
        payload,
        KnownPayload::RunCompleted(_) | KnownPayload::RunFailed(_) | KnownPayload::RunCancelled(_)
    ) {
        projection.pending_input = None;
    }
    apply_run_transition(projection, event, payload)?;
    if let KnownPayload::RunFailed(failed) = payload {
        projection.transcript.push(TranscriptItem::System {
            summary: format!("run failed: {}", failed.error),
            event_id: event.event_id.clone(),
        });
    }
    if matches!(
        payload,
        KnownPayload::ContextCompactionCompleted(_) | KnownPayload::CheckpointCreated(_)
    ) {
        projection.transcript.push(TranscriptItem::System {
            summary: payload.event_type().to_owned(),
            event_id: event.event_id.clone(),
        });
    }
    Ok(())
}
