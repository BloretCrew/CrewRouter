// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Reversible cell-level appearance and disappearance for the TUI.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use ratatui::buffer::{Buffer, Cell};
use ratatui::layout::Rect;
use ratatui::style::{Color, Modifier};
use unicode_width::UnicodeWidthStr;

use super::layers::color_rgb;
use super::{SPINNER, Theme};

#[derive(Clone, Debug)]
struct CellTransition {
    // `None` means the old cell was a continuation half of a wide glyph.
    start: Option<Cell>,
    target: Cell,
    started: Instant,
}

/// Tracks the raw rendered surface and blends every changed cell over a
/// short transition. The raw target is retained separately because a Frame's
/// incoming buffer is the previous output of the compositor.
#[derive(Debug, Default)]
pub(crate) struct ContentAnimation {
    area: Option<Rect>,
    raw: Vec<Cell>,
    transitions: HashMap<usize, CellTransition>,
    prepared: Option<PreparedFrame>,
}

const _: () = {
    // Keep this duration close to the modal/drawer transition cadence while
    // avoiding an import cycle through dialogs during static initialization.
    let _ = Duration::from_millis(240);
};

#[derive(Debug)]
struct PreparedFrame {
    area: Rect,
    raw: Vec<Cell>,
    output: Vec<Cell>,
}

impl ContentAnimation {
    pub(crate) fn clear(&mut self) {
        self.area = None;
        self.raw.clear();
        self.transitions.clear();
        self.prepared = None;
    }

    /// Capture a frame's composited destination before modal chrome is applied.
    /// This keeps even a transparent-to-content modal transition reversible.
    pub(crate) fn prepare(&mut self, frame: &mut ratatui::Frame<'_>, now: Instant) {
        let area = frame.area();
        let content = frame.buffer_mut().content.clone();
        self.prepared = Some(PreparedFrame {
            area,
            raw: content.clone(),
            output: content,
        });
        self.advance(frame.buffer_mut(), area, now);
    }

    /// Blend a freshly rendered frame against the last raw render. A first
    /// frame establishes a baseline and is displayed immediately.
    pub(crate) fn present(&mut self, frame: &mut ratatui::Frame<'_>, now: Instant, reduce_motion: bool) {
        if reduce_motion {
            self.clear();
            return;
        }
        let prepared = self.prepared.take();
        if let Some(prepared) = prepared
            && prepared.area == frame.area()
            && prepared.raw.len() == frame.buffer_mut().content.len()
        {
            frame.buffer_mut().content = prepared.raw;
            self.advance(frame.buffer_mut(), prepared.area, now);
            frame.buffer_mut().content = prepared.output;
            return;
        }
        let area = frame.area();
        self.advance(frame.buffer_mut(), area, now);
    }

