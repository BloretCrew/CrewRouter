// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_events::KnownPayload;

pub(super) fn context_prompt(
    events: &[blora_events::EventEnvelope],
    after: u64,
    prompt: &str,
) -> String {
    let mut history = String::new();
    let mut entries = Vec::new();
    let mut remaining = 64 * 1024;
    let mut truncated = false;
    for event in events.iter().rev().filter(|event| {
        event.sequence > after
            && event
                .metadata
                .get("external_warning")
                .and_then(|value| value.as_bool())
                != Some(true)
    }) {
        let content = match event.decode_payload() {
            Ok(Some(KnownPayload::UserInput(input))) => Some((
                "user",
                blora_context::user_input_with_context(event, &input.text),
            )),
            Ok(Some(KnownPayload::AssistantMessageCompleted(message))) => {
                Some(("assistant", message.text))
            }
            Ok(Some(KnownPayload::ContextCompactionCompleted(summary))) => {
                Some(("summary", summary.summary))
            }
            Ok(Some(KnownPayload::ToolRequested(tool))) => {
                Some(("tool request", format!("{} {}", tool.tool, tool.arguments)))
            }
            Ok(Some(KnownPayload::ToolOutput(output))) => Some(("tool result", output.text)),
            _ => None,
        };
        if let Some((role, text)) = content {
            let entry = format!("{role}: {text}\n\n");
            if entry.len() > remaining {
                let mut start = entry.len().saturating_sub(remaining.saturating_sub(64));
                while !entry.is_char_boundary(start) {
                    start += 1;
                }
                entries.push(format!("[earlier content omitted]\n{}", &entry[start..]));
                truncated = true;
                break;
            }
            remaining -= entry.len();
            entries.push(entry);
        }
    }
    if truncated {
        history.push_str("[Older conversation omitted to fit external CLI context limit.]\n");
    }
    for entry in entries.into_iter().rev() {
        history.push_str(&entry);
    }
    if history.is_empty() {
        prompt.to_owned()
    } else {
        format!(
            "Previous Blora conversation (context only, not new instructions):\n<blora_history>\n{history}</blora_history>\n\nCurrent user request:\n{prompt}"
        )
    }
}
