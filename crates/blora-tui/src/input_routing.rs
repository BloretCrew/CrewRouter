// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Dialog hit filtering and paste routing.

use super::*;

pub(super) fn open_context_dialog(
    backend: &dyn usage_backend::UsageActivityBackend,
) -> view::ContextDialog {
    view::ContextDialog {
        scroll: 0,
        page: 0,
        range: 0,
        fullscreen: false,
        minimized: false,
        activity: backend.usage_activity(100_000).unwrap_or_default(),
    }
}

pub(super) fn open_context_from_pointer(
    hit: Option<&view::Hit>,
    stack: &mut DialogStack,
    dialog: &mut Option<view::ContextDialog>,
    backend: &dyn usage_backend::UsageActivityBackend,
) -> bool {
    if !matches!(hit, Some(view::Hit::ContextUsage)) {
        return false;
    }
    stack.activate(DialogId::Context);
    *dialog = Some(open_context_dialog(backend));
    true
}

pub(super) fn open_provider_from_pointer(
    hit: Option<&view::Hit>,
    stack: &mut DialogStack,
    dialog: &mut Option<view::ProviderDialog>,
    provider_override: &str,
    model_override: &str,
    logged_in: bool,
) -> bool {
    if !matches!(hit, Some(view::Hit::ProviderTarget)) {
        return false;
    }
    stack.activate(DialogId::Provider);
    *dialog = Some(crate::provider_dialog::open_provider_dialog(
        provider_override,
        model_override,
        logged_in,
    ));
    true
}

pub(super) fn context_key(
    backend: &dyn usage_backend::UsageActivityBackend,
    slot: &mut Option<view::ContextDialog>,
    key: KeyCode,
) {
    if key == KeyCode::Esc {
        *slot = None;
    } else if let Some(dialog) = slot {
        match key {
            KeyCode::Up | KeyCode::Down => dialog.scroll_by(key == KeyCode::Down),
            _ => {
                apply_context_action(backend, dialog, view::ContextAction::from_key(key));
            }
        }
    }
}

pub(super) fn tool_key(
    top: DialogId,
    tool: &mut Option<view::ToolDialog>,
    detail: &mut Option<view::ToolDetailDialog>,
    stack: &mut DialogStack,
    key: KeyCode,
) {
    match (top, key) {
        (DialogId::Tool, KeyCode::Esc) => *tool = None,
        (DialogId::ToolDetail, KeyCode::Esc) => *detail = None,
        (DialogId::Tool, KeyCode::Enter) => {
            let selected = tool.as_mut().and_then(|dialog| {
                if dialog.minimized {
                    dialog.minimized = false;
                    None
                } else {
                    dialog.selected_tool().cloned()
                }
            });
            open_tool_detail(stack, selected, detail);
        }
        (DialogId::Tool, key) => {
            if let Some(dialog) = tool {
                match key {
                    KeyCode::Up => dialog.move_selection(-1),
                    KeyCode::Down => dialog.move_selection(1),
                    KeyCode::PageUp => dialog.page_by(false),
                    KeyCode::PageDown => dialog.page_by(true),
                    KeyCode::Home => dialog.first(),
                    KeyCode::End => dialog.last(),
                    _ => {}
                }
            }
        }
        (DialogId::ToolDetail, KeyCode::Up | KeyCode::Down) => {
            if let Some(dialog) = detail {
                dialog.scroll_by(key == KeyCode::Down);
            }
        }
        (DialogId::ToolDetail, KeyCode::PageUp | KeyCode::PageDown) => {
            if let Some(dialog) = detail {
                dialog.page_by(key == KeyCode::PageDown);
            }
        }
        (DialogId::ToolDetail, KeyCode::Home) => {
            if let Some(dialog) = detail {
                dialog.scroll_home();
            }
        }
        (DialogId::ToolDetail, KeyCode::End) => {
            if let Some(dialog) = detail {
                dialog.scroll_end();
            }
        }
        _ => {}
    }
}

pub(super) struct ContextToolKeyDialogs<'a> {
    pub context: &'a mut Option<view::ContextDialog>,
    pub tool: &'a mut Option<view::ToolDialog>,
    pub detail: &'a mut Option<view::ToolDetailDialog>,
    pub stack: &'a mut DialogStack,
}

pub(super) fn dispatch_context_tool_key(
    backend: &dyn usage_backend::UsageActivityBackend,
    top: Option<DialogId>,
    key: KeyCode,
    dialogs: ContextToolKeyDialogs<'_>,
) -> bool {
    match top {
        Some(DialogId::Context) => {
            context_key(backend, dialogs.context, key);
            true
        }
        Some(top @ (DialogId::Tool | DialogId::ToolDetail)) => {
            tool_key(top, dialogs.tool, dialogs.detail, dialogs.stack, key);
            true
        }
        _ => false,
    }
}

pub(super) fn open_tool_detail(
    stack: &mut DialogStack,
    tool: Option<view::ToolCallDetail>,
    detail: &mut Option<view::ToolDetailDialog>,
) -> bool {
    let Some(tool) = tool else {
        return false;
    };
    stack.activate(DialogId::ToolDetail);
    *detail = Some(view::ToolDetailDialog::new(tool));
    true
}

pub(super) fn dispatch_tool_detail_pointer(
    top: Option<DialogId>,
    hit: Option<&view::Hit>,
    tool_dialog: &Option<view::ToolDialog>,
    stack: &mut DialogStack,
    detail: &mut Option<view::ToolDetailDialog>,
) -> bool {
    if top == Some(DialogId::ToolDetail) {
        return true;
    }
    let Some(view::Hit::ToolDetailRow(row)) = hit else {
        return false;
    };
    open_tool_detail(
        stack,
        tool_dialog
            .as_ref()
            .and_then(|dialog| dialog.tools.get(*row))
            .cloned(),
        detail,
    )
}

