// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Settings dialog and command operations.

use super::*;

use std::sync::atomic::{AtomicBool, Ordering};

static FOCUS_MODE: AtomicBool = AtomicBool::new(false);
static USER_MESSAGE_TINT: AtomicBool = AtomicBool::new(true);
static MARKDOWN_BLOCK_SPACING: AtomicBool = AtomicBool::new(true);
static HIDE_EMPTY_SESSIONS: AtomicBool = AtomicBool::new(true);
static INFO_PANEL_BARS: AtomicBool = AtomicBool::new(true);

pub(crate) const SETTINGS_PAGE_COUNT: usize = 5;
pub(crate) const SETTINGS_DAEMON_PAGE: usize = 3;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum DaemonAction {
    Refresh,
    SetShadowEvaluation(bool),
    LabelShadowEvaluation {
        candidate_id: String,
        verdict: String,
    },
    Restart,
    Stop {
        stop_running: bool,
    },
}

pub(crate) fn focus_mode() -> bool {
    FOCUS_MODE.load(Ordering::Relaxed)
}

pub(crate) fn user_message_tint() -> bool {
    USER_MESSAGE_TINT.load(Ordering::Relaxed)
}

pub(crate) fn markdown_block_spacing() -> bool {
    MARKDOWN_BLOCK_SPACING.load(Ordering::Relaxed)
}

pub(crate) fn hide_empty_sessions() -> bool {
    HIDE_EMPTY_SESSIONS.load(Ordering::Relaxed)
}

