// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

impl Runtime {
    pub(super) fn tool_search(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        arguments: &Value,
        mode: Mode,
        options: &RunOptions,
        mcp: Option<&crate::mcp::McpManager>,
        plugins: &[crate::plugins::PluginSpec],
    ) -> Result<String> {
        let plan_mode = options.permission_mode() == PermissionMode::Plan;
        let mcp_tools: Vec<catalog::McpCatalogTool> = mcp
            .map(|manager| {
                manager
                    .catalog_tools()
                    .into_iter()
                    .filter(|tool| {
                        manager.tool_policy(&tool.declaration.name)
                            != crate::mcp::McpToolPolicy::Deny
                            && (!(options.read_only || plan_mode) || tool.read_only)
                    })
                    .collect()
            })
            .unwrap_or_default();
        let visible = self.web_visibility(
            session_id,
            self.session_permission_mode(session_id, options.permission_mode())?,
        );
        let mut entries: Vec<_> =
            catalog::entries(mode, options.read_only || plan_mode, &mcp_tools, plugins)
                .into_iter()
                .filter(|entry| {
                    visible(&entry.name) && self.tool_enabled_for_run(&entry.name, options)
                })
                .collect();
        for declaration in
            self.host_tool_declarations(options, options.read_only || plan_mode, plan_mode)
        {
            let read_only = self
                .custom_tools
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .is_read_only(&declaration.name);
            entries.push(catalog::ToolEntry {
                name: declaration.name.clone(),
                description: declaration.description.clone(),
                source: catalog::ToolSource::Host,
                read_only,
                declaration,
            });
        }
        let query = arguments.get("query").and_then(Value::as_str);
        let select = arguments
            .get("select")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let source = arguments.get("source").and_then(Value::as_str);
        let limit = arguments
            .get("limit")
            .and_then(Value::as_u64)
            .map_or(20, |value| value as usize);
        let matches = catalog::search(&entries, query, &select, source, limit);
        for entry in &matches {
            self.store
                .enable_session_tool(session_id, &entry.name, entry.source.as_str())?;
        }
        if !matches.is_empty() {
            self.emit(
                session_id,
                Some(run_id),
                Some(turn_id),
                KnownPayload::ToolDiscovered(ToolDiscovered {
                    query: query.map(str::to_owned),
                    tools: matches.iter().map(|entry| entry.name.clone()).collect(),
                    source: source.map(str::to_owned),
                }),
            )?;
        }
        Ok(format!(
            "These tools are enabled for the next turn:\n{}",
            catalog::format_matches(&matches)
        ))
    }
}
