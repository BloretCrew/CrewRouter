// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::collections::HashMap;

use blora_events::EventEnvelope;
use serde::Serialize;

#[derive(Serialize)]
pub(crate) struct Guidance {
    outcome: &'static str,
    automatic_replay: bool,
    checks: [&'static str; 3],
    next_step: &'static str,
    #[serde(default)]
    recorded_tools: Vec<RecordedToolEvidence>,
}

#[derive(Serialize)]
struct RecordedToolEvidence {
    sequence: u64,
    tool: Option<String>,
    event: &'static str,
    verification_focus: &'static str,
}

pub(crate) fn guidance(events: &[EventEnvelope], run_id: Option<&str>) -> Guidance {
    Guidance {
        outcome: "unknown",
        automatic_replay: false,
        checks: [
            "canonical event history for the request/run",
            "tool request/output/completion details",
            "workspace changes and affected external systems",
        ],
        next_step: "only after explicit user review, start a new run with a new request_id",
        recorded_tools: recorded_tool_evidence(events, run_id),
    }
}

fn recovery_verification_focus(tool: &str) -> &'static str {
    match tool {
        "write_file" | "apply_patch" => {
            "inspect the named workspace file and current diff; do not overwrite without review"
        }
        "shell" | "process" => {
            "inspect workspace state, processes, and any external systems the command may have touched"
        }
        "git_worktree" => {
            "inspect repository refs and worktree directories before retrying or removing anything"
        }
        "schedule_task" => "inspect queued/running task state before creating a replacement task",
        "git_commit" | "git_push" | "git_pull" => {
            "inspect repository history and remote state before retrying the Git operation"
        }
        _ => {
            "inspect the relevant workspace and external system; the recorded request does not prove its effect"
        }
    }
}

fn recorded_tool_evidence(
    events: &[EventEnvelope],
    run_id: Option<&str>,
) -> Vec<RecordedToolEvidence> {
    let Some(run_id) = run_id else {
        return Vec::new();
    };
    let mut calls = HashMap::<String, String>::new();
    let mut evidence = Vec::new();
    for event in events.iter().filter(|event| {
        event
            .run_id
            .as_ref()
            .is_some_and(|id| id.as_str() == run_id)
    }) {
        let event_name = match event.event_type.as_str() {
            "tool.requested" => "requested",
            "tool.started" => "started",
            "tool.output" => "output_recorded",
            "tool.completed" => "completed",
            "tool.failed" => "failed",
            _ => continue,
        };
        let tool = event.payload["tool"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| {
                event.payload["call_id"]
                    .as_str()
                    .and_then(|call_id| calls.get(call_id).cloned())
            });
        if event_name == "requested"
            && let (Some(call_id), Some(name)) = (
                event.payload["call_id"].as_str(),
                event.payload["tool"].as_str(),
            )
        {
            calls.insert(call_id.to_owned(), name.to_owned());
        }
        evidence.push(RecordedToolEvidence {
            sequence: event.sequence,
            verification_focus: recovery_verification_focus(tool.as_deref().unwrap_or("")),
            tool,
            event: event_name,
        });
        if evidence.len() >= 80 {
            break;
        }
    }
    evidence
}

#[cfg(test)]
mod tests {
    use super::*;
    use blora_events::{NewEvent, ToolOutput, ToolRequested};
    use blora_types::{RunId, SessionId};

    fn tool_event(
        session: &SessionId,
        run: &RunId,
        sequence: u64,
        payload: blora_events::KnownPayload,
    ) -> EventEnvelope {
        EventEnvelope::stamped(
            NewEvent::new(session.clone(), payload).with_run(run.clone()),
            sequence,
        )
        .unwrap()
    }

    #[test]
    fn guidance_tracks_only_run_tool_events_and_resolves_call_ids() {
        let session = SessionId::generate();
        let run = RunId::generate();
        let other_run = RunId::generate();
        let events = [
            tool_event(
                &session,
                &run,
                1,
                blora_events::KnownPayload::ToolRequested(ToolRequested {
                    tool: "write_file".to_owned(),
                    arguments: serde_json::json!({"path":"private"}),
                    call_id: Some("call-1".to_owned()),
                }),
            ),
            tool_event(
                &session,
                &other_run,
                2,
                blora_events::KnownPayload::ToolRequested(ToolRequested {
                    tool: "shell".to_owned(),
                    arguments: serde_json::json!({}),
                    call_id: Some("call-other".to_owned()),
                }),
            ),
            tool_event(
                &session,
                &run,
                3,
                blora_events::KnownPayload::ToolOutput(ToolOutput {
                    text: "private output".to_owned(),
                    call_id: Some("call-1".to_owned()),
                    ..ToolOutput::default()
                }),
            ),
        ];

        let result = guidance(&events, Some(run.as_str()));
        assert_eq!(result.recorded_tools.len(), 2);
        assert_eq!(result.recorded_tools[0].event, "requested");
        assert_eq!(result.recorded_tools[1].event, "output_recorded");
        assert_eq!(result.recorded_tools[1].tool.as_deref(), Some("write_file"));
        assert!(
            result.recorded_tools[0]
                .verification_focus
                .contains("workspace file")
        );
        assert!(guidance(&events, None).recorded_tools.is_empty());
    }

    #[test]
    fn recorded_tool_evidence_is_bounded() {
        let session = SessionId::generate();
        let run = RunId::generate();
        let events = (1..=100)
            .map(|sequence| {
                tool_event(
                    &session,
                    &run,
                    sequence,
                    blora_events::KnownPayload::ToolStarted(blora_events::ToolStarted {
                        tool: "shell".to_owned(),
                        call_id: None,
                    }),
                )
            })
            .collect::<Vec<_>>();
        assert_eq!(
            recorded_tool_evidence(&events, Some(run.as_str())).len(),
            80
        );
    }
}
