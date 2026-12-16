// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Composer, status, and keyboard hint rendering.

use super::*;
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use unicode_width::UnicodeWidthStr;

pub fn split_n_rows(inner: Rect, count: u16) -> Vec<Rect> {
    if count == 0 {
        return Vec::new();
    }
    let height = inner.height;
    let base = height / count;
    let remainder = height % count;
    let mut y = inner.y;
    (0..count)
        .map(|index| {
            let extra = u16::from(index < remainder);
            let row_height = base + extra;
            let row = Rect::new(inner.x, y, inner.width, row_height);
            y = y.saturating_add(row_height);
            row
        })
        .collect()
}

/// Even rows of the dialog inner area; the first row gets the remainder so the
/// layout is stable when the inner height is not a multiple of the row count.
pub fn split_dialog_rows(inner: Rect, count: u16) -> [Rect; 5] {
    let height = inner.height;
    let base = height / count;
    let remainder = height % count;
    let mut rows = [Rect::new(inner.x, inner.y, inner.width, 0); 5];
    let mut y = inner.y;
    for (index, row) in rows.iter_mut().enumerate() {
        let extra = u16::from(index < remainder as usize);
        let row_height = base + extra;
        *row = Rect::new(inner.x, y, inner.width, row_height);
        y = y.saturating_add(row_height);
    }
    rows
}

fn chrome_item(
    line: &mut Line<'static>,
    area: Rect,
    separator: &str,
    text: &str,
    style: Style,
    truncate: bool,
) -> Option<Rect> {
    if area.height == 0 || text.is_empty() {
        return None;
    }
    let separator = if line.width() == 0 { "" } else { separator };
    let offset = line.width() + separator.width();
    let available = usize::from(area.width).saturating_sub(offset);
    if available == 0 || (!truncate && text.width() > available) {
        return None;
    }
    let text = ellipsize(text, available);
    let rect = Rect::new(area.x + offset as u16, area.y, text.width() as u16, 1);
    line.spans.push(Span::styled(separator.to_owned(), style));
    line.spans.push(Span::styled(text, style));
    Some(rect)
}

pub fn render_composer(
    frame: &mut Frame<'_>,
    area: Rect,
    model: &FrameModel<'_>,
    theme: &Theme,
    hits: &mut HitMap,
) {
    let inner = inset(area);
    let boxed = inner.height >= 4 && inner.width >= 8;
    let body = if boxed {
        let focused =
            model.dialog_stack.is_empty() && !model.right_panel.is_some_and(|panel| panel.focused);
        let border_color = if focused {
            theme.accent
        } else {
            theme.hairline
        };
        let block = Block::bordered()
            .border_type(ratatui::widgets::BorderType::Rounded)
            .border_style(theme.fg(border_color))
            .style(theme.base());
        let inner_box = block.inner(inner);
        frame.render_widget(block, inner);
        inner_box
    } else {
        frame.render_widget(
            Block::default().style(theme.base().bg(theme.bg_raised)),
            inner,
        );
        inner
    };
    let prompt = Rect {
        x: body.x,
        y: body.y,
        width: body.width,
        height: u16::from(body.height > 0),
    };
    let info = Rect {
        x: body.x,
        y: body.y.saturating_add(1),
        width: body.width,
        height: u16::from(body.height > 1),
    };
    if prompt.height == 0 {
        return;
    }
    let cursor_col = crate::conversation::render_composer(frame, prompt, model, theme);

    let harness = model.projection.map(|p| p.harness).unwrap_or_default();
    let external_model = model.projection.and_then(|p| p.external_model.as_deref());
    let external_label = match external_model {
        Some(m) => format!("{} · {m}", harness.display_name()),
        None => harness.display_name().to_owned(),
    };
    let model_name = if harness == blora_types::HarnessKind::Blora {
        display_model_name(model.model, model.provider)
    } else {
        &external_label
    };
    let perm = i18n::permission_name(model.permission_mode);
    let provider = if harness != blora_types::HarnessKind::Blora {
        ""
    } else if model.provider.is_empty() {
        "—"
    } else {
        model.provider
    };
    let perm_style = match model.permission_mode {
        PermissionMode::Ask => theme.fg(theme.amber),
        PermissionMode::Plan => theme.dim(),
        PermissionMode::Yolo => theme.fg(theme.rust),
        PermissionMode::AutoEdit | PermissionMode::Auto => theme.fg(theme.sage),
    };
    let model_label = if provider.is_empty()
        || provider == "—"
        || provider.eq_ignore_ascii_case(model_name)
        || model_name
            .to_ascii_lowercase()
            .starts_with(&format!("{}/", provider.to_ascii_lowercase()))
    {
        model_name.to_owned()
    } else {
        format!("{provider}/{model_name}")
    };
    let perm_label = perm;
    let hovered = |rect: Option<Rect>| {
        rect.is_some_and(|r| {
            model
                .pointer
                .is_some_and(|(col, row)| contains(r, col, row))
        })
    };
    let mut line = Line::default();
    if inner.width < 60 {
        hits.toggle_approve = chrome_item(&mut line, info, "", &perm_label, perm_style, false);
        if hovered(hits.toggle_approve) {
            if let Some(last) = line.spans.last_mut() {
                last.style = perm_style.bg(theme.bg_select).add_modifier(Modifier::BOLD);
            }
        }
        let model_hit = chrome_item(
            &mut line,
            info,
            " · ",
            &model_label,
            theme.fg(theme.text_dim),
            true,
        );
        if hovered(model_hit) {
            if let Some(last) = line.spans.last_mut() {
                last.style = theme
                    .fg(theme.text)
                    .bg(theme.bg_select)
                    .add_modifier(Modifier::BOLD);
            }
        }
        hits.provider_target = model_hit;
    } else {
        let model_area = Rect::new(
            info.x,
            info.y,
            info.width.saturating_sub(perm_label.width() as u16 + 3),
            info.height,
        );
        hits.provider_target = chrome_item(
            &mut line,
            model_area,
            "",
            &model_label,
            theme.fg(theme.text_dim),
            true,
        );
        let model_span_idx = line.spans.len().saturating_sub(1);
        hits.toggle_approve = chrome_item(&mut line, info, " · ", &perm_label, perm_style, false);
        if hovered(hits.toggle_approve) {
            if let Some(last) = line.spans.last_mut() {
                last.style = perm_style.bg(theme.bg_select).add_modifier(Modifier::BOLD);
            }
        }
        if hovered(hits.provider_target) {
            if let Some(span) = line.spans.get_mut(model_span_idx) {
                span.style = span.style.bg(theme.bg_select).add_modifier(Modifier::BOLD);
            }
        }
    }
    frame.render_widget(
        Paragraph::new(line).style(if boxed {
            theme.base()
        } else {
            theme.base().bg(theme.bg_raised)
        }),
        info,
    );

    let cursor_x = prompt.x.saturating_add(2).saturating_add(cursor_col);
    if !model.suppress_cursor
        && model.dialog_stack.is_empty()
        && cursor_x < prompt.x.saturating_add(prompt.width)
        && !model.right_panel.is_some_and(|panel| panel.focused)
    {
        frame.set_cursor_position(Position::new(cursor_x, prompt.y));
    }
}

