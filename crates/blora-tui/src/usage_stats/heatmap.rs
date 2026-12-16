// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use chrono::{Datelike, Duration, NaiveDate};
use ratatui::style::Color;
use ratatui::text::{Line, Span};
use unicode_width::UnicodeWidthStr;

use super::UsageSummary;
use super::canvas::{Cell, blank_cells, cells_line, write_text};
use super::format::{month_label, weekday};
use crate::theme::Theme;

pub(super) fn render(summary: &UsageSummary, width: usize, theme: &Theme) -> Vec<Line<'static>> {
    let gutter_width = 4;
    let (start, weeks, cell_width) = layout(summary, width.saturating_sub(gutter_width));
    let mut peak = 1u64;
    for week in 0..weeks {
        for row in 0..7 {
            let Some(date) = cell_date(start, week, row) else {
                continue;
            };
            if date <= summary.today {
                peak = peak.max(summary.daily.get(&date).copied().unwrap_or(0));
            }
        }
    }
    let mut header = blank_cells(weeks * cell_width, theme.text_mute);
    let mut next_free = 0usize;
    for week in 0..weeks {
        let Some(date) = cell_date(start, week, 0) else {
            continue;
        };
        if week != 0 && date.day() > 7 {
            continue;
        }
        let label = month_label(date.month());
        let at = week * cell_width;
        if at >= next_free && write_text(&mut header, at, &label, theme.text_mute) {
            next_free = at + label.width() + 1;
        }
    }
    let mut lines = vec![cells_line(&gutter(""), theme.mute(), &header)];
    for row in 0..7 {
        let mut cells = blank_cells(weeks * cell_width, theme.text_mute);
        for week in 0..weeks {
            let Some(date) = cell_date(start, week, row) else {
                continue;
            };
            if date > summary.today {
                continue;
            }
            let value = summary.daily.get(&date).copied().unwrap_or(0);
            let level = heat_level(value, peak);
            let (ch, color) = if level == 0 {
                ('░', theme.text_mute)
            } else {
                ('█', heat_color(theme, level))
            };
            let origin = week * cell_width;
            for offset in 0..cell_width {
                cells[origin + offset] = Cell {
                    ch,
                    color,
                    skip: false,
                };
            }
        }
        lines.push(cells_line(&weekday_gutter(row), theme.mute(), &cells));
    }
    lines.push(legend_line(theme));
    lines
}

fn layout(summary: &UsageSummary, inner: usize) -> (NaiveDate, usize, usize) {
    let inner = inner.max(1);
    let today_monday = monday_on_or_before(summary.today);
    let window_start = if summary.range == 0 {
        today_monday
            .checked_sub_signed(Duration::days(52 * 7))
            .unwrap_or(today_monday)
    } else {
        monday_on_or_before(summary.range_start.unwrap_or(summary.today))
    };
    let window_start = if window_start > today_monday {
        today_monday
    } else {
        window_start
    };
    let natural =
        usize::try_from(summary.today.signed_duration_since(window_start).num_days() / 7 + 1)
            .unwrap_or(1)
            .max(1);
    let cell_width = if natural <= 8 && inner / 2 >= natural {
        2
    } else {
        1
    };
    let weeks = natural.min((inner / cell_width).max(1));
    let start = if weeks < natural {
        today_monday
            .checked_sub_signed(Duration::days((weeks as i64 - 1) * 7))
            .unwrap_or(today_monday)
    } else {
        window_start
    };
    (start, weeks, cell_width)
}

fn cell_date(start: NaiveDate, week: usize, row: usize) -> Option<NaiveDate> {
    start.checked_add_signed(Duration::days(week as i64 * 7 + row as i64))
}

fn monday_on_or_before(date: NaiveDate) -> NaiveDate {
    let back = i64::from(date.weekday().num_days_from_monday());
    date.checked_sub_signed(Duration::days(back))
        .unwrap_or(date)
}

fn heat_level(value: u64, peak: u64) -> u8 {
    if value == 0 || peak == 0 {
        return 0;
    }
    let pct = value.saturating_mul(100) / peak.max(1);
    if pct > 75 {
        4
    } else if pct > 50 {
        3
    } else if pct > 25 {
        2
    } else {
        1
    }
}

fn heat_color(theme: &Theme, level: u8) -> Color {
    if !matches!(theme.rose, Color::Rgb(_, _, _)) {
        return match level {
            1 => theme.text_dim,
            2 => theme.amber,
            _ => theme.rose,
        };
    }
    match level {
        1 => mix(theme.bg, theme.amber, 0.7),
        2 => theme.amber,
        3 => mix(theme.amber, theme.rose, 0.45),
        _ => theme.rose,
    }
}

fn mix(from: Color, to: Color, toward: f32) -> Color {
    let (Color::Rgb(ar, ag, ab), Color::Rgb(br, bg, bb)) = (from, to) else {
        return to;
    };
    let blend = |start: u8, end: u8| -> u8 {
        let mixed = f32::from(start) + (f32::from(end) - f32::from(start)) * toward;
        mixed.round().clamp(0.0, 255.0) as u8
    };
    Color::Rgb(blend(ar, br), blend(ag, bg), blend(ab, bb))
}

fn legend_line(theme: &Theme) -> Line<'static> {
    let mut spans = vec![
        Span::styled(gutter(""), theme.mute()),
        Span::styled(crate::i18n::tr("context.less", "少"), theme.mute()),
        Span::raw(" "),
    ];
    for level in 1..=4 {
        spans.push(Span::styled(
            "█".to_owned(),
            theme.fg(heat_color(theme, level)),
        ));
    }
    spans.push(Span::raw(" "));
    spans.push(Span::styled(
        crate::i18n::tr("context.more", "多"),
        theme.mute(),
    ));
    Line::from(spans)
}

fn weekday_gutter(row: usize) -> String {
    gutter(weekday(row))
}

fn gutter(label: &str) -> String {
    let text = super::canvas::fit(label, 4);
    let pad = 4usize.saturating_sub(text.width());
    format!("{text}{}", " ".repeat(pad))
}