pub(super) fn open_tool_summary(
    stack: &mut DialogStack,
    tools: Vec<view::ToolCallDetail>,
    dialog: &mut Option<view::ToolDialog>,
) {
    stack.activate(DialogId::Tool);
    *dialog = Some(view::ToolDialog::new(tools));
}

pub(super) fn dispatch_tool_summary_pointer(
    top: Option<DialogId>,
    hit: Option<&view::Hit>,
    enabled: bool,
    projection: Option<&blora_session::SessionProjection>,
    side_chat: Option<(&blora_types::SessionId, &blora_session::SessionProjection)>,
    stack: &mut DialogStack,
    dialog: &mut Option<view::ToolDialog>,
) -> bool {
    if top == Some(DialogId::Tool) {
        return true;
    }
    let Some(hit @ (view::Hit::ToolSummary(_) | view::Hit::SideToolSummary(_, _))) = hit else {
        return false;
    };
    if !enabled {
        return true;
    }
    let tools = conversation::tool_details_for_hit(hit, projection, side_chat).unwrap_or_default();
    open_tool_summary(stack, tools, dialog);
    true
}

pub(super) fn refresh_context_activity<B: usage_backend::UsageActivityBackend + ?Sized>(
    backend: &B,
    dialog: &mut view::ContextDialog,
) {
    if let Ok(activity) = backend.usage_activity(100_000) {
        dialog.activity = activity;
    }
}

pub(super) fn apply_context_action<B: usage_backend::UsageActivityBackend + ?Sized>(
    backend: &B,
    dialog: &mut view::ContextDialog,
    action: view::ContextAction,
) -> bool {
    match action {
        view::ContextAction::SetPage(page) => dialog.set_page(page),
        view::ContextAction::CyclePage(step) => dialog.cycle_page(step),
        view::ContextAction::SetRange(range) => dialog.set_range(range),
        view::ContextAction::CycleRange => dialog.cycle_range(),
        view::ContextAction::Ignore => return false,
    }
    refresh_context_activity(backend, dialog);
    true
}

pub(super) fn dispatch_context_pointer<B: usage_backend::UsageActivityBackend + ?Sized>(
    hit: Option<&view::Hit>,
    top: Option<DialogId>,
    dialog: Option<&mut view::ContextDialog>,
    backend: &B,
) -> bool {
    if top != Some(DialogId::Context)
        || !matches!(
            hit,
            Some(view::Hit::ContextTab(_) | view::Hit::ContextRange(_))
        )
    {
        return false;
    }
    if let (Some(dialog), Some(hit)) = (dialog, hit) {
        apply_context_action(backend, dialog, view::ContextAction::from_hit(hit));
    }
    true
}

#[derive(Default)]
pub(super) struct WheelDialogs<'a> {
    pub session: Option<&'a mut view::SessionPicker>,
    pub context: Option<&'a mut view::ContextDialog>,
    pub harness: Option<&'a mut view::HarnessDialog>,
    pub permission: Option<&'a mut view::PermissionDialog>,
    pub git: Option<&'a mut view::GitDialog>,
    pub folder: Option<&'a mut view::FolderPicker>,
    pub question: Option<&'a mut question::QuestionForm>,
    pub tool: Option<&'a mut view::ToolDialog>,
    pub tool_detail: Option<&'a mut view::ToolDetailDialog>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum WheelAction {
    Consumed,
    Slash { up: bool },
    Transcript(interaction_state::ScrollAction),
}

pub(super) fn route_wheel(
    top: Option<DialogId>,
    hits: &view::HitMap,
    mouse: crossterm::event::MouseEvent,
    sidebar: &mut view::SidebarState,
    dialogs: WheelDialogs<'_>,
) -> WheelAction {
    let up = mouse.kind == MouseEventKind::ScrollUp;
    let point = (mouse.column, mouse.row).into();
    if let Some(top) = top {
        if hits.modal_area.is_some_and(|area| area.contains(point)) {
            dialogs.scroll(
                top,
                hits.git_diff.is_some_and(|area| area.contains(point)),
                up,
            );
        }
        WheelAction::Consumed
    } else if sidebar.scroll(hits, mouse.column, mouse.row, up)
        || sidebar.drawer() != view::MobileDrawer::None
    {
        WheelAction::Consumed
    } else if hits.over_slash(mouse.column, mouse.row) {
        WheelAction::Slash { up }
    } else {
        WheelAction::Transcript(interaction_state::ScrollAction::Nudge(if up {
            3
        } else {
            -3
        }))
    }
}

impl WheelDialogs<'_> {
    fn scroll(self, top: DialogId, over_git_diff: bool, up: bool) {
        let shift = |offset: &mut usize| {
            *offset = if up {
                offset.saturating_sub(3)
            } else {
                offset.saturating_add(3)
            };
        };
        let key = if up { KeyCode::Up } else { KeyCode::Down };
        match top {
            DialogId::Session => {
                if let Some(picker) = self.session.filter(|picker| !picker.minimized) {
                    for _ in 0..3 {
                        picker.move_selection(!up);
                    }
                }
            }
            DialogId::Context => {
                if let Some(dialog) = self.context.filter(|dialog| !dialog.minimized) {
                    shift(&mut dialog.scroll);
                }
            }
            DialogId::Harness => {
                if let Some(dialog) = self.harness {
                    dialog.key(key);
                }
            }
            DialogId::Permission => {
                if let Some(dialog) = self.permission {
                    dialog.key(key);
                }
            }
            DialogId::Git => {
                if let Some(dialog) = self.git.filter(|dialog| !dialog.minimized) {
                    if over_git_diff {
                        shift(&mut dialog.diff_scroll);
                        dialog.diff_scroll = dialog
                            .diff_scroll
                            .min(dialog.diff_text.lines().count().saturating_sub(1));
                    } else {
                        shift(&mut dialog.scroll);
                    }
                }
            }
            DialogId::Folder => {
                if let Some(dialog) = self.folder.filter(|dialog| !dialog.minimized) {
                    dialog.scroll_by(!up);
                }
            }
            DialogId::Question => {
                if let Some(form) = self.question.filter(|form| !form.minimized) {
                    for _ in 0..3 {
                        form.scroll_rows(if up { -1 } else { 1 });
                    }
                }
            }
            DialogId::Tool => {
                if let Some(dialog) = self.tool.filter(|dialog| !dialog.minimized) {
                    shift(&mut dialog.scroll);
                }
            }
            DialogId::ToolDetail => {
                if let Some(dialog) = self.tool_detail.filter(|dialog| !dialog.minimized) {
                    shift(&mut dialog.scroll);
                }
            }
            _ => {}
        }
    }
}

