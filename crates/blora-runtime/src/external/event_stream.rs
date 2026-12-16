// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::collections::{HashMap, HashSet};

use blora_events::{
    AssistantDelta, AssistantReasoning, KnownPayload, ModelRequested, ToolCompleted, ToolOutput,
    ToolRequested, ToolStarted, UsageRecorded,
};
use blora_harness::HarnessEvent;
use blora_types::{HarnessKind, Result, RunId, SessionId, TurnId};

use super::events::collect_warning;
use crate::Runtime;

pub(super) struct EventStream<'a> {
    runtime: &'a Runtime,
    session_id: &'a SessionId,
    run_id: &'a RunId,
    turn_id: &'a TurnId,
    harness: HarnessKind,
    text: String,
    tools: HashMap<String, String>,
    warnings: Vec<String>,
    seen_warnings: HashSet<String>,
    usage: (u64, u64, u64),
}

impl<'a> EventStream<'a> {
    pub(super) fn new(
        runtime: &'a Runtime,
        session_id: &'a SessionId,
        run_id: &'a RunId,
        turn_id: &'a TurnId,
        harness: HarnessKind,
    ) -> Self {
        Self {
            runtime,
            session_id,
            run_id,
            turn_id,
            harness,
            text: String::new(),
            tools: HashMap::new(),
            warnings: Vec::new(),
            seen_warnings: HashSet::new(),
            usage: (0, 0, 0),
        }
    }

    pub(super) fn process(&mut self, event: HarnessEvent) -> Result<()> {
        match event {
            HarnessEvent::Text { text } => {
                self.text.push_str(&text);
                self.emit(KnownPayload::AssistantDelta(AssistantDelta { text }))
            }
            HarnessEvent::Reasoning { text } => {
                self.emit(KnownPayload::AssistantReasoning(AssistantReasoning {
                    text,
                }))
            }
            HarnessEvent::ToolStarted {
                call_id,
                name,
                input,
            } => {
                self.tools.insert(call_id.clone(), name.clone());
                self.emit(KnownPayload::ToolRequested(ToolRequested {
                    tool: name.clone(),
                    arguments: input,
                    call_id: Some(call_id.clone()),
                }))
                .and_then(|()| {
                    self.runtime.emit_external_tool(
                        self.session_id,
                        self.run_id,
                        self.turn_id,
                        &call_id,
                        KnownPayload::ToolStarted(ToolStarted {
                            tool: name,
                            call_id: Some(call_id.clone()),
                        }),
                    )
                })
            }
            HarnessEvent::ToolFinished {
                call_id,
                output,
                is_error,
            } => {
                let name = self
                    .tools
                    .remove(&call_id)
                    .unwrap_or_else(|| "external tool".to_owned());
                self.emit(KnownPayload::ToolOutput(ToolOutput {
                    text: output,
                    call_id: Some(call_id.clone()),
                    truncated: false,
                    ..Default::default()
                }))
                .and_then(|()| {
                    self.runtime.emit_external_tool(
                        self.session_id,
                        self.run_id,
                        self.turn_id,
                        &call_id,
                        KnownPayload::ToolCompleted(ToolCompleted {
                            tool: name,
                            ok: !is_error,
                            call_id: Some(call_id.clone()),
                        }),
                    )
                })
            }
            HarnessEvent::Usage {
                input_tokens,
                output_tokens,
                cached_input_tokens,
            } => {
                let next = (input_tokens, output_tokens, cached_input_tokens);
                let result = self.emit(KnownPayload::UsageRecorded(UsageRecorded {
                    input_tokens: next.0.saturating_sub(self.usage.0),
                    output_tokens: next.1.saturating_sub(self.usage.1),
                    cached_tokens: next.2.saturating_sub(self.usage.2),
                }));
                self.usage = (
                    self.usage.0.max(next.0),
                    self.usage.1.max(next.1),
                    self.usage.2.max(next.2),
                );
                result
            }
            HarnessEvent::Session { model, .. } => match model {
                Some(model) => self.emit(KnownPayload::ModelRequested(ModelRequested {
                    provider: self.harness.as_str().to_owned(),
                    model,
                })),
                None => Ok(()),
            },
            HarnessEvent::Warning { message } => {
                collect_warning(&mut self.seen_warnings, &mut self.warnings, message);
                Ok(())
            }
        }
    }

    fn emit(&self, payload: KnownPayload) -> Result<()> {
        self.runtime.emit(
            self.session_id,
            Some(self.run_id),
            Some(self.turn_id),
            payload,
        )
    }

    pub(super) fn finish_tools(&mut self) -> HashMap<String, String> {
        std::mem::take(&mut self.tools)
    }

    pub(super) fn into_result(self) -> (String, Vec<String>) {
        (self.text, self.warnings)
    }
}
