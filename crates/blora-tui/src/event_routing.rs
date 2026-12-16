// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

pub(super) enum EarlyRoute {
    Continue,
    Consumed,
    SelectSession(usize),
    SelectAgentSession(blora_types::SessionId),
    Quit,
}

pub(super) struct EarlyRouteContext<'a> {
    pub runtime: &'a Runtime,
    pub event: &'a Event,
    pub routing: interaction_state::EventRoutingSnapshot,
    pub visuals: &'a dialogs::DialogVisuals,
    pub pending: &'a [approval_backend::ApprovalSummary],
    pub cancel: &'a CancelToken,
    pub input: &'a mut String,
    pub history: &'a mut conversation::InputHistory,
    pub mentions: &'a mut session_mentions::SessionMentions,
    pub right_panel: &'a mut right_panel::RightPanel,
    pub dialog_stack: &'a mut DialogStack,
    pub provider_dialog: &'a mut Option<view::ProviderDialog>,
    pub permission_dialog: &'a mut Option<view::PermissionDialog>,
    pub context_dialog: &'a mut Option<view::ContextDialog>,
    pub model_override: &'a str,
    pub provider_override: &'a str,
    pub permission_mode: PermissionMode,
    pub right_permission_mode: &'a mut PermissionMode,
    pub logged_in: bool,
    pub active_workspace: &'a Path,
    pub notice_visible: bool,
    pub notice_hit: bool,
    pub notice_overlay: Option<ratatui::layout::Rect>,
    pub sidebar: &'a mut view::SidebarState,
    pub drawer_animation: &'a mut interaction_state::DrawerAnimation,
    pub hits: &'a view::HitMap,
    pub projection: Option<&'a blora_session::SessionProjection>,
}

