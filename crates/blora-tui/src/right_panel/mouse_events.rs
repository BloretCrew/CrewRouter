use super::{Action, RightPanel, Runtime, Tab};
use crossterm::event::{MouseButton, MouseEvent, MouseEventKind};
use ratatui::layout::Rect;
use std::path::Path;

impl RightPanel {
    pub(super) fn mouse_event(
        &mut self,
        mouse: &MouseEvent,
        runtime: &Runtime,
        workspace: &Path,
    ) -> bool {
        if self.file_mouse_drag_event(mouse) {
            return true;
        }
        if matches!(mouse.kind, MouseEventKind::Down(MouseButton::Left)) {
            self.editor_dragging = false;
            if self.active == Tab::Files && self.files.pending_leave.is_some() {
                let allowed = self.pending_leave_allows_mouse_action(mouse.column, mouse.row);
                if !allowed {
                    return true;
                }
            }
            if self.active == Tab::Files {
                match self.hit_action_at(mouse.column, mouse.row) {
                    Some(Action::Document(path)) => {
                        self.apply_action(Action::Document(path), runtime, workspace);
                        self.explorer_focused = false;
                        self.focused = true;
                        return true;
                    }
                    Some(Action::CloseDocument(path)) => {
                        self.apply_action(Action::CloseDocument(path), runtime, workspace);
                        return true;
                    }
                    _ => {}
                }
            }
            if self.active == Tab::Files
                && self.files.editor.is_some()
                && self
                    .editor_area
                    .get()
                    .is_some_and(|area| area.contains((mouse.column, mouse.row).into()))
            {
                self.begin_file_editor_mouse_selection(mouse);
                return true;
            }
            if self
                .chat_tool_rows()
                .iter()
                .any(|(rect, _, _)| rect.contains((mouse.column, mouse.row).into()))
            {
                self.focused = true;
                return false;
            }
            if let Some(action) = self.hit_action_at(mouse.column, mouse.row) {
                if self.active == Tab::Files
                    && self.files.pending_leave.is_some()
                    && !super::file_events::pending_leave_allows_action(Some(&action))
                {
                    return true;
                }
                if !matches!(
                    action,
                    Action::Close(_) | Action::Collapse | Action::Restore
                ) {
                    self.focused = true;
                }
                self.apply_action(action, runtime, workspace);
                return true;
            }
            if self.active == Tab::Files && self.files.pending_leave.is_some() {
                return true;
            }
            self.focused = false;
        }
        if self
            .area
            .get()
            .is_some_and(|area: Rect| area.contains((mouse.column, mouse.row).into()))
        {
            let delta = match mouse.kind {
                MouseEventKind::ScrollDown => 3isize,
                MouseEventKind::ScrollUp => -3,
                _ => return true,
            };
            if self.file_mouse_scroll_event(mouse.column, mouse.row, delta) {
                return true;
            }
            match self.active {
                Tab::Info => self.info.scroll_by(delta),
                Tab::Files => {}
                Tab::Chat => {
                    if let Some(chat) = self.chat.as_mut() {
                        chat.scroll_page(delta > 0, delta.unsigned_abs() as usize);
                    }
                }
                Tab::Terminal => self.terminal_mouse_scroll(mouse, delta),
                Tab::Agents => {}
            }
            return true;
        }
        false
    }
}
