// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Liquid desktop furniture around the main window: topbar capsules, the
//! window's traffic lights and the dock.

use super::liquid::{self, Desktop};
use super::*;

/// Header area inside the window title bar, right of the traffic lights.
pub(super) fn header_rect(desk: Desktop) -> Rect {
    let chrome = desk.chrome;
    Rect::new(
        chrome.x + liquid::TRAFFIC_WIDTH,
        chrome.y,
        chrome.width.saturating_sub(liquid::TRAFFIC_WIDTH + 1),
        1,
    )
}

/// Traffic lights of the main window. Red quits (like the `Ctrl+C` hint),
/// yellow tucks the sidebar away and green shows or hides the right panel.
pub(super) fn render_window_controls(
    frame: &mut Frame<'_>,
    desk: Desktop,
    model: &FrameModel<'_>,
    theme: &Theme,
    hits: &mut HitMap,
) {
    let pointer = if model.dialog_stack.is_empty() {
        model.pointer
    } else {
        None
    };
    let [close, minimize, zoom] = liquid::paint_traffic_lights(
        frame.buffer_mut(),
        desk.chrome.x + 2,
        desk.chrome.y,
        pointer,
        theme.glass,
        theme,
    );
    hits.hints.push((close, HintAction::Quit));
    hits.sidebar_rows.push((minimize, Hit::SidebarToggle));
    if let Some(panel) = model.right_panel {
        panel.push_window_toggle(zoom);
    }
}

/// Two floating capsules on the wallpaper: brand on the left,
/// activity · account on the right.
pub(super) fn render_topbar(
    frame: &mut Frame<'_>,
    area: Rect,
    model: &FrameModel<'_>,
    theme: &Theme,
) {
    let glass = theme.glass;
    let wallpaper_at = |frame: &mut Frame<'_>, x: u16| {
        frame
            .buffer_mut()
            .cell((x, area.y))
            .map_or(theme.wallpaper, |cell| cell.bg)
    };
    let logo = if model.running {
        format!(" {} ", spinner(model.tick))
    } else {
        " B ".to_owned()
    };
    let left_body = vec![
        Span::styled(
            logo,
            Style::default()
                .fg(theme.on_accent)
                .bg(theme.accent)
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled(
            " Blora ",
            theme.on_glass().add_modifier(Modifier::BOLD),
        ),
    ];
    let left = liquid::capsule(left_body, glass, wallpaper_at(frame, area.x), theme);
    let left_width = liquid::spans_width(&left);
    frame.render_widget(
        Paragraph::new(Line::from(left)),
        Rect::new(area.x, area.y, left_width.min(area.width), 1),
    );

    let activity = if model.running {
        Span::styled(
            format!("{} 运行中 ", spinner(model.tick)),
            theme.fg(theme.sage).bg(glass).add_modifier(Modifier::BOLD),
        )
    } else {
        Span::styled("● 就绪 ", theme.fg(theme.text_dim).bg(glass))
    };
    let user = if model.user_label.trim().is_empty() || model.user_label == "you" {
        "访"
    } else {
        model.user_label
    };
    let right_body = vec![
        Span::styled(" ", theme.on_glass()),
        activity,
        liquid::avatar(user, theme),
    ];
    let right_width = liquid::spans_width(&right_body) + 2;
    if right_width + left_width + 2 <= area.width {
        let x = area.right() - right_width;
        let right = liquid::capsule(right_body, glass, wallpaper_at(frame, x), theme);
        frame.render_widget(
            Paragraph::new(Line::from(right)),
            Rect::new(x, area.y, right_width, 1),
        );
    }
}

/// The dock: one centered glass capsule holding the keyboard hints.
pub(super) fn render_dock(
    frame: &mut Frame<'_>,
    area: Rect,
    model: &FrameModel<'_>,
    theme: &Theme,
    hits: &mut HitMap,
) {
    let entries = hint_entries(model, false);
    if entries.is_empty() || area.is_empty() {
        return;
    }
    let gap = 3u16;
    let total: u16 = entries
        .iter()
        .map(|(text, _)| text.width() as u16)
        .sum::<u16>()
        + gap * (entries.len() as u16 - 1)
        + 4;
    if total + 2 > area.width {
        return;
    }
    let start = area.x + (area.width - total) / 2;
    let outer = frame
        .buffer_mut()
        .cell((start, area.y))
        .map_or(theme.wallpaper, |cell| cell.bg);
    let mut body = vec![Span::styled(" ", theme.on_glass())];
    let mut x = start + 2;
    for (index, (text, action)) in entries.into_iter().enumerate() {
        if index > 0 {
            body.push(Span::styled(" ".repeat(gap as usize), theme.on_glass()));
            x += gap;
        }
        let rect = Rect::new(x, area.y, text.width() as u16, 1);
        let hovered = model
            .pointer
            .is_some_and(|(col, row)| contains(rect, col, row));
        let (key, label) = text.split_once(' ').unwrap_or(("", text.as_str()));
        let label_bg = if hovered {
            theme.glass_select
        } else {
            theme.glass
        };
        if !key.is_empty() {
            body.push(Span::styled(
                key.to_owned(),
                theme
                    .fg(theme.text)
                    .bg(theme.glass_select)
                    .add_modifier(Modifier::BOLD),
            ));
            body.push(Span::styled(" ", theme.fg(theme.text).bg(label_bg)));
        }
        body.push(Span::styled(
            label.to_owned(),
            if hovered {
                theme.fg(theme.text).bg(label_bg)
            } else {
                theme.fg(theme.text_dim).bg(label_bg)
            },
        ));
        hits.hints.push((rect, action));
        x += rect.width;
    }
    body.push(Span::styled(" ", theme.on_glass()));
    let spans = liquid::capsule(body, theme.glass, outer, theme);
    frame.render_widget(
        Paragraph::new(Line::from(spans)),
        Rect::new(start, area.y, total, 1),
    );
}