pub(super) fn dispatch_early(context: EarlyRouteContext<'_>) -> EarlyRoute {
    match context.drawer_animation.route_event(
        context.sidebar,
        context.hits,
        context.event,
        context.routing.main_panel_allowed(),
        context.right_panel.file_overlay_open(),
        Instant::now(),
    ) {
        interaction_state::DrawerEvent::Consume => return EarlyRoute::Consumed,
        interaction_state::DrawerEvent::DelegatePanel => {
            context
                .right_panel
                .event(context.event, context.runtime, context.active_workspace);
            return EarlyRoute::Consumed;
        }
        interaction_state::DrawerEvent::SelectSession(target) => {
            return EarlyRoute::SelectSession(target);
        }
        interaction_state::DrawerEvent::Continue => {}
    }

    match interaction_state::quit_action(
        context.visuals,
        context.event,
        context.right_panel.focused,
    ) {
        interaction_state::QuitAction::ConsumeForClosing
        | interaction_state::QuitAction::ConsumeDuringClosing => return EarlyRoute::Consumed,
        interaction_state::QuitAction::Quit => {
            if terminal_session::request_quit(context.cancel, || {
                context.right_panel.guard_file_leave()
            }) {
                return EarlyRoute::Quit;
            }
            return EarlyRoute::Consumed;
        }
        interaction_state::QuitAction::Ignore => {}
    }

    if interaction_state::global_quit(context.event) {
        if terminal_session::request_quit(context.cancel, || context.right_panel.guard_file_leave())
        {
            return EarlyRoute::Quit;
        }
        return EarlyRoute::Consumed;
    }

    if input_routing::resolve_quick_approval(
        context.runtime,
        context.event,
        context.routing.top_dialog,
        context.routing.dialog_animating,
        context.pending,
        context.right_panel,
        context.input,
    ) {
        return EarlyRoute::Consumed;
    }

    if input_routing::route_mentions(
        context.routing.top_dialog,
        context.routing.dialog_animating,
        context.event,
        context.right_panel,
        context.mentions,
        context.input,
    ) {
        context.history.invalidate();
        return EarlyRoute::Consumed;
    }

    if context.routing.main_panel_allowed()
        && context.right_panel.agents_focused()
        && let Event::Key(key) = context.event
        && matches!(
            key.kind,
            crossterm::event::KeyEventKind::Press | crossterm::event::KeyEventKind::Repeat
        )
    {
        let items = context.right_panel.agent_items(context.projection);
        let route = context.right_panel.agents_key_route(
            key.code,
            items,
            right_panel::AgentControl::Local(context.runtime),
            context
                .projection
                .and_then(|p| p.session.as_ref()?.parent_session_id.as_ref()),
        );
        if let Some(session) = route.selection() {
            return EarlyRoute::SelectAgentSession(session);
        }
        return EarlyRoute::Consumed;
    }

    if context.routing.main_panel_allowed()
        && (traffic_controls::SideControlDialogs {
            stack: context.dialog_stack,
            provider: context.provider_dialog,
            permission: context.permission_dialog,
            context: context.context_dialog,
        })
        .route(
            context.right_panel,
            context.event,
            context.runtime,
            (context.model_override, context.provider_override),
            context.permission_mode,
            context.right_permission_mode,
            context.logged_in,
        )
    {
        return EarlyRoute::Consumed;
    }

    if context.routing.main_panel_allowed()
        && context.right_panel.chat_focused()
        && matches!(context.event, Event::Key(key) if key.code == KeyCode::Insert || (key.code == KeyCode::Char('v') && key.modifiers.contains(KeyModifiers::CONTROL)))
    {
        if let Some(text) = read_clipboard_text() {
            context.right_panel.event(
                &Event::Paste(text),
                context.runtime,
                context.active_workspace,
            );
        }
        return EarlyRoute::Consumed;
    }

    if context.routing.main_panel_allowed()
        && context
            .right_panel
            .event(context.event, context.runtime, context.active_workspace)
    {
        return EarlyRoute::Consumed;
    }

    if context.routing.top_dialog.is_none() && context.notice_visible && context.notice_hit {
        if let Some(delta) =
            interaction_state::notice_scroll_delta(context.event, context.notice_overlay)
        {
            context.sidebar.scroll_notice(delta);
            return EarlyRoute::Consumed;
        }
    }

    EarlyRoute::Continue
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossterm::event::{KeyEvent, KeyEventKind, KeyModifiers};

    #[test]
    fn closing_dialog_barrier_consumes_input_before_approval_or_pane_routing() {
        let now = Instant::now();
        let mut visuals = dialogs::DialogVisuals::default();
        visuals.sync(&[DialogId::Git], now);
        visuals.sync(&[], now + dialogs::TRANSITION_DURATION / 2);
        assert!(visuals.closing_barrier());

        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let cancel = CancelToken::new();
        let mut input = String::new();
        let mut history = conversation::InputHistory::default();
        let mut mentions = session_mentions::SessionMentions::default();
        let mut panel = right_panel::RightPanel::default();
        let mut stack = DialogStack::default();
        let mut provider = None;
        let mut permission = None;
        let mut context_dialog = None;
        let mut sidebar = view::SidebarState::default();
        let event = Event::Key(KeyEvent {
            code: KeyCode::Char('x'),
            modifiers: KeyModifiers::NONE,
            kind: KeyEventKind::Press,
            state: crossterm::event::KeyEventState::NONE,
        });
        let routed = dispatch_early(EarlyRouteContext {
            runtime: &runtime,
            event: &event,
            routing: interaction_state::EventRoutingSnapshot {
                top_dialog: None,
                dialog_animating: false,
            },
            visuals: &visuals,
            pending: &[],
            cancel: &cancel,
            input: &mut input,
            history: &mut history,
            mentions: &mut mentions,
            right_panel: &mut panel,
            dialog_stack: &mut stack,
            provider_dialog: &mut provider,
            permission_dialog: &mut permission,
            context_dialog: &mut context_dialog,
            model_override: "",
            provider_override: "",
            permission_mode: PermissionMode::Ask,
            right_permission_mode: &mut PermissionMode::Ask,
            logged_in: false,
            active_workspace: Path::new("."),
            notice_visible: false,
            notice_hit: false,
            notice_overlay: None,
            sidebar: &mut sidebar,
            drawer_animation: &mut interaction_state::DrawerAnimation::default(),
            hits: &view::HitMap::default(),
            projection: None,
        });
        assert!(matches!(routed, EarlyRoute::Consumed));
        assert!(input.is_empty());
        assert!(!cancel.is_cancelled());
    }
}
