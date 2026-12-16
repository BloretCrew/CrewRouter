// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Slash command catalog and prefix / fuzzy completion.

use crossterm::event::KeyCode;

pub(super) fn move_selection(selected: usize, key: KeyCode, count: usize) -> usize {
    match key {
        KeyCode::Up => selected.saturating_sub(1),
        KeyCode::Down => selected.saturating_add(1).min(count.saturating_sub(1)),
        _ => selected.min(count.saturating_sub(1)),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum NavigationAction {
    Select(usize),
    Ignore,
}

pub(super) struct KeyboardInput<'a> {
    pub input: &'a mut String,
    pub selected: &'a mut usize,
}

pub(super) fn dispatch_keyboard(
    input: KeyboardInput<'_>,
    commands: &[&SlashCommand],
    key: KeyCode,
) -> bool {
    match key {
        KeyCode::Up | KeyCode::Down if is_open(input.input) => {
            *input.selected = move_selection(*input.selected, key, commands.len());
            true
        }
        KeyCode::Tab if is_open(input.input) => {
            if let CompletionAction::Complete(command) =
                completion_action(input.input, commands, *input.selected, true)
            {
                *input.input = complete(command);
                *input.selected = 0;
            }
            true
        }
        _ => false,
    }
}

pub(super) fn navigation_action(
    input: &str,
    selected: usize,
    key: KeyCode,
    count: usize,
) -> NavigationAction {
    if !is_open(input) || !matches!(key, KeyCode::Up | KeyCode::Down) {
        return NavigationAction::Ignore;
    }
    NavigationAction::Select(move_selection(selected, key, count))
}

pub(super) fn clamp_selection(selected: usize, count: usize) -> usize {
    selected.min(count.saturating_sub(1))
}

pub(super) fn synchronize_selection(
    previous_token: &mut String,
    selected: &mut usize,
    input: &str,
    count: usize,
) {
    let token = command_token(input).unwrap_or("");
    if token != previous_token {
        previous_token.clear();
        previous_token.push_str(token);
        *selected = 0;
    }
    *selected = clamp_selection(*selected, count);
}

pub(super) fn selection_from_pointer(index: usize, count: usize) -> usize {
    index.min(count.saturating_sub(1))
}

pub(super) fn select_pointer(selected: &mut usize, index: usize, count: usize) {
    *selected = selection_from_pointer(index, count);
}

pub(super) fn selected_command<'a>(
    commands: &[&'a SlashCommand],
    selected: usize,
) -> Option<&'a SlashCommand> {
    commands.get(selected).copied()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum CompletionAction<'a> {
    Complete(&'a SlashCommand),
    Execute(String),
    Ignore,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum SubmitAction {
    Execute(String),
    ContinueAfterCompletion,
    Ignore,
}

pub(super) fn submit(
    input: &mut String,
    commands: &[&SlashCommand],
    selected: &mut usize,
) -> SubmitAction {
    match completion_action(input, commands, *selected, false) {
        CompletionAction::Complete(command) => {
            *input = complete(command);
            *selected = 0;
            SubmitAction::ContinueAfterCompletion
        }
        CompletionAction::Execute(command) => {
            input.clear();
            *selected = 0;
            SubmitAction::Execute(command)
        }
        CompletionAction::Ignore => SubmitAction::Ignore,
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum PointerAction<'a> {
    Complete(&'a SlashCommand),
    Execute(String),
    Ignore,
}

pub(super) struct PointerInput<'a> {
    pub input: &'a mut String,
    pub selected: &'a mut usize,
}

pub(super) fn dispatch_pointer<'a>(
    state: PointerInput<'_>,
    commands: &[&'a SlashCommand],
    index: usize,
    has_session: bool,
) -> PointerAction<'a> {
    select_pointer(state.selected, index, commands.len());
    match pointer_action(commands, index, has_session) {
        PointerAction::Complete(command) => {
            *state.input = complete(command);
            *state.selected = 0;
            PointerAction::Complete(command)
        }
        PointerAction::Execute(command) => {
            state.input.clear();
            *state.selected = 0;
            PointerAction::Execute(command)
        }
        PointerAction::Ignore => PointerAction::Ignore,
    }
}

pub(super) fn pointer_action<'a>(
    commands: &[&'a SlashCommand],
    index: usize,
    has_session: bool,
) -> PointerAction<'a> {
    let Some(command) = commands.get(index).copied() else {
        return PointerAction::Ignore;
    };
    if needs_args(command) {
        return PointerAction::Complete(command);
    }
    if !has_session {
        return PointerAction::Ignore;
    }
    PointerAction::Execute(format!("/{}", command.name))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum DismissAction {
    Ignore,
    Clear,
}

pub(super) fn open_action(input: &str, control_p: bool, modal_open: bool) -> bool {
    control_p && !modal_open && input.is_empty()
}

pub(super) fn open(input: &mut String, selected: &mut usize) {
    input.push('/');
    *selected = 0;
}

pub(super) fn dismiss_action(input: &str, escape: bool) -> DismissAction {
    if escape && (is_open(input) || input.starts_with('/')) {
        DismissAction::Clear
    } else {
        DismissAction::Ignore
    }
}

pub(super) fn apply_dismiss(
    action: DismissAction,
    input: &mut String,
    paste_preview: &mut Option<String>,
    selected: &mut usize,
) -> bool {
    match action {
        DismissAction::Ignore => false,
        DismissAction::Clear => {
            input.clear();
            *paste_preview = None;
            *selected = 0;
            true
        }
    }
}

pub(super) fn completion_action<'a>(
    input: &str,
    commands: &[&'a SlashCommand],
    selected: usize,
    tab: bool,
) -> CompletionAction<'a> {
    if !input.starts_with('/') {
        return CompletionAction::Ignore;
    }
    let selected_command = selected_command(commands, selected);
    if tab {
        return selected_command.map_or(CompletionAction::Ignore, CompletionAction::Complete);
    }
    if is_open(input)
        && let Some(command) = selected_command
    {
        if needs_args(command) {
            return CompletionAction::Complete(command);
        }
        return CompletionAction::Execute(format!("/{}", command.name));
    }
    CompletionAction::Execute(input.to_owned())
}

pub(super) fn move_selection_from_scroll(selected: usize, scroll_up: bool, count: usize) -> usize {
    move_selection(
        selected,
        if scroll_up {
            KeyCode::Up
        } else {
            KeyCode::Down
        },
        count,
    )
}

pub(super) fn scroll_selection(selected: &mut usize, scroll_up: bool, count: usize) {
    *selected = move_selection_from_scroll(*selected, scroll_up, count);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SlashCommand {
    pub name: &'static str,
    pub aliases: &'static [&'static str],
    pub hint: &'static str,
    pub about: &'static str,
    pub group: &'static str,
}

const fn cmd(
    name: &'static str,
    aliases: &'static [&'static str],
    hint: &'static str,
    about: &'static str,
    group: &'static str,
) -> SlashCommand {
    SlashCommand {
        name,
        aliases,
        hint,
        about,
        group,
    }
}