pub(crate) fn info_panel_bars() -> bool {
    INFO_PANEL_BARS.load(Ordering::Relaxed)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum InputAction {
    Move(bool),
    NextPage,
    SelectPage(usize),
    Adjust(bool),
    SelectRow(usize),
    Confirm,
    Cancel,
}

pub(super) fn open_from_pointer(
    hit: Option<&view::Hit>,
    stack: &mut crate::dialogs::DialogStack,
    dialog: &mut Option<view::SettingsDialog>,
) -> bool {
    if !matches!(hit, Some(view::Hit::SidebarSettings)) {
        return false;
    }
    *dialog = Some(view::SettingsDialog::new(0));
    stack.activate(crate::dialogs::DialogId::Settings);
    true
}

pub(super) enum InputOutcome {
    Stay,
    Close,
    Saved,
    OpenOnboarding,
    Adjust { increase: bool },
    Daemon(DaemonAction),
}

impl InputAction {
    pub(super) fn key(key: KeyCode) -> Option<Self> {
        Some(match key {
            KeyCode::Up | KeyCode::Down => Self::Move(key == KeyCode::Down),
            KeyCode::Tab => Self::NextPage,
            KeyCode::Left | KeyCode::Right => Self::Adjust(key == KeyCode::Right),
            KeyCode::Enter => Self::Confirm,
            KeyCode::Esc => Self::Cancel,
            _ => return None,
        })
    }

    pub(super) fn hit(hit: Option<&view::Hit>) -> Option<Self> {
        Some(match hit? {
            view::Hit::SettingsTab(index) => Self::SelectPage(*index),
            view::Hit::SettingsRow(index) => Self::SelectRow(*index),
            _ => return None,
        })
    }

    fn apply(self, dialog: &mut view::SettingsDialog) -> InputOutcome {
        if dialog.page == SETTINGS_DAEMON_PAGE {
            return self.apply_daemon(dialog);
        }
        if dialog.page == crate::web_settings::PAGE {
            return self.apply_web(dialog);
        }
        let onboarding_row = |row| dialog.page == 0 && row == 4;
        match self {
            Self::Move(down) => dialog.move_selection(down, settings_page_len(dialog.page)),
            Self::NextPage => dialog.next_page(SETTINGS_PAGE_COUNT),
            Self::SelectPage(page) => dialog.select_page(page, SETTINGS_PAGE_COUNT),
            Self::Adjust(_) | Self::Confirm if onboarding_row(dialog.selected) => {
                return InputOutcome::OpenOnboarding;
            }
            Self::SelectRow(row) if onboarding_row(row) => return InputOutcome::OpenOnboarding,
            Self::SelectRow(row) => {
                dialog.select_row(row, settings_page_len(dialog.page));
                return InputOutcome::Adjust { increase: true };
            }
            Self::Adjust(increase) => return InputOutcome::Adjust { increase },
            Self::Confirm => return InputOutcome::Saved,
            Self::Cancel => return InputOutcome::Close,
        }
        InputOutcome::Stay
    }

    fn apply_web(self, dialog: &mut view::SettingsDialog) -> InputOutcome {
        use crate::web_settings::{RELOAD, SAVE};
        if dialog.web_editor.saving || dialog.web_editor.submit {
            return InputOutcome::Stay;
        }
        match self {
            Self::Move(down) => dialog.move_selection(down, RELOAD + 1),
            Self::Cancel if dialog.web_dirty() => dialog.web_editor = Default::default(),
            Self::Cancel => return InputOutcome::Close,
            Self::NextPage | Self::SelectPage(_) if dialog.web_dirty() => (),
            Self::NextPage => dialog.next_page(SETTINGS_PAGE_COUNT),
            Self::SelectPage(page) => dialog.select_page(page, SETTINGS_PAGE_COUNT),
            Self::Adjust(forward) => dialog.adjust_web(forward),
            Self::SelectRow(row) if row > RELOAD => (),
            Self::SelectRow(_) | Self::Confirm => {
                if let Self::SelectRow(row) = self {
                    dialog.selected = row;
                }
                if dialog.selected == RELOAD && dialog.web_status.is_some() {
                    dialog.web_session = None;
                    dialog.web_status = None;
                    dialog.web_editor = Default::default();
                } else if dialog.web_dirty() && (self == Self::Confirm || dialog.selected == SAVE) {
                    dialog.web_editor.submit = true;
                } else if dialog.selected < SAVE && self != Self::Confirm {
                    dialog.adjust_web(true);
                }
            }
        }
        InputOutcome::Stay
    }

    fn apply_daemon(self, dialog: &mut view::SettingsDialog) -> InputOutcome {
        let count = settings_page_len(SETTINGS_DAEMON_PAGE);
        match self {
            Self::Move(down) => {
                dialog.daemon_confirm = None;
                dialog.move_selection(down, count);
                InputOutcome::Stay
            }
            Self::NextPage => {
                dialog.daemon_confirm = None;
                dialog.next_page(SETTINGS_PAGE_COUNT);
                InputOutcome::Stay
            }
            Self::SelectPage(page) => {
                dialog.daemon_confirm = None;
                dialog.select_page(page, SETTINGS_PAGE_COUNT);
                InputOutcome::Stay
            }
            Self::SelectRow(row) => {
                let armed = dialog.daemon_confirm == Some(row);
                dialog.daemon_confirm = None;
                dialog.select_row(row, count);
                if row >= 10 {
                    let offset = row - 10;
                    if let Some(record) = dialog.daemon.shadow_evaluations.get(offset) {
                        return InputOutcome::Daemon(DaemonAction::LabelShadowEvaluation {
                            candidate_id: record.candidate_id.clone(),
                            verdict: cycle_shadow_verdict(record.human_verdict.as_deref(), true),
                        });
                    }
                    return InputOutcome::Stay;
                }
                if !dialog.daemon.available || dialog.daemon.loading {
                    return InputOutcome::Stay;
                }
                if row == 5 {
                    let enabled = !dialog.daemon.permission_shadow_evaluation;
                    return InputOutcome::Daemon(DaemonAction::SetShadowEvaluation(enabled));
                }
                match row {
                    6 => InputOutcome::Daemon(DaemonAction::Refresh),
                    7..=9 if armed => InputOutcome::Daemon(daemon_action_for_row(row)),
                    7..=9 => {
                        dialog.daemon_confirm = Some(row);
                        InputOutcome::Stay
                    }
                    _ => InputOutcome::Stay,
                }
            }
            Self::Adjust(forward) if dialog.selected >= 10 => {
                let offset = dialog.selected - 10;
                dialog
                    .daemon
                    .shadow_evaluations
                    .get(offset)
                    .map_or(InputOutcome::Stay, |record| {
                        InputOutcome::Daemon(DaemonAction::LabelShadowEvaluation {
                            candidate_id: record.candidate_id.clone(),
                            verdict: cycle_shadow_verdict(record.human_verdict.as_deref(), forward),
                        })
                    })
            }
            Self::Adjust(_) => InputOutcome::Stay,
            Self::Confirm if dialog.selected == 5 => InputOutcome::Daemon(
                DaemonAction::SetShadowEvaluation(!dialog.daemon.permission_shadow_evaluation),
            ),
            Self::Confirm if dialog.daemon.available && !dialog.daemon.loading => {
                let row = dialog.selected;
                match row {
                    5 => InputOutcome::Daemon(DaemonAction::SetShadowEvaluation(
                        !dialog.daemon.permission_shadow_evaluation,
                    )),
                    6 => InputOutcome::Daemon(DaemonAction::Refresh),
                    7..=9 => confirm_daemon_action(dialog, row, daemon_action_for_row(row)),
                    _ => InputOutcome::Stay,
                }
            }
            Self::Cancel => {
                if dialog.daemon_confirm.take().is_some() {
                    InputOutcome::Stay
                } else {
                    InputOutcome::Close
                }
            }
            Self::Confirm => InputOutcome::Stay,
        }
    }
}

fn cycle_shadow_verdict(current: Option<&str>, forward: bool) -> String {
    let verdicts = ["allow", "deny", "ask"];
    let index = current.and_then(|value| verdicts.iter().position(|item| *item == value));
    let next = match (index, forward) {
        (Some(index), true) => (index + 1) % verdicts.len(),
        (Some(index), false) => (index + verdicts.len() - 1) % verdicts.len(),
        (None, true) => 0,
        (None, false) => verdicts.len() - 1,
    };
    verdicts[next].to_owned()
}

fn daemon_action_for_row(row: usize) -> DaemonAction {
    match row {
        7 => DaemonAction::Restart,
        9 => DaemonAction::Stop { stop_running: true },
        _ => DaemonAction::Stop {
            stop_running: false,
        },
    }
}

fn confirm_daemon_action(
    dialog: &mut view::SettingsDialog,
    row: usize,
    action: DaemonAction,
) -> InputOutcome {
    if dialog.daemon_confirm == Some(row) {
        dialog.daemon_confirm = None;
        InputOutcome::Daemon(action)
    } else {
        dialog.daemon_confirm = Some(row);
        InputOutcome::Stay
    }
}

pub(super) struct Values<'a> {
    pub reduce_motion: &'a mut bool,
    pub message_roles: &'a mut bool,
    pub permission: &'a mut PermissionMode,
    pub hide_tools: &'a mut bool,
    pub model: &'a mut String,
    pub provider: &'a mut String,
}

