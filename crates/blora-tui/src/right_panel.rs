// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Independent right-hand tools and their project/session ownership.

mod action;
mod agents;
mod animation;
mod chat;
mod controls;
mod daemon_chat;
mod daemon_files;
mod document_picker;
mod document_picker_events;
mod draw;
mod editor;
mod events;
mod file_events;
mod files;
mod format;
#[cfg(test)]
use format::format_tokens;
mod info;
mod layout;
mod lifecycle;
mod mouse_events;
mod panel_selection;
mod quick_open;
use document_picker::DocumentPicker;
mod tabs;
mod terminal;
mod terminal_events;
pub use action::Tab;
pub(crate) use action::{Action, Control, ControlOwner, DaemonFileAction, VisibilityAction};
pub(crate) use agents::AgentControl;
use files::*;

use crate::{i18n, theme::Theme, view::FrameModel};
use blora_runtime::{CancelToken, RunOptions, Runtime};
use blora_session::SessionProjection;
#[cfg(test)]
use blora_session::TranscriptItem;
use blora_storage::CreateSession;
use blora_types::{Mode, SessionId};
use crossterm::event::{
    Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseButton, MouseEventKind,
};
use ratatui::{
    Frame,
    layout::Rect,
    widgets::{Block, Paragraph},
};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::mpsc::{self, Receiver, Sender},
    thread,
};

pub struct SideChat {
    pub id: SessionId,
    pub workspace: PathBuf,
    pub projection: SessionProjection,
    pub cancel: CancelToken,
    pub running: bool,
    draft: String,
    cursor: usize,
    mentions: crate::session_mentions::SessionMentions,
    paste_preview: Option<String>,
    history: crate::conversation::InputHistory,
    slash_selected: usize,
    slash_notice: Option<String>,
    slash_dismissed: bool,
    rendered: std::cell::Cell<usize>,
    max_scroll: std::cell::Cell<usize>,
    unread: std::cell::Cell<usize>,
    queue: VecDeque<String>,
    scroll: std::cell::Cell<usize>,
    pub status: String,
    route: Option<(String, String)>,
    permission: Option<blora_policy::PermissionMode>,
    cache: std::cell::RefCell<crate::view::TranscriptCache>,
    tool_rows: std::cell::RefCell<Vec<(Rect, Vec<usize>)>>,
}
pub struct RightPanel {
    pub control_owner: ControlOwner,
    controls: std::cell::RefCell<Vec<(Rect, Control)>>,
    tabs: Vec<Tab>,
    active: Tab,
    pub focused: bool,
    collapsed: bool,
    preferred_width: u16,
    area: std::cell::Cell<Option<Rect>>,
    mobile_drawer: std::cell::Cell<bool>,
    agents_drawer_requested: bool,
    hits: std::cell::RefCell<Vec<(Rect, Action)>>,
    text_selection: std::cell::RefCell<panel_selection::State>,
    files: Files,
    transitions: animation::TransitionState,
    document_picker: Option<DocumentPicker>,
    workspace_state: files::WorkspaceState,
    pub chat: Option<SideChat>,
    terminal: Option<crate::right_terminal::TerminalPane>,
    terminal_error: String,
    agents: agents::State,
    info: info::State,
    chat_error: String,
    terminal_workspace: PathBuf,
    editor_area: std::cell::Cell<Option<Rect>>,
    editor_dragging: bool,
    editor_last_click: Option<(std::time::Instant, u16, u16, u8)>,
    explorer_focused: bool,
    explorer_area: std::cell::Cell<Option<Rect>>,
    pub editor_focus: bool,
    pub reduce_motion: bool,
    done_tx: Sender<(SessionId, String)>,
    done_rx: Receiver<(SessionId, String)>,
    cancellations: lifecycle::CancellationRegistry,
    daemon_chat_request: Option<String>,
    daemon_chat_synced: Option<std::time::Instant>,
    redraw_requested: std::cell::Cell<bool>,
}
impl Default for RightPanel {
    fn default() -> Self {
        let (done_tx, done_rx) = mpsc::channel();
        Self {
            control_owner: ControlOwner::Main,
            controls: Default::default(),
            tabs: vec![Tab::Info],
            active: Tab::Info,
            focused: false,
            collapsed: false,
            preferred_width: 36,
            area: None.into(),
            mobile_drawer: false.into(),
            agents_drawer_requested: false,
            hits: std::cell::RefCell::new(vec![]),
            text_selection: std::cell::RefCell::new(panel_selection::State::default()),
            files: Files::new(),
            transitions: animation::TransitionState::default(),
            document_picker: None,
            workspace_state: Default::default(),
            chat: None,
            terminal: None,
            terminal_error: String::new(),
            agents: agents::State::default(),
            info: info::State::default(),
            chat_error: String::new(),
            terminal_workspace: PathBuf::new(),
            editor_area: std::cell::Cell::new(None),
            editor_dragging: false,
            editor_last_click: None,
            explorer_focused: false,
            explorer_area: None.into(),
            editor_focus: false,
            reduce_motion: false,
            done_tx,
            done_rx,
            cancellations: lifecycle::CancellationRegistry::default(),
            daemon_chat_request: None,
            daemon_chat_synced: None,
            redraw_requested: false.into(),
        }
    }
}
impl RightPanel {
    pub(crate) fn agents_focused(&self) -> bool {
        self.focused && self.active == Tab::Agents
    }

