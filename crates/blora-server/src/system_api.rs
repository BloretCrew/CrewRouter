// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Health, runtime integrations, and effective server settings endpoints.

use super::*;

pub(super) async fn health(instance_id: Option<String>) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "service": "blora-daemon",
        "protocol_version": 1,
        "status": "ready",
        "instance_id": instance_id,
        "capabilities": ["sessions.read", "sessions.create", "sessions.search", "sessions.previews", "runs.status", "runs.cancel_by_request", "events.history", "clients.lease", "daemon.atomic_stop", "runs.interrupted", "runs.recovery_checklist", "connector.status", "connector.pair", "connector.reconnect", "connector.unpair", "connector.import", "connector.pause", "tui.workspace_routing", "files.read", "files.write", "processes.read", "processes.kill"],
    }))
}

pub(super) async fn mcp_servers(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let workspace = if let Some(session) = query.get("session") {
        let session_id = SessionId::parse(session).map_err(ApiError::from)?;
        ensure_session(&state, &headers, &session_id)?;
        state
            .runtime
            .show_session(&session_id)
            .map_err(ApiError::from)?
            .session
            .ok_or_else(|| ApiError("session missing".to_owned()))?
            .workspace_path
    } else {
        state.workspace.display().to_string()
    };
    let servers = state.runtime.mcp_server_statuses(FsPath::new(&workspace));
    let tools = servers
        .iter()
        .map(|server| server.tool_count)
        .sum::<usize>();
    Ok(Json(json!({"servers": servers, "tools": tools})))
}

pub(super) async fn mcp_metrics(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    if state.require_auth && query.get("session").is_none() {
        return Err(ApiError("session query is required".to_owned()));
    }
    let workspace = if let Some(session) = query.get("session") {
        let session_id = SessionId::parse(session).map_err(ApiError::from)?;
        ensure_session(&state, &headers, &session_id)?;
        state
            .runtime
            .show_session(&session_id)
            .map_err(ApiError::from)?
            .session
            .ok_or_else(|| ApiError("session missing".to_owned()))?
            .workspace_path
    } else {
        state.workspace.display().to_string()
    };
    let mcp = state.runtime.mcp_metrics(FsPath::new(&workspace));
    let agent_messages = state
        .runtime
        .agent_message_metrics(&workspace)
        .map_err(ApiError::from)?;
    let agent_runs = state
        .runtime
        .agent_run_duration_metrics(&workspace)
        .map_err(ApiError::from)?;
    Ok(Json(
        json!({"mcp": mcp, "agent_messages": agent_messages, "agent_runs": agent_runs}),
    ))
}

pub(super) async fn plugins(State(state): State<AppState>) -> Json<serde_json::Value> {
    let plugins = state.runtime.list_plugins(&state.workspace);
    Json(serde_json::json!({
        "plugins": plugins.iter().map(|plugin| plugin.name.clone()).collect::<Vec<_>>(),
    }))
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.filter(|value| !value.trim().is_empty())
}

/// Default routing shown before a session has chosen its own provider/model.
///
/// This mirrors `blora_model::resolve_provider_chain`: PassPort is the default
/// provider, `BLORA_PROVIDER` can override it, and the model comes from explicit
/// configuration or the resolved provider's real default.
fn default_routing(
    logged_in: bool,
    provider_env: Option<String>,
    model_env: Option<String>,
) -> (String, String) {
    let provider = if logged_in {
        blora_model::PASSPORT_MODEL_NAME.to_owned()
    } else {
        non_empty(provider_env).unwrap_or_else(|| blora_model::PASSPORT_MODEL_NAME.to_owned())
    };
    let provider = if blora_model::is_passport_provider(&provider) {
        blora_model::PASSPORT_MODEL_NAME.to_owned()
    } else {
        provider
    };
    let model = non_empty(model_env)
        .or_else(|| blora_model::default_model_for_provider(&provider))
        .unwrap_or_default();
    (provider, model)
}

pub(super) async fn settings(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
) -> Json<serde_json::Value> {
    let plugins = state.runtime.list_plugins(&state.workspace);
    let logged_in = current_user(&state, &headers).ok().flatten().is_some();
    let (default_provider, default_model) = default_routing(
        logged_in,
        std::env::var("BLORA_PROVIDER").ok(),
        std::env::var("BLORA_MODEL").ok(),
    );
    let has_api_key = logged_in
        || std::env::var("BLORA_API_KEY").is_ok()
        || std::env::var("OPENAI_API_KEY").is_ok()
        || std::env::var("ANTHROPIC_API_KEY").is_ok()
        || std::env::var("GEMINI_API_KEY").is_ok();
    let provider_display = if default_provider == blora_model::PASSPORT_MODEL_NAME {
        blora_model::PASSPORT_PROVIDER_DISPLAY_NAME.to_owned()
    } else {
        default_provider.clone()
    };
    Json(serde_json::json!({
        "provider": default_provider,
        "provider_display": provider_display,
        "model": default_model,
        "has_api_key": has_api_key,
        "mcp": std::env::var("BLORA_MCP_COMMAND").is_ok(),
        "worktree": std::env::var("BLORA_WORKTREE").is_ok(),
        "exec": std::env::var("BLORA_EXEC").unwrap_or_else(|_| "local".to_owned()),
        "max_tokens": std::env::var("BLORA_MAX_TOKENS").ok(),
        "gateway": state.require_auth,
        "remote_configured": std::env::var_os("BLORA_REMOTE").is_some(),
        "plugins": plugins.iter().map(|plugin| plugin.name.clone()).collect::<Vec<_>>(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_routing_uses_real_provider_defaults() {
        assert_eq!(
            default_routing(true, None, None),
            (
                blora_model::PASSPORT_MODEL_NAME.to_owned(),
                blora_model::PASSPORT_MODEL_NAME.to_owned()
            )
        );
        assert_eq!(
            default_routing(false, Some("passport".to_owned()), None),
            (
                blora_model::PASSPORT_MODEL_NAME.to_owned(),
                blora_model::PASSPORT_MODEL_NAME.to_owned()
            )
        );
        assert_eq!(
            default_routing(
                false,
                Some("  ".to_owned()),
                Some("configured-model".to_owned())
            ),
            (
                blora_model::PASSPORT_MODEL_NAME.to_owned(),
                "configured-model".to_owned()
            )
        );
    }

    #[tokio::test]
    async fn health_advertises_connector_capabilities() {
        let Json(value) = health(None).await;
        let capabilities = value["capabilities"].as_array().unwrap();
        for capability in [
            "connector.status",
            "connector.pair",
            "connector.reconnect",
            "connector.unpair",
            "connector.import",
            "connector.pause",
            "files.read",
            "files.write",
            "processes.read",
            "processes.kill",
        ] {
            assert!(
                capabilities
                    .iter()
                    .any(|item| item.as_str() == Some(capability)),
                "health is missing {capability}"
            );
        }
    }
}
