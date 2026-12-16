// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

pub(super) struct RunSetup {
    pub(super) projection: SessionProjection,
    pub(super) mode: Mode,
    pub(super) worktree: Option<WorktreeHandle>,
    pub(super) exec_root: String,
    pub(super) permission_mode: PermissionMode,
    pub(super) backend: LocalBackend,
    pub(super) providers: Vec<Box<dyn Provider>>,
    pub(super) model: String,
}

pub(super) struct RunResources<'a> {
    pub(super) mcp: Option<crate::mcp::McpManager>,
    pub(super) plugins: Vec<crate::plugins::PluginSpec>,
    pub(super) tool_catalog: super::tool_lifecycle::RunToolCatalog,
    pub(super) tools: Vec<ToolDeclaration>,
    pub(super) attachments: blora_exec::AttachmentStore<'a>,
    pub(super) context_budget: super::ContextBudget,
}

impl Runtime {
    pub(super) fn prepare_run_resources<'a>(
        &self,
        mode: Mode,
        exec_root: &str,
        workspace: &'a Path,
        model: &str,
        options: &RunOptions,
        permission_mode: PermissionMode,
    ) -> RunResources<'a> {
        let imagine = mode == Mode::Imagine;
        let plan_mode = permission_mode == PermissionMode::Plan;
        let mcp = if self.config.features.mcp && !options.internal {
            self.mcp_manager(std::path::Path::new(exec_root))
        } else {
            None
        };
        let plugins = if options.internal {
            Vec::new()
        } else {
            crate::plugins::load_with(
                std::path::Path::new(exec_root),
                self.config.plugins_workspace_enabled(),
                self.config.plugins_directory().as_deref(),
                self.config.inherit_env,
            )
        };
        let tool_catalog = super::tool_lifecycle::RunToolCatalog::new(
            self,
            mode,
            options,
            plan_mode,
            imagine,
            mcp.as_ref(),
            &plugins,
        );
        let tools = tool_catalog.active(&std::collections::HashSet::new(), plan_mode);
        let attachments = blora_exec::AttachmentStore::new(workspace);
        let context_budget = super::ContextBudget::new(
            self.config
                .context_window(blora_catalog::context_limit(model)),
            self.config.compact_pct(),
        );
        RunResources {
            mcp,
            plugins,
            tool_catalog,
            tools,
            attachments,
            context_budget,
        }
    }

    pub(super) fn prepare_run(
        &self,
        session_id: &SessionId,
        options: &RunOptions,
    ) -> Result<RunSetup> {
        let projection = self.store.load_projection(session_id)?;
        let session = projection
            .session
            .as_ref()
            .ok_or_else(|| BloraError::SessionNotFound(session_id.to_string()))?;
        let workspace = session.workspace_path.clone();
        let mode = session.mode;
        if self.config.web_profile_lock && Path::new(&workspace).join(".git").exists() {
            return Err(BloraError::Policy(
                "web profile rejects workspace sessions rooted in a repository".to_owned(),
            ));
        }
        let (worktree, exec_root) =
            self.execution_workspace(&workspace, session_id, options.worktree)?;
        let used = projection.input_tokens + projection.output_tokens;
        if self
            .config
            .max_tokens()
            .is_some_and(|max| max > 0 && used > max)
        {
            return Err(BloraError::Other(format!("token budget exceeded ({used})")));
        }
        let permission_mode = if let Some(explicit) = options.permission {
            explicit
        } else if let Some(saved) = self
            .store
            .get_session_setting(session_id, "permission_mode")?
        {
            PermissionMode::parse(&saved).unwrap_or(PermissionMode::Auto)
        } else {
            options.permission_mode()
        };
        if let Some(explicit) = options.permission {
            if explicit == PermissionMode::Plan {
                let previous = self
                    .session_permission_setting(session_id)?
                    .unwrap_or_default();
                if previous != PermissionMode::Plan {
                    self.store.set_session_setting(
                        session_id,
                        "permission.before_plan",
                        previous.as_str(),
                    )?;
                }
            }
            self.store
                .set_session_setting(session_id, "permission_mode", explicit.as_str())?;
        }
        let mut permission_rules = (*self.permission_rules).clone();
        let user_rules = if let Some(home) = self.config.home_directory() {
            blora_policy::RuleSet::load_files(&[home.join("permissions.json")])
        } else {
            Ok(blora_policy::RuleSet::default())
        }
        .map_err(|error| BloraError::Policy(format!("cannot load permission rules: {error}")))?;
        let project_path = Path::new(&workspace)
            .join(".blora")
            .join("permissions.json");
        let project_rules =
            blora_policy::RuleSet::load_files(&[project_path]).map_err(|error| {
                BloraError::Policy(format!("cannot load permission rules: {error}"))
            })?;
        if project_rules.rules.iter().any(|rule| {
            rule.effect == blora_policy::RuleEffect::Allow
                || matches!(
                    rule.target,
                    blora_policy::RuleTarget::Tool(ref name)
                        if name == "write_file" || name == "apply_patch"
                )
        }) {
            return Err(BloraError::Policy(
                "project permission rules may only ask or deny non-write tool targets".to_owned(),
            ));
        }
        permission_rules.rules.extend(user_rules.rules);
        permission_rules.validate().map_err(BloraError::Policy)?;
        let policy = Policy::with_mode(&exec_root, permission_mode)?
            .with_network(self.config.network_allowed())
            .with_rules(permission_rules)
            .with_project_rules(project_rules);
        let backend = LocalBackend::new(policy)
            .with_process_session(session_id)
            .with_isolation(self.config.isolation)
            .with_pty_enabled(self.config.tool_services.pty_enabled);
        let requested_provider = if options.provider.trim().is_empty() {
            projection.provider.clone().unwrap_or_default()
        } else {
            options.provider.clone()
        };
        let providers = self.provider_chain(options, &requested_provider)?;
        let model = config::resolve_run_model(
            options,
            &projection,
            providers[0].as_ref(),
            self.config.default_model(),
        );
        Ok(RunSetup {
            projection,
            mode,
            worktree,
            exec_root,
            permission_mode,
            backend,
            providers,
            model,
        })
    }
}
