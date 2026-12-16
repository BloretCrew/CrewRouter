// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Terminal UI. Renders session projections, never provider payloads.

pub mod add_provider;
use add_provider::accept_saved_provider;
mod approval_backend;
mod clipboard;
mod conversation;
pub(crate) use clipboard::{
    copy_last_assistant, copy_text_to_clipboard, insert_pasted_text, paste_clipboard,
    read_clipboard_text,
};
mod crewrouter;
pub mod daemon_client;
mod daemon_projection;
pub mod daemon_ui;
mod dialogs;
pub mod display_preferences;
mod event_routing;
mod foreground_run;
mod frame_coordinator;
use foreground_run::{Draft, ForegroundRun, RunTarget, SubmitCommit, commit_submit_outcome};
mod git_dialog;
mod git_status;
mod i18n;
mod slash_outcome;
pub(crate) use git_dialog::selected_git_paths;
use git_dialog::toggle_git_file;
use git_status::parse_git_status;
use slash_outcome::{SlashOutcome, panel};
mod inbox;
mod input_routing;
mod interaction_state;
use input_routing::{PasteTargets, route_paste};
mod main_daemon;
mod main_daemon_git;
mod main_keyboard;
mod main_pointer;
mod traffic_controls;
pub(crate) use interaction_state::TOOL_SUMMARY_DOUBLE_CLICK;
pub(crate) use interaction_state::global_quit;
use interaction_state::{DrawerAnimation, ScrollAnimation, ToolSummaryClick, TranscriptSelection};
mod markdown;
mod onboarding;
mod project_picker;
mod provider_dialog;
mod provider_jobs;
mod run_result;
pub(crate) use project_picker::project_paths;
pub(crate) use provider_dialog::passport_login_required;
#[cfg(test)]
use provider_dialog::usable_passport_token;
use provider_dialog::{open_provider_dialog, startup_passport};
mod question;
mod right_panel;
mod right_terminal;
mod run_policy;
mod selection;
pub mod session_actions;
mod session_lifecycle;
use session_lifecycle::initialize_sessions;
pub(crate) use session_lifecycle::{
    commit_visible_session_selection, create_session, refresh_sessions_from,
    sync_selected_session_frame,
};
mod session_mentions;
mod session_picker;
pub mod session_snapshot_view;
pub mod session_usage;
mod settings;
mod side_jobs;
use settings::apply_settings;
#[cfg(test)]
use settings::apply_settings_row;
mod slash;
mod slash_commands;
mod slash_support;
pub(crate) use slash_commands::split_slash;
use slash_commands::{SlashContext, slash};
mod connect_wizard;
mod terminal_session;
mod theme;
mod theme_dialog;
use theme_dialog::{apply_theme_pref, cancel_theme_dialog, open_theme_dialog};
pub mod usage_backend;
mod usage_stats;
mod view;
mod web_access;
mod web_settings;

use dialogs::{DialogId, DialogStack};

use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use blora_policy::PermissionMode;
use blora_runtime::{CancelToken, RunOptions, Runtime};
use blora_storage::CreateTask;
use blora_types::{AgentId, Mode, Result, SessionId, TaskId};
use crossterm::cursor::Hide;
use crossterm::event::{
    self, Event, KeyCode, KeyEventKind, KeyModifiers, MouseButton, MouseEventKind,
};
use crossterm::execute;
use ratatui::Terminal;
use ratatui::backend::CrosstermBackend;
use terminal_session::TerminalSession;

use run_policy::tui_run_options;

pub fn run(runtime: &Runtime, workspace: &Path) -> Result<()> {
    run_main(Some(runtime), None, workspace)
}

pub fn run_daemon(client: daemon_client::DaemonClient) -> Result<()> {
    run_main(None, Some(client), Path::new("."))
}

