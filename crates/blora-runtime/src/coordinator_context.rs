// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

pub(super) fn compile_turn_messages(
    runtime: &Runtime,
    events: &[EventEnvelope],
    exec_root: &str,
    mode: Mode,
    environment: &EnvSnapshot,
    tool_names: &[String],
    attachments: &dyn blora_content::AttachmentResolver,
) -> Result<Vec<ChatMessage>> {
    compile_messages_with_options(
        events,
        exec_root,
        mode.as_str(),
        environment,
        runtime.compile_options(),
        tool_names,
        Some(attachments),
    )
}

pub(super) fn compile_after_compaction(
    events: &[EventEnvelope],
    exec_root: &str,
    mode: Mode,
    environment: &EnvSnapshot,
    tool_names: &[String],
) -> Result<Vec<ChatMessage>> {
    compile_messages_with_tools(events, exec_root, mode.as_str(), environment, tool_names)
}

pub(super) enum CompactionResult {
    NotNeeded(Vec<ChatMessage>),
    Compacted(Vec<ChatMessage>),
    Cancelled,
}

pub(super) struct TurnMessageContext<'a> {
    pub(super) runtime: &'a Runtime,
    pub(super) session_id: &'a SessionId,
    pub(super) model: &'a str,
    pub(super) provider: &'a dyn Provider,
    pub(super) cancel: &'a CancelToken,
    pub(super) budget: &'a super::ContextBudget,
    pub(super) exec_root: &'a str,
    pub(super) mode: Mode,
    pub(super) environment: &'a EnvSnapshot,
    pub(super) tool_names: &'a [String],
    pub(super) attachments: &'a dyn blora_content::AttachmentResolver,
}

pub(super) fn prepare_turn_messages(context: TurnMessageContext<'_>) -> Result<CompactionResult> {
    let TurnMessageContext {
        runtime,
        session_id,
        model,
        provider,
        cancel,
        budget,
        exec_root,
        mode,
        environment,
        tool_names,
        attachments,
    } = context;
    let mut events = runtime.store.load_events(session_id)?;
    let messages = compile_turn_messages(
        runtime,
        &events,
        exec_root,
        mode,
        environment,
        tool_names,
        attachments,
    )?;
    compact_if_needed(
        TurnMessageContext {
            runtime,
            session_id,
            model,
            provider,
            cancel,
            budget,
            exec_root,
            mode,
            environment,
            tool_names,
            attachments,
        },
        &mut events,
        messages,
    )
}

pub(super) fn compact_if_needed(
    context: TurnMessageContext<'_>,
    events: &mut Vec<EventEnvelope>,
    messages: Vec<ChatMessage>,
) -> Result<CompactionResult> {
    let TurnMessageContext {
        runtime,
        session_id,
        model,
        provider,
        cancel,
        budget,
        exec_root,
        mode,
        environment,
        tool_names,
        attachments: _,
    } = context;
    if !budget.should_compact(estimate_messages(&messages)) {
        return Ok(CompactionResult::NotNeeded(messages));
    }
    match runtime.compact_with(session_id, Some((provider, model)), cancel, "auto") {
        Ok(_) => {
            *events = runtime.store.load_events(session_id)?;
            compile_after_compaction(events, exec_root, mode, environment, tool_names)
                .map(CompactionResult::Compacted)
        }
        Err(BloraError::Cancelled) => Ok(CompactionResult::Cancelled),
        Err(error) => {
            tracing::warn!("auto-compaction skipped: {error}");
            Ok(CompactionResult::NotNeeded(messages))
        }
    }
}
