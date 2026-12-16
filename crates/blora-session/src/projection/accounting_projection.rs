// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Approval and usage accounting projection.

use super::*;

pub(super) fn apply_accounting_event(
    projection: &mut SessionProjection,
    event: &EventEnvelope,
    payload: &KnownPayload,
) -> bool {
    match payload {
        KnownPayload::ApprovalRequested(requested) => {
            projection.approvals.push(ApprovalView {
                id: requested.approval_id.clone(),
                summary: requested.summary.clone(),
                status: "pending".to_owned(),
            });
            projection.transcript.push(TranscriptItem::System {
                summary: format!("approval required: {}", requested.summary),
                event_id: event.event_id.clone(),
            });
        }
        KnownPayload::ApprovalResolved(resolved) => {
            if let Some(view) = projection
                .approvals
                .iter_mut()
                .find(|item| item.id == resolved.approval_id)
            {
                view.status.clone_from(&resolved.decision);
            }
        }
        KnownPayload::UsageRecorded(usage) => {
            projection.input_tokens = projection.input_tokens.saturating_add(usage.input_tokens);
            projection.output_tokens = projection.output_tokens.saturating_add(usage.output_tokens);
            projection.cached_tokens = projection.cached_tokens.saturating_add(usage.cached_tokens);
        }
        _ => return false,
    }
    true
}
