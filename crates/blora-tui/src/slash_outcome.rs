// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Apply slash outcomes and manage execution-harness commands.

use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HarnessCommandAction {
    Ignore,
    Busy,
    OpenPicker,
}

fn harness_command_action(command: &str, foreground_running: bool) -> HarnessCommandAction {
    if command.trim() != "/harness" {
        HarnessCommandAction::Ignore
    } else if foreground_running {
        HarnessCommandAction::Busy
    } else {
        HarnessCommandAction::OpenPicker
    }
}

pub(super) struct SubmissionContext<'a> {
    pub selected_command: Option<String>,
    pub input: &'a mut String,
    pub suggestions: &'a [&'a slash::SlashCommand],
    pub selected: &'a mut usize,
    pub foreground_running: bool,
    pub current_harness: blora_types::HarnessKind,
    pub stack: &'a mut DialogStack,
    pub harness_dialog: &'a mut Option<view::HarnessDialog>,
    pub status: &'a mut String,
}

pub(super) fn prepare_submission(context: SubmissionContext<'_>) -> Option<String> {
    let SubmissionContext {
        selected_command,
        input,
        suggestions,
        selected,
        foreground_running,
        current_harness,
        stack,
        harness_dialog,
        status,
    } = context;
    let command = if let Some(command) = selected_command {
        command
    } else {
        let slash::SubmitAction::Execute(command) = slash::submit(input, suggestions, selected)
        else {
            return None;
        };
        command
    };
    prepare_command(
        command,
        foreground_running,
        current_harness,
        stack,
        harness_dialog,
        status,
    )
}

pub(super) fn prepare_selected_or_submission(context: SubmissionContext<'_>) -> Option<String> {
    prepare_submission(context)
}

pub(super) fn prepare_command(
    command: String,
    foreground_running: bool,
    current_harness: blora_types::HarnessKind,
    stack: &mut DialogStack,
    harness_dialog: &mut Option<view::HarnessDialog>,
    status: &mut String,
) -> Option<String> {
    match harness_command_action(&command, foreground_running) {
        HarnessCommandAction::Ignore => Some(command),
        HarnessCommandAction::Busy => {
            *status = i18n::tr(
                "harness.running",
                "前台运行中不能切换执行内核，请先取消或等待完成",
            );
            None
        }
        HarnessCommandAction::OpenPicker => {
            *harness_dialog = Some(view::HarnessDialog::new(current_harness));
            stack.activate(DialogId::Harness);
            None
        }
    }
}

pub(super) enum SlashOutcome {
    Status(String),
    Panel {
        status: String,
        body: String,
    },
    Login,
    Onboarding,
    /// Open the model-provider switch dialog.
    ProviderDialog,
    /// Open the color-scheme picker.
    ThemeDialog,
    /// Open the CrewRouter connector wizard.
    ConnectDialog,
    /// Open the settings dialog.
    SettingsDialog,
    /// Open the centered session picker palette.
    SessionPicker,
    /// Open the current session's subagent activity panel.
    AgentsPanel {
        show_all: bool,
    },
    LoggedOut(String),
    Quit,
}

pub(super) fn allow_quit(
    outcome: &SlashOutcome,
    source: &foreground_run::SubmitSource,
    cancel: &CancelToken,
    guard_file_leave: impl FnOnce() -> bool,
) -> bool {
    if !matches!(outcome, SlashOutcome::Quit) {
        return true;
    }
    if matches!(source, foreground_run::SubmitSource::Mouse) {
        cancel.cancel();
    }
    guard_file_leave()
}

pub(super) enum CommitResult {
    Blocked,
    Applied(bool),
}

pub(super) fn commit(
    outcome: SlashOutcome,
    source: &foreground_run::SubmitSource,
    context: SlashApplyContext<'_>,
    guard_file_leave: impl FnOnce() -> bool,
) -> CommitResult {
    let cancel = context.cancel;
    if !allow_quit(&outcome, source, cancel, guard_file_leave) {
        return CommitResult::Blocked;
    }
    CommitResult::Applied(apply_slash(outcome, context))
}

