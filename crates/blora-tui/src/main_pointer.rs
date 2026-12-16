// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Main-canvas left-button arbitration across panes and dialogs.

use std::path::Path;
use std::time::Instant;

use blora_policy::PermissionMode;
use blora_runtime::{CancelToken, Runtime};
use blora_storage::SessionSummary;
use blora_types::SessionId;
use crossterm::event::{Event, MouseEvent};

use crate::approval_backend::{self, ApprovalSummary};
use crate::dialogs::{DialogPresence, DialogStack};
use crate::foreground_run::{PendingSubmit, SubmitSource};
use crate::interaction_state::{self, ToolSummaryClick, TranscriptSelection};
use crate::{
    add_provider, conversation, git_dialog, input_routing, project_picker, provider_dialog,
    question, right_panel, session_lifecycle, session_picker, settings, slash, terminal_session,
    theme_dialog, traffic_controls, view,
};

pub(super) enum PointerOutcome {
    Consumed,
    Submit(PendingSubmit),
    Quit,
}

/// Application state borrowed for one left-button transaction.
pub(super) struct PointerContext<'a, 'scope, 'env> {
    pub runtime: &'scope Runtime,
    pub scope: &'scope std::thread::Scope<'scope, 'env>,
    pub mouse: MouseEvent,
    pub hit: Option<view::Hit>,
    pub transcript: ratatui::layout::Rect,
    pub workspace: &'a Path,
    pub sessions: &'a mut Vec<SessionSummary>,
    pub index: &'a mut usize,
    pub cached: &'a mut Option<(SessionId, blora_session::SessionProjection)>,
    pub projection: Option<&'a blora_session::SessionProjection>,
    pub session_id: Option<&'a SessionId>,
    pub sidebar: &'a mut view::SidebarState,
    pub drawer_animation: &'a mut interaction_state::DrawerAnimation,
    pub right_panel: &'a mut right_panel::RightPanel,
    pub dialog_stack: &'a mut DialogStack,
    pub dialog_presence: DialogPresence,
    pub dialogue: PointerDialogs<'a>,
    pub settings_values: PointerSettings<'a>,
    pub tool_summary_click: &'a mut ToolSummaryClick,
    pub transcript_selection: &'a mut TranscriptSelection,
    pub question: &'a mut Option<question::QuestionForm>,
    pub question_frame: &'a question::FrameSync,
    pub folder_picker: &'a mut Option<view::FolderPicker>,
    pub harness_dialog: &'a mut Option<view::HarnessDialog>,
    pub permission_dialog: &'a mut Option<view::PermissionDialog>,
    pub cancel: &'a mut CancelToken,
    pub pending: &'a [ApprovalSummary],
    pub main_permission_owner: bool,
    pub permission_mode: &'a mut PermissionMode,
    pub confirmed_permission: &'a mut PermissionMode,
    pub display_preferences: &'a dyn crate::display_preferences::DisplayPreferencesBackend,
    pub project_picker: &'a mut Option<view::ProjectPicker>,
    pub session_coordinator: &'a session_picker::PickerCoordinator,
    pub session_picker: &'a mut Option<session_picker::SessionPicker>,
    pub mode_menu: &'a mut Option<view::ModeMenu>,
    pub context_dialog: &'a mut Option<view::ContextDialog>,
    pub settings_dialog: &'a mut Option<view::SettingsDialog>,
    pub onboarding: &'a mut Option<crate::onboarding::Onboarding>,
    pub theme_dialog: &'a mut Option<view::ThemeDialog>,
    pub connect_dialog: &'a mut Option<view::ConnectDialog>,
    pub provider_dialog: &'a mut Option<view::ProviderDialog>,
    pub add_provider_dialog: &'a mut Option<view::AddProviderDialog>,
    pub provider_jobs: &'a mut crate::provider_jobs::ProviderJobs,
    pub passport_dialog: &'a mut Option<view::PassportDialog>,
    pub passport_browser_opened: &'a mut bool,
    pub passport_url: Option<&'a str>,
    pub tool_dialog: &'a mut Option<view::ToolDialog>,
    pub tool_detail_dialog: &'a mut Option<view::ToolDetailDialog>,
    pub git_dialog: &'a mut Option<view::GitDialog>,
    pub git_jobs: &'a mut git_dialog::GitJobs<'scope>,
    pub git_status: &'a mut Option<view::GitStatusInfo>,
    pub git_file_click: &'a mut git_dialog::FileClickState,
    pub input: &'a mut String,
    pub slash_selected: &'a mut usize,
    pub slash_hits: &'a [&'a slash::SlashCommand],
    pub notice: &'a mut Option<String>,
    pub status: &'a mut String,
}

