// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::collections::BTreeMap;

use chrono::{Datelike, Duration, NaiveDate};
use ratatui::style::Color;
use ratatui::text::Line;
use unicode_width::UnicodeWidthStr;

use super::canvas::{Cell, blank_cells, cells_line, fit, write_text};
use super::format::format_tokens;
use super::{ModelUsage, UsageSummary};
use crate::theme::Theme;

pub(super) fn chart(summary: &UsageSummary, width: usize, theme: &Theme) -> Vec<Line<'static>> {
    let axis = 7usize;
    let plot_width = width.saturating_sub(axis).clamp(1, 64);
    let height = 7usize;
    let start = summary.range_start.unwrap_or_else(|| {
        summary
            .daily
            .keys()
            .next()
            .copied()
            .unwrap_or(summary.today)
    });
    let end = if summary.today < start {
        start
    } else {
        summary.today
    };
    let series: Vec<&ModelUsage> = summary.models.iter().take(4).collect();
    let mut slots: Vec<Vec<u64>> = series
        .iter()
        .map(|model| series_slots(&model.daily, start, end, plot_width))
        .collect();
    if slots.is_empty() {
        slots.push(vec![0; plot_width]);
    }
    let max = slots
        .iter()
        .flat_map(|row| row.iter().copied())
        .max()
        .unwrap_or(0)
        .max(1);
    let mut grid = vec![vec![Cell::blank(theme.text_mute); plot_width]; height];
    for (index, values) in slots.iter().enumerate() {
        let color = if series.is_empty() {
            theme.text_mute
        } else {
            series_color(theme, index)
        };
        paint_step(&mut grid, values, max, color);
    }
    let mut lines = Vec::with_capacity(height + 1);
    for row in 0..height {
        let label = if row == 0 {
            format_tokens(max)
        } else if row == height / 2 {
            format_tokens(max / 2)
        } else if row + 1 == height {
            "0".to_owned()
        } else {
            String::new()
        };
        let prefix = format!("{}│", axis_label(&label));
        lines.push(cells_line(&prefix, theme.mute(), &grid[row]));
    }
    lines.push(cells_line(
        &" ".repeat(axis),
        theme.mute(),
        &axis_dates(start, end, plot_width, theme),
    ));
    lines
}

fn series_slots(
    daily: &BTreeMap<NaiveDate, u64>,
    start: NaiveDate,
    end: NaiveDate,
    slots: usize,
) -> Vec<u64> {
    let mut values = vec![0u64; slots.max(1)];
    for (day, value) in daily {
        if *day < start || *day > end {
            continue;
        }
        let index = x_of(*day, start, end, values.len());
        values[index] = values[index].saturating_add(*value);
    }
    values
}

fn x_of(day: NaiveDate, start: NaiveDate, end: NaiveDate, slots: usize) -> usize {
    if slots <= 1 {
        return 0;
    }
    let span = end.signed_duration_since(start).num_days().max(1);
    let delta = day.signed_duration_since(start).num_days().clamp(0, span);
    let last = slots as i64 - 1;
    usize::try_from(delta * last / span)
        .unwrap_or(0)
        .min(slots - 1)
}

fn paint_step(grid: &mut [Vec<Cell>], values: &[u64], max: u64, color: Color) {
    let height = grid.len();
    let width = grid.first().map(Vec::len).unwrap_or(0);
    if height == 0 || width == 0 {
        return;
    }
    let mut previous: Option<(usize, usize)> = None;
    for (x, value) in values.iter().enumerate().take(width) {
        let row = row_from_top(*value, max, height);
        if let Some((from_x, from_row)) = previous {
            for column in from_x..=x {
                put(grid, from_row, column, '─', color);
            }
            let (low, high) = if from_row < row {
                (from_row, row)
            } else {
                (row, from_row)
            };
            for line in low..=high {
                put(grid, line, x, '│', color);
            }
        }
        put(grid, row, x, '●', color);
        previous = Some((x, row));
    }
}

fn row_from_top(value: u64, max: u64, height: usize) -> usize {
    if height <= 1 || max == 0 {
        return 0;
    }
    let span = height - 1;
    let scaled = value.saturating_mul(span as u64) / max;
    let from_bottom = usize::try_from(scaled).unwrap_or(0).min(span);
    span - from_bottom
}

fn put(grid: &mut [Vec<Cell>], row: usize, column: usize, ch: char, color: Color) {
    if let Some(line) = grid.get_mut(row)
        && let Some(cell) = line.get_mut(column)
    {
        *cell = Cell {
            ch,
            color,
            skip: false,
        };
    }
}

fn axis_label(text: &str) -> String {
    let fitted = fit(text, 6);
    let pad = 6usize.saturating_sub(fitted.width());
    format!("{}{fitted}", " ".repeat(pad))
}

fn axis_dates(start: NaiveDate, end: NaiveDate, slots: usize, theme: &Theme) -> Vec<Cell> {
    let mut cells = blank_cells(slots, theme.text_mute);
    let indexes = if slots < 12 {
        vec![0]
    } else {
        vec![0, slots / 2, slots.saturating_sub(1)]
    };
    let mut next_free = 0usize;
    for index in indexes {
        let date = slot_date(index, start, end, slots);
        let label = format!("{}/{}", date.month(), date.day());
        if index >= next_free && write_text(&mut cells, index, &label, theme.text_mute) {
            next_free = index + label.width() + 1;
        }
    }
    cells
}

fn slot_date(index: usize, start: NaiveDate, end: NaiveDate, slots: usize) -> NaiveDate {
    if slots <= 1 {
        return start;
    }
    let span = end.signed_duration_since(start).num_days().max(0);
    let delta = span * index as i64 / (slots as i64 - 1);
    start
        .checked_add_signed(Duration::days(delta))
        .unwrap_or(end)
}

fn series_color(theme: &Theme, index: usize) -> Color {
    match index % 4 {
        0 => theme.rose,
        1 => theme.sage,
        2 => theme.amber,
        _ => theme.rust,
    }
}
