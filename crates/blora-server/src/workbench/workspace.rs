// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/workspace", get(workspace_snapshot))
        .route("/api/workspace/list", get(workspace_list))
}

#[derive(Deserialize)]
pub(crate) struct WorkspaceListQuery {
    #[serde(default)]
    path: String,
    session: Option<String>,
}

pub(crate) async fn workspace_snapshot(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Query(query): Query<super::super::TaskQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let workspace = super::query_workspace(&state, &headers, query.session.as_deref())?;
    let info = state
        .runtime
        .workspace_info(&workspace)
        .map_err(ApiError::from)?;
    Ok(Json(serde_json::json!({
        "path": info.path,
        "files": info.files,
        "git_status": info.git_status,
        "git_diff": info.git_diff,
        "git_log": info.git_log,
        "git_branch": info.git_branch,
        "entries": info.entries,
    })))
}

pub(crate) async fn workspace_list(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Query(query): Query<WorkspaceListQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let workspace = super::query_workspace(&state, &headers, query.session.as_deref())?;
    let path = if query.path.trim().is_empty() {
        ".".to_owned()
    } else {
        query.path
    };
    let entries = state
        .runtime
        .list_workspace_entries(&workspace, &path)
        .map_err(ApiError::from)?;
    Ok(Json(serde_json::json!({
        "path": path,
        "entries": entries,
    })))
}