    fn advance(&mut self, buffer: &mut Buffer, area: Rect, now: Instant) {
        let cells = buffer.content.len();
        if self.area != Some(area) || self.raw.len() != cells {
            self.area = Some(area);
            self.raw = buffer.content.clone();
            self.transitions.clear();
            return;
        }
        if self.raw.len() != cells {
            return;
        }
        let next_raw = buffer.content.clone();
        for index in 0..cells {
            let old = &self.raw[index];
            let target = &next_raw[index];
            if old == target {
                continue;
            }
            if spinner_step(old, target) && !is_wide_continuation(&self.raw, index) {
                self.transitions.remove(&index);
                continue;
            }
            let old_is_continuation = is_wide_continuation(&self.raw, index);
            let start = if let Some(current) = self.transitions.get(&index) {
        // Retarget from the colour currently visible on screen. This
        // keeps a fast reversal continuous instead of jumping.
                let now_t = if now < current.started {
                    0.0
                } else {
                    (now.saturating_duration_since(current.started).as_secs_f64()
                        / crate::dialogs::TRANSITION_DURATION.as_secs_f64())
                        .clamp(0.0, 1.0)
                };
                let eased = now_t * now_t * now_t * (now_t * (now_t * 6.0 - 15.0) + 10.0);
                let mut start = current.target.clone();
                if let Some(previous) = &current.start
                    && previous.symbol() == current.target.symbol()
                    && current.target.symbol() != " "
                {
                    let theme = Theme::current();
                    start.fg = blend_color(current.target.fg, previous.fg, eased, &theme, true);
                    start.bg = blend_color(current.target.bg, previous.bg, eased, &theme, false);
                    start.modifier =
                        blend_modifiers(previous.modifier, current.target.modifier, eased);
                }
                (!old_is_continuation).then_some(start)
            } else {
                (!old_is_continuation).then(|| old.clone())
            };
            let transition = CellTransition {
                start,
                target: target.clone(),
                started: now,
            };
            self.transitions.insert(index, transition);
        }
        self.raw = next_raw;
        let reduce_theme = Theme::current();
        for (index, transition) in self.transitions.iter_mut() {
            let elapsed = now.saturating_duration_since(transition.started);
            let t = (elapsed.as_secs_f64() / crate::dialogs::TRANSITION_DURATION.as_secs_f64())
                .clamp(0.0, 1.0);
            if t >= 1.0 {
                buffer.content[*index] = transition.target.clone();
                continue;
            }
            let eased = t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
            let cell = &mut buffer.content[*index];
            let start_is_blank = transition
                .start
                .as_ref()
                .is_none_or(|start| start.symbol() == " ");
            let target_is_blank = transition.target.symbol() == " ";
            let alpha = if target_is_blank {
                1.0 - eased
            } else {
                eased
            };
            if start_is_blank || target_is_blank {
                cell.set_symbol(" ");
            } else {
                cell.set_symbol(transition.target.symbol());
            }
            let fallback = transition.target.clone();
            let start = transition.start.as_ref().unwrap_or(&fallback);
            cell.fg = blend_color(
                transition.target.fg,
                start.fg,
                if start_is_blank { 1.0 } else { alpha },
                &reduce_theme,
                true,
            );
            cell.bg = blend_color(
                transition.target.bg,
                start.bg,
                if start_is_blank { 1.0 } else { alpha },
                &reduce_theme,
                false,
            );
            cell.modifier = blend_modifiers(start.modifier, transition.target.modifier, eased);
            cell.skip = transition.target.skip;
        }
        self.transitions.retain(|_, transition| {
            now >= transition.started
                && now.saturating_duration_since(transition.started)
                    < crate::dialogs::TRANSITION_DURATION
        });
    }

    pub(crate) fn active(&self, now: Instant) -> bool {
        self.transitions.values().any(|transition| {
            now >= transition.started
                && now.saturating_duration_since(transition.started)
                    < crate::dialogs::TRANSITION_DURATION
        })
    }

    /// Assistant reveal can be driven by the transcript cache while the cell
    /// transition itself is still waiting for the next draw.
    pub(crate) fn pending_reveal(&self) -> bool {
        self.active(Instant::now())
    }
}

fn spinner_step(old: &Cell, new: &Cell) -> bool {
    if old == new {
        return true;
    }
    let old_symbol = old.symbol();
    let new_symbol = new.symbol();
    let is_spinner = |symbol: &str| {
        symbol.chars().count() == 1
            && symbol
                .chars()
                .next()
                .is_some_and(|ch| SPINNER.contains(&ch))
    };
    if is_spinner(old_symbol) && is_spinner(new_symbol) {
        return true;
    }
    false
}

fn is_wide_continuation(cells: &[Cell], index: usize) -> bool {
    let Some(cell) = cells.get(index) else {
        return false;
    };
    if cell.symbol() != " " {
        return false;
    }
    for earlier in (0..index).rev() {
        let width = UnicodeWidthStr::width(cells[earlier].symbol());
        if width <= 1 {
            return false;
        }
        return index < earlier + width;
    }
    false
}

