// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::thread;

use crate::{ForegroundRun, git_dialog, git_status, right_panel, side_jobs};
use blora_policy::PermissionMode;
use blora_runtime::{CancelToken, Runtime};

pub(super) fn sync_frame_animations(
    sidebar: &mut crate::view::SidebarState,
    drawer: &mut crate::interaction_state::DrawerAnimation,
    dialogs: &mut crate::dialogs::DialogVisuals,
    stack: &crate::dialogs::DialogStack,
    now: std::time::Instant,
) {
    drawer.sync_frame(sidebar, now);
    dialogs.sync(stack.as_slice(), now);
}

#[cfg(test)]
mod animation_sync_tests {
    use super::*;
    use crate::interaction_state::{DrawerAnimation, apply_drawer_transition};

    #[test]
    fn frame_animation_sync_updates_drawer_progress_and_dialog_layers_together() {
        let start = std::time::Instant::now();
        let mut sidebar = crate::view::SidebarState::default();
        let mut drawer = DrawerAnimation::default();
        apply_drawer_transition(
            &mut sidebar,
            &mut drawer,
            crate::view::MobileDrawer::Left,
            start,
        );
        let mut stack = crate::dialogs::DialogStack::default();
        stack.activate(crate::dialogs::DialogId::Settings);
        let mut visuals = crate::dialogs::DialogVisuals::default();

        sync_frame_animations(&mut sidebar, &mut drawer, &mut visuals, &stack, start);
        assert_eq!(sidebar.drawer_progress(), 0.0);
        assert_eq!(visuals.layers.len(), 1);
        assert_eq!(visuals.layers[0].id, crate::dialogs::DialogId::Settings);

        let frame = start + crate::interaction_state::DRAWER_ANIMATION_DURATION;
        sync_frame_animations(&mut sidebar, &mut drawer, &mut visuals, &stack, frame);
        assert_eq!(sidebar.drawer_progress(), 1.0);

        stack = crate::dialogs::DialogStack::default();
        sync_frame_animations(
            &mut sidebar,
            &mut drawer,
            &mut visuals,
            &stack,
            frame + crate::dialogs::TRANSITION_DURATION,
        );
        assert_eq!(visuals.layers.len(), 1);
        sync_frame_animations(
            &mut sidebar,
            &mut drawer,
            &mut visuals,
            &stack,
            frame + crate::dialogs::TRANSITION_DURATION * 2,
        );
        assert!(visuals.layers.is_empty());
    }
}

#[cfg(test)]
mod right_panel_frame_tests {
    use super::*;
    use crate::interaction_state::DrawerAnimation;

    #[test]
    fn daemon_frame_sync_commits_geometry_mobile_area_and_motion_state() {
        let mut panel = right_panel::RightPanel::default();
        let mut sidebar = crate::view::SidebarState::default();
        let mut animation = DrawerAnimation::default();
        panel.focused = true;
        panel.reduce_motion = false;
        let now = std::time::Instant::now();
        sync_right_panel_frame(
            &mut panel,
            &mut sidebar,
            &mut animation,
            RightPanelFrameInput {
                runtime: None,
                workspace: std::path::Path::new("."),
                terminal: ratatui::layout::Rect::new(0, 0, 160, 40),
                drawer_open: false,
                permission: PermissionMode::Ask,
                model: "model-a",
                provider: "provider-a",
                reduce_motion: true,
                now,
                projection: None,
            },
        );
        assert!(panel.reduce_motion);
        assert_eq!(sidebar.drawer(), crate::view::MobileDrawer::None);
        assert_eq!(
            panel
                .regions(ratatui::layout::Rect::new(0, 0, 160, 40))
                .1
                .unwrap()
                .width,
            36
        );

        sync_right_panel_frame(
            &mut panel,
            &mut sidebar,
            &mut animation,
            RightPanelFrameInput {
                runtime: None,
                workspace: std::path::Path::new("."),
                terminal: ratatui::layout::Rect::new(0, 0, 160, 40),
                drawer_open: true,
                permission: PermissionMode::Ask,
                model: "model-a",
                provider: "provider-a",
                reduce_motion: false,
                now: now + std::time::Duration::from_millis(16),
                projection: None,
            },
        );
        assert_eq!(
            panel
                .regions(ratatui::layout::Rect::new(0, 0, 160, 40))
                .1
                .unwrap()
                .width,
            36
        );
        assert!(!panel.reduce_motion);
    }
}

