// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Aggregates recorded token usage for the context dialog's overview and model pages.

use std::collections::BTreeMap;

#[cfg(test)]
use blora_storage::{SessionSpan, UsageActivity};
use chrono::{Duration, NaiveDate};
use ratatui::style::Modifier;
use ratatui::text::{Line, Span};
use unicode_width::UnicodeWidthStr;

use crate::i18n;
use crate::theme::Theme;
mod aggregate;
pub use aggregate::summarize;
mod canvas;
use canvas::{fit, line_width, within};
mod charts;
use charts::chart;
mod format;
use format::{days_label, display_model, format_day, format_duration, format_tokens};
mod heatmap;
mod model_details;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelUsage {
    pub name: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
    pub daily: BTreeMap<NaiveDate, u64>,
}

impl ModelUsage {
    fn total(&self) -> u64 {
        self.input_tokens.saturating_add(self.output_tokens)
    }
}

#[derive(Clone, Debug)]
pub struct UsageSummary {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
    pub sessions: usize,
    pub active_days: usize,
    pub span_days: usize,
    pub longest_session: Duration,
    pub longest_streak: usize,
    pub current_streak: usize,
    pub most_active: Option<(NaiveDate, u64)>,
    pub daily: BTreeMap<NaiveDate, u64>,
    pub models: Vec<ModelUsage>,
    pub range: usize,
    pub range_start: Option<NaiveDate>,
    pub today: NaiveDate,
}

impl UsageSummary {
    fn total_tokens(&self) -> u64 {
        self.input_tokens.saturating_add(self.output_tokens)
    }
}

pub struct RenderedStats {
    pub lines: Vec<Line<'static>>,
    pub range_line: Option<usize>,
    pub range_spans: [(usize, usize); 3],
}

pub fn page_label(page: usize) -> String {
    match page {
        0 => i18n::tr("context.page.current", "当前"),
        1 => i18n::tr("context.page.overview", "总览"),
        _ => i18n::tr("context.page.models", "模型"),
    }
}

pub fn hint(page: usize) -> String {
    if page == 0 {
        i18n::tr("context.hint.current", "←/→ 翻页 · ↑/↓ 滚动 · Esc 关闭")
    } else {
        i18n::tr(
            "context.hint.stats",
            "←/→ 翻页 · r 切换时间 · ↑/↓ 滚动 · Esc 关闭",
        )
    }
}

pub fn overview(summary: &UsageSummary, width: usize, theme: &Theme) -> RenderedStats {
    let width = width.max(1);
    let mut lines = heatmap::render(summary, width, theme)
        .into_iter()
        .map(|line| within(line, width))
        .collect::<Vec<_>>();
    lines.push(Line::default());
    let (range, range_spans) = range_line(summary.range, theme);
    let range_at = lines.len();
    lines.push(within(range, width));
    lines.push(Line::default());
    let favorite = summary
        .models
        .first()
        .map(|model| display_model(&model.name))
        .unwrap_or_else(|| "—".to_owned());
    let most_active = summary
        .most_active
        .map(|(day, _)| format_day(day))
        .unwrap_or_else(|| "—".to_owned());
    let rows = [
        (
            i18n::tr("context.favorite", "常用模型"),
            favorite,
            i18n::tr("context.total_tokens", "总 token"),
            format_tokens(summary.total_tokens()),
        ),
        (
            i18n::tr("context.sessions", "会话"),
            summary.sessions.to_string(),
            i18n::tr("context.longest_session", "最长会话"),
            format_duration(summary.longest_session),
        ),
        (
            i18n::tr("context.active_days", "活跃天数"),
            format!("{}/{}", summary.active_days, summary.span_days.max(1)),
            i18n::tr("context.longest_streak", "最长连续"),
            days_label(summary.longest_streak),
        ),
        (
            i18n::tr("context.most_active", "最活跃"),
            most_active,
            i18n::tr("context.current_streak", "当前连续"),
            days_label(summary.current_streak),
        ),
    ];
    if width < 52 {
        for (left_label, left_value, right_label, right_value) in &rows {
            lines.push(within(
                styled_stat(left_label, left_value, width, theme),
                width,
            ));
            lines.push(within(
                styled_stat(right_label, right_value, width, theme),
                width,
            ));
        }
    } else {
        for (left_label, left_value, right_label, right_value) in &rows {
            lines.push(stat_pair(
                left_label,
                left_value,
                right_label,
                right_value,
                width,
                theme,
            ));
        }
    }
    lines.push(within(
        Line::from(Span::styled(token_breakdown(summary), theme.dim())),
        width,
    ));
    if let Some(fun) = fun_line(summary.longest_session) {
        lines.push(Line::default());
        lines.push(within(
            Line::from(Span::styled(fun, theme.fg(theme.text_dim))),
            width,
        ));
    }
    if summary.total_tokens() == 0 && summary.sessions == 0 {
        lines.push(within(
            Line::from(Span::styled(
                i18n::tr(
                    "context.empty",
                    "还没有用量记录。完成一次对话后，这里会显示活跃情况。",
                ),
                theme.mute(),
            )),
            width,
        ));
    }
    RenderedStats {
        lines,
        range_line: Some(range_at),
        range_spans,
    }
}

