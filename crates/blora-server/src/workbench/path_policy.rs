// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::super::{ApiError, AppState, current_user};
use axum::http::HeaderMap;
use std::path::{Component, Path as FsPath, PathBuf};

pub(crate) fn bounded_path(state: &AppState, requested: &str) -> Result<PathBuf, ApiError> {
    let root = state
        .workspace
        .canonicalize()
        .map_err(|_| ApiError::forbidden())?;
    let candidate = FsPath::new(requested);
    if candidate
        .components()
        .any(|part| matches!(part, Component::ParentDir))
    {
        return Err(ApiError::forbidden());
    }
    let path = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        root.join(candidate)
    };
    let path = path
        .canonicalize()
        .map_err(|_| ApiError("path not found".to_owned()))?;
    if !path.starts_with(&root) || !path.is_dir() {
        return Err(ApiError::forbidden());
    }
    Ok(path)
}

pub(crate) fn query_workspace(
    state: &AppState,
    headers: &HeaderMap,
    session_id: Option<&str>,
) -> Result<PathBuf, ApiError> {
    current_user(state, headers)?;
    if let Some(id) = session_id {
        return super::session_policy::session(state, headers, id).map(|(_, path)| path);
    }
    if state.require_auth {
        return Err(ApiError("session query is required".to_owned()));
    }
    bounded_path(state, ".")
}

pub(crate) fn validate_write_target(
    workspace: &FsPath,
    relative: &str,
) -> Result<PathBuf, ApiError> {
    let root = workspace
        .canonicalize()
        .map_err(|_| ApiError::forbidden())?;
    let mut path = root.clone();
    for component in FsPath::new(relative).components() {
        if !matches!(component, Component::Normal(_)) {
            return Err(ApiError::forbidden());
        }
        path.push(component.as_os_str());
        match std::fs::symlink_metadata(&path) {
            Ok(meta) => {
                if meta.file_type().is_symlink()
                    || !path
                        .canonicalize()
                        .is_ok_and(|resolved| resolved.starts_with(&root))
                {
                    return Err(ApiError::forbidden());
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(ApiError::forbidden()),
        }
    }
    Ok(path)
}
