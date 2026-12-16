// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

pub(super) struct RunToolCatalog {
    base: Vec<ToolDeclaration>,
    mcp: Vec<ToolDeclaration>,
    plugins: Vec<ToolDeclaration>,
    defer_external: bool,
}

impl RunToolCatalog {
    pub(super) fn new(
        runtime: &Runtime,
        mode: Mode,
        options: &RunOptions,
        plan_mode: bool,
        imagine: bool,
        mcp: Option<&crate::mcp::McpManager>,
        plugins: &[crate::plugins::PluginSpec],
    ) -> Self {
        let mut base = declared_tools(mode, options.read_only, plan_mode);
        base.retain(|tool| runtime.tool_enabled_for_run(&tool.name, options));
        base.extend(runtime.host_tool_declarations(options, options.read_only, plan_mode));
        let mcp = if imagine || !runtime.config.features.mcp {
            Vec::new()
        } else {
            mcp.map(|manager| {
                manager
                    .catalog_tools()
                    .into_iter()
                    .filter(|tool| {
                        manager.tool_policy(&tool.declaration.name)
                            != crate::mcp::McpToolPolicy::Deny
                            && (!(options.read_only || plan_mode) || tool.read_only)
                    })
                    .map(|tool| tool.declaration)
                    .collect()
            })
            .unwrap_or_default()
        };
        let plugins =
            if options.read_only || imagine || plan_mode || !runtime.config.features.plugins {
                Vec::new()
            } else {
                plugins
                    .iter()
                    .map(crate::plugins::PluginSpec::declaration)
                    .collect()
            };
        Self {
            base,
            mcp,
            plugins,
            defer_external: !runtime.config.tool_search_eager(),
        }
    }

    pub(super) fn refresh_base(
        &mut self,
        runtime: &Runtime,
        mode: Mode,
        options: &RunOptions,
        plan_mode: bool,
    ) {
        self.base = declared_tools(mode, options.read_only, plan_mode);
        self.base
            .retain(|tool| runtime.tool_enabled_for_run(&tool.name, options));
        self.base
            .extend(runtime.host_tool_declarations(options, options.read_only, plan_mode));
    }

    pub(super) fn active(
        &self,
        enabled: &std::collections::HashSet<String>,
        plan_mode: bool,
    ) -> Vec<ToolDeclaration> {
        let mut tools = self.base.clone();
        if !plan_mode || self.mcp.iter().all(|tool| !tool.name.starts_with("mcp__")) {
            if self.defer_external {
                tools.extend(
                    self.mcp
                        .iter()
                        .filter(|tool| enabled.contains(&tool.name))
                        .cloned(),
                );
                tools.extend(
                    self.plugins
                        .iter()
                        .filter(|tool| enabled.contains(&tool.name))
                        .cloned(),
                );
            } else {
                tools.extend(self.mcp.clone());
                tools.extend(self.plugins.clone());
            }
        } else {
            tools.extend(
                self.mcp
                    .iter()
                    .filter(|tool| tool.name.starts_with("mcp__"))
                    .cloned(),
            );
        }
        tools
    }

    pub(super) fn refresh_for_turn(
        &mut self,
        runtime: &Runtime,
        session_id: &SessionId,
        mode: Mode,
        options: &RunOptions,
        permission_mode: &mut PermissionMode,
        env: &mut EnvSnapshot,
    ) -> Result<Vec<ToolDeclaration>> {
        let current_permission = runtime
            .store
            .get_session_setting(session_id, "permission_mode")?
            .and_then(|value| PermissionMode::parse(&value))
            .unwrap_or(*permission_mode);
        if current_permission != *permission_mode {
            *permission_mode = current_permission;
            let plan_mode = current_permission == PermissionMode::Plan;
            env.permission_mode = current_permission.as_str().to_owned();
            self.refresh_base(runtime, mode, options, plan_mode);
        }
        let enabled = runtime
            .store
            .list_session_tools(session_id)?
            .into_iter()
            .collect::<std::collections::HashSet<_>>();
        Ok(self.active(&enabled, *permission_mode == PermissionMode::Plan))
    }
}
