// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Main canvas header and its hit-target layout.

use super::*;
use ratatui::text::{Line, Span};
use unicode_width::UnicodeWidthStr;

pub fn git_indicator_text(status: &GitStatusInfo) -> String {
    let branch = if status.branch.is_empty() {
        String::new()
    } else {
        format!("{} ", status.branch)
    };
    if status.clean {
        format!(
            "{branch}↑{} ↓{} ⍟{}",
            status.ahead, status.behind, status.stashes
        )
    } else {
        format!("{branch}+{}-{}", status.added, status.removed)
    }
}

pub fn git_header_rect(inner: Rect, context: Rect, text_width: usize) -> Option<Rect> {
    let width = u16::try_from(text_width).ok()?;
    let x = context.x.checked_sub(width.checked_add(2)?)?;
    (x >= inner.x && width > 0).then_some(Rect {
        x,
        y: inner.y,
        width,
        height: 1,
    })
}

/// Add a header item only inside its allocated columns, including its hit area.
pub fn header_item(
    line: &mut Line<'static>,
    area: Rect,
    separator: &str,
    text: &str,
    style: Style,
    truncate: bool,
) -> Option<Rect> {
    let offset = line.width();
    let remaining = usize::from(area.width).saturating_sub(offset);
    let separator = if offset == 0 { "" } else { separator };
    let available = remaining.saturating_sub(separator.width());
    if available == 0 || text.is_empty() || (!truncate && text.width() > available) {
        return None;
    }
    let text = ellipsize(text, available);
    line.spans.push(Span::styled(separator.to_owned(), style));
    let rect = Rect::new(
        area.x + (offset + separator.width()) as u16,
        area.y,
        text.width() as u16,
        1,
    );
    line.spans.push(Span::styled(text, style));
    Some(rect)
}

