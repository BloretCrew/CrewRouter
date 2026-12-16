// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

pub(super) fn apply_work_event(
    projection: &mut SessionProjection,
    event: &EventEnvelope,
    payload: &KnownPayload,
) -> bool {
    match payload {
        KnownPayload::TaskCreated(task) => {
            projection.tasks.push(TaskView {
                id: task.task_id.clone(),
                title: task.title.clone(),
                status: if task.delay_until.is_some() {
                    TaskStatus::Scheduled
                } else {
                    TaskStatus::Queued
                },
            });
            projection.transcript.push(TranscriptItem::System {
                summary: format!("task created: {}", task.title),
                event_id: event.event_id.clone(),
            });
        }
        KnownPayload::TaskStarted(task) => {
            if let Some(view) = projection
                .tasks
                .iter_mut()
                .find(|item| item.id == task.task_id)
            {
                view.status = TaskStatus::Running;
            }
        }
        KnownPayload::TaskCompleted(task) => {
            if let Some(view) = projection
                .tasks
                .iter_mut()
                .find(|item| item.id == task.task_id)
            {
                view.status = TaskStatus::Completed;
            }
            projection.transcript.push(TranscriptItem::System {
                summary: format!(
                    "task completed: {}",
                    task.summary
                        .clone()
                        .unwrap_or_else(|| task.task_id.to_string())
                ),
                event_id: event.event_id.clone(),
            });
        }
        KnownPayload::TaskFailed(task) => {
            if let Some(view) = projection
                .tasks
                .iter_mut()
                .find(|item| item.id == task.task_id)
            {
                view.status = TaskStatus::Failed;
            }
            projection.transcript.push(TranscriptItem::System {
                summary: format!("task failed: {}", task.error),
                event_id: event.event_id.clone(),
            });
        }
        KnownPayload::TaskPaused(task) => {
            if let Some(view) = projection
                .tasks
                .iter_mut()
                .find(|item| item.id == task.task_id)
            {
                view.status = TaskStatus::Paused;
            }
            projection.transcript.push(TranscriptItem::System {
                summary: "task paused for user input".to_owned(),
                event_id: event.event_id.clone(),
            });
        }
        KnownPayload::TaskWakeup(task) => {
            projection.transcript.push(TranscriptItem::System {
                summary: format!("task wakeup {}", task.task_id),
                event_id: event.event_id.clone(),
            });
        }
        KnownPayload::SubagentSpawned(spawned) => {
            if let Some(view) = projection
                .subagents
                .iter_mut()
                .find(|item| item.id == spawned.agent_id)
            {
                view.role.clone_from(&spawned.role);
                view.child_session_id.clone_from(&spawned.child_session_id);
                view.depth = spawned.depth;
                if !is_terminal_status(&view.status) {
                    view.status = "running".to_owned();
                }
            } else {
                projection.subagents.push(SubagentView {
                    id: spawned.agent_id.clone(),
                    role: spawned.role.clone(),
                    child_session_id: spawned.child_session_id.clone(),
                    status: "running".to_owned(),
                    summary: None,
                    depth: spawned.depth,
                    spawned_at: Some(event.timestamp),
                    duration_ms: None,
                    input_tokens: 0,
                    output_tokens: 0,
                    turns: 0,
                    progress: None,
                });
            }
            projection.transcript.push(TranscriptItem::System {
                summary: format!("subagent spawned: {}", spawned.role),
                event_id: event.event_id.clone(),
            });
        }
        KnownPayload::SubagentResumed(resumed) => {
            if let Some(view) = projection
                .subagents
                .iter_mut()
                .find(|item| item.id == resumed.agent_id)
            {
                view.status = "running".to_owned();
                view.spawned_at = Some(event.timestamp);
                view.summary = None;
                view.duration_ms = None;
                view.input_tokens = 0;
                view.output_tokens = 0;
                view.turns = 0;
                view.progress = None;
            }
        }
        KnownPayload::SubagentResumeFailed(failed) => {
            if let Some(view) = projection
                .subagents
                .iter_mut()
                .find(|item| item.id == failed.agent_id)
            {
                view.status.clone_from(&failed.restored_status);
                view.summary = Some(failed.error.clone());
                view.duration_ms = duration_ms(view.spawned_at, event.timestamp);
                view.progress = None;
            }
            projection.transcript.push(TranscriptItem::System {
                summary: format!("subagent resume failed: {}", failed.error),
                event_id: event.event_id.clone(),
            });
        }
        KnownPayload::SubagentMessage(message) => {
            if let Some(view) = projection
                .subagents
                .iter_mut()
                .find(|item| item.id == message.agent_id)
            {
                if !is_terminal_status(&view.status) {
                    view.progress = Some(message.text.chars().take(400).collect());
                }
            }
        }
        KnownPayload::AgentMessageQueued(message) => {
            projection.transcript.push(TranscriptItem::System {
                summary: format!(
                    "agent message {} queued to {}: {}",
                    message.message_id, message.target_agent_id, message.summary
                ),
                event_id: event.event_id.clone(),
            });
        }
        KnownPayload::AgentMessageDelivered(message) => {
            projection.transcript.push(TranscriptItem::System {
                summary: format!(
                    "agent message {} delivered to {}",
                    message.message_id, message.target_agent_id
                ),
                event_id: event.event_id.clone(),
            });
        }
        KnownPayload::AgentMessageRejected(message) => {
            projection.transcript.push(TranscriptItem::System {
                summary: format!(
                    "agent message {} rejected: {}",
                    message.message_id,
                    message.reason.as_deref().unwrap_or("delivery failed")
                ),
                event_id: event.event_id.clone(),
            });
        }
        KnownPayload::SubagentCompleted(done) => {
            if let Some(view) = projection
                .subagents
                .iter_mut()
                .find(|item| item.id == done.agent_id)
            {
                view.status = "completed".to_owned();
                view.summary.clone_from(&done.summary);
                view.input_tokens = done.input_tokens;
                view.output_tokens = done.output_tokens;
                view.turns = done.turns;
                view.duration_ms = duration_ms(view.spawned_at, event.timestamp);
                view.progress = None;
            }
            projection.transcript.push(TranscriptItem::System {
                summary: format!(
                    "subagent completed: {}",
                    done.summary
                        .clone()
                        .unwrap_or_else(|| done.agent_id.to_string())
                ),
                event_id: event.event_id.clone(),
            });
        }
        KnownPayload::SubagentFailed(failed) => {
            if let Some(view) = projection
                .subagents
                .iter_mut()
                .find(|item| item.id == failed.agent_id)
            {
                view.status = failed
                    .status
                    .as_deref()
                    .filter(|status| matches!(*status, "failed" | "cancelled" | "interrupted"))
                    .unwrap_or_else(|| terminal_status(&failed.error))
                    .to_owned();
                view.summary = Some(failed.error.clone());
                view.duration_ms = duration_ms(view.spawned_at, event.timestamp);
                view.progress = None;
            }
        }
        _ => return false,
    }
    true
}

fn is_terminal_status(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "cancelled" | "interrupted")
}

fn terminal_status(error: &str) -> &'static str {
    let error = error.to_ascii_lowercase();
    if error == "cancelled" || error.contains("cancel") {
        "cancelled"
    } else if error == "interrupted" || error.contains("interrupt") {
        "interrupted"
    } else {
        "failed"
    }
}

fn duration_ms(
    start: Option<chrono::DateTime<chrono::Utc>>,
    end: chrono::DateTime<chrono::Utc>,
) -> Option<u64> {
    start.map(|start| (end - start).num_milliseconds().max(0) as u64)
}