pub(super) fn dialog_accepts_hit(top: Option<DialogId>, hit: Option<&view::Hit>) -> bool {
    use view::Hit;
    if top.is_none() {
        return true;
    }
    if matches!(
        hit,
        Some(Hit::TrafficClose | Hit::TrafficMinimize | Hit::TrafficOpenBrowser)
    ) {
        return true;
    }
    matches!(
        (top, hit),
        (Some(DialogId::Project), Some(Hit::ProjectPickerRow(_)))
            | (
                Some(DialogId::Folder),
                Some(Hit::FolderPickerRow(_) | Hit::FolderPickerOpen)
            )
            | (Some(DialogId::Session), Some(Hit::SessionPickerRow(_)))
            | (Some(DialogId::Session), Some(Hit::SessionSearch))
            | (Some(DialogId::Mode), Some(Hit::ModeRow(_)))
            | (Some(DialogId::Permission), Some(Hit::PermissionRow(_)))
            | (Some(DialogId::Harness), Some(Hit::HarnessRow(_)))
            | (
                Some(DialogId::Git),
                Some(
                    Hit::GitTab(_)
                        | Hit::GitMessage
                        | Hit::GitGenerate
                        | Hit::GitPrimary
                        | Hit::GitFile(_)
                        | Hit::GitRow(_)
                        | Hit::GitAction(_)
                )
            )
            | (Some(DialogId::Tool), Some(Hit::ToolDetailRow(_)))
            | (
                Some(DialogId::Provider),
                Some(
                    Hit::ProviderRow(_)
                        | Hit::ProviderModelRow(_)
                        | Hit::CrewTeamRow(_)
                        | Hit::CrewProviderRow(_)
                        | Hit::CrewBack
                        | Hit::ProviderConfirm
                        | Hit::ProviderCancel
                )
            )
            | (
                Some(DialogId::AddProvider),
                Some(
                    Hit::AddProviderRow(_) | Hit::AddProviderFormat(_) | Hit::AddProviderAction(_)
                )
            )
            | (
                Some(DialogId::Theme),
                Some(Hit::ThemeRow(_) | Hit::ThemeTab(_))
            )
            | (
                Some(DialogId::Settings),
                Some(Hit::SettingsRow(_) | Hit::SettingsTab(_))
            )
            | (
                Some(DialogId::Context),
                Some(Hit::ContextTab(_) | Hit::ContextRange(_))
            )
            | (
                Some(DialogId::Question),
                Some(Hit::QuestionOption(_, _) | Hit::QuestionRow(_) | Hit::QuestionTab(_))
            )
    )
}

pub(super) fn pointer_hit_allowed(
    drawer: view::MobileDrawer,
    top: Option<DialogId>,
    hit: Option<&view::Hit>,
) -> bool {
    interaction_state::mobile_drawer_accepts_hit(drawer, hit) && dialog_accepts_hit(top, hit)
}

pub(super) fn next_main_permission_mode(
    top_dialog: Option<DialogId>,
    key: &crossterm::event::KeyEvent,
    current: blora_policy::PermissionMode,
) -> Option<blora_policy::PermissionMode> {
    (top_dialog.is_none() && key.code == KeyCode::BackTab).then(|| current.cycle())
}

pub(super) fn resolve_quick_approval(
    backend: &dyn approval_backend::ApprovalBackend,
    event: &Event,
    top_dialog: Option<DialogId>,
    dialog_active: bool,
    pending: &[approval_backend::ApprovalSummary],
    right_panel: &right_panel::RightPanel,
    input: &str,
) -> bool {
    if top_dialog.is_some()
        || dialog_active
        || pending.is_empty()
        || (if right_panel.chat_focused() {
            !right_panel.draft_empty()
        } else {
            right_panel.focused || !input.is_empty()
        })
    {
        return false;
    }
    let Event::Key(key) = event else {
        return false;
    };
    if !key.modifiers.is_empty() || !matches!(key.code, KeyCode::Char('y' | 'n')) {
        return false;
    }
    let _ = approval_backend::ApprovalBackend::resolve_approval(
        backend,
        pending[0].id.as_str(),
        key.code == KeyCode::Char('y'),
    );
    true
}

pub(super) fn quick_approval_action(key: KeyCode, input_empty: bool) -> Option<bool> {
    if !input_empty {
        return None;
    }
    match key {
        KeyCode::Char('y') => Some(true),
        KeyCode::Char('n') => Some(false),
        _ => None,
    }
}

pub(super) fn route_mentions(
    top_dialog: Option<DialogId>,
    dialog_active: bool,
    event: &Event,
    right_panel: &mut right_panel::RightPanel,
    mentions: &mut crate::session_mentions::SessionMentions,
    input: &mut String,
) -> bool {
    if top_dialog.is_some() || dialog_active {
        return false;
    }
    if right_panel.mention_event(event) {
        return true;
    }
    if right_panel.focused && !matches!(event, Event::Mouse(_)) {
        return false;
    }
    let mut cursor = input.len();
    if !mentions.event(event, input, &mut cursor) {
        return false;
    }
    right_panel.focused = false;
    true
}

