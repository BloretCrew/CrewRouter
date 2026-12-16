// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! 晶液 (Liquid) chrome for the terminal.
//!
//! The BloraDesign3 Liquid skin layers a calm content *sheet* on a *glass*
//! control layer that floats over a *wallpaper*. Terminals have no blur, so the
//! glass is flattened to a solid tint, rounded corners are drawn with quadrant
//! glyphs, and the selection "droplet" is a capsule capped by half blocks.

use super::*;
use ratatui::buffer::Buffer;

/// Smallest terminal that gets the full desktop (wallpaper, topbar, window, dock).
///
/// The workspace inside the window must stay above every responsive threshold
/// (`124` columns for the right panel, `18` rows for the sidebar) so that the
/// layout decisions taken from the terminal size and from the workspace agree.
pub(crate) const DESKTOP_MIN_WIDTH: u16 = 132;
pub(crate) const DESKTOP_MIN_HEIGHT: u16 = 30;

/// Columns used by the main window's traffic lights in the title bar.
pub(crate) const TRAFFIC_WIDTH: u16 = 9;

/// Regions of the Liquid desktop.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Desktop {
    /// Floating capsules on the wallpaper (brand on the left, status on the right).
    pub topbar: Rect,
    /// The glass window, including its title bar and bottom edge.
    pub window: Rect,
    /// Title bar row of the window.
    pub chrome: Rect,
    /// Area inside the glass frame where the sidebar, sheet and panels live.
    pub workspace: Rect,
    /// Dock row under the window.
    pub dock: Rect,
}

#[must_use]
pub(crate) fn desktop(area: Rect) -> Option<Desktop> {
    if area.width < DESKTOP_MIN_WIDTH || area.height < DESKTOP_MIN_HEIGHT {
        return None;
    }
    let topbar = Rect::new(area.x + 1, area.y, area.width - 2, 1);
    let window = Rect::new(area.x + 2, area.y + 2, area.width - 4, area.height - 4);
    let chrome = Rect::new(window.x, window.y, window.width, 1);
    let workspace = Rect::new(
        window.x + 1,
        window.y + 1,
        window.width - 2,
        window.height - 2,
    );
    let dock = Rect::new(area.x, area.bottom() - 1, area.width, 1);
    Some(Desktop {
        topbar,
        window,
        chrome,
        workspace,
        dock,
    })
}

/// Area the sidebar, sheet and right panel are laid out in.
///
/// Every caller that derives panel or sidebar geometry from the terminal size
/// must go through this so the hit regions match what is painted.
#[must_use]
pub(crate) fn workspace_area(area: Rect) -> Rect {
    area
}

fn rgb(color: Color, fallback: (u8, u8, u8)) -> (u8, u8, u8) {
    match color {
        Color::Rgb(r, g, b) => (r, g, b),
        _ => fallback,
    }
}

/// Linear mix of two colors; terminal defaults are returned unchanged.
#[must_use]
pub(crate) fn mix(a: Color, b: Color, t: f64) -> Color {
    let (Color::Rgb(..), Color::Rgb(..)) = (a, b) else {
        return a;
    };
    let t = t.clamp(0.0, 1.0);
    let (ar, ag, ab) = rgb(a, (0, 0, 0));
    let (br, bg, bb) = rgb(b, (0, 0, 0));
    let lerp = |x: u8, y: u8| (f64::from(x) + (f64::from(y) - f64::from(x)) * t).round() as u8;
    Color::Rgb(lerp(ar, br), lerp(ag, bg), lerp(ab, bb))
}

/// Paint the desktop wallpaper: a soft base with two diagonal light bands,
/// echoing the Liquid skin's layered wave wallpaper.
pub(crate) fn paint_wallpaper(buf: &mut Buffer, area: Rect, theme: &Theme) {
    let area = area.intersection(buf.area);
    if area.is_empty() {
        return;
    }
    let width = f64::from(area.width.max(1));
    let height = f64::from(area.height.max(1));
    for y in area.y..area.bottom() {
        for x in area.x..area.right() {
            let u = f64::from(x - area.x) / width;
            let v = f64::from(y - area.y) / height;
            let color = if theme.painted() {
                // Two long waves sweeping from the top right to the bottom left.
                let d = u * 1.1 - v * 0.9;
                let wave = (d * 4.6 + (v * 3.1).sin() * 0.8).sin() * 0.5 + 0.5;
                let band = wave.powf(1.6);
                let glow = (-((u - 0.82).powi(2) * 3.2 + (v - 0.95).powi(2) * 5.0)).exp();
                let base = mix(theme.wallpaper, theme.wallpaper_band, band);
                mix(base, theme.wallpaper_glow, glow * 0.8)
            } else {
                Color::Reset
            };
            if let Some(cell) = buf.cell_mut((x, y)) {
                cell.reset();
                cell.set_bg(color);
                cell.set_fg(theme.text);
            }
        }
    }
}

