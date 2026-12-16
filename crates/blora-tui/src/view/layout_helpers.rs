// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Shared layout and display formatting helpers for TUI renderers.

use super::*;
use ratatui::widgets::{BorderType, Wrap};

pub(super) fn catalog_window_offset(selected: usize, visible: usize, total: usize) -> usize {
    if visible == 0 || total <= visible {
        return 0;
    }
    if selected < visible {
        0
    } else {
        (selected + 1).saturating_sub(visible).min(total - visible)
    }
}

pub(super) fn paint_prompt_block(
    frame: &mut Frame<'_>,
    area: Rect,
    label: &str,
    value: &str,
    placeholder: &str,
    hint: &str,
    theme: &Theme,
) {
    let inset_x = if area.width > 4 { 1 } else { 0 };
    let content = Rect::new(
        area.x.saturating_add(inset_x),
        area.y,
        area.width.saturating_sub(inset_x * 2),
        area.height,
    );
    if content.height >= 4 && content.width >= 8 {
        let [box_area, hint_row] =
            Layout::vertical([Constraint::Length(3), Constraint::Min(1)]).areas(content);
        let block = Block::bordered()
            .border_type(BorderType::Rounded)
            .border_style(theme.fg(theme.accent))
            .style(theme.base())
            .title(Span::styled(
                format!(" {label} "),
                theme.fg(theme.accent).add_modifier(Modifier::BOLD),
            ));
        let inner = block.inner(box_area);
        frame.render_widget(block, box_area);
        let max_chars = usize::from(inner.width.saturating_sub(1)).max(1);
        let (shown, style) = if value.is_empty() {
            (
                format!("{}▏", ellipsize(placeholder, max_chars)),
                theme.mute(),
            )
        } else {
            let (tail, _) = super::visible_input(value, max_chars);
            (format!("{tail}▏"), theme.fg(theme.text))
        };
        frame.render_widget(Paragraph::new(shown).style(style), inner);
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(hint.to_owned(), theme.mute())))
                .style(theme.base())
                .wrap(Wrap { trim: false }),
            hint_row,
        );
        return;
    }
    let [input, hint_row] =
        Layout::vertical([Constraint::Length(1), Constraint::Min(1)]).areas(content);
    let max_chars =
        usize::from(input.width.saturating_sub(label.chars().count() as u16 + 4)).max(1);
    let (shown, style) = if value.is_empty() {
        (
            format!("{}▏", ellipsize(placeholder, max_chars)),
            theme.mute(),
        )
    } else {
        (
            format!("{}▏", super::visible_input(value, max_chars).0),
            theme.fg(theme.text),
        )
    };
    frame.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled(format!("{label}  "), theme.mute()),
            Span::styled(shown, style),
        ]))
        .style(theme.base()),
        input,
    );
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(hint.to_owned(), theme.mute()))).style(theme.base()),
        hint_row,
    );
}
