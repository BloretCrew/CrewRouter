// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Token estimates and context-window compaction thresholds.

use blora_model::ChatMessage;

pub const DEFAULT_CONTEXT_WINDOW: u64 = 128_000;

#[must_use]
pub fn estimate_tokens(text: &str) -> u64 {
    let chars = text.chars().count() as u64;
    let cjk = text
        .chars()
        .filter(|ch| matches!(*ch as u32, 0x3000..=0x9FFF | 0xAC00..=0xD7AF | 0xF900..=0xFAFF))
        .count() as u64;
    let base = chars.div_ceil(4);
    if cjk * 4 > chars {
        base + base / 2
    } else {
        base
    }
}

#[must_use]
pub fn estimate_messages(messages: &[ChatMessage]) -> u64 {
    messages
        .iter()
        .map(|message| {
            let mut total = 4 + estimate_tokens(message.content.as_deref().unwrap_or(""));
            if let Some(calls) = &message.tool_calls {
                for call in calls {
                    total += 8 + estimate_tokens(&call.name) + estimate_tokens(&call.arguments);
                }
            }
            total
        })
        .sum()
}

#[must_use]
pub fn context_window() -> u64 {
    context_window_for(None)
}

#[must_use]
pub fn context_window_for(model_window: Option<u64>) -> u64 {
    context_window_for_override(model_window, None, true)
}

#[must_use]
pub fn context_window_for_override(
    model_window: Option<u64>,
    override_window: Option<u64>,
    use_env: bool,
) -> u64 {
    override_window
        .filter(|value| *value > 0)
        .or_else(|| {
            use_env
                .then(|| {
                    std::env::var("BLORA_CONTEXT_WINDOW")
                        .ok()
                        .and_then(|value| value.parse::<u64>().ok())
                        .filter(|value| *value > 0)
                })
                .flatten()
        })
        .or(model_window.filter(|value| *value > 0))
        .unwrap_or(DEFAULT_CONTEXT_WINDOW)
}

#[must_use]
pub fn compact_threshold_pct() -> u64 {
    compact_threshold_pct_override(None, true)
}

#[must_use]
pub fn compact_threshold_pct_override(override_pct: Option<u64>, use_env: bool) -> u64 {
    override_pct
        .filter(|value| *value > 0 && *value <= 100)
        .or_else(|| {
            use_env
                .then(|| {
                    std::env::var("BLORA_COMPACT_PCT")
                        .ok()
                        .and_then(|value| value.parse::<u64>().ok())
                        .filter(|value| *value > 0 && *value <= 100)
                })
                .flatten()
        })
        .unwrap_or(85)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn context_window_prefers_explicit_override_then_model_then_default() {
        assert_eq!(
            context_window_for_override(Some(200_000), Some(64_000), false),
            64_000
        );
        assert_eq!(
            context_window_for_override(Some(200_000), None, false),
            200_000
        );
        assert_eq!(
            context_window_for_override(None, None, false),
            DEFAULT_CONTEXT_WINDOW
        );
        assert_eq!(
            context_window_for_override(Some(200_000), Some(0), false),
            200_000
        );
    }

    #[test]
    fn compaction_threshold_rejects_out_of_range_values() {
        assert_eq!(compact_threshold_pct_override(Some(90), false), 90);
        assert_eq!(compact_threshold_pct_override(Some(0), false), 85);
        assert_eq!(compact_threshold_pct_override(Some(101), false), 85);
    }

    #[test]
    fn token_estimates_scale_with_text_and_cjk_density() {
        assert!(estimate_tokens("hello world") <= 4);
        assert!(estimate_tokens("你好世界你好世界") > estimate_tokens("abcdefgh"));
    }
}
