// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Bounded, session-scoped workspace directory browsing.

use super::*;

#[derive(Deserialize)]
pub(super) struct WorkspaceDirectoryQuery {
    #[serde(default)]
    path: String,
}

#[derive(serde::Serialize)]
pub(super) struct WorkspaceDirectory {
    path: String,
    entries: Vec<WorkspaceDirectoryEntry>,
}

#[derive(serde::Serialize)]
pub(crate) struct WorkspaceDirectoryEntry {
    name: String,
    directory: bool,
}

pub(super) async fn workspace_directory(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Query(query): Query<WorkspaceDirectoryQuery>,
) -> Result<Json<WorkspaceDirectory>, ApiError> {
    let (_, root) = session(&state, &headers, &id)?;
    blocking(move || {
        let entries = read_workspace_directory(&root, FsPath::new(&query.path))?;
        Ok(Json(WorkspaceDirectory {
            path: query.path,
            entries,
        }))
    })
    .await
}

pub(crate) fn read_workspace_directory(
    root: &FsPath,
    path: &FsPath,
) -> Result<Vec<WorkspaceDirectoryEntry>, ApiError> {
    if files::process_log_path(&root.join(path))
        || path.components().any(|part| {
            !matches!(part, Component::Normal(_)) || part.as_os_str().eq_ignore_ascii_case(".git")
        })
    {
        return Err(ApiError::forbidden());
    }
    let mut directory = root.to_path_buf();
    for part in path.components() {
        directory.push(part);
        if !std::fs::symlink_metadata(&directory).is_ok_and(|meta| meta.is_dir()) {
            return Err(ApiError::forbidden());
        }
    }
    let canonical = directory
        .canonicalize()
        .map_err(|_| ApiError::forbidden())?;
    if canonical != directory {
        return Err(ApiError::forbidden());
    }
    let entries = std::fs::read_dir(canonical).map_err(|err| ApiError(err.to_string()))?;
    let mut rows = Vec::new();
    for (index, entry) in entries.enumerate() {
        if index >= 4096 {
            return Err(ApiError("directory exceeds the 4096 entry limit".into()));
        }
        let entry = entry.map_err(|err| ApiError(err.to_string()))?;
        let kind = entry.file_type().map_err(|err| ApiError(err.to_string()))?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name.eq_ignore_ascii_case(".git")
            || files::process_log_path(&directory.join(&name))
            || !(kind.is_file() || kind.is_dir())
        {
            continue;
        }
        rows.push(WorkspaceDirectoryEntry {
            name,
            directory: kind.is_dir(),
        });
    }
    rows.sort_unstable_by(|left, right| {
        right
            .directory
            .cmp(&left.directory)
            .then_with(|| left.name.cmp(&right.name))
    });
    Ok(rows)
}