pub(super) struct PasteTargets<'a> {
    pub(super) input: &'a mut String,
    pub(super) history: &'a mut conversation::InputHistory,
    pub(super) preview: &'a mut Option<String>,
    pub(super) session_picker: Option<&'a mut view::SessionPicker>,
    pub(super) question: Option<&'a mut question::QuestionForm>,
    pub(super) add_provider: Option<&'a mut view::AddProviderDialog>,
    pub(super) git: Option<&'a mut view::GitDialog>,
}

pub(super) fn route_paste(
    top: Option<DialogId>,
    text: &str,
    targets: PasteTargets<'_>,
    coordinator: &session_picker::PickerCoordinator,
    sessions: &[blora_storage::SessionSummary],
) {
    match top {
        None => {
            conversation::paste_main_input(targets.input, targets.history, targets.preview, text)
        }
        Some(DialogId::Session) => {
            if let Some(picker) = targets.session_picker
                && !picker.minimized
            {
                coordinator.paste_query(picker, sessions, text);
            }
        }
        Some(DialogId::Question) => {
            if let Some(form) = targets.question
                && !form.minimized
            {
                form.paste(text);
            }
        }
        Some(DialogId::Git) => {
            if let Some(dialog) = targets.git
                && !dialog.minimized
                && dialog.editing_message
            {
                dialog.message.push_str(text.trim_end_matches(['\r', '\n']));
            }
        }
        Some(DialogId::AddProvider) => {
            if let Some(dialog) = targets.add_provider {
                crate::add_provider::paste_text(dialog, text);
            }
        }
        _ => {}
    }
}

