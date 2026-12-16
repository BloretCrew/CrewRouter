// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_events::{EventEnvelope, KnownPayload};
use blora_types::Result;

use super::{RecapView, SessionProjection, TranscriptItem};

pub(super) fn apply_recap_event(
    projection: &mut SessionProjection,
    event: &EventEnvelope,
    payload: KnownPayload,
) -> Result<()> {
    let event_id = event.event_id.clone();
    match payload {
        KnownPayload::RecapStarted(started) => {
            projection.transcript.push(TranscriptItem::System {
                summary: format!("recap: 开始第 {} 次完成度复核", started.cycle.max(1)),
                event_id,
            });
        }
        KnownPayload::RecapCompleted(completed) => {
            let label = recap_status_label(&completed.status).to_owned();
            let summary = completed.summary.clone();
            projection.recap = Some(RecapView {
                status: completed.status,
                summary: completed.summary,
                reasons: completed.reasons,
                evidence: completed.evidence,
                needed_from_user: completed.needed_from_user,
                cycle: completed.cycle,
                confidence: completed.confidence,
                run_id: event.run_id.clone(),
                event_id: event_id.clone(),
            });
            projection.transcript.push(TranscriptItem::System {
                summary: format!("recap: {label} — {summary}"),
                event_id,
            });
        }
        KnownPayload::RecapFeedback(feedback) => {
            projection.transcript.push(TranscriptItem::System {
                summary: format!("recap: 未完成，继续工作 — {}", feedback.summary),
                event_id,
            });
        }
        KnownPayload::RecapFailed(failed) => {
            projection.transcript.push(TranscriptItem::System {
                summary: format!("recap: 复核失败，按完成处理 — {}", failed.error),
                event_id,
            });
        }
        _ => {}
    }
    Ok(())
}

fn recap_status_label(status: &str) -> &str {
    match status {
        "completed" => "已完成",
        "paused" => "已暂停",
        "impossible" => "无法完成",
        other => other,
    }
}