pub(super) struct PointerDialogs<'a> {
    pub foreground_running: bool,
    pub logged_in: bool,
    pub current_harness: blora_types::HarnessKind,
    pub passport_token: Option<&'a str>,
}

pub(super) struct PointerSettings<'a> {
    pub reduce_motion: &'a mut bool,
    pub message_roles: &'a mut bool,
    pub hide_tools: &'a mut bool,
    pub model: &'a mut String,
    pub provider: &'a mut String,
    pub picker_backend: &'a dyn session_picker::SessionPickerBackend,
}

pub(super) fn dispatch(context: PointerContext<'_, '_, '_>) -> PointerOutcome {
    let top_dialog = context.dialog_stack.top();
    if !input_routing::pointer_hit_allowed(
        context.sidebar.drawer(),
        top_dialog,
        context.hit.as_ref(),
    ) {
        return PointerOutcome::Consumed;
    }

    let left_drawer_was_open = context.sidebar.drawer() == view::MobileDrawer::Left;
    let workspace_preference = crate::slash_support::workspace_preference_key(context.workspace);
    let drawer_action = match interaction_state::route_drawer_pointer(
        context.sidebar,
        context.drawer_animation,
        context.hit.as_ref(),
        context.right_panel,
        &Event::Mouse(context.mouse),
        context.runtime,
        context.workspace,
        Instant::now(),
    ) {
        interaction_state::DrawerPointerEvent::Consume => return PointerOutcome::Consumed,
        interaction_state::DrawerPointerEvent::Continue(action) => action,
    };
    if close_left_drawer_for_navigation(
        left_drawer_was_open,
        context.drawer_animation,
        context.hit.as_ref(),
        drawer_action,
        context.sessions.len(),
        context.index,
        context.cached,
    ) {
        return PointerOutcome::Consumed;
    }

    let open_tool_summary = register_tool_summary_click(
        context.tool_summary_click,
        context.hit.as_ref(),
        context.tool_dialog.is_some(),
        context.tool_detail_dialog.is_some(),
        Instant::now(),
    );

    if question::dispatch_pointer(
        top_dialog,
        context.hit.as_ref(),
        context.question,
        &context.question_frame.workspace,
        context.runtime,
        context.question_frame.session.as_ref(),
        context.status,
    ) {
        return PointerOutcome::Consumed;
    }

    if project_picker::dispatch_folder_pointer(top_dialog) {
        project_picker::apply_folder_pointer(
            context.hit.as_ref(),
            project_picker::FolderPointerContext {
                picker: context.folder_picker,
                runtime: context.runtime,
                sessions: context.sessions,
                index: context.index,
                cached: context.cached,
                status: context.status,
            },
        );
        return PointerOutcome::Consumed;
    }

    if traffic_controls::dispatch_harness_pointer(
        top_dialog,
        context.hit.as_ref(),
        context.harness_dialog,
        context.runtime,
        context.session_id,
        context.dialogue.foreground_running,
        context.dialogue.current_harness,
        context.dialog_stack,
        context.status,
    ) {
        return PointerOutcome::Consumed;
    }
    let previous_permission = *context.permission_mode;
    if traffic_controls::dispatch_permission_pointer(
        top_dialog,
        context.hit.as_ref(),
        false,
        context.permission_dialog,
        context.right_panel,
        context.permission_mode,
        context.confirmed_permission,
        context.dialog_stack,
        context.status,
    ) {
        if context.main_permission_owner && *context.permission_mode != previous_permission {
            if let Err(error) = context
                .display_preferences
                .set_permission_mode(*context.permission_mode)
            {
                *context.status = format!("权限模式已切换，但保存失败：{error}");
            }
        }
        return PointerOutcome::Consumed;
    }
    if traffic_controls::handle_traffic_light(
        top_dialog,
        context.hit.as_ref(),
        context.folder_picker,
        context.settings_dialog,
        context.project_picker,
        context.session_picker,
        context.mode_menu,
        context.tool_dialog,
        context.tool_detail_dialog,
        context.git_dialog,
        context.theme_dialog,
        context.connect_dialog,
        context.add_provider_dialog,
        context.provider_dialog,
        context.context_dialog,
        context.passport_dialog,
        context.passport_browser_opened,
        context.passport_url,
        context.cancel,
        context.status,
    ) {
        return PointerOutcome::Consumed;
    }
    if crate::connect_wizard::dispatch_pointer(
        top_dialog,
        context.connect_dialog,
        context.hit.as_ref(),
        context.status,
        None,
    ) {
        return PointerOutcome::Consumed;
    }
    if input_routing::dispatch_tool_detail_pointer(
        top_dialog,
        context.hit.as_ref(),
        context.tool_dialog,
        context.dialog_stack,
        context.tool_detail_dialog,
    ) {
        return PointerOutcome::Consumed;
    }
    if input_routing::dispatch_tool_summary_pointer(
        top_dialog,
        context.hit.as_ref(),
        open_tool_summary,
        context.projection,
        context
            .right_panel
            .chat
            .as_ref()
            .map(|chat| (&chat.id, &chat.projection)),
        context.dialog_stack,
        context.tool_dialog,
    ) {
        if open_tool_summary
            && matches!(
                context.hit,
                Some(view::Hit::ToolSummary(_) | view::Hit::SideToolSummary(_, _))
            )
        {
            context.transcript_selection.cancel();
        }
        return PointerOutcome::Consumed;
    }
    let model_override = context.settings_values.model.clone();
    let provider_override = context.settings_values.provider.clone();
    if context.git_jobs.dispatch_pointer(
        top_dialog,
        context.git_dialog,
        context.hit.clone(),
        git_dialog::InputContext {
            runtime: context.runtime,
            scope: context.scope,
            workspace: context.workspace,
            header: context.git_status,
            file_click: context.git_file_click,
        },
        context.runtime,
        context.dialog_stack,
        context.status,
        || {
            let selected_model = if model_override.is_empty() {
                context
                    .projection
                    .and_then(|item| item.model.as_deref())
                    .unwrap_or("")
            } else {
                &model_override
            };
            let selected_provider = if provider_override.is_empty() {
                context
                    .projection
                    .and_then(|item| item.provider.as_deref())
                    .unwrap_or("")
            } else {
                &provider_override
            };
            crate::run_policy::tui_run_options(
                *context.permission_mode,
                selected_model,
                selected_provider,
                context.dialogue.passport_token.map(str::to_owned),
            )
        },
        Instant::now(),
    ) {
        return PointerOutcome::Consumed;
    }

    let selection_blocked = context
        .dialog_presence
        .with_question(context.question.is_some())
        .blocks_transcript_selection_with_question();
    if matches!(context.hit.as_ref(), Some(view::Hit::ContextUsage)) {
        let (w, h) = crossterm::terminal::size().unwrap_or((124, 24));
        context.right_panel.toggle_info_in(context.sidebar, w, h);
        return PointerOutcome::Consumed;
    }
    if input_routing::open_provider_from_pointer(
        context.hit.as_ref(),
        context.dialog_stack,
        context.provider_dialog,
        context.settings_values.provider,
        context.settings_values.model,
        context.dialogue.logged_in,
    ) {
        return PointerOutcome::Consumed;
    }
    if ordinary_sidebar_session_fallback_enabled(context.sidebar.drawer())
        && let Some(view::Hit::SidebarSession(target)) = context.hit.as_ref()
    {
        session_lifecycle::commit_visible_session_selection(
            *target,
            context.sessions.len(),
            context.index,
            context.cached,
        );
        if let Some(active) = context.sessions.get(*context.index).map(|s| s.id.clone())
            && context
                .runtime
                .prune_empty_sessions(Some(&active))
                .unwrap_or(0)
                > 0
        {
            session_lifecycle::refresh_sessions_from(
                context.settings_values.picker_backend,
                context.sessions,
                context.index,
            );
        }
        return PointerOutcome::Consumed;
    }
    if settings::open_from_pointer(
        context.hit.as_ref(),
        context.dialog_stack,
        context.settings_dialog,
    ) {
        return PointerOutcome::Consumed;
    }
    if let Some(project_index) = project_picker::project_pointer_row(context.hit.as_ref()) {
        project_picker::submit_project_pointer_row(
            project_index,
            context.project_picker,
            context.sessions,
            context.workspace,
            context.index,
            context.cached,
            context.dialog_stack,
            context.folder_picker,
        );
        return PointerOutcome::Consumed;
    }
    if context.transcript_selection.begin_for_transcript(
        (context.mouse.column, context.mouse.row),
        context.transcript,
        context.sidebar.drawer() != view::MobileDrawer::None,
        selection_blocked,
    ) {
        return PointerOutcome::Consumed;
    }
    if project_picker::open_from_pointer(
        context.hit.as_ref(),
        context.dialog_stack,
        context.project_picker,
    ) {
        return PointerOutcome::Consumed;
    }
    match context.session_coordinator.route_pointer(
        context.hit.as_ref(),
        context.dialog_stack,
        context.session_picker,
        context.sessions,
        context.session_id,
    ) {
        Some(session_picker::PointerRoute::Opened) => return PointerOutcome::Consumed,
        Some(session_picker::PointerRoute::Submit(row)) => {
            context.session_coordinator.submit(
                context.session_picker,
                context.sessions,
                session_picker::PickerSelection {
                    index: context.index,
                    cached: context.cached,
                },
                Some(row),
            );
            return PointerOutcome::Consumed;
        }
        None => {}
    }
    match session_lifecycle::ModeInput::route_pointer(
        context.hit.as_ref(),
        top_dialog,
        context.mode_menu,
        context.dialog_stack,
        context.projection,
        context.runtime,
        context.session_id,
        context.status,
    ) {
        session_lifecycle::ModePointerRoute::Continue => {}
        session_lifecycle::ModePointerRoute::Opened
        | session_lifecycle::ModePointerRoute::Submitted
        | session_lifecycle::ModePointerRoute::Consumed => return PointerOutcome::Consumed,
    }
    if input_routing::dispatch_context_pointer(
        context.hit.as_ref(),
        top_dialog,
        context.context_dialog.as_mut(),
        context.runtime,
    ) {
        return PointerOutcome::Consumed;
    }
    let was_focus = settings::focus_mode();
    if settings::dispatch_pointer(
        context.hit.as_ref(),
        top_dialog,
        context.settings_dialog,
        context.dialog_stack,
        context.onboarding,
        context.runtime,
        settings::Values {
            reduce_motion: context.settings_values.reduce_motion,
            message_roles: context.settings_values.message_roles,
            permission: context.permission_mode,
            hide_tools: context.settings_values.hide_tools,
            model: context.settings_values.model,
            provider: context.settings_values.provider,
        },
        context.status,
        context.main_permission_owner,
        context.display_preferences,
    ) {
        if let Some(dialog) = context.settings_dialog.as_mut()
            && dialog.page == settings::SETTINGS_DAEMON_PAGE
        {
            if let Ok(enabled) = context.display_preferences.permission_shadow_evaluation() {
                dialog.daemon.permission_shadow_evaluation = enabled;
            }
            if let Ok(records) = context.display_preferences.permission_shadow_evaluations() {
                dialog.daemon.shadow_evaluations = records;
            }
        }
        let now_focus = settings::focus_mode();
        if now_focus != was_focus {
            context.sidebar.collapsed = now_focus;
            context.right_panel.set_collapsed(now_focus);
        }
        return PointerOutcome::Consumed;
    }
    if theme_dialog::dispatch_pointer(
        top_dialog,
        context.hit.as_ref(),
        true,
        context.theme_dialog,
        context.status,
    ) {
        return PointerOutcome::Consumed;
    }
    if provider_dialog::dispatch_pointer(
        context.hit.as_ref(),
        provider_dialog::PointerContext {
            dialog: context.provider_dialog,
            add_dialog: context.add_provider_dialog,
            connect_dialog: context.connect_dialog,
            daemon: None,
            onboarding: context.onboarding,
            stack: context.dialog_stack,
            jobs: context.provider_jobs,
            scope: context.scope,
            panel: context.right_panel,
            provider: context.settings_values.provider,
            model: context.settings_values.model,
            runtime: context.runtime,
            session_id: context.session_id,
            workspace: Some(&workspace_preference),
            status: context.status,
        },
    ) {
        return PointerOutcome::Consumed;
    }
    if let Some(view::Hit::AddProviderAction(action)) = context.hit
        && let Some(dialog) = context.add_provider_dialog.as_mut()
    {
        match context
            .provider_jobs
            .handle_add_action(dialog, action, context.scope)
        {
            add_provider::KeyOutcome::Stay => {}
            add_provider::KeyOutcome::Close => *context.add_provider_dialog = None,
            add_provider::KeyOutcome::OpenBrowser(url) => blora_runtime::open_url(&url),
            add_provider::KeyOutcome::Saved(saved) => {
                *context.status = crate::accept_saved_provider(
                    saved,
                    context.settings_values.provider,
                    context.settings_values.model,
                    context.provider_dialog,
                    context.dialogue.logged_in,
                    Some(context.runtime),
                    context.session_id,
                    Some(&workspace_preference),
                );
                *context.add_provider_dialog = None;
            }
        }
        return PointerOutcome::Consumed;
    }
    if add_provider::dispatch_pointer(
        context.hit.as_ref(),
        add_provider::PointerContext {
            dialog: context.add_provider_dialog,
            provider_override: context.settings_values.provider,
            model_override: context.settings_values.model,
            provider_dialog: context.provider_dialog,
            logged_in: context.dialogue.logged_in,
            runtime: Some(context.runtime),
            session_id: context.session_id,
            workspace: Some(&workspace_preference),
            status: context.status,
        },
    ) {
        return PointerOutcome::Consumed;
    }

    if let Some(view::Hit::Slash(index)) = context.hit {
        match slash::dispatch_pointer(
            slash::PointerInput {
                input: context.input,
                selected: context.slash_selected,
            },
            context.slash_hits,
            index,
            context.session_id.is_some(),
        ) {
            slash::PointerAction::Complete(_) => {}
            slash::PointerAction::Execute(command) => {
                return PointerOutcome::Submit(PendingSubmit::SlashCommand(command));
            }
            slash::PointerAction::Ignore => {}
        }
        return PointerOutcome::Consumed;
    }
    if approval_backend::resolve_pointer(context.runtime, context.hit.as_ref(), context.pending) {
        return PointerOutcome::Consumed;
    }
    if session_lifecycle::dispatch_pointer_session_navigation(
        context.hit.as_ref(),
        context.index,
        context.sessions.len(),
        context.cached,
    ) {
        return PointerOutcome::Consumed;
    }
    if terminal_session::request_cancel_from_pointer(
        context.hit.as_ref(),
        context.cancel,
        context.status,
    ) {
        return PointerOutcome::Consumed;
    }
    if traffic_controls::dispatch_permission_pointer(
        None,
        context.hit.as_ref(),
        true,
        context.permission_dialog,
        context.right_panel,
        context.permission_mode,
        context.confirmed_permission,
        context.dialog_stack,
        context.status,
    ) {
        return PointerOutcome::Consumed;
    }
    if conversation::dismiss_notice_from_pointer(context.hit.as_ref(), context.notice) {
        return PointerOutcome::Consumed;
    }
    if context.hit == Some(view::Hit::Hint(view::HintAction::New)) {
        if view::is_empty_session(context.projection, context.sessions.get(*context.index)) {
            *context.status = "当前已是新对话".to_owned();
        } else {
            session_lifecycle::create_new_session(
                context.runtime,
                context.settings_values.picker_backend,
                context.workspace,
                context.sessions,
                context.index,
                context.status,
            );
        }
        return PointerOutcome::Consumed;
    }
    if let Some(action) = conversation::dispatch_composer_hint(
        context.hit.as_ref(),
        context.input,
        context.slash_hits,
        context.slash_selected,
        context.notice,
    ) {
        return match action {
            conversation::ComposerHintAction::Submit => {
                PointerOutcome::Submit(PendingSubmit::Input(SubmitSource::Mouse))
            }
            _ => PointerOutcome::Consumed,
        };
    }
    if is_quit_hit(context.hit.as_ref()) {
        if !terminal_session::request_quit(context.cancel, || {
            context.right_panel.guard_file_leave()
        }) {
            return PointerOutcome::Consumed;
        }
        return PointerOutcome::Quit;
    }
    conversation::apply_non_composer_pointer_fallback(
        context.hit.as_ref(),
        context.input,
        context.slash_selected,
        context.notice,
    );
    PointerOutcome::Consumed
}

