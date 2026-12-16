// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Unicode-aware cell canvas and width fitting for usage-stat charts.

use ratatui::style::{Color, Style};
use ratatui::text::{Line, Span};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

#[derive(Clone, Copy)]
pub(super) struct Cell {
    pub(super) ch: char,
    pub(super) color: Color,
    pub(super) skip: bool,
}

impl Cell {
    pub(super) fn blank(color: Color) -> Self {
        Self {
            ch: ' ',
            color,
            skip: false,
        }
    }
}

pub(super) fn blank_cells(count: usize, color: Color) -> Vec<Cell> {
    vec![Cell::blank(color); count]
}

pub(super) fn write_text(cells: &mut [Cell], at: usize, text: &str, color: Color) -> bool {
    if at.saturating_add(text.width()) > cells.len() {
        return false;
    }
    let mut cursor = at;
    for ch in text.chars() {
        let cell_width = ch.width().unwrap_or(0).max(1);
        if cursor + cell_width > cells.len() {
            return false;
        }
        cells[cursor] = Cell {
            ch,
            color,
            skip: false,
        };
        for offset in 1..cell_width {
            cells[cursor + offset] = Cell {
                ch: ' ',
                color,
                skip: true,
            };
        }
        cursor += cell_width;
    }
    true
}

pub(super) fn cells_line(prefix: &str, prefix_style: Style, cells: &[Cell]) -> Line<'static> {
    let mut spans = vec![Span::styled(prefix.to_owned(), prefix_style)];
    for cell in cells {
        if cell.skip {
            continue;
        }
        spans.push(Span::styled(
            cell.ch.to_string(),
            Style::default().fg(cell.color),
        ));
    }
    Line::from(spans)
}

pub(super) fn line_width(line: &Line<'_>) -> usize {
    line.spans
        .iter()
        .map(|span| span.content.as_ref().width())
        .sum()
}

pub(super) fn within(line: Line<'static>, width: usize) -> Line<'static> {
    if width == 0 || line_width(&line) <= width {
        return line;
    }
    let mut spans = Vec::new();
    let mut used = 0usize;
    for span in line.spans {
        if used >= width {
            break;
        }
        let room = width - used;
        let text = span.content.into_owned();
        if text.width() <= room {
            used += text.width();
            spans.push(Span::styled(text, span.style));
        } else {
            spans.push(Span::styled(fit(&text, room), span.style));
            break;
        }
    }
    Line::from(spans)
}

pub(super) fn fit(text: &str, max: usize) -> String {
    if text.width() <= max {
        return text.to_owned();
    }
    if max == 0 {
        return String::new();
    }
    let mut out = String::new();
    let mut used = 0usize;
    for ch in text.chars() {
        let cell = ch.width().unwrap_or(0);
        if used + cell + 1 > max {
            break;
        }
        out.push(ch);
        used += cell;
    }
    if max > used {
        out.push('…');
    }
    out
}
