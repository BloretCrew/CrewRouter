// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session-scoped memory, context, extension, and runtime diagnostic APIs.

use super::*;

pub(super) async fn memories(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let (_, path) = session(&state, &headers, &id)?;
    Ok(Json(
        json!({"memories": state.runtime.list_memories(&path.to_string_lossy())?.into_iter().map(|row| json!({"key": row.key, "value": row.value, "updated_at": row.updated_at})).collect::<Vec<_>>()}),
    ))
}

#[derive(Deserialize)]
pub(super) struct MemoryBody {
    action: String,
    #[serde(default)]
    key: String,
    #[serde(default)]
    value: String,
}

pub(super) async fn memory_write(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<MemoryBody>,
) -> Result<Json<Value>, ApiError> {
    let (id, path) = session(&state, &headers, &id)?;
    idle(&state, &id)?;
    let workspace = path.to_string_lossy();
    if body.key.len() > 512 || body.value.len() > 65536 {
        return Err(ApiError("memory too large".to_owned()));
    }
    match body.action.as_str() {
        "remember" if !body.key.trim().is_empty() => {
            state.runtime.remember(&workspace, &body.key, &body.value)?;
            Ok(Json(json!({"saved": true})))
        }
        "forget" if !body.key.trim().is_empty() => Ok(Json(
            json!({"forgotten": state.runtime.forget(&workspace, &body.key)?}),
        )),
        _ => Err(ApiError(
            "action must be remember or forget with a key".to_owned(),
        )),
    }
}

pub(super) async fn context(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let (id, path) = session(&state, &headers, &id)?;
    let projection = state.runtime.show_session(&id)?;
    Ok(Json(
        json!({"session_id": id, "workspace_path": path, "last_sequence": projection.last_sequence,
        "input_tokens": projection.input_tokens, "output_tokens": projection.output_tokens, "permission_mode": projection.permission_mode,
        "harness": projection.harness, "provider": projection.provider, "model": projection.model,
        "external_model": projection.external_model, "transcript": projection.transcript, "plan": projection.plan, "plan_note": projection.plan_note}),
    ))
}

pub(super) async fn extensions(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let (id, path) = session(&state, &headers, &id)?;
    let mode = state
        .runtime
        .show_session(&id)?
        .session
        .ok_or_else(|| ApiError("session missing".to_owned()))?
        .mode;
    let tools = blora_tools::ToolRegistry::specs_for(mode)
        .into_iter()
        .map(|spec| {
            json!({
                "name": spec.name,
                "description": spec.description,
                "parameters": spec.parameters,
                "read_only": spec.read_only
            })
        })
        .collect::<Vec<_>>();
    let skills_dir = path.join(".blora/skills");
    let mut skills = Vec::new();
    if let Ok(dir) = skills_dir.canonicalize() {
        if !dir.starts_with(&path) {
            return Err(ApiError::forbidden());
        }
        if let Ok(entries) = std::fs::read_dir(dir) {
            for entry in entries.flatten() {
                if entry.path().extension().is_some_and(|ext| ext == "md") {
                    skills.push(entry.file_name().to_string_lossy().to_string());
                }
            }
        }
    }
    skills.sort();
    let mcp_configured = std::env::var_os("BLORA_MCP_COMMAND").is_some()
        || std::env::var_os("BLORA_MCP_CONFIG").is_some()
        || path.join(".blora/mcp.json").exists()
        || std::env::var_os("BLORA_HOME")
            .map(|home| PathBuf::from(home).join("mcp.json").exists())
            .unwrap_or(false);
    Ok(Json(
        json!({"plugins": state.runtime.list_plugins(&path).iter().map(|plugin| json!({"name": plugin.name, "description": plugin.description, "parameters": plugin.parameters})).collect::<Vec<_>>(),
        "tools": tools, "skills": skills, "mcp_configured": mcp_configured, "hooks_configured": std::env::var_os("BLORA_HOOKS_DIR").is_some()}),
    ))
}

pub(super) async fn diagnostics(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let (id, path) = session(&state, &headers, &id)?;
    let projection = state.runtime.show_session(&id)?;
    Ok(Json(
        json!({"workspace_path": path, "harness": projection.harness, "provider": projection.provider, "model": projection.model,
        "external_model": projection.external_model, "permission_mode": projection.permission_mode,
        "exec": std::env::var("BLORA_EXEC").unwrap_or_else(|_| "local".to_owned()),
        "worktree": std::env::var_os("BLORA_WORKTREE").is_some(), "network": state.runtime.config().network_allowed().unwrap_or(false),
        "pty": std::env::var_os("BLORA_PTY").is_some(), "mcp_configured": std::env::var_os("BLORA_MCP_COMMAND").is_some(),
        "hooks_configured": std::env::var_os("BLORA_HOOKS_DIR").is_some(), "gateway": state.require_auth}),
    ))
}
