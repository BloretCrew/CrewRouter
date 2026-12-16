// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

impl Files {
    pub(in crate::right_panel) fn comparison_event(
        &mut self,
        event: &crossterm::event::Event,
        focused: &mut bool,
        area: Option<ratatui::layout::Rect>,
        action: Option<super::super::Action>,
    ) -> bool {
        use crossterm::event::{Event, KeyCode, KeyEventKind, MouseButton, MouseEventKind};

        if self.comparison.is_none() {
            return false;
        }
        if let Event::Mouse(mouse) = event
            && mouse.kind == MouseEventKind::Down(MouseButton::Left)
        {
            match action {
                Some(super::super::Action::CompareKeep) => {
                    self.comparison = None;
                    return true;
                }
                Some(super::super::Action::CompareReload) => {
                    self.reload_compared();
                    return true;
                }
                _ => {}
            }
        }
        match event {
            Event::Key(key)
                if *focused && matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat) =>
            {
                match key.code {
                    KeyCode::Esc => self.comparison = None,
                    KeyCode::Char('r') => self.reload_compared(),
                    KeyCode::Down | KeyCode::PageDown => {
                        let comparison = self.comparison.as_mut().unwrap();
                        comparison.scroll = (comparison.scroll
                            + if key.code == KeyCode::Down { 1 } else { 10 })
                        .min(comparison.lines.len().saturating_sub(1));
                    }
                    KeyCode::Up | KeyCode::PageUp => {
                        let comparison = self.comparison.as_mut().unwrap();
                        comparison.scroll = comparison
                            .scroll
                            .saturating_sub(if key.code == KeyCode::Up { 1 } else { 10 });
                    }
                    _ => {}
                }
                true
            }
            Event::Mouse(mouse)
                if area.is_some_and(|area| area.contains((mouse.column, mouse.row).into())) =>
            {
                if mouse.kind == MouseEventKind::Down(MouseButton::Left) {
                    *focused = true;
                }
                let comparison = self.comparison.as_mut().unwrap();
                match mouse.kind {
                    MouseEventKind::ScrollDown => {
                        comparison.scroll =
                            (comparison.scroll + 3).min(comparison.lines.len().saturating_sub(1))
                    }
                    MouseEventKind::ScrollUp => {
                        comparison.scroll = comparison.scroll.saturating_sub(3)
                    }
                    _ => {}
                }
                true
            }
            Event::Paste(_) if *focused => true,
            _ => false,
        }
    }

    pub(in crate::right_panel) fn navigate_preview(
        &mut self,
        code: crossterm::event::KeyCode,
        page: usize,
    ) {
        use crossterm::event::KeyCode;

        let page = page.max(1);
        match code {
            KeyCode::Up => self.scroll = self.scroll.saturating_sub(1),
            KeyCode::Down => {
                self.scroll = (self.scroll + 1).min(self.max_scroll.get());
            }
            KeyCode::PageUp => self.scroll = self.scroll.saturating_sub(page),
            KeyCode::PageDown => {
                self.scroll = (self.scroll + page).min(self.max_scroll.get());
            }
            KeyCode::Home => {
                self.scroll = 0;
                self.horizontal = 0;
            }
            KeyCode::End => self.scroll = self.max_scroll.get(),
            KeyCode::Left => self.horizontal = self.horizontal.saturating_sub(4),
            KeyCode::Right => {
                self.horizontal = (self.horizontal + 4).min(self.max_horizontal.get());
            }
            _ => {}
        }
    }

    pub(in crate::right_panel) fn edit_from_event(&mut self, event: &crossterm::event::Event) {
        if let Some(editor) = self.editor.as_mut() {
            let before = editor.version();
            match event {
                crossterm::event::Event::Paste(text) => editor.insert(text),
                crossterm::event::Event::Key(key) => editor.key(*key),
                _ => return,
            }
            if editor.version() != before {
                self.preview = Some(editor.text().to_owned());
            }
        }
    }

    pub(in crate::right_panel) fn reveal_cursor(&mut self, viewport: Option<Rect>) {
        let Some(editor) = self.editor.as_ref() else {
            return;
        };
        let row = editor.position().0;
        let page = viewport.map_or(10, |area| area.height as usize).max(1);
        if row < self.scroll {
            self.scroll = row;
        }
        if row >= self.scroll + page {
            self.scroll = row + 1 - page;
        }
        let column = editor.display_column(editor.cursor());
        let width = viewport.map_or(24, |area| area.width as usize).max(1);
        if column < self.horizontal {
            self.horizontal = column;
        }
        if column >= self.horizontal + width {
            self.horizontal = column + 1 - width;
        }
    }

    pub(in crate::right_panel) fn scroll_at(
        &mut self,
        delta: isize,
        editor_hit: bool,
        explorer_hit: bool,
    ) {
        if explorer_hit {
            self.move_selection(delta);
        } else if editor_hit || self.preview.is_some() {
            self.scroll = self
                .scroll
                .saturating_add_signed(delta)
                .min(self.max_scroll.get());
        } else {
            self.move_selection(delta);
        }
    }

    pub(in crate::right_panel) fn copy_selection(&self) {
        if let Some(text) = self
            .editor
            .as_ref()
            .and_then(|editor| editor.selected_text())
        {
            crate::copy_text_to_clipboard(text);
        }
    }

    pub(in crate::right_panel) fn cut_selection(&mut self) {
        if let Some(editor) = self.editor.as_mut() {
            let text = editor.cut();
            if !text.is_empty() {
                crate::copy_text_to_clipboard(&text);
                self.preview = Some(editor.text().to_owned());
            }
        }
    }

    pub(in crate::right_panel) fn paste_clipboard(&mut self) {
        if let Some(text) = crate::read_clipboard_text()
            && let Some(editor) = self.editor.as_mut()
        {
            editor.insert(&text);
            self.preview = Some(editor.text().to_owned());
        }
    }

    pub(in crate::right_panel) fn drag_editor_selection(
        &mut self,
        area: Rect,
        column: u16,
        row: u16,
    ) {
        if area.width == 0 || area.height == 0 {
            return;
        }
        if row < area.y {
            self.scroll = self.scroll.saturating_sub(1);
        }
        if row >= area.bottom() {
            self.scroll = (self.scroll + 1).min(self.max_scroll.get());
        }
        if column < area.x {
            self.horizontal = self.horizontal.saturating_sub(1);
        }
        if column >= area.right() {
            self.horizontal = (self.horizontal + 1).min(self.max_horizontal.get());
        }
        let row = row.clamp(area.y, area.bottom() - 1) - area.y;
        let column = column.clamp(area.x, area.right() - 1) - area.x;
        if let Some(editor) = self.editor.as_mut() {
            editor.move_to_display_position(
                self.scroll + row as usize,
                self.horizontal + column as usize,
            );
        }
    }
}