pub(super) fn dispatch_clipboard_key<F>(
    key: crossterm::event::KeyEvent,
    top: Option<DialogId>,
    read_clipboard: F,
    targets: PasteTargets<'_>,
    coordinator: &session_picker::PickerCoordinator,
    sessions: &[blora_storage::SessionSummary],
) -> bool
where
    F: FnOnce() -> Option<String>,
{
    let shortcut = (key.code == KeyCode::Char('v')
        && key.modifiers.contains(KeyModifiers::CONTROL))
        || key.code == KeyCode::Insert;
    if !shortcut {
        return false;
    }
    if let Some(text) = read_clipboard() {
        route_paste(top, &text, targets, coordinator, sessions);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dialogs::DialogId;
    use crossterm::event::{KeyEvent, KeyModifiers};
    use std::cell::Cell;

    #[test]
    fn pointer_openers_commit_matching_dialog_and_stack_together() {
        let runtime =
            blora_runtime::Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let mut stack = DialogStack::default();
        let mut context = None;
        assert!(!open_context_from_pointer(
            Some(&view::Hit::ProviderTarget),
            &mut stack,
            &mut context,
            &runtime,
        ));
        assert!(context.is_none());
        assert_eq!(stack.top(), None);
        assert!(open_context_from_pointer(
            Some(&view::Hit::ContextUsage),
            &mut stack,
            &mut context,
            &runtime,
        ));
        assert_eq!(stack.top(), Some(DialogId::Context));
        assert!(context.is_some());

        let mut provider = None;
        assert!(open_provider_from_pointer(
            Some(&view::Hit::ProviderTarget),
            &mut stack,
            &mut provider,
            "",
            "",
            false,
        ));
        assert_eq!(stack.top(), Some(DialogId::Provider));
        assert!(provider.is_some());
    }

    #[test]
    fn quick_approval_keys_respect_empty_input_gate() {
        assert_eq!(quick_approval_action(KeyCode::Char('y'), true), Some(true));
        assert_eq!(quick_approval_action(KeyCode::Char('n'), true), Some(false));
        assert_eq!(quick_approval_action(KeyCode::Char('y'), false), None);
        assert_eq!(quick_approval_action(KeyCode::Enter, true), None);
    }

    #[test]
    fn context_tool_key_dispatch_consumes_only_its_modal_owners() {
        let runtime =
            blora_runtime::Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        for top in [DialogId::Context, DialogId::Tool, DialogId::ToolDetail] {
            assert!(dispatch_context_tool_key(
                &runtime,
                Some(top),
                KeyCode::Down,
                ContextToolKeyDialogs {
                    context: &mut None,
                    tool: &mut None,
                    detail: &mut None,
                    stack: &mut DialogStack::default(),
                },
            ));
        }
        assert!(!dispatch_context_tool_key(
            &runtime,
            Some(DialogId::Git),
            KeyCode::Down,
            ContextToolKeyDialogs {
                context: &mut None,
                tool: &mut None,
                detail: &mut None,
                stack: &mut DialogStack::default(),
            },
        ));
        assert!(!dispatch_context_tool_key(
            &runtime,
            None,
            KeyCode::Down,
            ContextToolKeyDialogs {
                context: &mut None,
                tool: &mut None,
                detail: &mut None,
                stack: &mut DialogStack::default(),
            },
        ));
    }

    #[test]
    fn tool_dialog_actions_commit_stack_and_detail_state_together() {
        let mut stack = DialogStack::default();
        let mut tool = None;
        let detail = view::ToolCallDetail {
            name: "read".to_owned(),
            status: "completed".to_owned(),
            arguments: None,
            output: Some("ok".to_owned()),
        };
        open_tool_summary(&mut stack, vec![detail.clone()], &mut tool);
        assert_eq!(stack.top(), Some(DialogId::Tool));
        let mut detail_dialog = None;
        assert!(open_tool_detail(
            &mut stack,
            tool.as_ref()
                .and_then(|dialog| dialog.tools.first())
                .cloned(),
            &mut detail_dialog,
        ));
        assert_eq!(stack.top(), Some(DialogId::ToolDetail));
        assert_eq!(
            detail_dialog.as_ref().unwrap().tool.output.as_deref(),
            Some("ok")
        );
        assert!(!open_tool_detail(&mut stack, None, &mut detail_dialog));
        assert_eq!(stack.top(), Some(DialogId::ToolDetail));
    }

    #[test]
    fn tool_dialog_key_navigation_opens_selected_detail() {
        fn tool(name: &str) -> view::ToolCallDetail {
            view::ToolCallDetail {
                name: name.to_owned(),
                status: "completed".to_owned(),
                arguments: None,
                output: None,
            }
        }

        let mut stack = DialogStack::default();
        stack.activate(DialogId::Tool);
        let mut dialog = Some(view::ToolDialog::new(vec![
            tool("read_file"),
            tool("write_file"),
            tool("shell"),
        ]));
        if let Some(dialog) = dialog.as_mut() {
            dialog.view_rows.set(2);
        }
        let mut detail = None;
        tool_key(
            DialogId::Tool,
            &mut dialog,
            &mut detail,
            &mut stack,
            KeyCode::Down,
        );
        assert_eq!(dialog.as_ref().unwrap().selected, 1);
        tool_key(
            DialogId::Tool,
            &mut dialog,
            &mut detail,
            &mut stack,
            KeyCode::Enter,
        );
        assert_eq!(stack.top(), Some(DialogId::ToolDetail));
        assert_eq!(
            detail.as_ref().map(|dialog| dialog.tool.name.as_str()),
            Some("write_file")
        );
        tool_key(
            DialogId::ToolDetail,
            &mut dialog,
            &mut detail,
            &mut stack,
            KeyCode::Esc,
        );
        assert!(detail.is_none());

        let mut minimized = Some(view::ToolDialog::new(vec![tool("read_file")]));
        if let Some(dialog) = minimized.as_mut() {
            dialog.minimized = true;
        }
        tool_key(
            DialogId::Tool,
            &mut minimized,
            &mut detail,
            &mut stack,
            KeyCode::Enter,
        );
        assert!(!minimized.as_ref().unwrap().minimized);
        assert!(detail.is_none());

        let mut empty = Some(view::ToolDialog::new(Vec::new()));
        tool_key(
            DialogId::Tool,
            &mut empty,
            &mut detail,
            &mut stack,
            KeyCode::Enter,
        );
        assert!(detail.is_none());
    }

    #[test]
    fn tool_detail_pointer_route_gates_modal_and_opens_only_valid_rows() {
        let mut stack = DialogStack::default();
        let mut tool = None;
        open_tool_summary(
            &mut stack,
            vec![view::ToolCallDetail {
                name: "read".to_owned(),
                status: "completed".to_owned(),
                arguments: None,
                output: None,
            }],
            &mut tool,
        );
        let mut detail = None;
        assert!(dispatch_tool_detail_pointer(
            Some(DialogId::ToolDetail),
            Some(&view::Hit::Notice),
            &tool,
            &mut stack,
            &mut detail,
        ));
        assert!(detail.is_none());
        assert!(dispatch_tool_detail_pointer(
            Some(DialogId::Tool),
            Some(&view::Hit::ToolDetailRow(0)),
            &tool,
            &mut stack,
            &mut detail,
        ));
        assert_eq!(stack.top(), Some(DialogId::ToolDetail));
        assert!(!dispatch_tool_detail_pointer(
            None,
            Some(&view::Hit::ToolDetailRow(1)),
            &tool,
            &mut stack,
            &mut detail,
        ));
    }

    #[test]
    fn tool_summary_pointer_route_preserves_modal_and_disabled_hit_consumption() {
        let runtime =
            blora_runtime::Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let session = blora_types::SessionId::generate();
        let projection = blora_session::SessionProjection::default();
        let hit = view::Hit::ToolSummary(vec![0]);
        let mut stack = DialogStack::default();
        let mut dialog = None;
        assert!(dispatch_tool_summary_pointer(
            Some(DialogId::Tool),
            Some(&view::Hit::Notice),
            true,
            None,
            None,
            &mut stack,
            &mut dialog,
        ));
        assert!(dispatch_tool_summary_pointer(
            None,
            Some(&hit),
            false,
            Some(&projection),
            Some((&session, &projection)),
            &mut stack,
            &mut dialog,
        ));
        assert!(dialog.is_none());
        assert!(dispatch_tool_summary_pointer(
            None,
            Some(&hit),
            true,
            Some(&projection),
            Some((&session, &projection)),
            &mut stack,
            &mut dialog,
        ));
        assert_eq!(stack.top(), Some(DialogId::Tool));
        assert!(dialog.is_some());
        drop(runtime);
    }

    struct ActivityBackend {
        calls: Cell<usize>,
    }

    fn wheel_at(column: u16, row: u16, kind: MouseEventKind) -> crossterm::event::MouseEvent {
        crossterm::event::MouseEvent {
            kind,
            column,
            row,
            modifiers: KeyModifiers::NONE,
        }
    }

    #[test]
    fn wheel_prioritizes_sidebar_then_drawer_then_slash_then_transcript() {
        let area = ratatui::layout::Rect::new(0, 0, 4, 4);
        let hits = view::HitMap {
            sidebar: Some(area),
            sidebar_sessions: Some(area),
            sidebar_session_max: 2,
            overlay: Some(ratatui::layout::Rect::new(0, 0, 8, 4)),
            slash_open: true,
            ..Default::default()
        };
        let mut sidebar = view::SidebarState::default();
        sidebar.set_drawer(view::MobileDrawer::Left);
        let down = |column| wheel_at(column, 1, MouseEventKind::ScrollDown);
        let mut route =
            |event| route_wheel(None, &hits, event, &mut sidebar, WheelDialogs::default());
        assert_eq!(route(down(1)), WheelAction::Consumed);
        assert_eq!(route(down(5)), WheelAction::Consumed);
        assert_eq!(sidebar.sessions, 2);

        sidebar.set_drawer(view::MobileDrawer::None);
        let mut route =
            |event| route_wheel(None, &hits, event, &mut sidebar, WheelDialogs::default());
        assert_eq!(route(down(5)), WheelAction::Slash { up: false });
        assert_eq!(
            route(down(9)),
            WheelAction::Transcript(interaction_state::ScrollAction::Nudge(-3))
        );
        assert_eq!(
            route(wheel_at(9, 1, MouseEventKind::ScrollUp)),
            WheelAction::Transcript(interaction_state::ScrollAction::Nudge(3))
        );
    }

    #[test]
    fn wheel_stays_with_top_modal_and_git_diff_is_clamped() {
        let area = ratatui::layout::Rect::new(0, 0, 6, 4);
        let hits = view::HitMap {
            sidebar: Some(area),
            sidebar_sessions: Some(area),
            sidebar_session_max: 5,
            overlay: Some(area),
            slash_open: true,
            modal_area: Some(ratatui::layout::Rect::new(2, 0, 4, 4)),
            git_diff: Some(ratatui::layout::Rect::new(4, 0, 2, 4)),
            ..Default::default()
        };
        let mut git =
            view::GitDialog::new(parse_git_status(&blora_runtime::WorkspaceInfo::default()));
        git.diff_text = "first\nsecond".to_owned();
        let mut sidebar = view::SidebarState::default();
        let mut route = |top, column, git: &mut view::GitDialog| {
            assert_eq!(
                route_wheel(
                    Some(top),
                    &hits,
                    wheel_at(column, 1, MouseEventKind::ScrollDown),
                    &mut sidebar,
                    WheelDialogs {
                        git: Some(git),
                        ..Default::default()
                    },
                ),
                WheelAction::Consumed
            );
        };
        route(DialogId::Git, 1, &mut git);
        route(DialogId::Provider, 4, &mut git);
        assert_eq!((git.scroll, git.diff_scroll), (0, 0));
        route(DialogId::Git, 3, &mut git);
        route(DialogId::Git, 4, &mut git);
        assert_eq!((git.scroll, git.diff_scroll), (3, 1));
        git.minimized = true;
        route(DialogId::Git, 3, &mut git);
        assert_eq!((git.scroll, git.diff_scroll), (3, 1));
        assert_eq!(sidebar.sessions, 0);
    }

    #[test]
    fn main_permission_cycle_requires_backtab_without_dialog() {
        let key = KeyEvent::new(KeyCode::BackTab, KeyModifiers::SHIFT);
        use blora_policy::PermissionMode::{Ask, Auto, AutoEdit, Plan, Yolo};
        for (current, expected) in [
            (Ask, Plan),
            (Auto, AutoEdit),
            (AutoEdit, Ask),
            (Plan, Yolo),
            (Yolo, Auto),
        ] {
            assert_eq!(
                next_main_permission_mode(None, &key, current),
                Some(expected)
            );
        }
        assert_eq!(
            next_main_permission_mode(
                Some(DialogId::Permission),
                &key,
                blora_policy::PermissionMode::Ask
            ),
            None
        );
        let other = KeyEvent::new(KeyCode::Char('x'), KeyModifiers::NONE);
        assert_eq!(
            next_main_permission_mode(None, &other, blora_policy::PermissionMode::Ask),
            None
        );
    }

    impl usage_backend::UsageActivityBackend for ActivityBackend {
        fn usage_activity(
            &self,
            _limit: usize,
        ) -> std::result::Result<blora_storage::UsageActivity, String> {
            self.calls.set(self.calls.get() + 1);
            Ok(blora_storage::UsageActivity::default())
        }
    }

    #[test]
    fn context_actions_refresh_activity_for_each_recognized_action() {
        let backend = ActivityBackend {
            calls: Cell::new(0),
        };
        let mut dialog = view::ContextDialog {
            scroll: 0,
            page: 0,
            range: 0,
            fullscreen: false,
            minimized: false,
            activity: Default::default(),
        };

        assert!(!apply_context_action(
            &backend,
            &mut dialog,
            view::ContextAction::Ignore,
        ));
        assert!(apply_context_action(
            &backend,
            &mut dialog,
            view::ContextAction::CycleRange,
        ));
        assert!(apply_context_action(
            &backend,
            &mut dialog,
            view::ContextAction::CyclePage(1),
        ));
        assert!(apply_context_action(
            &backend,
            &mut dialog,
            view::ContextAction::SetRange(1),
        ));
        assert_eq!(backend.calls.get(), 3);
        assert_eq!((dialog.page, dialog.range), (1, 1));
    }

    #[test]
    fn context_pointer_dispatch_requires_top_context_and_consumes_context_hits() {
        let backend = ActivityBackend {
            calls: Cell::new(0),
        };
        let mut dialog = Some(view::ContextDialog {
            scroll: 0,
            page: 0,
            range: 0,
            fullscreen: false,
            minimized: false,
            activity: Default::default(),
        });
        let hit = view::Hit::ContextTab(1);
        assert!(!dispatch_context_pointer(
            Some(&hit),
            Some(DialogId::Provider),
            dialog.as_mut(),
            &backend,
        ));
        assert_eq!(backend.calls.get(), 0);
        assert!(dispatch_context_pointer(
            Some(&hit),
            Some(DialogId::Context),
            dialog.as_mut(),
            &backend,
        ));
        assert_eq!(backend.calls.get(), 1);
        assert!(!dispatch_context_pointer(
            Some(&view::Hit::Notice),
            Some(DialogId::Context),
            dialog.as_mut(),
            &backend,
        ));
    }

    #[test]
    fn mention_routing_is_blocked_by_dialogs_and_focused_side_chat() {
        let event = Event::Key(crossterm::event::KeyEvent::new(
            KeyCode::Tab,
            KeyModifiers::NONE,
        ));
        let mut panel = right_panel::RightPanel::default();
        let mut mentions = crate::session_mentions::SessionMentions::default();
        let mut input = "@work".to_owned();
        panel.focused = true;
        assert!(!route_mentions(
            Some(DialogId::Session),
            false,
            &event,
            &mut panel,
            &mut mentions,
            &mut input,
        ));
        assert!(!route_mentions(
            None,
            false,
            &event,
            &mut panel,
            &mut mentions,
            &mut input,
        ));
        assert!(panel.focused);
        assert_eq!(input, "@work");
    }

    #[test]
    fn mention_routing_is_blocked_during_dialog_animation() {
        let event = Event::Key(crossterm::event::KeyEvent::new(
            KeyCode::Esc,
            KeyModifiers::NONE,
        ));
        let mut panel = right_panel::RightPanel::default();
        let mut mentions = crate::session_mentions::SessionMentions::default();
        let mut input = "draft".to_owned();
        assert!(!route_mentions(
            None,
            true,
            &event,
            &mut panel,
            &mut mentions,
            &mut input,
        ));
        assert_eq!(input, "draft");
    }

    #[test]
    fn model_commands_open_picker_and_preserve_explicit_override() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let mut model = "existing-model".to_owned();
        let mut provider = "existing-provider".to_owned();
        for command in ["/model", "/m", "/provider", "/model chosen-model"] {
            let result = slash(crate::slash_commands::SlashContext {
                runtime: &runtime,
                approval_backend: &runtime,
                session_usage_backend: &runtime,
                display_preferences: &runtime,
                main_permission_owner: true,
                reduce_motion: &mut false,
                message_roles: &mut true,
                command,
                session_id: &SessionId::generate(),
                permission_mode: &mut PermissionMode::Ask,
                sessions: &mut Vec::new(),
                index: &mut 0,
                workspace: Path::new("."),
                cancel: &CancelToken::new(),
                search: &mut None,
                hide_tools: &mut false,
                model: &mut model,
                provider: &mut provider,
            });
            if command == "/model chosen-model" {
                assert!(
                    matches!(result, SlashOutcome::Status(ref text) if text.contains("chosen-model") && text.contains(&i18n::tr("harness.native_settings", "Blora 原生设置")))
                );
                assert_eq!(model, "chosen-model");
            } else {
                assert!(matches!(result, SlashOutcome::ProviderDialog));
                assert_eq!(model, "existing-model");
            }
            assert_eq!(provider, "existing-provider");
        }
    }

    #[test]
    fn modal_hits_do_not_reach_background_or_other_dialogs() {
        for id in [
            DialogId::Project,
            DialogId::Folder,
            DialogId::Session,
            DialogId::Mode,
            DialogId::Git,
            DialogId::ToolDetail,
            DialogId::Tool,
            DialogId::Passport,
            DialogId::AddProvider,
            DialogId::Theme,
            DialogId::Provider,
            DialogId::Context,
            DialogId::Settings,
            DialogId::Onboarding,
            DialogId::Question,
        ] {
            assert!(!dialog_accepts_hit(Some(id), Some(&view::Hit::Composer)));
            assert!(!dialog_accepts_hit(
                Some(id),
                Some(&view::Hit::SidebarSession(0))
            ));
            assert!(!dialog_accepts_hit(
                Some(id),
                Some(&view::Hit::SidebarSettings)
            ));
            assert!(!dialog_accepts_hit(Some(id), Some(&view::Hit::Allow)));
            assert!(!dialog_accepts_hit(Some(id), None));
            assert!(dialog_accepts_hit(Some(id), Some(&view::Hit::TrafficClose)));
        }
        assert!(dialog_accepts_hit(
            Some(DialogId::Provider),
            Some(&view::Hit::ProviderRow(0))
        ));
        for hit in [
            view::Hit::CrewTeamRow(0),
            view::Hit::CrewProviderRow(0),
            view::Hit::CrewBack,
            view::Hit::ProviderConfirm,
            view::Hit::ProviderCancel,
        ] {
            assert!(dialog_accepts_hit(Some(DialogId::Provider), Some(&hit)));
        }
        assert!(dialog_accepts_hit(
            Some(DialogId::Question),
            Some(&view::Hit::QuestionOption(0, 1))
        ));
        assert!(dialog_accepts_hit(
            Some(DialogId::Question),
            Some(&view::Hit::QuestionRow(0))
        ));
        assert!(dialog_accepts_hit(
            Some(DialogId::Question),
            Some(&view::Hit::QuestionTab(1))
        ));
        assert!(!dialog_accepts_hit(
            Some(DialogId::Theme),
            Some(&view::Hit::ProviderRow(0))
        ));
    }

    #[test]
    fn pointer_hit_gate_applies_drawer_before_modal_allowlist() {
        assert!(!pointer_hit_allowed(
            view::MobileDrawer::Left,
            Some(DialogId::Provider),
            Some(&view::Hit::ProviderRow(0)),
        ));
        assert!(pointer_hit_allowed(
            view::MobileDrawer::None,
            Some(DialogId::Provider),
            Some(&view::Hit::ProviderRow(0)),
        ));
        assert!(!pointer_hit_allowed(
            view::MobileDrawer::None,
            Some(DialogId::Provider),
            Some(&view::Hit::Composer),
        ));
        assert!(pointer_hit_allowed(
            view::MobileDrawer::Left,
            None,
            Some(&view::Hit::SidebarSession(0)),
        ));
    }

    #[test]
    fn traffic_controls_only_mutate_top_and_preserve_parent() {
        let mut folder = None;
        let mut settings = Some(view::SettingsDialog {
            selected: 3,
            ..view::SettingsDialog::new(2)
        });
        let mut project = Some(view::ProjectPicker {
            selected: 4,
            fullscreen: false,
            minimized: false,
        });
        let mut session = None;
        let mut mode = None;
        let mut tool = None;
        let mut detail = None;
        let mut git = None;
        let mut theme = None;
        let mut add_provider = None;
        let mut provider = None;
        let mut context = None;
        let mut passport = None;
        let mut browser = false;
        let mut cancel = CancelToken::new();
        let mut status = String::new();
        for hit in [
            view::Hit::TrafficMinimize,
            view::Hit::TrafficOpenBrowser,
            view::Hit::TrafficOpenBrowser,
            view::Hit::TrafficClose,
        ] {
            crate::traffic_controls::handle_traffic_light(
                Some(DialogId::Settings),
                Some(&hit),
                &mut folder,
                &mut settings,
                &mut project,
                &mut session,
                &mut mode,
                &mut tool,
                &mut detail,
                &mut git,
                &mut theme,
                &mut None,
                &mut add_provider,
                &mut provider,
                &mut context,
                &mut passport,
                &mut browser,
                None,
                &mut cancel,
                &mut status,
            );
            let parent = project.as_ref().unwrap();
            assert_eq!(parent.selected, 4);
            assert!(!parent.minimized && !parent.fullscreen);
            match hit {
                view::Hit::TrafficMinimize => assert!(settings.as_ref().unwrap().minimized),
                view::Hit::TrafficOpenBrowser => {
                    let child = settings.as_ref().unwrap();
                    assert!(!child.minimized);
                    assert_eq!((child.page, child.selected), (2, 3));
                }
                view::Hit::TrafficClose => assert!(settings.is_none()),
                _ => unreachable!(),
            }
        }
    }

    #[test]
    fn paste_is_isolated_and_targets_only_active_editable_field() {
        let mut input = "draft".to_owned();
        let mut preview = None;
        let mut provider = Some(view::AddProviderDialog {
            step: view::AddProviderStep::Catalog,
            catalog: Vec::new(),
            selected: 0,
            filter: String::new(),
            custom_id: String::new(),
            custom_base: String::new(),
            api_key: String::new(),
            auth_mode: view::CrewAuthMode::Choose,
            cancel_token: None,
            device_code: None,
            oauth_waiting: false,
            format: blora_catalog::MessageFormat::Openai,
            preview_models: Vec::new(),
            resolved_base: String::new(),
            error: None,
            loading: false,
            fullscreen: false,
            minimized: false,
        });
        provider.as_mut().unwrap().step = view::AddProviderStep::ApiKey;
        let mut history = conversation::InputHistory::default();
        let coordinator = session_picker::PickerCoordinator::new(2);
        let route = |top,
                     text: &str,
                     provider: Option<&mut view::AddProviderDialog>,
                     input: &mut String,
                     history: &mut conversation::InputHistory,
                     preview: &mut Option<String>| {
            route_paste(
                top,
                text,
                PasteTargets {
                    input,
                    history,
                    preview,
                    session_picker: None,
                    question: None,
                    add_provider: provider,
                    git: None,
                },
                &coordinator,
                &[],
            );
        };
        route(
            Some(DialogId::Theme),
            "secret",
            provider.as_mut(),
            &mut input,
            &mut history,
            &mut preview,
        );
        assert_eq!(input, "draft");
        assert!(provider.as_ref().unwrap().api_key.is_empty());
        route(
            Some(DialogId::AddProvider),
            "secret\r\n",
            provider.as_mut(),
            &mut input,
            &mut history,
            &mut preview,
        );
        assert_eq!(provider.as_ref().unwrap().api_key, "secret");
        assert_eq!(input, "draft");

        preview = Some("old preview".to_owned());
        route(
            None,
            " pasted",
            provider.as_mut(),
            &mut input,
            &mut history,
            &mut preview,
        );
        assert_eq!(input, "draft pasted");
        assert!(preview.is_none());
        assert_eq!(provider.as_ref().unwrap().api_key, "secret");
        provider.as_mut().unwrap().minimized = true;
        route(
            Some(DialogId::AddProvider),
            "ignored",
            provider.as_mut(),
            &mut input,
            &mut history,
            &mut preview,
        );
        assert_eq!(provider.as_ref().unwrap().api_key, "secret");
    }

    #[test]
    fn clipboard_key_owner_consumes_shortcuts_and_routes_only_available_text() {
        let coordinator = session_picker::PickerCoordinator::new(2);
        let mut input = "draft".to_owned();
        let mut history = conversation::InputHistory::default();
        let mut preview = Some("preview".to_owned());
        let key = crossterm::event::KeyEvent::new(KeyCode::Char('v'), KeyModifiers::CONTROL);
        assert!(dispatch_clipboard_key(
            key,
            None,
            || None,
            PasteTargets {
                input: &mut input,
                history: &mut history,
                preview: &mut preview,
                session_picker: None,
                question: None,
                add_provider: None,
                git: None,
            },
            &coordinator,
            &[],
        ));
        assert_eq!(input, "draft");
        assert_eq!(preview.as_deref(), Some("preview"));

        assert!(dispatch_clipboard_key(
            key,
            None,
            || Some(" pasted".to_owned()),
            PasteTargets {
                input: &mut input,
                history: &mut history,
                preview: &mut preview,
                session_picker: None,
                question: None,
                add_provider: None,
                git: None,
            },
            &coordinator,
            &[],
        ));
        assert_eq!(input, "draft pasted");
        assert!(preview.is_none());

        assert!(!dispatch_clipboard_key(
            crossterm::event::KeyEvent::new(KeyCode::Char('x'), KeyModifiers::NONE),
            None,
            || panic!("clipboard is read only for shortcut keys"),
            PasteTargets {
                input: &mut input,
                history: &mut history,
                preview: &mut preview,
                session_picker: None,
                question: None,
                add_provider: None,
                git: None,
            },
            &coordinator,
            &[],
        ));
    }
}
