// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Tool-call transcript projection from canonical tool events.

use super::*;
use crate::projection::run_projection::touch_run;
use crate::projection::transcript_projection::{compact_tool_args, find_tool_mut};

fn call_id<'a>(payload: Option<&'a str>, event: &'a EventEnvelope) -> Option<&'a str> {
    payload.or_else(|| {
        event
            .metadata
            .get("external_call_id")
            .and_then(|value| value.as_str())
    })
}

/// Resolve a tool lifecycle event to its transcript item. Events without a
/// call id (older logs and some external harnesses) fall back to the tool
/// name; settling every same-name call still in flight keeps legacy replays
/// from leaving an earlier batch member stuck as running.
fn settle_tool(
    projection: &mut SessionProjection,
    name: &str,
    call_id: Option<&str>,
    status: &str,
    event_id: &EventId,
    error: Option<&str>,
) -> bool {
    if let Some(call_id) = call_id {
        if let Some(TranscriptItem::Tool {
            status: slot,
            output,
            event_id: slot_event,
            ..
        }) = find_tool_mut(projection, Some(name), Some(call_id))
        {
            *slot = status.to_owned();
            *slot_event = event_id.clone();
            if let (Some(error), None) = (error, output.as_ref()) {
                *output = Some(error.to_owned());
            }
            return true;
        }
        return false;
    }
    let mut matched = false;
    for item in projection.transcript.iter_mut().rev() {
        let TranscriptItem::Tool {
            name: item_name,
            status: slot,
            event_id: slot_event,
            output,
            ..
        } = item
        else {
            continue;
        };
        if item_name != name || !matches!(slot.as_str(), "requested" | "running") {
            continue;
        }
        *slot = status.to_owned();
        if !matched {
            *slot_event = event_id.clone();
            if let (Some(error), None) = (error, output.as_ref()) {
                *output = Some(error.to_owned());
            }
        }
        matched = true;
    }
    matched
}

pub(super) fn apply_tool_event(
    projection: &mut SessionProjection,
    event: &EventEnvelope,
    payload: KnownPayload,
) -> Result<bool> {
    match payload {
        KnownPayload::ToolRequested(tool) => {
            let arguments = compact_tool_args(&tool.arguments);
            if let Some(TranscriptItem::Tool {
                status,
                arguments: slot,
                call_id,
                event_id,
                ..
            }) = find_tool_mut(projection, Some(&tool.tool), tool.call_id.as_deref())
            {
                // A duplicate request for an already finished call must not
                // put the activity line back into the present tense.
                if !matches!(status.as_str(), "completed" | "failed" | "error") {
                    *status = "requested".to_owned();
                }
                if arguments.is_some() {
                    *slot = arguments;
                }
                if call_id.is_none() {
                    *call_id = tool.call_id;
                }
                *event_id = event.event_id.clone();
            } else {
                projection.transcript.push(TranscriptItem::Tool {
                    name: tool.tool,
                    status: "requested".to_owned(),
                    event_id: event.event_id.clone(),
                    arguments,
                    output: None,
                    call_id: tool.call_id,
                    attachments: Vec::new(),
                });
            }
            touch_run(projection, event)?;
        }
        KnownPayload::ToolStarted(tool) => {
            if let Some(TranscriptItem::Tool { status, .. }) = find_tool_mut(
                projection,
                Some(&tool.tool),
                call_id(tool.call_id.as_deref(), event),
            ) {
                *status = "running".to_owned();
            }
            touch_run(projection, event)?;
        }
        KnownPayload::ToolOutput(output) => {
            if let Some(TranscriptItem::Tool {
                output: slot,
                status,
                attachments,
                ..
            }) = find_tool_mut(projection, None, output.call_id.as_deref())
            {
                *slot = Some(output.text);
                if !output.attachments.is_empty() {
                    attachments.clone_from(&output.attachments);
                }
                if status == "requested" {
                    *status = "running".to_owned();
                }
            } else {
                projection.transcript.push(TranscriptItem::Tool {
                    name: "tool".to_owned(),
                    status: "output".to_owned(),
                    event_id: event.event_id.clone(),
                    arguments: None,
                    output: Some(output.text),
                    call_id: output.call_id,
                    attachments: output.attachments,
                });
            }
            touch_run(projection, event)?;
        }
        KnownPayload::ToolCompleted(tool) => {
            let status = if tool.ok { "completed" } else { "failed" };
            if !settle_tool(
                projection,
                &tool.tool,
                call_id(tool.call_id.as_deref(), event),
                status,
                &event.event_id,
                None,
            ) {
                projection.transcript.push(TranscriptItem::Tool {
                    name: tool.tool,
                    status: status.to_owned(),
                    event_id: event.event_id.clone(),
                    arguments: None,
                    output: None,
                    call_id: tool.call_id,
                    attachments: Vec::new(),
                });
            }
            touch_run(projection, event)?;
        }
        KnownPayload::ToolFailed(failed) => {
            if !settle_tool(
                projection,
                &failed.tool,
                call_id(failed.call_id.as_deref(), event),
                "failed",
                &event.event_id,
                Some(&failed.error),
            ) {
                projection.transcript.push(TranscriptItem::Tool {
                    name: failed.tool,
                    status: "failed".to_owned(),
                    event_id: event.event_id.clone(),
                    arguments: None,
                    output: Some(failed.error),
                    call_id: failed.call_id,
                    attachments: Vec::new(),
                });
            }
            touch_run(projection, event)?;
        }
        _ => return Ok(false),
    }
    Ok(true)
}
