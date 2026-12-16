// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session-aware workspace file reads for preview and editing.

use super::*;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::path::{Component, Path as FsPath, PathBuf};
use std::sync::Mutex;

static WORKSPACE_WRITE_LOCK: Mutex<()> = Mutex::new(());

pub(crate) const REVISION_CONFLICT: &str = "workspace file changed since it was read";

// Logs are scoped by process ownership, not by the (possibly shared) workspace.
pub(super) fn process_log_path(path: &FsPath) -> bool {
    let mut previous_blora = false;
    for part in path.components() {
        if previous_blora && part.as_os_str().eq_ignore_ascii_case("processes") {
            return true;
        }
        previous_blora = part.as_os_str().eq_ignore_ascii_case(".blora");
    }
    false
}

pub(crate) fn workspace_file_target(
    workspace: &FsPath,
    relative: &str,
) -> Result<PathBuf, ApiError> {
    let requested = FsPath::new(relative);
    if relative.is_empty()
        || process_log_path(&workspace.join(requested))
        || requested.is_absolute()
        || requested
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
        || requested
            .components()
            .any(|component| component.as_os_str().eq_ignore_ascii_case(".git"))
    {
        return Err(ApiError::forbidden());
    }
    let target = validate_write_target(workspace, relative)?;
    if !target.parent().is_some_and(FsPath::is_dir) {
        return Err(ApiError::forbidden());
    }
    match std::fs::symlink_metadata(&target) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            return Err(ApiError::forbidden());
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(ApiError::forbidden()),
    }
    Ok(target)
}

#[derive(Deserialize)]
pub(crate) struct WorkspaceWriteBody {
    session: String,
    path: String,
    contents: String,
    expected_revision: String,
}

pub(crate) async fn write_workspace_file(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Json(body): Json<WorkspaceWriteBody>,
) -> Result<Json<Value>, ApiError> {
    let (session_id, workspace) = session(&state, &headers, &body.session)?;
    blocking(move || {
        let revision = write_workspace_file_inner(
            &state,
            &session_id,
            &workspace,
            &body.path,
            &body.contents,
            &body.expected_revision,
        )?;
        Ok(Json(
            json!({ "path": body.path, "written": true, "revision": revision }),
        ))
    })
    .await
}

pub(crate) fn write_workspace_file_inner(
    state: &AppState,
    session_id: &SessionId,
    workspace: &FsPath,
    path: &str,
    contents: &str,
    expected_revision: &str,
) -> Result<String, ApiError> {
    if contents.len() > 2 * 1024 * 1024 || contents.contains('\0') {
        return Err(ApiError(
            "editor requires a UTF-8 text file up to 2 MiB".to_owned(),
        ));
    }
    let _admission = state
        .run_admission
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if state.stopping.load(std::sync::atomic::Ordering::SeqCst) {
        return Err(ApiError::conflict("daemon is stopping"));
    }
    idle(state, session_id)?;
    let target = workspace_file_target(workspace, path)?;
    let _write_lock = WORKSPACE_WRITE_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let (current_revision, existing_permissions) = match std::fs::symlink_metadata(&target) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            return Err(ApiError::forbidden());
        }
        Ok(metadata) => {
            use std::io::Read;
            const MAX: usize = 2 * 1024 * 1024;
            let mut current = Vec::new();
            std::fs::File::open(&target)
                .and_then(|file| file.take((MAX + 1) as u64).read_to_end(&mut current))
                .map_err(|_| ApiError::forbidden())?;
            if current.len() > MAX {
                return Err(ApiError::conflict(
                    "workspace file exceeds the editable size limit",
                ));
            }
            (
                format!("{:x}", Sha256::digest(&current)),
                Some(metadata.permissions()),
            )
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => ("absent".to_owned(), None),
        Err(_) => return Err(ApiError::forbidden()),
    };
    if expected_revision != current_revision {
        return Err(ApiError::conflict(REVISION_CONFLICT));
    }

    let temporary = target
        .parent()
        .ok_or_else(ApiError::forbidden)?
        .join(format!(
            ".blora-write-{}.tmp",
            blora_types::SessionId::generate()
        ));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&temporary)
        .map_err(|_| ApiError("cannot create temporary workspace file".to_owned()))?;
    if let Some(permissions) = existing_permissions {
        if let Err(error) = file.set_permissions(permissions) {
            let _ = std::fs::remove_file(&temporary);
            return Err(ApiError(format!(
                "cannot preserve workspace file permissions: {error}"
            )));
        }
    }
    use std::io::Write;
    if let Err(error) = file
        .write_all(contents.as_bytes())
        .and_then(|()| file.sync_all())
    {
        let _ = std::fs::remove_file(&temporary);
        return Err(ApiError(format!("cannot write workspace file: {error}")));
    }
    drop(file);
    if let Err(error) = std::fs::rename(&temporary, &target) {
        let _ = std::fs::remove_file(&temporary);
        return Err(ApiError(format!("cannot replace workspace file: {error}")));
    }
    Ok(format!("{:x}", Sha256::digest(contents.as_bytes())))
}

pub(crate) fn read_editable_file(workspace: &FsPath, path: &str) -> Result<String, ApiError> {
    let target = workspace_file_target(workspace, path)?;
    use std::io::Read;
    const MAX: usize = 2 * 1024 * 1024;
    let mut bytes = Vec::new();
    std::fs::File::open(target)
        .and_then(|file| file.take((MAX + 1) as u64).read_to_end(&mut bytes))
        .map_err(|_| ApiError("cannot read workspace file".to_owned()))?;
    if bytes.len() > MAX || bytes.contains(&0) {
        return Err(ApiError(
            "editor requires a UTF-8 text file up to 2 MiB".to_owned(),
        ));
    }
    String::from_utf8(bytes).map_err(|_| ApiError("editor requires valid UTF-8".to_owned()))
}

#[derive(Deserialize)]
pub(crate) struct FileQuery {
    path: String,
    session: Option<String>,
    #[serde(default)]
    editable: bool,
}

pub(crate) async fn workspace_file(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Query(query): Query<FileQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let workspace = query_workspace(&state, &headers, query.session.as_deref())?;
    if process_log_path(&workspace.join(&query.path)) {
        return Err(ApiError::forbidden());
    }
    let contents = if query.editable {
        let path = query.path.clone();
        tokio::task::spawn_blocking(move || read_editable_file(&workspace, &path))
            .await
            .map_err(|_| ApiError("workspace read failed".to_owned()))??
    } else {
        state
            .runtime
            .read_workspace_file(&workspace, &query.path)
            .map_err(ApiError::from)?
    };
    let revision = format!("{:x}", Sha256::digest(contents.as_bytes()));
    Ok(Json(serde_json::json!({
        "path": query.path,
        "contents": contents,
        "revision": revision,
    })))
}