pub(super) struct RightPanelFrameInput<'a> {
    pub runtime: Option<&'a Runtime>,
    pub workspace: &'a std::path::Path,
    pub terminal: ratatui::layout::Rect,
    pub drawer_open: bool,
    pub permission: PermissionMode,
    pub model: &'a str,
    pub provider: &'a str,
    pub reduce_motion: bool,
    pub now: std::time::Instant,
    pub projection: Option<&'a blora_session::SessionProjection>,
}

pub(super) fn sync_right_panel_frame(
    panel: &mut right_panel::RightPanel,
    sidebar: &mut crate::view::SidebarState,
    drawer_animation: &mut crate::interaction_state::DrawerAnimation,
    input: RightPanelFrameInput<'_>,
) {
    let RightPanelFrameInput {
        runtime,
        workspace,
        terminal,
        drawer_open,
        permission,
        model,
        provider,
        reduce_motion,
        now,
        projection,
    } = input;
    // The panel lives inside the Liquid window when the desktop is shown.
    let panel_area = crate::view::workspace_area(terminal);
    if let Some(runtime) = runtime {
        panel.sync(runtime, workspace, panel_area);
    } else {
        panel.sync_daemon_geometry(panel_area);
        drawer_animation.set(f64::from(drawer_open), now);
    }
    if panel.visibility_action(terminal.width, terminal.height)
        == right_panel::VisibilityAction::EnsureVisible
    {
        crate::interaction_state::apply_drawer_transition(
            sidebar,
            drawer_animation,
            crate::view::MobileDrawer::Right,
            now,
        );
        panel.focused = true;
    }
    panel.sync_mobile_area(
        terminal,
        sidebar.drawer() == crate::view::MobileDrawer::Right,
    );
    panel.inherit_controls(permission, model, provider);
    if let Some(projection) = projection {
        panel.sync_agents(&projection.subagents);
    } else {
        panel.sync_agents(&[]);
    }
    panel.reduce_motion = reduce_motion;
}

pub(super) struct CompletionContext<'scope, 'state> {
    pub foreground: &'state mut ForegroundRun<'scope>,
    pub cancel: &'state mut CancelToken,
    pub status: &'state mut String,
    pub git: &'state mut git_status::GitFrameCoordinator<'scope>,
    pub runtime: Option<&'scope Runtime>,
    pub workspace: &'state std::path::Path,
    pub git_dialog: Option<&'state mut crate::view::GitDialog>,
    pub git_jobs: &'state mut git_dialog::GitJobs<'scope>,
    pub side_jobs: &'state mut side_jobs::SideJobs<'scope>,
    pub right_panel: &'state mut right_panel::RightPanel,
    pub permission: PermissionMode,
    pub external_harness: bool,
    pub model: &'state str,
    pub provider: &'state str,
    pub token: Option<String>,
    pub git_status: &'state mut Option<crate::view::GitStatusInfo>,
}

/// Reaps completed background work and reports whether it changed visible
/// state, so the caller can schedule a frame after work that finished during
/// the current draw.
pub(super) fn finish_frame<'scope>(
    scope: &'scope thread::Scope<'scope, '_>,
    context: CompletionContext<'scope, '_>,
) -> bool {
    let CompletionContext {
        foreground,
        cancel,
        status,
        git,
        runtime,
        workspace,
        git_dialog,
        git_jobs,
        side_jobs,
        right_panel,
        permission,
        external_harness,
        model,
        provider,
        token,
        git_status,
    } = context;

    let foreground_finished = foreground.finish(cancel, status);
    let git_update = git.finish_jobs(runtime, workspace, git_dialog, git_jobs);
    let git_finished = git_update.is_some();
    if let Some(info) = git_update {
        *git_status = Some(info);
    }
    side_jobs.poll(
        scope,
        right_panel,
        runtime,
        permission,
        if external_harness { "" } else { model },
        if external_harness { "" } else { provider },
        token,
    );
    foreground_finished || git_finished
}