fn compact_status_text(status: &str) -> String {
    if let Some((prefix, rest)) = status.split_once("ses_") {
        let short: String = rest.chars().take(6).collect();
        if rest.chars().count() > 6 {
            return format!("{prefix}ses_{short}…");
        }
    }
    status.to_owned()
}

pub fn render_status(frame: &mut Frame<'_>, area: Rect, model: &FrameModel<'_>, theme: &Theme) {
    let inner = inset(area);
    let compact = compact_status_text(model.status);
    let left = workspace_status(model.workspace, &compact, inner.width as usize);
    let style = if crate::view::is_error_summary(model.status) {
        theme.fg(theme.rust)
    } else if model.running {
        theme.fg(theme.sage)
    } else {
        theme.mute()
    };
    if model.running && inner.width > 3 {
        let clipped = ellipsize(&left, inner.width.saturating_sub(2) as usize);
        frame.render_widget(
            Paragraph::new(Line::from(vec![
                Span::styled(format!("{} ", spinner(model.tick)), theme.rose_bold()),
                Span::styled(clipped, style),
            ])),
            inner,
        );
    } else {
        frame.render_widget(Paragraph::new(left).style(style), inner);
    }
}

/// Keyboard hints for the current composer state, already shortened for
/// narrow canvases. Shared by the hint row and the desktop dock.
pub(crate) fn hint_entries(model: &FrameModel<'_>, compact: bool) -> Vec<(String, HintAction)> {
    let items: &[(&str, &str, HintAction)] = if slash::is_open(model.input) {
        &[
            ("Tab", "补全", HintAction::Complete),
            ("↑↓", "选择", HintAction::Run),
            ("⏎", "执行", HintAction::Run),
            ("Esc", "关闭", HintAction::Close),
        ]
    } else if !model.pending.is_empty() && model.input.is_empty() {
        &[
            ("y", "允许", HintAction::Allow),
            ("n", "拒绝", HintAction::Deny),
            ("Esc", "退出", HintAction::Quit),
        ]
    } else {
        &[
            ("⏎", "发送", HintAction::Send),
            ("/", "命令", HintAction::Commands),
            ("‹ ›", "会话", HintAction::SessionNext),
            ("Ctrl+N", "新建", HintAction::New),
            ("Ctrl+C", "退出", HintAction::Quit),
        ]
    };
    let mut entries = Vec::new();
    for (key, label, action) in items {
        let text = if matches!(action, HintAction::Send) && model.running {
            if compact {
                i18n::tr("hint.queue.compact", "⏎ 引导")
            } else {
                i18n::tr("hint.queue", "⏎ 引导 · Alt+⏎ 排队 · Esc 停止")
            }
        } else if compact {
            match action {
                HintAction::Send => "⏎ 发送",
                HintAction::Commands => "/ 命令",
                HintAction::SessionNext => "› 会话",
                HintAction::New => "+ 新建",
                HintAction::Complete => "Tab 补全",
                HintAction::Run if *key == "↑↓" => continue,
                HintAction::Run => "⏎ 执行",
                HintAction::Close => "Esc 关闭",
                HintAction::Allow => "y 允许",
                HintAction::Deny => "n 拒绝",
                HintAction::Quit => "退出",
            }
            .to_owned()
        } else {
            format!("{key} {label}")
        };
        entries.push((text, *action));
    }
    entries
}

