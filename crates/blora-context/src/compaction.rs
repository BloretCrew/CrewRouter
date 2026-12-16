// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_events::{EventEnvelope, KnownPayload};

pub const WARNING_THRESHOLD: u32 = 3;

pub struct CompactionSplit<'a> {
    pub summary: Option<String>,
    pub events: &'a [EventEnvelope],
}

#[must_use]
pub fn split_at_compaction(events: &[EventEnvelope]) -> CompactionSplit<'_> {
    let Some(index) = events
        .iter()
        .rposition(|event| event.event_type == "context.compaction.completed")
    else {
        return CompactionSplit {
            summary: None,
            events,
        };
    };
    let (summary, preserve_from) = events[index]
        .decode_payload()
        .ok()
        .flatten()
        .and_then(|payload| match payload {
            KnownPayload::ContextCompactionCompleted(done) => {
                Some((done.summary, done.preserve_from_sequence))
            }
            _ => None,
        })
        .unwrap_or_else(|| ("(compacted)".to_owned(), None));
    let start = preserve_from
        .and_then(|sequence| events.iter().position(|event| event.sequence >= sequence))
        .filter(|start| *start <= index)
        .unwrap_or(index + 1);
    CompactionSplit {
        summary: Some(summary),
        events: &events[start..],
    }
}