fn run_main(
    runtime: Option<&Runtime>,
    client: Option<daemon_client::DaemonClient>,
    workspace: &Path,
) -> Result<()> {
    let _ = i18n::init();
    let mut daemon_ui = main_daemon::Ui::default();
    let daemon = client.as_ref().cloned().map(main_daemon::MainDaemon::spawn);
    let passport_url: Option<String> = None;
    let mut passport_browser_opened = false;
    // Legacy dialog chrome remains available to the shared dialog helpers.
    let mut dialog_stack = DialogStack::default();
    let mut dialog_visuals = dialogs::DialogVisuals::default();
    let mut passport_dialog: Option<view::PassportDialog> = None;
    // Model-provider switch dialog opened via `/provider`.
    let mut provider_dialog: Option<view::ProviderDialog> = None;
    let mut add_provider_dialog: Option<view::AddProviderDialog> = None;
    let mut theme_dialog: Option<view::ThemeDialog> = None;
    let mut connect_dialog: Option<view::ConnectDialog> = None;
    let mut settings_dialog: Option<view::SettingsDialog> = None;
    let mut harness_dialog: Option<view::HarnessDialog> = None;
    let mut permission_dialog: Option<view::PermissionDialog> = None;
    let mut context_dialog: Option<view::ContextDialog> = None;
    let mut tool_dialog: Option<view::ToolDialog> = None;
    let mut tool_detail_dialog: Option<view::ToolDetailDialog> = None;
    let mut git_dialog: Option<view::GitDialog> = None;
    let mut git_file_click = git_dialog::FileClickState::default();
    let mut mode_menu: Option<view::ModeMenu> = None;
    let mut project_picker: Option<view::ProjectPicker> = None;
    let mut folder_picker: Option<view::FolderPicker> = None;
    let mut question_dialog: Option<question::QuestionForm> = None;
    let mut session_picker: Option<view::SessionPicker> = None;
    let session_coordinator = session_picker::PickerCoordinator::new(2);
    let mut provider_jobs = provider_jobs::ProviderJobs::default();
    provider_jobs.attach_daemon(client.clone());
    // PassPort user token of the logged-in user; drives the default provider.
    let mut passport_user_token: Option<String> = None;
    let mut passport_username = provider_dialog::fallback_username(workspace);
    let mut passport_needs_login = true;
    let mut passport_startup_error = None;
    let preferences: &dyn display_preferences::DisplayPreferencesBackend =
        match (runtime, client.as_ref()) {
            (Some(runtime), None) => runtime,
            (None, Some(client)) => client,
            _ => unreachable!("exactly one TUI backend is required"),
        };
    let mut reduce_motion = preferences.reduce_motion().unwrap_or(false);
    let mut message_roles = preferences.message_roles().unwrap_or(true);
    if let Some(runtime) = runtime {
        let startup = startup_passport(runtime);
        passport_user_token = startup.token;
        if passport_user_token.is_some() {
            passport_username = startup.username;
        }
        passport_startup_error = startup.error;
        // Do not start an interactive login on every TUI launch. An expired
        // access token is reported as unavailable; the user can run /login.
        if passport_user_token.is_none() {
            passport_needs_login = true;
        }
    }
    let mut onboarding = if let Some(runtime) = runtime {
        onboarding::initialize(runtime, passport_user_token.is_some())?
    } else {
        None
    };
    if onboarding.is_some() {
        dialog_stack.activate(DialogId::Onboarding);
    }
    if let Some(guide) = onboarding.as_mut()
        && let Some(error) = passport_startup_error.as_ref()
    {
        guide.error(error.clone());
    }
    let picker_backend: &dyn session_picker::SessionPickerBackend = match (runtime, client.as_ref())
    {
        (Some(runtime), None) => runtime,
        (None, Some(client)) => client,
        _ => unreachable!("exactly one TUI backend is required"),
    };
    let (mut sessions, initial_daemon_command) =
        initialize_sessions(picker_backend, runtime, workspace)?;
    let mut index = 0usize;
    if let (Some(daemon), Some(command)) = (&daemon, initial_daemon_command) {
        daemon_ui
            .dispatch(daemon, command)
            .map_err(blora_types::BloraError::Other)?;
    }
    let (_terminal_session, mut stdout) =
        TerminalSession::enter().map_err(blora_types::BloraError::exec)?;
    if std::env::var_os("NO_COLOR").is_none() {
        let _ = write!(stdout, "{}", theme::Theme::current().terminal_osc());
        let _ = stdout.flush();
    }
    let backend = CrosstermBackend::new(stdout);
    let mut terminal = Terminal::new(backend).map_err(blora_types::BloraError::exec)?;
    let (mut permission_mode, permission_load_warning) = match preferences.permission_mode() {
        Ok(Some(mode)) => (mode, None),
        Ok(None) => (PermissionMode::Auto, None),
        Err(error) => (
            PermissionMode::Auto,
            Some(format!("读取权限模式偏好失败，已回退到自动模式：{error}")),
        ),
    };
    let mut last_main_permission_mode = permission_mode;
    let mut confirmed_permission = permission_mode;
    let mut persisted_permission = permission_mode;
    let mut main_permission_dirty = false;
    let mut last_permission_save_error: Option<String> = None;
    let mut input = String::new();
    let mut input_history = conversation::InputHistory::default();
    let mut paste_preview: Option<String> = None;
    let mut status = if let Some(warning) = permission_load_warning {
        warning
    } else if permission_mode == PermissionMode::Yolo {
        format!(
            "⚠ {} · 跳过操作审批",
            i18n::permission_changed(permission_mode)
        )
    } else if daemon.is_some() {
        "Daemon 主界面 · /sessions 选择 · /new 新建 · /quit 退出".to_owned()
    } else if passport_needs_login {
        passport_startup_error
            .unwrap_or_else(|| "PassPort 未登录或令牌已过期，请执行 /login".to_owned())
    } else {
        String::new()
    };
    let mut scroll = 0usize;
    let mut scroll_animation = ScrollAnimation::default();
    let mut sidebar = view::SidebarState::default();
    let mut drawer_animation = DrawerAnimation::default();
    let mut right_panel = right_panel::RightPanel::default();
    let mut search: Option<String> = None;
    let mut hide_tools = false;
    let mut mentions = session_mentions::SessionMentions::default();
    let mut slash_selected = 0usize;
    let mut last_slash_token = String::new();
    let mut model_override = String::new();
    let mut provider_override = String::new();
    let mut git_status: Option<view::GitStatusInfo> = None;
    let mut notice: Option<String> = None;
    let mut tick = 0u64;
    let mut window_title = terminal_session::WindowTitle::default();
    let mut last_routing_session: Option<SessionId> = None;
    let mut last_workspace: Option<String> = None;
    let mut workspace_sync_pending = true;
    let mut dialog_session: Option<SessionId> = None;
    let mut pointer: Option<(u16, u16)> = None;
    let mut transcript_selection = TranscriptSelection::default();
    let mut divider_drag = interaction_state::DividerDrag::default();
    let mut tool_summary_click = ToolSummaryClick::default();
    let mut hits = view::HitMap::default();
    let mut transcript_cache = view::TranscriptCache::default();
    let mut cancel = CancelToken::new();
    let mut cached: Option<(SessionId, blora_session::SessionProjection)> = None;
    let result = thread::scope(|scope| -> Result<()> {
        let _right_cancel = right_panel.cancel_guard();
        let mut session_job = session_picker::PickerJob::new();
        let mut git_jobs = git_dialog::GitJobs::default();
        let mut foreground = ForegroundRun::default();
        let mut right_panel = right_panel::RightPanel::default();
        let mut right_permission_mode = permission_mode;
        let mut side_jobs = side_jobs::SideJobs::default();
        let mut git_frame = git_status::GitFrameCoordinator::new();
        let mut needs_redraw = true;
        if let Some(daemon) = &daemon {
            let _ = daemon_ui.dispatch(daemon, main_daemon::Command::LoadSettings);
        }
        loop {
            let main_owner = matches!(right_panel.control_owner, right_panel::ControlOwner::Main);
            let main_mode = if main_owner {
                permission_mode
            } else {
                right_permission_mode
            };
            let entered_bypass = traffic_controls::prepare_loop_permission_state(
                main_mode,
                &mut confirmed_permission,
                &mut right_panel,
                provider_dialog.is_some(),
                add_provider_dialog.is_some(),
                permission_dialog.is_some(),
                context_dialog.is_some(),
                &mut dialog_stack,
            );
            if main_owner && permission_mode != last_main_permission_mode {
                last_main_permission_mode = permission_mode;
                main_permission_dirty = true;
                last_permission_save_error = None;
                if permission_mode != PermissionMode::Yolo {
                    status = i18n::permission_changed(permission_mode);
                }
            }
            if main_owner && main_permission_dirty && permission_mode != persisted_permission {
                match preferences.set_permission_mode(permission_mode) {
                    Ok(()) => {
                        persisted_permission = permission_mode;
                        main_permission_dirty = false;
                        last_permission_save_error = None;
                    }
                    Err(error) => {
                        if last_permission_save_error.as_deref() != Some(error.as_str()) {
                            status = format!("权限模式已切换，但保存失败：{error}");
                            last_permission_save_error = Some(error);
                        }
                        main_permission_dirty = false;
                    }
                }
            } else if main_owner && main_permission_dirty {
                main_permission_dirty = false;
            }
            if main_owner && permission_mode == PermissionMode::Yolo {
                confirmed_permission = PermissionMode::Yolo;
            }
            if entered_bypass && main_owner {
                status = format!("⚠ {} · 跳过操作审批", i18n::permission_changed(main_mode));
            }
            if let Some(daemon) = &daemon {
                let drained = daemon_ui.drain(
                    daemon,
                    &mut input,
                    &mut sessions,
                    &mut index,
                    &mut cached,
                    &mut status,
                    &mut notice,
                    &mut settings_dialog,
                    &mut right_panel,
                    &mut sidebar,
                    &mut context_dialog,
                    &mut git_dialog,
                    &mut git_status,
                    &mut provider_override,
                    &mut model_override,
                );
                if drained.exit {
                    break Ok(());
                }
                if drained.changed {
                    needs_redraw = true;
                }
            } else {
                refresh_sessions_from(picker_backend, &mut sessions, &mut index);
            }
            let provider_drain = provider_jobs.drain(
                scope,
                add_provider_dialog.as_mut(),
                provider_dialog.as_mut(),
            );
            if provider_drain.changed {
                needs_redraw = true;
            }
            if let Some(message) = provider_drain.status {
                status = message;
                needs_redraw = true;
            }
            if let Some(saved) = provider_drain.saved {
                let workspace_key = sessions
                    .get(index)
                    .map(|session| {
                        slash_support::workspace_preference_key(Path::new(&session.workspace_path))
                    })
                    .unwrap_or_else(|| slash_support::workspace_preference_key(workspace));
                status = accept_saved_provider(
                    saved,
                    &mut provider_override,
                    &mut model_override,
                    &mut provider_dialog,
                    passport_user_token.is_some(),
                    runtime,
                    sessions.get(index).map(|s| &s.id),
                    Some(&workspace_key),
                );
                add_provider_dialog = None;
                needs_redraw = true;
            }
            session_picker::poll_picker_job(
                &session_coordinator,
                scope,
                picker_backend,
                session_picker.as_mut(),
                &sessions,
                &mut session_job,
            );
            if let Some(runtime) = runtime
                && let Some(guide) = onboarding.as_mut()
            {
                onboarding::poll_and_apply_login(
                    runtime,
                    guide,
                    onboarding::LoginState {
                        token: &mut passport_user_token,
                        username: &mut passport_username,
                        needs_login: &mut passport_needs_login,
                        status: &mut status,
                        provider: &mut provider_dialog,
                        provider_override: &provider_override,
                        model_override: &model_override,
                    },
                );
            }
            let dialog_presence = dialogs::DialogPresence {
                project: project_picker.is_some(),
                folder: folder_picker.is_some(),
                session: session_picker.is_some(),
                mode: mode_menu.is_some(),
                git: git_dialog.is_some(),
                tool_detail: tool_detail_dialog.is_some(),
                tool: tool_dialog.is_some(),
                passport: passport_dialog.is_some(),
                add_provider: add_provider_dialog.is_some(),
                theme: theme_dialog.is_some(),
                connect: connect_dialog.is_some(),
                provider: provider_dialog.is_some(),
                context: context_dialog.is_some(),
                harness: harness_dialog.is_some(),
                permission: permission_dialog.is_some(),
                settings: settings_dialog.is_some(),
                onboarding: onboarding.is_some(),
                question: false,
            };
            let mut live_dialogs = dialogs::sync_live_dialogs(dialog_presence, &mut dialog_stack);
            let active_workspace = sessions
                .get(index)
                .map(|session| PathBuf::from(&session.workspace_path))
                .unwrap_or_else(|| workspace.to_path_buf());
            let size = terminal.size().map_err(blora_types::BloraError::exec)?;
            drawer_animation.close_if_unavailable(
                &sidebar,
                size.width,
                size.height,
                Instant::now(),
            );
            let drawer_open = sidebar.drawer() != view::MobileDrawer::None;
            frame_coordinator::sync_right_panel_frame(
                &mut right_panel,
                &mut sidebar,
                &mut drawer_animation,
                frame_coordinator::RightPanelFrameInput {
                    runtime,
                    workspace: &active_workspace,
                    terminal: ratatui::layout::Rect::new(0, 0, size.width, size.height),
                    drawer_open,
                    permission: permission_mode,
                    model: &model_override,
                    provider: &provider_override,
                    reduce_motion,
                    now: Instant::now(),
                    projection: cached.as_ref().map(|(_, projection)| projection),
                },
            );
            if runtime.is_none()
                && let Some(client) = client.as_ref()
            {
                right_panel.sync_daemon(
                    client,
                    permission_mode,
                    &model_override,
                    &provider_override,
                    passport_user_token.clone(),
                );
            }
            if right_panel.take_redraw_request() {
                needs_redraw = true;
            }
            let session_id = sessions.get(index).map(|item| item.id.clone());
            if let Some(dialog) = settings_dialog.as_mut() {
                let changed = dialog.web_session != session_id;
                if changed {
                    dialog.web_session = session_id.clone();
                    dialog.web_status = None;
                    dialog.web_editor = Default::default();
                }
                let update = dialog.take_web_update();
                if let Some(id) = session_id.as_ref()
                    && (changed || update.is_some())
                {
                    needs_redraw = true;
                    if let Some(runtime) = runtime {
                        let result = match update {
                            Some(body) => runtime.set_web_access(id, &body),
                            None => runtime.web_access_status(id),
                        };
                        dialog.finish_web(result.map_err(|err| err.to_string()));
                    } else if let Some(daemon) = &daemon {
                        if let Err(error) = daemon_ui
                            .dispatch(daemon, main_daemon::Command::WebStatus(id.clone(), update))
                        {
                            dialog.finish_web(Err(error));
                        }
                    } else {
                        dialog.finish_web(Err("未连接到执行端".into()));
                    }
                }
            }
            session_lifecycle::reset_session_scoped_dialogs(
                &mut dialog_session,
                session_id.as_ref(),
                &mut git_dialog,
                &mut tool_dialog,
                &mut tool_detail_dialog,
                &mut context_dialog,
                &mut harness_dialog,
                &mut question_dialog,
                &mut git_file_click,
                git_jobs.coordinator(),
                &mut live_dialogs,
                &mut dialog_stack,
                &mut dialog_visuals,
            );
            let session_changed = sync_selected_session_frame(
                runtime,
                session_id.as_ref(),
                &mut cached,
                &mut last_routing_session,
                &mut provider_override,
                &mut model_override,
            );
            // New sessions in a workspace inherit that workspace's last
            // explicit choice. Sessions that already declare routing keep it.
            let workspace_key = slash_support::workspace_preference_key(&active_workspace);
            if last_workspace.as_deref() != Some(workspace_key.as_str()) {
                last_workspace = Some(workspace_key.clone());
                workspace_sync_pending = true;
            }
            if session_changed {
                workspace_sync_pending = true;
            }
            if workspace_sync_pending {
                // Local backends read their own store; daemon backends use the
                // worker's cached answer so the UI thread never blocks on HTTP.
                let fetched = if runtime.is_some() {
                    Some(preferences.workspace_default(&workspace_key).ok().flatten())
                } else {
                    daemon_ui.workspace_default_for(&workspace_key)
                };
                if let Some(default) = fetched {
                    let outcome = session_lifecycle::apply_workspace_default(
                        session_id.as_ref(),
                        cached.as_ref(),
                        default
                            .as_ref()
                            .map(|(provider, model)| (provider.as_str(), model.as_str())),
                        &mut provider_override,
                        &mut model_override,
                    );
                    workspace_sync_pending =
                        outcome == session_lifecycle::WorkspaceDefaultApply::NotReady;
                } else {
                    // The daemon has not answered for this workspace yet.
                    workspace_sync_pending = true;
                }
            }
            let projection = cached.as_ref().map(|(_, projection)| projection);
            let (question_opened, question_frame) = question::sync_for_frame(
                &right_panel,
                projection,
                session_id.as_ref(),
                &active_workspace,
                &mut question_dialog,
                daemon.is_some(),
                daemon_ui.interrupted,
                &mut live_dialogs,
                &mut dialog_stack,
            );
            if question_opened && let Some(form) = question_dialog.as_ref() {
                let body = form
                    .questions
                    .first()
                    .map(|item| item.question.as_str())
                    .unwrap_or("");
                let _ = write!(
                    io::stdout(),
                    "{}",
                    theme::question_notify_osc(&i18n::tr("question.title", "Blora 提问"), body)
                );
                let _ = execute!(io::stdout(), Hide);
            }
            let approval_backend: Option<&dyn approval_backend::ApprovalBackend> =
                runtime.map(|runtime| runtime as _);
            let pending = approval_backend::pending_for_frame(
                approval_backend,
                &daemon_ui.approvals,
                &right_panel,
                session_id.as_ref(),
            );
            mentions.sync(&input, input.len(), session_id.as_ref(), &sessions);
            right_panel.sync_mentions(&sessions);
            let slash_hits = slash::matches(&input);
            slash::synchronize_selection(
                &mut last_slash_token,
                &mut slash_selected,
                &input,
                slash_hits.len(),
            );
            tick = tick.wrapping_add(1);
            git_file_click.reset_when_dialog_closed(git_dialog.is_some());
            git_frame.tick(
                scope,
                runtime,
                &active_workspace,
                &mut git_status,
                git_dialog.as_mut(),
                &mut git_jobs,
            );
            let animation_now = Instant::now();
            let presentation =
                frame_coordinator::presentation(frame_coordinator::PresentationInput {
                    model_override: &model_override,
                    provider_override: &provider_override,
                    passport_token_present: passport_user_token.is_some(),
                    foreground_running: foreground.running(),
                    daemon_running: daemon_ui.running,
                    base_scroll: scroll,
                    scroll_animation: &scroll_animation,
                    now: animation_now,
                    harness: projection.map(|p| p.harness).unwrap_or_default(),
                });
            let logged_in = presentation.logged_in;
            let current_harness = presentation.harness;
            let _ = window_title.update_terminal(
                &mut io::stdout(),
                presentation.running,
                tick,
                projection,
                sessions.get(index),
            );
            frame_coordinator::sync_frame_animations(
                &mut sidebar,
                &mut drawer_animation,
                &mut dialog_visuals,
                &dialog_stack,
                animation_now,
            );
            let animating = dialog_visuals.active(animation_now)
                || scroll_animation.active(animation_now)
                || drawer_animation.active(animation_now)
                || right_panel.motion_active(animation_now);
            let active_work = presentation.running
                || right_panel.chat.as_ref().is_some_and(|chat| chat.running)
                || git_jobs.actions_pending()
                || session_job.pending()
                || provider_jobs.catalog_loading()
                || session_picker
                    .as_ref()
                    .is_some_and(|picker| picker.searching);
            if animating || active_work {
                needs_redraw = true;
            }
            if needs_redraw {
                terminal
                    .draw(|frame| {
                        if frame.area().width < 20 || frame.area().height < 10 {
                            hits = view::draw_animated(
                                frame,
                                None,
                                &mut transcript_cache,
                                &mut dialog_visuals,
                                animation_now,
                                onboarding.as_mut(),
                                &passport_username,
                                passport_user_token.is_some(),
                            );
                            return;
                        }
                        let canvas = view::workspace_area(frame.area());
                        if view::canvas_regions(canvas).0.is_some() {
                            sidebar.sync(&sessions, index, &active_workspace, canvas.height);
                        }
                        hits = view::draw_animated(
                            frame,
                            Some(&view::FrameModel {
                                suppress_cursor: false,
                                dialog_stack: dialog_stack.as_slice(),
                                workspace: &active_workspace,
                                sessions: &sessions,
                                index,
                                sidebar: &sidebar,
                                right_panel: Some(&right_panel),
                                mobile_drawer: sidebar.drawer(),
                                drawer_progress: sidebar.drawer_progress(),
                                projection,
                                pending: &pending,
                                input: &input,
                                paste_preview: paste_preview.as_deref(),
                                status: &status,
                                notice: notice.as_deref(),
                                passport_dialog: passport_dialog.as_ref(),
                                provider_dialog: provider_dialog.as_ref(),
                                add_provider_dialog: add_provider_dialog.as_ref(),
                                theme_dialog: theme_dialog.as_ref(),
                                connect_dialog: connect_dialog.as_ref(),
                                settings_dialog: settings_dialog.as_ref(),
                                harness_dialog: harness_dialog.as_ref(),
                                permission_dialog: permission_dialog.as_ref(),
                                context_dialog: context_dialog.as_ref(),
                                tool_dialog: tool_dialog.as_ref(),
                                tool_detail_dialog: tool_detail_dialog.as_ref(),
                                git_dialog: git_dialog.as_ref(),
                                git_status: git_status.as_ref(),
                                slash_hits: &slash_hits,
                                slash_selected,
                                mentions: Some(&mentions),
                                search: search.as_deref(),
                                hide_tools,
                                message_roles,
                                scroll: presentation.animated_scroll,
                                permission_mode,
                                model: &presentation.model,
                                provider: &presentation.provider,
                                mode_menu: mode_menu.as_ref(),
                                project_picker: project_picker.as_ref(),
                                folder_picker: folder_picker.as_ref(),
                                question_dialog: question_dialog.as_ref(),
                                session_picker: session_picker.as_ref(),
                                user_label: &passport_username,
                                running: presentation.running,
                                tick,
                                pointer,
                                text_selection: transcript_selection.current(),
                            }),
                            &mut transcript_cache,
                            &mut dialog_visuals,
                            animation_now,
                            onboarding.as_mut(),
                            &passport_username,
                            passport_user_token.is_some(),
                        );
                        if let Some(selected) = daemon_ui.confirm_exit() {
                            let theme = theme::Theme::current();
                            view::render_exit_confirm_dialog(
                                frame,
                                frame.area(),
                                pointer,
                                selected,
                                &theme,
                                &mut hits,
                            );
                        }
                    })
                    .map_err(blora_types::BloraError::exec)?;
                needs_redraw = false;
            }
            let finished = frame_coordinator::finish_frame(
                scope,
                frame_coordinator::CompletionContext {
                    foreground: &mut foreground,
                    cancel: &mut cancel,
                    status: &mut status,
                    git: &mut git_frame,
                    runtime,
                    workspace: &active_workspace,
                    git_dialog: git_dialog.as_mut(),
                    git_jobs: &mut git_jobs,
                    side_jobs: &mut side_jobs,
                    right_panel: &mut right_panel,
                    permission: permission_mode,
                    external_harness: presentation.external_harness,
                    model: &model_override,
                    provider: &provider_override,
                    token: passport_user_token.clone(),
                    git_status: &mut git_status,
                },
            );
            if let Some(runtime) = runtime {
                foreground.recheck(scope, runtime, &cancel, &mut status);
            }
            if finished {
                // Work can finish after this frame was drawn. Request one more
                // frame so running indicators and status text stop immediately.
                needs_redraw = true;
            }
            let wait = frame_coordinator::poll_interval(frame_coordinator::PollStateInput {
                dialog_animation: dialog_visuals.active(animation_now),
                scroll_animation: scroll_animation.active(animation_now),
                drawer_animation: drawer_animation.active(animation_now),
                panel_motion: right_panel.motion_active(animation_now),
                chat_running: right_panel.chat.as_ref().is_some_and(|chat| chat.running),
                foreground_running: foreground.running() || daemon_ui.running,
                git_actions_pending: git_jobs.actions_pending(),
                picker_job_pending: session_job.pending(),
                provider_catalog_loading: provider_jobs.catalog_loading(),
                picker_searching: session_picker
                    .as_ref()
                    .is_some_and(|picker| picker.searching),
            });
            if event::poll(wait).map_err(blora_types::BloraError::exec)? {
                let mut event = event::read().map_err(blora_types::BloraError::exec)?;
                while matches!(
                    event,
                    Event::Mouse(crossterm::event::MouseEvent {
                        kind: MouseEventKind::Moved,
                        ..
                    }) | Event::Resize(_, _)
                ) && event::poll(Duration::ZERO).map_err(blora_types::BloraError::exec)?
                {
                    event = event::read().map_err(blora_types::BloraError::exec)?;
                }
                needs_redraw = true;
                if let Event::Mouse(mouse) = &event {
                    pointer = Some((mouse.column, mouse.row));
                }
                let top_dialog = dialog_stack.top();
                use interaction_state::Divider;
                let divider_action = divider_drag.route_with_selection(
                    &event,
                    top_dialog.is_some() || dialog_visuals.active(Instant::now()),
                    sidebar.drawer() != view::MobileDrawer::None,
                    &mut transcript_selection,
                    |column, row| {
                        if hits
                            .sidebar_divider
                            .is_some_and(|rect| rect.contains((column, row).into()))
                        {
                            (Some(Divider::Left), false)
                        } else if right_panel.resize_hit(column, row) {
                            (Some(Divider::Right), false)
                        } else {
                            (
                                None,
                                hits.hit(column, row) == Some(view::Hit::SidebarToggle),
                            )
                        }
                    },
                );
                match frame_coordinator::commit_divider_action(
                    divider_action,
                    frame_coordinator::DividerTargets {
                        sidebar: &mut sidebar,
                        right_panel: &mut right_panel,
                        screen: || {
                            terminal
                                .size()
                                .map(|size| {
                                    ratatui::layout::Rect::new(0, 0, size.width, size.height)
                                })
                                .map_err(blora_types::BloraError::exec)
                        },
                    },
                )
                .map_err(blora_types::BloraError::exec)?
                {
                    frame_coordinator::DividerCommit::Continue => {}
                    frame_coordinator::DividerCommit::ResumeLoop => continue,
                }
                if let Event::Mouse(mouse) = &event {
                    let selection_allowed = top_dialog.is_none()
                        && !dialog_visuals.active(Instant::now())
                        && sidebar.drawer() == view::MobileDrawer::None;
                    match mouse.kind {
                        MouseEventKind::Down(MouseButton::Left) => {
                            right_panel
                                .note_text_press((mouse.column, mouse.row), selection_allowed);
                        }
                        MouseEventKind::Drag(MouseButton::Left) => {
                            if right_panel.drag_text_selection((mouse.column, mouse.row)) {
                                continue;
                            }
                        }
                        MouseEventKind::Up(MouseButton::Left) => {
                            if let Some(text) = right_panel.finish_text_selection() {
                                status = copy_text_to_clipboard(&text);
                                continue;
                            }
                        }
                        _ => {}
                    }
                }
                let Some(runtime) = runtime else {
                    if let Some(daemon) = &daemon {
                        if top_dialog.is_none()
                            && right_panel.agents_focused()
                            && let Event::Key(key) = &event
                            && key.kind == KeyEventKind::Press
                        {
                            let was_capturing = right_panel.agents_capture_active();
                            let items = right_panel.agent_items(projection);
                            let route = right_panel.agents_key_route(
                                key.code,
                                items,
                                right_panel::AgentControl::Daemon(
                                    &client.as_ref().expect("daemon client"),
                                ),
                                projection
                                    .and_then(|p| p.session.as_ref()?.parent_session_id.as_ref()),
                            );
                            if let Some(target) = route.selection() {
                                if right_panel.daemon_editor_dirty() {
                                    status = "有未保存草稿；请保存或撤销修改后再切换会话".into();
                                } else {
                                    if let Err(error) = daemon_ui
                                        .dispatch(daemon, main_daemon::Command::Select(target))
                                    {
                                        status = error;
                                    } else {
                                        status = "正在切换 child session".to_owned();
                                    }
                                }
                                continue;
                            }
                            if was_capturing
                                || right_panel.agents_focused()
                                || key.code == KeyCode::Esc
                            {
                                continue;
                            }
                        }
                        daemon_ui.event(
                            daemon,
                            event,
                            &hits,
                            &mut input,
                            &mut status,
                            &mut notice,
                            &mut scroll,
                            &mut sidebar,
                            &mut session_picker,
                            &session_coordinator,
                            &sessions,
                            &mut mode_menu,
                            projection,
                            &mut question_dialog,
                            &active_workspace,
                            if main_owner {
                                &mut permission_mode
                            } else {
                                &mut right_permission_mode
                            },
                            &mut right_panel,
                            &mut context_dialog,
                            &mut git_dialog,
                            &mut slash_selected,
                            main_daemon::DaemonDialogTargets {
                                top_dialog,
                                confirmed_permission: &mut confirmed_permission,
                                main_permission_owner: main_owner,
                                dialog_stack: &mut dialog_stack,
                                settings_dialog: &mut settings_dialog,
                                provider_dialog: &mut provider_dialog,
                                add_dialog: &mut add_provider_dialog,
                                provider_jobs: &mut provider_jobs,
                                scope,
                                theme_dialog: &mut theme_dialog,
                                connect_dialog: &mut connect_dialog,
                                permission_dialog: &mut permission_dialog,
                                display_preferences: preferences,
                                harness_dialog: &mut harness_dialog,
                                tool_dialog: &mut tool_dialog,
                                tool_detail_dialog: &mut tool_detail_dialog,
                                onboarding: &mut onboarding,
                                logged_in,
                                reduce_motion: &mut reduce_motion,
                                message_roles: &mut message_roles,
                                hide_tools: &mut hide_tools,
                                model: &mut model_override,
                                provider: &mut provider_override,
                                search: &mut search,
                            },
                        );
                    }
                    continue;
                };
                let routing = interaction_state::EventRoutingSnapshot {
                    top_dialog,
                    dialog_animating: dialog_visuals.active(Instant::now()),
                };
                match event_routing::dispatch_early(event_routing::EarlyRouteContext {
                    runtime,
                    event: &event,
                    routing,
                    visuals: &dialog_visuals,
                    pending: &pending,
                    cancel: &cancel,
                    input: &mut input,
                    history: &mut input_history,
                    mentions: &mut mentions,
                    right_panel: &mut right_panel,
                    dialog_stack: &mut dialog_stack,
                    provider_dialog: &mut provider_dialog,
                    permission_dialog: &mut permission_dialog,
                    context_dialog: &mut context_dialog,
                    model_override: &model_override,
                    provider_override: &provider_override,
                    permission_mode,
                    right_permission_mode: &mut right_permission_mode,
                    logged_in,
                    active_workspace: &active_workspace,
                    notice_visible: notice.is_some(),
                    notice_hit: hits.notice,
                    notice_overlay: hits.overlay,
                    sidebar: &mut sidebar,
                    drawer_animation: &mut drawer_animation,
                    hits: &hits,
                    projection,
                }) {
                    event_routing::EarlyRoute::Consumed => continue,
                    event_routing::EarlyRoute::SelectSession(target) => {
                        commit_visible_session_selection(
                            target,
                            sessions.len(),
                            &mut index,
                            &mut cached,
                        );
                        continue;
                    }
                    event_routing::EarlyRoute::SelectAgentSession(target) => {
                        if let Some(target) =
                            sessions.iter().position(|session| session.id == target)
                        {
                            commit_visible_session_selection(
                                target,
                                sessions.len(),
                                &mut index,
                                &mut cached,
                            );
                        } else {
                            status = "child session 不在当前会话列表中，无法切换".to_owned();
                        }
                        continue;
                    }
                    event_routing::EarlyRoute::Quit => break Ok(()),
                    event_routing::EarlyRoute::Continue => {}
                }
                if top_dialog == Some(DialogId::Onboarding) {
                    if matches!(
                        onboarding::dispatch_event(
                            event,
                            runtime,
                            &mut onboarding,
                            passport_user_token.is_some(),
                            &mut status,
                        ),
                        Some(onboarding::AppliedOutcome::Quit)
                    ) {
                        if !terminal_session::request_quit(&cancel, || {
                            right_panel.guard_file_leave()
                        }) {
                            continue;
                        }
                        break Ok(());
                    }
                    continue;
                }
                let mut pending_submit = None;
                match event {
                    Event::Paste(text) => {
                        route_paste(
                            top_dialog,
                            &text,
                            PasteTargets {
                                input: &mut input,
                                history: &mut input_history,
                                preview: &mut paste_preview,
                                session_picker: session_picker.as_mut(),
                                question: question_dialog.as_mut(),
                                add_provider: add_provider_dialog.as_mut(),
                                git: git_dialog.as_mut(),
                            },
                            &session_coordinator,
                            &sessions,
                        );
                    }
                    Event::Key(key) if key.kind == KeyEventKind::Press => {
                        if let Some(action) =
                            main_keyboard::global_shortcut(top_dialog, &key, &input, main_owner)
                        {
                            match action {
                                main_keyboard::GlobalShortcut::NewSession => {
                                    if view::is_empty_session(projection, sessions.get(index)) {
                                        status = "当前已是新对话".to_owned();
                                    } else {
                                        session_lifecycle::create_new_session(
                                            runtime,
                                            picker_backend,
                                            &active_workspace,
                                            &mut sessions,
                                            &mut index,
                                            &mut status,
                                        );
                                    }
                                }
                                main_keyboard::GlobalShortcut::OpenSlashMenu => {
                                    slash::open(&mut input, &mut slash_selected);
                                }
                                main_keyboard::GlobalShortcut::NextPermissionMode => {
                                    if main_owner {
                                        let _ =
                                            main_keyboard::apply_global_shortcut_with_preferences(
                                                action,
                                                top_dialog,
                                                &key,
                                                &mut permission_mode,
                                                &mut confirmed_permission,
                                                preferences,
                                                &mut status,
                                            );
                                    } else {
                                        let _ = main_keyboard::apply_right_permission_shortcut(
                                            action,
                                            top_dialog,
                                            &key,
                                            &mut right_permission_mode,
                                            &mut status,
                                        );
                                    }
                                }
                                main_keyboard::GlobalShortcut::ToggleInfoPanel => {
                                    let (w, h) = crossterm::terminal::size().unwrap_or((124, 24));
                                    right_panel.toggle_info_in(&sidebar, w, h);
                                }
                                main_keyboard::GlobalShortcut::OpenSessionPicker => {
                                    dialog_stack.activate(dialogs::DialogId::Session);
                                    session_picker = Some(
                                        session_coordinator.open(&sessions, session_id.as_ref()),
                                    );
                                }
                            }
                            continue;
                        }
                        let key_event = key;
                        match main_keyboard::dispatch(main_keyboard::KeyboardContext {
                            runtime,
                            scope,
                            key: key_event,
                            top_dialog,
                            active_workspace: &active_workspace,
                            sessions: &mut sessions,
                            index: &mut index,
                            cached: &mut cached,
                            session_id: session_id.as_ref(),
                            sidebar: &mut sidebar,
                            drawer_animation: &mut drawer_animation,
                            right_panel: &mut right_panel,
                            notice: &mut notice,
                            input: &mut input,
                            history: &mut input_history,
                            paste_preview: &mut paste_preview,
                            slash_selected: &mut slash_selected,
                            slash_hits: &slash_hits,
                            scroll: &mut scroll,
                            scroll_animation: &mut scroll_animation,
                            transcript_selection: &mut transcript_selection,
                            pending: &pending,
                            modal_presence: main_keyboard::KeyboardModalPresence {
                                project_picker: &mut project_picker,
                                folder_picker: &mut folder_picker,
                                session_picker: &mut session_picker,
                                mode_menu: &mut mode_menu,
                                git_dialog: &mut git_dialog,
                                tool_detail_dialog: &mut tool_detail_dialog,
                                tool_dialog: &mut tool_dialog,
                                add_provider_dialog: &mut add_provider_dialog,
                                theme_dialog: &mut theme_dialog,
                                connect_dialog: &mut connect_dialog,
                                provider_dialog: &mut provider_dialog,
                                context_dialog: &mut context_dialog,
                                settings_dialog: &mut settings_dialog,
                                question_dialog: &mut question_dialog,
                                harness_dialog: &mut harness_dialog,
                                permission_dialog: &mut permission_dialog,
                                passport_dialog: &mut passport_dialog,
                                onboarding: &mut onboarding,
                                dialog_stack: &mut dialog_stack,
                            },
                            values: main_keyboard::KeyboardValues {
                                permission_mode: if main_owner {
                                    &mut permission_mode
                                } else {
                                    &mut right_permission_mode
                                },
                                confirmed_permission: &mut confirmed_permission,
                                reduce_motion: &mut reduce_motion,
                                message_roles: &mut message_roles,
                                hide_tools: &mut hide_tools,
                                model: &mut model_override,
                                provider: &mut provider_override,
                                status: &mut status,
                                logged_in,
                                foreground_running: foreground.running(),
                                coordinator: &session_coordinator,
                                provider_jobs: &mut provider_jobs,
                                git_jobs: &mut git_jobs,
                                git_status: &mut git_status,
                                git_file_click: &mut git_file_click,
                                question_frame: &question_frame,
                                display_preferences: preferences,
                                main_permission_owner: main_owner,
                            },
                        }) {
                            main_keyboard::KeyboardOutcome::Consumed => {}
                            main_keyboard::KeyboardOutcome::Stop => {
                                cancel.cancel();
                                status = "已请求停止".into();
                            }
                            main_keyboard::KeyboardOutcome::Submit(submit) => {
                                pending_submit = Some(submit);
                            }
                        }
                    }
                    Event::Mouse(mouse) => {
                        pointer = Some((mouse.column, mouse.row));
                        match mouse.kind {
                            MouseEventKind::ScrollUp | MouseEventKind::ScrollDown => {
                                use input_routing::{WheelAction, WheelDialogs, route_wheel};

                                match route_wheel(
                                    top_dialog,
                                    &hits,
                                    mouse,
                                    &mut sidebar,
                                    WheelDialogs {
                                        session: session_picker.as_mut(),
                                        context: context_dialog.as_mut(),
                                        harness: harness_dialog.as_mut(),
                                        permission: permission_dialog.as_mut(),
                                        git: git_dialog.as_mut(),
                                        folder: folder_picker.as_mut(),
                                        question: question_dialog.as_mut(),
                                        tool: tool_dialog.as_mut(),
                                        tool_detail: tool_detail_dialog.as_mut(),
                                    },
                                ) {
                                    WheelAction::Consumed => {}
                                    WheelAction::Slash { up } => {
                                        slash::scroll_selection(
                                            &mut slash_selected,
                                            up,
                                            slash_hits.len(),
                                        );
                                    }
                                    WheelAction::Transcript(action) => {
                                        scroll =
                                            scroll_animation.apply(scroll, action, Instant::now());
                                    }
                                }
                            }
                            MouseEventKind::Moved | MouseEventKind::Drag(MouseButton::Left) => {
                                if !transcript_selection.drag_for_layout(
                                    (mouse.column, mouse.row),
                                    sidebar.drawer() != view::MobileDrawer::None,
                                    top_dialog.is_some(),
                                ) {
                                    continue;
                                }
                                let hit = hits.hit(mouse.column, mouse.row);
                                if !input_routing::pointer_hit_allowed(
                                    sidebar.drawer(),
                                    top_dialog,
                                    hit.as_ref(),
                                ) {
                                    continue;
                                }
                                match interaction_state::route_drawer_hover(
                                    &mut sidebar,
                                    &mut drawer_animation,
                                    hit.as_ref(),
                                    &mut right_panel,
                                    &event,
                                    runtime,
                                    &active_workspace,
                                    Instant::now(),
                                ) {
                                    interaction_state::DrawerHoverEvent::Continue => {}
                                    interaction_state::DrawerHoverEvent::Consume
                                    | interaction_state::DrawerHoverEvent::DelegatePanel => {
                                        continue;
                                    }
                                }
                                match hit.clone() {
                                    Some(view::Hit::PermissionRow(index)) => {
                                        if let Some(dialog) = permission_dialog.as_mut() {
                                            dialog.hover(index);
                                        }
                                    }
                                    Some(view::Hit::Slash(idx)) => {
                                        slash::select_pointer(
                                            &mut slash_selected,
                                            idx,
                                            slash_hits.len(),
                                        );
                                    }
                                    hit if theme_dialog::dispatch_pointer(
                                        top_dialog,
                                        hit.as_ref(),
                                        false,
                                        &mut theme_dialog,
                                        &mut status,
                                    ) => {}
                                    _ => {}
                                }
                                provider_dialog::dispatch_hover(
                                    hit.as_ref(),
                                    provider_dialog::HoverTargets {
                                        dialog: &mut provider_dialog,
                                        add_dialog: &mut add_provider_dialog,
                                        jobs: &mut provider_jobs,
                                        scope,
                                    },
                                );
                            }
                            MouseEventKind::Up(MouseButton::Left) => {
                                if let Some(text) = selection::finish_transcript_selection(
                                    &mut transcript_selection,
                                    sidebar.drawer() != view::MobileDrawer::None,
                                    top_dialog.is_some(),
                                    &transcript_cache.lines,
                                    hits.transcript,
                                    scroll,
                                    // The renderer appends a spinner row while
                                    // running; count it so window origins match.
                                    usize::from(
                                        presentation.running
                                            && projection.is_some()
                                            && !transcript_cache.lines.is_empty(),
                                    ),
                                ) {
                                    status = copy_text_to_clipboard(&text);
                                }
                            }
                            MouseEventKind::Down(MouseButton::Left) => {
                                let hit = hits.hit(mouse.column, mouse.row);
                                let pointer_projection =
                                    cached.as_ref().map(|(_, projection)| projection.clone());
                                match main_pointer::dispatch(main_pointer::PointerContext {
                                    runtime,
                                    scope,
                                    mouse,
                                    hit,
                                    transcript: hits.transcript,
                                    workspace: &active_workspace,
                                    sessions: &mut sessions,
                                    index: &mut index,
                                    cached: &mut cached,
                                    projection: pointer_projection.as_ref(),
                                    session_id: session_id.as_ref(),
                                    sidebar: &mut sidebar,
                                    drawer_animation: &mut drawer_animation,
                                    right_panel: &mut right_panel,
                                    dialog_stack: &mut dialog_stack,
                                    dialog_presence,
                                    dialogue: main_pointer::PointerDialogs {
                                        foreground_running: foreground.running(),
                                        logged_in,
                                        current_harness,
                                        passport_token: passport_user_token.as_deref(),
                                    },
                                    settings_values: main_pointer::PointerSettings {
                                        reduce_motion: &mut reduce_motion,
                                        message_roles: &mut message_roles,
                                        hide_tools: &mut hide_tools,
                                        model: &mut model_override,
                                        provider: &mut provider_override,
                                        picker_backend,
                                    },
                                    main_permission_owner: main_owner,
                                    permission_mode: if main_owner {
                                        &mut permission_mode
                                    } else {
                                        &mut right_permission_mode
                                    },
                                    confirmed_permission: &mut confirmed_permission,
                                    display_preferences: preferences,
                                    tool_summary_click: &mut tool_summary_click,
                                    transcript_selection: &mut transcript_selection,
                                    question: &mut question_dialog,
                                    question_frame: &question_frame,
                                    folder_picker: &mut folder_picker,
                                    harness_dialog: &mut harness_dialog,
                                    permission_dialog: &mut permission_dialog,
                                    cancel: &mut cancel,
                                    pending: &pending,
                                    project_picker: &mut project_picker,
                                    session_coordinator: &session_coordinator,
                                    session_picker: &mut session_picker,
                                    mode_menu: &mut mode_menu,
                                    context_dialog: &mut context_dialog,
                                    settings_dialog: &mut settings_dialog,
                                    onboarding: &mut onboarding,
                                    theme_dialog: &mut theme_dialog,
                                    connect_dialog: &mut connect_dialog,
                                    provider_dialog: &mut provider_dialog,
                                    add_provider_dialog: &mut add_provider_dialog,
                                    provider_jobs: &mut provider_jobs,
                                    passport_dialog: &mut passport_dialog,
                                    passport_browser_opened: &mut passport_browser_opened,
                                    passport_url: passport_url.as_deref(),
                                    tool_dialog: &mut tool_dialog,
                                    tool_detail_dialog: &mut tool_detail_dialog,
                                    git_dialog: &mut git_dialog,
                                    git_jobs: &mut git_jobs,
                                    git_status: &mut git_status,
                                    git_file_click: &mut git_file_click,
                                    input: &mut input,
                                    slash_selected: &mut slash_selected,
                                    slash_hits: &slash_hits,
                                    notice: &mut notice,
                                    status: &mut status,
                                }) {
                                    main_pointer::PointerOutcome::Consumed => {}
                                    main_pointer::PointerOutcome::Submit(submit) => {
                                        pending_submit = Some(submit);
                                    }
                                    main_pointer::PointerOutcome::Quit => break Ok(()),
                                }
                            }
                            _ => {}
                        }
                    }
                    _ => {}
                }
                if let Some(pending_submit) = pending_submit {
                    let (source, selected_command) = pending_submit.into_parts();
                    if selected_command.is_some() || input.starts_with('/') {
                        let command = slash_outcome::prepare_selected_or_submission(
                            slash_outcome::SubmissionContext {
                                selected_command,
                                input: &mut input,
                                suggestions: &slash_hits,
                                selected: &mut slash_selected,
                                foreground_running: foreground.running(),
                                current_harness,
                                stack: &mut dialog_stack,
                                harness_dialog: &mut harness_dialog,
                                status: &mut status,
                            },
                        );
                        let Some(command) = command else { continue };
                        if let Some(id) = session_id.as_ref() {
                            let outcome = slash(SlashContext {
                                runtime,
                                approval_backend: runtime,
                                session_usage_backend: runtime,
                                display_preferences: runtime,
                                reduce_motion: &mut reduce_motion,
                                message_roles: &mut message_roles,
                                command: &command,
                                session_id: id,
                                permission_mode: if main_owner {
                                    &mut permission_mode
                                } else {
                                    &mut right_permission_mode
                                },
                                main_permission_owner: main_owner,
                                sessions: &mut sessions,
                                index: &mut index,
                                workspace: &active_workspace,
                                cancel: &cancel,
                                search: &mut search,
                                hide_tools: &mut hide_tools,
                                model: &mut model_override,
                                provider: &mut provider_override,
                            });
                            if matches!(split_slash(&command).0, "queue" | "steer" | "interject")
                                && !foreground.running()
                                && (command.trim() == "/queue resume"
                                    || split_slash(&command).0 != "queue")
                            {
                                foreground.wake(
                                    id,
                                    run_policy::tui_run_options(
                                        permission_mode,
                                        &model_override,
                                        &provider_override,
                                        passport_user_token.clone(),
                                    ),
                                );
                            }
                            if matches!(outcome, slash_outcome::SlashOutcome::SessionPicker) {
                                dialog_stack.activate(dialogs::DialogId::Session);
                                session_picker =
                                    Some(session_coordinator.open(&sessions, session_id.as_ref()));
                                continue;
                            }
                            let guard_allowed =
                                if matches!(outcome, slash_outcome::SlashOutcome::Quit) {
                                    if matches!(source, foreground_run::SubmitSource::Mouse) {
                                        cancel.cancel();
                                    }
                                    right_panel.guard_file_leave()
                                } else {
                                    true
                                };
                            match slash_outcome::commit(
                                outcome,
                                &source,
                                slash_outcome::SlashApplyContext {
                                    right_panel: &mut right_panel,
                                    dialog_stack: &mut dialog_stack,
                                    settings_dialog: &mut settings_dialog,
                                    cancel: &cancel,
                                    notice: &mut notice,
                                    status: &mut status,
                                    provider_dialog: &mut provider_dialog,
                                    provider_override: &provider_override,
                                    model_override: &model_override,
                                    logged_in,
                                    theme_dialog: &mut theme_dialog,
                                    connect_dialog: &mut connect_dialog,
                                    passport_user_token: &mut passport_user_token,
                                    passport_username: &mut passport_username,
                                    passport_needs_login: &mut passport_needs_login,
                                    onboarding: &mut onboarding,
                                },
                                || guard_allowed,
                            ) {
                                slash_outcome::CommitResult::Blocked => continue,
                                slash_outcome::CommitResult::Applied(true) => break Ok(()),
                                slash_outcome::CommitResult::Applied(false) => {}
                            }
                        }
                    } else {
                        if let Some(active_id) = session_id.as_ref()
                            && let Some(summary) = sessions.get_mut(index)
                            && summary
                                .title
                                .as_deref()
                                .is_none_or(|t| t.trim().is_empty() || t.trim() == "tui")
                            && let Some(short_title) = view::fallback_title_from_text(&input)
                        {
                            if runtime
                                .set_session_title(active_id, &short_title, true)
                                .is_ok()
                            {
                                summary.title = Some(short_title);
                            }
                        }
                        let outcome = foreground.submit(
                            scope,
                            runtime,
                            &cancel,
                            RunTarget {
                                session: session_id.as_ref(),
                                harness: current_harness,
                                permission: permission_mode,
                                model: &model_override,
                                provider: &provider_override,
                                passport_token: passport_user_token.as_deref(),
                            },
                            Draft {
                                input: &mut input,
                                history: &mut input_history,
                                paste_preview: &mut paste_preview,
                            },
                            source,
                        );
                        if matches!(
                            commit_submit_outcome(outcome, &mut status, &mut notice),
                            SubmitCommit::ResumeLoop
                        ) {
                            continue;
                        }
                    }
                }
            }
        }
    });

    if let Some(runtime) = runtime {
        right_panel.persist_editor_workspace(runtime);
    }
    result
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

fn legacy_permission(enabled: bool) -> PermissionMode {
    if enabled {
        PermissionMode::Yolo
    } else {
        PermissionMode::Auto
    }
}

#[cfg(test)]
mod daemon_projection_update_tests {
    use super::*;
    use blora_events::{KnownPayload, NewEvent, SessionCreated, SubagentSpawned};
    use blora_types::SystemClock;

    #[test]
    fn daemon_update_always_carries_the_loaded_canonical_projection() {
        let session = SessionId::generate();
        let child = SessionId::generate();
        let agent = AgentId::generate();
        let mut projection = blora_session::SessionProjection::new();
        projection
            .apply(
                &blora_events::EventEnvelope::from_new(
                    NewEvent::new(
                        session.clone(),
                        KnownPayload::SessionCreated(SessionCreated {
                            title: None,
                            workspace_path: "/tmp".into(),
                            mode: Mode::Code,
                            parent_session_id: None,
                        }),
                    ),
                    1,
                    &SystemClock,
                )
                .unwrap(),
            )
            .unwrap();
        projection
            .apply(
                &blora_events::EventEnvelope::from_new(
                    NewEvent::new(
                        session.clone(),
                        KnownPayload::SubagentSpawned(SubagentSpawned {
                            agent_id: agent.clone(),
                            role: "worker".into(),
                            child_session_id: Some(child),
                            prompt: None,
                            depth: 1,
                        }),
                    ),
                    2,
                    &SystemClock,
                )
                .unwrap(),
            )
            .unwrap();
        let update = main_daemon::ViewUpdate {
            sessions: Vec::new(),
            active: session,
            projection: Some(projection),
            approvals: Vec::new(),
            interrupted: false,
            recovery_blocked: false,
            running: false,
            agent_error: None,
            workspace_default: None,
        };
        assert_eq!(update.projection.unwrap().subagents[0].id, agent);
    }
}
