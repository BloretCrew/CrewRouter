// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Slash command execution and formatting.

use super::slash_outcome::steer_queued;
use super::slash_support::{
    env_flag, goto_session, list_session_lines, memory_panel, mutate_task, open_session,
    queue_cron, queue_loop, queue_task, recall_cmd, remember_cmd, select_session, session_status,
    write_rules,
};
use super::slash_support::{list_skills, workspace_key, workspace_preference_key};
use super::*;

pub(super) fn apply_theme(args: &str) -> SlashOutcome {
    if args.is_empty() {
        return SlashOutcome::ThemeDialog;
    }
    match theme::ThemePref::parse(args) {
        Some(pref) => SlashOutcome::Status(apply_theme_pref(pref)),
        None => SlashOutcome::Status(
            "usage: /theme [coral|indigo|graphite|mono|circuit|dusk|dark|light|auto]".to_owned(),
        ),
    }
}

pub(super) fn split_slash(input: &str) -> (&str, &str) {
    let rest = input.trim().trim_start_matches('/');
    match rest.split_once(char::is_whitespace) {
        Some((name, args)) => (name, args.trim()),
        None => (rest, ""),
    }
}

/// An explicit `/model`, `/provider`, or `/settings provider=…` selection
/// becomes the session's routing and the workspace's remembered default.
fn persist_explicit_route(
    runtime: &Runtime,
    workspace: &Path,
    session_id: &SessionId,
    model: &str,
    provider: &str,
) {
    let provider = provider.trim();
    let model = model.trim();
    if provider.is_empty() || model.is_empty() {
        return;
    }
    let _ = runtime.set_session_routing(session_id, provider, model);
    let _ =
        runtime.set_tui_workspace_default(&workspace_preference_key(workspace), provider, model);
}

pub(super) const PERMISSION_USAGE: &str = "权限模式：auto（自动模式）、acceptEdits（允许编辑）、default（默认确认）、plan（计划只读）、bypassPermissions（全自动）";

/// Explicitly selected modes take effect immediately; the UI persists the choice.
pub(super) fn permission_command(
    name: &str,
    args: &str,
    mode: &mut PermissionMode,
    default_mode: PermissionMode,
) -> Option<String> {
    let next = match name {
        "permissions" if !args.is_empty() => match PermissionMode::parse(args) {
            Some(mode) => mode,
            None => return Some(PERMISSION_USAGE.to_owned()),
        },
        "auto" | "yes" | "plan" => {
            let target = match name {
                "auto" => PermissionMode::Auto,
                "plan" => PermissionMode::Plan,
                _ => PermissionMode::Yolo,
            };
            let enable = if args.is_empty() {
                target == PermissionMode::Auto || *mode != target
            } else if let Some(enable) = settings::parse_setting_bool(args) {
                enable
            } else {
                return Some(format!("用法：/{name} [on|off]"));
            };
            if enable { target } else { default_mode }
        }
        "no" => PermissionMode::Auto,
        "permissions" => return None,
        _ => return None,
    };
    let previous = *mode;
    let entered_bypass = next == PermissionMode::Yolo && previous != PermissionMode::Yolo;
    *mode = next;
    Some(if entered_bypass {
        format!("⚠ {} · 跳过操作审批", i18n::permission_changed(next))
    } else {
        i18n::permission_changed(next)
    })
}

pub(super) fn permission_summary(mode: PermissionMode) -> String {
    format!(
        "permission={mode} ({}) · {}\n{PERMISSION_USAGE}\nShift+Tab: 自动模式 → 允许编辑 → 默认确认 → 计划（只读） → 全自动 → 自动模式\n{}",
        i18n::permission_name(mode),
        view::permission_description(mode),
        i18n::auto_migration_hint()
    )
}

