// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Input filtering, click tracking, and animation state for the main TUI.

use super::*;

mod scroll;
pub(super) use scroll::{ScrollAction, ScrollAnimation, key_action as scroll_key_action};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct EventPollState {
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

impl EventPollState {
    fn animating(self) -> bool {
        self.dialog_animation || self.scroll_animation || self.drawer_animation || self.panel_motion
    }

    fn work_pending(self) -> bool {
        self.chat_running
            || self.foreground_running
            || self.git_actions_pending
            || self.picker_job_pending
            || self.provider_catalog_loading
            || self.picker_searching
    }

    pub(super) fn interval(self) -> Duration {
        if self.animating() {
            dialogs::ANIMATION_FRAME
        } else if self.work_pending() {
            Duration::from_millis(50)
        } else {
            Duration::from_millis(200)
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum EscapeFallback {
    Ignore,
    CloseDrawer,
    DismissNotice,
    ClearComposer,
}

pub(super) fn escape_fallback(
    top_dialog: Option<DialogId>,
    drawer_open: bool,
    notice_visible: bool,
) -> EscapeFallback {
    if top_dialog.is_some() {
        EscapeFallback::Ignore
    } else if drawer_open {
        EscapeFallback::CloseDrawer
    } else if notice_visible {
        EscapeFallback::DismissNotice
    } else {
        EscapeFallback::ClearComposer
    }
}

pub(super) struct EscapeTargets<'a> {
    pub sidebar: &'a mut view::SidebarState,
    pub drawer_animation: &'a mut DrawerAnimation,
    pub notice: &'a mut Option<String>,
    pub input: &'a mut String,
    pub slash_selected: &'a mut usize,
}

pub(super) fn apply_escape_fallback(
    top_dialog: Option<DialogId>,
    drawer_open: bool,
    notice_visible: bool,
    now: Instant,
    targets: EscapeTargets<'_>,
) -> bool {
    match escape_fallback(top_dialog, drawer_open, notice_visible) {
        EscapeFallback::Ignore => false,
        EscapeFallback::CloseDrawer => {
            apply_drawer_transition(
                targets.sidebar,
                targets.drawer_animation,
                view::MobileDrawer::None,
                now,
            );
            true
        }
        EscapeFallback::DismissNotice => {
            *targets.notice = None;
            true
        }
        EscapeFallback::ClearComposer => {
            targets.input.clear();
            *targets.notice = None;
            *targets.slash_selected = 0;
            true
        }
    }
}

impl DrawerAnimation {
    pub(super) fn sync_frame(&mut self, sidebar: &mut view::SidebarState, now: Instant) {
        sidebar.set_drawer_progress(self.value(now));
        if sidebar.drawer() != view::MobileDrawer::None && !self.active(now) && self.to == 0.0 {
            apply_drawer_transition(sidebar, self, view::MobileDrawer::None, now);
        }
    }
}

#[cfg(test)]
mod frame_timing_tests {
    use super::*;

    #[test]
    fn animations_take_priority_over_background_work() {
        assert_eq!(
            EventPollState {
                dialog_animation: true,
                foreground_running: true,
                ..EventPollState::default()
            }
            .interval(),
            dialogs::ANIMATION_FRAME
        );
        assert_eq!(
            EventPollState {
                git_actions_pending: true,
                ..EventPollState::default()
            }
            .interval(),
            Duration::from_millis(50)
        );
        assert_eq!(
            EventPollState::default().interval(),
            Duration::from_millis(200)
        );
    }

    #[test]
    fn every_background_owner_keeps_polling_responsive() {
        let states = [
            EventPollState {
                chat_running: true,
                ..EventPollState::default()
            },
            EventPollState {
                foreground_running: true,
                ..EventPollState::default()
            },
            EventPollState {
                git_actions_pending: true,
                ..EventPollState::default()
            },
            EventPollState {
                picker_job_pending: true,
                ..EventPollState::default()
            },
            EventPollState {
                provider_catalog_loading: true,
                ..EventPollState::default()
            },
            EventPollState {
                picker_searching: true,
                ..EventPollState::default()
            },
        ];
        assert!(
            states
                .into_iter()
                .all(|state| state.interval() == Duration::from_millis(50))
        );
    }

    #[test]
    fn closing_drawer_keeps_its_identity_until_animation_finishes() {
        let mut sidebar = view::SidebarState::default();
        let mut animation = DrawerAnimation::default();
        let start = Instant::now();
        apply_drawer_transition(
            &mut sidebar,
            &mut animation,
            view::MobileDrawer::Left,
            start,
        );
        let closing = start + DRAWER_ANIMATION_DURATION;
        animate_drawer_close(&mut animation, closing);
        animation.sync_frame(&mut sidebar, closing);
        assert_eq!(sidebar.drawer(), view::MobileDrawer::Left);
        animation.sync_frame(&mut sidebar, closing + DRAWER_ANIMATION_DURATION);
        assert_eq!(sidebar.drawer(), view::MobileDrawer::None);
        assert_eq!(sidebar.drawer_progress(), 0.0);
    }
}

#[cfg(test)]
mod escape_tests {
    use super::{
        DrawerAnimation, EscapeFallback, EscapeTargets, apply_escape_fallback, escape_fallback,
    };
    use crate::{dialogs::DialogId, view};
    use std::time::Instant;

    #[test]
    fn escape_fallback_preserves_modal_drawer_notice_composer_priority() {
        assert_eq!(
            escape_fallback(Some(DialogId::Git), true, true),
            EscapeFallback::Ignore
        );
        assert_eq!(
            escape_fallback(None, true, true),
            EscapeFallback::CloseDrawer
        );
        assert_eq!(
            escape_fallback(None, false, true),
            EscapeFallback::DismissNotice
        );
        assert_eq!(
            escape_fallback(None, false, false),
            EscapeFallback::ClearComposer
        );
    }

    #[test]
    fn escape_fallback_commits_drawer_notice_and_composer_state() {
        let now = Instant::now();
        let mut sidebar = view::SidebarState::default();
        let mut drawer_animation = DrawerAnimation::default();
        let mut notice = Some("notice".to_owned());
        let mut input = "/draft".to_owned();
        let mut selected = 3;

        assert!(apply_escape_fallback(
            None,
            true,
            true,
            now,
            EscapeTargets {
                sidebar: &mut sidebar,
                drawer_animation: &mut drawer_animation,
                notice: &mut notice,
                input: &mut input,
                slash_selected: &mut selected,
            },
        ));
        assert_eq!(sidebar.drawer(), view::MobileDrawer::None);
        assert_eq!(notice.as_deref(), Some("notice"));
        assert_eq!(input, "/draft");

        assert!(apply_escape_fallback(
            None,
            false,
            true,
            now,
            EscapeTargets {
                sidebar: &mut sidebar,
                drawer_animation: &mut drawer_animation,
                notice: &mut notice,
                input: &mut input,
                slash_selected: &mut selected,
            },
        ));
        assert_eq!(notice, None);
        assert_eq!(input, "/draft");

        assert!(apply_escape_fallback(
            None,
            false,
            false,
            now,
            EscapeTargets {
                sidebar: &mut sidebar,
                drawer_animation: &mut drawer_animation,
                notice: &mut notice,
                input: &mut input,
                slash_selected: &mut selected,
            },
        ));
        assert!(input.is_empty());
        assert_eq!(selected, 0);

        assert!(!apply_escape_fallback(
            Some(DialogId::Git),
            false,
            false,
            now,
            EscapeTargets {
                sidebar: &mut sidebar,
                drawer_animation: &mut drawer_animation,
                notice: &mut notice,
                input: &mut input,
                slash_selected: &mut selected,
            },
        ));
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Divider {
    Left,
    Right,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum DividerAction {
    Ignore,
    Begin,
    End,
    Resize(Divider, u16),
    ToggleSidebar,
}

#[derive(Default)]
pub(super) struct DividerDrag(Option<Divider>);

impl DividerDrag {
    pub(super) fn route_with_selection(
        &mut self,
        event: &Event,
        dialog_blocking: bool,
        drawer_open: bool,
        selection: &mut TranscriptSelection,
        hit: impl FnOnce(u16, u16) -> (Option<Divider>, bool),
    ) -> DividerAction {
        let action = self.route(event, dialog_blocking, drawer_open, hit);
        if action == DividerAction::Begin {
            selection.stop();
        }
        action
    }

    pub(super) fn route(
        &mut self,
        event: &Event,
        dialog_blocking: bool,
        drawer_open: bool,
        hit: impl FnOnce(u16, u16) -> (Option<Divider>, bool),
    ) -> DividerAction {
        if dialog_blocking || matches!(event, Event::Resize(_, _)) {
            self.0 = None;
        }
        let Event::Mouse(mouse) = event else {
            return DividerAction::Ignore;
        };
        if mouse.kind == MouseEventKind::Up(MouseButton::Left) && self.0.take().is_some() {
            return DividerAction::End;
        }
        if dialog_blocking || drawer_open {
            return DividerAction::Ignore;
        }
        match mouse.kind {
            MouseEventKind::Drag(MouseButton::Left) => {
                self.0.map_or(DividerAction::Ignore, |divider| {
                    DividerAction::Resize(divider, mouse.column)
                })
            }
            MouseEventKind::Down(MouseButton::Left) => {
                let (divider, toggle) = hit(mouse.column, mouse.row);
                if let Some(divider) = divider {
                    self.0 = Some(divider);
                    DividerAction::Begin
                } else if toggle {
                    DividerAction::ToggleSidebar
                } else {
                    DividerAction::Ignore
                }
            }
            _ => DividerAction::Ignore,
        }
    }
}

#[cfg(test)]
mod divider_tests {
    use super::*;
    use crossterm::event::MouseEvent;

    fn mouse(kind: MouseEventKind) -> Event {
        Event::Mouse(MouseEvent {
            kind,
            column: 12,
            row: 3,
            modifiers: KeyModifiers::NONE,
        })
    }

    #[test]
    fn modal_and_resize_cancel_the_drag_and_drawer_blocks_new_gestures() {
        let mut drag = DividerDrag::default();
        let down = mouse(MouseEventKind::Down(MouseButton::Left));
        let motion = mouse(MouseEventKind::Drag(MouseButton::Left));
        let up = mouse(MouseEventKind::Up(MouseButton::Left));
        let right = |_, _| (Some(Divider::Right), false);

        assert_eq!(drag.route(&down, false, true, right), DividerAction::Ignore);
        assert_eq!(drag.route(&down, false, false, right), DividerAction::Begin);
        assert_eq!(
            drag.route(&motion, false, false, right),
            DividerAction::Resize(Divider::Right, 12)
        );
        assert_eq!(drag.route(&up, false, true, right), DividerAction::End);
        assert_eq!(drag.route(&down, false, false, right), DividerAction::Begin);
        assert_eq!(
            drag.route(&motion, true, false, right),
            DividerAction::Ignore
        );
        assert_eq!(drag.route(&up, false, false, right), DividerAction::Ignore);
        assert_eq!(drag.route(&down, false, false, right), DividerAction::Begin);
        drag.route(&Event::Resize(80, 24), false, false, right);
        assert_eq!(
            drag.route(&motion, false, false, right),
            DividerAction::Ignore
        );
    }

    #[test]
    fn divider_begin_stops_transcript_selection_atomically() {
        let mut drag = DividerDrag::default();
        let mut selection = TranscriptSelection::default();
        selection.begin((1, 1));
        let down = mouse(MouseEventKind::Down(MouseButton::Left));
        assert_eq!(
            drag.route_with_selection(&down, false, false, &mut selection, |_, _| (
                Some(Divider::Left),
                false
            ),),
            DividerAction::Begin
        );
        assert!(!selection.is_selecting());

        selection.begin((2, 2));
        assert_eq!(
            drag.route_with_selection(&down, false, true, &mut selection, |_, _| (
                Some(Divider::Left),
                false
            ),),
            DividerAction::Ignore
        );
        assert!(selection.is_selecting());
    }
}

pub(super) fn transcript_scroll_action(
    key: crossterm::event::KeyCode,
    modal_open: bool,
    input_empty: bool,
    git_dialog_open: bool,
) -> Option<ScrollAction> {
    if modal_open || !input_empty || git_dialog_open {
        return None;
    }
    scroll_key_action(key)
}

pub(super) fn dispatch_transcript_scroll(
    key: crossterm::event::KeyCode,
    modal_open: bool,
    input_empty: bool,
    git_dialog_open: bool,
    scroll: &mut usize,
    animation: &mut ScrollAnimation,
    now: Instant,
) -> bool {
    let Some(action) = transcript_scroll_action(key, modal_open, input_empty, git_dialog_open)
    else {
        return false;
    };
    *scroll = animation.apply(*scroll, action, now);
    true
}

#[cfg(test)]
mod transcript_scroll_routing_tests {
    use super::{
        ScrollAction, ScrollAnimation, dispatch_transcript_scroll, transcript_scroll_action,
    };
    use crossterm::event::KeyCode;
    use std::time::Instant;

    #[test]
    fn transcript_scroll_respects_overlay_gates_and_existing_key_mapping() {
        assert_eq!(
            transcript_scroll_action(KeyCode::PageUp, false, true, false),
            Some(ScrollAction::Nudge(8))
        );
        assert_eq!(
            transcript_scroll_action(KeyCode::Home, false, true, false),
            Some(ScrollAction::JumpToTop)
        );
        assert_eq!(
            transcript_scroll_action(KeyCode::PageDown, false, true, false),
            Some(ScrollAction::Nudge(-8))
        );
        assert_eq!(
            transcript_scroll_action(KeyCode::End, false, true, false),
            Some(ScrollAction::JumpToBottom)
        );
        assert_eq!(
            transcript_scroll_action(KeyCode::PageUp, true, true, false),
            None
        );
        assert_eq!(
            transcript_scroll_action(KeyCode::PageUp, false, false, false),
            None
        );
        assert_eq!(
            transcript_scroll_action(KeyCode::PageUp, false, true, true),
            None
        );
        assert_eq!(
            transcript_scroll_action(KeyCode::Enter, false, true, false),
            None
        );
    }

    #[test]
    fn transcript_scroll_dispatch_applies_only_when_route_is_available() {
        let now = Instant::now();
        let mut scroll = 20;
        let mut animation = ScrollAnimation::default();
        assert!(!dispatch_transcript_scroll(
            KeyCode::PageUp,
            true,
            true,
            false,
            &mut scroll,
            &mut animation,
            now
        ));
        assert_eq!(scroll, 20);
        assert!(dispatch_transcript_scroll(
            KeyCode::PageUp,
            false,
            true,
            false,
            &mut scroll,
            &mut animation,
            now
        ));
        assert_eq!(scroll, 28);
        assert_eq!(animation.to, 28);
    }
}

pub(super) const TOOL_SUMMARY_DOUBLE_CLICK: Duration = Duration::from_millis(500);
pub(super) const DRAWER_ANIMATION_DURATION: Duration = Duration::from_millis(280);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct TranscriptSelection {
    selection: Option<crate::selection::Selection>,
    selecting: bool,
}

#[cfg(test)]
mod transcript_selection_tests {
    use super::TranscriptSelection;

    #[test]
    fn selection_gesture_tracks_drag_and_separates_finish_from_cancel() {
        let mut gesture = TranscriptSelection::default();
        gesture.begin((2, 3));
        gesture.drag((8, 5));
        assert!(gesture.is_selecting());
        assert_eq!(gesture.current().unwrap().start, (2, 3));
        assert_eq!(gesture.current().unwrap().end, (8, 5));
        assert_eq!(gesture.finish().unwrap().end, (8, 5));
        assert!(!gesture.is_selecting());
        assert!(gesture.current().is_some());

        gesture.begin((1, 1));
        gesture.cancel();
        assert_eq!(gesture.current(), None);
        assert!(!gesture.is_selecting());
    }

    #[test]
    fn stop_preserves_selection_without_finishing_a_gesture() {
        let mut gesture = TranscriptSelection::default();
        gesture.begin((1, 1));
        gesture.stop();
        assert!(!gesture.is_selecting());
        assert_eq!(gesture.current().unwrap().start, (1, 1));
        assert_eq!(gesture.finish(), None);
    }

    #[test]
    fn layout_gates_drag_and_finish_without_changing_event_consumption_policy() {
        let mut gesture = TranscriptSelection::default();
        gesture.begin((1, 1));
        assert!(gesture.drag_for_layout((5, 5), false, true));
        assert_eq!(gesture.current().unwrap().end, (1, 1));
        assert_eq!(gesture.finish_for_layout(false, true), None);

        gesture.begin((2, 2));
        assert!(!gesture.drag_for_layout((8, 8), true, false));
        assert_eq!(gesture.current().unwrap().end, (2, 2));
        assert_eq!(gesture.finish_for_layout(true, false), None);
        assert!(!gesture.is_selecting());

        gesture.begin((3, 3));
        gesture.drag_for_layout((4, 4), false, false);
        assert_eq!(gesture.finish_for_layout(false, false).unwrap().end, (4, 4));
    }

    #[test]
    fn layout_gates_selection_start_for_transcript_drawer_and_modal() {
        let mut gesture = TranscriptSelection::default();
        assert!(!gesture.begin_for_layout((2, 3), false, false, false));
        assert!(!gesture.begin_for_layout((2, 3), true, true, false));
        assert!(!gesture.begin_for_layout((2, 3), true, false, true));
        assert_eq!(gesture.current(), None);
        assert!(gesture.begin_for_layout((2, 3), true, false, false));
        assert_eq!(gesture.current().unwrap().start, (2, 3));
    }

    #[test]
    fn transcript_hit_test_uses_rect_and_layout_gates() {
        let mut gesture = TranscriptSelection::default();
        let rect = ratatui::layout::Rect::new(4, 5, 10, 6);
        assert!(!gesture.begin_for_transcript((3, 5), rect, false, false));
        assert!(!gesture.begin_for_transcript((4, 5), rect, true, false));
        assert!(!gesture.begin_for_transcript((4, 5), rect, false, true));
        assert!(gesture.begin_for_transcript((4, 5), rect, false, false));
        assert_eq!(gesture.current().unwrap().start, (4, 5));
    }
}

impl TranscriptSelection {
    pub(super) fn begin_for_transcript(
        &mut self,
        point: (u16, u16),
        transcript: ratatui::layout::Rect,
        drawer_open: bool,
        modal_open: bool,
    ) -> bool {
        self.begin_for_layout(
            point,
            transcript.contains(point.into()),
            drawer_open,
            modal_open,
        )
    }

    pub(super) fn begin_for_layout(
        &mut self,
        point: (u16, u16),
        inside_transcript: bool,
        drawer_open: bool,
        modal_open: bool,
    ) -> bool {
        if !inside_transcript || drawer_open || modal_open {
            return false;
        }
        self.begin(point);
        true
    }

    pub(super) fn drag_for_layout(
        &mut self,
        point: (u16, u16),
        drawer_open: bool,
        modal_open: bool,
    ) -> bool {
        if drawer_open {
            return false;
        }
        if !drawer_open && !modal_open {
            self.drag(point);
        }
        true
    }

    pub(super) fn finish_for_layout(
        &mut self,
        drawer_open: bool,
        modal_open: bool,
    ) -> Option<crate::selection::Selection> {
        if drawer_open {
            self.stop();
            return None;
        }
        let selection = self.finish();
        (!modal_open).then_some(selection).flatten()
    }

    pub(super) fn current(self) -> Option<crate::selection::Selection> {
        self.selection
    }

    #[cfg(test)]
    fn is_selecting(self) -> bool {
        self.selecting
    }

    pub(super) fn begin(&mut self, point: (u16, u16)) {
        self.selection = Some(crate::selection::Selection {
            start: point,
            end: point,
        });
        self.selecting = true;
    }

    pub(super) fn drag(&mut self, point: (u16, u16)) {
        if let Some(selection) = self.selection.as_mut()
            && self.selecting
        {
            selection.end = point;
        }
    }

    pub(super) fn finish(&mut self) -> Option<crate::selection::Selection> {
        let selection = self.selecting.then_some(self.selection).flatten();
        self.selecting = false;
        selection
    }

    pub(super) fn cancel(&mut self) {
        self.selection = None;
        self.selecting = false;
    }

    pub(super) fn stop(&mut self) {
        self.selecting = false;
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum MobileDrawerMouseAction {
    Dismiss,
    OpenLeft,
    OpenRight,
    DelegatePanel,
    SelectSession(usize),
    CloseLeft,
    DelegateRightPanel,
    Consume,
    Continue,
}

pub(super) fn open_permission_from_pointer(
    hit: Option<&view::Hit>,
    stack: &mut crate::dialogs::DialogStack,
    dialog: &mut Option<view::PermissionDialog>,
    permission: PermissionMode,
) -> bool {
    if !matches!(hit, Some(view::Hit::ToggleApprove)) {
        return false;
    }
    *dialog = Some(view::PermissionDialog::new(permission));
    stack.activate(crate::dialogs::DialogId::Permission);
    true
}

#[cfg(test)]
mod permission_pointer_tests {
    use super::*;

    #[test]
    fn permission_pointer_open_commits_dialog_and_stack_together() {
        let mut stack = crate::dialogs::DialogStack::default();
        let mut dialog = None;
        assert!(!open_permission_from_pointer(
            Some(&view::Hit::Notice),
            &mut stack,
            &mut dialog,
            PermissionMode::Ask,
        ));
        assert!(dialog.is_none());
        assert_eq!(stack.top(), None);
        assert!(open_permission_from_pointer(
            Some(&view::Hit::ToggleApprove),
            &mut stack,
            &mut dialog,
            PermissionMode::Ask,
        ));
        assert!(dialog.is_some());
        assert_eq!(stack.top(), Some(crate::dialogs::DialogId::Permission));
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct DrawerPointerPlan {
    pub transition: Option<view::MobileDrawer>,
    pub delegate_panel: bool,
    pub consume: bool,
}

pub(super) fn drawer_pointer_plan(action: MobileDrawerMouseAction) -> DrawerPointerPlan {
    DrawerPointerPlan {
        transition: match action {
            MobileDrawerMouseAction::Dismiss | MobileDrawerMouseAction::DelegatePanel => {
                Some(view::MobileDrawer::None)
            }
            _ => mobile_drawer_transition_target(action),
        },
        delegate_panel: matches!(
            action,
            MobileDrawerMouseAction::DelegatePanel | MobileDrawerMouseAction::DelegateRightPanel
        ),
        consume: !matches!(
            action,
            MobileDrawerMouseAction::Continue
                | MobileDrawerMouseAction::SelectSession(_)
                | MobileDrawerMouseAction::CloseLeft
        ),
    }
}

pub(super) enum DrawerPointerEvent {
    Continue(MobileDrawerMouseAction),
    Consume,
}

pub(super) fn route_drawer_pointer(
    sidebar: &mut view::SidebarState,
    animation: &mut DrawerAnimation,
    hit: Option<&view::Hit>,
    panel: &mut crate::right_panel::RightPanel,
    event: &Event,
    runtime: &Runtime,
    workspace: &Path,
    now: Instant,
) -> DrawerPointerEvent {
    let action = mobile_drawer_mouse_action(sidebar.drawer(), hit);
    let plan = drawer_pointer_plan(action);
    if let Some(target) = plan.transition {
        apply_drawer_transition(sidebar, animation, target, now);
    }
    if plan.delegate_panel {
        panel.event(event, runtime, workspace);
    }
    if plan.consume {
        DrawerPointerEvent::Consume
    } else {
        DrawerPointerEvent::Continue(action)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum DrawerEvent {
    Consume,
    DelegatePanel,
    SelectSession(usize),
    Continue,
}

pub(super) enum DrawerHoverEvent {
    Continue,
    Consume,
    DelegatePanel,
}

pub(super) fn route_drawer_hover(
    sidebar: &mut view::SidebarState,
    animation: &mut DrawerAnimation,
    hit: Option<&view::Hit>,
    panel: &mut crate::right_panel::RightPanel,
    event: &Event,
    runtime: &Runtime,
    workspace: &Path,
    now: Instant,
) -> DrawerHoverEvent {
    match hit {
        Some(view::Hit::MobileLeftToggle) => {
            apply_drawer_transition(sidebar, animation, view::MobileDrawer::Left, now);
            DrawerHoverEvent::Consume
        }
        Some(view::Hit::MobileRightToggle) => {
            apply_drawer_transition(sidebar, animation, view::MobileDrawer::Right, now);
            DrawerHoverEvent::Consume
        }
        Some(view::Hit::MobileDrawerDismiss | view::Hit::MobileDrawerClose) => {
            animate_drawer_close(animation, now);
            DrawerHoverEvent::Consume
        }
        Some(view::Hit::MobilePanelTab(_)) => {
            panel.event(event, runtime, workspace);
            animate_drawer_close(animation, now);
            DrawerHoverEvent::DelegatePanel
        }
        _ => DrawerHoverEvent::Continue,
    }
}

impl DrawerAnimation {
    pub(super) fn route_event(
        &mut self,
        sidebar: &mut view::SidebarState,
        hits: &view::HitMap,
        event: &Event,
        panel_allowed: bool,
        file_overlay_open: bool,
        now: Instant,
    ) -> DrawerEvent {
        if !panel_allowed {
            return DrawerEvent::Continue;
        }
        let action = match event {
            Event::Key(key)
                if key.kind == KeyEventKind::Press
                    && key.code == KeyCode::Esc
                    && mobile_drawer_escape_closes(sidebar.drawer(), file_overlay_open) =>
            {
                MobileDrawerMouseAction::Dismiss
            }
            Event::Mouse(mouse) if mouse.kind == MouseEventKind::Down(MouseButton::Left) => {
                let hit = hits.hit(mouse.column, mouse.row);
                mobile_drawer_mouse_action(sidebar.drawer(), hit.as_ref())
            }
            _ => return DrawerEvent::Continue,
        };
        if let Some(target) = mobile_drawer_transition_target(action) {
            apply_drawer_transition(sidebar, self, target, now);
        }
        match action {
            MobileDrawerMouseAction::Dismiss => {
                animate_drawer_close(self, now);
                DrawerEvent::Consume
            }
            MobileDrawerMouseAction::SelectSession(index) => DrawerEvent::SelectSession(index),
            MobileDrawerMouseAction::DelegatePanel
            | MobileDrawerMouseAction::DelegateRightPanel => DrawerEvent::DelegatePanel,
            MobileDrawerMouseAction::Continue => DrawerEvent::Continue,
            _ => DrawerEvent::Consume,
        }
    }
}

pub(super) fn main_panel_event_allowed(
    top_dialog: Option<DialogId>,
    dialog_animating: bool,
) -> bool {
    top_dialog.is_none() && !dialog_animating
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct EventRoutingSnapshot {
    pub top_dialog: Option<DialogId>,
    pub dialog_animating: bool,
}

impl EventRoutingSnapshot {
    pub(super) fn main_panel_allowed(self) -> bool {
        main_panel_event_allowed(self.top_dialog, self.dialog_animating)
    }
}

#[cfg(test)]
mod main_panel_gate_tests {
    use super::*;

    #[test]
    fn main_panel_events_require_no_modal_and_no_dialog_animation() {
        assert!(main_panel_event_allowed(None, false));
        assert!(!main_panel_event_allowed(Some(DialogId::Provider), false));
        assert!(!main_panel_event_allowed(None, true));
        assert!(!main_panel_event_allowed(Some(DialogId::Provider), true));
    }

    #[test]
    fn routing_snapshot_keeps_panel_gate_stable_for_the_event() {
        for (top_dialog, dialog_animating) in [
            (None, false),
            (Some(DialogId::Provider), false),
            (None, true),
            (Some(DialogId::Provider), true),
        ] {
            let snapshot = EventRoutingSnapshot {
                top_dialog,
                dialog_animating,
            };
            assert_eq!(
                snapshot.main_panel_allowed(),
                main_panel_event_allowed(top_dialog, dialog_animating)
            );
        }
    }

    #[test]
    fn drawer_route_keeps_escape_with_file_overlay_and_animates_without_clearing_drawer() {
        let mut sidebar = view::SidebarState::default();
        let mut animation = DrawerAnimation::default();
        let now = Instant::now();
        apply_drawer_transition(&mut sidebar, &mut animation, view::MobileDrawer::Right, now);
        let event = Event::Key(crossterm::event::KeyEvent::new(
            KeyCode::Esc,
            KeyModifiers::NONE,
        ));
        let hits = view::HitMap::default();
        assert_eq!(
            animation.route_event(&mut sidebar, &hits, &event, false, false, now),
            DrawerEvent::Continue
        );
        assert_eq!(
            animation.route_event(&mut sidebar, &hits, &event, true, true, now),
            DrawerEvent::Continue
        );
        assert_eq!(animation.to, 1.0);
        assert_eq!(
            animation.route_event(&mut sidebar, &hits, &event, true, false, now),
            DrawerEvent::Consume
        );
        assert_eq!(animation.to, 0.0);
        assert_eq!(sidebar.drawer(), view::MobileDrawer::Right);
    }
}

pub(super) fn mobile_drawer_transition_target(
    action: MobileDrawerMouseAction,
) -> Option<view::MobileDrawer> {
    match action {
        MobileDrawerMouseAction::OpenLeft => Some(view::MobileDrawer::Left),
        MobileDrawerMouseAction::OpenRight => Some(view::MobileDrawer::Right),
        MobileDrawerMouseAction::SelectSession(_) | MobileDrawerMouseAction::CloseLeft => {
            Some(view::MobileDrawer::None)
        }
        MobileDrawerMouseAction::Dismiss
        | MobileDrawerMouseAction::DelegatePanel
        | MobileDrawerMouseAction::DelegateRightPanel
        | MobileDrawerMouseAction::Consume
        | MobileDrawerMouseAction::Continue => None,
    }
}

pub(super) fn mobile_drawer_escape_closes(
    drawer: view::MobileDrawer,
    right_file_overlay_open: bool,
) -> bool {
    drawer == view::MobileDrawer::Left
        || (drawer == view::MobileDrawer::Right && !right_file_overlay_open)
}

pub(super) fn apply_drawer_transition(
    sidebar: &mut view::SidebarState,
    animation: &mut DrawerAnimation,
    drawer: view::MobileDrawer,
    now: Instant,
) {
    sidebar.set_drawer(drawer);
    animation.set(f64::from(drawer != view::MobileDrawer::None), now);
}

pub(super) fn animate_drawer_close(animation: &mut DrawerAnimation, now: Instant) {
    animation.set(0.0, now);
}

pub(super) fn notice_scroll_delta(
    event: &Event,
    notice_area: Option<ratatui::layout::Rect>,
) -> Option<isize> {
    match event {
        Event::Key(key) if matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat) => {
            match key.code {
                KeyCode::PageUp => Some(-4),
                KeyCode::PageDown => Some(4),
                _ => None,
            }
        }
        Event::Mouse(mouse)
            if notice_area.is_some_and(|area| area.contains((mouse.column, mouse.row).into())) =>
        {
            match mouse.kind {
                MouseEventKind::ScrollUp => Some(-3),
                MouseEventKind::ScrollDown => Some(3),
                _ => None,
            }
        }
        _ => None,
    }
}

#[cfg(test)]
mod notice_scroll_tests {
    use super::notice_scroll_delta;
    use crossterm::event::{
        Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseEvent, MouseEventKind,
    };
    use ratatui::layout::Rect;

    #[test]
    fn notice_scroll_uses_page_keys_and_only_overlay_mouse_wheel() {
        assert_eq!(
            notice_scroll_delta(
                &Event::Key(KeyEvent::new(KeyCode::PageUp, KeyModifiers::NONE)),
                None
            ),
            Some(-4)
        );
        let mut repeated = KeyEvent::new(KeyCode::PageDown, KeyModifiers::NONE);
        repeated.kind = KeyEventKind::Repeat;
        assert_eq!(notice_scroll_delta(&Event::Key(repeated), None), Some(4));

        let wheel = Event::Mouse(MouseEvent {
            kind: MouseEventKind::ScrollUp,
            column: 5,
            row: 6,
            modifiers: KeyModifiers::NONE,
        });
        assert_eq!(
            notice_scroll_delta(&wheel, Some(Rect::new(0, 0, 10, 10))),
            Some(-3)
        );
        assert_eq!(
            notice_scroll_delta(&wheel, Some(Rect::new(6, 6, 3, 3))),
            None
        );
    }
}

pub(super) fn mobile_drawer_mouse_action(
    drawer: view::MobileDrawer,
    hit: Option<&view::Hit>,
) -> MobileDrawerMouseAction {
    match hit {
        Some(view::Hit::MobileDrawerDismiss | view::Hit::MobileDrawerClose) => {
            return MobileDrawerMouseAction::Dismiss;
        }
        Some(view::Hit::MobileLeftToggle) => return MobileDrawerMouseAction::OpenLeft,
        Some(view::Hit::MobileRightToggle) => return MobileDrawerMouseAction::OpenRight,
        Some(view::Hit::MobilePanelTab(_)) => return MobileDrawerMouseAction::DelegatePanel,
        _ => {}
    }
    match drawer {
        view::MobileDrawer::Left => match hit {
            Some(view::Hit::SidebarSession(index)) => {
                MobileDrawerMouseAction::SelectSession(*index)
            }
            Some(
                view::Hit::Hint(view::HintAction::New)
                | view::Hit::SessionPicker
                | view::Hit::ProjectPicker
                | view::Hit::SidebarSettings,
            ) => MobileDrawerMouseAction::CloseLeft,
            _ => MobileDrawerMouseAction::Consume,
        },
        view::MobileDrawer::Right => match hit {
            Some(view::Hit::MobilePanelClose(_) | view::Hit::MobilePanelAction) => {
                MobileDrawerMouseAction::DelegateRightPanel
            }
            _ => MobileDrawerMouseAction::Consume,
        },
        view::MobileDrawer::None => MobileDrawerMouseAction::Continue,
    }
}

pub(super) fn mobile_drawer_accepts_hit(
    drawer: view::MobileDrawer,
    hit: Option<&view::Hit>,
) -> bool {
    if drawer == view::MobileDrawer::None {
        return true;
    }
    matches!(
        hit,
        Some(
            view::Hit::MobileDrawerDismiss
                | view::Hit::MobileDrawerClose
                | view::Hit::MobilePanelTab(_)
                | view::Hit::MobilePanelClose(_)
                | view::Hit::MobilePanelAction
                | view::Hit::MobileLeftToggle
                | view::Hit::MobileRightToggle
                | view::Hit::SidebarSession(_)
                | view::Hit::SessionPicker
                | view::Hit::ProjectPicker
                | view::Hit::SidebarSettings
                | view::Hit::Hint(view::HintAction::New)
        )
    )
}

#[cfg(test)]
mod mobile_drawer_mouse_tests {
    use super::{
        DrawerAnimation, DrawerHoverEvent, DrawerPointerEvent, MobileDrawerMouseAction as Action,
        apply_drawer_transition, drawer_pointer_plan, mobile_drawer_accepts_hit,
        mobile_drawer_escape_closes, mobile_drawer_mouse_action, mobile_drawer_transition_target,
        route_drawer_hover, route_drawer_pointer,
    };
    use crate::{
        right_panel::Tab,
        view::{HintAction, Hit, MobileDrawer},
    };
    use crossterm::event::{Event, KeyModifiers, MouseEventKind};
    use std::{path::Path, time::Instant};

    #[test]
    fn drawer_controls_take_priority_over_drawer_content() {
        assert_eq!(
            mobile_drawer_mouse_action(MobileDrawer::Left, Some(&Hit::MobileRightToggle)),
            Action::OpenRight
        );
        assert_eq!(
            mobile_drawer_mouse_action(MobileDrawer::Right, Some(&Hit::MobileDrawerDismiss)),
            Action::Dismiss
        );
        assert_eq!(
            mobile_drawer_mouse_action(MobileDrawer::Left, Some(&Hit::MobilePanelTab(Tab::Chat))),
            Action::DelegatePanel
        );
    }

    #[test]
    fn hover_drawer_routing_commits_toggle_and_close_or_delegates_panel_tab() {
        let now = Instant::now();
        let runtime = crate::Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let mut sidebar = crate::view::SidebarState::default();
        let mut animation = DrawerAnimation::default();
        apply_drawer_transition(&mut sidebar, &mut animation, MobileDrawer::Left, now);
        let mut panel = crate::right_panel::RightPanel::default();
        let event = Event::Mouse(crossterm::event::MouseEvent {
            kind: MouseEventKind::Moved,
            column: 0,
            row: 0,
            modifiers: KeyModifiers::NONE,
        });
        assert!(matches!(
            route_drawer_hover(
                &mut sidebar,
                &mut animation,
                Some(&Hit::MobileRightToggle),
                &mut panel,
                &event,
                &runtime,
                Path::new("."),
                now,
            ),
            DrawerHoverEvent::Consume
        ));
        assert_eq!(sidebar.drawer(), MobileDrawer::Right);
        assert!(matches!(
            route_drawer_hover(
                &mut sidebar,
                &mut animation,
                Some(&Hit::MobilePanelTab(Tab::Chat)),
                &mut panel,
                &event,
                &runtime,
                Path::new("."),
                now,
            ),
            DrawerHoverEvent::DelegatePanel
        ));
        assert!(matches!(
            route_drawer_hover(
                &mut sidebar,
                &mut animation,
                Some(&Hit::MobileDrawerClose),
                &mut panel,
                &event,
                &runtime,
                Path::new("."),
                now,
            ),
            DrawerHoverEvent::Consume
        ));
    }

    #[test]
    fn drawer_pointer_plan_commits_transition_delegate_and_consumption() {
        let left = drawer_pointer_plan(Action::OpenLeft);
        assert_eq!(left.transition, Some(MobileDrawer::Left));
        assert!(!left.delegate_panel);
        assert!(left.consume);

        let dismiss = drawer_pointer_plan(Action::Dismiss);
        assert_eq!(dismiss.transition, Some(MobileDrawer::None));
        assert!(dismiss.consume);

        let tab = drawer_pointer_plan(Action::DelegatePanel);
        assert_eq!(tab.transition, Some(MobileDrawer::None));
        assert!(tab.delegate_panel);
        assert!(tab.consume);

        let right_action = drawer_pointer_plan(Action::DelegateRightPanel);
        assert_eq!(right_action.transition, None);
        assert!(right_action.delegate_panel);
        assert!(right_action.consume);

        for action in [
            Action::SelectSession(2),
            Action::CloseLeft,
            Action::Continue,
        ] {
            let plan = drawer_pointer_plan(action);
            assert!(!plan.delegate_panel);
            assert!(!plan.consume);
        }
    }

    #[test]
    fn drawer_pointer_route_applies_transitions_before_returning_continue_action() {
        let now = Instant::now();
        let runtime = crate::Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let mut sidebar = crate::view::SidebarState::default();
        let mut animation = DrawerAnimation::default();
        apply_drawer_transition(&mut sidebar, &mut animation, MobileDrawer::Left, now);
        let mut panel = crate::right_panel::RightPanel::default();
        let event = Event::Mouse(crossterm::event::MouseEvent {
            kind: MouseEventKind::Down(crossterm::event::MouseButton::Left),
            column: 0,
            row: 0,
            modifiers: KeyModifiers::NONE,
        });
        let result = route_drawer_pointer(
            &mut sidebar,
            &mut animation,
            Some(&Hit::SidebarSession(2)),
            &mut panel,
            &event,
            &runtime,
            Path::new("."),
            now,
        );
        assert!(matches!(
            result,
            DrawerPointerEvent::Continue(Action::SelectSession(2))
        ));
        assert_eq!(sidebar.drawer(), MobileDrawer::None);
    }

    #[test]
    fn drawer_content_routes_only_to_its_owner_and_consumes_background_clicks() {
        assert_eq!(
            mobile_drawer_mouse_action(MobileDrawer::Left, Some(&Hit::SidebarSession(3))),
            Action::SelectSession(3)
        );
        assert_eq!(
            mobile_drawer_mouse_action(MobileDrawer::Left, Some(&Hit::MobilePanelAction)),
            Action::Consume
        );
        assert_eq!(
            mobile_drawer_mouse_action(MobileDrawer::Right, Some(&Hit::SidebarSession(3))),
            Action::Consume
        );
        assert_eq!(
            mobile_drawer_mouse_action(MobileDrawer::Left, Some(&Hit::Hint(HintAction::New))),
            Action::CloseLeft
        );
        assert_eq!(
            mobile_drawer_mouse_action(MobileDrawer::None, None),
            Action::Continue
        );
    }

    #[test]
    fn escape_closes_drawer_except_when_right_file_overlay_owns_escape() {
        assert!(mobile_drawer_escape_closes(MobileDrawer::Left, true));
        assert!(mobile_drawer_escape_closes(MobileDrawer::Right, false));
        assert!(!mobile_drawer_escape_closes(MobileDrawer::Right, true));
        assert!(!mobile_drawer_escape_closes(MobileDrawer::None, false));
    }

    #[test]
    fn drawer_hit_gate_only_allows_controls_owned_by_an_open_drawer() {
        assert!(mobile_drawer_accepts_hit(
            MobileDrawer::Left,
            Some(&Hit::SidebarSession(0))
        ));
        assert!(mobile_drawer_accepts_hit(
            MobileDrawer::Left,
            Some(&Hit::Hint(HintAction::New))
        ));
        assert!(mobile_drawer_accepts_hit(
            MobileDrawer::Right,
            Some(&Hit::MobilePanelAction)
        ));
        assert!(!mobile_drawer_accepts_hit(
            MobileDrawer::Left,
            Some(&Hit::Composer)
        ));
        assert!(mobile_drawer_accepts_hit(
            MobileDrawer::Right,
            Some(&Hit::SidebarSession(0))
        ));
        assert!(mobile_drawer_accepts_hit(MobileDrawer::None, None));
    }

    #[test]
    fn drawer_mouse_transition_targets_only_mutating_actions() {
        assert_eq!(
            mobile_drawer_transition_target(Action::OpenLeft),
            Some(MobileDrawer::Left)
        );
        assert_eq!(
            mobile_drawer_transition_target(Action::OpenRight),
            Some(MobileDrawer::Right)
        );
        assert_eq!(
            mobile_drawer_transition_target(Action::SelectSession(1)),
            Some(MobileDrawer::None)
        );
        assert_eq!(
            mobile_drawer_transition_target(Action::CloseLeft),
            Some(MobileDrawer::None)
        );
        assert_eq!(mobile_drawer_transition_target(Action::Dismiss), None);
        assert_eq!(mobile_drawer_transition_target(Action::Consume), None);
    }
}

#[derive(Default)]
pub(super) struct DrawerAnimation {
    from: f64,
    pub(super) to: f64,
    started: Option<Instant>,
}

impl DrawerAnimation {
    pub(super) fn close_if_unavailable(
        &mut self,
        sidebar: &view::SidebarState,
        width: u16,
        height: u16,
        now: Instant,
    ) -> bool {
        if !sidebar.close_unavailable_drawer(width, height) {
            return false;
        }
        self.set(0.0, now);
        true
    }

    pub(super) fn set(&mut self, target: f64, now: Instant) {
        if self.to == target {
            return;
        }
        self.from = self.value(now);
        self.to = target;
        self.started = Some(now);
    }
    pub(super) fn value(&self, now: Instant) -> f64 {
        let Some(started) = self.started else {
            return self.to;
        };
        let t = now.saturating_duration_since(started).as_secs_f64()
            / DRAWER_ANIMATION_DURATION.as_secs_f64();
        let t = t.clamp(0.0, 1.0);
        let eased = t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
        self.from + (self.to - self.from) * eased
    }
    pub(super) fn active(&self, now: Instant) -> bool {
        self.started.is_some_and(|at| {
            now.saturating_duration_since(at) < DRAWER_ANIMATION_DURATION && self.from != self.to
        })
    }
}

#[derive(Default)]
pub(super) struct ToolSummaryClick;

impl ToolSummaryClick {
    /// A single click on a tool-summary chip opens its detail dialog. The
    /// owner stays a unit type so callers keep one place to gate on whether a
    /// tool modal is already showing.
    pub(super) fn register(&mut self, hit: Option<&view::Hit>, _now: Instant) -> bool {
        matches!(
            hit,
            Some(view::Hit::ToolSummary(_) | view::Hit::SideToolSummary(_, _))
        )
    }
}

pub(super) fn git_file_double_click(
    pending: &mut Option<(String, Instant)>,
    path: &str,
    now: Instant,
) -> bool {
    if pending.as_ref().is_some_and(|(previous, at)| {
        previous == path && now.saturating_duration_since(*at) <= Duration::from_millis(500)
    }) {
        *pending = None;
        true
    } else {
        *pending = Some((path.to_owned(), now));
        false
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum QuitAction {
    Ignore,
    Quit,
    ConsumeForClosing,
    ConsumeDuringClosing,
}

pub(super) fn global_quit(event: &Event) -> bool {
    matches!(event, Event::Key(key)
        if matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat)
            && key.modifiers.contains(KeyModifiers::CONTROL)
            && matches!(key.code, KeyCode::Char('c' | 'C' | 'q' | 'Q')))
}

pub(super) fn quit_action(
    visuals: &dialogs::DialogVisuals,
    event: &Event,
    side_chat_focused: bool,
) -> QuitAction {
    if visuals.closing_barrier() {
        if global_quit(event) {
            if matches!(event, Event::Key(key) if side_chat_focused && key.code == KeyCode::Char('c'))
            {
                QuitAction::ConsumeForClosing
            } else {
                QuitAction::Quit
            }
        } else {
            QuitAction::ConsumeDuringClosing
        }
    } else {
        QuitAction::Ignore
    }
}

#[cfg(test)]
mod drawer_animation_tests {
    use super::{
        DRAWER_ANIMATION_DURATION, DrawerAnimation, animate_drawer_close, apply_drawer_transition,
    };
    use crate::view::{MobileDrawer, SidebarState};
    use std::time::Instant;

    #[test]
    fn open_close_keep_target_and_transition_semantics() {
        let now = Instant::now();
        let mut sidebar = SidebarState::default();
        let mut animation = DrawerAnimation::default();
        apply_drawer_transition(&mut sidebar, &mut animation, MobileDrawer::Left, now);
        assert_eq!(animation.to, 1.0);
        assert!(animation.active(now));
        animate_drawer_close(&mut animation, now);
        assert_eq!(animation.to, 0.0);
        assert!(!animation.active(now + DRAWER_ANIMATION_DURATION));
        apply_drawer_transition(
            &mut sidebar,
            &mut animation,
            MobileDrawer::Right,
            now + DRAWER_ANIMATION_DURATION,
        );
        assert_eq!(animation.to, 1.0);
    }

    #[test]
    fn resize_closes_unavailable_drawer_and_starts_close_animation() {
        let now = Instant::now();
        let sidebar = SidebarState::default();
        let mut animation = DrawerAnimation::default();
        sidebar.set_drawer(MobileDrawer::Right);
        animation.set(1.0, now);

        assert!(!animation.close_if_unavailable(&sidebar, 123, 18, now));
        assert_eq!(sidebar.drawer(), MobileDrawer::Right);
        assert_eq!(animation.to, 1.0);

        let close_started = now + std::time::Duration::from_millis(20);
        assert!(animation.close_if_unavailable(&sidebar, 124, 18, close_started));
        assert_eq!(sidebar.drawer(), MobileDrawer::None);
        assert_eq!(animation.to, 0.0);
        assert!(animation.active(close_started));
    }

    #[test]
    fn drawer_transition_updates_sidebar_and_animation_target_together() {
        let now = Instant::now();
        let mut sidebar = SidebarState::default();
        let mut animation = DrawerAnimation::default();
        apply_drawer_transition(&mut sidebar, &mut animation, MobileDrawer::Left, now);
        assert_eq!(sidebar.drawer(), MobileDrawer::Left);
        assert_eq!(animation.to, 1.0);
        apply_drawer_transition(
            &mut sidebar,
            &mut animation,
            MobileDrawer::Right,
            now + std::time::Duration::from_millis(30),
        );
        assert_eq!(sidebar.drawer(), MobileDrawer::Right);
        assert_eq!(animation.to, 1.0);
        apply_drawer_transition(
            &mut sidebar,
            &mut animation,
            MobileDrawer::None,
            now + std::time::Duration::from_millis(60),
        );
        assert_eq!(sidebar.drawer(), MobileDrawer::None);
        assert_eq!(animation.to, 0.0);
    }
}

#[cfg(test)]
mod input_history_tests {
    use super::*;
    use crate::conversation::InputHistory;
    use crate::dialogs::DialogId;
    use crossterm::event::{Event, KeyCode, KeyModifiers, MouseButton};
    #[test]
    fn closing_animation_consumes_inputs_but_allows_global_quit_except_focused_chat_ctrl_c() {
        use crossterm::event::{KeyEvent, MouseEvent, MouseEventKind};
        let start = Instant::now();
        let mut visuals = dialogs::DialogVisuals::default();
        visuals.sync(&[DialogId::Settings], start);
        visuals.sync(&[], start + dialogs::TRANSITION_DURATION);
        for event in [
            Event::Key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE)),
            Event::Key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE)),
            Event::Key(KeyEvent::new(KeyCode::Char('v'), KeyModifiers::CONTROL)),
            Event::Paste("should not reach draft".into()),
            Event::Mouse(MouseEvent {
                kind: MouseEventKind::ScrollDown,
                column: 1,
                row: 1,
                modifiers: KeyModifiers::NONE,
            }),
            Event::Mouse(MouseEvent {
                kind: MouseEventKind::Down(MouseButton::Left),
                column: 1,
                row: 1,
                modifiers: KeyModifiers::NONE,
            }),
        ] {
            assert_eq!(
                quit_action(&visuals, &event, false),
                QuitAction::ConsumeDuringClosing
            );
        }
        for code in ['c', 'q'] {
            let event = Event::Key(KeyEvent::new(KeyCode::Char(code), KeyModifiers::CONTROL));
            assert_eq!(quit_action(&visuals, &event, false), QuitAction::Quit);
            assert_eq!(
                quit_action(&visuals, &event, code == 'c'),
                if code == 'c' {
                    QuitAction::ConsumeForClosing
                } else {
                    QuitAction::Quit
                }
            );
        }
        visuals.sync(&[], start + dialogs::TRANSITION_DURATION * 2);
        assert_eq!(
            quit_action(&visuals, &Event::Paste("draft".into()), false),
            QuitAction::Ignore
        );
        assert_eq!(
            quit_action(
                &visuals,
                &Event::Key(KeyEvent::new(KeyCode::Char('q'), KeyModifiers::CONTROL,)),
                false,
            ),
            QuitAction::Ignore
        );
    }

    #[test]
    fn arrows_browse_history_and_restore_unsubmitted_draft() {
        let mut history = InputHistory::default();
        history.push("first".into());
        history.push("second".into());
        let mut input = "unfinished".to_owned();
        for expected in ["second", "first", "first"] {
            history.browse(&mut input, true);
            assert_eq!(input, expected);
        }
        for expected in ["second", "unfinished", "unfinished"] {
            history.browse(&mut input, false);
            assert_eq!(input, expected);
        }
        assert!(!history.browsing());
    }
    #[test]
    fn empty_history_preserves_input_and_editing_starts_new_draft() {
        let mut history = InputHistory::default();
        let mut input = "draft".to_owned();
        history.browse(&mut input, true);
        assert_eq!(input, "draft");
        history.push("old".into());
        history.browse(&mut input, true);
        input.push_str(" edited");
        history.invalidate();
        history.browse(&mut input, true);
        history.browse(&mut input, false);
        assert_eq!(input, "old edited");
    }

    #[test]
    fn bounded_history_keeps_only_the_most_recent_entries() {
        let mut history = InputHistory::default();
        for entry in ["first", "second", "third"] {
            history.push_bounded(entry.to_owned(), 2);
        }
        let mut input = String::new();
        history.browse(&mut input, true);
        assert_eq!(input, "third");
        history.browse(&mut input, true);
        assert_eq!(input, "second");
    }
}