pub(super) fn handle_input(
    action: InputAction,
    slot: &mut Option<view::SettingsDialog>,
    preferences: &dyn display_preferences::DisplayPreferencesBackend,
    values: Values<'_>,
    status: &mut String,
    daemon_action: &mut Option<DaemonAction>,
) -> bool {
    let Some(dialog) = slot.as_mut() else {
        return false;
    };
    match action.apply(dialog) {
        InputOutcome::Stay => {}
        InputOutcome::Close => *slot = None,
        InputOutcome::Saved => {
            *slot = None;
            *status = "设置已保存".to_owned();
        }
        InputOutcome::OpenOnboarding => return true,
        InputOutcome::Daemon(DaemonAction::SetShadowEvaluation(enabled)) => {
            match preferences.set_permission_shadow_evaluation(enabled) {
                Ok(()) => {
                    dialog.daemon.permission_shadow_evaluation = enabled;
                    *status = format!(
                        "影子评估已{}，仅记录，不影响权限决定",
                        if enabled { "开启" } else { "关闭" }
                    );
                }
                Err(error) => *status = format!("保存设置失败：{error}"),
            }
        }
        InputOutcome::Daemon(DaemonAction::LabelShadowEvaluation {
            candidate_id,
            verdict,
        }) => match preferences.label_permission_shadow_evaluation(&candidate_id, &verdict) {
            Ok(()) => {
                if let Ok(records) = preferences.permission_shadow_evaluations() {
                    dialog.daemon.shadow_evaluations = records;
                }
                *status = format!("人工影子标签已记为 {verdict}");
            }
            Err(error) => *status = format!("标注失败：{error}"),
        },
        InputOutcome::Daemon(action) => *daemon_action = Some(action),
        InputOutcome::Adjust { increase } => {
            if let Err(error) = apply_settings_row(
                preferences,
                values.reduce_motion,
                values.message_roles,
                dialog.page,
                dialog.selected,
                increase,
                values.permission,
                values.hide_tools,
                values.model,
                values.provider,
            ) {
                *status = format!("保存设置失败：{error}");
            }
        }
    }
    false
}

pub(super) fn dispatch_input(
    action: InputAction,
    top: Option<crate::dialogs::DialogId>,
    slot: &mut Option<view::SettingsDialog>,
    stack: &mut crate::dialogs::DialogStack,
    onboarding: &mut Option<crate::onboarding::Onboarding>,
    preferences: &dyn display_preferences::DisplayPreferencesBackend,
    mut values: Values<'_>,
    status: &mut String,
    persist_permission: bool,
    display_preferences: &dyn display_preferences::DisplayPreferencesBackend,
) -> bool {
    let previous_permission = *values.permission;
    let mut daemon_action = None;
    let handled = dispatch_input_with(
        action,
        top,
        slot,
        stack,
        onboarding,
        preferences,
        &mut values,
        status,
        &mut daemon_action,
    );
    if handled && persist_permission && *values.permission != previous_permission {
        if let Err(error) = display_preferences.set_permission_mode(*values.permission) {
            *status = permission_change_status(*values.permission, Some(&error));
        } else {
            *status = permission_change_status(*values.permission, None);
        }
    }
    handled
}

