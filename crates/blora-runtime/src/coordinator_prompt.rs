// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

pub(super) fn title_prompt(projection: &SessionProjection, prompt: &str) -> String {
    projection
        .transcript
        .iter()
        .find_map(|item| match item {
            blora_session::TranscriptItem::User { text, .. } if !text.trim().is_empty() => {
                Some(text.as_str())
            }
            _ => None,
        })
        .unwrap_or(prompt)
        .to_owned()
}

impl Runtime {
    pub(super) fn apply_user_prompt_submit_hook(
        &self,
        session_id: &SessionId,
        prompt: &mut String,
    ) -> Result<()> {
        let submit = hooks::run_in(
            self.config.hooks_dir().as_deref(),
            hooks::USER_PROMPT_SUBMIT,
            &json!({"session_id": session_id.to_string(), "prompt": prompt}),
        );
        if !submit.absent {
            self.emit(
                session_id,
                None,
                None,
                KnownPayload::HookCompleted(HookCompleted {
                    hook: hooks::USER_PROMPT_SUBMIT.to_owned(),
                    decision: submit.decision.as_str().to_owned(),
                    reason: submit.reason.clone(),
                    degraded: submit.degraded,
                }),
            )?;
        }
        if submit.decision == HookDecision::Block {
            return Err(BloraError::Policy(format!(
                "prompt blocked by hook: {}",
                submit.reason.unwrap_or_default()
            )));
        }
        if let Some(extra) = submit.additional_context {
            prompt.push_str("\n\n<hook_context>\n");
            prompt.push_str(&extra);
            prompt.push_str("\n</hook_context>");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::title_prompt;
    use blora_session::{SessionProjection, TranscriptItem};

    #[test]
    fn title_prompt_uses_first_non_empty_user_input_or_current_prompt() {
        let mut projection = SessionProjection::default();
        projection.transcript = vec![
            TranscriptItem::User {
                text: "  \n".to_owned(),
                attachments: Vec::new(),
                event_id: blora_types::EventId::generate(),
            },
            TranscriptItem::Assistant {
                text: "response".to_owned(),
                event_id: blora_types::EventId::generate(),
            },
            TranscriptItem::User {
                text: "original request".to_owned(),
                attachments: Vec::new(),
                event_id: blora_types::EventId::generate(),
            },
            TranscriptItem::User {
                text: "later request".to_owned(),
                attachments: Vec::new(),
                event_id: blora_types::EventId::generate(),
            },
        ];

        assert_eq!(
            title_prompt(&projection, "current prompt"),
            "original request"
        );
        projection.transcript.clear();
        assert_eq!(
            title_prompt(&projection, "current prompt"),
            "current prompt"
        );
    }
}
