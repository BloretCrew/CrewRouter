// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Unicode-safe parent-facing subagent summary formatting.

use blora_types::SessionId;

pub(crate) fn redact_credentials(
    text: &str,
    credentials: impl IntoIterator<Item = String>,
) -> String {
    let mut credentials = credentials
        .into_iter()
        .filter(|secret| !secret.trim().is_empty())
        .collect::<Vec<_>>();
    credentials.sort_unstable_by_key(|secret| std::cmp::Reverse(secret.len()));
    credentials
        .into_iter()
        .fold(text.to_owned(), |text, secret| {
            text.replace(&secret, "[redacted]")
        })
}

fn bounded_with_suffix(text: &str, max_chars: usize, suffix: &str) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let text = text.trim();
    let count = text.chars().count();
    let suffix_chars = suffix.chars().count();
    if suffix_chars >= max_chars {
        return suffix.chars().take(max_chars).collect();
    }
    if count + suffix_chars <= max_chars {
        return format!("{text}{suffix}");
    }

    if max_chars < 64 {
        return text.chars().take(max_chars).collect();
    }

    let mut note = String::new();
    let mut content_budget = max_chars.saturating_sub(suffix_chars);
    for _ in 0..4 {
        content_budget = max_chars.saturating_sub(suffix_chars + note.chars().count());
        let head_len = content_budget * 2 / 3;
        let tail_len = content_budget - head_len;
        let omitted = count - head_len - tail_len;
        let next = format!("\n\n[... {omitted} characters omitted ...]\n\n");
        if next == note {
            break;
        }
        note = next;
    }
    let head_len = content_budget * 2 / 3;
    let tail_len = content_budget - head_len;
    let head: String = text.chars().take(head_len).collect();
    let tail: String = text.chars().skip(count.saturating_sub(tail_len)).collect();
    format!("{head}{note}{tail}{suffix}")
}

pub(crate) fn summarize_for_parent(
    text: &str,
    max_chars: usize,
    child_session: &SessionId,
) -> String {
    bounded_with_suffix(
        text,
        max_chars,
        &format!("\n\n[full transcript: child session {child_session}]"),
    )
}

#[cfg(test)]
pub(crate) fn bound_pending_summary(text: &str, max_chars: usize) -> String {
    bounded_with_suffix(text, max_chars, "")
}

pub(crate) fn bounded_pending_summary_with_reference(
    text: &str,
    max_chars: usize,
    child_session: Option<&SessionId>,
) -> (String, bool) {
    let suffix = child_session
        .map(|child| format!("\n[full transcript: child session {child}]"))
        .unwrap_or_default();
    let bounded = bounded_with_suffix(text, max_chars, &suffix);
    let truncated = bounded.chars().count() < text.trim().chars().count();
    (bounded, truncated)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session() -> SessionId {
        SessionId::generate()
    }

    #[test]
    fn configured_credentials_are_removed_before_summary_truncation() {
        let child = session();
        let raw = format!(
            "result short-sensitive-key {} tail short-sensitive",
            "中".repeat(500)
        );
        let redacted = redact_credentials(
            &raw,
            [
                "short-sensitive".to_owned(),
                "short-sensitive-key".to_owned(),
            ],
        );
        let summary = summarize_for_parent(&redacted, 180, &child);
        assert!(summary.starts_with("result [redacted]"));
        assert!(summary.contains("tail [redacted]"));
        assert!(!summary.contains("sensitive"));
    }

    #[test]
    fn summary_keeps_head_tail_reference_and_multibyte_budget() {
        let child = session();
        let text = format!("HEAD{}TAIL", "中文🙂".repeat(200));
        let summary = summarize_for_parent(&text, 160, &child);
        assert!(summary.chars().count() <= 160);
        assert!(summary.starts_with("HEAD"));
        assert!(summary.ends_with(&format!("[full transcript: child session {child}]")));
        assert!(summary.contains("characters omitted"));
    }

    #[test]
    fn pending_batch_uses_a_shared_total_budget() {
        let total = 256;
        let entries = ["甲".repeat(500), "乙".repeat(500), "丙".repeat(500)];
        let per_entry = total / entries.len();
        let bounded = entries
            .iter()
            .map(|entry| bound_pending_summary(entry, per_entry))
            .collect::<Vec<_>>();
        assert!(bounded.iter().all(|entry| !entry.is_empty()));
        assert!(
            bounded
                .iter()
                .map(|entry| entry.chars().count())
                .sum::<usize>()
                <= total
        );
    }

    #[test]
    fn zero_and_tiny_budgets_never_exceed_the_requested_limit() {
        assert_eq!(bound_pending_summary("summary", 0), "");
        assert_eq!(summarize_for_parent("summary", 0, &session()), "");
        for budget in 1..16 {
            let pending = bound_pending_summary(&"文🙂".repeat(100), budget);
            assert!(pending.chars().count() <= budget);
            let summary = summarize_for_parent(&"文🙂".repeat(100), budget, &session());
            assert!(summary.chars().count() <= budget);
        }
    }

    #[test]
    fn pending_summary_with_reference_stays_within_tiny_budget() {
        let child = session();
        let (summary, truncated) =
            bounded_pending_summary_with_reference(&"文🙂".repeat(100), 16, Some(&child));
        assert!(summary.chars().count() <= 16);
        assert!(truncated);
        let (empty, truncated) = bounded_pending_summary_with_reference("summary", 0, Some(&child));
        assert!(empty.is_empty());
        assert!(truncated);
    }
}
