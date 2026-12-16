// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Dialog transitions, backdrop blending, and cached layer compositing.

use super::*;

pub fn snapshot_region(source: &ratatui::buffer::Buffer, rect: Rect) -> ratatui::buffer::Buffer {
    let mut layer = ratatui::buffer::Buffer::empty(rect.intersection(source.area));
    copy_region(source, &mut layer);
    layer
}

pub fn copy_region(source: &ratatui::buffer::Buffer, target: &mut ratatui::buffer::Buffer) {
    copy_region_offset(source, target, 0);
}

/// Copy `source` into `target` shifted vertically by `dy` rows, clipping to `target.area`.
pub fn copy_region_offset(
    source: &ratatui::buffer::Buffer,
    target: &mut ratatui::buffer::Buffer,
    dy: i16,
) {
    let src_area = source.area;
    let dst_bounds = target.area;
    for y in src_area.y..src_area.bottom() {
        let Some(dst_y) = i32::from(y)
            .checked_add(i32::from(dy))
            .and_then(|v| u16::try_from(v).ok())
        else {
            continue;
        };
        if dst_y < dst_bounds.y || dst_y >= dst_bounds.bottom() {
            continue;
        }
        let x_start = src_area.x.max(dst_bounds.x);
        let x_end = src_area.right().min(dst_bounds.right());
        for x in x_start..x_end {
            target[(x, dst_y)] = source[(x, y)].clone();
        }
    }
}

/// Paint a soft 2-column right and 1-row bottom drop shadow under `rect`, scaled by `weight`.
pub fn paint_drop_shadow(
    buffer: &mut ratatui::buffer::Buffer,
    rect: Rect,
    weight: f64,
    theme: &Theme,
) {
    let w = weight.clamp(0.0, 1.0);
    if w <= 0.05 || rect.width == 0 || rect.height == 0 {
        return;
    }
    let retain = 1.0 - 0.36 * w;
    let right_shadow = Rect::new(
        rect.right(),
        rect.y.saturating_add(1),
        2,
        rect.height.saturating_sub(1),
    )
    .intersection(buffer.area);
    let bottom_shadow =
        Rect::new(rect.x.saturating_add(2), rect.bottom(), rect.width, 1).intersection(buffer.area);
    let shade = |buf: &mut ratatui::buffer::Buffer, area: Rect| {
        for y in area.y..area.bottom() {
            for x in area.x..area.right() {
                let Some(cell) = buf.cell_mut((x, y)) else {
                    continue;
                };
                let default_bg = if theme.bg == Color::Reset {
                    Color::Rgb(24, 24, 28)
                } else {
                    theme.bg
                };
                let bg = color_rgb(cell.bg, default_bg);
                let darken = |c: u8| (f64::from(c) * (0.62 + 0.38 * retain)).round() as u8;
                cell.bg = Color::Rgb(darken(bg.0), darken(bg.1), darken(bg.2));
            }
        }
        blend_region(buf, area, retain, theme);
    };
    if !right_shadow.is_empty() {
        shade(buffer, right_shadow);
    }
    if !bottom_shadow.is_empty() {
        shade(buffer, bottom_shadow);
    }
}

pub fn retheme_layer(buffer: &mut ratatui::buffer::Buffer, old: Theme, new: Theme) {
    let before = old.colors();
    let after = new.colors();
    for cell in &mut buffer.content {
        if let Some(i) = before.iter().position(|color| *color == cell.fg) {
            cell.fg = after[i];
        }
        if let Some(i) = before.iter().position(|color| *color == cell.bg) {
            cell.bg = after[i];
        }
    }
}

pub fn color_rgb(color: Color, fallback: Color) -> (u8, u8, u8) {
    match color {
        Color::Rgb(r, g, b) => (r, g, b),
        Color::Reset => {
            if fallback == Color::Reset {
                (128, 128, 128)
            } else {
                color_rgb(fallback, Color::Reset)
            }
        }
        Color::Indexed(index) if index >= 232 => {
            let value = 8 + (index - 232) * 10;
            (value, value, value)
        }
        Color::Indexed(index) if index >= 16 => {
            let index = index - 16;
            let channel = |n: u8| if n == 0 { 0 } else { 55 + n * 40 };
            (
                channel(index / 36),
                channel(index / 6 % 6),
                channel(index % 6),
            )
        }
        _ => {
            let index = match color {
                Color::Black => 0,
                Color::Red => 1,
                Color::Green => 2,
                Color::Yellow => 3,
                Color::Blue => 4,
                Color::Magenta => 5,
                Color::Cyan => 6,
                Color::Gray => 7,
                Color::DarkGray => 8,
                Color::LightRed => 9,
                Color::LightGreen => 10,
                Color::LightYellow => 11,
                Color::LightBlue => 12,
                Color::LightMagenta => 13,
                Color::LightCyan => 14,
                Color::White => 15,
                Color::Indexed(n) => usize::from(n),
                _ => unreachable!(),
            };
            const ANSI: [(u8, u8, u8); 16] = [
                (0, 0, 0),
                (128, 0, 0),
                (0, 128, 0),
                (128, 128, 0),
                (0, 0, 128),
                (128, 0, 128),
                (0, 128, 128),
                (192, 192, 192),
                (128, 128, 128),
                (255, 0, 0),
                (0, 255, 0),
                (255, 255, 0),
                (0, 0, 255),
                (255, 0, 255),
                (0, 255, 255),
                (255, 255, 255),
            ];
            ANSI[index]
        }
    }
}