pub fn render_hints(
    frame: &mut Frame<'_>,
    area: Rect,
    model: &FrameModel<'_>,
    theme: &Theme,
    hits: &mut HitMap,
) {
    let inner = inset(area);
    let mut line = Line::default();
    for (text, action) in hint_entries(model, inner.width < 60) {
        if let Some(rect) = chrome_item(&mut line, inner, "  ", &text, theme.dim(), false) {
            let hovered = model
                .pointer
                .is_some_and(|(col, row)| contains(rect, col, row));
            if let Some(last) = line.spans.last_mut() {
                if let Some((cap, desc)) = last
                    .content
                    .split_once(' ')
                    .map(|(a, b)| (a.to_owned(), b.to_owned()))
                {
                    let bg = if hovered {
                        theme.bg_select
                    } else {
                        theme.bg_raised
                    };
                    let cap_style = theme.fg(theme.text).bg(bg);
                    let desc_style = if hovered {
                        theme.fg(theme.text).bg(theme.bg_select)
                    } else {
                        theme.mute()
                    };
                    last.content = std::borrow::Cow::Owned(cap);
                    last.style = cap_style;
                    line.spans
                        .push(Span::styled(format!(" {desc}"), desc_style));
                }
            }
            hits.hints.push((rect, action));
        }
    }
    frame.render_widget(Paragraph::new(line).style(theme.base()), inner);
}

pub fn visible_input(input: &str, width: usize) -> (String, u16) {
    if width == 0 {
        return (String::new(), 0);
    }
    let full = input.width();
    if full <= width {
        return (input.to_owned(), u16::try_from(full).unwrap_or(0));
    }
    let mut acc = 0usize;
    let mut start = input.len();
    for (idx, ch) in input.char_indices().rev() {
        let char_width = ch.width().unwrap_or(0);
        if acc + char_width > width {
            break;
        }
        acc += char_width;
        start = idx;
    }
    let slice = &input[start..];
    (
        slice.to_owned(),
        u16::try_from(slice.width().min(width)).unwrap_or(0),
    )
}

#[must_use]
pub fn wrap_text(text: &str, width: usize) -> Vec<String> {
    if width == 0 {
        return vec![String::new()];
    }
    let mut lines = Vec::new();
    for para in text.split('\n') {
        if para.is_empty() {
            lines.push(String::new());
            continue;
        }
        let mut current = String::new();
        let mut current_w = 0usize;
        for ch in para.chars() {
            let w = ch.width().unwrap_or(0);
            if current_w + w > width && !current.is_empty() {
                lines.push(std::mem::take(&mut current));
                current_w = 0;
            }
            current.push(ch);
            current_w += w;
        }
        lines.push(current);
    }
    if lines.is_empty() {
        lines.push(String::new());
    }
    lines
}

const CONTEXT_BAR_CELLS: usize = 10;

pub fn context_usage_line(used: u64, window: u64, theme: &Theme) -> Line<'static> {
    let window = window.max(1);
    let ratio = (used as f64 / window as f64).clamp(0.0, 1.0);
    let exact = ratio * CONTEXT_BAR_CELLS as f64;
    let filled = exact.floor() as usize;
    let filled = filled.min(CONTEXT_BAR_CELLS);
    let has_partial = exact.fract() >= 0.05 && filled < CONTEXT_BAR_CELLS;
    let empty = CONTEXT_BAR_CELLS - filled - usize::from(has_partial);
    let pct = (ratio * 100.0).round() as u16;
    let fill = "■".repeat(filled);
    let partial = if has_partial { "▣" } else { "" };
    let rest = "▢".repeat(empty);
    let color = if pct >= 90 {
        theme.rust
    } else if pct >= 85 {
        theme.amber
    } else {
        theme.sage
    };
    Line::from(vec![
        Span::styled(fill, theme.fg(color)),
        Span::styled(partial.to_owned(), theme.fg(color)),
        Span::styled(rest, theme.mute()),
        Span::styled(format!(" {pct}%"), theme.mute()),
    ])
}

pub fn fmt_tokens(n: u64) -> String {
    if n < 1_000 {
        n.to_string()
    } else if n < 10_000 {
        format!("{:.1}K", n as f64 / 1_000.0)
    } else if n < 1_000_000 {
        format!("{}K", n / 1_000)
    } else if n < 10_000_000 {
        format!("{:.1}M", n as f64 / 1_000_000.0)
    } else {
        format!("{}M", n / 1_000_000)
    }
}