/// Display order is the autocomplete order for a bare `/`.
pub const COMMANDS: &[SlashCommand] = &[
    cmd("help", &["?"], "[query]", "List slash commands", "system"),
    cmd("login", &[], "", "Sign in with Bloret PassPort", "system"),
    cmd("onboarding", &[], "", "Reopen first-use setup", "system"),
    cmd("logout", &[], "", "Sign out of Bloret PassPort", "system"),
    cmd(
        "keymap",
        &["keys", "shortcuts"],
        "",
        "Show TUI key bindings",
        "system",
    ),
    cmd(
        "theme",
        &["appearance"],
        "[coral|indigo|…|dark|light]",
        "Open the Blora Design palette picker",
        "system",
    ),
    cmd(
        "connect",
        &[],
        "",
        "Open CrewRouter connector wizard",
        "system",
    ),
    cmd(
        "settings",
        &[],
        "[key=value]",
        "Show or change TUI settings",
        "system",
    ),
    cmd(
        "harness",
        &[],
        "",
        "Select the foreground execution harness",
        "session",
    ),
    cmd("new", &[], "", "Create a new session", "session"),
    cmd("sessions", &["ls-sessions"], "", "List sessions", "session"),
    cmd(
        "goto",
        &["open", "switch"],
        "<id|title>",
        "Switch to a session",
        "session",
    ),
    cmd(
        "status",
        &["info", "session-info"],
        "",
        "Show session id, mode, permission and run status",
        "session",
    ),
    cmd("id", &[], "", "Show the current session id", "session"),
    cmd(
        "context",
        &[],
        "",
        "Show tokens, sequence, and workspace",
        "session",
    ),
    cmd(
        "compact",
        &[],
        "[note]",
        "Compress conversation history",
        "run",
    ),
    cmd("checkpoint", &[], "", "Write a recovery checkpoint", "run"),
    cmd(
        "search",
        &["find-transcript"],
        "[query]",
        "Filter the transcript; empty query clears",
        "session",
    ),
    cmd(
        "find",
        &["grep"],
        "[query]",
        "Search session titles and transcripts",
        "session",
    ),
    cmd("clear", &[], "", "Clear transcript search", "session"),
    cmd(
        "tools",
        &[],
        "",
        "Toggle tool-call lines in the transcript",
        "session",
    ),
    cmd(
        "reasoning",
        &["thinking"],
        "",
        "Expand or collapse model reasoning",
        "session",
    ),
    cmd("copy", &[], "", "Copy the last assistant reply", "session"),
    cmd(
        "queue",
        &[],
        "[edit ID text | cancel ID | promote ID | clear | resume]",
        "View or change pending messages (Alt+Enter queues a follow-up)",
        "run",
    ),
    cmd(
        "team-board",
        &["teams"],
        "[list | <team-id> move <task-id> <column-id> | cancel <task-id> | retry <task-id>]",
        "查看或操作当前会话的团队任务",
        "session",
    ),
    cmd("cancel", &["stop"], "", "Cancel the in-flight run", "run"),
    cmd(
        "steer",
        &["interject"],
        "<message>",
        "Queue a message for the running turn (delivered at the next safe point)",
        "run",
    ),
    cmd(
        "yes",
        &["yolo", "always-approve", "full-access"],
        "[on|off]",
        "显式启用全自动权限，或恢复自动模式",
        "run",
    ),
    cmd("no", &[], "", "Restore automatic permission mode", "run"),
    cmd(
        "auto",
        &[],
        "[on|off]",
        "自动模式审查符合条件的操作，不确定时转人工；全自动仍需显式选择",
        "run",
    ),
    cmd(
        "permissions",
        &["policy", "permission"],
        "[mode]",
        "Show mode, network and isolation, or select auto, acceptEdits, default, plan or bypassPermissions",
        "run",
    ),
    cmd(
        "web-access",
        &[],
        "[search=ask fetch=deny backend=auto background=off fallback=off]",
        "查看或保存当前工作区的联网权限与搜索后端",
        "run",
    ),
    cmd("approvals", &[], "", "List pending approvals", "run"),
    cmd(
        "model",
        &["m"],
        "[name]",
        "Choose Bloret PassPort, CrewRouter, or a configured provider/model",
        "run",
    ),
    cmd(
        "provider",
        &[],
        "[name]",
        "Show or set the session provider; connect CrewRouter in the picker",
        "run",
    ),
    cmd(
        "mode",
        &[],
        "[code|work|agent|imagine]",
        "Show or open a session in a mode",
        "session",
    ),
    cmd("code", &[], "", "Open a new code session", "session"),
    cmd("work", &[], "", "Open a new work session", "session"),
    cmd("agent", &[], "", "Open a new agent session", "session"),
    cmd(
        "imagine",
        &[],
        "",
        "Open a new Imagine session for image generation",
        "session",
    ),
    cmd("plan", &[], "[on|off]", "Toggle read-only Plan mode", "run"),
    cmd("exec", &["sandbox"], "", "Show BLORA_EXEC isolation", "run"),
    cmd("worktree", &[], "", "Show worktree execution flag", "run"),
    cmd("tasks", &[], "", "List background tasks", "work"),
    cmd(
        "task",
        &[],
        "<prompt>",
        "Queue a background task on this session",
        "work",
    ),
    cmd(
        "cron",
        &[],
        "<m h dom mon dow> <prompt>",
        "Queue a recurring cron task",
        "work",
    ),
    cmd(
        "loop",
        &[],
        "<duration> <prompt>",
        "Queue a delayed task (30s, 5m, 1h, 2d)",
        "work",
    ),
    cmd(
        "pause",
        &[],
        "<task-id>",
        "Pause a queued or scheduled task",
        "work",
    ),
    cmd(
        "unpause",
        &["resume-task"],
        "<task-id>",
        "Resume a paused task",
        "work",
    ),
    cmd(
        "cancel-task",
        &[],
        "<task-id>",
        "Cancel a background task",
        "work",
    ),
    cmd("pump", &[], "", "Run due background tasks once", "work"),
    cmd("fork", &[], "", "Fork this session", "session"),
    cmd("resume", &[], "", "Emit session.resumed", "session"),
    cmd("archive", &[], "", "Archive this session", "session"),
    cmd("export", &[], "", "Export the event log", "session"),
    cmd(
        "timeline",
        &["events"],
        "",
        "Show recent canonical events",
        "session",
    ),
    cmd("usage", &[], "", "Show recorded token usage", "session"),
    cmd("memory", &["mem"], "", "List stored memories", "memory"),
    cmd(
        "remember",
        &[],
        "<key> <value>",
        "Store a workspace memory",
        "memory",
    ),
    cmd(
        "recall",
        &[],
        "[key]",
        "Read a memory, or list them",
        "memory",
    ),
    cmd(
        "forget",
        &[],
        "<key>",
        "Delete a workspace memory",
        "memory",
    ),
    cmd(
        "distill",
        &["flush"],
        "",
        "Extract memories from this session",
        "memory",
    ),
    cmd(
        "plugins",
        &["plugin"],
        "",
        "List installed plugins",
        "plugins",
    ),
    cmd(
        "marketplace",
        &["market"],
        "",
        "List marketplace plugins",
        "plugins",
    ),
    cmd(
        "install",
        &[],
        "<name>",
        "Install a marketplace plugin",
        "plugins",
    ),
    cmd(
        "uninstall",
        &["remove"],
        "<name>",
        "Remove an installed plugin",
        "plugins",
    ),
    cmd("skills", &[], "", "List workspace skills", "plugins"),
    cmd("mcp", &["mcps"], "", "Show BLORA_MCP_COMMAND", "plugins"),
    cmd(
        "agents",
        &["subagents"],
        "[all]",
        "Open active or all subagents for this session",
        "work",
    ),
    cmd(
        "steer-agent",
        &["steer-subagent"],
        "<id> <message>",
        "Queue a message for a running subagent",
        "work",
    ),
    cmd(
        "cancel-agent",
        &["stop-agent"],
        "<id>",
        "Cancel one subagent without stopping the parent",
        "work",
    ),
    cmd(
        "resume-agent",
        &["resume-subagent"],
        "<id> <prompt>",
        "Resume a finished subagent in its child session (Agent mode)",
        "work",
    ),
    cmd("git", &[], "", "Show git status and branch", "git"),
    cmd("diff", &[], "", "Show git diff --stat", "git"),
    cmd("log", &[], "", "Show recent git log", "git"),
    cmd("files", &["ls"], "", "List workspace files", "git"),
    cmd("read", &[], "<path>", "Read a workspace file", "git"),
    cmd("artifacts", &[], "", "List session artifacts", "session"),
    cmd("goals", &[], "", "List session goals", "session"),
    cmd("workflows", &[], "", "List session workflows", "session"),
    cmd("teams", &[], "", "List workspace teams", "session"),
    cmd(
        "processes",
        &["procs"],
        "",
        "List tracked background processes",
        "work",
    ),
    cmd("pwd", &[], "", "Show workspace path", "session"),
    cmd(
        "doctor",
        &[],
        "",
        "Show runtime environment flags",
        "system",
    ),
    cmd("hooks", &[], "", "Show BLORA_HOOKS_DIR", "plugins"),
    cmd(
        "init",
        &[],
        "",
        "Write .blora/rules.md if missing",
        "system",
    ),
    cmd("users", &[], "", "List gateway users", "system"),
    cmd("web", &[], "", "Show how to open the Web UI", "system"),
    cmd("reload", &[], "", "Reload the session list", "session"),
    cmd("next", &[], "", "Switch to the next session", "session"),
    cmd("prev", &[], "", "Switch to the previous session", "session"),
    cmd("quit", &["q", "exit"], "", "Leave the TUI", "system"),
];