    pub(crate) fn agents_capture_active(&self) -> bool {
        self.agents.input.is_some() || self.agents.confirmation.is_some()
    }

    pub(crate) fn agent_items<'a>(
        &self,
        projection: Option<&'a SessionProjection>,
    ) -> &'a [blora_session::SubagentView] {
        projection
            .map(|projection| projection.subagents.as_slice())
            .unwrap_or_default()
    }

    pub(crate) fn regions(&self, area: Rect) -> (Rect, Option<Rect>) {
        layout::regions_with_width(area, self.collapsed, self.preferred_width)
    }
    pub(crate) fn resize(&mut self, terminal: Rect, column: u16) {
        self.preferred_width = terminal
            .right()
            .saturating_sub(column)
            .clamp(24, terminal.width.saturating_sub(88).max(24));
    }
    pub(crate) fn resize_hit(&self, column: u16, row: u16) -> bool {
        !self.mobile_drawer.get()
            && !self.editor_focus
            && !self.collapsed
            && self
                .area
                .get()
                .is_some_and(|area| column == area.x && row >= area.y && row < area.bottom())
    }
    pub(crate) fn motion_active(&self, now: std::time::Instant) -> bool {
        !self.reduce_motion
            && (self.transitions.editor_started().is_some_and(|start| {
                now.saturating_duration_since(start) < animation::EDITOR_TRANSITION_DURATION
            }) || self.transitions.page_started().is_some_and(|start| {
                now.saturating_duration_since(start) < animation::PAGE_TRANSITION_DURATION
            }))
    }
    pub(crate) fn take_redraw_request(&self) -> bool {
        self.redraw_requested.replace(false)
    }
    fn editor_motion_value(&self, now: std::time::Instant) -> f64 {
        self.transitions
            .editor_value(self.reduce_motion, self.editor_focus, now)
    }
    pub(crate) fn set_mobile_area(&self, area: Option<Rect>) {
        if area.is_some() || self.mobile_drawer.get() {
            self.area.set(area);
        }
        self.mobile_drawer.set(area.is_some());
    }
    pub(crate) fn mobile_hits(&self) -> Vec<(Rect, Action)> {
        self.hits.borrow().clone()
    }
    pub(crate) fn sync_mobile_area(&mut self, terminal: Rect, drawer_open: bool) {
        match layout::mobile_area(terminal, drawer_open) {
            Some(Some(area)) => self.area.set(Some(area)),
            Some(None) => {
                self.area.set(None);
                self.focused = false;
            }
            None => {}
        }
    }
    pub(crate) fn sync_mentions(&mut self, sessions: &[blora_storage::SessionSummary]) {
        if let Some(chat) = self.chat.as_mut() {
            chat.sync_mentions(sessions);
        }
    }
    pub(crate) fn mention_event(&mut self, event: &Event) -> bool {
        if self.active != Tab::Chat || self.collapsed || self.area.get().is_none() {
            return false;
        }
        if !self.focused && !matches!(event, Event::Mouse(_)) {
            return false;
        }
        if let Some(chat) = self.chat.as_mut()
            && chat.mention_event(event)
        {
            self.focused = true;
            return true;
        }
        false
    }
    pub fn chat_focused(&self) -> bool {
        self.focused && self.active == Tab::Chat
    }
    pub fn chat_tool_rows(&self) -> Vec<(Rect, SessionId, Vec<usize>)> {
        if self.active != Tab::Chat || self.collapsed || self.area.get().is_none() {
            return Vec::new();
        }
        self.chat
            .as_ref()
            .map(|chat| {
                chat.tool_rows
                    .borrow()
                    .iter()
                    .map(|(rect, indices)| (*rect, chat.id.clone(), indices.clone()))
                    .collect()
            })
            .unwrap_or_default()
    }
    pub fn draft_empty(&self) -> bool {
        self.chat.as_ref().is_none_or(|chat| chat.draft.is_empty())
    }
    pub fn collapsed(&self) -> bool {
        self.collapsed
    }
    pub(crate) fn set_collapsed(&mut self, collapsed: bool) {
        self.collapsed = collapsed;
        if collapsed {
            self.focused = false;
        }
    }
    pub(crate) fn toggle_info(&mut self) {
        if self.collapsed || self.active != Tab::Info {
            self.active = Tab::Info;
            self.collapsed = false;
        } else {
            self.collapsed = true;
            self.focused = false;
        }
    }
    pub(crate) fn open_info(&mut self) {
        self.active = Tab::Info;
        self.collapsed = false;
    }
    pub(crate) fn toggle_info_in(
        &mut self,
        sidebar: &crate::view::SidebarState,
        width: u16,
        height: u16,
    ) {
        if width < 124 || height < 18 {
            if sidebar.drawer() == crate::view::MobileDrawer::Right {
                sidebar.set_drawer(crate::view::MobileDrawer::None);
            } else {
                self.open_info();
                sidebar.set_drawer(crate::view::MobileDrawer::Right);
            }
        } else {
            self.toggle_info();
        }
    }
    pub(crate) fn open_agents(&mut self, show_all: bool) {
        if !self.tabs.contains(&Tab::Agents) {
            self.tabs.push(Tab::Agents);
        }
        self.active = Tab::Agents;
        self.collapsed = false;
        self.focused = true;
        self.agents_drawer_requested = true;
        self.set_agents_show_all(show_all);
    }
    pub(crate) fn sync_daemon_geometry(&mut self, area: Rect) {
        let (_, panel_area) =
            layout::regions_with_width(area, self.collapsed, self.preferred_width);
        self.area.set(panel_area);
    }

    fn open_picked_document(&mut self, index: usize) {
        let Some(picker) = self.document_picker.as_ref() else {
            return;
        };
        picker.open_document(&mut self.files, index);
    }

    pub(crate) fn file_overlay_open(&self) -> bool {
        self.active == Tab::Files
            && (self.document_picker.is_some()
                || self.files.pending_leave.is_some()
                || self.files.comparison.is_some()
                || self
                    .files
                    .editor
                    .as_ref()
                    .is_some_and(|editor| editor.has_find() || editor.goto_is_open()))
    }
    pub(crate) fn file_confirmation_pending(&self) -> bool {
        self.active == Tab::Files && self.files.pending_leave.is_some()
    }
    pub(crate) fn visibility_action(&mut self, width: u16, height: u16) -> VisibilityAction {
        let agents_requested = std::mem::take(&mut self.agents_drawer_requested);
        if (agents_requested || self.file_confirmation_pending()) && (width < 124 || height < 18) {
            VisibilityAction::EnsureVisible
        } else {
            VisibilityAction::None
        }
    }
    pub(crate) fn persist_editor_workspace(&mut self, runtime: &Runtime) {
        if self.tabs.contains(&Tab::Files) {
            self.workspace_state.queue(&self.files);
        }
        self.workspace_state.persist(&self.files, runtime);
    }
    /// Wire the main window's green traffic light: hide the panel when it is
    /// shown, bring it back when it is collapsed.
    pub(crate) fn push_window_toggle(&self, rect: Rect) {
        let action = if self.area.get().is_some() {
            Action::Collapse
        } else {
            Action::Restore
        };
        self.hits.borrow_mut().insert(0, (rect, action));
    }
    pub fn draw(&self, frame: &mut Frame<'_>, model: &FrameModel<'_>, canvas: Rect) {
        draw::render(self, frame, model, canvas);
    }
}
#[cfg(test)]
mod tests;
