// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Mouse drag selection for read-only right-panel text.

use super::{RightPanel, Tab};
use crate::selection::Selection;
use crate::theme::Theme;
use ratatui::{Frame, layout::Rect, style::Modifier};
use unicode_width::UnicodeWidthStr;

/// One rendered cell, keyed by its absolute terminal column.
type RowCells = Vec<(u16, String)>;

/// A drag gesture and the text snapshot from the latest right-panel frame.
#[derive(Default)]
pub(super) struct State {
    tab: Option<Tab>,
    selection: Option<Selection>,
    selecting: bool,
    press: Option<(u16, u16)>,
    body: Option<Rect>,
    rows: Vec<RowCells>,
}

impl RightPanel {
    fn text_selectable(&self) -> bool {
        matches!(self.active, Tab::Info | Tab::Agents | Tab::Chat)
    }

    /// Remember a left-button press so a following drag can start a selection.
    pub(crate) fn note_text_press(&mut self, point: (u16, u16), allowed: bool) {
        let mut state = self.text_selection.borrow_mut();
        state.press = None;
        state.selecting = false;
        if !allowed || !self.text_selectable() {
            return;
        }
        let Some(body) = state.body else {
            return;
        };
        if !body.contains(point.into()) {
            return;
        }
        state.selection = None;
        state.press = Some(point);
    }

    /// Extend or start a selection. Returns whether the drag belongs to the panel.
    pub(crate) fn drag_text_selection(&mut self, point: (u16, u16)) -> bool {
        if !self.text_selectable() {
            self.text_selection.borrow_mut().press = None;
            return false;
        }
        let mut state = self.text_selection.borrow_mut();
        if state.selecting {
            if let Some(selection) = state.selection.as_mut() {
                selection.end = point;
            }
            return true;
        }
        let Some(press) = state.press else {
            return false;
        };
        if press == point {
            return true;
        }
        state.selection = Some(Selection {
            start: press,
            end: point,
        });
        state.selecting = true;
        true
    }

    /// Finish the active drag and return the selected text.
    pub(crate) fn finish_text_selection(&mut self) -> Option<String> {
        let mut state = self.text_selection.borrow_mut();
        state.press = None;
        if !state.selecting {
            return None;
        }
        state.selecting = false;
        let selection = state.selection?;
        let body = state.body?;
        selected_rows_text(&state.rows, body, selection)
    }

    /// Snapshot visible glyphs so release can copy exactly what was on screen.
    pub(super) fn capture_text_rows(&self, frame: &mut Frame<'_>, body: Rect) {
        let mut state = self.text_selection.borrow_mut();
        if state.tab != Some(self.active) {
            state.selection = None;
            state.selecting = false;
            state.press = None;
            state.tab = Some(self.active);
        }
        state.body = Some(body);
        if !self.text_selectable() {
            state.rows.clear();
            return;
        }
        let buffer = frame.buffer_mut();
        let mut rows = Vec::with_capacity(body.height as usize);
        for y in body.y..body.bottom() {
            let mut cells = Vec::new();
            let mut x = body.x;
            while x < body.right() {
                let Some(cell) = buffer.cell((x, y)) else {
                    break;
                };
                let symbol = cell.symbol();
                let width = symbol.width().max(1) as u16;
                if !symbol.is_empty() {
                    cells.push((x, symbol.to_owned()));
                }
                x = x.saturating_add(width);
            }
            rows.push(cells);
        }
        state.rows = rows;
    }

    /// Clear the snapshot when the panel has no visible body.
    pub(super) fn clear_text_area(&self) {
        let mut state = self.text_selection.borrow_mut();
        *state = State::default();
    }

    /// Paint the current selection over the rendered right-panel cells.
    pub(super) fn highlight_text_selection(
        &self,
        frame: &mut Frame<'_>,
        body: Rect,
        theme: &Theme,
    ) {
        let state = self.text_selection.borrow();
        let Some(selection) = state.selection else {
            return;
        };
        let start_row = selection.start.1.min(selection.end.1);
        let end_row = selection.start.1.max(selection.end.1);
        let buffer = frame.buffer_mut();
        for (index, cells) in state.rows.iter().enumerate() {
            let row = body.y.saturating_add(index as u16);
            if row < start_row || row > end_row || row >= body.bottom() {
                continue;
            }
            let left = if row == start_row {
                if selection.start.1 <= selection.end.1 {
                    selection.start.0
                } else {
                    selection.end.0
                }
            } else {
                body.x
            };
            let right = if row == end_row {
                if selection.start.1 <= selection.end.1 {
                    selection.end.0
                } else {
                    selection.start.0
                }
            } else {
                body.right()
            };
            for (x, symbol) in cells {
                let width = symbol.width().max(1) as u16;
                if x.saturating_add(width) <= left || *x >= right {
                    continue;
                }
                if let Some(cell) = buffer.cell_mut((*x, row)) {
                    cell.set_fg(theme.bg);
                    cell.set_bg(theme.sage);
                    cell.modifier.insert(Modifier::BOLD);
                }
            }
        }
    }
}

