// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use ratatui::style::Modifier;
use ratatui::text::{Line, Span};
use unicode_width::UnicodeWidthStr;

use super::canvas::{fit, line_width, within};
use super::format::{display_model, format_tokens};
use super::{ModelUsage, UsageSummary};
use crate::i18n;
use crate::theme::Theme;

pub(super) fn legend(summary: &UsageSummary, width: usize, theme: &Theme) -> Line<'static> {
    if summary.models.is_empty() {
        return Line::from(Span::styled(
            i18n::tr("context.no_models", "暂无模型用量"),
            theme.mute(),
        ));
    }
    let mut spans = Vec::new();
    let mut used = 0usize;
    for (index, model) in summary.models.iter().take(4).enumerate() {
        let name = fit(&display_model(&model.name), 18);
        let piece = format!("● {name}");
        let extra = if spans.is_empty() { 0 } else { 2 };
        if used + extra + piece.width() > width && !spans.is_empty() {
            break;
        }
        if extra > 0 {
            spans.push(Span::raw("  "));
            used += 2;
        }
        used += piece.width();
        spans.push(Span::styled(
            piece,
            theme
                .fg(series_color(theme, index))
                .add_modifier(Modifier::BOLD),
        ));
    }
    Line::from(spans)
}

pub(super) fn render(summary: &UsageSummary, width: usize, theme: &Theme) -> Vec<Line<'static>> {
    let total = summary.total_tokens();
    let shown = summary.models.iter().take(8).collect::<Vec<_>>();
    let mut lines = Vec::new();
    if width >= 64 {
        for (row_index, pair) in shown.chunks(2).enumerate() {
            let left_index = row_index * 2;
            let left = model_block(pair[0], total, left_index, theme);
            let right = pair
                .get(1)
                .map(|model| model_block(model, total, left_index + 1, theme));
            for row in 0..3 {
                let mut spans = left[row].spans.clone();
                if let Some(right) = &right {
                    let used = line_width(&left[row]);
                    let gap = (width / 2).saturating_sub(used).max(2);
                    spans.push(Span::raw(" ".repeat(gap)));
                    spans.extend(right[row].spans.clone());
                }
                lines.push(within(Line::from(spans), width));
            }
        }
    } else {
        for (index, model) in shown.iter().enumerate() {
            for line in model_block(model, total, index, theme) {
                lines.push(within(line, width));
            }
        }
    }
    if summary.models.len() > shown.len() {
        let extra = summary.models.len() - shown.len();
        lines.push(within(
            Line::from(Span::styled(
                i18n::tr("context.other_models", "另有 {n} 个模型")
                    .replace("{n}", &extra.to_string()),
                theme.mute(),
            )),
            width,
        ));
    }
    lines
}

fn model_block(model: &ModelUsage, total: u64, index: usize, theme: &Theme) -> [Line<'static>; 3] {
    let color = series_color(theme, index);
    let title = format!(
        "● {} ({})",
        display_model(&model.name),
        percent(model.total(), total)
    );
    let io = format!(
        "  {} {} · {} {}",
        i18n::tr("context.input", "输入"),
        format_tokens(model.input_tokens),
        i18n::tr("context.output", "输出"),
        format_tokens(model.output_tokens)
    );
    let cache = format!(
        "  {} {}",
        i18n::tr("context.cache_read", "缓存读取"),
        format_tokens(model.cached_tokens)
    );
    [
        Line::from(Span::styled(
            title,
            theme.fg(color).add_modifier(Modifier::BOLD),
        )),
        Line::from(Span::styled(io, theme.dim())),
        Line::from(Span::styled(cache, theme.dim())),
    ]
}

fn percent(part: u64, total: u64) -> String {
    if total == 0 {
        return "0.0%".to_owned();
    }
    format!("{:.1}%", part as f64 * 100.0 / total as f64)
}

fn series_color(theme: &Theme, index: usize) -> ratatui::style::Color {
    match index % 4 {
        0 => theme.rose,
        1 => theme.sage,
        2 => theme.amber,
        _ => theme.rust,
    }
}