fn blend_color(from: Color, to: Color, alpha: f64, theme: &Theme, foreground: bool) -> Color {
    if alpha <= 0.001 {
        return from;
    }
    let default = if foreground {
        if theme.text == Color::Reset {
            Color::Rgb(32, 32, 32)
        } else {
            theme.text
        }
    } else if theme.bg == Color::Reset {
        Color::Rgb(250, 250, 250)
    } else {
        theme.bg
    };
    let from_rgb = color_rgb(from, default);
    let to_rgb = color_rgb(to, default);
    let mix = |a: u8, b: u8| {
        (f64::from(a) + (f64::from(b) - f64::from(a)) * alpha).round() as u8
    };
    Color::Rgb(
        mix(from_rgb.0, to_rgb.0),
        mix(from_rgb.1, to_rgb.1),
        mix(from_rgb.2, to_rgb.2),
    )
}

fn blend_modifiers(from: Modifier, to: Modifier, alpha: f64) -> Modifier {
    let appearance = Modifier::REVERSED
        | Modifier::BOLD
        | Modifier::DIM
        | Modifier::ITALIC
        | Modifier::UNDERLINED
        | Modifier::CROSSED_OUT
        | Modifier::SLOW_BLINK
        | Modifier::RAPID_BLINK;
    if alpha >= 0.999 {
        to
    } else if alpha <= 0.001 {
        from
    } else if alpha <= 0.5 {
        from - appearance
    } else {
        (to - appearance) | (from & to & appearance)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn baseline_shows_immediately_and_background_cell_changes_reverse_cleanly() {
        let mut animation = ContentAnimation::default();
        let start = Instant::now();
        let mut buffer = Buffer::empty(Rect::new(0, 0, 4, 1));
        buffer[(0, 0)].set_symbol("a").set_fg(Color::White).set_bg(Color::Black);
        let area = buffer.area;
        animation.advance(&mut buffer, area, start);
        assert!(!animation.active(start));
        assert_eq!(buffer[(0, 0)].symbol(), "a");

        buffer[(0, 0)].set_fg(Color::Red);
        animation.advance(&mut buffer, area, start);
        let first = buffer[(0, 0)].fg;
        assert!(animation.active(start));
        animation.advance(&mut buffer, area, start + crate::dialogs::TRANSITION_DURATION / 2);
        let second = buffer[(0, 0)].fg;
        assert_ne!(first, second);
        buffer[(0, 0)].set_fg(Color::White);
        animation.advance(&mut buffer, area, start + crate::dialogs::TRANSITION_DURATION / 2);
        assert_eq!(animation.transitions.len(), 1);
        assert!(animation.transitions[&0].start.as_ref().unwrap().fg != Color::Red);
    }

    #[test]
    fn reduced_motion_resets_pending_transitions() {
        let mut animation = ContentAnimation::default();
        let start = Instant::now();
        let mut buffer = Buffer::empty(Rect::new(0, 0, 1, 1));
        let area = buffer.area;
        buffer.get_mut(0, 0).set_symbol("A");
        animation.advance(&mut buffer, area, start);
        assert_eq!(animation.raw[0].symbol(), "A", "buffer={:?}", buffer.content[0]);
        buffer.get_mut(0, 0).set_symbol("B");
        animation.advance(&mut buffer, area, start);
        assert!(animation.transitions.contains_key(&0));
        animation.present_test_frame(&mut buffer, area, start, true);
        assert!(!animation.active(start));
        assert!(animation.transitions.is_empty());
    }
}

#[cfg(test)]
impl ContentAnimation {
    fn present_test_frame(&mut self, buffer: &mut Buffer, area: Rect, now: Instant, reduce_motion: bool) {
        self.area = Some(area);
        self.raw = buffer.content.clone();
        self.present_buffer(buffer, area, now, reduce_motion);
    }

    fn present_buffer(&mut self, buffer: &mut Buffer, area: Rect, now: Instant, reduce_motion: bool) {
        if reduce_motion {
            self.clear();
            return;
        }
        self.advance(buffer, area, now);
    }
}
