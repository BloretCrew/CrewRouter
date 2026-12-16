// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Localized labels and compact numeric formatting for usage statistics.

use chrono::{Datelike, Duration, NaiveDate};

use crate::i18n;

pub(super) fn days_label(days: usize) -> String {
    i18n::tr("context.days", "{n} 天").replace("{n}", &days.to_string())
}

pub(super) fn display_model(name: &str) -> String {
    if name.is_empty() {
        i18n::tr("context.unknown_model", "未知模型")
    } else {
        name.to_owned()
    }
}

pub(super) fn format_day(date: NaiveDate) -> String {
    if locale_en() {
        let index = usize::try_from(date.month()).unwrap_or(1).saturating_sub(1);
        format!("{} {}", months()[index.min(11)], date.day())
    } else {
        format!("{}月{}日", date.month(), date.day())
    }
}

pub(super) fn month_label(month: u32) -> String {
    if locale_en() {
        let index = usize::try_from(month).unwrap_or(1).saturating_sub(1);
        months()[index.min(11)].to_owned()
    } else {
        format!("{month}月")
    }
}

fn months() -> [&'static str; 12] {
    [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ]
}

pub(super) fn format_duration(duration: Duration) -> String {
    let seconds = duration.num_seconds().max(0);
    let days = seconds / 86_400;
    let hours = (seconds % 86_400) / 3_600;
    let mins = (seconds % 3_600) / 60;
    if locale_en() {
        if days > 0 {
            format!("{days}d {hours}h {mins}m")
        } else if hours > 0 {
            format!("{hours}h {mins}m")
        } else {
            format!("{mins}m")
        }
    } else if days > 0 {
        format!("{days}天 {hours}小时 {mins}分")
    } else if hours > 0 {
        format!("{hours}小时 {mins}分")
    } else {
        format!("{mins}分")
    }
}

pub(super) fn format_tokens(value: u64) -> String {
    if value < 1_000 {
        value.to_string()
    } else if value < 10_000 {
        format!("{:.1}K", value as f64 / 1_000.0)
    } else if value < 1_000_000 {
        format!("{}K", value / 1_000)
    } else if value < 10_000_000 {
        format!("{:.1}M", value as f64 / 1_000_000.0)
    } else if value < 1_000_000_000 {
        format!("{}M", value / 1_000_000)
    } else {
        format!("{:.1}B", value as f64 / 1_000_000_000.0)
    }
}

fn locale_en() -> bool {
    let locale = i18n::locale();
    locale.eq_ignore_ascii_case("en") || locale.starts_with("en-") || locale.starts_with("en_")
}

pub(super) fn weekday(row: usize) -> &'static str {
    if locale_en() {
        match row {
            0 => "Mon",
            2 => "Wed",
            4 => "Fri",
            _ => "",
        }
    } else {
        match row {
            0 => "一",
            2 => "三",
            4 => "五",
            _ => "",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{display_model, format_tokens, month_label};

    #[test]
    fn compact_token_units_keep_thresholds_and_precision() {
        assert_eq!(format_tokens(999), "999");
        assert_eq!(format_tokens(1_000), "1.0K");
        assert_eq!(format_tokens(9_999), "10.0K");
        assert_eq!(format_tokens(10_000), "10K");
        assert_eq!(format_tokens(1_000_000), "1.0M");
        assert_eq!(format_tokens(1_000_000_000), "1.0B");
    }

    #[test]
    fn empty_model_uses_localized_fallback() {
        assert!(!display_model("").is_empty());
        assert_eq!(display_model("example-model"), "example-model");
    }

    #[test]
    fn month_values_remain_in_valid_display_range() {
        assert!(!month_label(1).is_empty());
        assert!(!month_label(12).is_empty());
        assert!(!month_label(0).is_empty());
    }
}