/// Darken the wallpaper right of and below `rect`, like the window's soft shadow.
pub(crate) fn paint_shadow(buf: &mut Buffer, rect: Rect, theme: &Theme) {
    if !theme.painted() {
        return;
    }
    let right = Rect::new(rect.right(), rect.y + 1, 1, rect.height.saturating_sub(1));
    let bottom = Rect::new(rect.x + 1, rect.bottom(), rect.width, 1);
    for area in [right, bottom] {
        let area = area.intersection(buf.area);
        for y in area.y..area.bottom() {
            for x in area.x..area.right() {
                if let Some(cell) = buf.cell_mut((x, y)) {
                    cell.set_bg(mix(cell.bg, theme.shadow, 0.55));
                }
            }
        }
    }
}

/// How a glass window's top and bottom edges are drawn.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Edge {
    /// Full-height rows with quadrant corners; used by the main window, whose
    /// title bar sits on the top edge.
    Full,
    /// Half-height rows (`▄` / `▀`) for floating dialogs: the glass starts in
    /// the middle of the border cell, which reads as a softer, rounder frame.
    Half,
}

/// Fill `rect` with the glass tint and round its corners against whatever was
/// painted underneath.
pub(crate) fn paint_glass(buf: &mut Buffer, rect: Rect, edge: Edge, theme: &Theme) {
    let rect = rect.intersection(buf.area);
    if rect.is_empty() {
        return;
    }
    let backdrop =
        |buf: &Buffer, x: u16, y: u16| buf.cell((x, y)).map_or(theme.wallpaper, |cell| cell.bg);
    let top_backdrop: Vec<Color> = (rect.x..rect.right())
        .map(|x| backdrop(buf, x, rect.y))
        .collect();
    let bottom_y = rect.bottom() - 1;
    let bottom_backdrop: Vec<Color> = (rect.x..rect.right())
        .map(|x| backdrop(buf, x, bottom_y))
        .collect();
    for y in rect.y..rect.bottom() {
        for x in rect.x..rect.right() {
            if let Some(cell) = buf.cell_mut((x, y)) {
                cell.reset();
                cell.set_bg(theme.glass);
                cell.set_fg(theme.text);
            }
        }
    }
    if !theme.painted() || rect.width < 2 || rect.height < 2 {
        return;
    }
    let last = rect.width as usize - 1;
    let put = |buf: &mut Buffer, x: u16, y: u16, symbol: &str, under: Color| {
        if let Some(cell) = buf.cell_mut((x, y)) {
            cell.set_symbol(symbol);
            cell.set_fg(theme.glass);
            cell.set_bg(under);
        }
    };
    match edge {
        Edge::Full => {
            put(buf, rect.x, rect.y, "▟", top_backdrop[0]);
            put(buf, rect.right() - 1, rect.y, "▙", top_backdrop[last]);
            put(buf, rect.x, bottom_y, "▜", bottom_backdrop[0]);
            put(buf, rect.right() - 1, bottom_y, "▛", bottom_backdrop[last]);
        }
        Edge::Half => {
            for (offset, x) in (rect.x..rect.right()).enumerate() {
                let (top, bottom) = if offset == 0 {
                    ("▗", "▝")
                } else if offset == last {
                    ("▖", "▘")
                } else {
                    ("▄", "▀")
                };
                put(buf, x, rect.y, top, top_backdrop[offset]);
                put(buf, x, bottom_y, bottom, bottom_backdrop[offset]);
            }
        }
    }
}

/// Round the corners of a content sheet that sits inside a glass frame.
/// Only blank cells are touched so content is never overwritten.
pub(crate) fn round_sheet(buf: &mut Buffer, rect: Rect, theme: &Theme) {
    let rect = rect.intersection(buf.area);
    if !theme.painted() || rect.width < 4 || rect.height < 2 {
        return;
    }
    for (x, y, symbol) in [
        (rect.x, rect.y, "▘"),
        (rect.right() - 1, rect.y, "▝"),
        (rect.x, rect.bottom() - 1, "▖"),
        (rect.right() - 1, rect.bottom() - 1, "▗"),
    ] {
        if let Some(cell) = buf.cell_mut((x, y)) {
            if cell.symbol() == " " && cell.bg == theme.bg {
                cell.set_symbol(symbol);
                cell.set_fg(theme.glass);
            }
        }
    }
}

/// Replace one background color with another inside `rect`. Used to lift
/// widgets that paint with the sheet colors onto the glass layer.
pub(crate) fn recolor_bg(buf: &mut Buffer, rect: Rect, from: Color, to: Color) {
    let rect = rect.intersection(buf.area);
    for y in rect.y..rect.bottom() {
        for x in rect.x..rect.right() {
            if let Some(cell) = buf.cell_mut((x, y)) {
                if cell.bg == from {
                    cell.set_bg(to);
                }
            }
        }
    }
}

