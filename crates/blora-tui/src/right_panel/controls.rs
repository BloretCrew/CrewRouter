// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Routes side-chat controls to the owning session.

use super::{Control, ControlOwner, RightPanel, SideChat, Tab};
use blora_session::SessionProjection;
use blora_types::SessionId;
use crossterm::event::{Event, KeyCode, KeyEventKind, MouseButton, MouseEventKind};
use std::path::{Path, PathBuf};

impl RightPanel {
    pub(crate) fn control_event(&self, event: &Event) -> Option<Control> {
        match event {
            Event::Mouse(mouse) if mouse.kind == MouseEventKind::Down(MouseButton::Left) => {
                self.control_hit(mouse.column, mouse.row)
            }
            Event::Key(key)
                if key.kind == KeyEventKind::Press
                    && key.code == KeyCode::BackTab
                    && self.chat_focused() =>
            {
                Some(Control::Permission)
            }
            _ => None,
        }
    }

    pub fn inherit_controls(
        &mut self,
        permission: blora_policy::PermissionMode,
        model: &str,
        provider: &str,
    ) {
        if let Some(chat) = self.chat.as_mut() {
            chat.permission.get_or_insert(permission);
            chat.route.get_or_insert_with(|| {
                (
                    if model.is_empty() {
                        std::env::var("BLORA_MODEL").unwrap_or_default()
                    } else {
                        model.to_owned()
                    },
                    if provider.is_empty() {
                        std::env::var("BLORA_PROVIDER").unwrap_or_default()
                    } else {
                        provider.to_owned()
                    },
                )
            });
        }
    }

    pub fn control_hit(&self, x: u16, y: u16) -> Option<Control> {
        if self.active != Tab::Chat || self.area.get().is_none() || self.collapsed {
            return None;
        }
        self.controls
            .borrow()
            .iter()
            .find(|(rect, _)| rect.contains((x, y).into()))
            .map(|(_, control)| *control)
    }

    pub fn control_chat(&self) -> Option<&SideChat> {
        match &self.control_owner {
            ControlOwner::Main => None,
            ControlOwner::Side(id) => self.chat.as_ref().filter(|chat| &chat.id == id),
        }
    }

    pub fn apply_permission(
        &mut self,
        mode: blora_policy::PermissionMode,
        main: &mut blora_policy::PermissionMode,
    ) {
        match &self.control_owner {
            ControlOwner::Main => *main = mode,
            ControlOwner::Side(id) => {
                if let Some(chat) = self.chat.as_mut().filter(|chat| &chat.id == id) {
                    chat.permission = Some(mode);
                }
            }
        }
    }

    pub fn cancel_guard(&self) -> super::lifecycle::CancelGuard {
        self.cancellations.guard()
    }