fn close_left_drawer_for_navigation(
    left_drawer_was_open: bool,
    drawer_animation: &mut interaction_state::DrawerAnimation,
    hit: Option<&view::Hit>,
    drawer_action: interaction_state::MobileDrawerMouseAction,
    session_count: usize,
    index: &mut usize,
    cached: &mut Option<(SessionId, blora_session::SessionProjection)>,
) -> bool {
    if !left_drawer_was_open {
        return false;
    }
    match hit {
        Some(view::Hit::SidebarSession(_)) => {
            session_lifecycle::commit_drawer_session_action(
                drawer_action,
                session_count,
                index,
                cached,
            );
            interaction_state::animate_drawer_close(drawer_animation, Instant::now());
            true
        }
        Some(
            view::Hit::Hint(view::HintAction::New)
            | view::Hit::SessionPicker
            | view::Hit::ProjectPicker
            | view::Hit::SidebarSettings,
        ) => {
            interaction_state::animate_drawer_close(drawer_animation, Instant::now());
            false
        }
        _ => false,
    }
}

fn ordinary_sidebar_session_fallback_enabled(drawer: view::MobileDrawer) -> bool {
    drawer == view::MobileDrawer::None
}

fn is_quit_hit(hit: Option<&view::Hit>) -> bool {
    hit == Some(&view::Hit::Hint(view::HintAction::Quit))
}