/// Paint the three window controls starting at `x`, one column apart, and
/// return their two-column hit areas. Hovering a dot reveals its symbol.
pub(crate) fn paint_traffic_lights(
    buf: &mut Buffer,
    x: u16,
    y: u16,
    pointer: Option<(u16, u16)>,
    bg: Color,
    theme: &Theme,
) -> [Rect; 3] {
    let lights = [
        ("✕", theme::TRAFFIC_RED),
        ("−", theme::TRAFFIC_YELLOW),
        ("+", theme::TRAFFIC_GREEN),
    ];
    let mut rects = [Rect::default(); 3];
    for (index, (symbol, color)) in lights.into_iter().enumerate() {
        let rect = Rect::new(x.saturating_add(index as u16 * 2), y, 2, 1);
        rects[index] = rect;
        let hovered = pointer.is_some_and(|(col, row)| contains(rect, col, row));
        let color = if theme.painted() { color } else { Color::Reset };
        let style = if hovered {
            Style::default()
                .fg(color)
                .bg(bg)
                .add_modifier(Modifier::BOLD)
        } else {
            Style::default().fg(color).bg(bg)
        };
        if buf.area.contains(Position::new(rect.x, rect.y)) {
            buf.set_string(rect.x, rect.y, if hovered { symbol } else { "●" }, style);
        }
    }
    rects
}

/// A capsule: half-block caps around `body`, so a solid run of `fill` reads
/// as a pill sitting on `outer`.
#[must_use]
pub(crate) fn capsule(
    body: Vec<Span<'static>>,
    fill: Color,
    outer: Color,
    theme: &Theme,
) -> Vec<Span<'static>> {
    if !theme.painted() {
        let mut spans = vec![Span::raw(" ")];
        spans.extend(body);
        spans.push(Span::raw(" "));
        return spans;
    }
    let cap = Style::default().fg(fill).bg(outer);
    let mut spans = vec![Span::styled("▐", cap)];
    spans.extend(body.into_iter().map(|span| {
        let style = if span.style.bg.is_none() {
            span.style.bg(fill)
        } else {
            span.style
        };
        Span::styled(span.content, style)
    }));
    spans.push(Span::styled("▌", cap));
    spans
}

/// Circular avatar used in the topbar and sidebar.
#[must_use]
pub(crate) fn avatar(label: &str, theme: &Theme) -> Span<'static> {
    let initial = label
        .trim()
        .chars()
        .next()
        .map_or_else(|| "B".to_owned(), |ch| ch.to_uppercase().collect());
    let pad = if initial.width() >= 2 { "" } else { " " };
    Span::styled(
        format!("{pad}{initial}{pad}"),
        Style::default()
            .fg(theme.on_accent)
            .bg(theme.accent)
            .add_modifier(Modifier::BOLD),
    )
}

/// Width of a span list in terminal cells.
#[must_use]
pub(crate) fn spans_width(spans: &[Span<'_>]) -> u16 {
    spans
        .iter()
        .map(|span| span.content.width())
        .sum::<usize>()
        .try_into()
        .unwrap_or(u16::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_keeps_workspace_above_responsive_thresholds() {
        assert!(desktop(Rect::new(0, 0, 131, 40)).is_none());
        assert!(desktop(Rect::new(0, 0, 140, 29)).is_none());
        let desk = desktop(Rect::new(0, 0, DESKTOP_MIN_WIDTH, DESKTOP_MIN_HEIGHT)).unwrap();
        assert!(desk.workspace.width >= 124);
        assert!(desk.workspace.height >= 18);
        assert_eq!(desk.dock.y, DESKTOP_MIN_HEIGHT - 1);
        assert!(desk.window.bottom() < desk.dock.y);
        assert_eq!(
            workspace_area(Rect::new(0, 0, 80, 24)),
            Rect::new(0, 0, 80, 24)
        );
    }

    #[test]
    fn glass_rounds_corners_against_the_backdrop() {
        let theme = Theme::of(crate::theme::Palette::Iris, true);
        let mut buf = Buffer::empty(Rect::new(0, 0, 12, 6));
        let area = buf.area;
        paint_wallpaper(&mut buf, area, &theme);
        let under = buf[(1, 1)].bg;
        paint_glass(&mut buf, Rect::new(1, 1, 8, 4), Edge::Half, &theme);
        assert_eq!(buf[(1, 1)].symbol(), "▗");
        assert_eq!(buf[(1, 1)].bg, under);
        assert_eq!(buf[(4, 1)].symbol(), "▄");
        assert_eq!(buf[(4, 2)].bg, theme.glass);
        assert_eq!(buf[(8, 4)].symbol(), "▘");
        paint_glass(&mut buf, Rect::new(1, 1, 8, 4), Edge::Full, &theme);
        assert_eq!(buf[(1, 1)].symbol(), "▟");
        assert_eq!(buf[(4, 1)].symbol(), " ");
    }

    #[test]
    fn traffic_lights_reveal_symbols_on_hover() {
        let theme = Theme::of(crate::theme::Palette::Mineral, false);
        let mut buf = Buffer::empty(Rect::new(0, 0, 10, 1));
        let rects = paint_traffic_lights(&mut buf, 1, 0, Some((3, 0)), theme.glass, &theme);
        assert_eq!(rects[0], Rect::new(1, 0, 2, 1));
        assert_eq!(buf[(1, 0)].symbol(), "●");
        assert_eq!(buf[(3, 0)].symbol(), "−");
        assert_eq!(buf[(5, 0)].symbol(), "●");
    }
}
