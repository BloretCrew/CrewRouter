// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Unicode-safe bounded text formatting for provider context.

#[must_use]
pub fn head_tail(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_owned();
    }
    let head_len = max_chars * 2 / 3;
    let tail_len = max_chars - head_len;
    let head: String = text.chars().take(head_len).collect();
    let tail: String = text.chars().skip(count.saturating_sub(tail_len)).collect();
    format!(
        "{head}\n\n[... {} chars truncated ...]\n\n{tail}",
        count - head_len - tail_len
    )
}

#[cfg(test)]
mod tests {
    use super::head_tail;

    #[test]
    fn head_tail_preserves_short_text_and_caps_long_text() {
        assert_eq!(head_tail("abc", 10), "abc");
        assert!(head_tail(&"y".repeat(100), 30).contains("truncated"));
    }
}
