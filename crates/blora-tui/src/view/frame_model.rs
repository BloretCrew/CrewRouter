// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Borrowed input snapshot shared by the main-frame and dialog renderers.

use super::{
    AddProviderDialog, ConnectDialog, ContextDialog, FolderPicker, GitDialog, GitStatusInfo,
    HarnessDialog, MobileDrawer, ModeMenu, PassportDialog, PermissionDialog, ProjectPicker,
    ProviderDialog, SessionPicker, SettingsDialog, SidebarState, ThemeDialog, ToolDetailDialog,
    ToolDialog,
};
use crate::dialogs::DialogId;
use crate::selection::Selection;
use crate::slash::SlashCommand;
use blora_policy::PermissionMode;
use blora_session::SessionProjection;
use blora_storage::SessionSummary;
use std::path::Path;

#[derive(Clone)]
pub struct FrameModel<'a> {
    pub suppress_cursor: bool,
    pub dialog_stack: &'a [DialogId],
    pub workspace: &'a Path,
    pub sessions: &'a [SessionSummary],
    pub index: usize,
    pub sidebar: &'a SidebarState,
    pub right_panel: Option<&'a crate::right_panel::RightPanel>,
    pub mobile_drawer: MobileDrawer,
    pub drawer_progress: f64,
    pub projection: Option<&'a SessionProjection>,
    pub pending: &'a [crate::approval_backend::ApprovalSummary],
    pub input: &'a str,
    pub status: &'a str,
    pub notice: Option<&'a str>,
    pub paste_preview: Option<&'a str>,
    pub passport_dialog: Option<&'a PassportDialog>,
    pub provider_dialog: Option<&'a ProviderDialog>,
    pub add_provider_dialog: Option<&'a AddProviderDialog>,
    pub theme_dialog: Option<&'a ThemeDialog>,
    pub connect_dialog: Option<&'a ConnectDialog>,
    pub context_dialog: Option<&'a ContextDialog>,
    pub harness_dialog: Option<&'a HarnessDialog>,
    pub permission_dialog: Option<&'a PermissionDialog>,
    pub settings_dialog: Option<&'a SettingsDialog>,
    pub tool_dialog: Option<&'a ToolDialog>,
    pub tool_detail_dialog: Option<&'a ToolDetailDialog>,
    pub slash_hits: &'a [&'static SlashCommand],
    pub slash_selected: usize,
    pub(crate) mentions: Option<&'a crate::session_mentions::SessionMentions>,
    pub search: Option<&'a str>,
    pub hide_tools: bool,
    pub message_roles: bool,
    pub scroll: usize,
    pub permission_mode: PermissionMode,
    pub model: &'a str,
    pub provider: &'a str,
    pub mode_menu: Option<&'a ModeMenu>,
    pub project_picker: Option<&'a ProjectPicker>,
    pub folder_picker: Option<&'a FolderPicker>,
    pub question_dialog: Option<&'a crate::question::QuestionForm>,
    pub session_picker: Option<&'a SessionPicker>,
    pub git_dialog: Option<&'a GitDialog>,
    pub git_status: Option<&'a GitStatusInfo>,
    pub user_label: &'a str,
    pub running: bool,
    pub tick: u64,
    pub pointer: Option<(u16, u16)>,
    pub text_selection: Option<Selection>,
}

impl FrameModel<'_> {
    pub(super) fn theme_name(&self) -> &'static str {
        crate::theme::palette().name_zh()
    }
}
