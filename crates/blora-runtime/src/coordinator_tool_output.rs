// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;
use crate::coordinator_helpers::{MAX_TOOL_RESULT_CHARS, spill_tool_output};
use blora_content::ToolOutcome;

impl Runtime {
    pub(super) fn record_tool_success_output(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        call: &ToolCall,
        workspace: &str,
        outcome: ToolOutcome,
        additional_context: Option<String>,
        nudge: bool,
    ) -> Result<()> {
        let mut text = outcome.as_text();
        let attachments = outcome.attachments();
        let metadata = serde_json::to_value(&outcome.metadata).unwrap_or(Value::Null);
        if let Some(extra) = additional_context {
            text.push_str("\n\n<hook_context>\n");
            text.push_str(&extra);
            text.push_str("\n</hook_context>");
        }
        if nudge {
            text.push_str(
                "\n\n<system-reminder>You have issued the same tool call several times in a row. Change approach or finish with a final answer.</system-reminder>",
            );
        }
        let (recorded, truncated) = self.record_tool_output_text(workspace, &call.id, text);
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::ToolOutput(ToolOutput {
                text: recorded,
                call_id: Some(call.id.clone()),
                truncated,
                attachments,
                metadata,
            }),
        )?;
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::ToolCompleted(ToolCompleted {
                tool: call.name.clone(),
                ok: true,
                call_id: Some(call.id.clone()),
            }),
        )
    }

    pub(super) fn record_tool_failure_output(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        call: &ToolCall,
        message: String,
    ) -> Result<()> {
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::ToolFailed(ToolFailed {
                tool: call.name.clone(),
                error: message.clone(),
                call_id: Some(call.id.clone()),
            }),
        )?;
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::ToolOutput(ToolOutput {
                text: message,
                call_id: Some(call.id.clone()),
                truncated: false,
                ..Default::default()
            }),
        )
    }

    pub(super) fn record_tool_output_text(
        &self,
        workspace: &str,
        call_id: &str,
        text: String,
    ) -> (String, bool) {
        let limit = self
            .config
            .limits
            .max_tool_result_chars
            .unwrap_or(MAX_TOOL_RESULT_CHARS);
        let truncated = text.chars().count() > limit;
        let recorded = if truncated {
            let mut cut = blora_context::head_tail(&text, limit);
            if self.config.tool_services.persist_tool_output {
                if let Some(saved) = spill_tool_output(workspace, call_id, &text) {
                    cut.push_str(&format!(
                        "\n\n[full output saved to {saved}; page through it with read_file offset/limit]"
                    ));
                }
            }
            cut
        } else {
            text
        };
        (recorded, truncated)
    }
}