pub(super) fn panel(status: impl Into<String>, body: impl Into<String>) -> SlashOutcome {
    SlashOutcome::Panel {
        status: status.into(),
        body: clipboard::clip_text(&body.into(), 40),
    }
}

pub(super) fn apply_slash(outcome: SlashOutcome, context: SlashApplyContext<'_>) -> bool {
    let SlashApplyContext {
        dialog_stack,
        settings_dialog,
        cancel,
        notice,
        status,
        provider_dialog,
        provider_override,
        model_override,
        logged_in,
        theme_dialog,
        connect_dialog,
        passport_user_token,
        passport_username,
        passport_needs_login,
        onboarding,
        right_panel,
    } = context;
    match outcome {
        SlashOutcome::Quit => {
            cancel.cancel();
            true
        }
        SlashOutcome::Status(text) => {
            *notice = None;
            *status = text;
            false
        }
        SlashOutcome::Panel { status: text, body } => {
            *status = text;
            *notice = Some(body);
            false
        }
        SlashOutcome::Login => {
            dialog_stack.activate(DialogId::Onboarding);
            *onboarding = Some(onboarding::Onboarding::new(true));
            false
        }
        SlashOutcome::Onboarding => {
            dialog_stack.activate(DialogId::Onboarding);
            *onboarding = Some(onboarding::Onboarding::new(false));
            false
        }
        SlashOutcome::ProviderDialog => {
            dialog_stack.activate(DialogId::Provider);
            *provider_dialog = Some(open_provider_dialog(
                provider_override,
                model_override,
                logged_in,
            ));
            false
        }
        SlashOutcome::ThemeDialog => {
            dialog_stack.activate(DialogId::Theme);
            *theme_dialog = Some(open_theme_dialog());
            false
        }
        SlashOutcome::ConnectDialog => {
            dialog_stack.activate(DialogId::Connect);
            *connect_dialog = Some(connect_wizard::open_connect_dialog(None));
            false
        }
        SlashOutcome::SettingsDialog => {
            dialog_stack.activate(DialogId::Settings);
            *settings_dialog = Some(view::SettingsDialog::new(0));
            false
        }
        SlashOutcome::SessionPicker => false,
        SlashOutcome::AgentsPanel { show_all } => {
            right_panel.open_agents(show_all);
            *status = i18n::tr("right.agents", "子代理");
            false
        }
        SlashOutcome::LoggedOut(text) => {
            *notice = None;
            *status = text;
            *passport_user_token = None;
            *passport_username = crate::provider_dialog::fallback_username(
                &std::env::current_dir().unwrap_or_default(),
            );
            *passport_needs_login = true;
            false
        }
    }
}

pub(super) struct SlashApplyContext<'a> {
    pub right_panel: &'a mut super::right_panel::RightPanel,
    pub dialog_stack: &'a mut DialogStack,
    pub settings_dialog: &'a mut Option<view::SettingsDialog>,
    pub cancel: &'a CancelToken,
    pub notice: &'a mut Option<String>,
    pub status: &'a mut String,
    pub provider_dialog: &'a mut Option<view::ProviderDialog>,
    pub provider_override: &'a str,
    pub model_override: &'a str,
    pub logged_in: bool,
    pub theme_dialog: &'a mut Option<view::ThemeDialog>,
    pub connect_dialog: &'a mut Option<view::ConnectDialog>,
    pub passport_user_token: &'a mut Option<String>,
    pub passport_username: &'a mut String,
    pub passport_needs_login: &'a mut bool,
    pub onboarding: &'a mut Option<onboarding::Onboarding>,
}