pub(super) struct PresentationInput<'a> {
    pub model_override: &'a str,
    pub provider_override: &'a str,
    pub passport_token_present: bool,
    pub foreground_running: bool,
    pub daemon_running: bool,
    pub base_scroll: usize,
    pub scroll_animation: &'a crate::interaction_state::ScrollAnimation,
    pub now: std::time::Instant,
    pub harness: blora_types::HarnessKind,
}

pub(super) struct FramePresentation {
    pub logged_in: bool,
    pub model: String,
    pub provider: String,
    pub running: bool,
    pub animated_scroll: usize,
    pub harness: blora_types::HarnessKind,
    pub external_harness: bool,
}

pub(super) fn presentation(input: PresentationInput<'_>) -> FramePresentation {
    let model = if input.model_override.is_empty() {
        std::env::var("BLORA_MODEL").unwrap_or_default()
    } else {
        input.model_override.to_owned()
    };
    let provider = if input.provider_override.is_empty() {
        std::env::var("BLORA_PROVIDER")
            .ok()
            .filter(|provider| !provider.is_empty())
            .unwrap_or_else(|| "Bloret PassPort".to_owned())
    } else {
        input.provider_override.to_owned()
    };
    FramePresentation {
        logged_in: input.passport_token_present,
        model,
        provider,
        running: input.foreground_running || input.daemon_running,
        animated_scroll: input.scroll_animation.value(input.base_scroll, input.now),
        harness: input.harness,
        external_harness: input.harness != blora_types::HarnessKind::Blora,
    }
}

#[cfg(test)]
mod presentation_tests {
    use super::*;
    use crate::interaction_state::ScrollAnimation;

    #[test]
    fn presentation_resolves_configuration_and_frame_state_consistently() {
        let animation = ScrollAnimation::default();
        let expected_model = std::env::var("BLORA_MODEL").unwrap_or_default();
        let expected_provider = std::env::var("BLORA_PROVIDER")
            .ok()
            .filter(|provider| !provider.is_empty())
            .unwrap_or_else(|| "Bloret PassPort".to_owned());
        let frame = presentation(PresentationInput {
            model_override: "",
            provider_override: "",
            passport_token_present: true,
            foreground_running: true,
            daemon_running: false,
            base_scroll: 7,
            scroll_animation: &animation,
            now: std::time::Instant::now(),
            harness: blora_types::HarnessKind::Blora,
        });
        assert!(frame.logged_in);
        assert_eq!(frame.model, expected_model);
        assert_eq!(frame.provider, expected_provider);
        assert!(frame.running);
        assert_eq!(frame.animated_scroll, 7);

        let override_frame = presentation(PresentationInput {
            model_override: "chosen-model",
            provider_override: "chosen-provider",
            passport_token_present: false,
            foreground_running: false,
            daemon_running: true,
            base_scroll: 2,
            scroll_animation: &animation,
            now: std::time::Instant::now(),
            harness: blora_types::HarnessKind::ClaudeCode,
        });
        assert!(!override_frame.logged_in);
        assert_eq!(override_frame.model, "chosen-model");
        assert_eq!(override_frame.provider, "chosen-provider");
        assert!(override_frame.running);
        assert_eq!(override_frame.animated_scroll, 2);
        assert_eq!(override_frame.harness, blora_types::HarnessKind::ClaudeCode);
        assert!(override_frame.external_harness);
    }
}

pub(super) struct PollStateInput {
    pub dialog_animation: bool,
    pub scroll_animation: bool,
    pub drawer_animation: bool,
    pub panel_motion: bool,
    pub chat_running: bool,
    pub foreground_running: bool,
    pub git_actions_pending: bool,
    pub picker_job_pending: bool,
    pub provider_catalog_loading: bool,
    pub picker_searching: bool,
}

pub(super) fn poll_interval(input: PollStateInput) -> std::time::Duration {
    crate::interaction_state::EventPollState {
        dialog_animation: input.dialog_animation,
        scroll_animation: input.scroll_animation,
        drawer_animation: input.drawer_animation,
        panel_motion: input.panel_motion,
        chat_running: input.chat_running,
        foreground_running: input.foreground_running,
        git_actions_pending: input.git_actions_pending,
        picker_job_pending: input.picker_job_pending,
        provider_catalog_loading: input.provider_catalog_loading,
        picker_searching: input.picker_searching,
    }
    .interval()
}

#[cfg(test)]
mod poll_interval_tests {
    use super::*;

