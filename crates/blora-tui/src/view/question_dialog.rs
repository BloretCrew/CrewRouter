// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Question form dialog layout, field rendering, and focus navigation.

use super::*;
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Paragraph};

pub fn render_question_dialog(
    frame: &mut Frame<'_>,
    area: Rect,
    form: &crate::question::QuestionForm,
    pointer: Option<(u16, u16)>,
    theme: &Theme,
) -> HitMap {
    let mut hits = HitMap {
        modal: true,
        ..HitMap::default()
    };
    let Some(modal) = dialog_outer(area, 78, 22, form.fullscreen, form.minimized) else {
        return hits;
    };
    let inner = paint_dialog_frame(
        frame,
        modal,
        &form
            .owner_label
            .as_ref()
            .map(|owner| format!("{} · {owner}", i18n::tr("question.title", "Blora 提问")))
            .unwrap_or_else(|| i18n::tr("question.title", "Blora 提问")),
        pointer,
        theme,
        &mut hits,
    );
    if form.minimized {
        return hits;
    }
    let [_, tabs, body, hint] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Min(1),
        Constraint::Length(1),
    ])
    .areas(inner);
    render_question_tabs(frame, tabs, form, theme, &mut hits);
    if let Some(question) = form.questions.get(form.focus) {
        let index = form.focus;
        let mut row = 0u16;
        if row < body.height {
            frame.render_widget(
                Paragraph::new(ellipsize(&question.question, body.width as usize))
                    .style(theme.dim()),
                Rect::new(body.x, body.y, body.width, 1),
            );
            row += 1;
        }
        let input_reserved = u16::from(form.accepts_text());
        match question.kind.as_str() {
            "single" | "multi" | "boolean" => {
                for (option_index, option) in question.options.iter().enumerate() {
                    if row + input_reserved >= body.height {
                        break;
                    }
                    let rect = Rect::new(body.x, body.y + row, body.width, 1);
                    hits.question_options.push((rect, index, option_index));
                    let selected = if question.kind == "multi" {
                        form.checks[index]
                            .get(option_index)
                            .copied()
                            .unwrap_or(false)
                    } else {
                        form.choice[index] == Some(option_index)
                    };
                    let cursor = form.cursor[index] == option_index;
                    if cursor {
                        frame.render_widget(
                            Block::default().style(Style::default().bg(theme.bg_select)),
                            rect,
                        );
                    }
                    let mark = if question.kind == "multi" {
                        if selected { "[x]" } else { "[ ]" }
                    } else if selected {
                        "(•)"
                    } else {
                        "( )"
                    };
                    let label = if option.other {
                        i18n::tr("question.other", "其他")
                    } else if question.kind == "boolean" && option_index == 0 {
                        i18n::tr("question.yes", "是")
                    } else if question.kind == "boolean" && option_index == 1 {
                        i18n::tr("question.no", "否")
                    } else {
                        option.label.clone()
                    };
                    frame.render_widget(
                        Paragraph::new(format!("  {mark} {label}")).style(theme.fg(theme.text)),
                        rect,
                    );
                    row += 1;
                }
                if form.accepts_text() && row < body.height {
                    paint_question_field(
                        frame,
                        Rect::new(body.x, body.y + row, body.width, 1),
                        &i18n::tr("question.other", "其他"),
                        form.field_text(),
                        theme,
                    );
                }
            }
            "text" => {
                if row < body.height {
                    paint_question_field(
                        frame,
                        Rect::new(body.x, body.y + row, body.width, 1),
                        &i18n::tr("question.field", "回答"),
                        form.field_text(),
                        theme,
                    );
                }
            }
            "folder" | "file" => {
                let visible = body.height.saturating_sub(row).saturating_sub(1);
                let scroll = form.scroll[index].min(
                    form.entries[index]
                        .len()
                        .saturating_sub(usize::from(visible).max(1)),
                );
                for (offset, entry) in form.entries[index]
                    .iter()
                    .enumerate()
                    .skip(scroll)
                    .take(visible as usize)
                {
                    let rect = Rect::new(body.x, body.y + row, body.width, 1);
                    hits.question_rows.push((rect, offset));
                    if offset == form.cursor[index] {
                        frame.render_widget(
                            Block::default().style(Style::default().bg(theme.bg_select)),
                            rect,
                        );
                    }
                    let name = if entry == "*" {
                        i18n::tr("question.pick_folder", "选择此文件夹")
                    } else {
                        entry.clone()
                    };
                    let mark = if form.cursor[index] == offset {
                        "❯"
                    } else {
                        " "
                    };
                    frame.render_widget(
                        Paragraph::new(format!("  {mark} {name}")).style(theme.fg(theme.text)),
                        rect,
                    );
                    row += 1;
                }
                if row < body.height {
                    let picked = form.picked[index].as_deref().unwrap_or("—");
                    frame.render_widget(
                        Paragraph::new(format!(
                            "  {} {picked}",
                            i18n::tr("question.picked", "已选")
                        ))
                        .style(theme.dim()),
                        Rect::new(body.x, body.y + row, body.width, 1),
                    );
                }
            }
            _ => {}
        }
    }
    let ready = if form.formatted().is_some() {
        i18n::tr("question.ready", "Enter 提交")
    } else {
        i18n::tr("question.pending", "还有题目未回答")
    };
    frame.render_widget(
        Paragraph::new(format!(
            "{} · {ready}",
            i18n::tr(
                "question.hint",
                "← → 切换 · ↑ ↓ 选择或换题 · Space 确定 · Esc 跳过"
            )
        ))
        .style(theme.mute()),
        hint,
    );
    hits
}