pub(super) fn passport_display_name(user: &blora_storage::UserRecord) -> Option<String> {
    user.passport_nickname
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .or(user.passport_username.as_deref())
        .map(ToOwned::to_owned)
}

pub(super) fn change_harness(
    runtime: &Runtime,
    session: Option<&SessionId>,
    kind: blora_types::HarnessKind,
    running: bool,
) -> String {
    if running {
        return i18n::tr(
            "harness.running",
            "前台运行中不能切换执行内核，请先取消或等待完成",
        );
    }
    if blora_harness::detect(kind).is_none() {
        return i18n::tr("harness.missing", "未安装");
    }
    let Some(session) = session else {
        return i18n::tr("harness.no_session", "请先创建会话");
    };
    match runtime.set_session_harness(session, kind) {
        Ok(()) => format!(
            "{}: {}",
            i18n::tr("harness.title", "执行内核"),
            kind.display_name()
        ),
        Err(err) => err.to_string(),
    }
}

pub(super) fn steer_queued(kind: blora_types::HarnessKind) -> String {
    if kind == blora_types::HarnessKind::Blora {
        i18n::tr("harness.native_queue", "已排队插话，将在下一轮送达")
    } else {
        i18n::tr(
            "harness.external_queue",
            "已排队，将在当前外部请求结束后发送；不支持即时插话",
        )
    }
}

#[cfg(test)]
mod passport_login_tests {
    use super::passport_login_required;

    #[test]
    fn requires_login_for_default_passport_without_token() {
        assert!(passport_login_required("", None));
        assert!(passport_login_required("Bloret PassPort", None));
        assert!(!passport_login_required("", Some("token")));
    }

    #[test]
    fn only_usable_old_credentials_bypass_first_use() {
        let runtime =
            blora_runtime::Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let expiry = chrono::Utc::now() + chrono::Duration::hours(1);
        let user = runtime
            .upsert_passport_user("valid", None, None, None, Some("token"), None, Some(expiry))
            .unwrap();
        assert_eq!(
            super::usable_passport_token(&runtime, &user)
                .unwrap()
                .as_deref(),
            Some("token")
        );
        assert!(!super::onboarding::needs_onboarding(0, true));
        let expired = runtime
            .upsert_passport_user(
                "expired",
                None,
                None,
                None,
                Some("token"),
                None,
                Some(chrono::Utc::now() - chrono::Duration::hours(1)),
            )
            .unwrap();
        assert!(
            super::usable_passport_token(&runtime, &expired)
                .unwrap()
                .is_none()
        );
        assert!(super::onboarding::needs_onboarding(0, false));
    }

    #[test]
    fn allows_explicit_provider_without_passport_token() {
        assert!(!passport_login_required("crewrouter", None));
        assert!(!passport_login_required("scripted", None));
    }
}

#[cfg(test)]
mod harness_command_tests {
    use super::*;

    #[test]
    fn slash_quit_preserves_cancellation_order_when_editor_blocks_exit() {
        use foreground_run::SubmitSource;
        for (source, cancels_first) in
            [(SubmitSource::Keyboard, false), (SubmitSource::Mouse, true)]
        {
            let cancel = CancelToken::new();
            assert!(!allow_quit(&SlashOutcome::Quit, &source, &cancel, || {
                assert_eq!(cancel.is_cancelled(), cancels_first);
                false
            }));
            assert_eq!(cancel.is_cancelled(), cancels_first);
            assert!(allow_quit(
                &SlashOutcome::Status(String::new()),
                &source,
                &cancel,
                || panic!("not quitting")
            ));
        }
    }

