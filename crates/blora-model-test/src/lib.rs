// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Deterministic provider used only by unit and integration tests.
//!
//! This crate is a dev-dependency of the crates that need scripted completions.
//! It is deliberately absent from every shipped binary so a released build can
//! never resolve to a synthetic provider.

use std::collections::VecDeque;
use std::sync::Mutex;

use blora_model::{Completion, CompletionRequest, Provider, StreamEvent, ToolCall};
use blora_types::{BloraError, CancelToken, Result};
use serde_json::json;

/// A provider that emits pre-programmed completions and otherwise replies with
/// a small deterministic script so tests can drive tool and subagent flows.
pub struct ScriptedProvider {
    scripted: Mutex<VecDeque<Completion>>,
}

impl ScriptedProvider {
    #[must_use]
    pub fn new() -> Self {
        Self {
            scripted: Mutex::new(VecDeque::new()),
        }
    }

    pub fn push(&self, completion: Completion) {
        self.scripted.lock().unwrap().push_back(completion);
    }
}

impl Default for ScriptedProvider {
    fn default() -> Self {
        Self::new()
    }
}

impl Provider for ScriptedProvider {
    fn name(&self) -> &str {
        "scripted"
    }

    fn complete(
        &self,
        request: &CompletionRequest,
        cancel: &CancelToken,
        on_event: &mut dyn FnMut(StreamEvent) -> Result<()>,
    ) -> Result<Completion> {
        if cancel.is_cancelled() {
            return Err(BloraError::Cancelled);
        }
        if let Some(scripted) = self.scripted.lock().unwrap().pop_front() {
            emit_completion(&scripted, on_event)?;
            return Ok(scripted);
        }
        let last_role = request.messages.last().map(|message| message.role.as_str());
        let system = request
            .messages
            .iter()
            .filter(|message| message.role == "system")
            .filter_map(|message| message.content.as_deref())
            .collect::<Vec<_>>()
            .join("\n");
        let last_user = request
            .messages
            .iter()
            .rev()
            .find(|message| message.role == "user")
            .and_then(|message| message.content.clone())
            .unwrap_or_default();
        let completion = if last_user.contains("[compaction request]") {
            let lines = last_user.lines().count();
            Completion {
                text: format!(
                    "## Goal\nContinue the session.\n## Progress\nSummarised {lines} lines of history.\n## Next steps\nResume from the latest user request."
                ),
                finish_reason: "stop".to_owned(),
                ..Completion::default()
            }
        } else if last_role == Some("tool") {
            let listing = request
                .messages
                .iter()
                .rev()
                .find(|message| message.role == "tool")
                .and_then(|message| message.content.clone())
                .unwrap_or_default();
            let text = format!(
                "Scripted provider finished after tools.\n\n{}\n\nSet BLORA_API_KEY to use a real model.",
                truncate(&listing, 1500)
            );
            Completion {
                text,
                finish_reason: "stop".to_owned(),
                ..Completion::default()
            }
        } else if last_user.contains("WRITE_FILE") {
            Completion {
                tool_calls: vec![ToolCall {
                    id: "call_mock_write".to_owned(),
                    name: "write_file".to_owned(),
                    arguments: json!({"path": "ok.txt", "contents": "ok"}).to_string(),
                }],
                finish_reason: "tool_calls".to_owned(),
                ..Completion::default()
            }
        } else if last_user.contains("[background-task]")
            || last_user.contains("[subagent:")
            || last_user.contains("Do not spawn another subagent")
        {
            Completion {
                tool_calls: vec![ToolCall {
                    id: "call_mock_list".to_owned(),
                    name: "list_dir".to_owned(),
                    arguments: json!({"path": "."}).to_string(),
                }],
                finish_reason: "tool_calls".to_owned(),
                ..Completion::default()
            }
        } else if (system.contains("# Mode: Agent")
            || last_user.to_ascii_lowercase().contains("delegate")
            || last_user.to_ascii_lowercase().contains("subagent"))
            && !last_user.starts_with("[subagent-result")
        {
            Completion {
                tool_calls: vec![ToolCall {
                    id: "call_mock_delegate".to_owned(),
                    name: "delegate".to_owned(),
                    arguments: json!({
                        "role": "worker",
                        "prompt": last_user
                    })
                    .to_string(),
                }],
                finish_reason: "tool_calls".to_owned(),
                ..Completion::default()
            }
        } else if system.contains("Imagine mode") {
            let prompt = last_user.lines().next().unwrap_or("image").trim();
            Completion {
                tool_calls: vec![ToolCall {
                    id: "call_mock_image".to_owned(),
                    name: "generate_image".to_owned(),
                    arguments: json!({
                        "prompt": prompt,
                        "aspect_ratio": "1:1",
                        "n": 1
                    })
                    .to_string(),
                }],
                finish_reason: "tool_calls".to_owned(),
                ..Completion::default()
            }
        } else if system.contains("# Mode: Work") {
            Completion {
                tool_calls: vec![ToolCall {
                    id: "call_mock_schedule".to_owned(),
                    name: "schedule_task".to_owned(),
                    arguments: json!({
                        "title": "follow-up",
                        "prompt": last_user,
                        "delay_seconds": 0
                    })
                    .to_string(),
                }],
                finish_reason: "tool_calls".to_owned(),
                ..Completion::default()
            }
        } else {
            Completion {
                tool_calls: vec![ToolCall {
                    id: "call_mock_list".to_owned(),
                    name: "list_dir".to_owned(),
                    arguments: json!({"path": "."}).to_string(),
                }],
                finish_reason: "tool_calls".to_owned(),
                ..Completion::default()
            }
        };
        emit_completion(&completion, on_event)?;
        Ok(completion)
    }
}

fn emit_completion(
    completion: &Completion,
    on_event: &mut dyn FnMut(StreamEvent) -> Result<()>,
) -> Result<()> {
    if !completion.text.is_empty() {
        on_event(StreamEvent::TextDelta(completion.text.clone()))?;
    }
    for call in &completion.tool_calls {
        on_event(StreamEvent::ToolCall(call.clone()))?;
    }
    Ok(())
}

fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_owned()
    } else {
        format!("{}…", text.chars().take(max).collect::<String>())
    }
}