pub const MAX_VISIBLE: usize = 10;

const GROUPS: &[&str] = &[
    "session", "run", "work", "memory", "plugins", "git", "system",
];

#[must_use]
pub fn is_open(input: &str) -> bool {
    input.starts_with('/') && !input.contains(' ')
}

#[must_use]
pub fn needs_args(cmd: &SlashCommand) -> bool {
    cmd.hint.starts_with('<')
}

#[must_use]
pub fn command_token(input: &str) -> Option<&str> {
    let rest = input.strip_prefix('/')?;
    Some(rest.split_whitespace().next().unwrap_or(""))
}

#[must_use]
pub fn matches(input: &str) -> Vec<&'static SlashCommand> {
    let Some(token) = command_token(input) else {
        return Vec::new();
    };
    let token = token.to_ascii_lowercase();
    if token.is_empty() {
        return COMMANDS.iter().collect();
    }
    let mut out: Vec<(&SlashCommand, u8)> = COMMANDS
        .iter()
        .filter_map(|cmd| rank(cmd, &token).map(|score| (cmd, score)))
        .collect();
    out.sort_by_key(|(cmd, score)| (*score, cmd.name.len(), cmd.name));
    out.into_iter().map(|(cmd, _)| cmd).collect()
}

fn rank(cmd: &SlashCommand, token: &str) -> Option<u8> {
    std::iter::once(cmd.name)
        .chain(cmd.aliases.iter().copied())
        .filter_map(|name| rank_name(name, token))
        .min()
}