fn selected_rows_text(rows: &[RowCells], rect: Rect, selection: Selection) -> Option<String> {
    let start_row = selection.start.1.min(selection.end.1);
    let end_row = selection.start.1.max(selection.end.1);
    let mut out = Vec::new();
    for (index, cells) in rows.iter().enumerate() {
        let row = rect.y.saturating_add(index as u16);
        if row < start_row || row > end_row || row >= rect.bottom() {
            continue;
        }
        let left = if row == start_row {
            if selection.start.1 <= selection.end.1 {
                selection.start.0
            } else {
                selection.end.0
            }
        } else {
            rect.x
        };
        let right = if row == end_row {
            if selection.start.1 <= selection.end.1 {
                selection.end.0
            } else {
                selection.start.0
            }
        } else {
            rect.right()
        };
        let mut line = String::new();
        for (x, symbol) in cells {
            let width = symbol.width().max(1) as u16;
            if x.saturating_add(width) <= left || *x >= right {
                continue;
            }
            line.push_str(symbol);
        }
        out.push(line.trim_end().to_owned());
    }
    let text = out.join("\n").trim().to_owned();
    (!text.is_empty()).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::{
        Terminal,
        backend::TestBackend,
        widgets::{Paragraph, Widget},
    };

    fn cells(from: u16, text: &str) -> RowCells {
        text.chars()
            .enumerate()
            .map(|(index, ch)| (from + index as u16, ch.to_string()))
            .collect()
    }

    #[test]
    fn extracts_rows_with_forward_and_reverse_drag_direction() {
        let rows = vec![cells(4, "hello"), cells(4, "world")];
        let rect = Rect::new(4, 10, 10, 2);
        let forward = Selection {
            start: (5, 10),
            end: (8, 11),
        };
        let reverse = Selection {
            start: (8, 11),
            end: (5, 10),
        };
        assert_eq!(
            selected_rows_text(&rows, rect, forward).as_deref(),
            Some("ello\nworl")
        );
        assert_eq!(
            selected_rows_text(&rows, rect, reverse).as_deref(),
            Some("ello\nworl")
        );
        assert_eq!(
            selected_rows_text(
                &rows,
                rect,
                Selection {
                    start: (5, 10),
                    end: (8, 10),
                },
            )
            .as_deref(),
            Some("ell")
        );
    }

    #[test]
    fn wide_glyphs_are_copied_once_and_intersecting_edges_are_kept() {
        let rows = vec![vec![
            (4, "中".to_owned()),
            (6, "a".to_owned()),
            (7, "b".to_owned()),
        ]];
        let rect = Rect::new(4, 2, 10, 1);
        assert_eq!(
            selected_rows_text(
                &rows,
                rect,
                Selection {
                    start: (4, 2),
                    end: (7, 2),
                },
            )
            .as_deref(),
            Some("中a")
        );
        assert_eq!(
            selected_rows_text(
                &rows,
                rect,
                Selection {
                    start: (5, 2),
                    end: (7, 2),
                },
            )
            .as_deref(),
            Some("中a")
        );
    }

    #[test]
    fn panel_press_and_drag_copy_rendered_cells_and_highlight_them() {
        let theme = Theme::current();
        let mut panel = RightPanel::default();
        panel.active = Tab::Info;
        let mut terminal = Terminal::new(TestBackend::new(24, 8)).unwrap();
        let body = Rect::new(2, 2, 20, 3);
        terminal
            .draw(|frame| {
                Paragraph::new("hello world").render(Rect::new(2, 2, 20, 1), frame.buffer_mut());
                panel.capture_text_rows(frame, body);
            })
            .unwrap();

        panel.note_text_press((2, 2), true);
        assert!(panel.drag_text_selection((6, 2)));
        terminal
            .draw(|frame| {
                Paragraph::new("hello world").render(Rect::new(2, 2, 20, 1), frame.buffer_mut());
                panel.capture_text_rows(frame, body);
                panel.highlight_text_selection(frame, body, &theme);
            })
            .unwrap();

        let buffer = terminal.backend().buffer();
        assert_eq!(buffer[(3, 2)].bg, theme.sage);
        assert_eq!(panel.finish_text_selection().as_deref(), Some("hell"));
        assert_eq!(panel.finish_text_selection(), None);
    }

    #[test]
    fn terminal_and_files_tabs_never_start_a_text_drag() {
        let mut terminal = Terminal::new(TestBackend::new(20, 6)).unwrap();
        for tab in [Tab::Terminal, Tab::Files] {
            let mut panel = RightPanel::default();
            panel.active = tab;
            terminal
                .draw(|frame| {
                    Paragraph::new("text").render(Rect::new(1, 1, 10, 1), frame.buffer_mut());
                    panel.capture_text_rows(frame, Rect::new(1, 1, 10, 2));
                })
                .unwrap();
            panel.note_text_press((1, 1), true);
            assert!(!panel.drag_text_selection((3, 1)));
            assert_eq!(panel.finish_text_selection(), None);
        }
    }
}
