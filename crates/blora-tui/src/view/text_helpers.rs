// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Shared display text helpers for headers, lists, and activity indicators.

use super::{SPINNER, ellipsize};
use blora_session::SessionProjection;

pub(crate) fn line_count(text: &str) -> usize {
    text.lines().count().max(1)
}

pub(crate) fn spinner(tick: u64) -> char {
    let n = SPINNER.len();
    if n == 0 {
        return '✦';
    }
    if n == 1 {
        return SPINNER[0];
    }
    let period = 2 * (n - 1);
    let t = (tick as usize) % period;
    let index = if t < n { t } else { period - t };
    SPINNER[index]
}

pub(crate) fn sanitize_title(text: &str) -> String {
    text.chars()
        .filter(|ch| *ch != '\u{1b}' && *ch != '\u{07}' && *ch != '\n' && *ch != '\r')
        .collect()
}

pub(crate) fn mode_label(mode: &str) -> String {
    let mut chars = mode.trim().chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => "Code".to_owned(),
    }
}

pub(crate) fn pretty_route_id(id: &str) -> String {
    if id.eq_ignore_ascii_case("blora")
        || id.eq_ignore_ascii_case("passport")
        || id.eq_ignore_ascii_case("bloret-passport")
    {
        return "Bloret PassPort".to_owned();
    }
    blora_catalog::find_saved(id)
        .map(|saved| saved.name)
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| id.to_owned())
}

pub(crate) fn display_model_name<'a>(model: &'a str, provider: &str) -> &'a str {
    if !model.is_empty() {
        return model;
    }
    if provider.eq_ignore_ascii_case("blora")
        || provider.eq_ignore_ascii_case("passport")
        || provider.eq_ignore_ascii_case("bloret-passport")
        || provider.eq_ignore_ascii_case("bloret passport")
    {
        "blora"
    } else {
        "—"
    }
}

#[must_use]
pub(crate) fn window_title(running: bool, tick: u64, mode: &str, label: &str) -> String {
    let mode = mode_label(mode);
    let label = ellipsize(&sanitize_title(label.trim()), 32);
    if running {
        if label.is_empty() {
            format!("{} Blora {mode}", spinner(tick))
        } else {
            format!("{} Blora {mode} · {label}", spinner(tick))
        }
    } else if label.is_empty() {
        format!("Blora {mode}")
    } else {
        format!("Blora {mode} · {label}")
    }
}

#[must_use]
pub(crate) fn title_label(
    projection: Option<&SessionProjection>,
    session_title: Option<&str>,
) -> String {
    projection
        .and_then(|projection| projection.session.as_ref())
        .and_then(|session| session.title.as_deref())
        .or(session_title)
        .map(str::trim)
        .filter(|text| !text.is_empty() && *text != "tui")
        .map(|text| ellipsize(text, 32))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::{spinner, title_label, window_title};

    #[test]
    fn untitled_session_has_no_header_title() {
        assert_eq!(title_label(None, None), "");
        assert_eq!(title_label(None, Some("   ")), "");
        assert_eq!(title_label(None, Some("已命名会话")), "已命名会话");
        assert_eq!(title_label(None, Some("tui")), "");
    }

    #[test]
    fn window_title_cycles_star_while_running() {
        assert_eq!(window_title(true, 0, "code", "问候"), "✦ Blora Code · 问候");
        assert_eq!(
            window_title(true, 19, "code", "问候"),
            "✽ Blora Code · 问候"
        );
        assert_eq!(
            window_title(true, 20, "code", "问候"),
            "✼ Blora Code · 问候"
        );
        assert_eq!(window_title(false, 0, "code", "问候"), "Blora Code · 问候");
    }

    #[test]
    fn spinner_ping_pongs_star_sequence() {
        assert_eq!(spinner(0), '✦');
        assert_eq!(spinner(1), '✧');
        assert_eq!(spinner(19), '✽');
        assert_eq!(spinner(20), '✼');
        assert_eq!(spinner(38), '✦');
        assert_eq!(spinner(39), '✧');
    }
}