pub fn ease_backdrop_weight(weight: f64) -> f64 {
    let t = weight.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

pub fn dialog_backdrop_retain(depth: f64) -> f64 {
    0.72_f64.powf(depth.max(0.0)).max(0.35)
}

pub fn dim_region(buffer: &mut ratatui::buffer::Buffer, area: Rect, depth: f64, theme: &Theme) {
    if depth <= 0.0 {
        return;
    }
    // Compute from the freshly rendered layer to keep redraws and closing reversible.
    blend_region(buffer, area, dialog_backdrop_retain(depth), theme);
}

pub fn blend_region(buffer: &mut ratatui::buffer::Buffer, area: Rect, retain: f64, theme: &Theme) {
    if retain == 1.0 {
        return;
    }
    for y in area.y..area.bottom() {
        for x in area.x..area.right() {
            let Some(cell) = buffer.cell_mut((x, y)) else {
                continue;
            };
            if cell.modifier.contains(Modifier::REVERSED) {
                let fg = cell.fg;
                cell.fg = cell.bg;
                cell.bg = fg;
                cell.modifier.remove(Modifier::REVERSED);
            }
            let default_fg = if theme.text == Color::Reset {
                Color::Rgb(32, 32, 32)
            } else {
                theme.text
            };
            let default_bg = if theme.bg == Color::Reset {
                Color::Rgb(250, 250, 250)
            } else {
                theme.bg
            };
            let fg = color_rgb(cell.fg, default_fg);
            let bg = color_rgb(cell.bg, default_bg);
            let blend = |f: u8, b: u8| {
                (f64::from(b) + (f64::from(f) - f64::from(b)) * retain).round() as u8
            };
            cell.fg = Color::Rgb(blend(fg.0, bg.0), blend(fg.1, bg.1), blend(fg.2, bg.2));
            cell.modifier.remove(
                Modifier::BOLD | Modifier::DIM | Modifier::SLOW_BLINK | Modifier::RAPID_BLINK,
            );
        }
    }
}

/// Composite `source` over `target` with opacity `alpha` (`0.0` = transparent, `1.0` = opaque).
pub fn composite_fade(
    source: &ratatui::buffer::Buffer,
    target: &mut ratatui::buffer::Buffer,
    alpha: f64,
    theme: &Theme,
) {
    let alpha = alpha.clamp(0.0, 1.0);
    if alpha <= 0.01 {
        return;
    }
    if alpha >= 0.999 {
        copy_region(source, target);
        return;
    }
    let default_fg = if theme.text == Color::Reset {
        Color::Rgb(32, 32, 32)
    } else {
        theme.text
    };
    let default_bg = if theme.bg == Color::Reset {
        Color::Rgb(250, 250, 250)
    } else {
        theme.bg
    };
    let lerp = |a: (u8, u8, u8), b: (u8, u8, u8), t: f64| -> Color {
        let mix = |x: u8, y: u8| (f64::from(x) + (f64::from(y) - f64::from(x)) * t).round() as u8;
        Color::Rgb(mix(a.0, b.0), mix(a.1, b.1), mix(a.2, b.2))
    };
    let normalize = |cell: &ratatui::buffer::Cell| {
        let (fg, bg) = if cell.modifier.contains(Modifier::REVERSED) {
            (cell.bg, cell.fg)
        } else {
            (cell.fg, cell.bg)
        };
        (color_rgb(fg, default_fg), color_rgb(bg, default_bg))
    };
    let overlap = source.area.intersection(target.area);
    for y in overlap.y..overlap.bottom() {
        for x in overlap.x..overlap.right() {
            let src = &source[(x, y)];
            let (src_fg, src_bg) = normalize(src);
            let dst = &mut target[(x, y)];
            let (dst_fg, dst_bg) = normalize(dst);
            let out_bg = lerp(dst_bg, src_bg, alpha);
            let out_bg_rgb = color_rgb(out_bg, default_bg);
            if src.symbol() == " " {
                if dst.symbol() != " " && alpha < 0.85 {
                    dst.fg = lerp(out_bg_rgb, dst_fg, 1.0 - alpha);
                    dst.bg = out_bg;
                    dst.modifier.remove(Modifier::REVERSED | Modifier::BOLD);
                } else {
                    *dst = src.clone();
                    dst.bg = out_bg;
                    dst.modifier.remove(Modifier::REVERSED);
                }
            } else if alpha < 0.12 {
                dst.fg = lerp(out_bg_rgb, dst_fg, 1.0 - alpha);
                dst.bg = out_bg;
                dst.modifier.remove(Modifier::REVERSED | Modifier::BOLD);
            } else {
                *dst = src.clone();
                dst.bg = out_bg;
                dst.fg = lerp(out_bg_rgb, src_fg, alpha);
                dst.modifier.remove(Modifier::REVERSED);
                if alpha < 0.5 {
                    dst.modifier.remove(Modifier::BOLD);
                }
            }
        }
    }
}
