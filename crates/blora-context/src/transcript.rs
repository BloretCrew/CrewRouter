// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Compile canonical user, assistant, and tool events into provider messages.

use base64::Engine as _;
use blora_content::{AttachmentRef, AttachmentResolver, ContentPart, ImageData};
use blora_events::{EventEnvelope, KnownPayload};
use blora_model::{ChatMessage, ToolCall};
use blora_types::Result;

use crate::user_input_with_context;

pub const CLEARED_TOOL_RESULT: &str = "[old tool result cleared to save context]";

pub fn microcompact(
    messages: &mut [ChatMessage],
    keep_recent_tool_results: usize,
    threshold_chars: usize,
    max_tool_result_chars: usize,
) {
    for message in messages.iter_mut() {
        if message.role != "tool" {
            continue;
        }
        if let Some(content) = message.content.as_mut()
            && content.chars().count() > max_tool_result_chars
        {
            *content = crate::head_tail(content, max_tool_result_chars);
        }
    }
    let tool_indexes: Vec<usize> = messages
        .iter()
        .enumerate()
        .filter(|(_, message)| message.role == "tool")
        .map(|(index, _)| index)
        .collect();
    let total: usize = tool_indexes
        .iter()
        .map(|&index| {
            messages[index]
                .content
                .as_deref()
                .map_or(0, |content| content.chars().count())
        })
        .sum();
    if total <= threshold_chars {
        return;
    }
    let keep_from = tool_indexes.len().saturating_sub(keep_recent_tool_results);
    for &index in &tool_indexes[..keep_from] {
        messages[index].content = Some(CLEARED_TOOL_RESULT.to_owned());
    }
}

/// Compile the transcript only (no system blocks). Used by compaction requests.
pub fn compile_transcript(events: &[EventEnvelope]) -> Result<Vec<ChatMessage>> {
    compile_transcript_with_resolver(events, None)
}

/// Compile transcript messages, loading attachment bytes when a resolver is
/// available. Without a resolver, attachments stay as text placeholders.
pub fn compile_transcript_with_resolver(
    events: &[EventEnvelope],
    resolver: Option<&dyn AttachmentResolver>,
) -> Result<Vec<ChatMessage>> {
    let mut messages = Vec::new();
    let mut assistant_text = String::new();
    let mut tool_calls: Vec<ToolCall> = Vec::new();
    // Dispatch repeats the model's declarations, even after the first result flushes the batch.
    let mut outstanding = std::collections::HashSet::new();

    let flush_assistant = |messages: &mut Vec<ChatMessage>,
                           assistant_text: &mut String,
                           tool_calls: &mut Vec<ToolCall>| {
        if assistant_text.is_empty() && tool_calls.is_empty() {
            return;
        }
        let content = if assistant_text.is_empty() {
            None
        } else {
            Some(std::mem::take(assistant_text))
        };
        messages.push(ChatMessage::assistant(content, std::mem::take(tool_calls)));
    };

    for event in events {
        if event.event_type == "context.compaction.completed" {
            continue;
        }
        let Some(payload) = event.decode_payload()? else {
            continue;
        };
        match payload {
            KnownPayload::ModelRequested(_) => outstanding.clear(),
            KnownPayload::UserInput(input) => {
                outstanding.clear();
                flush_assistant(&mut messages, &mut assistant_text, &mut tool_calls);
                let text = user_input_with_context(event, &input.text);
                messages.push(message_with_attachments(
                    "user",
                    text,
                    &input.attachments,
                    resolver,
                ));
            }
            KnownPayload::AssistantDelta(delta) => assistant_text.push_str(&delta.text),
            KnownPayload::AssistantMessageCompleted(completed) => {
                if assistant_text.is_empty() {
                    assistant_text = completed.text;
                }
            }
            KnownPayload::ToolRequested(requested) => {
                if let Some(id) = requested.call_id.as_ref().filter(|id| !id.is_empty()) {
                    if !outstanding.insert(id.clone())
                        && !tool_calls.iter().any(|call| &call.id == id)
                    {
                        continue;
                    }
                }
                let call = ToolCall {
                    id: requested
                        .call_id
                        .unwrap_or_else(|| format!("call_{}", requested.tool)),
                    name: requested.tool,
                    arguments: requested.arguments.to_string(),
                };
                if let Some(existing) = tool_calls
                    .iter_mut()
                    .find(|existing| existing.id == call.id)
                {
                    *existing = call;
                } else {
                    tool_calls.push(call);
                }
            }
            KnownPayload::ToolOutput(output) => {
                flush_assistant(&mut messages, &mut assistant_text, &mut tool_calls);
                let call_id = output.call_id.unwrap_or_default();
                outstanding.remove(&call_id);
                messages.push(message_with_attachments(
                    "tool",
                    output.text,
                    &output.attachments,
                    resolver,
                ));
                if let Some(message) = messages.last_mut() {
                    message.tool_call_id = Some(call_id);
                }
            }
            KnownPayload::RecapFeedback(feedback) => {
                flush_assistant(&mut messages, &mut assistant_text, &mut tool_calls);
                messages.push(ChatMessage::text("user", recap_feedback_text(&feedback)));
            }
            _ => {}
        }
    }
    flush_assistant(&mut messages, &mut assistant_text, &mut tool_calls);
    Ok(messages)
}

fn recap_feedback_text(feedback: &blora_events::RecapFeedback) -> String {
    let mut text = format!(
        "[recap] 完成度复核未通过（第 {} 次）。请继续完成以下工作：\n",
        feedback.cycle.max(1)
    );
    if feedback.remaining.is_empty() {
        text.push_str("- 继续推进尚未完成的工作\n");
    } else {
        for item in &feedback.remaining {
            text.push_str("- ");
            text.push_str(item.trim());
            text.push('\n');
        }
    }
    if !feedback.reasons.is_empty() {
        text.push_str("\n复核意见：");
        text.push_str(&feedback.reasons.join("；"));
        text.push('\n');
    }
    if !feedback.summary.trim().is_empty() {
        text.push_str("\n总结：");
        text.push_str(feedback.summary.trim());
        text.push('\n');
    }
    text.push_str("\n不要重复已经完成的工作。完成上述工作后再次收尾，运行时将重新复核。");
    text
}

fn message_with_attachments(
    role: &str,
    text: String,
    attachments: &[AttachmentRef],
    resolver: Option<&dyn AttachmentResolver>,
) -> ChatMessage {
    if attachments.is_empty() {
        return ChatMessage::text(role, text);
    }
    let mut parts = Vec::new();
    if !text.is_empty() {
        parts.push(ContentPart::text(text));
    }
    if let Some(resolver) = resolver {
        for attachment in attachments {
            if attachment.kind != "image" {
                continue;
            }
            let Ok(bytes) = resolver.read(attachment) else {
                continue;
            };
            parts.push(ContentPart::Image {
                media_type: attachment.mime.clone(),
                data: ImageData::Base64 {
                    data: base64::engine::general_purpose::STANDARD.encode(bytes),
                },
                detail: None,
                alt: attachment.name.clone(),
            });
        }
    }
    if parts.is_empty() {
        ChatMessage::text(role, String::new())
    } else {
        ChatMessage::with_parts(role, parts)
    }
}