    pub fn question_target<'a>(
        &'a self,
        main: Option<&'a SessionProjection>,
        current: Option<&crate::question::QuestionForm>,
        session: Option<&SessionId>,
        workspace: &Path,
    ) -> (
        bool,
        Option<SessionId>,
        PathBuf,
        Option<&'a blora_session::PendingInput>,
    ) {
        let side = self
            .chat
            .as_ref()
            .and_then(|chat| chat.projection.pending_input.as_ref())
            .is_some_and(|pending| {
                current.is_some_and(|form| form.request_id == pending.request_id)
                    || main
                        .and_then(|projection| projection.pending_input.as_ref())
                        .is_none()
            });
        if side {
            let chat = self.chat.as_ref().unwrap();
            (
                true,
                Some(chat.id.clone()),
                chat.workspace.clone(),
                chat.projection.pending_input.as_ref(),
            )
        } else {
            (
                false,
                session.cloned(),
                workspace.to_path_buf(),
                main.and_then(|projection| projection.pending_input.as_ref()),
            )
        }
    }

    pub fn approvals(
        &self,
        backend: &dyn crate::approval_backend::ApprovalBackend,
        main: Option<&SessionId>,
    ) -> Vec<crate::approval_backend::ApprovalSummary> {
        let primary = main
            .and_then(|id| backend.pending_approvals(id.as_str()).ok())
            .unwrap_or_default();
        let side = self
            .chat
            .as_ref()
            .and_then(|chat| backend.pending_approvals(chat.id.as_str()).ok())
            .unwrap_or_default();
        if !side.is_empty() && (self.chat_focused() || primary.is_empty()) {
            side
        } else {
            primary
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Control, RightPanel, Tab};
    use crossterm::event::{
        Event, KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind,
    };
    use ratatui::layout::Rect;

    #[test]
    fn control_hits_are_scoped_to_visible_chat_controls() {
        let mut panel = RightPanel::default();
        let rect = Rect::new(10, 4, 3, 1);
        panel.controls.borrow_mut().push((rect, Control::Provider));
        assert_eq!(panel.control_hit(10, 4), None);

        panel.active = Tab::Chat;
        assert_eq!(panel.control_hit(10, 4), None);

        panel.area.set(Some(Rect::new(0, 0, 40, 20)));
        assert_eq!(panel.control_hit(10, 4), Some(Control::Provider));
        assert_eq!(panel.control_hit(13, 4), None);

        panel.collapsed = true;
        assert_eq!(panel.control_hit(10, 4), None);
    }

    #[test]
    fn control_event_routes_visible_clicks_and_focused_chat_backtab() {
        let mut panel = RightPanel::default();
        panel.chat = Some(super::super::SideChat::new(
            blora_types::SessionId::generate(),
            std::path::Path::new("workspace"),
        ));
        panel.active = Tab::Chat;
        panel.area.set(Some(Rect::new(0, 0, 40, 20)));
        panel
            .controls
            .borrow_mut()
            .push((Rect::new(10, 4, 3, 1), Control::Context));
        let click = Event::Mouse(MouseEvent {
            kind: MouseEventKind::Down(MouseButton::Left),
            column: 10,
            row: 4,
            modifiers: KeyModifiers::NONE,
        });
        assert_eq!(panel.control_event(&click), Some(Control::Context));

        panel.focused = true;
        assert_eq!(
            panel.control_event(&Event::Key(KeyEvent::new(
                KeyCode::BackTab,
                KeyModifiers::SHIFT,
            ))),
            Some(Control::Permission)
        );
        assert_eq!(
            panel.control_event(&Event::Key(KeyEvent::new(
                KeyCode::BackTab,
                KeyModifiers::SHIFT,
            ))),
            Some(Control::Permission)
        );
    }

    #[test]
    fn side_permission_control_targets_the_focused_chat_not_the_main_session() {
        use crate::traffic_controls::{PickerInput, SideControlDialogs, handle_permission_picker};
        use blora_policy::PermissionMode;

        let runtime =
            blora_runtime::Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let mut panel = RightPanel::default();
        let side_id = blora_types::SessionId::generate();
        panel.chat = Some(super::super::SideChat::new(
            side_id.clone(),
            std::path::Path::new("workspace"),
        ));
        panel.active = Tab::Chat;
        panel.focused = true;
        let mut stack = crate::dialogs::DialogStack::default();
        let mut permission = None;
        let mut main = PermissionMode::Ask;
        let mut side = PermissionMode::Auto;
        let event = Event::Key(KeyEvent::new(KeyCode::BackTab, KeyModifiers::SHIFT));
        assert!(
            SideControlDialogs {
                stack: &mut stack,
                provider: &mut None,
                permission: &mut permission,
                context: &mut None
            }
            .route(
                &mut panel,
                &event,
                &runtime,
                ("", ""),
                main,
                &mut side,
                false,
            )
        );
        assert_eq!(stack.top(), Some(crate::dialogs::DialogId::Permission));
        assert_eq!(panel.control_chat().map(|chat| &chat.id), Some(&side_id));
        let row = crate::view::Hit::PermissionRow(
            PermissionMode::ALL
                .iter()
                .position(|mode| *mode == PermissionMode::Plan)
                .unwrap(),
        );
        assert!(
            handle_permission_picker(
                PickerInput::Click(Some(&row)),
                &mut permission,
                &mut panel,
                &mut side,
            )
            .is_some()
        );
        assert_eq!(
            panel.control_chat().unwrap().permission(main),
            PermissionMode::Plan
        );
        assert_eq!(main, PermissionMode::Ask);
        assert_eq!(main, PermissionMode::Ask);
    }
}