#[allow(clippy::too_many_arguments)]
pub(super) fn dispatch_input_with(
    action: InputAction,
    top: Option<crate::dialogs::DialogId>,
    slot: &mut Option<view::SettingsDialog>,
    stack: &mut crate::dialogs::DialogStack,
    onboarding: &mut Option<crate::onboarding::Onboarding>,
    preferences: &dyn display_preferences::DisplayPreferencesBackend,
    values: &mut Values<'_>,
    status: &mut String,
    daemon_action: &mut Option<DaemonAction>,
) -> bool {
    if top != Some(crate::dialogs::DialogId::Settings) || slot.is_none() {
        return false;
    }
    if let Some(dialog) = slot.as_mut()
        && dialog.page == SETTINGS_DAEMON_PAGE
        && let Ok(enabled) = preferences.permission_shadow_evaluation()
    {
        dialog.daemon.permission_shadow_evaluation = enabled;
        if let Ok(records) = preferences.permission_shadow_evaluations() {
            dialog.daemon.shadow_evaluations = records;
        }
    }
    if handle_input(
        action,
        slot,
        preferences,
        Values {
            reduce_motion: values.reduce_motion,
            message_roles: values.message_roles,
            permission: values.permission,
            hide_tools: values.hide_tools,
            model: values.model,
            provider: values.provider,
        },
        status,
        daemon_action,
    ) {
        stack.activate(crate::dialogs::DialogId::Onboarding);
        *onboarding = Some(crate::onboarding::Onboarding::new(false));
    }
    true
}

pub(super) fn dispatch_pointer(
    hit: Option<&view::Hit>,
    top: Option<crate::dialogs::DialogId>,
    slot: &mut Option<view::SettingsDialog>,
    stack: &mut crate::dialogs::DialogStack,
    onboarding: &mut Option<crate::onboarding::Onboarding>,
    preferences: &dyn display_preferences::DisplayPreferencesBackend,
    mut values: Values<'_>,
    status: &mut String,
    persist_permission: bool,
    display_preferences: &dyn display_preferences::DisplayPreferencesBackend,
) -> bool {
    let previous_permission = *values.permission;
    let mut daemon_action = None;
    let handled = dispatch_pointer_with(
        hit,
        top,
        slot,
        stack,
        onboarding,
        preferences,
        &mut values,
        status,
        &mut daemon_action,
    );
    if handled && persist_permission && *values.permission != previous_permission {
        if let Err(error) = display_preferences.set_permission_mode(*values.permission) {
            *status = permission_change_status(*values.permission, Some(&error));
        } else {
            *status = permission_change_status(*values.permission, None);
        }
    }
    handled
}