pub(super) struct SlashContext<'a> {
    pub runtime: &'a Runtime,
    pub approval_backend: &'a dyn approval_backend::ApprovalBackend,
    pub session_usage_backend: &'a dyn session_usage::SessionUsageBackend,
    pub display_preferences: &'a dyn display_preferences::DisplayPreferencesBackend,
    pub reduce_motion: &'a mut bool,
    pub message_roles: &'a mut bool,
    pub command: &'a str,
    pub session_id: &'a SessionId,
    pub permission_mode: &'a mut PermissionMode,
    pub main_permission_owner: bool,
    pub sessions: &'a mut Vec<blora_storage::SessionSummary>,
    pub index: &'a mut usize,
    pub workspace: &'a Path,
    pub cancel: &'a CancelToken,
    pub search: &'a mut Option<String>,
    pub hide_tools: &'a mut bool,
    pub model: &'a mut String,
    pub provider: &'a mut String,
}

pub(super) fn slash(context: SlashContext<'_>) -> SlashOutcome {
    let SlashContext {
        runtime,
        approval_backend,
        session_usage_backend,
        display_preferences,
        reduce_motion,
        message_roles,
        command,
        session_id,
        permission_mode,
        main_permission_owner,
        sessions,
        index,
        workspace,
        cancel,
        search,
        hide_tools,
        model,
        provider,
    } = context;
    let (raw, args) = split_slash(command);
    let Some(spec) = slash::resolve(raw) else {
        return SlashOutcome::Status(format!("unknown command /{raw}  try /help"));
    };
    let previous_permission = *permission_mode;
    let mut permission_persistence_error = None;
    let right_session_default = *permission_mode;
    let default_mode = if main_permission_owner {
        match display_preferences.permission_mode() {
            Ok(Some(mode)) => mode,
            Ok(None) => PermissionMode::Auto,
            Err(_) => PermissionMode::Auto,
        }
    } else {
        right_session_default
    };
    let default_mode = if spec.name == "yes" && !args.is_empty() {
        PermissionMode::Auto
    } else {
        default_mode
    };
    if let Some(status) = permission_command(spec.name, args, permission_mode, default_mode) {
        if main_permission_owner && *permission_mode != previous_permission {
            if let Err(error) = display_preferences.set_permission_mode(*permission_mode) {
                permission_persistence_error = Some(error);
            }
        }
        if let Some(error) = permission_persistence_error {
            return SlashOutcome::Status(format!("权限模式已切换，但保存失败：{error}"));
        }
        return SlashOutcome::Status(status);
    }
    match spec.name {
        "help" => panel("help", slash::help_text(args)),
        "login" => SlashOutcome::Login,
        "onboarding" => SlashOutcome::Onboarding,
        "logout" => SlashOutcome::LoggedOut(
            runtime
                .clear_passport_users()
                .map(|count| format!("已退出 Passport（清除 {count} 个本地用户）"))
                .unwrap_or_else(|err| err.to_string()),
        ),
        "keymap" => panel("keymap", slash::keymap_text()),
        "theme" => apply_theme(args),
        "connect" => SlashOutcome::ConnectDialog,
        "settings" if args.is_empty() => SlashOutcome::SettingsDialog,
        "settings" => {
            let outcome = apply_settings(
                display_preferences,
                reduce_motion,
                message_roles,
                args,
                permission_mode,
                hide_tools,
                model,
                provider,
            );
            if main_permission_owner && *permission_mode != previous_permission {
                if let Err(error) = display_preferences.set_permission_mode(*permission_mode) {
                    permission_persistence_error = Some(error);
                }
            }
            if let Some(error) = permission_persistence_error {
                return SlashOutcome::Status(format!("权限模式已切换，但保存失败：{error}"));
            }
            persist_explicit_route(runtime, workspace, session_id, model, provider);
            outcome
        }
        "new" => open_session(runtime, workspace, sessions, index, Mode::Code, "tui"),
        "sessions" => SlashOutcome::SessionPicker,
        "goto" => goto_session(sessions, index, args),
        "status" => SlashOutcome::Status(format!(
            "permission={permission_mode} · {}",
            session_status(runtime, session_id)
        )),
        "id" => SlashOutcome::Status(session_id.to_string()),
        "context" => SlashOutcome::Status(
            runtime
                .show_session(session_id)
                .map(|projection| {
                    format!(
                        "seq={}  in={}  out={}  ws={}",
                        projection.last_sequence,
                        projection.input_tokens,
                        projection.output_tokens,
                        projection
                            .session
                            .as_ref()
                            .map(|session| session.workspace_path.as_str())
                            .unwrap_or("-")
                    )
                })
                .unwrap_or_else(|err| err.to_string()),
        ),
        "compact" => SlashOutcome::Status(
            runtime
                .compact(session_id)
                .map(|_| {
                    if args.is_empty() {
                        "compacted".to_owned()
                    } else {
                        format!("compacted ({args})")
                    }
                })
                .unwrap_or_else(|err| err.to_string()),
        ),
        "checkpoint" => SlashOutcome::Status(
            runtime
                .checkpoint(session_id, None, Some("manual"))
                .map(|()| "checkpointed".to_owned())
                .unwrap_or_else(|err| err.to_string()),
        ),
        "search" => {
            if args.is_empty() {
                *search = None;
                SlashOutcome::Status("search cleared".to_owned())
            } else {
                *search = Some(args.to_owned());
                SlashOutcome::Status(format!("search {args}"))
            }
        }
        "find" => {
            if args.is_empty() {
                SlashOutcome::Status("usage: /find <query>".to_owned())
            } else {
                match runtime.search_sessions(args) {
                    Ok(rows) if rows.is_empty() => {
                        SlashOutcome::Status(format!("no sessions matching {args}"))
                    }
                    Ok(rows) => panel("find", list_session_lines(&rows)),
                    Err(err) => SlashOutcome::Status(err.to_string()),
                }
            }
        }
        "clear" => {
            *search = None;
            SlashOutcome::Status("search cleared".to_owned())
        }
        "tools" => {
            *hide_tools = !*hide_tools;
            SlashOutcome::Status(format!("hide-tools={hide_tools}"))
        }
        "reasoning" => {
            let shown = view::toggle_reasoning();
            SlashOutcome::Status(if shown {
                crate::i18n::tr("reasoning.shown", "已展开思考过程")
            } else {
                crate::i18n::tr("reasoning.hidden", "已折叠思考过程")
            })
        }
        "copy" => SlashOutcome::Status(copy_last_assistant(runtime, session_id)),
        "cancel" => {
            cancel.cancel();
            SlashOutcome::Status("cancel requested".to_owned())
        }
        "queue" => {
            let result = (|| -> std::result::Result<String, String> {
                let command = crate::inbox::parse(args)?;
                if !command.action.is_empty()
                    && !runtime
                        .update_input(session_id, command.id, command.action, command.text)
                        .map_err(|e| e.to_string())?
                {
                    return Err("该消息已处理或不可修改".into());
                }
                let items = runtime
                    .pending_inputs(session_id)
                    .map_err(|e| e.to_string())?;
                let paused = runtime
                    .inbox_paused(session_id)
                    .map_err(|e| e.to_string())?;
                Ok(crate::inbox::render(
                    &serde_json::json!({"inputs":items,"paused":paused}),
                ))
            })();
            match result {
                Ok(body) => panel("queue", body),
                Err(e) => SlashOutcome::Status(e),
            }
        }
        "steer" => {
            if args.is_empty() {
                SlashOutcome::Status("usage: /steer <message>".to_owned())
            } else {
                SlashOutcome::Status(
                    runtime
                        .queue_steer(session_id, args)
                        .map(|()| {
                            steer_queued(
                                runtime
                                    .show_session(session_id)
                                    .map(|p| p.harness)
                                    .unwrap_or_default(),
                            )
                        })
                        .unwrap_or_else(|err| err.to_string()),
                )
            }
        }
        "permissions" | "web-access" => {
            let permissions = spec.name == "permissions";
            let result = runtime
                .web_access_status(session_id)
                .map_err(|error| error.to_string())
                .and_then(|status| {
                    crate::web_access::run(
                        "本地 Runtime",
                        if permissions { "" } else { args },
                        status,
                        |body| {
                            runtime
                                .set_web_access(session_id, body)
                                .map_err(|error| error.to_string())
                        },
                    )
                })
                .unwrap_or_else(|error| error);
            if permissions {
                panel(
                    spec.name,
                    format!(
                        "{}\nexec={}  pty={}  worktree={}\n{result}",
                        permission_summary(*permission_mode),
                        env_flag("BLORA_EXEC", "local"),
                        env_flag("BLORA_PTY", "0"),
                        env_flag("BLORA_WORKTREE", "0"),
                    ),
                )
            } else {
                panel(spec.name, result)
            }
        }
        "approvals" => match approval_backend.pending_approvals(session_id.as_str()) {
            Ok(rows) if rows.is_empty() => SlashOutcome::Status("no pending approvals".to_owned()),
            Ok(rows) => panel(
                "approvals",
                rows.into_iter()
                    .map(|row| format!("{}  {}", row.id, row.summary))
                    .collect::<Vec<_>>()
                    .join("\n"),
            ),
            Err(err) => SlashOutcome::Status(err.to_string()),
        },
        "model" => {
            if args.is_empty() {
                SlashOutcome::ProviderDialog
            } else {
                *model = args.to_owned();
                persist_explicit_route(runtime, workspace, session_id, model, provider);
                SlashOutcome::Status(format!(
                    "{}: {}",
                    i18n::tr("harness.native_settings", "Blora 原生设置"),
                    model
                ))
            }
        }
        "provider" => {
            if args.is_empty() {
                SlashOutcome::ProviderDialog
            } else {
                *provider = args.to_owned();
                persist_explicit_route(runtime, workspace, session_id, model, provider);
                SlashOutcome::Status(format!(
                    "{}: provider={}",
                    i18n::tr("harness.native_settings", "Blora 原生设置"),
                    provider
                ))
            }
        }
        "mode" => {
            if args.is_empty() {
                SlashOutcome::Status(
                    runtime
                        .show_session(session_id)
                        .ok()
                        .and_then(|projection| projection.session)
                        .map(|session| session.mode.as_str().to_owned())
                        .unwrap_or_else(|| "unknown".to_owned()),
                )
            } else {
                match Mode::parse(args) {
                    Ok(mode) => {
                        open_session(runtime, workspace, sessions, index, mode, mode.as_str())
                    }
                    Err(err) => SlashOutcome::Status(err.to_string()),
                }
            }
        }
        "code" => open_session(runtime, workspace, sessions, index, Mode::Code, "code"),
        "work" => open_session(runtime, workspace, sessions, index, Mode::Work, "work"),
        "agent" => open_session(runtime, workspace, sessions, index, Mode::Agent, "agent"),
        "imagine" => open_session(
            runtime,
            workspace,
            sessions,
            index,
            Mode::Imagine,
            "imagine",
        ),
        "exec" => SlashOutcome::Status(env_flag("BLORA_EXEC", "local")),
        "worktree" => SlashOutcome::Status(format!(
            "BLORA_WORKTREE={}",
            env_flag("BLORA_WORKTREE", "0")
        )),
        "tasks" => match runtime.list_tasks(Some(session_id)) {
            Ok(tasks) if tasks.is_empty() => SlashOutcome::Status("no tasks".to_owned()),
            Ok(tasks) => panel(
                "tasks",
                tasks
                    .into_iter()
                    .map(|task| format!("{}  {}  {}", task.id, task.status.as_str(), task.title))
                    .collect::<Vec<_>>()
                    .join("\n"),
            ),
            Err(err) => SlashOutcome::Status(err.to_string()),
        },
        "task" => queue_task(runtime, session_id, permission_mode, args, None, None),
        "cron" => queue_cron(runtime, session_id, permission_mode, args),
        "loop" => queue_loop(runtime, session_id, permission_mode, args),
        "pause" => mutate_task(args, |id| runtime.pause_task(id).map(|()| "paused")),
        "unpause" => mutate_task(args, |id| runtime.resume_task(id).map(|()| "resumed")),
        "cancel-task" => mutate_task(args, |id| runtime.cancel_task(id).map(|()| "cancelled")),
        "pump" => SlashOutcome::Status(
            runtime
                .pump()
                .map(|ids| {
                    if ids.is_empty() {
                        "no due tasks".to_owned()
                    } else {
                        format!("pumped {}", ids.len())
                    }
                })
                .unwrap_or_else(|err| err.to_string()),
        ),
        "fork" => match runtime.fork_session(session_id) {
            Ok(id) => {
                select_session(runtime, sessions, index, &id);
                SlashOutcome::Status(format!("forked {id}"))
            }
            Err(err) => SlashOutcome::Status(err.to_string()),
        },
        "resume" => SlashOutcome::Status(
            runtime
                .resume_session(session_id)
                .map(|()| "resumed".to_owned())
                .unwrap_or_else(|err| err.to_string()),
        ),
        "archive" => SlashOutcome::Status(
            runtime
                .archive_session(session_id)
                .map(|()| "archived".to_owned())
                .unwrap_or_else(|err| err.to_string()),
        ),
        "export" => SlashOutcome::Status(
            runtime
                .export_session(session_id)
                .map(|value| {
                    format!(
                        "exported {} events",
                        value.as_array().map(Vec::len).unwrap_or(0)
                    )
                })
                .unwrap_or_else(|err| err.to_string()),
        ),
        "timeline" => match runtime.events(session_id) {
            Ok(events) if events.is_empty() => SlashOutcome::Status("no events".to_owned()),
            Ok(events) => panel(
                "timeline",
                events
                    .iter()
                    .rev()
                    .take(24)
                    .map(|event| format!("{}  {}", event.sequence, event.event_type))
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<Vec<_>>()
                    .join("\n"),
            ),
            Err(err) => SlashOutcome::Status(err.to_string()),
        },
        "usage" => SlashOutcome::Status(
            session_usage::format_session_usage(session_usage_backend, session_id)
                .unwrap_or_else(|err| err),
        ),
        "memory" => memory_panel(runtime, workspace),
        "remember" => remember_cmd(runtime, workspace, args),
        "recall" => recall_cmd(runtime, workspace, args),
        "forget" => {
            if args.is_empty() {
                SlashOutcome::Status("usage: /forget <key>".to_owned())
            } else {
                match runtime.forget(&workspace_key(workspace), args) {
                    Ok(true) => SlashOutcome::Status(format!("forgot {args}")),
                    Ok(false) => SlashOutcome::Status(format!("no memory {args}")),
                    Err(err) => SlashOutcome::Status(err.to_string()),
                }
            }
        }
        "distill" => SlashOutcome::Status(
            runtime
                .distill_memories(session_id)
                .map(|count| format!("stored {count} memories"))
                .unwrap_or_else(|err| err.to_string()),
        ),
        "plugins" => {
            let plugins = runtime.list_plugins(workspace);
            if plugins.is_empty() {
                SlashOutcome::Status("no plugins installed".to_owned())
            } else {
                panel(
                    "plugins",
                    plugins
                        .into_iter()
                        .map(|plugin| format!("{}  {}", plugin.name, plugin.description))
                        .collect::<Vec<_>>()
                        .join("\n"),
                )
            }
        }
        "marketplace" => match blora_runtime::load_index() {
            Ok(market) if market.plugins.is_empty() => {
                SlashOutcome::Status("marketplace is empty".to_owned())
            }
            Ok(market) => panel(
                "marketplace",
                market
                    .plugins
                    .into_iter()
                    .map(|plugin| format!("{}  {}", plugin.name, plugin.description))
                    .collect::<Vec<_>>()
                    .join("\n"),
            ),
            Err(err) => SlashOutcome::Status(err.to_string()),
        },
        "install" => {
            if args.is_empty() {
                SlashOutcome::Status("usage: /install <name>".to_owned())
            } else {
                SlashOutcome::Status(
                    blora_runtime::install_plugin(workspace, args)
                        .map(|path| format!("installed {}", path.display()))
                        .unwrap_or_else(|err| err.to_string()),
                )
            }
        }
        "uninstall" => {
            if args.is_empty() {
                SlashOutcome::Status("usage: /uninstall <name>".to_owned())
            } else {
                SlashOutcome::Status(
                    blora_runtime::uninstall_plugin(workspace, args)
                        .map(|()| format!("removed {args}"))
                        .unwrap_or_else(|err| err.to_string()),
                )
            }
        }
        "skills" => panel("skills", list_skills(workspace)),
        "mcp" => match blora_runtime::McpManager::load(workspace) {
            Some(manager) => {
                let servers = manager.server_names();
                if servers.is_empty() {
                    SlashOutcome::Status("no MCP servers configured".to_owned())
                } else {
                    panel("mcp", servers.join("\n"))
                }
            }
            None => SlashOutcome::Status("no MCP servers configured".to_owned()),
        },
        "goals" => match runtime.list_goals(session_id) {
            Ok(rows) if rows.is_empty() => SlashOutcome::Status("no goals".to_owned()),
            Ok(rows) => panel(
                "goals",
                rows.into_iter()
                    .map(|row| {
                        format!(
                            "{}  {}  {}%  {}",
                            row.id, row.status, row.progress, row.title
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n"),
            ),
            Err(err) => SlashOutcome::Status(err.to_string()),
        },
        "workflows" => match runtime.list_workflows(session_id) {
            Ok(rows) if rows.is_empty() => SlashOutcome::Status("no workflows".to_owned()),
            Ok(rows) => panel(
                "workflows",
                rows.into_iter()
                    .map(|row| format!("{}  {}  {}", row.id, row.status, row.name))
                    .collect::<Vec<_>>()
                    .join("\n"),
            ),
            Err(err) => SlashOutcome::Status(err.to_string()),
        },
        "teams" => match runtime.list_teams(&workspace.to_string_lossy()) {
            Ok(rows) if rows.is_empty() => SlashOutcome::Status("no teams".to_owned()),
            Ok(rows) => panel(
                "teams",
                rows.into_iter()
                    .map(|row| format!("{}  {}", row.id, row.name))
                    .collect::<Vec<_>>()
                    .join("\n"),
            ),
            Err(err) => SlashOutcome::Status(err.to_string()),
        },
        "processes" => {
            let infos = blora_exec::process_infos();
            if infos.is_empty() {
                SlashOutcome::Status("no tracked processes".to_owned())
            } else {
                panel(
                    "processes",
                    infos
                        .into_iter()
                        .map(|process| {
                            format!(
                                "{}  pid {}  {}  {}",
                                process.id, process.pid, process.status, process.command
                            )
                        })
                        .collect::<Vec<_>>()
                        .join("\n"),
                )
            }
        }
        "agents" => match args.trim() {
            "" | "active" | "running" => SlashOutcome::AgentsPanel { show_all: false },
            "all" => SlashOutcome::AgentsPanel { show_all: true },
            _ => SlashOutcome::Status("usage: /agents [all]".to_owned()),
        },
        "steer-agent" => {
            let Some((id, message)) = args.split_once(char::is_whitespace) else {
                return SlashOutcome::Status("usage: /steer-agent <id> <message>".to_owned());
            };
            match AgentId::parse(id.trim()) {
                Ok(id) => SlashOutcome::Status(
                    runtime
                        .steer_subagent(&id, message.trim())
                        .map(|()| format!("queued for {id}"))
                        .unwrap_or_else(|err| err.to_string()),
                ),
                Err(err) => SlashOutcome::Status(err.to_string()),
            }
        }
        "resume-agent" => {
            let Some((id, prompt)) = args.split_once(char::is_whitespace) else {
                return SlashOutcome::Status("usage: /resume-agent <id> <prompt>".to_owned());
            };
            match AgentId::parse(id.trim()) {
                Ok(agent_id) => {
                    let options = RunOptions {
                        model: model.clone(),
                        provider: provider.clone(),
                        auto_approve: permission_mode.auto_approve(),
                        interactive: true,
                        can_ask: true,
                        permission: Some(*permission_mode),
                        ..RunOptions::default()
                    };
                    runtime
                        .resume_subagent(&agent_id, prompt.trim(), &options)
                        .map(|id| SlashOutcome::Status(format!("resumed subagent {id}")))
                        .unwrap_or_else(|err| SlashOutcome::Status(err.to_string()))
                }
                Err(err) => SlashOutcome::Status(err.to_string()),
            }
        }
        "cancel-agent" => {
            match AgentId::parse(args.split_whitespace().next().unwrap_or_default()) {
                Ok(id) => SlashOutcome::Status(
                    runtime
                        .cancel_subagent(&id)
                        .map(|()| format!("cancel requested for {id}"))
                        .unwrap_or_else(|err| err.to_string()),
                ),
                Err(err) => SlashOutcome::Status(err.to_string()),
            }
        }
        "git" => match runtime.workspace_info(workspace) {
            Ok(info) => panel("git", format!("{}\n{}", info.git_branch, info.git_status)),
            Err(err) => SlashOutcome::Status(err.to_string()),
        },
        "diff" => match runtime.workspace_info(workspace) {
            Ok(info) => panel("diff", info.git_diff),
            Err(err) => SlashOutcome::Status(err.to_string()),
        },
        "log" => match runtime.workspace_info(workspace) {
            Ok(info) => panel("log", info.git_log),
            Err(err) => SlashOutcome::Status(err.to_string()),
        },
        "files" => match runtime.workspace_info(workspace) {
            Ok(info) => panel("files", info.files),
            Err(err) => SlashOutcome::Status(err.to_string()),
        },
        "read" => {
            if args.is_empty() {
                SlashOutcome::Status("usage: /read <path>".to_owned())
            } else {
                match runtime.read_workspace_file(workspace, args) {
                    Ok(text) => panel(format!("read {args}"), text),
                    Err(err) => SlashOutcome::Status(err.to_string()),
                }
            }
        }
        "artifacts" => match runtime.list_artifacts(Some(session_id)) {
            Ok(rows) if rows.is_empty() => SlashOutcome::Status("no artifacts".to_owned()),
            Ok(rows) => panel(
                "artifacts",
                rows.into_iter()
                    .map(|row| format!("{}  {}", row.kind, row.id))
                    .collect::<Vec<_>>()
                    .join("\n"),
            ),
            Err(err) => SlashOutcome::Status(err.to_string()),
        },
        "pwd" => SlashOutcome::Status(workspace.display().to_string()),
        "doctor" => panel(
            "doctor",
            format!(
                "provider={} (override={})\nmodel={} (override={})\ntheme={}\nexec={}\nworktree={}\nnetwork={}\npty={}\nmcp={}\nhooks={}\npermission={permission_mode}",
                env_flag("BLORA_PROVIDER", "-"),
                if provider.is_empty() {
                    "-"
                } else {
                    provider.as_str()
                },
                env_flag("BLORA_MODEL", "-"),
                if model.is_empty() {
                    "-"
                } else {
                    model.as_str()
                },
                format!("{} {}", theme::palette().as_str(), theme::scheme().as_str()),
                env_flag("BLORA_EXEC", "local"),
                env_flag("BLORA_WORKTREE", "0"),
                env_flag("BLORA_NETWORK", "0"),
                env_flag("BLORA_PTY", "0"),
                env_flag("BLORA_MCP_COMMAND", "(unset)"),
                env_flag("BLORA_HOOKS_DIR", "(unset)"),
            ),
        ),
        "hooks" => SlashOutcome::Status(env_flag("BLORA_HOOKS_DIR", "(unset)")),
        "init" => SlashOutcome::Status(write_rules(workspace)),
        "users" => match runtime.list_users() {
            Ok(rows) if rows.is_empty() => SlashOutcome::Status("no users".to_owned()),
            Ok(rows) => panel(
                "users",
                rows.into_iter()
                    .map(|row| format!("{}  {}", row.id, row.name))
                    .collect::<Vec<_>>()
                    .join("\n"),
            ),
            Err(err) => SlashOutcome::Status(err.to_string()),
        },
        "web" => SlashOutcome::Status(
            "open with: blora --web   or   blora web --bind 127.0.0.1:8787".to_owned(),
        ),
        "reload" => {
            refresh_sessions_from(runtime, sessions, index);
            SlashOutcome::Status(format!("{} sessions", sessions.len()))
        }
        "next" => {
            if *index + 1 < sessions.len() {
                *index += 1;
            }
            SlashOutcome::Status(
                sessions
                    .get(*index)
                    .map(|session| session.id.to_string())
                    .unwrap_or_else(|| "no session".to_owned()),
            )
        }
        "prev" => {
            *index = index.saturating_sub(1);
            SlashOutcome::Status(
                sessions
                    .get(*index)
                    .map(|session| session.id.to_string())
                    .unwrap_or_else(|| "no session".to_owned()),
            )
        }
        "quit" => SlashOutcome::Quit,
        other => SlashOutcome::Status(format!("unhandled /{other}")),
    }
}
