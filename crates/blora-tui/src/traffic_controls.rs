// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Traffic-light controls for stacked TUI dialogs.

use super::*;
use crate::slash_outcome::change_harness;
use blora_policy::PermissionMode;

pub(super) fn prepare_loop_permission_state(
    mode: PermissionMode,
    confirmed: &mut PermissionMode,
    panel: &mut crate::right_panel::RightPanel,
    provider_dialog_open: bool,
    add_provider_dialog_open: bool,
    permission_dialog_open: bool,
    context_dialog_open: bool,
    _stack: &mut crate::dialogs::DialogStack,
) -> bool {
    if !provider_dialog_open
        && !add_provider_dialog_open
        && !permission_dialog_open
        && !context_dialog_open
    {
        panel.control_owner = crate::right_panel::ControlOwner::Main;
    }
    let entered_bypass = mode == PermissionMode::Yolo && *confirmed != PermissionMode::Yolo;
    if mode == PermissionMode::Yolo {
        *confirmed = mode;
    } else if *confirmed != PermissionMode::Yolo {
        *confirmed = mode;
    }
    entered_bypass
}

#[cfg(test)]
mod permission_warning_tests {
    use super::*;

    #[test]
    fn restored_bypass_is_already_confirmed_and_does_not_reenter_warning_state() {
        let mut panel = crate::right_panel::RightPanel::default();
        let mut confirmed = PermissionMode::Yolo;
        let mut stack = crate::dialogs::DialogStack::default();
        assert!(!prepare_loop_permission_state(
            PermissionMode::Yolo,
            &mut confirmed,
            &mut panel,
            false,
            false,
            false,
            false,
            &mut stack,
        ));
    }

    #[test]
    fn leaving_restored_bypass_does_not_rearm_the_one_shot_warning() {
        let mut panel = crate::right_panel::RightPanel::default();
        let mut confirmed = PermissionMode::Yolo;
        let mut stack = crate::dialogs::DialogStack::default();
        assert!(!prepare_loop_permission_state(
            PermissionMode::Auto,
            &mut confirmed,
            &mut panel,
            false,
            false,
            false,
            false,
            &mut stack,
        ));
        assert_eq!(confirmed, PermissionMode::Yolo);
        assert!(!prepare_loop_permission_state(
            PermissionMode::Yolo,
            &mut confirmed,
            &mut panel,
            false,
            false,
            false,
            false,
            &mut stack,
        ));
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum WindowAction {
    Minimize,
    ToggleFullscreen,
}

pub(super) fn apply_window_action(
    action: WindowAction,
    minimized: &mut bool,
    fullscreen: &mut bool,
) {
    match action {
        WindowAction::Minimize => {
            *minimized = true;
            *fullscreen = false;
        }
        WindowAction::ToggleFullscreen => {
            if *minimized {
                *minimized = false;
            } else {
                *fullscreen = !*fullscreen;
            }
        }
    }
}

#[derive(Default)]
pub(super) struct MinimizedWindows<'a> {
    pub project: Option<&'a mut bool>,
    pub folder: Option<&'a mut bool>,
    pub session: Option<&'a mut bool>,
    pub mode: Option<&'a mut bool>,
    pub git: Option<&'a mut bool>,
    pub tool_detail: Option<&'a mut bool>,
    pub tool: Option<&'a mut bool>,
    pub add_provider: Option<&'a mut bool>,
    pub theme: Option<&'a mut bool>,
    pub provider: Option<&'a mut bool>,
    pub context: Option<&'a mut bool>,
    pub settings: Option<&'a mut bool>,
    pub question: Option<&'a mut bool>,
}

impl MinimizedWindows<'_> {
    pub(super) fn handle_key(self, top: Option<DialogId>, key: KeyCode) -> bool {
        let minimized = match top {
            Some(DialogId::Project) => self.project,
            Some(DialogId::Folder) => self.folder,
            Some(DialogId::Session) => self.session,
            Some(DialogId::Mode) => self.mode,
            Some(DialogId::Git) => self.git,
            Some(DialogId::ToolDetail) => self.tool_detail,
            Some(DialogId::Tool) => self.tool,
            Some(DialogId::AddProvider) => self.add_provider,
            Some(DialogId::Theme) => self.theme,
            Some(DialogId::Connect) => None,
            Some(DialogId::Provider) => self.provider,
            Some(DialogId::Context) => self.context,
            Some(DialogId::Settings) => self.settings,
            Some(DialogId::Question) => self.question,
            _ => None,
        };
        let Some(minimized) = minimized.filter(|minimized| **minimized) else {
            return false;
        };
        match key {
            KeyCode::Esc => false,
            KeyCode::Enter => {
                *minimized = false;
                true
            }
            _ => true,
        }
    }
}

#[derive(Clone, Copy)]
pub(super) enum PickerInput<'a> {
    Key(KeyCode),
    Click(Option<&'a view::Hit>),
}