pub fn models(summary: &UsageSummary, width: usize, theme: &Theme) -> RenderedStats {
    let width = width.max(1);
    let mut lines = vec![within(
        Line::from(Span::styled(
            i18n::tr("context.chart_title", "每日 Token"),
            theme.fg(theme.text).add_modifier(Modifier::BOLD),
        )),
        width,
    )];
    lines.extend(
        chart(summary, width, theme)
            .into_iter()
            .map(|line| within(line, width)),
    );
    lines.push(within(model_details::legend(summary, width, theme), width));
    lines.push(Line::default());
    let (range, range_spans) = range_line(summary.range, theme);
    let range_at = lines.len();
    lines.push(within(range, width));
    lines.push(Line::default());
    if summary.models.is_empty() {
        lines.push(within(
            Line::from(Span::styled(
                i18n::tr("context.no_models", "暂无模型用量"),
                theme.mute(),
            )),
            width,
        ));
    } else {
        lines.extend(model_details::render(summary, width, theme));
    }
    RenderedStats {
        lines,
        range_line: Some(range_at),
        range_spans,
    }
}

fn range_line(selected: usize, theme: &Theme) -> (Line<'static>, [(usize, usize); 3]) {
    let labels = [
        i18n::tr("context.range.all", "全部"),
        i18n::tr("context.range.7", "近 7 天"),
        i18n::tr("context.range.30", "近 30 天"),
    ];
    let mut spans = Vec::new();
    let mut columns = [(0usize, 0usize); 3];
    let mut cursor = 0usize;
    for (index, label) in labels.iter().enumerate() {
        if index > 0 {
            let separator = " · ";
            spans.push(Span::styled(separator.to_owned(), theme.mute()));
            cursor += separator.width();
        }
        columns[index] = (cursor, label.width());
        let style = if index == selected {
            theme.fg(theme.rose).add_modifier(Modifier::BOLD)
        } else {
            theme.mute()
        };
        spans.push(Span::styled(label.clone(), style));
        cursor += label.width();
    }
    (Line::from(spans), columns)
}

fn stat_pair(
    left_label: &str,
    left_value: &str,
    right_label: &str,
    right_value: &str,
    width: usize,
    theme: &Theme,
) -> Line<'static> {
    let half = (width / 2).max(1);
    let left = styled_stat(left_label, left_value, half, theme);
    let right = styled_stat(right_label, right_value, width.saturating_sub(half), theme);
    let used = line_width(&left);
    let gap = half.saturating_sub(used);
    let mut spans = left.spans;
    spans.push(Span::raw(" ".repeat(gap)));
    spans.extend(right.spans);
    within(Line::from(spans), width)
}

fn styled_stat(label: &str, value: &str, width: usize, theme: &Theme) -> Line<'static> {
    let room = width.saturating_sub(label.width().saturating_add(2)).max(1);
    Line::from(vec![
        Span::styled(label.to_owned(), theme.fg(theme.text)),
        Span::raw("  "),
        Span::styled(
            fit(value, room),
            theme.fg(theme.rose).add_modifier(Modifier::BOLD),
        ),
    ])
}