/// Report whether a transcript summary click should open its tool dialog. A
/// click is ignored while a tool modal is already open.
pub(super) fn register_tool_summary_click(
    click: &mut ToolSummaryClick,
    hit: Option<&view::Hit>,
    tool_dialog_open: bool,
    detail_dialog_open: bool,
    now: Instant,
) -> bool {
    if tool_dialog_open || detail_dialog_open {
        click.register(None, now);
        false
    } else {
        click.register(hit, now)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drawer_navigation_commits_selection_before_closing_animation() {
        let mut sidebar = view::SidebarState::default();
        let mut animation = interaction_state::DrawerAnimation::default();
        interaction_state::apply_drawer_transition(
            &mut sidebar,
            &mut animation,
            view::MobileDrawer::Left,
            Instant::now(),
        );
        let mut index = 0;
        let mut cached = None;
        assert!(close_left_drawer_for_navigation(
            true,
            &mut animation,
            Some(&view::Hit::SidebarSession(1)),
            interaction_state::MobileDrawerMouseAction::SelectSession(1),
            2,
            &mut index,
            &mut cached,
        ));
        assert_eq!(index, 1);
        assert!(animation.active(Instant::now()));
        assert_eq!(animation.to, 0.0);
    }

    #[test]
    fn summary_clicks_open_without_a_tool_modal_and_stay_blocked_behind_one() {
        let now = Instant::now();
        let hit = view::Hit::ToolSummary(vec![0]);
        let mut click = ToolSummaryClick::default();
        assert!(register_tool_summary_click(
            &mut click,
            Some(&hit),
            false,
            false,
            now,
        ));
        assert!(!register_tool_summary_click(
            &mut click,
            Some(&hit),
            true,
            false,
            now,
        ));
        assert!(!register_tool_summary_click(
            &mut click,
            Some(&hit),
            false,
            true,
            now,
        ));
        assert!(register_tool_summary_click(
            &mut click,
            Some(&hit),
            false,
            false,
            now,
        ));
        assert!(!register_tool_summary_click(
            &mut click, None, false, false, now
        ));
    }

    #[test]
    fn ordinary_sidebar_fallback_waits_for_drawer_selection_to_finish() {
        assert!(!ordinary_sidebar_session_fallback_enabled(
            view::MobileDrawer::Left
        ));
        assert!(ordinary_sidebar_session_fallback_enabled(
            view::MobileDrawer::None
        ));
    }

    #[test]
    fn quit_fallback_is_limited_to_the_quit_hint() {
        assert!(is_quit_hit(Some(&view::Hit::Hint(view::HintAction::Quit))));
        assert!(!is_quit_hit(Some(&view::Hit::Hint(view::HintAction::Send))));
        assert!(!is_quit_hit(None));
    }
}