pub(super) struct SideControlDialogs<'a> {
    pub stack: &'a mut DialogStack,
    pub provider: &'a mut Option<view::ProviderDialog>,
    pub permission: &'a mut Option<view::PermissionDialog>,
    pub context: &'a mut Option<view::ContextDialog>,
}

impl SideControlDialogs<'_> {
    pub(super) fn route(
        self,
        panel: &mut right_panel::RightPanel,
        event: &Event,
        runtime: &dyn usage_backend::UsageActivityBackend,
        main_route: (&str, &str),
        main_permission: PermissionMode,
        side_permission: &mut PermissionMode,
        logged_in: bool,
    ) -> bool {
        let Some(control) = panel.control_event(event) else {
            return false;
        };
        if let Some(chat) = panel.chat.as_ref() {
            panel.control_owner = right_panel::ControlOwner::Side(chat.id.clone());
            let dialog = match control {
                right_panel::Control::Provider => {
                    let (model, provider) = chat.route().unwrap_or(main_route);
                    *self.provider = Some(open_provider_dialog(provider, model, logged_in));
                    DialogId::Provider
                }
                right_panel::Control::Permission => {
                    *side_permission = chat.permission(main_permission);
                    *self.permission = Some(view::PermissionDialog::new(*side_permission));
                    DialogId::Permission
                }
                right_panel::Control::Context => {
                    *self.context = Some(input_routing::open_context_dialog(runtime));
                    DialogId::Context
                }
            };
            self.stack.activate(dialog);
        }
        true
    }
}

pub(super) fn handle_permission_picker(
    input: PickerInput<'_>,
    slot: &mut Option<view::PermissionDialog>,
    panel: &mut right_panel::RightPanel,
    permission: &mut PermissionMode,
) -> Option<String> {
    let dialog = slot.as_mut()?;
    let action = match input {
        PickerInput::Key(key) => dialog.key(key),
        PickerInput::Click(Some(view::Hit::TrafficClose)) => view::PermissionAction::Close,
        PickerInput::Click(Some(view::Hit::TrafficMinimize)) => {
            dialog.minimized = !dialog.minimized;
            return None;
        }
        PickerInput::Click(Some(view::Hit::TrafficOpenBrowser)) => {
            apply_window_action(
                WindowAction::ToggleFullscreen,
                &mut dialog.minimized,
                &mut dialog.fullscreen,
            );
            return None;
        }
        PickerInput::Click(Some(view::Hit::PermissionRow(index))) if !dialog.minimized => {
            dialog.select(*index)
        }
        PickerInput::Click(_) => return None,
    };
    match action {
        view::PermissionAction::Apply(mode) => {
            let main_owner = matches!(panel.control_owner, crate::right_panel::ControlOwner::Main);
            if main_owner {
                *permission = mode;
            } else {
                panel.apply_permission(mode, permission);
            }
            *slot = None;
            Some(i18n::permission_changed(mode))
        }
        view::PermissionAction::Close => {
            *slot = None;
            None
        }
        view::PermissionAction::None => None,
    }
}

pub(super) fn dispatch_permission_picker(
    top: Option<DialogId>,
    input: PickerInput<'_>,
    slot: &mut Option<view::PermissionDialog>,
    panel: &mut right_panel::RightPanel,
    permission: &mut PermissionMode,
    confirmed: &mut PermissionMode,
    status: &mut String,
) -> bool {
    if top != Some(DialogId::Permission) || slot.is_none() {
        return false;
    }
    let previous_mode = *permission;
    if let Some(message) = handle_permission_picker(input, slot, panel, permission) {
        *status = message;
    }
    if matches!(panel.control_owner, crate::right_panel::ControlOwner::Main)
        && *permission != previous_mode
    {
        *confirmed = previous_mode;
    }
    true
}

pub(super) fn dispatch_permission_pointer(
    top: Option<DialogId>,
    hit: Option<&view::Hit>,
    allow_open: bool,
    slot: &mut Option<view::PermissionDialog>,
    panel: &mut right_panel::RightPanel,
    permission: &mut PermissionMode,
    confirmed: &mut PermissionMode,
    stack: &mut DialogStack,
    status: &mut String,
) -> bool {
    if top == Some(DialogId::Permission) {
        let previous_mode = *permission;
        let handled = dispatch_permission_picker(
            top,
            PickerInput::Click(hit),
            slot,
            panel,
            permission,
            confirmed,
            status,
        );
        if handled
            && matches!(panel.control_owner, crate::right_panel::ControlOwner::Main)
            && *permission != previous_mode
        {
            *confirmed = previous_mode;
        }
        return handled;
    }
    if !allow_open || top.is_some() || !matches!(hit, Some(view::Hit::ToggleApprove)) {
        return false;
    }
    let selected_mode = if matches!(panel.control_owner, right_panel::ControlOwner::Main) {
        *permission
    } else {
        panel
            .control_chat()
            .map(|chat| chat.permission(*permission))
            .unwrap_or(*permission)
    };
    *slot = Some(view::PermissionDialog::new(selected_mode));
    stack.activate(DialogId::Permission);
    true
}

