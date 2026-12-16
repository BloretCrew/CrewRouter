// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Display-column clipping and overlays for cached highlight lines.

use ratatui::{
    style::Style,
    text::{Line, Span},
};
use unicode_width::UnicodeWidthChar;

use super::{document::TAB_WIDTH, highlight::CachedLine};

#[derive(Clone, Copy, Debug)]
pub(super) struct Overlay {
    pub(super) from: usize,
    pub(super) to: usize,
    pub(super) style: Style,
}

#[inline]
fn apply_overlays(mut style: Style, column: usize, width: usize, overlays: &[Overlay]) -> Style {
    let end = column + width.max(1);
    for overlay in overlays {
        if column < overlay.to && end > overlay.from {
            style = style.patch(overlay.style);
        }
    }
    style
}

pub(super) fn render(
    line: &CachedLine,
    plain_style: Style,
    from_col: usize,
    width: usize,
    base: Style,
    overlays: &[Overlay],
) -> Line<'static> {
    let segments = line.segments.iter().map(|segment| {
        let style = if line.plain {
            plain_style
        } else {
            plain_style.patch(segment.style)
        };
        (segment.text.as_str(), style)
    });
    render_segments(segments, from_col, width, base, overlays)
}

pub(super) fn render_plain(
    raw: &str,
    plain_style: Style,
    from_col: usize,
    width: usize,
    base: Style,
    overlays: &[Overlay],
) -> Line<'static> {
    render_segments(
        std::iter::once((raw, plain_style)),
        from_col,
        width,
        base,
        overlays,
    )
}

#[inline]
fn push_char(
    spans: &mut Vec<Span<'static>>,
    text: &mut String,
    current: &mut Option<Style>,
    ch: char,
    style: Style,
) {
    if *current != Some(style) {
        if let Some(prev) = *current {
            spans.push(Span::styled(std::mem::take(text), prev));
        }
        *current = Some(style);
    }
    text.push(ch);
}

fn render_segments<'a>(
    segments: impl Iterator<Item = (&'a str, Style)>,
    from_col: usize,
    width: usize,
    base: Style,
    overlays: &[Overlay],
) -> Line<'static> {
    if width == 0 {
        return Line::default();
    }
    let visible_end = from_col.saturating_add(width);
    let has_base = base != Style::default();
    let has_overlays = !overlays.is_empty();
    let mut spans: Vec<Span<'static>> = Vec::new();
    let mut text = String::new();
    let mut current: Option<Style> = None;
    let mut column = 0usize;

    for (segment_text, mut seg_style) in segments {
        if column >= visible_end {
            break;
        }
        if has_base {
            seg_style = seg_style.patch(base);
        }
        for ch in segment_text.chars() {
            if column >= visible_end {
                break;
            }
            if ch == '\t' {
                let tab = TAB_WIDTH - column % TAB_WIDTH;
                let start = column.max(from_col);
                let end = (column + tab).min(visible_end);
                if end > start {
                    if !has_overlays {
                        if current != Some(seg_style) {
                            if let Some(prev) = current {
                                spans.push(Span::styled(std::mem::take(&mut text), prev));
                            }
                            current = Some(seg_style);
                        }
                        for _ in start..end {
                            text.push(' ');
                        }
                    } else {
                        for col in start..end {
                            let style = apply_overlays(seg_style, col, 1, overlays);
                            push_char(&mut spans, &mut text, &mut current, ' ', style);
                        }
                    }
                }
                column += tab;
                continue;
            }
            let char_width = ch.width().unwrap_or(0);
            if char_width == 0 {
                if column >= from_col && column < visible_end {
                    let style = if has_overlays {
                        apply_overlays(seg_style, column, 0, overlays)
                    } else {
                        seg_style
                    };
                    push_char(&mut spans, &mut text, &mut current, ch, style);
                }
                continue;
            }
            if column >= from_col && column + char_width <= visible_end {
                let style = if has_overlays {
                    apply_overlays(seg_style, column, char_width, overlays)
                } else {
                    seg_style
                };
                push_char(&mut spans, &mut text, &mut current, ch, style);
            }
            column += char_width;
        }
    }
    if let Some(style) = current {
        spans.push(Span::styled(text, style));
    }
    Line::from(spans)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::right_panel::editor::highlight::Segment;

    fn cached(text: &str) -> CachedLine {
        CachedLine {
            segments: vec![Segment {
                style: Style::default(),
                text: text.to_owned(),
            }],
            plain: false,
        }
    }

    #[test]
    fn clips_horizontal_scroll_without_splitting_wide_characters() {
        let line = cached("甲🙂abc");
        let rendered = render(&line, Style::default(), 2, 3, Style::default(), &[]);
        assert_eq!(rendered.to_string(), "🙂a");
        let rendered = render(&line, Style::default(), 4, 3, Style::default(), &[]);
        assert_eq!(rendered.to_string(), "abc");
    }

    #[test]
    fn expands_tabs_at_tab_stops() {
        let line = cached("a\tb");
        let rendered = render(&line, Style::default(), 0, 8, Style::default(), &[]);
        assert_eq!(rendered.to_string(), "a   b");
    }

    #[test]
    fn overlays_apply_to_covered_cells() {
        let line = cached("abcdef");
        let overlay = Overlay {
            from: 2,
            to: 4,
            style: Style::default().bg(ratatui::style::Color::Red),
        };
        let rendered = render(&line, Style::default(), 0, 6, Style::default(), &[overlay]);
        let text: String = rendered
            .spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect();
        assert_eq!(text, "abcdef");
        assert!(rendered.spans.len() >= 3);
    }
}
