// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Bounded project and directory browsing endpoints.

use super::*;

#[derive(Default, Deserialize)]
pub(super) struct DirectoryQuery {
    #[serde(default = "dot")]
    path: String,
}

fn dot() -> String {
    ".".to_owned()
}

pub(super) async fn directories(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Query(query): Query<DirectoryQuery>,
) -> Result<Json<Value>, ApiError> {
    current_user(&state, &headers)?;
    let path = bounded_path(&state, &query.path)?;
    let root = state
        .workspace
        .canonicalize()
        .map_err(|_| ApiError::forbidden())?;
    let mut entries = Vec::new();
    let mut files = Vec::new();
    for entry in std::fs::read_dir(&path)
        .map_err(|_| ApiError("cannot browse directory".to_owned()))?
        .flatten()
    {
        let Ok(resolved) = entry.path().canonicalize() else {
            continue;
        };
        if resolved.starts_with(&root) && resolved.is_file() {
            files.push(json!({
                "name": entry.file_name().to_string_lossy(),
                "path": entry.path(),
                "size": entry.metadata().map(|meta| meta.len()).unwrap_or(0),
            }));
        }
        if resolved.starts_with(&root) && resolved.is_dir() {
            entries.push(json!({
                "name": entry.file_name().to_string_lossy(),
                "path": resolved,
                "project": resolved.join(".git").exists(),
            }));
        }
    }
    entries.sort_by_key(|entry| entry["name"].as_str().unwrap_or("").to_owned());
    files.sort_by_key(|entry| entry["name"].as_str().unwrap_or("").to_owned());
    Ok(Json(json!({
        "root": root,
        "path": path,
        "parent": path.parent().filter(|parent| parent.starts_with(&root)),
        "directories": entries,
        "files": files,
    })))
}
