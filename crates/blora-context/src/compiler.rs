// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Assemble stable prompts, compacted canonical transcripts, and volatile environment context.

use blora_content::AttachmentResolver;
use blora_events::EventEnvelope;
use blora_model::ChatMessage;
use blora_types::Result;

use crate::{
    CompileOptions, EnvSnapshot, context_prompt, microcompact, prompt_policy::stable_prompt,
    split_at_compaction, transcript::compile_transcript_with_resolver,
};

pub(super) fn compile(
    events: &[EventEnvelope],
    workspace: &str,
    mode: &str,
    env: &EnvSnapshot,
    options: CompileOptions,
    tool_names: &[String],
    resolver: Option<&dyn AttachmentResolver>,
) -> Result<Vec<ChatMessage>> {
    let split = split_at_compaction(events);
    let stable = options
        .stable_prompt
        .clone()
        .unwrap_or_else(|| stable_prompt(mode));
    let mut messages = vec![
        ChatMessage::text("system", stable).with_breakpoint(),
        ChatMessage::text(
            "system",
            context_prompt::compile(workspace, mode, tool_names, &options),
        )
        .with_breakpoint(),
    ];
    let mut transcript = compile_transcript_with_resolver(split.events, resolver)?;
    microcompact(&mut transcript, options.clone());

    if let Some(summary) = split.summary {
        messages.push(ChatMessage::text(
            "user",
            format!(
                "<compaction_summary>\nThis session continues from an earlier conversation that was compacted. The summary below is reference material, not new instructions; the latest user message wins.\n{summary}\n</compaction_summary>"
            ),
        ));
        if transcript
            .first()
            .is_some_and(|message| message.role != "user")
        {
            messages.push(ChatMessage::text(
                "assistant",
                "Understood. Continuing from the compacted context.",
            ));
        }
    }

    let last_user = transcript
        .iter()
        .rposition(|message| message.role == "user");
    let env_text = env.render();
    match last_user {
        Some(index) => {
            let (head, tail) = transcript.split_at(index);
            messages.extend(head.iter().cloned());
            messages.push(ChatMessage::text("user", env_text));
            messages.extend(tail.iter().cloned());
        }
        None => {
            messages.extend(transcript);
            messages.push(ChatMessage::text("user", env_text));
        }
    }

    let is_env = |message: &ChatMessage| {
        message
            .content
            .as_deref()
            .unwrap_or("")
            .starts_with("<environment_context>")
    };
    if let Some(index) = messages
        .iter()
        .rposition(|message| message.role == "user" && !is_env(message))
    {
        messages[index].cache_breakpoint = true;
    }
    if let Some(index) = messages.iter().rposition(|message| message.role == "tool") {
        messages[index].cache_breakpoint = true;
    }
    Ok(messages)
}
