// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Usage activity aggregation and date-range statistics.

use super::{ModelUsage, UsageSummary};
use blora_storage::{SessionSpan, UsageActivity};
use chrono::{Duration, NaiveDate};
use std::collections::{BTreeMap, BTreeSet};

pub fn summarize(activity: &UsageActivity, range: usize, today: NaiveDate) -> UsageSummary {
    let range = range % 3;
    let range_start = match range {
        1 => today.checked_sub_signed(Duration::days(6)),
        2 => today.checked_sub_signed(Duration::days(29)),
        _ => None,
    };
    let mut input_tokens = 0u64;
    let mut output_tokens = 0u64;
    let mut cached_tokens = 0u64;
    let mut daily: BTreeMap<NaiveDate, u64> = BTreeMap::new();
    let mut grouped: BTreeMap<String, ModelUsage> = BTreeMap::new();
    let mut session_ids = BTreeSet::new();
    for sample in &activity.samples {
        if !in_range(sample.day, range_start, today) {
            continue;
        }
        session_ids.insert(sample.session_id.clone());
        input_tokens = input_tokens.saturating_add(sample.input_tokens);
        output_tokens = output_tokens.saturating_add(sample.output_tokens);
        cached_tokens = cached_tokens.saturating_add(sample.cached_tokens);
        let tokens = sample.input_tokens.saturating_add(sample.output_tokens);
        daily
            .entry(sample.day)
            .and_modify(|total| *total = total.saturating_add(tokens))
            .or_insert(tokens);
        let model = grouped
            .entry(sample.model.clone())
            .or_insert_with(|| ModelUsage {
                name: sample.model.clone(),
                input_tokens: 0,
                output_tokens: 0,
                cached_tokens: 0,
                daily: BTreeMap::new(),
            });
        model.input_tokens = model.input_tokens.saturating_add(sample.input_tokens);
        model.output_tokens = model.output_tokens.saturating_add(sample.output_tokens);
        model.cached_tokens = model.cached_tokens.saturating_add(sample.cached_tokens);
        model
            .daily
            .entry(sample.day)
            .and_modify(|total| *total = total.saturating_add(tokens))
            .or_insert(tokens);
    }
    for span in &activity.sessions {
        if in_range(span.updated_at.date_naive(), range_start, today) {
            session_ids.insert(span.id.clone());
        }
    }
    let mut models: Vec<ModelUsage> = grouped.into_values().collect();
    models.sort_by(|left, right| {
        right
            .total()
            .cmp(&left.total())
            .then_with(|| left.name.cmp(&right.name))
    });
    let active: Vec<NaiveDate> = daily
        .iter()
        .filter(|(_, tokens)| **tokens > 0)
        .map(|(day, _)| *day)
        .collect();
    let (longest_streak, current_streak) = streaks(&active, today);
    let most_active = daily
        .iter()
        .filter(|(_, tokens)| **tokens > 0)
        .max_by_key(|(_, tokens)| *tokens)
        .map(|(day, tokens)| (*day, *tokens));
    let span_days = match range_start {
        Some(start) => day_span(start, today),
        None => day_span(active.first().copied().unwrap_or(today), today),
    };
    UsageSummary {
        input_tokens,
        output_tokens,
        cached_tokens,
        sessions: session_ids.len(),
        active_days: active.len(),
        span_days,
        longest_session: longest_session(&activity.sessions, &session_ids),
        longest_streak,
        current_streak,
        most_active,
        daily,
        models,
        range,
        range_start,
        today,
    }
}

fn in_range(day: NaiveDate, start: Option<NaiveDate>, today: NaiveDate) -> bool {
    day <= today && start.is_none_or(|start| day >= start)
}

fn day_span(start: NaiveDate, end: NaiveDate) -> usize {
    let days = end
        .signed_duration_since(start)
        .num_days()
        .saturating_add(1);
    usize::try_from(days.max(1)).unwrap_or(1)
}

fn longest_session(spans: &[SessionSpan], ids: &BTreeSet<String>) -> Duration {
    spans
        .iter()
        .filter(|span| ids.contains(&span.id))
        .map(|span| span.updated_at.signed_duration_since(span.created_at))
        .filter(|duration| !duration.num_seconds().is_negative())
        .max()
        .unwrap_or(Duration::zero())
}

fn streaks(days: &[NaiveDate], today: NaiveDate) -> (usize, usize) {
    if days.is_empty() {
        return (0, 0);
    }
    let mut longest = 1usize;
    let mut run = 1usize;
    for pair in days.windows(2) {
        if pair[0].checked_add_signed(Duration::days(1)) == Some(pair[1]) {
            run += 1;
            longest = longest.max(run);
        } else if pair[1] != pair[0] {
            run = 1;
        }
    }
    let last = days[days.len() - 1];
    let yesterday = today.checked_sub_signed(Duration::days(1));
    if last != today && Some(last) != yesterday {
        return (longest, 0);
    }
    let present: BTreeSet<NaiveDate> = days.iter().copied().collect();
    let mut cursor = last;
    let mut current = 0usize;
    loop {
        if !present.contains(&cursor) {
            break;
        }
        current += 1;
        match cursor.checked_sub_signed(Duration::days(1)) {
            Some(previous) => cursor = previous,
            None => break,
        }
    }
    (longest, current)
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
    fn summary_filters_ranges_and_counts_streaks() {
        let today = day(2026, 9, 20);
        let all = summarize(&activity(), 0, today);
        assert_eq!(all.active_days, 7);
        assert_eq!(all.sessions, 2);
        assert_eq!(all.longest_streak, 3);
        assert_eq!(all.current_streak, 3);
        assert_eq!(all.most_active.unwrap().0, day(2026, 9, 14));
        assert_eq!(all.models[0].name, "Fable 5.1");
        assert_eq!(all.input_tokens, 1_316);
        assert!(all.longest_session.num_hours() >= 24 * 6);
        let week = summarize(&activity(), 1, today);
        assert_eq!(week.span_days, 7);
        assert_eq!(week.active_days, 6);
        assert_eq!(week.sessions, 1);
        assert_eq!(week.input_tokens, 1_315);
        assert_eq!(week.cached_tokens, 51);
        let month = summarize(&activity(), 2, today);
        assert_eq!(month.span_days, 30);
        assert_eq!(month.active_days, 6);
        assert!(month.models.iter().any(|model| model.name == "Opus 5.5"));
    }
}
