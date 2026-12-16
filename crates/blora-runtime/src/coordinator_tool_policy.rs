// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

impl Runtime {
    pub(super) fn tool_enabled(&self, name: &str) -> bool {
        if self.config.tools.denylist.contains(name) {
            return false;
        }
        if self.host_tool(name).is_some() {
            return true;
        }
        self.builtin_tool_enabled(name)
    }

    pub(super) fn tool_enabled_for_run(&self, name: &str, options: &RunOptions) -> bool {
        self.tool_enabled(name) && options.role_tool_allowed(name)
    }

    pub(super) fn builtin_tool_enabled(&self, name: &str) -> bool {
        let features = &self.config.features;
        if self.config.web_profile_lock
            && matches!(
                name,
                "read_file"
                    | "write_file"
                    | "view_image"
                    | "list_dir"
                    | "search"
                    | "grep"
                    | "glob"
                    | "shell"
                    | "process"
                    | "notebook_edit"
                    | "lsp"
                    | "apply_patch"
                    | "git_worktree"
                    | "artifact"
                    | "remember"
                    | "recall"
                    | "forget"
                    | "skill"
                    | "skill_manage"
                    | "delegate"
                    | "subagent"
                    | "agent_message"
                    | "handoff"
                    | "execute_code"
                    | "browser"
                    | "computer"
                    | "generate_image"
                    | "edit_image"
                    | "generate_video"
                    | "text_to_speech"
                    | "vision_analyze"
                    | "read_document"
                    | "schedule"
                    | "schedule_task"
                    | "goal"
                    | "team"
                    | "team_task"
                    | "workflow"
                    | "session_search"
            )
        {
            return false;
        }
        if name == "execute_code" && !features.background_processes {
            return false;
        }
        if name == "skill" && (!features.skills || !self.config.context.include_skills) {
            return false;
        }
        if name == "skill_manage"
            && (!features.skills
                || !self.config.context.include_skills
                || matches!(self.config.home, HomeMode::Disabled))
        {
            return false;
        }
        if self.config.web_profile_lock || !self.config.tools.allows(name) {
            return false;
        }
        if name.starts_with("mcp__")
            || name.starts_with("mcp_list_")
            || name.starts_with("mcp_read_")
            || name.starts_with("mcp_get_")
        {
            return features.mcp;
        }
        if name.starts_with("plugin__") {
            return features.plugins;
        }
        match name {
            "delegate" | "subagent" | "agent_message" | "handoff" | "goal" | "team"
            | "team_task" | "workflow" | "session_search" => features.subagents,
            "schedule" | "schedule_task" => features.scheduler,
            "read_file" | "list_dir" | "search" | "grep" | "glob" | "view_image" => {
                self.config.context.git_snapshot
            }
            "remember" | "recall" | "forget" => {
                features.memory && self.config.context.include_memory
            }
            "skill" => features.skills && self.config.context.include_skills,
            "skill_manage" => {
                features.skills
                    && self.config.context.include_skills
                    && !matches!(self.config.home, HomeMode::Disabled)
            }
            "browser" | "computer" | "process" | "artifact" => features.background_processes,
            "present_ui" => features.intelligent_ui,
            "git_worktree" => features.worktree,
            _ => true,
        }
    }

    pub(super) fn host_tool_declarations(
        &self,
        options: &RunOptions,
        read_only: bool,
        plan_mode: bool,
    ) -> Vec<ToolDeclaration> {
        let registry = self
            .custom_tools
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        registry
            .declarations()
            .into_iter()
            .filter(|declaration| {
                !self.config.tools.denylist.contains(&declaration.name)
                    && options.role_tool_allowed(&declaration.name)
                    && (!read_only || registry.is_read_only(&declaration.name))
                    && (!plan_mode
                        || registry.is_read_only(&declaration.name)
                        || declaration.name == "exit_plan_mode")
            })
            .collect()
    }

