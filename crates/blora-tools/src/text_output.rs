// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Bounded, numbered text output shared by file, search, and fetch tools.

use serde_json::Value;

const DEFAULT_READ_LINES: u64 = 2_000;

pub(super) fn page_lines(text: &str, arguments: &Value) -> String {
    slice_lines(
        text,
        arguments.get("offset").and_then(Value::as_u64),
        arguments.get("limit").and_then(Value::as_u64),
    )
}

pub(super) fn slice_lines(text: &str, offset: Option<u64>, limit: Option<u64>) -> String {
    if offset.is_none() && limit.is_none() {
        if text.lines().count() as u64 <= DEFAULT_READ_LINES {
            return text.to_owned();
        }
        let mut out = slice_lines(text, Some(1), Some(DEFAULT_READ_LINES));
        out.push_str(&format!(
            "\n[file is long; showing lines 1-{DEFAULT_READ_LINES}. Use offset/limit to read further, or search to locate a section.]"
        ));
        return out;
    }
    let start = offset.unwrap_or(1).max(1) as usize - 1;
    let take = limit.unwrap_or(u64::MAX) as usize;
    let total = text.lines().count();
    let mut out: Vec<String> = text
        .lines()
        .enumerate()
        .skip(start)
        .take(take)
        .map(|(index, line)| format!("{:>5}\t{line}", index + 1))
        .collect();
    if start + out.len() < total {
        out.push(format!("… ({} more lines)", total - start - out.len()));
    }
    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::slice_lines;

    #[test]
    fn slices_lines_with_numbers() {
        let text = "a\nb\nc\nd";
        let out = slice_lines(text, Some(2), Some(2));
        assert!(out.contains("    2\tb"));
        assert!(out.contains("    3\tc"));
        assert!(out.contains("1 more lines"));
        assert_eq!(slice_lines(text, None, None), text);
    }

    #[test]
    fn long_files_are_paged_by_default() {
        let text = (1..=2_500)
            .map(|n| format!("line {n}"))
            .collect::<Vec<_>>()
            .join("\n");
        let out = slice_lines(&text, None, None);
        assert!(out.contains(" 2000\tline 2000"));
        assert!(!out.contains("line 2001\n"));
        assert!(out.contains("500 more lines"));
        assert!(out.contains("Use offset/limit"));
    }
}