pub fn render_header(
    frame: &mut Frame<'_>,
    area: Rect,
    model: &FrameModel<'_>,
    theme: &Theme,
    hits: &mut HitMap,
) {
    let inner = inset(area);
    let session = model
        .projection
        .and_then(|projection| projection.session.as_ref());
    let mode = session.map(|item| item.mode.as_str()).unwrap_or("code");
    let active_workspace = model
        .sessions
        .get(model.index)
        .map(|session| Path::new(&session.workspace_path))
        .unwrap_or(model.workspace);
    let project_name = active_workspace
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("项目");
    let title = session
        .and_then(|item| item.title.clone())
        .filter(|text| !text.is_empty());
    let display_title = title.as_deref().unwrap_or("");
    let mode_session_indices: Vec<usize> = model
        .sessions
        .iter()
        .enumerate()
        .filter(|(_, session)| session.mode.as_str() == mode)
        .map(|(index, _)| index)
        .collect();
    let mode_position = mode_session_indices
        .iter()
        .position(|index| *index == model.index)
        .map(|position| position + 1)
        .unwrap_or(1);
    let mode_count = mode_session_indices.len().max(1);
    let counter = format!("{mode_position}/{mode_count}");
    let mode_title = mode_label(mode);
    let compact = inner.width < 80;
    let separator = " · ";
    let compactions = model.projection.map_or(0, |p| p.compaction_count);
    let compaction_badge = (compactions > 0).then(|| {
        let color = if compactions >= blora_context::COMPACTION_WARNING {
            theme.amber
        } else {
            theme.text_dim
        };
        Span::styled(format!("⟲{compactions} "), theme.fg(color))
    });
    let right = if model.running {
        let star = spinner(model.tick);
        let mut line = if compact {
            Line::from(Span::styled(star.to_string(), theme.rose_bold()))
        } else {
            Line::from(vec![
                Span::styled(format!("{star} "), theme.rose_bold()),
                Span::styled("运行中", theme.sage_bold()),
            ])
        };
        if let Some(badge) = compaction_badge.clone() {
            line.spans.insert(0, badge);
        }
        line
    } else {
        let used = model
            .projection
            .map(|projection| {
                projection
                    .input_tokens
                    .saturating_add(projection.output_tokens)
            })
            .unwrap_or(0);
        let effective_model = if !model.model.is_empty() {
            model.model
        } else {
            model
                .projection
                .and_then(|p| p.external_model.as_deref().or(p.model.as_deref()))
                .unwrap_or("")
        };
        let window =
            blora_context::context_window_for(blora_catalog::context_limit(effective_model));
        let mut usage = context_usage_line(used, window, theme);
        if let Some(badge) = compaction_badge {
            usage.spans.insert(0, badge);
        }
        if compact {
            Line::from(Span::styled(
                usage.spans.last().unwrap().content.trim().to_owned(),
                theme.mute(),
            ))
        } else {
            usage
        }
    };
    // Keep the harness entry reachable before allocating status columns.
    let width = if inner.width >= 20 {
        right.width() as u16
    } else {
        0
    };
    let rect = Rect {
        x: inner.x + inner.width.saturating_sub(width),
        y: inner.y,
        width,
        height: 1,
    };
    let left_area = Rect::new(
        inner.x,
        inner.y,
        inner.width.saturating_sub(width + u16::from(width > 0)),
        1,
    );
    let mut left = Line::default();
    let hover_bg = |rect: Option<Rect>, base: Style| -> Style {
        if rect.is_some_and(|r| {
            model
                .pointer
                .is_some_and(|(col, row)| contains(r, col, row))
        }) {
            base.bg(theme.bg_select).add_modifier(Modifier::BOLD)
        } else {
            base
        }
    };
    let harness = model.projection.map(|p| p.harness).unwrap_or_default();
    let harness_label = harness.display_name().to_owned();
    let harness_style = theme.fg(theme.text).add_modifier(Modifier::BOLD);
    hits.harness = header_item(
        &mut left,
        left_area,
        separator,
        &harness_label,
        harness_style,
        true,
    );
    if hits.harness.is_some_and(|r| {
        model
            .pointer
            .is_some_and(|(col, row)| contains(r, col, row))
    }) {
        if let Some(last) = left.spans.last_mut() {
            last.style = hover_bg(hits.harness, harness_style);
        }
    }
    if inner.width < 60 {
        hits.session_picker = header_item(
            &mut left,
            left_area,
            separator,
            &i18n::tr("dialog.sessions", "会话"),
            theme.fg(theme.text_dim),
            false,
        );
    }
    hits.mode = header_item(
        &mut left,
        left_area,
        separator,
        &mode_title,
        theme.fg(theme.sage),
        true,
    );
    if hits.mode.is_some_and(|r| {
        model
            .pointer
            .is_some_and(|(col, row)| contains(r, col, row))
    }) {
        if let Some(last) = left.spans.last_mut() {
            last.style = hover_bg(hits.mode, theme.fg(theme.sage));
        }
    }
    let navigation = format!("‹ {counter} ›");
    if let Some(nav) = header_item(
        &mut left,
        left_area,
        separator,
        &navigation,
        theme.dim(),
        false,
    ) {
        let arrow_w = if nav.width >= 5 { 2 } else { 1 };
        hits.prev_session = Some(Rect::new(nav.x, nav.y, arrow_w, 1));
        hits.next_session = Some(Rect::new(
            nav.right().saturating_sub(arrow_w),
            nav.y,
            arrow_w,
            1,
        ));
        if hits.prev_session.is_some_and(|r| {
            model
                .pointer
                .is_some_and(|(col, row)| contains(r, col, row))
        }) || hits.next_session.is_some_and(|r| {
            model
                .pointer
                .is_some_and(|(col, row)| contains(r, col, row))
        }) {
            if let Some(last) = left.spans.last_mut() {
                last.style = theme.base().bg(theme.bg_select);
            }
        }
    }
    let project_label = project_name.to_owned();
    hits.project_picker = header_item(
        &mut left,
        left_area,
        separator,
        &project_label,
        theme.fg(theme.text_dim),
        true,
    );
    if hits.project_picker.is_some_and(|r| {
        model
            .pointer
            .is_some_and(|(col, row)| contains(r, col, row))
    }) {
        if let Some(last) = left.spans.last_mut() {
            last.style = hover_bg(hits.project_picker, theme.fg(theme.text_dim));
        }
    }
    if hits.session_picker.is_none() {
        hits.session_picker = header_item(
            &mut left,
            left_area,
            separator,
            &ellipsize(display_title, 28),
            theme.fg(theme.text_dim),
            true,
        );
    }
    frame.render_widget(Paragraph::new(left.clone()).style(theme.base()), left_area);
    if width > 0 {
        if model.running {
            hits.cancel_run = Some(rect);
        } else {
            hits.context_usage = Some(rect);
        }
        let right_hovered = model
            .pointer
            .is_some_and(|(col, row)| contains(rect, col, row));
        let right_style = if right_hovered {
            theme.base().bg(theme.bg_select)
        } else {
            theme.base()
        };
        frame.render_widget(Paragraph::new(right).style(right_style), rect);
    }
    if inner.width >= 60 {
        if let Some(git_raw) = model.git_status.map(git_indicator_text) {
            let git_text = format!("⎇ {git_raw}");
            if let Some(git_rect) = git_header_rect(inner, rect, git_text.width()) {
                if usize::from(git_rect.x - inner.x) >= left.width() + 2 {
                    hits.git_status = Some(git_rect);
                    let git_style = hover_bg(hits.git_status, theme.fg(theme.text_dim));
                    frame.render_widget(
                        Paragraph::new(Line::from(Span::styled(git_text, git_style)))
                            .style(theme.base()),
                        git_rect,
                    );
                }
            }
        }
    }
}
