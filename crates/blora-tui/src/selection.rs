// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use ratatui::layout::Rect;
use ratatui::text::Line;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Selection {
    pub start: (u16, u16),
    pub end: (u16, u16),
}

/// Column slice by terminal cell width, shared by copy and highlight so
/// both agree on wide (CJK) characters. A wide char straddling a boundary
/// counts as inside the selected side.
pub(crate) fn slice_by_cells(text: &str, from: usize, to: usize) -> (String, String, String) {
    let mut seen = 0usize;
    let mut before = String::new();
    let mut inside = String::new();
    let mut after = String::new();
    for ch in text.chars() {
        let w = unicode_width::UnicodeWidthChar::width(ch).unwrap_or(0);
        if seen + w <= from {
            before.push(ch);
        } else if seen < to {
            inside.push(ch);
        } else {
            after.push(ch);
        }
        seen += w;
    }
    (before, inside, after)
}

/// Text covered by `selection` over already-wrapped transcript `lines`.
/// Rows must come from the renderer at the same width that produced the
/// screen rows, otherwise row indices drift once a message wraps.
pub fn selected_text(
    lines: &[String],
    rect: Rect,
    selection: Selection,
    scroll: usize,
    trailing_rows: usize,
) -> String {
    if !rect.contains(selection.start.into()) && !rect.contains(selection.end.into()) {
        return String::new();
    }
    let height = rect.height as usize;
    if height == 0 || lines.is_empty() {
        return String::new();
    }
    let start_row = selection.start.1.min(selection.end.1);
    let end_row = selection.start.1.max(selection.end.1);
    let first = start_row.saturating_sub(rect.y) as usize;
    let last = end_row.saturating_sub(rect.y) as usize;
    // `transcript_window` counts the spinner row in `total` while painting,
    // so the window origin must use the same total here or every row
    // shifts by one while a run is active.
    let total = lines.len() + trailing_rows;
    let from_bottom = scroll.min(total.saturating_sub(height));
    let window_start = total.saturating_sub(height).saturating_sub(from_bottom);
    let first = window_start.saturating_add(first);
    let last = window_start
        .saturating_add(last)
        .min(total.saturating_sub(1));
    let mut out = Vec::new();
    for (index, line) in lines
        .iter()
        .enumerate()
        .skip(first)
        .take(last.saturating_sub(first) + 1)
    {
        let mut text = line.clone();
        // Columns are terminal cells, not char indices: a CJK char spans
        // two columns. Slice by display width so the copied text matches
        // the highlighted cells on screen.
        let mut from = 0usize;
        let mut to = usize::MAX;
        if index == first {
            let column = if selection.start.1 <= selection.end.1 {
                selection.start.0
            } else {
                selection.end.0
            };
            from = column.saturating_sub(rect.x) as usize;
        }
        if index == last {
            let column = if selection.start.1 <= selection.end.1 {
                selection.end.0
            } else {
                selection.start.0
            };
            to = column.saturating_sub(rect.x) as usize;
        }
        let (_, inside, _) = slice_by_cells(&text, from, to);
        text = inside;
        out.push(text.trim_end().to_owned());
    }
    out.join("\n").trim().to_owned()
}