    #[test]
    fn commit_applies_non_quit_outcomes_without_running_leave_guard() {
        let mut right_panel = super::right_panel::RightPanel::default();
        let cancel = CancelToken::new();
        let mut dialog_stack = DialogStack::default();
        let mut settings_dialog = None;
        let mut notice = None;
        let mut status = String::new();
        let mut provider_dialog = None;
        let mut theme_dialog = None;
        let mut connect_dialog = None;
        let mut passport_user_token = None;
        let mut passport_username = "you".to_owned();
        let mut passport_needs_login = true;
        let mut onboarding = None;
        assert!(matches!(
            commit(
                SlashOutcome::Status("done".to_owned()),
                &foreground_run::SubmitSource::Keyboard,
                SlashApplyContext {
                    right_panel: &mut right_panel,
                    dialog_stack: &mut dialog_stack,
                    settings_dialog: &mut settings_dialog,
                    cancel: &cancel,
                    notice: &mut notice,
                    status: &mut status,
                    provider_dialog: &mut provider_dialog,
                    provider_override: "",
                    model_override: "",
                    logged_in: false,
                    theme_dialog: &mut theme_dialog,
                    connect_dialog: &mut connect_dialog,
                    passport_user_token: &mut passport_user_token,
                    passport_username: &mut passport_username,
                    passport_needs_login: &mut passport_needs_login,
                    onboarding: &mut onboarding,
                },
                || panic!("non-quit outcome must not run leave guard"),
            ),
            CommitResult::Applied(false)
        ));
        assert_eq!(status, "done");
        assert!(!cancel.is_cancelled());
    }

    #[test]
    fn harness_slash_command_respects_foreground_job_gate() {
        assert_eq!(
            harness_command_action("/help", false),
            HarnessCommandAction::Ignore
        );
        assert_eq!(
            harness_command_action(" /harness ", true),
            HarnessCommandAction::Busy
        );
        assert_eq!(
            harness_command_action("/harness", false),
            HarnessCommandAction::OpenPicker
        );
    }

    #[test]
    fn submitted_harness_command_is_consumed_before_backend_dispatch() {
        let mut stack = DialogStack::default();
        let mut picker = None;
        let mut status = String::new();
        let mut selected = 0;
        let mut prepare = |input: &mut String, running| {
            prepare_submission(SubmissionContext {
                selected_command: None,
                input,
                suggestions: &[],
                selected: &mut selected,
                foreground_running: running,
                current_harness: blora_types::HarnessKind::Blora,
                stack: &mut stack,
                harness_dialog: &mut picker,
                status: &mut status,
            })
        };
        let mut input = "/harness".to_owned();
        assert_eq!(prepare(&mut input, true), None);
        assert!(input.is_empty());
        input = "/help".to_owned();
        assert_eq!(prepare(&mut input, false).as_deref(), Some("/help"));
        input = "/harness".to_owned();
        assert_eq!(prepare(&mut input, false), None);
        assert!(input.is_empty());
        assert!(picker.is_some());
        assert_eq!(stack.top(), Some(DialogId::Harness));
        assert!(!status.is_empty());
    }

    #[test]
    fn selected_and_typed_commands_share_submission_preparation() {
        let mut stack = DialogStack::default();
        let mut picker = None;
        let mut status = String::new();
        let mut input = "/".to_owned();
        let mut selected = 0;
        assert_eq!(
            prepare_selected_or_submission(SubmissionContext {
                selected_command: None,
                input: &mut input,
                suggestions: &[],
                selected: &mut selected,
                foreground_running: false,
                current_harness: blora_types::HarnessKind::Blora,
                stack: &mut stack,
                harness_dialog: &mut picker,
                status: &mut status,
            })
            .as_deref(),
            Some("/")
        );
        assert!(input.is_empty());
        assert_eq!(
            prepare_selected_or_submission(SubmissionContext {
                selected_command: Some("/selected".to_owned()),
                input: &mut input,
                suggestions: &[],
                selected: &mut selected,
                foreground_running: false,
                current_harness: blora_types::HarnessKind::Blora,
                stack: &mut stack,
                harness_dialog: &mut picker,
                status: &mut status,
            })
            .as_deref(),
            Some("/selected")
        );
    }
}
