// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Keyboard routing for the right-panel file workspace.

use super::{
    Action, DocumentPicker, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers, RightPanel, Tab,
};
use crossterm::event::{MouseButton, MouseEvent, MouseEventKind};

pub(super) fn pending_leave_allows_action(action: Option<&Action>) -> bool {
    matches!(action, Some(Action::FileConfirm(_) | Action::FileCancel))
}

impl RightPanel {
    pub(super) fn files_event(&mut self, event: &Event) -> bool {
        if let Event::Key(key) = event {
            if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('s') {
                self.files.save();
                return true;
            }
            if key.code == KeyCode::Esc {
                self.files.back();
                return true;
            }
            if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
                self.files.copy_selection();
                return true;
            }
            if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('x') {
                self.files.cut_selection();
                return true;
            }
            if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('v') {
                self.files.paste_clipboard();
                return true;
            }
            if key.code == KeyCode::Tab && key.modifiers.contains(KeyModifiers::SHIFT) {
                if let Some(editor) = self.files.editor.as_mut() {
                    editor.indent_lines(true);
                }
                return true;
            }
        }
        if self.files.editor.is_some() {
            self.files.edit_from_event(event);
            self.files.reveal_cursor(self.editor_area.get());
        } else if let Event::Key(key) = event {
            let page = self
                .area
                .get()
                .map(|area| area.height.saturating_sub(6) as usize)
                .unwrap_or(10)
                .max(1);
            let preview = self.files.preview_path.is_some();
            let delta = match key.code {
                KeyCode::Up => -1,
                KeyCode::Down => 1,
                KeyCode::PageUp => -(page as isize),
                KeyCode::PageDown => page as isize,
                _ => 0,
            };
            if preview {
                self.files.navigate_preview(key.code, page);
            } else {
                self.files.move_selection(delta);
            }
            match key.code {
                KeyCode::Home | KeyCode::End | KeyCode::Left | KeyCode::Right if !preview => {
                    self.files.navigate_explorer(key.code)
                }
                KeyCode::Char('r') => self.files.refresh(),
                KeyCode::Enter if !preview => self.files.open(self.files.selected),
                KeyCode::Backspace | KeyCode::Esc => self.files.back(),
                _ => {}
            }
        }
        true
    }

    pub(super) fn file_mouse_drag_event(&mut self, mouse: &MouseEvent) -> bool {
        if matches!(mouse.kind, MouseEventKind::Up(MouseButton::Left)) {
            self.editor_dragging = false;
        }
        if self.editor_dragging
            && matches!(mouse.kind, MouseEventKind::Drag(MouseButton::Left))
            && self.active == Tab::Files
            && self.files.pending_leave.is_none()
        {
            if let Some(area) = self.editor_area.get() {
                self.files
                    .drag_editor_selection(area, mouse.column, mouse.row);
            }
            return true;
        }
        false
    }

    pub(super) fn begin_file_editor_mouse_selection(&mut self, mouse: &MouseEvent) {
        let area = self.editor_area.get().expect("checked editor area");
        self.focused = true;
        self.explorer_focused = false;
        let row = mouse.row.saturating_sub(area.y) as usize + self.files.scroll;
        let column = mouse.column.saturating_sub(area.x) as usize + self.files.horizontal;
        let shift = mouse.modifiers.contains(KeyModifiers::SHIFT);
        let now = std::time::Instant::now();
        let clicks = if !shift
            && let Some((at, last_col, last_row, count)) = self.editor_last_click
            && now.duration_since(at) <= std::time::Duration::from_millis(400)
            && last_col == mouse.column
            && last_row == mouse.row
        {
            (count % 3) + 1
        } else {
            1
        };
        self.editor_last_click = Some((now, mouse.column, mouse.row, clicks));
        if let Some(editor) = self.files.editor.as_mut() {
            editor.begin_mouse_selection(row, column, shift);
            if clicks == 2 {
                if let Some((start, end)) = editor.word_at(editor.cursor()) {
                    editor.select(start, end);
                }
                self.editor_dragging = false;
            } else if clicks == 3 {
                let (start, end) = editor.line_bounds_at(editor.cursor());
                editor.select(start, end);
                self.editor_dragging = false;
            } else {
                self.editor_dragging = true;
            }
        }
    }

    pub(super) fn file_mouse_scroll_event(&mut self, column: u16, row: u16, delta: isize) -> bool {
        if self.active != Tab::Files {
            return false;
        }
        if self
            .explorer_area
            .get()
            .is_some_and(|area| area.contains((column, row).into()))
        {
            self.files.scroll_at(delta, false, true);
        } else if self.files.editor.is_some() {
            let editor_hit = self
                .editor_area
                .get()
                .is_some_and(|area| area.contains((column, row).into()));
            if editor_hit {
                self.files.scroll_at(delta, true, false);
            }
        } else {
            self.files.scroll_at(delta, false, false);
        }
        true
    }

    pub(super) fn file_modal_key_event(&mut self, event: &Event) -> bool {
        if self.active != Tab::Files {
            return false;
        }
        if self.files.pending_leave.is_some() {
            if let Event::Key(key) = event
                && matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat)
            {
                match key.code {
                    KeyCode::Char('s') => self.confirm_file_leave(true),
                    KeyCode::Char('d') => self.confirm_file_leave(false),
                    KeyCode::Char('c') | KeyCode::Esc => self.files.cancel_leave(),
                    _ => {}
                }
            }
            return true;
        }
        let Event::Key(key) = event else {
            return false;
        };
        if !matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat) {
            return false;
        }
        if key.code == KeyCode::F(4)
            || matches!(key.code, KeyCode::Char('f' | 'F'))
                && key
                    .modifiers
                    .contains(KeyModifiers::CONTROL | KeyModifiers::SHIFT)
        {
            self.document_picker = Some(DocumentPicker::search(&self.files));
            return true;
        }
        if key.code == KeyCode::Char('p') && key.modifiers.contains(KeyModifiers::CONTROL) {
            self.document_picker = Some(DocumentPicker::workspace(&self.files));
            return true;
        }
        false
    }

    pub(super) fn pending_leave_allows_mouse_action(&self, column: u16, row: u16) -> bool {
        pending_leave_allows_action(self.hit_action_at(column, row).as_ref())
    }

    pub(super) fn file_key_event(&mut self, key: KeyEvent) -> bool {
        if self.active != Tab::Files {
            return false;
        }
        if key.code == KeyCode::F(5) && self.files.editor.is_some() {
            self.files.compare_disk();
            return true;
        }
        if key.modifiers.contains(KeyModifiers::CONTROL) {
            if key.code == KeyCode::Char('w')
                && let Some(index) = self.files.active_document
                && let Some(document) = self.files.documents.get(index)
            {
                let path = document.path.clone();
                self.files.request_close_document(path);
                return true;
            }
            if matches!(
                key.code,
                KeyCode::Char('p' | 'g') | KeyCode::Tab | KeyCode::BackTab
            ) {
                if matches!(
                    key.code,
                    KeyCode::Char('p') | KeyCode::Tab | KeyCode::BackTab
                ) && !self.files.documents.is_empty()
                {
                    let count = self.files.documents.len();
                    let current = self.files.active_document.unwrap_or(0);
                    let next = if key.modifiers.contains(KeyModifiers::SHIFT)
                        || key.code == KeyCode::BackTab
                    {
                        (current + count - 1) % count
                    } else {
                        (current + 1) % count
                    };
                    self.files.activate_document(next);
                    return true;
                }
                if key.code == KeyCode::Char('g') && self.files.editor.is_some() {
                    self.files.editor.as_mut().unwrap().key(key);
                    return true;
                }
            }
        }
        if key.code == KeyCode::F(11) {
            self.transitions.toggle_editor(
                self.reduce_motion,
                &mut self.editor_focus,
                std::time::Instant::now(),
            );
            return true;
        }
        if key.code == KeyCode::F(6) {
            if self.explorer_area.get().is_some() {
                self.explorer_focused = !self.explorer_focused;
            } else {
                self.files.show_explorer();
            }
            return true;
        }
        if self.explorer_focused && self.explorer_area.get().is_none() {
            self.explorer_focused = false;
        }
        if self.explorer_focused {
            self.files.navigate_explorer(key.code);
            match key.code {
                KeyCode::Enter => {
                    self.explorer_focused = self.files.select_in_explorer(self.files.selected);
                }
                KeyCode::Esc => self.explorer_focused = false,
                _ => {}
            }
            return true;
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_leave_only_allows_explicit_confirmation_actions() {
        assert!(pending_leave_allows_action(Some(&Action::FileConfirm(
            true
        ))));
        assert!(pending_leave_allows_action(Some(&Action::FileConfirm(
            false
        ))));
        assert!(pending_leave_allows_action(Some(&Action::FileCancel)));
        assert!(!pending_leave_allows_action(None));
        assert!(!pending_leave_allows_action(Some(&Action::FileSave)));
        assert!(!pending_leave_allows_action(Some(&Action::Close(
            Tab::Files
        ))));
    }
}