pub(super) fn finish_transcript_selection(
    gesture: &mut crate::interaction_state::TranscriptSelection,
    drawer_open: bool,
    modal_open: bool,
    lines: &[Line<'static>],
    rect: Rect,
    scroll: usize,
    trailing_rows: usize,
) -> Option<String> {
    let selection = gesture.finish_for_layout(drawer_open, modal_open)?;
    let plain = crate::view::plain_transcript_lines(lines);
    let text = selected_text(&plain, rect, selection, scroll, trailing_rows);
    (!text.is_empty()).then_some(text)
}

/// Copy text built from the same wrapped rendered rows the screen shows.
/// System summaries (including `run failed: …` request errors) keep their
/// full text here; trailing whitespace per row is trimmed so wrapped prose
/// carries no padding artifacts.
pub fn copied_text(lines: &[Line<'static>]) -> Vec<String> {
    crate::view::plain_transcript_lines(lines)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::style::Style;
    use ratatui::text::{Line as TextLine, Span};

    fn plain(rows: &[&str]) -> Vec<TextLine<'static>> {
        rows.iter()
            .map(|row| TextLine::from(Span::styled((*row).to_owned(), Style::default())))
            .collect()
    }

    /// Drive the real mouse-up entry point: begin gesture, drag, finish.
    fn finish_copy(
        lines: &[TextLine<'static>],
        rect: Rect,
        start: (u16, u16),
        end: (u16, u16),
        scroll: usize,
        trailing_rows: usize,
    ) -> Option<String> {
        let mut gesture = crate::interaction_state::TranscriptSelection::default();
        gesture.begin(start);
        gesture.drag(end);
        finish_transcript_selection(
            &mut gesture,
            false,
            false,
            lines,
            rect,
            scroll,
            trailing_rows,
        )
    }

    #[test]
    fn extracts_selected_rows() {
        let lines = vec!["hello".to_owned(), "world".to_owned()];
        let text = selected_text(
            &lines,
            Rect::new(0, 0, 20, 4),
            Selection {
                start: (0, 0),
                end: (5, 1),
            },
            0,
            0,
        );
        assert_eq!(text, "hello\nworld");
    }

    #[test]
    fn finish_copies_wrapped_rows_without_row_drift() {
        // One long assistant message wrapped by the renderer onto three
        // rows. Dragging over all three must copy exactly the rendered
        // rows, not a separately re-wrapped copy of the source text.
        let lines = plain(&[
            "  first wrapped row of the answer text",
            "  second wrapped row continues here ok",
            "  third wrapped row ends the paragraph",
        ]);
        let text = finish_copy(&lines, Rect::new(0, 0, 44, 6), (2, 0), (40, 2), 0, 0)
            .expect("wrapped rows copy");
        let rows: Vec<&str> = text.lines().map(str::trim_start).collect();
        assert_eq!(
            rows,
            [
                "first wrapped row of the answer text",
                "second wrapped row continues here ok",
                "third wrapped row ends the paragraph",
            ]
        );
    }

    #[test]
    fn finish_copies_partial_columns_by_display_width() {
        let lines = plain(&["  abcdefghij"]);
        // Gutter occupies cells 0..2. Selecting cells 4..8 of the row
        // yields chars c,d,e,f — the same cells `highlight_selection`
        // paints, including across the 2-cell gutter boundary.
        let text = finish_copy(&lines, Rect::new(0, 0, 20, 4), (4, 0), (8, 0), 0, 0)
            .expect("partial columns copy");
        assert_eq!(text, "cdef");

        // A selection ending in the gutter copies no body text.
        let text = finish_copy(&lines, Rect::new(0, 0, 20, 4), (0, 0), (2, 0), 0, 0);
        assert_eq!(text, None);
    }

    #[test]
    fn finish_copies_cjk_by_cells_not_chars() {
        // Each CJK char spans two cells, so cells 2..6 cover 好 and 世.
        // A char-index slice would copy 世界 instead.
        let lines = plain(&["你好世界朋友们"]);
        let text =
            finish_copy(&lines, Rect::new(0, 0, 20, 4), (2, 0), (6, 0), 0, 0).expect("cjk copy");
        assert_eq!(text, "好世");
    }

    #[test]
    fn finish_copies_multiline_system_error_in_full() {
        let error_rows = [
            "  run failed: provider error: HTTP 401",
            "  模型请求被拒绝，请检查 API Key 或额度，",
            "  详情见服务日志 trace=abc123",
        ];
        let lines = plain(&error_rows);
        let text = finish_copy(&lines, Rect::new(0, 0, 48, 8), (0, 0), (48, 2), 0, 0)
            .expect("error copies");
        let rejoined: String = text
            .lines()
            .map(|l| l.trim_start())
            .collect::<Vec<_>>()
            .join("");
        assert_eq!(
            rejoined,
            "run failed: provider error: HTTP 401模型请求被拒绝，请检查 API Key 或额度，详情见服务日志 trace=abc123",
        );
        assert!(text.contains("HTTP 401"), "{text}");
        assert!(text.contains("详情见服务日志"), "{text}");
        assert!(text.contains("trace=abc123"), "{text}");
    }

    #[test]
    fn finish_respects_scrolled_window() {
        let lines = plain(&["row0", "row1", "row2", "row3", "row4", "row5"]);
        // Height 3, scrolled up 2 from the bottom: window shows rows 1..4.
        // Dragging the first two visible rows copies rows 1 and 2.
        let text = finish_copy(&lines, Rect::new(0, 0, 10, 3), (0, 0), (4, 1), 2, 0)
            .expect("scrolled copy");
        assert_eq!(text, "row1\nrow2");
    }

    #[test]
    fn finish_counts_spinner_row_in_window_origin() {
        // While running, one extra spinner row joins the window total,
        // shifting the origin by one. Copy must use the same total.
        let lines = plain(&["a0", "a1", "a2", "a3", "a4"]);
        // height 3, scroll 0, trailing spinner row: total 6, window rows 3..5.
        let text = finish_copy(&lines, Rect::new(0, 0, 10, 3), (0, 0), (2, 0), 0, 1)
            .expect("spinner-aware copy");
        assert_eq!(text, "a3");
    }

    #[test]
    fn finish_without_drag_copies_nothing() {
        let lines = plain(&["hello world"]);
        let mut gesture = crate::interaction_state::TranscriptSelection::default();
        gesture.begin((2, 0));
        // No drag, then finish: a zero-width click selects nothing.
        assert_eq!(
            finish_transcript_selection(
                &mut gesture,
                false,
                false,
                &lines,
                Rect::new(0, 0, 20, 4),
                0,
                0
            ),
            None
        );
    }

    #[test]
    fn finish_transcript_selection_applies_layout_gates_before_copy_projection() {
        let mut gesture = crate::interaction_state::TranscriptSelection::default();
        gesture.begin((0, 0));
        gesture.drag((4, 0));
        assert_eq!(
            finish_transcript_selection(
                &mut gesture,
                false,
                false,
                &[],
                Rect::new(0, 0, 20, 4),
                0,
                0,
            ),
            None
        );
        assert_eq!(gesture.current().unwrap().end, (4, 0));

        gesture.begin((1, 1));
        assert_eq!(
            finish_transcript_selection(
                &mut gesture,
                true,
                false,
                &[],
                Rect::new(0, 0, 20, 4),
                0,
                0,
            ),
            None
        );
        assert_eq!(gesture.current().unwrap().start, (1, 1));
    }
}
