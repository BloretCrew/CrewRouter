// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::auto_review::AuthorizationResult;
use super::*;
use blora_content::ToolOutcome;

fn record_review_denial(
    runtime: &Runtime,
    session_id: &SessionId,
    run_id: &RunId,
    turn_id: &TurnId,
    call: &ToolCall,
    reason: String,
) -> Result<()> {
    runtime.record_tool_failure_output(
        session_id,
        run_id,
        turn_id,
        call,
        format!("{reason} (do not retry the same action without a changed request)"),
    )
}

impl Runtime {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn dispatch_tool_with_policy(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        backend: &LocalBackend,
        call: &ToolCall,
        options: &RunOptions,
        cancel: &CancelToken,
        mode: Mode,
        mcp: Option<&crate::mcp::McpManager>,
        plugins: &[crate::plugins::PluginSpec],
        workspace: &str,
        precomputed: Option<Result<ToolOutcome>>,
        nudge: bool,
    ) -> Result<()> {
        let Some((backend, arguments)) = self.prepare_tool_dispatch(
            session_id, run_id, turn_id, backend, call, options, cancel, mode,
        )?
        else {
            return Ok(());
        };
        let paths = if let Some(path) = arguments["path"].as_str() {
            match backend.policy().action_paths(path) {
                Ok(paths) => paths,
                Err(error) => {
                    self.record_tool_failure_output(
                        session_id,
                        run_id,
                        turn_id,
                        call,
                        format!("path rejected by policy: {error}"),
                    )?;
                    return Ok(());
                }
            }
        } else {
            Vec::new()
        };
        let command = (call.name == "shell")
            .then(|| arguments["command"].as_str())
            .flatten();
        let domain = arguments["url"]
            .as_str()
            .and_then(|url| url::Url::parse(url).ok())
            .and_then(|url| url.host_str().map(str::to_owned));
        let action = blora_policy::Action {
            tool: Some(&call.name),
            command,
            paths: &paths,
            domain: domain.as_deref(),
        };
        let rule = backend.policy().action_decision(&action);
        let mcp_tool = call.name.starts_with("mcp__");
        let mcp_read_effect =
            mcp_tool && mcp.is_some_and(|manager| manager.server_tool_is_read_only(&call.name));
        let mcp_server = mcp_tool
            .then(|| mcp.and_then(|manager| manager.server_name_for_tool(&call.name)))
            .flatten();
        let mcp_config_policy = mcp.and_then(|manager| {
            if mcp_tool {
                Some(manager.tool_policy(&call.name))
            } else if call.name.starts_with("mcp_") {
                let server = arguments.get("server").and_then(Value::as_str);
                let policies = server
                    .map(|server| vec![manager.server_policy(server, None)])
                    .unwrap_or_else(|| {
                        manager
                            .server_names()
                            .iter()
                            .map(|server| manager.server_policy(server, None))
                            .collect()
                    });
                if policies.contains(&crate::mcp::McpToolPolicy::Deny) {
                    Some(crate::mcp::McpToolPolicy::Deny)
                } else if policies.contains(&crate::mcp::McpToolPolicy::Ask) {
                    Some(crate::mcp::McpToolPolicy::Ask)
                } else if !policies.is_empty()
                    && policies
                        .iter()
                        .all(|policy| *policy == crate::mcp::McpToolPolicy::Allow)
                {
                    Some(crate::mcp::McpToolPolicy::Allow)
                } else {
                    Some(crate::mcp::McpToolPolicy::Inherit)
                }
            } else {
                None
            }
        });
        let mcp_config_policy = mcp_config_policy.unwrap_or(crate::mcp::McpToolPolicy::Inherit);
        let mcp_config_allow = mcp_config_policy == crate::mcp::McpToolPolicy::Allow
            && (mcp_tool || call.name.starts_with("mcp_"));
        let mcp_rule = mcp_server.as_deref().and_then(|server| {
            let action = blora_policy::Action {
                tool: Some(server),
                ..blora_policy::Action::default()
            };
            backend.policy().action_decision(&action)
        });
        let builtin_mcp_rule = (!mcp_tool && call.name.starts_with("mcp_"))
            .then(|| {
                let action = blora_policy::Action {
                    tool: arguments.get("server").and_then(Value::as_str),
                    ..blora_policy::Action::default()
                };
                backend.policy().action_decision(&action)
            })
            .flatten();
        let project_rule_ask =
            backend.policy().project_rules().effect(&action) == Some(blora_policy::RuleEffect::Ask);
        let plan_mode = backend.policy().mode() == PermissionMode::Plan;
        if plan_mode && mcp_tool && !mcp_read_effect {
            self.record_tool_failure_output(
                session_id,
                run_id,
                turn_id,
                call,
                format!("MCP tool {} denied in plan mode", call.name),
            )?;
            return Ok(());
        }
        let baseline = match call.name.as_str() {
            "write_file" | "apply_patch" => arguments["path"]
                .as_str()
                .map(|path| backend.policy().file_write_path(path)),
            "read_file" | "view_image" => arguments["path"]
                .as_str()
                .map(|path| backend.policy().file_read_path(path)),
            "shell" => command.map(|command| backend.policy().shell_command(command)),
            "web_search" | "web_fetch" => Some(
                backend.policy().web_decision(
                    self.web_ceiling(),
                    domain
                        .as_deref()
                        .and_then(|host| backend.policy().domain_decision(host)),
                ),
            ),
            _ => None,
        };
        let high_impact = (blora_policy::requires_human_confirmation_tool(&call.name, &arguments)
            && !mcp_read_effect
            && !mcp_config_allow)
            || (call.name == "web_fetch" && domain.as_deref().is_some_and(blora_policy::sensitive));
        let review_eligible = backend.policy().mode() == PermissionMode::Auto
            && call.name == "shell"
            && command.is_some_and(blora_policy::reviewable_command)
            && !arguments["background"].as_bool().unwrap_or_default()
            && !arguments["pty"].as_bool().unwrap_or_default()
            && backend.isolation() != blora_exec::Isolation::Remote
            && rule != Some(blora_policy::Decision::Deny);
        let human_confirmation_required = (backend.policy().mode() == PermissionMode::Auto
            && high_impact)
            || (plan_mode && matches!(call.name.as_str(), "write_file" | "apply_patch"))
            || (project_rule_ask && rule == Some(blora_policy::Decision::Ask))
            || (baseline == Some(blora_policy::Decision::Ask) && !review_eligible)
            || mcp_rule == Some(blora_policy::Decision::Ask)
            || mcp_config_policy == crate::mcp::McpToolPolicy::Ask
            || builtin_mcp_rule == Some(blora_policy::Decision::Ask);
        let policy_ask = (rule == Some(blora_policy::Decision::Ask) && project_rule_ask)
            || (baseline == Some(blora_policy::Decision::Ask) && !review_eligible)
            || (rule == Some(blora_policy::Decision::Ask) && !review_eligible)
            || mcp_rule == Some(blora_policy::Decision::Ask)
            || mcp_config_policy == crate::mcp::McpToolPolicy::Ask
            || builtin_mcp_rule == Some(blora_policy::Decision::Ask);
        if backend.policy().mode() == PermissionMode::Auto && policy_ask {
            self.shadow_evaluate(
                session_id, options, &call.name, &call.id, &arguments, cancel,
            );
        }
        let policy_allow = rule == Some(blora_policy::Decision::Allow)
            || mcp_rule == Some(blora_policy::Decision::Allow)
            || mcp_config_allow
            || builtin_mcp_rule == Some(blora_policy::Decision::Allow);
        if rule == Some(blora_policy::Decision::Deny) {
            self.record_tool_failure_output(
                session_id,
                run_id,
                turn_id,
                call,
                format!("{} denied by permission rule", call.name),
            )?;
            return Ok(());
        }
        if mcp_rule == Some(blora_policy::Decision::Deny) {
            self.record_tool_failure_output(
                session_id,
                run_id,
                turn_id,
                call,
                format!(
                    "MCP server {} denied by permission rule",
                    mcp_server.as_deref().unwrap_or_default()
                ),
            )?;
            return Ok(());
        }
        if mcp_config_policy == crate::mcp::McpToolPolicy::Deny {
            self.record_tool_failure_output(
                session_id,
                run_id,
                turn_id,
                call,
                format!("MCP tool {} denied by server policy", call.name),
            )?;
            return Ok(());
        }
        if builtin_mcp_rule == Some(blora_policy::Decision::Deny) {
            self.record_tool_failure_output(
                session_id,
                run_id,
                turn_id,
                call,
                "MCP server denied by permission rule".to_owned(),
            )?;
            return Ok(());
        }
        let rule_ask_summary = format!("permission rule requires approval for {}", call.name);
        let mut auto_preapproved = false;
        let mcp_ask_summary = format!(
            "MCP server {} requires approval",
            mcp_server
                .as_deref()
                .or_else(|| arguments.get("server").and_then(Value::as_str))
                .unwrap_or("all configured servers")
        );
        if mcp_rule == Some(blora_policy::Decision::Ask)
            || mcp_config_policy == crate::mcp::McpToolPolicy::Ask
            || builtin_mcp_rule == Some(blora_policy::Decision::Ask)
        {
            let approved = options.interactive
                && self.await_human(
                    session_id,
                    run_id,
                    turn_id,
                    &call.name,
                    &mcp_ask_summary,
                    cancel,
                )?;
            if !approved {
                self.record_tool_failure_output(
                    session_id,
                    run_id,
                    turn_id,
                    call,
                    mcp_ask_summary.clone(),
                )?;
                return if options.interactive {
                    Ok(())
                } else {
                    Err(BloraError::ApprovalRequired(mcp_ask_summary))
                };
            }
            auto_preapproved = true;
        }
        if backend.policy().mode() == PermissionMode::Auto
            && high_impact
            && !review_eligible
            && rule != Some(blora_policy::Decision::Ask)
            && !auto_preapproved
        {
            let summary = format!(
                "High-impact action requires your confirmation: {}",
                call.name
            );
            auto_preapproved = match self.authorize_action(
                session_id, run_id, turn_id, call, &arguments, &summary, options, &backend, cancel,
            )? {
                AuthorizationResult::Allowed => true,
                AuthorizationResult::Denied(reason) => {
                    record_review_denial(self, session_id, run_id, turn_id, call, reason)?;
                    return Ok(());
                }
                AuthorizationResult::AwaitingApproval => false,
            };
            if !auto_preapproved {
                self.record_tool_failure_output(
                    session_id,
                    run_id,
                    turn_id,
                    call,
                    format!("approval required: {summary}"),
                )?;
                return Err(BloraError::ApprovalRequired(summary));
            }
        }
        if backend.policy().mode() == PermissionMode::Auto
            && (call.name.starts_with("plugin__")
                || (mcp_tool && !mcp_read_effect && !mcp_config_allow)
                || (call.name.starts_with("mcp_") && !policy_allow))
            && !auto_preapproved
        {
            let summary = format!(
                "High-impact action requires your confirmation: {}",
                call.name
            );
            auto_preapproved = match self.authorize_action(
                session_id, run_id, turn_id, call, &arguments, &summary, options, &backend, cancel,
            )? {
                AuthorizationResult::Allowed => true,
                AuthorizationResult::Denied(reason) => {
                    record_review_denial(self, session_id, run_id, turn_id, call, reason)?;
                    return Ok(());
                }
                AuthorizationResult::AwaitingApproval => false,
            };
            if !auto_preapproved {
                self.record_tool_failure_output(
                    session_id,
                    run_id,
                    turn_id,
                    call,
                    format!("approval required: {summary}"),
                )?;
                return if options.interactive {
                    Ok(())
                } else {
                    Err(BloraError::ApprovalRequired(summary))
                };
            }
        }
        if let Some(rule) = rule.filter(|_| !auto_preapproved) {
            let rule_grant = if rule == blora_policy::Decision::Ask
                && backend.policy().mode() == PermissionMode::Auto
            {
                match self.authorize_action(
                    session_id,
                    run_id,
                    turn_id,
                    call,
                    &arguments,
                    &rule_ask_summary,
                    options,
                    &backend,
                    cancel,
                )? {
                    AuthorizationResult::Allowed => true,
                    AuthorizationResult::Denied(reason) => {
                        return record_review_denial(
                            self, session_id, run_id, turn_id, call, reason,
                        );
                    }
                    AuthorizationResult::AwaitingApproval => false,
                }
            } else {
                false
            };
            let allowed = match rule {
                blora_policy::Decision::Allow => auto_preapproved || (!plan_mode && !high_impact),
                blora_policy::Decision::Deny => unreachable!("deny handled above"),
                blora_policy::Decision::Ask => rule_grant,
            };
            if !allowed {
                self.record_tool_failure_output(
                    session_id,
                    run_id,
                    turn_id,
                    call,
                    format!("{} denied by permission rule", call.name),
                )?;
                if !options.interactive {
                    return Err(BloraError::ApprovalRequired(rule_ask_summary.clone()));
                }
                return Ok(());
            }
            if rule == blora_policy::Decision::Ask && !project_rule_ask {
                auto_preapproved = true;
            }
        }
        if !review_eligible
            && !auto_preapproved
            && !matches!(call.name.as_str(), "write_file" | "apply_patch")
            && rule != Some(blora_policy::Decision::Allow)
        {
            if matches!(baseline, Some(blora_policy::Decision::Deny)) {
                self.record_tool_failure_output(
                    session_id,
                    run_id,
                    turn_id,
                    call,
                    if plan_mode {
                        format!("{} denied in plan mode", call.name)
                    } else {
                        format!("{} denied by baseline policy", call.name)
                    },
                )?;
                return Ok(());
            }
            if matches!(baseline, Some(blora_policy::Decision::Ask)) {
                let summary = format!(
                    "{} requires confirmation under its permission mode",
                    call.name
                );
                let allowed = if backend.policy().mode() == PermissionMode::Auto && review_eligible
                {
                    match self.authorize_action(
                        session_id, run_id, turn_id, call, &arguments, &summary, options, &backend,
                        cancel,
                    )? {
                        AuthorizationResult::Allowed => true,
                        AuthorizationResult::Denied(reason) => {
                            record_review_denial(self, session_id, run_id, turn_id, call, reason)?;
                            return Ok(());
                        }
                        AuthorizationResult::AwaitingApproval => false,
                    }
                } else if backend.policy().mode() == PermissionMode::Auto {
                    true
                } else if baseline == Some(blora_policy::Decision::Ask)
                    && backend.policy().mode() == PermissionMode::Yolo
                {
                    true
                } else {
                    options.interactive
                        && self.await_human(
                            session_id, run_id, turn_id, &call.name, &summary, cancel,
                        )?
                };
                if !allowed {
                    self.record_tool_failure_output(session_id, run_id, turn_id, call, summary)?;
                    return Ok(());
                }
                auto_preapproved = true;
            }
        }
        let backend = &backend;
        let mut effective = options.clone();
        effective.permission = Some(backend.policy().mode());
        effective.auto_approve = backend.policy().mode().auto_approve();
        let options = &effective;
        let execute = |backend: &LocalBackend| -> Result<ToolOutcome> {
            let result: Result<String> = match call.name.as_str() {
                "web_search" | "web_fetch" => self.execute_web(
                    session_id,
                    backend,
                    options,
                    &call.name,
                    &arguments,
                    cancel,
                    Some((run_id, turn_id)),
                ),
                "shell" => {
                    self.execute_shell(session_id, run_id, turn_id, backend, &arguments, cancel)
                }
                "delegate" => self.delegate_tool(session_id, &arguments, options, cancel),
                "handoff" => self.handoff_tool(session_id, &arguments),
                "structured_output" => {
                    self.structured_output_tool(session_id, run_id, turn_id, &arguments, options)
                }
                "present_ui" => {
                    self.present_ui_tool(session_id, run_id, turn_id, &call.id, &arguments)
                }
                "read_file" | "view_image" | "list_dir" | "search" | "grep" | "glob"
                    if !self.config.context.git_snapshot =>
                {
                    Err(BloraError::Policy(
                        "workspace read tools are disabled for this agent".to_owned(),
                    ))
                }
                "execute_code" => {
                    if !self.config.features.background_processes {
                        return Err(BloraError::Policy(
                            "execute_code is disabled for this agent".to_owned(),
                        ));
                    }
                    self.execute_code_tool(
                        session_id, run_id, turn_id, &arguments, backend, options, cancel,
                    )
                }
                "workflow" => self.workflow_tool(session_id, run_id, turn_id, &arguments, options),
                "goal" => self.goal_tool(session_id, run_id, turn_id, &arguments),
                "team" => self.team_tool(session_id, run_id, turn_id, &arguments, options),
                "team_task" => self.team_task_tool(session_id, run_id, turn_id, &arguments),
                "git_worktree" => {
                    let action = arguments
                        .get("action")
                        .and_then(Value::as_str)
                        .unwrap_or("list");
                    if matches!(action, "enter" | "exit") {
                        self.worktree_session(
                            session_id, run_id, turn_id, action, &arguments, backend,
                        )
                    } else {
                        ToolRegistry::execute_outcome_with_services(
                            backend,
                            session_id.as_str(),
                            "git_worktree",
                            &arguments,
                            &self.config.tool_services,
                        )
                        .map(|outcome| outcome.as_text())
                    }
                }
                "subagent" => self
                    .manage_subagent_tool(session_id, run_id, turn_id, &arguments, options, cancel),
                "agent_message" => self.agent_message_tool(session_id, &arguments, options, cancel),
                "schedule" => self.schedule_tool(session_id, run_id, turn_id, &arguments, options),
                "schedule_task" => self.schedule_task_tool(session_id, &arguments, options),
                "artifact" => self.artifact_tool(session_id, run_id, turn_id, &arguments, backend),
                "enter_plan_mode" => {
                    self.enter_plan_mode(session_id, run_id, turn_id, &arguments, options)
                }
                "exit_plan_mode" => self.exit_plan_mode(
                    session_id, run_id, turn_id, &arguments, backend, options, cancel,
                ),
                "mcp_list_resources" | "mcp_read_resource" | "mcp_list_prompts"
                | "mcp_get_prompt" => {
                    self.mcp_tools(session_id, run_id, turn_id, &call.name, &arguments, mcp)
                }
                name if name.starts_with("mcp__") => mcp
                    .ok_or_else(|| BloraError::Other("MCP client is not connected".to_owned()))
                    .and_then(|client| client.call(name, &arguments)),
                name if name.starts_with("plugin__") => {
                    crate::plugins::execute(backend, plugins, name, &arguments)
                }
                "remember" | "recall" | "forget" => {
                    self.memory_tool(&call.name, workspace, &arguments)
                }
                "ask_user" => {
                    let questions = crate::input::normalize_questions(&arguments)?;
                    self.ask_user(
                        session_id,
                        run_id,
                        turn_id,
                        &call.id,
                        questions,
                        options.can_ask || options.interactive,
                        cancel,
                    )
                }
                "skill" => {
                    if !self.config.features.skills || !self.config.context.include_skills {
                        return Err(BloraError::Policy(
                            "skill loading is disabled for this agent".to_owned(),
                        ));
                    }
                    ToolRegistry::execute_outcome_with_services(
                        backend,
                        session_id.as_str(),
                        &call.name,
                        &arguments,
                        &self.config.tool_services,
                    )
                    .map(|outcome| outcome.as_text())
                }
                "skill_manage" => {
                    if !self.config.features.skills || !self.config.context.include_skills {
                        Err(BloraError::Policy(
                            "skill management is disabled for this agent".to_owned(),
                        ))
                    } else {
                        self.manage_skill(
                            session_id,
                            run_id,
                            turn_id,
                            workspace,
                            arguments
                                .get("action")
                                .and_then(Value::as_str)
                                .unwrap_or_default(),
                            arguments
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or_default(),
                            arguments.get("content").and_then(Value::as_str),
                            arguments
                                .get("scope")
                                .and_then(Value::as_str)
                                .unwrap_or("workspace"),
                        )
                    }
                }
                "session_search" => self.session_search_text(
                    session_id,
                    arguments
                        .get("query")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                    arguments
                        .get("limit")
                        .and_then(Value::as_u64)
                        .map_or(8, |n| n as usize),
                ),
                "tool_search" => self.tool_search(
                    session_id, run_id, turn_id, &arguments, mode, options, mcp, plugins,
                ),
                "update_plan" => self.update_plan_tool(session_id, run_id, turn_id, &arguments),
                _ => {
                    return ToolRegistry::execute_outcome_with_services(
                        backend,
                        session_id.as_str(),
                        &call.name,
                        &arguments,
                        &self.config.tool_services,
                    );
                }
            };
            result.map(ToolOutcome::text)
        };
        let first = if let Some(host) = self.host_tool(&call.name) {
            let mut allowed = true;
            if host.requires_approval() && options.permission_mode() != PermissionMode::Yolo {
                let summary = format!("{} requires approval", call.name);
                allowed = match self.authorize_action(
                    session_id, run_id, turn_id, call, &arguments, &summary, options, backend,
                    cancel,
                )? {
                    AuthorizationResult::Allowed => true,
                    AuthorizationResult::Denied(reason) => {
                        record_review_denial(self, session_id, run_id, turn_id, call, reason)?;
                        return Ok(());
                    }
                    AuthorizationResult::AwaitingApproval => false,
                };
            }
            if allowed {
                let context = KernelToolContext {
                    session_id: session_id.clone(),
                    run_id: run_id.clone(),
                    call_id: call.id.clone(),
                    workspace: Some(std::path::PathBuf::from(workspace)),
                    cancel: cancel.clone(),
                };
                host.call(&context, arguments.clone())
                    .map_err(|error| BloraError::Other(format!("{}: {}", call.name, error.message)))
            } else {
                Err(BloraError::Policy(format!(
                    "{} was denied by the host",
                    call.name
                )))
            }
        } else {
            match precomputed {
                Some(result) => result,
                None => execute(backend),
            }
        };
        let intercepted = match first {
            Err(BloraError::ApprovalRequired(summary)) if auto_preapproved => {
                let grant_summary =
                    if plan_mode && matches!(call.name.as_str(), "write_file" | "apply_patch") {
                        format!(
                            "write_file {}",
                            arguments["path"].as_str().unwrap_or_default()
                        )
                    } else if review_eligible {
                        format!(
                            "shell {}",
                            arguments["command"].as_str().unwrap_or_default()
                        )
                    } else {
                        summary.clone()
                    };
                let granted = LocalBackend::new(backend.policy().granting(&grant_summary))
                    .with_process_session(session_id)
                    .with_isolation(backend.isolation())
                    .with_pty_enabled(self.config.tool_services.pty_enabled);
                execute(&granted)
            }
            Err(BloraError::ApprovalRequired(summary))
                if (options.interactive
                    || (backend.policy().mode() == PermissionMode::Auto
                        && !human_confirmation_required
                        && !policy_ask))
                    && !matches!(call.name.as_str(), "web_search" | "web_fetch") =>
            {
                match self.authorize_action(
                    session_id, run_id, turn_id, call, &arguments, &summary, options, backend,
                    cancel,
                )? {
                    AuthorizationResult::Denied(reason) => {
                        record_review_denial(self, session_id, run_id, turn_id, call, reason)?;
                        return Ok(());
                    }
                    AuthorizationResult::Allowed => {
                        let grant_summary = if plan_mode
                            && matches!(call.name.as_str(), "write_file" | "apply_patch")
                        {
                            format!(
                                "write_file {}",
                                arguments["path"].as_str().unwrap_or_default()
                            )
                        } else if review_eligible {
                            format!(
                                "shell {}",
                                arguments["command"].as_str().unwrap_or_default()
                            )
                        } else {
                            summary.clone()
                        };
                        let granted = LocalBackend::new(backend.policy().granting(&grant_summary))
                            .with_process_session(session_id)
                            .with_isolation(backend.isolation())
                            .with_pty_enabled(self.config.tool_services.pty_enabled);
                        execute(&granted)
                    }
                    AuthorizationResult::AwaitingApproval => Err(BloraError::Policy(summary)),
                }
            }
            other => other,
        };
        let after = hooks::run_in(
            self.config.hooks_dir().as_deref(),
            hooks::TOOL_AFTER,
            &json!({
                "session_id": session_id.to_string(),
                "tool": call.name,
                "arguments": arguments,
                "ok": intercepted.is_ok(),
                "output": intercepted.as_ref().ok().map(|t| blora_context::head_tail(&t.as_text(), 4_000)),
            }),
        );
        match intercepted {
            Ok(outcome) => self.record_tool_success_output(
                session_id,
                run_id,
                turn_id,
                call,
                workspace,
                outcome,
                after.additional_context,
                nudge,
            ),
            Err(BloraError::ApprovalRequired(summary)) => {
                let message = format!(
                    "approval required for {summary}. Approve interactively or configure the applicable permission before retrying."
                );
                self.record_tool_failure_output(session_id, run_id, turn_id, call, message)?;
                if !options.interactive && backend.policy().mode() != PermissionMode::Auto {
                    Err(BloraError::ApprovalRequired(summary))
                } else {
                    Ok(())
                }
            }
            Err(err) => self.record_tool_failure_output(
                session_id,
                run_id,
                turn_id,
                call,
                format!("tool error: {err}"),
            ),
        }
    }
}
