// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;
use unicode_width::UnicodeWidthChar;

pub(super) fn dim_color(color: ratatui::style::Color, amount: f64) -> ratatui::style::Color {
    let amount = amount.clamp(0.0, 1.0);
    let ratatui::style::Color::Rgb(r, g, b) = color else {
        return color;
    };
    let channel = |value: u8| (f64::from(value) * (1.0 - amount)).round() as u8;
    ratatui::style::Color::Rgb(channel(r), channel(g), channel(b))
}

pub(super) fn regions(area: Rect, collapsed: bool) -> (Rect, Option<Rect>) {
    regions_with_width(area, collapsed, 36)
}

pub(super) fn mobile_area(area: Rect, drawer_open: bool) -> Option<Option<Rect>> {
    if drawer_open && regions(area, false).1.is_none() {
        Some(Some(Rect::new(
            area.right().saturating_sub(area.width),
            area.y,
            area.width,
            area.height,
        )))
    } else if area.width < 100 || area.height < 18 {
        Some(None)
    } else {
        None
    }
}

pub(super) fn regions_with_width(
    area: Rect,
    collapsed: bool,
    preferred_width: u16,
) -> (Rect, Option<Rect>) {
    if !collapsed && area.width >= 124 && area.height >= 18 {
        let width = preferred_width.clamp(24, area.width.saturating_sub(88));
        (
            Rect::new(area.x, area.y, area.width - width, area.height),
            Some(Rect::new(area.right() - width, area.y, width, area.height)),
        )
    } else {
        (area, None)
    }
}

pub(super) fn clip(text: &str, width: usize) -> String {
    let mut out = String::new();
    let mut used = 0;
    for c in text.chars() {
        let w = c.width().unwrap_or(0);
        if used + w > width {
            break;
        }
        out.push(c);
        used += w;
    }
    out
}
pub(super) fn tabs(inner: Rect, count: usize) -> Vec<Rect> {
    if count == 0 || inner.width == 0 {
        return Vec::new();
    }
    // Reserve a dedicated final cell for the collapse control. Divide the
    // remaining width evenly so no tab's close hitbox overlaps its neighbor.
    let available = inner.width.saturating_sub(2);
    let width = (available / count as u16).max(1);
    (0..count)
        .map(|i| {
            let x = inner.x.saturating_add((i as u16).saturating_mul(width));
            let right = if i + 1 == count {
                inner.right().saturating_sub(2)
            } else {
                x.saturating_add(width)
            };
            Rect::new(x, inner.y, right.saturating_sub(x), 1)
        })
        .collect()
}
pub(super) fn body(inner: Rect) -> Rect {
    Rect::new(
        inner.x,
        inner.y.saturating_add(2),
        inner.width,
        inner.height.saturating_sub(3),
    )
}
pub(super) fn hovered(rect: Rect, pointer: Option<(u16, u16)>) -> bool {
    pointer.is_some_and(|p| rect.contains(p.into()))
}

#[cfg(test)]
mod tests {
    use super::{dim_color, mobile_area};
    use ratatui::layout::Rect;
    use ratatui::style::Color;

    #[test]
    fn dims_rgb_channels_and_preserves_non_rgb_colors() {
        assert_eq!(
            dim_color(Color::Rgb(100, 50, 0), 0.5),
            Color::Rgb(50, 25, 0)
        );
        assert_eq!(dim_color(Color::Rgb(100, 50, 0), 2.0), Color::Rgb(0, 0, 0));
        assert_eq!(dim_color(Color::Red, 0.5), Color::Red);
    }

    #[test]
    fn mobile_area_only_overrides_layout_when_drawer_or_compact() {
        let compact = Rect::new(0, 0, 80, 24);
        assert_eq!(
            mobile_area(compact, true),
            Some(Some(Rect::new(0, 0, 80, 24)))
        );
        assert_eq!(mobile_area(compact, false), Some(None));
        assert_eq!(mobile_area(Rect::new(0, 0, 160, 40), true), None);
        assert_eq!(mobile_area(Rect::new(0, 0, 160, 40), false), None);
        assert_eq!(mobile_area(Rect::new(0, 0, 160, 12), false), Some(None));
    }
}