pub(super) fn handle_harness_picker(
    input: PickerInput<'_>,
    slot: &mut Option<view::HarnessDialog>,
    runtime: &Runtime,
    session: Option<&SessionId>,
    running: bool,
) -> Option<String> {
    let dialog = slot.as_mut()?;
    let kind = match input {
        PickerInput::Key(KeyCode::Esc) | PickerInput::Click(Some(view::Hit::TrafficClose)) => {
            *slot = None;
            return None;
        }
        PickerInput::Key(key) => dialog.key(key),
        PickerInput::Click(Some(view::Hit::HarnessRow(index))) => dialog.select(*index),
        PickerInput::Click(hit) => {
            let action = match hit {
                Some(view::Hit::TrafficMinimize) => WindowAction::Minimize,
                Some(view::Hit::TrafficOpenBrowser) => WindowAction::ToggleFullscreen,
                _ => return None,
            };
            apply_window_action(action, &mut dialog.minimized, &mut dialog.fullscreen);
            return None;
        }
    }?;
    let status = change_harness(runtime, session, kind, running);
    *slot = None;
    Some(status)
}

pub(super) fn dispatch_harness_pointer(
    top: Option<DialogId>,
    hit: Option<&view::Hit>,
    slot: &mut Option<view::HarnessDialog>,
    runtime: &Runtime,
    session: Option<&SessionId>,
    running: bool,
    current_harness: blora_types::HarnessKind,
    stack: &mut DialogStack,
    status: &mut String,
) -> bool {
    if top == Some(DialogId::Harness) {
        if let Some(message) =
            handle_harness_picker(PickerInput::Click(hit), slot, runtime, session, running)
        {
            *status = message;
        }
        return true;
    }
    if top.is_some() || !matches!(hit, Some(view::Hit::Harness)) {
        return false;
    }
    if running {
        *status = i18n::tr(
            "harness.running",
            "前台运行中不能切换执行内核，请先取消或等待完成",
        );
    } else {
        *slot = Some(view::HarnessDialog::new(current_harness));
        stack.activate(DialogId::Harness);
    }
    true
}

pub(super) fn dispatch_harness_key(
    top: Option<DialogId>,
    key: KeyCode,
    slot: &mut Option<view::HarnessDialog>,
    runtime: &Runtime,
    session: Option<&SessionId>,
    running: bool,
    status: &mut String,
) -> bool {
    if top != Some(DialogId::Harness) {
        return false;
    }
    if let Some(message) =
        handle_harness_picker(PickerInput::Key(key), slot, runtime, session, running)
    {
        *status = message;
    }
    true
}