fn token_breakdown(summary: &UsageSummary) -> String {
    format!(
        "{} {} · {} {} · {} {}",
        i18n::tr("context.input", "输入"),
        format_tokens(summary.input_tokens),
        i18n::tr("context.output", "输出"),
        format_tokens(summary.output_tokens),
        i18n::tr("context.cache_read", "缓存读取"),
        format_tokens(summary.cached_tokens)
    )
}

fn fun_line(duration: Duration) -> Option<String> {
    let seconds = duration.num_seconds().max(0);
    if seconds < 240 {
        return None;
    }
    let times = seconds / 240;
    Some(
        i18n::tr("context.fun_song", "最长会话约是一首 4 分钟歌曲的 {n} 倍")
            .replace("{n}", &times.to_string()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use blora_storage::UsageSample;
    use chrono::{TimeZone, Utc};

    fn day(year: i32, month: u32, dom: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(year, month, dom).unwrap()
    }

    fn at(date: NaiveDate, hour: u32) -> chrono::DateTime<Utc> {
        Utc.from_utc_datetime(&date.and_hms_opt(hour, 0, 0).unwrap())
    }

    fn sample(
        date: NaiveDate,
        model: &str,
        session: &str,
        input: u64,
        output: u64,
        cached: u64,
    ) -> UsageSample {
        UsageSample {
            day: date,
            model: model.to_owned(),
            session_id: session.to_owned(),
            input_tokens: input,
            output_tokens: output,
            cached_tokens: cached,
        }
    }

    fn activity() -> UsageActivity {
        UsageActivity {
            samples: vec![
                sample(day(2026, 8, 1), "Fable 5.1", "old", 1, 1, 0),
                sample(day(2026, 9, 14), "Fable 5.1", "live", 1000, 2000, 50),
                sample(day(2026, 9, 15), "Fable 5.1", "live", 10, 10, 0),
                sample(day(2026, 9, 16), "Opus 5.5", "live", 5, 5, 1),
                sample(day(2026, 9, 18), "Fable 5.1", "live", 100, 100, 0),
                sample(day(2026, 9, 19), "Fable 5.1", "live", 100, 100, 0),
                sample(day(2026, 9, 20), "Fable 5.1", "live", 100, 100, 0),
            ],
            sessions: vec![
                SessionSpan {
                    id: "old".to_owned(),
                    created_at: at(day(2026, 8, 1), 0),
                    updated_at: at(day(2026, 8, 1), 1),
                },
                SessionSpan {
                    id: "live".to_owned(),
                    created_at: at(day(2026, 9, 14), 0),
                    updated_at: at(day(2026, 9, 20), 12),
                },
            ],
        }
    }

    #[test]
    fn pages_name_models_and_fit_the_width() {
        let theme = Theme::dark();
        let summary = summarize(&activity(), 0, day(2026, 9, 20));
        for width in [24, 40, 80, 100] {
            let overview = overview(&summary, width, &theme);
            let models = models(&summary, width, &theme);
            let overview_text = text(&overview.lines);
            let model_text = text(&models.lines);
            assert!(overview_text.contains("常用模型"), "{overview_text}");
            assert!(overview_text.contains("Fable 5.1"), "{overview_text}");
            assert!(overview_text.contains("9月14日"), "{overview_text}");
            assert!(overview_text.contains('少'), "{overview_text}");
            assert!(overview_text.contains("4 分钟"), "{overview_text}");
            assert!(model_text.contains("每日 Token"), "{model_text}");
            assert!(model_text.contains("Opus 5.5"), "{model_text}");
            assert!(model_text.contains("99.7%"), "{model_text}");
            assert_eq!(overview.range_spans.len(), 3);
            assert!(overview.range_line.is_some());
            for line in overview.lines.iter().chain(models.lines.iter()) {
                assert!(
                    line_width(line) <= width,
                    "width {width} overflow {}",
                    line_width(line)
                );
            }
        }
    }

    fn text(lines: &[Line<'static>]) -> String {
        lines
            .iter()
            .map(|line| {
                line.spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n")
    }
}
