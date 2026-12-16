// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Terminal page rendering and cell styling for the right panel.

use crate::{i18n, right_panel::action::Action, theme::Theme, view::FrameModel};
use ratatui::{
    Frame,
    layout::Rect,
    style::Style,
    widgets::{Paragraph, Wrap},
};

pub(super) fn render(
    frame: &mut Frame<'_>,
    body: Rect,
    terminal: Option<&crate::right_terminal::TerminalPane>,
    terminal_error: &str,
    workspace: &std::path::Path,
    focused: bool,
    model: &FrameModel<'_>,
    theme: &Theme,
) -> Option<(Rect, Action)> {
    let terminal_label = if let Some(terminal) = terminal {
        if let Some(error) = terminal.error() {
            format!("{} · {error}", workspace.display())
        } else if let Some(status) = terminal.exit_status() {
            format!("{} · {status}", workspace.display())
        } else {
            format!(
                "{} · PID {}",
                workspace.display(),
                terminal
                    .process_id()
                    .map(|pid| pid.to_string())
                    .unwrap_or_else(|| "?".into())
            )
        }
    } else {
        workspace.display().to_string()
    };
    let history = terminal.map(|pane| pane.history_offset()).unwrap_or(0);
    let restart =
        terminal.is_none_or(|pane| pane.exit_status().is_some() || pane.error().is_some());
    let label = if restart {
        format!(
            "[{}] {}",
            i18n::tr("right.restart", "重新启动"),
            terminal_label
        )
    } else if history > 0 {
        format!(
            "{} {} · End · {}",
            i18n::tr("right.history", "历史"),
            history,
            terminal_label
        )
    } else {
        terminal_label
    };
    let restart_hit =
        restart.then_some((Rect::new(body.x, body.y, body.width, 1), Action::Restart));
    frame.render_widget(
        Paragraph::new(label).style(theme.fg(theme.text_dim)),
        Rect::new(body.x, body.y, body.width, 1),
    );
    let content = Rect::new(
        body.x,
        body.y + 1,
        body.width,
        body.height.saturating_sub(1),
    );
    if let Some(terminal) = terminal {
        let screen = terminal.screen();
        for row in 0..content.height {
            for col in 0..content.width {
                if let Some(cell) = screen.cell(row, col) {
                    if cell.is_wide_continuation() {
                        continue;
                    }
                    let width = if cell.is_wide() { 2 } else { 1 };
                    if width > content.width - col {
                        continue;
                    }
                    let rect = Rect::new(content.x + col, content.y + row, width, 1);
                    frame.render_widget(
                        Paragraph::new(cell.contents()).style(terminal_style(cell, theme)),
                        rect,
                    );
                }
            }
        }
        if !model.suppress_cursor
            && focused
            && terminal.history_offset() == 0
            && !screen.hide_cursor()
        {
            let (row, col) = screen.cursor_position();
            if row < content.height && col < content.width {
                frame.set_cursor_position((content.x + col, content.y + row));
            }
        }
    } else {
        frame.render_widget(
            Paragraph::new(terminal_error).wrap(Wrap { trim: false }),
            content,
        );
    }
    restart_hit
}

pub(super) fn terminal_style(cell: &vt100::Cell, theme: &Theme) -> Style {
    fn color(color: vt100::Color, default: ratatui::style::Color) -> ratatui::style::Color {
        match color {
            vt100::Color::Default => default,
            vt100::Color::Idx(index) => ratatui::style::Color::Indexed(index),
            vt100::Color::Rgb(r, g, b) => ratatui::style::Color::Rgb(r, g, b),
        }
    }
    let mut style = Style::default()
        .fg(color(cell.fgcolor(), theme.text))
        .bg(color(cell.bgcolor(), theme.bg));
    if cell.bold() {
        style = style.add_modifier(ratatui::style::Modifier::BOLD);
    }
    if cell.italic() {
        style = style.add_modifier(ratatui::style::Modifier::ITALIC);
    }
    if cell.underline() {
        style = style.add_modifier(ratatui::style::Modifier::UNDERLINED);
    }
    if cell.inverse() {
        style = style.add_modifier(ratatui::style::Modifier::REVERSED);
    }
    style
}