    pub(super) fn prepare_tool_dispatch(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        backend: &LocalBackend,
        call: &ToolCall,
        options: &RunOptions,
        cancel: &CancelToken,
        mode: Mode,
    ) -> Result<Option<(LocalBackend, Value)>> {
        let backend = self.backend_for_permission(session_id, backend)?;
        let mut arguments: Value = match parse_tool_arguments(&call.arguments) {
            Ok(value) => value,
            Err(message) => {
                self.emit(
                    session_id,
                    Some(run_id),
                    Some(turn_id),
                    KnownPayload::ToolRequested(ToolRequested {
                        tool: call.name.clone(),
                        arguments: json!({ "raw": call.arguments }),
                        call_id: Some(call.id.clone()),
                    }),
                )?;
                self.record_tool_failure_output(session_id, run_id, turn_id, call, message)?;
                return Ok(None);
            }
        };
        if !self.tool_enabled_for_run(&call.name, options) {
            self.record_tool_failure_output(
                session_id,
                run_id,
                turn_id,
                call,
                format!("{} is not enabled for this agent", call.name),
            )?;
            return Ok(None);
        }
        if mode == Mode::Imagine && call.name != "generate_image" {
            self.record_tool_failure_output(
                session_id,
                run_id,
                turn_id,
                call,
                "Imagine 只生成图片。请调用 generate_image，参数是 prompt、aspect_ratio 和 n。不要读取文件。".to_owned(),
            )?;
            return Ok(None);
        }
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::ToolRequested(ToolRequested {
                tool: call.name.clone(),
                arguments: arguments.clone(),
                call_id: Some(call.id.clone()),
            }),
        )?;
        let read_only = self.host_tool(&call.name).map_or_else(
            || ToolRegistry::is_read_only(&call.name),
            |tool| tool.read_only(),
        );
        if backend.policy().mode() == PermissionMode::Plan
            && !read_only
            && !matches!(
                call.name.as_str(),
                "exit_plan_mode" | "ask_user" | "write_file" | "apply_patch" | "shell"
            )
        {
            self.record_tool_failure_output(
                session_id,
                run_id,
                turn_id,
                call,
                format!("{} blocked in plan mode", call.name),
            )?;
            return Ok(None);
        }
        if options.read_only && !read_only {
            self.record_tool_failure_output(
                session_id,
                run_id,
                turn_id,
                call,
                format!("{} blocked in read-only role", call.name),
            )?;
            return Ok(None);
        }
        if call.name == "agent_message" && options.permission_mode() == PermissionMode::Plan {
            self.record_tool_failure_output(
                session_id,
                run_id,
                turn_id,
                call,
                "agent_message blocked in plan mode".to_owned(),
            )?;
            return Ok(None);
        }
        if call.name == "shell"
            && arguments["cwd"]
                .as_str()
                .is_none_or(|s| s.trim().is_empty())
        {
            arguments["cwd"] = json!(
                self.show_session(session_id)?
                    .shell_cwd
                    .unwrap_or_else(|| ".".into())
            );
        }
        let before = hooks::run_in(
            self.config.hooks_dir().as_deref(),
            hooks::TOOL_BEFORE,
            &json!({
                "session_id": session_id.to_string(),
                "tool": call.name,
                "arguments": arguments,
            }),
        );
        if !before.absent {
            self.emit(
                session_id,
                Some(run_id),
                Some(turn_id),
                KnownPayload::HookCompleted(HookCompleted {
                    hook: hooks::TOOL_BEFORE.to_owned(),
                    decision: before.decision.as_str().to_owned(),
                    reason: before.reason.clone(),
                    degraded: before.degraded,
                }),
            )?;
        }
        if before.decision == HookDecision::Block {
            self.record_tool_failure_output(
                session_id,
                run_id,
                turn_id,
                call,
                format!(
                    "{} blocked by hook: {}",
                    call.name,
                    before.reason.unwrap_or_default()
                ),
            )?;
            return Ok(None);
        }
        let mut backend = backend;
        if before.decision == HookDecision::Ask {
            let summary = format!("hook requested confirmation for {}", call.name);
            let allowed = options.interactive
                && self.await_human(session_id, run_id, turn_id, &call.name, &summary, cancel)?
                && self.session_permission_mode(session_id, backend.policy().mode())?
                    == backend.policy().mode();
            if !allowed {
                self.record_tool_failure_output(
                    session_id,
                    run_id,
                    turn_id,
                    call,
                    format!("{} needs confirmation (hook ask)", call.name),
                )?;
                return Ok(None);
            }
            backend = LocalBackend::new(backend.policy().granting(&summary))
                .with_process_session(session_id)
                .with_isolation(backend.isolation())
                .with_pty_enabled(self.config.tool_services.pty_enabled);
        }
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::ToolStarted(ToolStarted {
                tool: call.name.clone(),
                call_id: Some(call.id.clone()),
            }),
        )?;
        Ok(Some((backend, arguments)))
    }
}