fn permission_change_status(mode: PermissionMode, save_error: Option<&str>) -> String {
    let changed = crate::i18n::permission_changed(mode);
    let warning = if mode == PermissionMode::Yolo {
        format!("⚠ {changed} · 跳过操作审批")
    } else {
        changed
    };
    match save_error {
        Some(error) => format!("{warning}，但保存失败：{error}"),
        None => warning,
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn dispatch_pointer_with(
    hit: Option<&view::Hit>,
    top: Option<crate::dialogs::DialogId>,
    slot: &mut Option<view::SettingsDialog>,
    stack: &mut crate::dialogs::DialogStack,
    onboarding: &mut Option<crate::onboarding::Onboarding>,
    preferences: &dyn display_preferences::DisplayPreferencesBackend,
    values: &mut Values<'_>,
    status: &mut String,
    daemon_action: &mut Option<DaemonAction>,
) -> bool {
    let Some(action) = InputAction::hit(hit) else {
        return false;
    };
    dispatch_input_with(
        action,
        top,
        slot,
        stack,
        onboarding,
        preferences,
        values,
        status,
        daemon_action,
    )
}

pub(crate) fn settings_page_len(page: usize) -> usize {
    match page {
        0 => 5,
        1 => 10,
        crate::web_settings::PAGE => crate::web_settings::ROWS,
        SETTINGS_DAEMON_PAGE => 13,
        _ => 4,
    }
}

#[cfg(test)]
mod input_tests {
    use super::*;

    #[test]
    fn web_settings_are_explicit_versioned_and_workspace_scoped() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let create = |path: &std::path::Path| {
            crate::create_session(&runtime, path, blora_types::Mode::Code, None).unwrap()
        };
        let session = create(dir.path());
        let mut dialog = view::SettingsDialog::new(crate::web_settings::PAGE);
        dialog.web_session = Some(session.clone());
        dialog.finish_web(Ok(runtime.web_access_status(&session).unwrap()));
        assert_eq!(dialog.web_rows(0).len(), settings_page_len(dialog.page));
        InputAction::Adjust(false).apply(&mut dialog);
        assert!(dialog.web_dirty());
        assert!(dialog.take_web_update().is_none());
        InputAction::Cancel.apply(&mut dialog);
        assert!(!dialog.web_dirty());
        for row in 0..=1 {
            dialog.selected = row;
            if dialog.web_rows(0)[row].1 == "继承策略" {
                InputAction::Adjust(true).apply(&mut dialog);
            } else {
                assert_eq!(dialog.web_rows(0)[row].1, "启用 · 先询问");
                InputAction::Adjust(false).apply(&mut dialog);
            }
        }
        for row in 2..=crate::web_settings::SAVE {
            InputAction::SelectRow(row).apply(&mut dialog);
        }
        let update = dialog.take_web_update().unwrap();
        assert_eq!(
            update,
            serde_json::json!({"version":0,"search":"deny","fetch":"deny","backend":"hosted","background":true,"fallback":true})
        );
        InputAction::Confirm.apply(&mut dialog);
        assert!(dialog.take_web_update().is_none());
        dialog.finish_web(Ok(runtime.set_web_access(&session, &update).unwrap()));
        assert!(dialog.web_editor.saved);
        assert_eq!(
            runtime.web_access_status(&create(dir.path())).unwrap()["backend"],
            "hosted"
        );
        let other = tempfile::tempdir().unwrap();
        assert_eq!(
            runtime.web_access_status(&create(other.path())).unwrap()["backend"],
            "auto"
        );
        InputAction::Move(false).apply(&mut dialog);
        InputAction::Adjust(false).apply(&mut dialog);
        InputAction::Confirm.apply(&mut dialog);
        assert_eq!(dialog.take_web_update().unwrap()["version"], 1);
        dialog.finish_web(Err("conflict".into()));
        assert!(!dialog.web_editor.saved);
        InputAction::SelectRow(crate::web_settings::RELOAD).apply(&mut dialog);
        assert!(dialog.web_session.is_none());
    }

    #[test]
    fn sidebar_pointer_open_commits_settings_and_stack_atomically() {
        let mut stack = crate::dialogs::DialogStack::default();
        let mut dialog = None;
        assert!(!open_from_pointer(
            Some(&view::Hit::ProviderTarget),
            &mut stack,
            &mut dialog,
        ));
        assert!(dialog.is_none());
        assert_eq!(stack.top(), None);
        assert!(open_from_pointer(
            Some(&view::Hit::SidebarSettings),
            &mut stack,
            &mut dialog,
        ));
        assert_eq!(stack.top(), Some(crate::dialogs::DialogId::Settings));
        assert_eq!(dialog.unwrap().selected, 0);
    }

    #[test]
    fn onboarding_activation_does_not_change_settings_selection() {
        let mut dialog = view::SettingsDialog {
            selected: 1,
            ..view::SettingsDialog::new(0)
        };
        let action = InputAction::hit(Some(&view::Hit::SettingsRow(4))).unwrap();
        assert!(matches!(
            action.apply(&mut dialog),
            InputOutcome::OpenOnboarding
        ));
        assert_eq!(dialog.selected, 1);
        InputAction::SelectRow(3).apply(&mut dialog);
        assert_eq!(dialog.selected, 3);
        InputAction::Move(true).apply(&mut dialog);
        assert!(matches!(
            InputAction::Confirm.apply(&mut dialog),
            InputOutcome::OpenOnboarding
        ));
        assert!(matches!(
            InputAction::Adjust(false).apply(&mut dialog),
            InputOutcome::OpenOnboarding
        ));
        InputAction::NextPage.apply(&mut dialog);
        assert_eq!((dialog.page, dialog.selected), (1, 0));
        assert!(matches!(
            InputAction::Confirm.apply(&mut dialog),
            InputOutcome::Saved
        ));
    }

    #[test]
    fn settings_dispatch_gates_modal_and_commits_onboarding_transition() {
        let runtime =
            blora_runtime::Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let mut settings = Some(view::SettingsDialog::new(0));
        let mut stack = crate::dialogs::DialogStack::default();
        stack.activate(crate::dialogs::DialogId::Settings);
        let mut onboarding = None;
        let mut status = String::new();
        let mut reduce_motion = false;
        let mut message_roles = true;
        let mut permission = PermissionMode::Ask;
        let mut hide_tools = false;
        let mut model = String::new();
        let mut provider = String::new();
        assert!(!dispatch_input(
            InputAction::SelectRow(4),
            Some(crate::dialogs::DialogId::Git),
            &mut settings,
            &mut stack,
            &mut onboarding,
            &runtime,
            Values {
                reduce_motion: &mut reduce_motion,
                message_roles: &mut message_roles,
                permission: &mut permission,
                hide_tools: &mut hide_tools,
                model: &mut model,
                provider: &mut provider,
            },
            &mut status,
            true,
            &runtime,
        ));
        assert!(onboarding.is_none());
        assert!(dispatch_input(
            InputAction::SelectRow(4),
            Some(crate::dialogs::DialogId::Settings),
            &mut settings,
            &mut stack,
            &mut onboarding,
            &runtime,
            Values {
                reduce_motion: &mut reduce_motion,
                message_roles: &mut message_roles,
                permission: &mut permission,
                hide_tools: &mut hide_tools,
                model: &mut model,
                provider: &mut provider,
            },
            &mut status,
            true,
            &runtime,
        ));
        assert_eq!(stack.top(), Some(crate::dialogs::DialogId::Onboarding));
        assert!(onboarding.is_some());
        assert_eq!(settings.as_ref().unwrap().selected, 0);
    }

    #[test]
    fn daemon_stop_requires_a_second_enter_and_escape_cancels_it() {
        let mut dialog = view::SettingsDialog::with_daemon(3, "127.0.0.1:8787".to_owned());
        dialog.selected = 8;
        assert!(matches!(
            InputAction::Confirm.apply(&mut dialog),
            InputOutcome::Stay
        ));
        assert_eq!(dialog.daemon_confirm, Some(8));
        assert!(matches!(
            InputAction::Cancel.apply(&mut dialog),
            InputOutcome::Stay
        ));
        assert_eq!(dialog.daemon_confirm, None);
        assert!(matches!(
            InputAction::Cancel.apply(&mut dialog),
            InputOutcome::Close
        ));
        InputAction::Confirm.apply(&mut dialog);
        assert!(matches!(
            InputAction::Confirm.apply(&mut dialog),
            InputOutcome::Daemon(DaemonAction::Stop {
                stop_running: false
            })
        ));
        assert_eq!(dialog.daemon_confirm, None);
    }

    #[test]
    fn daemon_actions_are_ignored_when_the_tui_has_no_client() {
        let mut dialog = view::SettingsDialog::new(SETTINGS_DAEMON_PAGE);
        dialog.selected = 7;
        assert!(matches!(
            InputAction::Confirm.apply(&mut dialog),
            InputOutcome::Stay
        ));
        assert_eq!(dialog.daemon_confirm, None);
    }

    #[test]
    fn daemon_page_refresh_and_restart_dispatch_actions() {
        let mut dialog = view::SettingsDialog::with_daemon(SETTINGS_DAEMON_PAGE, "x".to_owned());
        dialog.selected = 6;
        assert!(matches!(
            InputAction::Confirm.apply(&mut dialog),
            InputOutcome::Daemon(DaemonAction::Refresh)
        ));
        dialog.selected = 7;
        InputAction::Confirm.apply(&mut dialog);
        assert!(matches!(
            InputAction::Confirm.apply(&mut dialog),
            InputOutcome::Daemon(DaemonAction::Restart)
        ));
        assert_eq!(settings_page_len(SETTINGS_DAEMON_PAGE), 13);
    }

    #[test]
    fn shadow_settings_toggle_and_label_rows_dispatch_without_approval() {
        let mut dialog = view::SettingsDialog::with_daemon(SETTINGS_DAEMON_PAGE, "x".to_owned());
        dialog.selected = 5;
        assert!(matches!(
            InputAction::Confirm.apply(&mut dialog),
            InputOutcome::Daemon(DaemonAction::SetShadowEvaluation(true))
        ));
        dialog
            .daemon
            .shadow_evaluations
            .push(crate::daemon_client::PermissionShadowEvaluation {
                candidate_id: "0123456789abcdef".to_owned(),
                capability: "shell".to_owned(),
                shadow_verdict: "ask".to_owned(),
                human_verdict: None,
                provider: "p".to_owned(),
                model: "m".to_owned(),
                elapsed_ms: 1,
                policy_version: 1,
                created_at: "now".to_owned(),
            });
        dialog.selected = 10;
        assert!(
            matches!(InputAction::Adjust(true).apply(&mut dialog), InputOutcome::Daemon(DaemonAction::LabelShadowEvaluation { verdict, .. }) if verdict == "allow")
        );
    }

    #[test]
    fn moving_selection_clears_pending_daemon_confirmation() {
        let mut dialog = view::SettingsDialog::with_daemon(SETTINGS_DAEMON_PAGE, "x".to_owned());
        dialog.selected = 8;
        InputAction::Confirm.apply(&mut dialog);
        assert_eq!(dialog.daemon_confirm, Some(8));
        InputAction::Move(false).apply(&mut dialog);
        assert_eq!(dialog.daemon_confirm, None);
        assert_eq!(dialog.selected, 7);
    }
}

pub(super) fn apply_settings_row(
    preferences: &dyn display_preferences::DisplayPreferencesBackend,
    reduce_motion: &mut bool,
    message_roles: &mut bool,
    page: usize,
    selected: usize,
    increase: bool,
    permission_mode: &mut PermissionMode,
    hide_tools: &mut bool,
    model: &mut String,
    provider: &mut String,
) -> Result<()> {
    match (page, selected) {
        (1, 0) => {
            let palettes = theme::Palette::ALL;
            let current = palettes
                .iter()
                .position(|item| *item == theme::palette())
                .unwrap_or(0);
            let next = if increase {
                (current + 1) % palettes.len()
            } else {
                (current + palettes.len() - 1) % palettes.len()
            };
            let _ = apply_theme_pref(theme::ThemePref {
                palette: palettes[next],
                scheme: theme::scheme(),
            });
        }
        (1, 1) => {
            let schemes = [
                theme::Scheme::Auto,
                theme::Scheme::Light,
                theme::Scheme::Dark,
                theme::Scheme::Plain,
            ];
            let current = schemes
                .iter()
                .position(|item| *item == theme::scheme())
                .unwrap_or(0);
            let next = if increase {
                (current + 1) % schemes.len()
            } else {
                (current + schemes.len() - 1) % schemes.len()
            };
            let _ = apply_theme_pref(theme::ThemePref {
                palette: theme::palette(),
                scheme: schemes[next],
            });
        }
        (1, 2) => {
            let enabled = !*reduce_motion;
            preferences
                .set_reduce_motion(enabled)
                .map_err(blora_types::BloraError::Other)?;
            *reduce_motion = enabled;
        }
        (1, 4) => {
            let enabled = !*message_roles;
            preferences
                .set_message_roles(enabled)
                .map_err(blora_types::BloraError::Other)?;
            *message_roles = enabled;
        }
        (1, 5) => {
            let next = !focus_mode();
            FOCUS_MODE.store(next, Ordering::Relaxed);
        }
        (1, 6) => {
            let next = !user_message_tint();
            USER_MESSAGE_TINT.store(next, Ordering::Relaxed);
        }
        (1, 7) => {
            let next = !markdown_block_spacing();
            MARKDOWN_BLOCK_SPACING.store(next, Ordering::Relaxed);
        }
        (1, 8) => {
            let next = !hide_empty_sessions();
            HIDE_EMPTY_SESSIONS.store(next, Ordering::Relaxed);
        }
        (1, 9) => {
            let next = !info_panel_bars();
            INFO_PANEL_BARS.store(next, Ordering::Relaxed);
        }
        (0, 0) => {
            *permission_mode = if increase {
                permission_mode.cycle()
            } else {
                match *permission_mode {
                    PermissionMode::Auto => PermissionMode::Yolo,
                    PermissionMode::AutoEdit => PermissionMode::Auto,
                    PermissionMode::Ask => PermissionMode::AutoEdit,
                    PermissionMode::Plan => PermissionMode::Ask,
                    PermissionMode::Yolo => PermissionMode::Plan,
                }
            };
        }
        (0, 1) => *hide_tools = if increase { true } else { !*hide_tools },
        (2, 0) => provider.clear(),
        (2, 1) => model.clear(),
        _ => {}
    }
    Ok(())
}

pub(super) fn apply_settings(
    preferences: &dyn display_preferences::DisplayPreferencesBackend,
    reduce_motion: &mut bool,
    message_roles: &mut bool,
    args: &str,
    permission_mode: &mut PermissionMode,
    hide_tools: &mut bool,
    model: &mut String,
    provider: &mut String,
) -> SlashOutcome {
    let args = args.trim();
    if args.is_empty() {
        return panel(
            "settings",
            settings_text(
                *message_roles,
                *reduce_motion,
                *permission_mode,
                *hide_tools,
                model,
                provider,
            ),
        );
    }
    let Some((key, value)) = args.split_once('=') else {
        return SlashOutcome::Status("用法：/settings [theme=珊瑚|scheme=dark|permission=default|auto-approve=on|hide-tools=on|message-roles=off|reduce-motion=on|provider=名称|model=名称]".to_owned());
    };
    let key = key.trim().to_ascii_lowercase();
    let value = value.trim();
    if value.is_empty() {
        return SlashOutcome::Status("设置值不能为空".to_owned());
    }
    match key.as_str() {
        "theme" | "palette" => match theme::Palette::parse(value) {
            Some(palette) => {
                let scheme = theme::scheme();
                SlashOutcome::Status(apply_theme_pref(theme::ThemePref { palette, scheme }))
            }
            None => SlashOutcome::Status(
                "可用主题：coral、indigo、graphite、mono、circuit、dusk".to_owned(),
            ),
        },
        "scheme" | "color-scheme" => match theme::Scheme::parse(value) {
            Some(scheme) => {
                let palette = theme::palette();
                SlashOutcome::Status(apply_theme_pref(theme::ThemePref { palette, scheme }))
            }
            None => SlashOutcome::Status("可用配色模式：auto、dark、light、plain".to_owned()),
        },
        "permission" | "permission-mode" => match PermissionMode::parse(value) {
            Some(mode) => {
                *permission_mode = mode;
                SlashOutcome::Status(i18n::permission_changed(mode))
            }
            None => SlashOutcome::Status(
                crate::slash_commands::PERMISSION_USAGE.to_owned(),
            ),
        },
        "auto-approve" => match parse_setting_bool(value) {
            Some(enabled) => {
                let mode = legacy_permission(enabled);
                *permission_mode = mode;
                SlashOutcome::Status(format!("auto-approve={enabled}"))
            }
            None => SlashOutcome::Status("布尔设置使用 on 或 off".to_owned()),
        },
        "auto" => match parse_setting_bool(value) {
            Some(false) => {
                *permission_mode = PermissionMode::Auto;
                SlashOutcome::Status(i18n::permission_changed(*permission_mode))
            }
            _ => SlashOutcome::Status("旧 auto 开关已停用；请使用 /settings permission=auto 自动模式，或 /yes 显式开启全自动".to_owned()),
        },
        "hide-tools" | "tools" => match parse_setting_bool(value) {
            Some(enabled) => {
                *hide_tools = enabled;
                SlashOutcome::Status(format!("hide-tools={enabled}"))
            }
            None => SlashOutcome::Status("布尔设置使用 on 或 off".to_owned()),
        },
        "reduce-motion" => match parse_setting_bool(value) {
            Some(enabled) => match preferences.set_reduce_motion(enabled) {
                Ok(()) => {
                    *reduce_motion = enabled;
                    SlashOutcome::Status(format!("reduce-motion={enabled}"))
                }
                Err(err) => SlashOutcome::Status(format!("保存动画设置失败：{err}")),
            },
            None => SlashOutcome::Status("布尔设置使用 on 或 off".to_owned()),
        },
        "message-roles" => match parse_setting_bool(value) {
            Some(enabled) => match preferences.set_message_roles(enabled) {
                Ok(()) => {
                    *message_roles = enabled;
                    SlashOutcome::Status(format!("message-roles={enabled}"))
                }
                Err(err) => SlashOutcome::Status(format!("保存消息角色标记失败：{err}")),
            },
            None => SlashOutcome::Status("布尔设置使用 on 或 off".to_owned()),
        },
        "provider" => {
            *provider = value.to_owned();
            SlashOutcome::Status(format!("provider={provider}"))
        }
        "model" => {
            *model = value.to_owned();
            SlashOutcome::Status(format!("model={model}"))
        }
        _ => SlashOutcome::Status(format!("未知设置：{key}")),
    }
}

pub(super) fn parse_setting_bool(value: &str) -> Option<bool> {
    match value.to_ascii_lowercase().as_str() {
        "on" | "true" | "1" | "yes" | "是" | "开启" => Some(true),
        "off" | "false" | "0" | "no" | "否" | "关闭" => Some(false),
        _ => None,
    }
}

pub(super) fn settings_text(
    message_roles: bool,
    reduce_motion: bool,
    permission_mode: PermissionMode,
    hide_tools: bool,
    model: &str,
    provider: &str,
) -> String {
    format!(
        "当前设置\ntheme={}\nscheme={}\npermission={permission_mode}\nhide-tools={hide_tools}\nmessage-roles={message_roles}\nreduce-motion={reduce_motion}\nprovider={}\nmodel={}\n\n修改示例：/settings theme=indigo、/settings permission=acceptEdits",
        theme::palette().as_str(),
        theme::scheme().as_str(),
        if provider.is_empty() {
            "(默认)"
        } else {
            provider
        },
        if model.is_empty() { "(默认)" } else { model },
    )
}

#[cfg(test)]
mod appearance_settings_tests {
    use super::*;

    #[test]
    fn appearance_toggles_flip_ui_preferences() {
        let runtime =
            blora_runtime::Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let initial_focus = focus_mode();
        let initial_tint = user_message_tint();
        let initial_spacing = markdown_block_spacing();
        let initial_hide = hide_empty_sessions();
        let initial_bars = info_panel_bars();

        for (row, expected) in [
            (5, !initial_focus),
            (6, !initial_tint),
            (7, !initial_spacing),
            (8, !initial_hide),
            (9, !initial_bars),
        ] {
            apply_settings_row(
                &runtime,
                &mut false,
                &mut true,
                1,
                row,
                true,
                &mut PermissionMode::Ask,
                &mut false,
                &mut String::new(),
                &mut String::new(),
            )
            .unwrap();
            let actual = match row {
                5 => focus_mode(),
                6 => user_message_tint(),
                7 => markdown_block_spacing(),
                8 => hide_empty_sessions(),
                9 => info_panel_bars(),
                _ => unreachable!(),
            };
            assert_eq!(actual, expected, "row {row}");
        }

        // Restore defaults so parallel tests see the standard state.
        FOCUS_MODE.store(initial_focus, Ordering::Relaxed);
        USER_MESSAGE_TINT.store(initial_tint, Ordering::Relaxed);
        MARKDOWN_BLOCK_SPACING.store(initial_spacing, Ordering::Relaxed);
        HIDE_EMPTY_SESSIONS.store(initial_hide, Ordering::Relaxed);
        INFO_PANEL_BARS.store(initial_bars, Ordering::Relaxed);
    }
}