pub(super) fn handle_traffic_light(
    top: Option<DialogId>,
    hit: Option<&view::Hit>,
    folder_picker: &mut Option<view::FolderPicker>,
    settings_dialog: &mut Option<view::SettingsDialog>,
    project_picker: &mut Option<view::ProjectPicker>,
    session_picker: &mut Option<view::SessionPicker>,
    mode_menu: &mut Option<view::ModeMenu>,
    tool_dialog: &mut Option<view::ToolDialog>,
    tool_detail_dialog: &mut Option<view::ToolDetailDialog>,
    git_dialog: &mut Option<view::GitDialog>,
    theme_dialog: &mut Option<view::ThemeDialog>,
    connect_dialog: &mut Option<view::ConnectDialog>,
    add_provider_dialog: &mut Option<view::AddProviderDialog>,
    provider_dialog: &mut Option<view::ProviderDialog>,
    context_dialog: &mut Option<view::ContextDialog>,
    passport_dialog: &mut Option<view::PassportDialog>,
    passport_browser_opened: &mut bool,
    passport_url: Option<&str>,
    cancel: &mut CancelToken,
    status: &mut String,
) -> bool {
    if !matches!(
        hit,
        Some(view::Hit::TrafficClose | view::Hit::TrafficMinimize | view::Hit::TrafficOpenBrowser,)
    ) {
        return false;
    }
    let hit = hit.cloned();
    macro_rules! control {
        ($dialog:expr) => {
            match hit {
                Some(view::Hit::TrafficClose) => {
                    *$dialog = None;
                }
                Some(view::Hit::TrafficMinimize) => {
                    if let Some(dialog) = $dialog.as_mut() {
                        apply_window_action(
                            WindowAction::Minimize,
                            &mut dialog.minimized,
                            &mut dialog.fullscreen,
                        );
                    }
                }
                Some(view::Hit::TrafficOpenBrowser) => {
                    if let Some(dialog) = $dialog.as_mut() {
                        apply_window_action(
                            WindowAction::ToggleFullscreen,
                            &mut dialog.minimized,
                            &mut dialog.fullscreen,
                        );
                    }
                }
                _ => {}
            }
        };
    }
    match top {
        Some(DialogId::Project) => control!(project_picker),
        Some(DialogId::Folder) => control!(folder_picker),
        Some(DialogId::Session) => control!(session_picker),
        Some(DialogId::Mode) => control!(mode_menu),
        Some(DialogId::Git) => control!(git_dialog),
        Some(DialogId::ToolDetail) => control!(tool_detail_dialog),
        Some(DialogId::Tool) => control!(tool_dialog),
        Some(DialogId::AddProvider) => control!(add_provider_dialog),
        Some(DialogId::Provider) => control!(provider_dialog),
        Some(DialogId::Context) => control!(context_dialog),
        Some(DialogId::Settings) => control!(settings_dialog),
        Some(DialogId::Theme) => {
            if matches!(hit, Some(view::Hit::TrafficClose)) {
                if let Some(dialog) = theme_dialog.take() {
                    cancel_theme_dialog(&dialog);
                }
            } else {
                control!(theme_dialog);
            }
        }
        Some(DialogId::Connect) => control!(connect_dialog),
        Some(DialogId::Passport) => match hit {
            Some(view::Hit::TrafficClose) => {
                *passport_dialog = None;
            }
            Some(view::Hit::TrafficOpenBrowser) => {
                if let Some(url) = passport_url {
                    blora_runtime::open_url(url);
                    *passport_browser_opened = true;
                    if let Some(dialog) = passport_dialog.as_mut() {
                        dialog.opened_browser = true;
                    }
                    *status = format!("已打开 {url}");
                }
            }
            _ => {}
        },
        None if matches!(hit, Some(view::Hit::TrafficClose)) => cancel.cancel(),
        _ => {}
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dialogs::{DialogId, DialogStack};

    #[test]
    fn traffic_light_owner_consumes_only_control_hits() {
        let mut folder = None;
        let mut settings = Some(view::SettingsDialog::new(0));
        let mut project = None;
        let mut session = None;
        let mut mode = None;
        let mut tool = None;
        let mut detail = None;
        let mut git = None;
        let mut theme = None;
        let mut connect = None;
        let mut add_provider = None;
        let mut provider = None;
        let mut context = None;
        let mut passport = None;
        let mut browser = false;
        let mut cancel = CancelToken::new();
        let mut status = String::new();
        let mut dispatch = |hit: Option<&view::Hit>| {
            handle_traffic_light(
                Some(DialogId::Settings),
                hit,
                &mut folder,
                &mut settings,
                &mut project,
                &mut session,
                &mut mode,
                &mut tool,
                &mut detail,
                &mut git,
                &mut theme,
                &mut connect,
                &mut add_provider,
                &mut provider,
                &mut context,
                &mut passport,
                &mut browser,
                None,
                &mut cancel,
                &mut status,
            )
        };
        assert!(!dispatch(Some(&view::Hit::Notice)));
        assert!(dispatch(Some(&view::Hit::TrafficMinimize)));
        assert!(settings.as_ref().unwrap().minimized);
    }

    #[test]
    fn bypass_entry_emits_a_one_shot_warning_without_opening_a_dialog() {
        let mut panel = right_panel::RightPanel::default();
        let mut confirmed = PermissionMode::AutoEdit;
        let mut stack = DialogStack::default();

        assert!(prepare_loop_permission_state(
            PermissionMode::Yolo,
            &mut confirmed,
            &mut panel,
            false,
            false,
            false,
            false,
            &mut stack,
        ));
        assert_eq!(confirmed, PermissionMode::Yolo);
        assert_eq!(stack.top(), None);
        assert!(!prepare_loop_permission_state(
            PermissionMode::Yolo,
            &mut confirmed,
            &mut panel,
            false,
            false,
            false,
            false,
            &mut stack,
        ));
    }

    #[test]
    fn bypass_picker_applies_selection_and_main_loop_owns_the_warning() {
        let mut dialog = Some(view::PermissionDialog::new(PermissionMode::Auto));
        let mut panel = right_panel::RightPanel::default();
        let mut mode = PermissionMode::Auto;
        let bypass_index = PermissionMode::ALL
            .iter()
            .position(|mode| *mode == PermissionMode::Yolo)
            .unwrap();

        let status = handle_permission_picker(
            PickerInput::Click(Some(&view::Hit::PermissionRow(bypass_index))),
            &mut dialog,
            &mut panel,
            &mut mode,
        )
        .unwrap();

        assert_eq!(mode, PermissionMode::Yolo);
        assert!(!status.contains("⚠"));
        assert!(dialog.is_none());
    }

    #[test]
    fn dispatched_main_bypass_picker_commits_mode_and_confirmation_for_loop_warning() {
        let mut dialog = Some(view::PermissionDialog::new(PermissionMode::Auto));
        let mut panel = right_panel::RightPanel::default();
        let mut mode = PermissionMode::Auto;
        let mut confirmed = PermissionMode::Auto;
        let mut status = String::new();
        let bypass_index = PermissionMode::ALL
            .iter()
            .position(|mode| *mode == PermissionMode::Yolo)
            .unwrap();

        assert!(dispatch_permission_picker(
            Some(DialogId::Permission),
            PickerInput::Click(Some(&view::Hit::PermissionRow(bypass_index))),
            &mut dialog,
            &mut panel,
            &mut mode,
            &mut confirmed,
            &mut status,
        ));
        assert_eq!(mode, PermissionMode::Yolo);
        assert_eq!(confirmed, PermissionMode::Auto);
        assert!(!status.contains("⚠"));

        assert!(prepare_loop_permission_state(
            mode,
            &mut confirmed,
            &mut panel,
            false,
            false,
            false,
            false,
            &mut DialogStack::default(),
        ));
        assert_eq!(confirmed, PermissionMode::Yolo);
    }

    #[test]
    fn side_bypass_picker_keeps_main_permission_and_confirmation_separate() {
        let runtime =
            blora_runtime::Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let main_mode = PermissionMode::AutoEdit;
        let mut side_mode = main_mode;
        let mut panel = right_panel::RightPanel::default();
        panel.open(
            right_panel::Tab::Chat,
            &runtime,
            std::path::Path::new("/tmp"),
        );
        panel.inherit_controls(main_mode, "", "");
        let side_id = panel.chat.as_ref().unwrap().id.clone();
        panel.control_owner = crate::right_panel::ControlOwner::Side(side_id);
        let selected = PermissionMode::ALL
            .iter()
            .position(|mode| *mode == PermissionMode::Yolo)
            .unwrap();
        let mut dialog = Some(view::PermissionDialog::new(side_mode));
        let message = handle_permission_picker(
            PickerInput::Click(Some(&view::Hit::PermissionRow(selected))),
            &mut dialog,
            &mut panel,
            &mut side_mode,
        )
        .unwrap();

        assert_eq!(side_mode, main_mode);
        assert_eq!(
            panel.control_chat().unwrap().permission(main_mode),
            PermissionMode::Yolo
        );
        assert!(!message.contains("⚠"));
        assert!(dialog.is_none());
    }

    #[test]
    fn loop_permission_preparation_restores_main_owner_only_without_owner_dialogs() {
        let mut panel = right_panel::RightPanel::default();
        panel.control_owner = right_panel::ControlOwner::Side(blora_types::SessionId::generate());
        let mode = PermissionMode::Ask;
        let mut confirmed = PermissionMode::Ask;
        let mut stack = DialogStack::default();

        assert!(!prepare_loop_permission_state(
            mode,
            &mut confirmed,
            &mut panel,
            false,
            false,
            false,
            false,
            &mut stack,
        ));
        assert_eq!(panel.control_owner, right_panel::ControlOwner::Main);

        panel.control_owner = right_panel::ControlOwner::Side(blora_types::SessionId::generate());
        assert!(!prepare_loop_permission_state(
            mode,
            &mut confirmed,
            &mut panel,
            true,
            false,
            false,
            false,
            &mut stack,
        ));
        assert!(matches!(
            panel.control_owner,
            right_panel::ControlOwner::Side(_)
        ));
    }

    #[test]
    fn permission_dispatch_consumes_only_its_top_modal_and_commits_status() {
        let mut dialog = Some(view::PermissionDialog::new(PermissionMode::Ask));
        let mut panel = right_panel::RightPanel::default();
        let mut permission = PermissionMode::Ask;
        let mut confirmed = PermissionMode::Ask;
        let mut status = "stable".to_owned();
        assert!(!dispatch_permission_picker(
            None,
            PickerInput::Key(KeyCode::Enter),
            &mut dialog,
            &mut panel,
            &mut permission,
            &mut confirmed,
            &mut status,
        ));
        assert_eq!(status, "stable");
        assert!(dispatch_permission_picker(
            Some(DialogId::Permission),
            PickerInput::Click(Some(&view::Hit::TrafficClose)),
            &mut dialog,
            &mut panel,
            &mut permission,
            &mut confirmed,
            &mut status,
        ));
        assert!(dialog.is_none());
        assert_eq!(status, "stable");
    }

    #[test]
    fn permission_pointer_dispatch_keeps_opening_at_its_late_priority_slot() {
        let mut dialog = None;
        let mut panel = right_panel::RightPanel::default();
        let mut permission = PermissionMode::Ask;
        let mut confirmed = PermissionMode::Ask;
        let mut stack = DialogStack::default();
        let mut status = String::new();
        assert!(!dispatch_permission_pointer(
            None,
            Some(&view::Hit::ToggleApprove),
            false,
            &mut dialog,
            &mut panel,
            &mut permission,
            &mut confirmed,
            &mut stack,
            &mut status,
        ));
        assert!(dialog.is_none());
        assert!(dispatch_permission_pointer(
            None,
            Some(&view::Hit::ToggleApprove),
            true,
            &mut dialog,
            &mut panel,
            &mut permission,
            &mut confirmed,
            &mut stack,
            &mut status,
        ));
        assert!(dialog.is_some());
        assert_eq!(stack.top(), Some(DialogId::Permission));
    }

    #[test]
    fn harness_pointer_dispatch_owns_modal_gate_and_open_transition() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let mut dialog = None;
        let mut stack = DialogStack::default();
        let mut status = "stable".to_owned();
        assert!(!dispatch_harness_pointer(
            Some(DialogId::Git),
            Some(&view::Hit::Harness),
            &mut dialog,
            &runtime,
            None,
            false,
            blora_types::HarnessKind::Blora,
            &mut stack,
            &mut status,
        ));
        assert!(dispatch_harness_pointer(
            None,
            Some(&view::Hit::Harness),
            &mut dialog,
            &runtime,
            None,
            false,
            blora_types::HarnessKind::Blora,
            &mut stack,
            &mut status,
        ));
        assert_eq!(stack.top(), Some(DialogId::Harness));
        assert!(dialog.is_some());
        assert_eq!(status, "stable");
        assert!(dispatch_harness_pointer(
            Some(DialogId::Harness),
            Some(&view::Hit::Notice),
            &mut dialog,
            &runtime,
            None,
            false,
            blora_types::HarnessKind::Blora,
            &mut stack,
            &mut status,
        ));
        assert!(dialog.is_some());
    }

    #[test]
    fn harness_key_dispatch_consumes_only_its_top_modal() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let mut dialog = Some(view::HarnessDialog::new(blora_types::HarnessKind::Blora));
        let mut status = "stable".to_owned();
        assert!(!dispatch_harness_key(
            Some(DialogId::Git),
            KeyCode::Esc,
            &mut dialog,
            &runtime,
            None,
            false,
            &mut status,
        ));
        assert!(dispatch_harness_key(
            Some(DialogId::Harness),
            KeyCode::Esc,
            &mut dialog,
            &runtime,
            None,
            false,
            &mut status,
        ));
        assert!(dialog.is_none());
        assert_eq!(status, "stable");
    }

    #[test]
    fn permission_row_applies_bypass_without_a_second_confirmation() {
        let mut dialog = Some(view::PermissionDialog::new(PermissionMode::Ask));
        let mut panel = right_panel::RightPanel::default();
        let mut permission = PermissionMode::Ask;
        let row = view::Hit::PermissionRow(
            PermissionMode::ALL
                .iter()
                .position(|mode| *mode == PermissionMode::Yolo)
                .unwrap(),
        );
        let mut input =
            |action| handle_permission_picker(action, &mut dialog, &mut panel, &mut permission);
        let message = input(PickerInput::Click(Some(&row))).unwrap();
        assert!(!message.starts_with("⚠"));
        assert!(dialog.is_none());
        assert_eq!(permission, PermissionMode::Yolo);
    }

    #[test]
    fn cycling_into_bypass_warns_once_and_applies_immediately() {
        let mut panel = right_panel::RightPanel::default();
        let mut confirmed = PermissionMode::Plan;
        assert!(prepare_loop_permission_state(
            PermissionMode::Yolo,
            &mut confirmed,
            &mut panel,
            false,
            false,
            false,
            false,
            &mut DialogStack::default(),
        ));
        assert_eq!(confirmed, PermissionMode::Yolo);
        assert!(!prepare_loop_permission_state(
            PermissionMode::Yolo,
            &mut confirmed,
            &mut panel,
            false,
            false,
            false,
            false,
            &mut DialogStack::default(),
        ));
    }

    #[test]
    fn minimized_window_only_restores_top_on_enter_and_passes_escape_through() {
        let mut session = true;
        let mut git = true;
        let mut key = |code| {
            MinimizedWindows {
                session: Some(&mut session),
                git: Some(&mut git),
                ..Default::default()
            }
            .handle_key(Some(DialogId::Git), code)
        };
        assert!(!key(KeyCode::Esc));
        assert!(key(KeyCode::Char('x')));
        assert!(key(KeyCode::Enter));
        assert!(!key(KeyCode::Enter));
        assert!(session);
        assert!(!git);
    }

    #[test]
    fn window_actions_preserve_minimize_restore_and_fullscreen_semantics() {
        let (mut minimized, mut fullscreen) = (false, true);
        apply_window_action(WindowAction::Minimize, &mut minimized, &mut fullscreen);
        assert!(minimized);
        assert!(!fullscreen);

        apply_window_action(
            WindowAction::ToggleFullscreen,
            &mut minimized,
            &mut fullscreen,
        );
        assert!(!minimized);
        assert!(!fullscreen);

        apply_window_action(
            WindowAction::ToggleFullscreen,
            &mut minimized,
            &mut fullscreen,
        );
        assert!(fullscreen);
        assert!(!minimized);
        assert!(fullscreen);
    }

    #[test]
    fn harness_window_isolates_hits_and_switches_while_idle_only() {
        let top = Some(DialogId::Harness);
        assert!(input_routing::pointer_hit_allowed(
            view::MobileDrawer::None,
            top,
            Some(&view::Hit::HarnessRow(1))
        ));
        for hit in [
            view::Hit::Composer,
            view::Hit::Harness,
            view::Hit::ProviderTarget,
            view::Hit::ToggleApprove,
            view::Hit::Hint(view::HintAction::Send),
        ] {
            assert!(!input_routing::pointer_hit_allowed(
                view::MobileDrawer::None,
                top,
                Some(&hit)
            ));
        }
        let mut input = "draft".to_owned();
        let mut preview = None;
        route_paste(
            top,
            "ignored",
            PasteTargets {
                input: &mut input,
                history: &mut conversation::InputHistory::default(),
                preview: &mut preview,
                session_picker: None,
                question: None,
                add_provider: None,
                git: None,
            },
            &session_picker::PickerCoordinator::new(2),
            &[],
        );
        assert_eq!(input, "draft");
        assert!(preview.is_none());
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let status = change_harness(&runtime, None, blora_types::HarnessKind::Blora, true);
        assert_eq!(
            status,
            i18n::tr(
                "harness.running",
                "前台运行中不能切换执行内核，请先取消或等待完成"
            )
        );
        let mut stack = DialogStack::default();
        stack.activate(DialogId::Settings);
        stack.activate(DialogId::Harness);
        stack.sync(&[DialogId::Settings, DialogId::Harness]);
        assert_eq!(stack.top(), top);
        stack.sync(&[DialogId::Settings]);
        assert_eq!(stack.top(), Some(DialogId::Settings));
    }

    #[test]
    fn legacy_commands_and_settings_update_the_canonical_mode() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        for (command, expected) in [
            ("/auto", PermissionMode::Auto),
            ("/auto off", PermissionMode::AutoEdit),
            ("/plan", PermissionMode::Plan),
            ("/full-access", PermissionMode::Yolo),
            ("/permissions auto", PermissionMode::Auto),
            ("/permissions plan", PermissionMode::Plan),
            ("/permissions bypassPermissions", PermissionMode::Yolo),
            ("/permissions invalid", PermissionMode::AutoEdit),
            ("/settings auto=on", PermissionMode::AutoEdit),
            ("/settings auto=off", PermissionMode::Auto),
            ("/settings permission=auto", PermissionMode::Auto),
            ("/yes on", PermissionMode::Yolo),
            ("/yes off", PermissionMode::Auto),
            ("/yes", PermissionMode::Yolo),
            ("/no", PermissionMode::Auto),
            ("/settings auto-approve=on", PermissionMode::Yolo),
            ("/settings auto-approve=off", PermissionMode::Auto),
            ("/settings permission=acceptEdits", PermissionMode::AutoEdit),
            ("/settings permission=plan", PermissionMode::Plan),
            (
                "/settings permission=bypassPermissions",
                PermissionMode::Yolo,
            ),
        ] {
            let mut mode = PermissionMode::AutoEdit;
            runtime
                .set_tui_permission_mode(PermissionMode::AutoEdit.as_str())
                .unwrap();
            let mut reduce_motion = false;
            let mut message_roles = true;
            let outcome = slash(crate::slash_commands::SlashContext {
                runtime: &runtime,
                approval_backend: &runtime,
                session_usage_backend: &runtime,
                display_preferences: &runtime,
                main_permission_owner: true,
                reduce_motion: &mut reduce_motion,
                message_roles: &mut message_roles,
                command,
                session_id: &SessionId::generate(),
                permission_mode: &mut mode,
                sessions: &mut Vec::new(),
                index: &mut 0,
                workspace: Path::new("."),
                cancel: &CancelToken::new(),
                search: &mut None,
                hide_tools: &mut false,
                model: &mut String::new(),
                provider: &mut String::new(),
            });
            assert!(matches!(outcome, SlashOutcome::Status(_)));
            assert_eq!(mode, expected, "{command}");
        }
        for (increase, initial, expected) in [
            (true, PermissionMode::Auto, PermissionMode::AutoEdit),
            (true, PermissionMode::AutoEdit, PermissionMode::Ask),
            (true, PermissionMode::Ask, PermissionMode::Plan),
            (true, PermissionMode::Plan, PermissionMode::Yolo),
            (true, PermissionMode::Yolo, PermissionMode::Auto),
            (false, PermissionMode::Auto, PermissionMode::Yolo),
            (false, PermissionMode::Yolo, PermissionMode::Plan),
            (false, PermissionMode::Plan, PermissionMode::Ask),
            (false, PermissionMode::Ask, PermissionMode::AutoEdit),
            (false, PermissionMode::AutoEdit, PermissionMode::Auto),
        ] {
            let mut mode = initial;
            runtime
                .set_tui_permission_mode(PermissionMode::Auto.as_str())
                .unwrap();
            apply_settings_row(
                &runtime,
                &mut false,
                &mut true,
                0,
                0,
                increase,
                &mut mode,
                &mut false,
                &mut String::new(),
                &mut String::new(),
            )
            .unwrap();
            assert_eq!(mode, expected, "increase={increase} from {initial:?}");
        }
    }

    #[test]
    fn permission_status_and_explicit_modes_are_distinct() {
        use crate::slash_commands::{permission_command, permission_summary};
        let mut mode = PermissionMode::Auto;
        let summary = permission_summary(mode);
        assert!(summary.contains("permission=auto"));
        assert!(summary.contains("bypassPermissions"));
        assert!(summary.contains("Shift+Tab"));
        assert!(permission_command("permissions", "", &mut mode, PermissionMode::Auto).is_none());
        assert_eq!(mode, PermissionMode::Auto);
        permission_command("plan", "", &mut mode, PermissionMode::Auto).unwrap();
        assert_eq!(mode, PermissionMode::Plan);
        permission_command("plan", "", &mut mode, PermissionMode::Auto).unwrap();
        assert_eq!(mode, PermissionMode::Auto);
        permission_command("yes", "invalid", &mut mode, PermissionMode::Auto).unwrap();
        assert_eq!(mode, PermissionMode::Auto);
        let message = permission_command("auto", "", &mut mode, PermissionMode::Auto).unwrap();
        assert!(message.contains("Auto mode") || message.contains("自动模式"));
        assert_eq!(mode, PermissionMode::Auto);
    }

    #[test]
    fn side_permission_commands_restore_the_side_mode_without_persisting_global_preference() {
        use crate::slash_commands::permission_command;

        for command in [
            (
                "yes",
                "off",
                PermissionMode::AutoEdit,
                PermissionMode::AutoEdit,
            ),
            ("no", "", PermissionMode::Plan, PermissionMode::Auto),
            ("auto", "", PermissionMode::Plan, PermissionMode::Auto),
        ] {
            let mut side_mode = command.2;
            permission_command(command.0, command.1, &mut side_mode, command.3).unwrap();
            assert_eq!(side_mode, command.3, "/{0} {1}", command.0, command.1);
        }
    }

    #[test]
    fn explicitly_selecting_bypass_keeps_it_active_without_second_confirmation() {
        let requested = PermissionMode::Yolo;
        let mut confirmed = PermissionMode::Auto;
        let mut panel = right_panel::RightPanel::default();
        let mut stack = DialogStack::default();
        assert!(prepare_loop_permission_state(
            requested,
            &mut confirmed,
            &mut panel,
            false,
            false,
            false,
            false,
            &mut stack,
        ));
        assert_eq!(requested, PermissionMode::Yolo);
        assert_eq!(confirmed, PermissionMode::Yolo);
    }

    #[test]
    fn all_foreground_run_options_keep_explicit_permission() {
        for mode in PermissionMode::ALL {
            let options = tui_run_options(mode, "model", "scripted", None);
            assert_eq!(options.permission, Some(mode));
            assert_eq!(options.permission_mode(), mode);
            assert_eq!(options.auto_approve, mode == PermissionMode::Yolo);
            assert!(options.interactive);
        }
    }

    #[test]
    fn legacy_switches_map_only_to_ask_and_yolo() {
        assert_eq!(legacy_permission(false), PermissionMode::Auto);
        assert_eq!(legacy_permission(true), PermissionMode::Yolo);
        for mode in PermissionMode::ALL {
            assert_eq!(
                legacy_permission(mode.auto_approve()),
                if mode == PermissionMode::Yolo {
                    PermissionMode::Yolo
                } else {
                    PermissionMode::Auto
                }
            );
        }
    }

    #[test]
    fn permission_window_isolates_background_hits_and_paste() {
        let top = Some(DialogId::Permission);
        assert!(input_routing::pointer_hit_allowed(
            view::MobileDrawer::None,
            top,
            Some(&view::Hit::PermissionRow(2))
        ));
        assert!(input_routing::pointer_hit_allowed(
            view::MobileDrawer::None,
            top,
            Some(&view::Hit::TrafficClose)
        ));
        for hit in [
            view::Hit::ToggleApprove,
            view::Hit::Composer,
            view::Hit::Allow,
            view::Hit::SettingsRow(0),
            view::Hit::ProviderRow(0),
        ] {
            assert!(!input_routing::pointer_hit_allowed(
                view::MobileDrawer::None,
                top,
                Some(&hit)
            ));
        }
        let mut input = "draft".to_owned();
        let mut preview = None;
        route_paste(
            top,
            "paste",
            PasteTargets {
                input: &mut input,
                history: &mut conversation::InputHistory::default(),
                preview: &mut preview,
                session_picker: None,
                question: None,
                add_provider: None,
                git: None,
            },
            &session_picker::PickerCoordinator::new(2),
            &[],
        );
        assert_eq!(input, "draft");
        assert!(preview.is_none());
        let mut stack = DialogStack::default();
        stack.activate(DialogId::Settings);
        stack.activate(DialogId::Permission);
        stack.sync(&[DialogId::Settings, DialogId::Permission]);
        assert_eq!(stack.top(), top);
        stack.sync(&[DialogId::Settings]);
        assert_eq!(stack.top(), Some(DialogId::Settings));
    }
}