fn rank_name(name: &str, token: &str) -> Option<u8> {
    if name == token {
        return Some(0);
    }
    if name.starts_with(token) {
        return Some(1);
    }
    if name.contains(token) {
        return Some(2);
    }
    if subsequence(name, token) {
        return Some(3);
    }
    None
}

fn subsequence(name: &str, token: &str) -> bool {
    let mut chars = name.chars();
    token.chars().all(|needle| chars.any(|ch| ch == needle))
}

#[must_use]
pub fn resolve(name: &str) -> Option<&'static SlashCommand> {
    let name = name.trim().trim_start_matches('/').to_ascii_lowercase();
    COMMANDS
        .iter()
        .find(|cmd| cmd.name == name || cmd.aliases.iter().any(|alias| *alias == name))
}

#[must_use]
pub fn complete(cmd: &SlashCommand) -> String {
    if cmd.hint.is_empty() {
        format!("/{}", cmd.name)
    } else {
        format!("/{} ", cmd.name)
    }
}

#[must_use]
pub fn help_text(filter: &str) -> String {
    let filter = filter.trim().to_ascii_lowercase();
    let mut lines = Vec::new();
    for group in GROUPS {
        let rows: Vec<_> = COMMANDS
            .iter()
            .filter(|cmd| cmd.group == *group)
            .filter(|cmd| {
                filter.is_empty()
                    || cmd.name.contains(&filter)
                    || cmd.about.to_ascii_lowercase().contains(&filter)
                    || cmd.aliases.iter().any(|alias| alias.contains(&filter))
            })
            .collect();
        if rows.is_empty() {
            continue;
        }
        lines.push(format!("[{group}]"));
        for cmd in rows {
            let alias = if cmd.aliases.is_empty() {
                String::new()
            } else {
                format!(" ({})", cmd.aliases.join(", "))
            };
            let hint = if cmd.hint.is_empty() {
                String::new()
            } else {
                format!(" {}", cmd.hint)
            };
            lines.push(format!("  /{}{hint}{alias}  {}", cmd.name, cmd.about));
        }
    }
    if lines.is_empty() {
        format!("no commands matching {filter}")
    } else {
        lines.join("\n")
    }
}

