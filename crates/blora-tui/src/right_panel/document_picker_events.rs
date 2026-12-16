// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Event routing owned by the workspace document picker overlay.

use super::{Action, Event, KeyCode, KeyEventKind, MouseButton, MouseEventKind, RightPanel, Tab};

impl RightPanel {
    pub(super) fn document_picker_events(&mut self, event: &Event) -> bool {
        if self.active != Tab::Files || self.document_picker.is_none() || !self.focused {
            return false;
        }
        if let Event::Mouse(mouse) = event
            && self
                .area
                .get()
                .is_some_and(|area| area.contains((mouse.column, mouse.row).into()))
        {
            if matches!(
                mouse.kind,
                MouseEventKind::ScrollUp | MouseEventKind::ScrollDown
            ) {
                let picker = self.document_picker.as_mut().unwrap();
                picker.scroll_selection(
                    &self.files,
                    if mouse.kind == MouseEventKind::ScrollUp {
                        -3
                    } else {
                        3
                    },
                );
            }
            if mouse.kind == MouseEventKind::Down(MouseButton::Left) {
                match self.hit_action_at(mouse.column, mouse.row) {
                    Some(Action::SearchOption(option)) => {
                        self.document_picker
                            .as_mut()
                            .unwrap()
                            .toggle_option_at(option);
                        return true;
                    }
                    Some(Action::PickDocument(index)) => {
                        self.open_picked_document(index);
                        self.document_picker = None;
                        self.explorer_focused = false;
                    }
                    _ => {}
                }
            }
            return true;
        }
        if let Event::Key(key) = event {
            if !matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat) {
                return true;
            }
            let enter_select = key.code == KeyCode::Enter
                && self
                    .document_picker
                    .as_ref()
                    .is_some_and(|picker| !picker.content_mode || picker.searched);
            let selected = self.document_picker.as_ref().and_then(|picker| {
                enter_select
                    .then(|| picker.matches(&self.files).get(picker.selected).copied())
                    .flatten()
            });
            self.document_picker
                .as_mut()
                .unwrap()
                .handle_key(&self.files, *key);
            if key.code == KeyCode::Esc {
                self.document_picker = None;
            } else if let Some(index) = selected {
                self.open_picked_document(index);
                self.document_picker = None;
                self.explorer_focused = false;
            }
            return true;
        }
        if let Event::Paste(text) = event {
            self.document_picker
                .as_mut()
                .unwrap()
                .edit_query(KeyCode::Null, Some(text));
            return true;
        }
        false
    }
}
