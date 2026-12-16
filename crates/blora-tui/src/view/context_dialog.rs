// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Context and token-usage dialog rendering.

use super::*;
use blora_session::SessionProjection;
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;

pub fn render_context_dialog(
    frame: &mut Frame<'_>,
    area: Rect,
    projection: Option<&SessionProjection>,
    dialog: &ContextDialog,
    pointer: Option<(u16, u16)>,
    theme: &Theme,
) -> HitMap {
    let mut hits = HitMap::default();
    let Some(modal) = dialog_outer(area, 100, 26, dialog.fullscreen, dialog.minimized) else {
        return hits;
    };
    let inner = paint_dialog_frame(
        frame,
        modal,
        &i18n::tr("dialog.context_usage", "上下文用量"),
        pointer,
        theme,
        &mut hits,
    );
    let [_, tabs, content, hint_row] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Min(3),
        Constraint::Length(1),
    ])
    .areas(inner);
    if dialog.minimized {
        return hits;
    }
    paint_context_tabs(frame, tabs, dialog.page, pointer, theme, &mut hits);
    let today = chrono::Utc::now().date_naive();
    let summary = crate::usage_stats::summarize(&dialog.activity, dialog.range, today);
    let rendered = match dialog.page {
        0 => crate::usage_stats::RenderedStats {
            lines: context_current_lines(projection, content.width as usize, theme),
            range_line: None,
            range_spans: [(0, 0); 3],
        },
        1 => crate::usage_stats::overview(&summary, content.width as usize, theme),
        _ => crate::usage_stats::models(&summary, content.width as usize, theme),
    };
    place_range_hits(&mut hits, content, &rendered, dialog.scroll);
    let mut lines = rendered.lines;
    let visible = lines.len().saturating_sub(content.height as usize);
    let start = dialog.scroll.min(visible);
    if content.height > 0 {
        lines.drain(0..start);
    }
    frame.render_widget(Paragraph::new(lines).style(theme.base()), content);
    frame.render_widget(
        Paragraph::new(crate::usage_stats::hint(dialog.page)).style(theme.mute()),
        hint_row,
    );
    hits
}

fn paint_context_tabs(
    frame: &mut Frame<'_>,
    tabs: Rect,
    page: usize,
    pointer: Option<(u16, u16)>,
    theme: &Theme,
    hits: &mut HitMap,
) {
    if tabs.width == 0 || tabs.height == 0 {
        return;
    }
    for index in 0..3 {
        let start = tabs.x + tabs.width * u16::try_from(index).unwrap_or(0) / 3;
        let end = tabs.x + tabs.width * u16::try_from(index + 1).unwrap_or(3) / 3;
        let rect = Rect::new(start, tabs.y, end.saturating_sub(start).max(1), 1);
        hits.context_tabs.push((rect, index));
        let selected = page == index;
        let hovered = pointer.is_some_and(|(col, row)| contains(rect, col, row));
        let style = if selected {
            theme
                .fg(theme.text)
                .bg(theme.bg_select)
                .add_modifier(Modifier::BOLD)
        } else if hovered {
            theme.fg(theme.text).bg(theme.bg_raised)
        } else {
            theme.mute()
        };
        frame.render_widget(
            Paragraph::new(format!(
                " {} {} ",
                if selected { "▸" } else { " " },
                crate::usage_stats::page_label(index)
            ))
            .style(style),
            rect,
        );
    }
}

fn place_range_hits(
    hits: &mut HitMap,
    content: Rect,
    rendered: &crate::usage_stats::RenderedStats,
    scroll: usize,
) {
    let Some(range_line) = rendered.range_line else {
        return;
    };
    let start = scroll.min(rendered.lines.len().saturating_sub(content.height as usize));
    let visible = range_line as i64 - start as i64;
    if visible < 0 || visible >= i64::from(content.height) {
        return;
    }
    let y = content.y + u16::try_from(visible).unwrap_or(0);
    for (index, (column, span_width)) in rendered.range_spans.iter().enumerate() {
        if *span_width == 0 {
            continue;
        }
        let x = content
            .x
            .saturating_add(u16::try_from(*column).unwrap_or(0));
        let room = content.width.saturating_sub(x.saturating_sub(content.x));
        let width = u16::try_from(*span_width).unwrap_or(0).min(room);
        if width > 0 {
            hits.context_ranges.push((Rect::new(x, y, width, 1), index));
        }
    }
}

