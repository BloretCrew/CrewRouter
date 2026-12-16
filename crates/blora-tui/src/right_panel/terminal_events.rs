// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Event handling for the embedded terminal pane.

use super::{Event, KeyCode, KeyModifiers, RightPanel, layout};
use crossterm::event::MouseEvent;
use ratatui::layout::Rect;

impl RightPanel {
    pub(super) fn terminal_mouse_scroll(&mut self, mouse: &MouseEvent, delta: isize) {
        let Some(terminal) = self.terminal.as_mut() else {
            return;
        };
        let content = self.area.get().map(|area| {
            let inner = Rect::new(area.x + 1, area.y, area.width - 1, area.height);
            let body = layout::body(inner);
            Rect::new(
                body.x,
                body.y + 1,
                body.width,
                body.height.saturating_sub(1),
            )
        });
        let Some(content) = content.filter(|rect| rect.contains((mouse.column, mouse.row).into()))
        else {
            return;
        };
        if terminal.screen().mouse_protocol_mode() != vt100::MouseProtocolMode::None
            && terminal.history_offset() == 0
            && !mouse.modifiers.contains(KeyModifiers::SHIFT)
        {
            let button = if delta < 0 { 64 } else { 65 };
            let col = mouse.column - content.x + 1;
            let row = mouse.row - content.y + 1;
            match terminal.screen().mouse_protocol_encoding() {
                vt100::MouseProtocolEncoding::Sgr => {
                    let _ = terminal.input(format!("\x1b[<{button};{col};{row}M").as_bytes());
                }
                vt100::MouseProtocolEncoding::Default if col < 224 && row < 224 => {
                    let _ = terminal.input(&[
                        27,
                        b'[',
                        b'M',
                        button + 32,
                        col as u8 + 32,
                        row as u8 + 32,
                    ]);
                }
                _ => {}
            }
        } else {
            terminal.scroll_history(-delta);
        }
    }

    pub(super) fn terminal_event(&mut self, event: &Event) {
        let Some(terminal) = self.terminal.as_mut() else {
            return;
        };
        match event {
            Event::Paste(text) => {
                terminal.follow_output();
                let _ = terminal.paste(text);
            }
            Event::Key(key)
                if key.modifiers.contains(KeyModifiers::SHIFT)
                    && matches!(key.code, KeyCode::PageUp | KeyCode::PageDown) =>
            {
                let page = self
                    .area
                    .get()
                    .map(|area| area.height.saturating_sub(5) as isize)
                    .unwrap_or(10);
                terminal.scroll_history(if key.code == KeyCode::PageUp {
                    page
                } else {
                    -page
                });
            }
            Event::Key(key) if key.code == KeyCode::End && terminal.history_offset() > 0 => {
                terminal.follow_output();
            }
            Event::Key(key) => {
                terminal.follow_output();
                let _ = terminal.key(*key);
            }
            _ => {}
        }
    }
}
