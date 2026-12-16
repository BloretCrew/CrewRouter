// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use chrono::{DateTime, Utc};

pub fn format_routing_switch(
    from_provider: Option<&str>,
    to_provider: &str,
    from_model: Option<&str>,
    to_model: &str,
) -> String {
    let mut parts = Vec::new();
    match from_provider.filter(|value| !value.is_empty()) {
        Some(from) if from != to_provider => {
            parts.push(format!("供应商 {from} 从这里切换为 {to_provider}"));
        }
        None => parts.push(format!("供应商切换为 {to_provider}")),
        Some(_) => {}
    }
    match from_model.filter(|value| !value.is_empty()) {
        Some(from) if from != to_model => {
            parts.push(format!("模型 {from} 从这里切换为 {to_model}"));
        }
        None => parts.push(format!("模型切换为 {to_model}")),
        Some(_) => {}
    }
    if parts.is_empty() {
        return format!(
            "供应商 {to_provider}，模型 {to_model}。接下来的消息将使用该供应商与模型进行请求，直到再次切换。"
        );
    }
    format!(
        "{}。接下来的消息将使用新的供应商与模型进行请求，直到再次切换。",
        parts.join("，")
    )
}

#[must_use]
pub fn relative_zh(then: DateTime<Utc>, now: DateTime<Utc>) -> String {
    let secs = (now - then).num_seconds();
    let secs = if secs < 0 { 0 } else { secs };
    if secs < 10 {
        "刚刚".to_owned()
    } else if secs < 60 {
        format!("{secs} 秒前")
    } else if secs < 3600 {
        format!("{} 分钟前", secs / 60)
    } else if secs < 86_400 {
        format!("{} 小时前", secs / 3600)
    } else {
        format!("{} 天前", secs / 86_400)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;

    #[test]
    fn relative_time_handles_future_values_and_unit_boundaries() {
        let now = DateTime::from_timestamp(1_800_000_000, 0).unwrap();
        assert_eq!(relative_zh(now + Duration::seconds(1), now), "刚刚");
        assert_eq!(relative_zh(now - Duration::seconds(10), now), "10 秒前");
        assert_eq!(relative_zh(now - Duration::minutes(1), now), "1 分钟前");
        assert_eq!(relative_zh(now - Duration::hours(1), now), "1 小时前");
        assert_eq!(relative_zh(now - Duration::days(1), now), "1 天前");
    }

    #[test]
    fn routing_switch_formats_missing_changed_and_unchanged_values() {
        assert!(
            format_routing_switch(None, "provider", None, "model")
                .contains("供应商切换为 provider")
        );
        assert!(
            format_routing_switch(Some("provider"), "provider", Some("model"), "model")
                .contains("使用该供应商与模型")
        );
        assert!(
            format_routing_switch(Some("old"), "new", None, "model")
                .contains("供应商 old 从这里切换为 new")
        );
    }
}