fn context_current_lines(
    projection: Option<&SessionProjection>,
    width: usize,
    theme: &Theme,
) -> Vec<Line<'static>> {
    let Some(projection) = projection else {
        return vec![Line::from(Span::styled(
            i18n::tr("context.no_session", "当前没有打开的会话。"),
            theme.mute(),
        ))];
    };
    let window = blora_context::context_window().max(1);
    let used = projection
        .input_tokens
        .saturating_add(projection.output_tokens);
    let input = projection.input_tokens.min(used);
    let output = projection.output_tokens.min(used.saturating_sub(input));
    let system = estimate_system_tokens(projection).min(input);
    let messages = input.saturating_sub(system);
    let free = window.saturating_sub(used);
    let used_pct = percentage(used, window);
    vec![
        Line::from(vec![
            Span::styled(
                format!("{}  ", i18n::tr("dialog.context_current", "当前上下文")),
                theme.fg(theme.text).add_modifier(Modifier::BOLD),
            ),
            Span::styled(
                format!(
                    "{} / {} tokens ({used_pct}%)",
                    fmt_tokens(used),
                    fmt_tokens(window)
                ),
                theme.fg(theme.sage),
            ),
        ]),
        Line::from(Span::styled(
            i18n::tr("dialog.context_total_progress", "总量进度"),
            theme.mute(),
        )),
        progress_line(
            &[
                (system, theme.rose),
                (messages, theme.sage),
                (output, theme.amber),
                (free, theme.text_mute),
            ],
            window,
            width.max(10),
            theme,
        ),
        Line::default(),
        usage_row(
            &i18n::tr("context.system_prompt", "系统提示"),
            system,
            window,
            theme.rose,
            theme,
        ),
        usage_row(
            &i18n::tr("context.messages", "消息内容"),
            messages,
            window,
            theme.sage,
            theme,
        ),
        usage_row(
            &i18n::tr("context.output_tools", "输出与工具"),
            output,
            window,
            theme.amber,
            theme,
        ),
        usage_row(
            &i18n::tr("context.free", "可用空间"),
            free,
            window,
            theme.text_mute,
            theme,
        ),
        Line::default(),
        Line::from(Span::styled(
            i18n::tr(
                "context.estimate_note",
                "数据来自当前会话的累计 token 使用量；百分比按上下文窗口估算。",
            ),
            theme.mute(),
        )),
    ]
}

fn estimate_system_tokens(projection: &SessionProjection) -> u64 {
    projection
        .transcript
        .iter()
        .filter_map(|item| match item {
            TranscriptItem::System { summary, .. } => Some(blora_context::estimate_tokens(summary)),
            _ => None,
        })
        .sum()
}

fn percentage(value: u64, total: u64) -> u64 {
    ((value as f64 / total.max(1) as f64) * 100.0).round() as u64
}

fn progress_line(
    parts: &[(u64, ratatui::style::Color)],
    total: u64,
    width: usize,
    theme: &Theme,
) -> Line<'static> {
    let width = width.max(10);
    let total = total.max(1);
    let mut cells = Vec::new();
    let mut used = 0usize;
    for (index, (value, color)) in parts.iter().enumerate() {
        let cells_for_part = if index + 1 == parts.len() {
            width.saturating_sub(used)
        } else {
            ((*value as f64 / total as f64) * width as f64).round() as usize
        };
        let cells_for_part = cells_for_part.min(width.saturating_sub(used));
        if cells_for_part > 0 {
            cells.push(Span::styled("█".repeat(cells_for_part), theme.fg(*color)));
            used += cells_for_part;
        }
    }
    if used < width {
        cells.push(Span::styled("░".repeat(width - used), theme.mute()));
    }
    Line::from(cells)
}

fn usage_row(
    label: &str,
    value: u64,
    total: u64,
    color: ratatui::style::Color,
    theme: &Theme,
) -> Line<'static> {
    Line::from(vec![
        Span::styled("◆ ", theme.fg(color)),
        Span::styled(format!("{label:<12}"), theme.fg(theme.text)),
        Span::styled(
            format!("{:>8} tokens  ", fmt_tokens(value)),
            theme.fg(theme.text_dim),
        ),
        Span::styled(format!("{:>3}%", percentage(value, total)), theme.mute()),
    ])
}
