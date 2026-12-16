// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::path::Path;
use std::path::PathBuf;

use crate::i18n;
use blora_runtime::Runtime;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tab {
    Info,
    Files,
    Terminal,
    Chat,
    Agents,
}

impl Tab {
    pub(super) fn label(self) -> String {
        let (key, fallback) = match self {
            Self::Info => ("right.info", "信息"),
            Self::Files => ("right.files", "文件"),
            Self::Terminal => ("right.terminal", "终端"),
            Self::Chat => ("right.chat", "侧聊"),
            Self::Agents => ("right.agents", "子代理"),
        };
        i18n::tr(key, fallback)
    }
}

#[derive(Clone, Debug)]
pub(crate) enum Action {
    Tab(Tab),
    Close(Tab),
    Collapse,
    Restore,
    File(usize),
    Document(PathBuf),
    PickDocument(usize),
    SearchOption(u8),
    CloseDocument(PathBuf),
    FileSave,
    CompareKeep,
    CompareReload,
    FileConfirm(bool),
    FileCancel,
    Back,
    Explorer,
    DocumentCycle(bool),
    Focus,
    Refresh,
    Restart,
    Send,
    Cancel,
    Bottom,
    ExpandId,
    Agent(usize),
}

pub(crate) enum DaemonFileAction {
    Browse(PathBuf),
    Open(PathBuf),
    Save,
    Hide,
    Handled,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum ControlOwner {
    #[default]
    Main,
    Side(crate::SessionId),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Control {
    Provider,
    Permission,
    Context,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum VisibilityAction {
    None,
    EnsureVisible,
}

impl super::RightPanel {
    pub(super) fn hit_action_at(&self, column: u16, row: u16) -> Option<Action> {
        self.hits
            .borrow()
            .iter()
            .find(|(area, _)| area.contains((column, row).into()))
            .map(|(_, action)| action.clone())
    }

    pub(super) fn apply_action(&mut self, action: Action, runtime: &Runtime, workspace: &Path) {
        match action {
            Action::Tab(tab) => self.open(tab, runtime, workspace),
            Action::Close(tab) => self.close(tab),
            Action::Collapse => {
                self.collapsed = true;
                self.focused = false;
            }
            Action::Restore => self.collapsed = false,
            Action::File(index) => {
                self.focused = true;
                if self.explorer_area.get().is_some() {
                    self.explorer_focused = self.files.select_in_explorer(index);
                } else {
                    self.explorer_focused = false;
                    self.files.open(index);
                }
            }
            Action::Document(path) => {
                self.files.activate_path(&path);
            }
            Action::CloseDocument(path) => {
                self.files.request_close_document(path);
            }
            Action::FileSave => {
                self.files.save();
            }
            Action::CompareKeep => self.files.comparison = None,
            Action::CompareReload => self.files.reload_compared(),
            Action::FileConfirm(save) => self.confirm_file_leave(save),
            Action::FileCancel => self.files.cancel_leave(),
            Action::Back => self.files.back(),
            Action::Explorer => self.files.show_explorer(),
            Action::DocumentCycle(backwards) => self.files.cycle_document(backwards),
            Action::Focus => self.focused = true,
            Action::SearchOption(_) | Action::PickDocument(_) => {}
            Action::Refresh => self.files.refresh(),
            Action::Restart => self.restart_terminal(),
            Action::ExpandId => self.info.toggle_id(),
            Action::Agent(index) => self.focus_agent(index),
            Action::Send => {
                if let Some(chat) = self.chat.as_mut() {
                    chat.send();
                }
            }
            Action::Cancel => {
                if let Some(chat) = self.chat.as_mut() {
                    chat.cancel.cancel();
                    chat.queue.clear();
                }
            }
            Action::Bottom => {
                if let Some(chat) = self.chat.as_ref() {
                    chat.scroll.set(0);
                    chat.unread.set(0);
                }
            }
        }
    }
}
