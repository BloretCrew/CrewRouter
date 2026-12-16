// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use crate::coordinator_helpers::{CONTINUE_PROMPT, DOOM_LOOP_NUDGE, MAX_LENGTH_CONTINUATIONS};
use blora_model::{ChatMessage, ToolCall};

#[derive(Default)]
pub(super) struct TurnPolicy {
    last_fingerprint: Option<String>,
    repeat_count: u32,
    continuations: u32,
}

impl TurnPolicy {
    pub(super) fn should_continue_after_length_limit(
        &mut self,
        finish_reason: &str,
        turn: u32,
        max_turns: u32,
    ) -> bool {
        is_output_limit(finish_reason) && self.record_length_continuation(turn, max_turns)
    }

    pub(super) fn has_continuation(&self) -> bool {
        self.continuations > 0
    }

    pub(super) fn append_continuation_prompt(&self, messages: &mut Vec<ChatMessage>) -> bool {
        if !self.has_continuation()
            || !messages
                .last()
                .is_some_and(|message| message.role == "assistant")
        {
            return false;
        }
        messages.push(ChatMessage::text("user", CONTINUE_PROMPT));
        true
    }

    pub(super) fn record_length_continuation(&mut self, turn: u32, max_turns: u32) -> bool {
        if self.continuations >= MAX_LENGTH_CONTINUATIONS || turn >= max_turns {
            return false;
        }
        self.continuations += 1;
        true
    }

    pub(super) fn observe_tool_batch(&mut self, calls: &[ToolCall]) -> ToolBatchPolicy {
        let fingerprint = calls
            .iter()
            .map(|call| format!("{}:{}", call.name, call.arguments))
            .collect::<Vec<_>>()
            .join("|");
        if self.last_fingerprint.as_deref() == Some(fingerprint.as_str()) {
            self.repeat_count += 1;
        } else {
            self.repeat_count = 0;
            self.last_fingerprint = Some(fingerprint);
        }
        if self.repeat_count >= DOOM_LOOP_NUDGE * 2 {
            return ToolBatchPolicy::Abort;
        }
        let nudge = self.repeat_count >= DOOM_LOOP_NUDGE;
        self.continuations = 0;
        ToolBatchPolicy::Dispatch { nudge }
    }
}

pub(super) fn is_output_limit(finish_reason: &str) -> bool {
    matches!(
        finish_reason.to_ascii_lowercase().as_str(),
        "length" | "max_tokens" | "max_output_tokens"
    )
}

pub(super) enum ToolBatchPolicy {
    Abort,
    Dispatch { nudge: bool },
}

pub(super) const DOOM_LOOP_ERROR: &str = "repeated tool calls detected; aborting loop";

#[cfg(test)]
mod tests {
    use super::*;

    fn batch() -> Vec<ToolCall> {
        vec![ToolCall {
            id: "call-1".to_owned(),
            name: "read_file".to_owned(),
            arguments: "{\"path\":\"a\"}".to_owned(),
        }]
    }

    #[test]
    fn repeated_batches_nudge_then_abort_and_new_batch_resets_count() {
        let calls = batch();
        let mut policy = TurnPolicy::default();
        assert!(matches!(
            policy.observe_tool_batch(&calls),
            ToolBatchPolicy::Dispatch { nudge: false }
        ));
        for _ in 0..DOOM_LOOP_NUDGE - 1 {
            assert!(matches!(
                policy.observe_tool_batch(&calls),
                ToolBatchPolicy::Dispatch { nudge: false }
            ));
        }
        assert!(matches!(
            policy.observe_tool_batch(&calls),
            ToolBatchPolicy::Dispatch { nudge: true }
        ));
        for _ in 0..DOOM_LOOP_NUDGE - 1 {
            let _ = policy.observe_tool_batch(&calls);
        }
        assert!(matches!(
            policy.observe_tool_batch(&calls),
            ToolBatchPolicy::Abort
        ));

        let different = vec![ToolCall {
            arguments: "{}".to_owned(),
            ..calls[0].clone()
        }];
        assert!(matches!(
            policy.observe_tool_batch(&different),
            ToolBatchPolicy::Dispatch { nudge: false }
        ));
    }

    #[test]
    fn continuation_budget_is_bounded_and_tool_batches_reset_it() {
        let mut policy = TurnPolicy::default();
        assert!(!policy.has_continuation());
        assert!(policy.record_length_continuation(0, 10));
        assert!(policy.has_continuation());
        for turn in 1..MAX_LENGTH_CONTINUATIONS {
            assert!(policy.record_length_continuation(turn, 10));
        }
        assert!(!policy.record_length_continuation(MAX_LENGTH_CONTINUATIONS, 10));
        assert!(!policy.record_length_continuation(1, 1));
        assert!(matches!(
            policy.observe_tool_batch(&batch()),
            ToolBatchPolicy::Dispatch { .. }
        ));
        assert!(!policy.has_continuation());
    }

    #[test]
    fn length_finish_reason_continues_only_with_remaining_turn_and_budget() {
        let mut policy = TurnPolicy::default();
        assert!(policy.should_continue_after_length_limit("MAX_TOKENS", 0, 3));
        assert!(!policy.should_continue_after_length_limit("stop", 1, 3));
        assert!(!policy.should_continue_after_length_limit("length", 3, 3));
        assert!(is_output_limit("max_output_tokens"));
        assert!(!is_output_limit("tool_calls"));
    }

    #[test]
    fn continuation_prompt_is_ephemeral_and_only_follows_assistant_messages() {
        let mut policy = TurnPolicy::default();
        let mut messages = vec![ChatMessage::text("assistant", "partial")];
        assert!(!policy.append_continuation_prompt(&mut messages));
        assert_eq!(messages.len(), 1);

        policy.record_length_continuation(0, 2);
        assert!(policy.append_continuation_prompt(&mut messages));
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1].role, "user");
        assert_eq!(messages[1].content.as_deref(), Some(CONTINUE_PROMPT));

        let mut user_ended = vec![ChatMessage::text("user", "question")];
        assert!(!policy.append_continuation_prompt(&mut user_ended));
        assert_eq!(user_ended.len(), 1);
    }
}