    fn idle() -> PollStateInput {
        PollStateInput {
            dialog_animation: false,
            scroll_animation: false,
            drawer_animation: false,
            panel_motion: false,
            chat_running: false,
            foreground_running: false,
            git_actions_pending: false,
            picker_job_pending: false,
            provider_catalog_loading: false,
            picker_searching: false,
        }
    }

    #[test]
    fn poll_interval_prioritizes_animation_then_work_then_idle() {
        assert_eq!(poll_interval(idle()), std::time::Duration::from_millis(200));
        let mut work = idle();
        work.foreground_running = true;
        assert_eq!(poll_interval(work), std::time::Duration::from_millis(50));
        let mut animation = idle();
        animation.drawer_animation = true;
        assert_eq!(poll_interval(animation), crate::dialogs::ANIMATION_FRAME);
    }
}

pub(super) enum DividerCommit {
    Continue,
    ResumeLoop,
}

pub(super) struct DividerTargets<'a, S> {
    pub sidebar: &'a mut crate::view::SidebarState,
    pub right_panel: &'a mut right_panel::RightPanel,
    pub screen: S,
}

pub(super) fn commit_divider_action<S>(
    action: crate::interaction_state::DividerAction,
    targets: DividerTargets<'_, S>,
) -> blora_types::Result<DividerCommit>
where
    S: FnOnce() -> blora_types::Result<ratatui::layout::Rect>,
{
    use crate::interaction_state::{Divider, DividerAction};
    match action {
        DividerAction::Ignore => Ok(DividerCommit::Continue),
        DividerAction::Begin | DividerAction::End => Ok(DividerCommit::ResumeLoop),
        DividerAction::ToggleSidebar => {
            targets.sidebar.collapsed = !targets.sidebar.collapsed;
            Ok(DividerCommit::ResumeLoop)
        }
        DividerAction::Resize(divider, column) => {
            let screen = crate::view::workspace_area((targets.screen)()?);
            match divider {
                Divider::Left => targets
                    .sidebar
                    .resize(targets.right_panel.regions(screen).0, column),
                Divider::Right => targets.right_panel.resize(screen, column),
            }
            Ok(DividerCommit::ResumeLoop)
        }
    }
}

#[cfg(test)]
mod divider_commit_tests {
    use super::*;
    use crate::interaction_state::{Divider, DividerAction};

    #[test]
    fn divider_commit_toggles_sidebar_and_resizes_each_owner() {
        let mut sidebar = crate::view::SidebarState::default();
        let mut panel = right_panel::RightPanel::default();
        let idle_screen = || Ok(ratatui::layout::Rect::new(0, 0, 160, 40));
        assert!(matches!(
            commit_divider_action(
                DividerAction::ToggleSidebar,
                DividerTargets {
                    sidebar: &mut sidebar,
                    right_panel: &mut panel,
                    screen: idle_screen,
                }
            )
            .unwrap(),
            DividerCommit::ResumeLoop
        ));
        assert!(sidebar.collapsed);

        commit_divider_action(
            DividerAction::Resize(Divider::Right, 130),
            DividerTargets {
                sidebar: &mut sidebar,
                right_panel: &mut panel,
                screen: idle_screen,
            },
        )
        .unwrap();
        let workspace = crate::view::workspace_area(ratatui::layout::Rect::new(0, 0, 160, 40));
        assert_eq!(panel.regions(workspace).0.width, 130);

        sidebar.collapsed = false;
        commit_divider_action(
            DividerAction::Resize(Divider::Left, 30),
            DividerTargets {
                sidebar: &mut sidebar,
                right_panel: &mut panel,
                screen: idle_screen,
            },
        )
        .unwrap();
        assert_eq!(sidebar.regions(workspace).0.unwrap().width, 31);
    }

    #[test]
    fn divider_resize_propagates_screen_query_failure_without_mutation() {
        let mut sidebar = crate::view::SidebarState::default();
        let mut panel = right_panel::RightPanel::default();
        assert!(
            commit_divider_action(
                DividerAction::Resize(Divider::Right, 100),
                DividerTargets {
                    sidebar: &mut sidebar,
                    right_panel: &mut panel,
                    screen: || Err(blora_types::BloraError::Other("screen failed".to_owned())),
                }
            )
            .is_err()
        );
    }
}