#[must_use]
pub fn keymap_text() -> String {
    [
        "Enter          发送消息，或执行选中的斜杠命令",
        "Tab            补全选中的斜杠命令",
        "Shift+Tab      自动模式 → 允许编辑 → 默认确认 → 计划（只读） → 全自动 → 自动模式",
        "↑ / ↓          在命令菜单中移动（输入 / 后打开）",
        "Ctrl+P         打开命令菜单",
        "Esc            关闭命令菜单、面板或弹窗",
        "Backspace      删除输入",
        "[ / Left       输入框为空时切换到上一个会话",
        "] / Right      输入框为空时切换到下一个会话",
        "PageUp/Down    滚动对话记录",
        "Home / End     跳到对话顶部 / 底部",
        "y / n          输入框为空时快速允许 / 拒绝审批",
        "Ctrl+N         新建会话",
        "Ctrl+C         取消当前任务或退出",
        "右侧编辑器     Ctrl+F 查找 · Ctrl+H 替换 · Alt+G 跳行 · Ctrl+S 保存",
        "右侧编辑器     Ctrl+C/X/V 复制剪切粘贴 · Ctrl+PgUp/Dn 切换文件 · Alt+W 关闭",
    ]
    .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suggestion_selection_clamps_navigation_and_pointer_indices() {
        assert_eq!(clamp_selection(4, 0), 0);
        assert_eq!(clamp_selection(4, 3), 2);
        assert_eq!(move_selection(0, KeyCode::Up, 3), 0);
        assert_eq!(move_selection(2, KeyCode::Down, 3), 2);
        assert_eq!(move_selection(8, KeyCode::Down, 0), 0);
        assert_eq!(move_selection_from_scroll(1, true, 3), 0);
        assert_eq!(move_selection_from_scroll(1, false, 3), 2);
        assert_eq!(move_selection_from_scroll(4, false, 0), 0);
        assert_eq!(selection_from_pointer(7, 3), 2);
        assert_eq!(selection_from_pointer(7, 0), 0);
        let mut selected = 1;
        select_pointer(&mut selected, 7, 3);
        assert_eq!(selected, 2);
        scroll_selection(&mut selected, true, 3);
        assert_eq!(selected, 1);
        scroll_selection(&mut selected, false, 0);
        assert_eq!(selected, 0);
        let commands = [&COMMANDS[0]];
        assert_eq!(selected_command(&commands, 0), Some(&COMMANDS[0]));
        assert_eq!(selected_command(&commands, 1), None);
    }

    #[test]
    fn dismiss_clears_slash_input_preview_and_selection_only_for_escape() {
        let mut input = "/help".to_owned();
        let mut preview = Some("pasted".to_owned());
        let mut selected = 3;
        assert_eq!(dismiss_action(&input, false), DismissAction::Ignore);
        assert_eq!(dismiss_action("ordinary", true), DismissAction::Ignore);
        assert!(apply_dismiss(
            dismiss_action(&input, true),
            &mut input,
            &mut preview,
            &mut selected,
        ));
        assert!(input.is_empty());
        assert!(preview.is_none());
        assert_eq!(selected, 0);
    }

    #[test]
    fn opening_requires_control_p_without_modal_and_empty_input() {
        assert!(open_action("", true, false));
        assert!(!open_action("", false, false));
        assert!(!open_action("", true, true));
        assert!(!open_action("draft", true, false));

        let mut input = String::new();
        let mut selected = 4;
        open(&mut input, &mut selected);
        assert_eq!(input, "/");
        assert_eq!(selected, 0);
    }

    #[test]
    fn navigation_only_claims_vertical_keys_while_suggestions_are_open() {
        assert_eq!(
            navigation_action("/", 0, KeyCode::Down, 3),
            NavigationAction::Select(1)
        );
        assert_eq!(
            navigation_action("draft", 0, KeyCode::Down, 3),
            NavigationAction::Ignore
        );
        assert_eq!(
            navigation_action("/", 0, KeyCode::Enter, 3),
            NavigationAction::Ignore
        );
    }

    #[test]
    fn selection_sync_resets_on_token_change_then_clamps_to_results() {
        let mut previous = "help".to_owned();
        let mut selected = 2;
        synchronize_selection(&mut previous, &mut selected, "/help", 3);
        assert_eq!(selected, 2);
        synchronize_selection(&mut previous, &mut selected, "/run", 2);
        assert_eq!(previous, "run");
        assert_eq!(selected, 0);
        selected = 4;
        synchronize_selection(&mut previous, &mut selected, "/run", 2);
        assert_eq!(selected, 1);
        synchronize_selection(&mut previous, &mut selected, "draft", 0);
        assert_eq!(previous, "");
        assert_eq!(selected, 0);
    }

    #[test]
    fn keyboard_dispatch_commits_navigation_and_tab_completion_atomically() {
        let commands = [&COMMANDS[0]];
        let mut input = "/he".to_owned();
        let mut selected = 4;
        assert!(dispatch_keyboard(
            KeyboardInput {
                input: &mut input,
                selected: &mut selected,
            },
            &commands,
            KeyCode::Down,
        ));
        assert_eq!(selected, 0);
        assert!(dispatch_keyboard(
            KeyboardInput {
                input: &mut input,
                selected: &mut selected,
            },
            &commands,
            KeyCode::Tab,
        ));
        assert_eq!(input, "/help ");
        assert_eq!(selected, 0);

        input = "draft".to_owned();
        assert!(!dispatch_keyboard(
            KeyboardInput {
                input: &mut input,
                selected: &mut selected,
            },
            &commands,
            KeyCode::Down,
        ));
        assert!(!dispatch_keyboard(
            KeyboardInput {
                input: &mut input,
                selected: &mut selected,
            },
            &commands,
            KeyCode::Tab,
        ));
        assert_eq!(input, "draft");
    }

    #[test]
    fn completion_action_preserves_tab_and_enter_semantics() {
        let help = [&COMMANDS[0]];
        assert!(matches!(
            completion_action("/he", &help, 0, true),
            CompletionAction::Complete(command) if command.name == "help"
        ));
        assert!(matches!(
            completion_action("/he", &help, 0, false),
            CompletionAction::Execute(command) if command == "/help"
        ));

        let read = COMMANDS
            .iter()
            .find(|command| command.name == "read")
            .unwrap();
        assert!(matches!(
            completion_action("/rea", &[read], 0, false),
            CompletionAction::Complete(command) if command.name == "read"
        ));
        assert!(matches!(
            completion_action("plain text", &help, 0, false),
            CompletionAction::Ignore
        ));
    }

    #[test]
    fn submit_commits_execute_and_completion_input_state() {
        let quit = COMMANDS
            .iter()
            .find(|command| command.name == "quit")
            .unwrap();
        let read = COMMANDS
            .iter()
            .find(|command| command.name == "read")
            .unwrap();
        let mut input = "/qu".to_owned();
        let mut selected = 0;
        assert_eq!(
            submit(&mut input, &[quit], &mut selected),
            SubmitAction::Execute("/quit".to_owned())
        );
        assert!(input.is_empty());
        assert_eq!(selected, 0);

        input = "/rea".to_owned();
        selected = 0;
        assert_eq!(
            submit(&mut input, &[read], &mut selected),
            SubmitAction::ContinueAfterCompletion
        );
        assert_eq!(input, "/read ");
        assert_eq!(selected, 0);

        input = "plain".to_owned();
        assert_eq!(
            submit(&mut input, &[quit], &mut selected),
            SubmitAction::Ignore
        );
        assert_eq!(input, "plain");
    }

    #[test]
    fn pointer_action_preserves_argument_and_session_gates() {
        let quit = COMMANDS
            .iter()
            .find(|command| command.name == "quit")
            .unwrap();
        let read = COMMANDS
            .iter()
            .find(|command| command.name == "read")
            .unwrap();
        assert!(matches!(
            pointer_action(&[read], 0, false),
            PointerAction::Complete(command) if command.name == "read"
        ));
        assert_eq!(pointer_action(&[quit], 0, false), PointerAction::Ignore);
        assert_eq!(
            pointer_action(&[quit], 0, true),
            PointerAction::Execute("/quit".to_owned())
        );
        assert_eq!(pointer_action(&[quit], 1, true), PointerAction::Ignore);
    }

    #[test]
    fn pointer_dispatch_commits_selection_and_input_for_each_action() {
        let quit = COMMANDS
            .iter()
            .find(|command| command.name == "quit")
            .unwrap();
        let read = COMMANDS
            .iter()
            .find(|command| command.name == "read")
            .unwrap();
        let mut input = "/re".to_owned();
        let mut selected = 7;
        assert!(matches!(
            dispatch_pointer(
                PointerInput { input: &mut input, selected: &mut selected },
                &[read], 0, false,
            ),
            PointerAction::Complete(command) if command.name == "read"
        ));
        assert_eq!(input, "/read ");
        assert_eq!(selected, 0);

        input = "/q".to_owned();
        selected = 7;
        assert_eq!(
            dispatch_pointer(
                PointerInput {
                    input: &mut input,
                    selected: &mut selected
                },
                &[quit],
                0,
                true,
            ),
            PointerAction::Execute("/quit".to_owned())
        );
        assert!(input.is_empty());
        assert_eq!(selected, 0);
    }

    #[test]
    fn bare_slash_keeps_catalog_order() {
        let found = matches("/");
        assert_eq!(found.len(), COMMANDS.len());
        assert_eq!(found[0].name, "help");
        assert_eq!(found.last().map(|cmd| cmd.name), Some("quit"));
    }

    #[test]
    fn theme_command_is_catalogued() {
        assert_eq!(resolve("theme").map(|cmd| cmd.name), Some("theme"));
        assert_eq!(resolve("appearance").map(|cmd| cmd.name), Some("theme"));
        assert!(matches("/th").iter().any(|cmd| cmd.name == "theme"));
    }

    #[test]
    fn team_board_command_is_discoverable() {
        assert_eq!(resolve("teams").map(|cmd| cmd.name), Some("team-board"));
        assert!(matches("/team").iter().any(|cmd| cmd.name == "team-board"));
        assert!(help_text("team-board").contains("查看或操作当前会话的团队任务"));
    }

    #[test]
    fn prefix_filters_and_ranks_exact() {
        let found = matches("/co");
        let names: Vec<_> = found.iter().map(|cmd| cmd.name).collect();
        assert!(names.contains(&"compact"));
        assert!(names.contains(&"copy"));
        assert!(names.contains(&"context"));
        let exact = matches("/yes");
        assert_eq!(exact[0].name, "yes");
    }

    #[test]
    fn fuzzy_subsequence_matches() {
        let found = matches("/cpt");
        assert!(found.iter().any(|cmd| cmd.name == "compact"));
        let found = matches("/gto");
        assert_eq!(found[0].name, "goto");
    }

    #[test]
    fn aliases_are_discoverable() {
        assert_eq!(matches("/auto")[0].name, "auto");
        assert_eq!(matches("/full-access")[0].name, "yes");
        assert!(help_text("auto").contains("自动模式"));
        assert!(
            keymap_text()
                .contains("自动模式 → 允许编辑 → 默认确认 → 计划（只读） → 全自动 → 自动模式")
        );
        let found = matches("/yolo");
        assert_eq!(found[0].name, "yes");
        let found = matches("/q");
        assert_eq!(found[0].name, "quit");
        let found = matches("/?");
        assert_eq!(found[0].name, "help");
    }

    #[test]
    fn names_are_unique() {
        let mut names: Vec<_> = COMMANDS.iter().map(|cmd| cmd.name).collect();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), COMMANDS.len());
    }

    #[test]
    fn complete_adds_space_when_hinted() {
        let task = resolve("task").unwrap();
        assert_eq!(complete(task), "/task ");
        assert!(needs_args(task));
        let quit = resolve("quit").unwrap();
        assert_eq!(complete(quit), "/quit");
        assert!(!needs_args(quit));
        let compact = resolve("compact").unwrap();
        assert!(!needs_args(compact));
        assert_eq!(complete(compact), "/compact ");
    }

    #[test]
    fn help_lists_groups_and_filters() {
        let all = help_text("");
        assert!(all.contains("[session]"));
        assert!(all.contains("/quit"));
        let git = help_text("git");
        assert!(git.contains("/diff"));
        assert!(!git.contains("/quit"));
    }

    #[test]
    fn is_open_until_args() {
        assert!(is_open("/"));
        assert!(is_open("/he"));
        assert!(!is_open("/task foo"));
        assert!(!is_open("hello"));
    }
}