fn render_question_tabs(
    frame: &mut Frame<'_>,
    tabs: Rect,
    form: &crate::question::QuestionForm,
    theme: &Theme,
    hits: &mut HitMap,
) {
    if tabs.width == 0 || tabs.height == 0 || form.questions.is_empty() {
        return;
    }
    let labels: Vec<String> = form
        .questions
        .iter()
        .enumerate()
        .map(|(index, question)| {
            let mark = if index == form.focus {
                "▸"
            } else if form.is_answered(index) {
                "✓"
            } else {
                "·"
            };
            format!(" {mark} {} ", question.answer_title())
        })
        .collect();
    let widths: Vec<u16> = labels
        .iter()
        .map(|label| (label.width() as u16).max(1))
        .collect();
    let total: u16 = widths.iter().copied().sum();
    let overflow = total > tabs.width && tabs.width > 2;
    let gutter = u16::from(overflow);
    let view = tabs.width.saturating_sub(gutter.saturating_mul(2));
    let focus = form.focus.min(form.questions.len() - 1);
    let scroll = if overflow {
        question_tab_scroll(&widths, focus, view)
    } else {
        0
    };
    let chrome = theme.mute().bg(theme.bg);
    if overflow {
        frame.render_widget(
            Paragraph::new(if scroll > 0 { "‹" } else { " " }).style(chrome),
            Rect::new(tabs.x, tabs.y, 1, 1),
        );
        let more = scroll.saturating_add(view) < total;
        frame.render_widget(
            Paragraph::new(if more { "›" } else { " " }).style(chrome),
            Rect::new(tabs.x + tabs.width - 1, tabs.y, 1, 1),
        );
    }
    let origin = tabs.x + gutter;
    let mut col = 0u16;
    for (index, (label, width)) in labels.iter().zip(&widths).enumerate() {
        let tab_start = col;
        let tab_end = col.saturating_add(*width);
        col = tab_end;
        if tab_end <= scroll || tab_start >= scroll.saturating_add(view) {
            continue;
        }
        let visible_start = tab_start.max(scroll);
        let visible_end = tab_end.min(scroll.saturating_add(view));
        let rect = Rect::new(
            origin + (visible_start - scroll),
            tabs.y,
            visible_end - visible_start,
            1,
        );
        hits.question_tabs.push((rect, index));
        let style = if index == focus {
            theme
                .fg(theme.text)
                .bg(theme.bg_select)
                .add_modifier(Modifier::BOLD)
        } else if form.is_answered(index) {
            theme.fg(theme.sage).bg(theme.bg)
        } else {
            theme.mute().bg(theme.bg)
        };
        frame.render_widget(
            Paragraph::new(slice_cols(
                label,
                usize::from(visible_start - tab_start),
                usize::from(visible_end - visible_start),
            ))
            .style(style),
            rect,
        );
    }
}

fn question_tab_scroll(widths: &[u16], focus: usize, view: u16) -> u16 {
    if view == 0 {
        return 0;
    }
    let mut acc = 0u16;
    for (index, width) in widths.iter().enumerate() {
        if index == focus {
            let end = acc.saturating_add(*width);
            return if end > view {
                end.saturating_sub(view)
            } else {
                0
            };
        }
        acc = acc.saturating_add(*width);
    }
    0
}

fn paint_question_field(
    frame: &mut Frame<'_>,
    rect: Rect,
    label: &str,
    value: &str,
    theme: &Theme,
) {
    if rect.width == 0 || rect.height == 0 {
        return;
    }
    let prefix = format!(" {label} [");
    let cursor = "▌";
    let close = "]";
    let placeholder = i18n::tr("question.placeholder", "在此输入…");
    let empty = value.is_empty();
    let budget = usize::from(rect.width)
        .saturating_sub(prefix.width() + cursor.width().max(1) + close.width());
    let body = tail_cols(if empty { placeholder.as_str() } else { value }, budget);
    let base = Style::default().bg(theme.bg_select).fg(theme.text);
    let line = Line::from(vec![
        Span::styled(prefix, base.fg(theme.text_dim)),
        Span::styled(
            body,
            if empty {
                base.fg(theme.text_mute)
            } else {
                base
            },
        ),
        Span::styled(
            cursor.to_owned(),
            base.fg(theme.rose).add_modifier(Modifier::BOLD),
        ),
        Span::styled(close.to_owned(), base.fg(theme.text_dim)),
    ]);
    frame.render_widget(Paragraph::new(line).style(base), rect);
}

fn slice_cols(text: &str, skip: usize, take: usize) -> String {
    if take == 0 {
        return String::new();
    }
    let mut seen = 0usize;
    let mut taken = 0usize;
    let mut out = String::new();
    for ch in text.chars() {
        let width = ch.width().unwrap_or(0);
        if seen < skip {
            seen += width;
            continue;
        }
        if taken + width > take {
            break;
        }
        out.push(ch);
        taken += width;
    }
    out
}

fn tail_cols(text: &str, max: usize) -> String {
    if max == 0 || text.is_empty() {
        return String::new();
    }
    if text.width() <= max {
        return text.to_owned();
    }
    let mut acc = 0usize;
    let mut start = text.len();
    for (idx, ch) in text.char_indices().rev() {
        let width = ch.width().unwrap_or(0);
        if acc + width > max {
            break;
        }
        acc += width;
        start = idx;
    }
    text[start..].to_owned()
}
