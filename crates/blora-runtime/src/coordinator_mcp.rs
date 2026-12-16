// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! MCP resource and prompt built-in tool execution.

use super::*;

impl Runtime {
    pub fn shutdown_mcp_managers(&self) {
        self.mcp_managers
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clear();
    }

    pub fn mcp_manager(&self, workspace: &std::path::Path) -> Option<crate::mcp::McpManager> {
        if !self.config.features.mcp {
            return None;
        }
        let workspace = workspace
            .canonicalize()
            .unwrap_or_else(|_| workspace.to_path_buf());
        let explicit_path = self.config.mcp_config_path();
        let include_workspace = self.config.mcp_workspace_enabled();
        let fingerprint = crate::mcp::McpManager::fingerprint_with(
            &workspace,
            explicit_path.as_deref(),
            include_workspace,
            self.config.inherit_env,
        );
        let key = workspace.to_string_lossy().into_owned();
        let mut managers = self
            .mcp_managers
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((existing_fingerprint, manager)) = managers.get(&key) {
            if existing_fingerprint == &fingerprint {
                return Some(manager.clone());
            }
        }
        let manager = crate::mcp::McpManager::load_with(
            &workspace,
            explicit_path.as_deref(),
            include_workspace,
            self.config.inherit_env,
        );
        managers.insert(key, (fingerprint, manager.clone()?));
        manager
    }

    pub fn mcp_server_statuses(
        &self,
        workspace: &std::path::Path,
    ) -> Vec<crate::mcp::McpServerStatus> {
        self.mcp_manager(workspace)
            .map_or_else(Vec::new, |manager| manager.server_statuses())
    }

    pub fn mcp_metrics(&self, workspace: &std::path::Path) -> crate::mcp::McpMetricsSnapshot {
        self.mcp_manager(workspace)
            .map_or_else(crate::mcp::McpMetricsSnapshot::default, |manager| {
                manager.metrics()
            })
    }
}

#[cfg(test)]
mod cache_tests {
    #[test]
    fn mcp_status_and_run_manager_share_connections_until_config_changes() {
        let directory = tempfile::tempdir().unwrap();
        let config_dir = directory.path().join(".blora");
        std::fs::create_dir_all(&config_dir).unwrap();
        let config_path = config_dir.join("mcp.json");
        std::fs::write(
            &config_path,
            r#"{"servers":{"first":{"command":"unused"}}}"#,
        )
        .unwrap();
        let mut config = crate::RuntimeConfig::legacy();
        config.include_workspace_mcp = true;
        config.inherit_env = false;
        let runtime = crate::Runtime::with_config(
            blora_storage::SqliteStore::open_in_memory().unwrap(),
            config,
        );
        let run_manager = runtime.mcp_manager(directory.path()).unwrap();
        let status_manager = runtime.mcp_manager(directory.path()).unwrap();
        assert!(run_manager.shares_connection_pool(&status_manager));
        assert_eq!(
            runtime.mcp_server_statuses(directory.path())[0].name,
            "first"
        );
        std::fs::write(
            &config_path,
            r#"{"servers":{"second":{"command":"unused"}}}"#,
        )
        .unwrap();
        let reloaded = runtime.mcp_manager(directory.path()).unwrap();
        assert!(!run_manager.shares_connection_pool(&reloaded));
        assert_eq!(
            runtime.mcp_server_statuses(directory.path())[0].name,
            "second"
        );
    }
}

impl Runtime {
    pub(super) fn mcp_tools(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        name: &str,
        arguments: &Value,
        mcp: Option<&crate::mcp::McpManager>,
    ) -> Result<String> {
        let manager =
            mcp.ok_or_else(|| BloraError::Other("no MCP servers configured".to_owned()))?;
        let server = arguments.get("server").and_then(Value::as_str);
        if matches!(name, "mcp_read_resource" | "mcp_get_prompt") && server.is_none() {
            return Err(BloraError::Other(format!("{name} needs server")));
        }
        let _ = (session_id, run_id, turn_id);
        match name {
            "mcp_list_resources" => {
                manager.list_resources(arguments.get("server").and_then(Value::as_str))
            }
            "mcp_read_resource" => {
                let server = arguments
                    .get("server")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        BloraError::Other("mcp_read_resource needs server".to_owned())
                    })?;
                let uri = arguments
                    .get("uri")
                    .and_then(Value::as_str)
                    .ok_or_else(|| BloraError::Other("mcp_read_resource needs uri".to_owned()))?;
                manager.read_resource(server, uri)
            }
            "mcp_list_prompts" => {
                manager.list_prompts(arguments.get("server").and_then(Value::as_str))
            }
            "mcp_get_prompt" => {
                let server = arguments
                    .get("server")
                    .and_then(Value::as_str)
                    .ok_or_else(|| BloraError::Other("mcp_get_prompt needs server".to_owned()))?;
                let prompt_name = arguments
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or_else(|| BloraError::Other("mcp_get_prompt needs name".to_owned()))?;
                manager.get_prompt(
                    server,
                    prompt_name,
                    arguments.get("arguments").unwrap_or(&Value::Null),
                )
            }
            _ => Err(BloraError::Other(format!(
                "unknown MCP catalog tool: {name}"
            ))),
        }
    }
}
