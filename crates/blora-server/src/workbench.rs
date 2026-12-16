// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;
mod actions;
mod crewrouter;
mod files;
mod git_api;
mod git_status;
mod harnesses;
mod path_policy;
mod projects;
mod providers;
mod routes;
mod session_diagnostics;
mod session_policy;
mod workspace;
mod workspace_directory;
pub(crate) use files::{
    REVISION_CONFLICT, read_editable_file, workspace_file, write_workspace_file,
    write_workspace_file_inner,
};
pub(crate) use path_policy::bounded_path;
pub(super) use path_policy::{query_workspace, validate_write_target};
pub(crate) use session_policy::session_workspace;
pub(crate) use session_policy::{idle, session};
pub(crate) use workspace_directory::read_workspace_directory;

pub(super) fn routes() -> Router<AppState> {
    routes::build()
}

pub(super) async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, ApiError> + Send + 'static,
) -> Result<T, ApiError> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|_| ApiError("operation failed".to_owned()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[test]
    fn write_targets_reject_symlink_files_and_ancestors() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        assert!(validate_write_target(root.path(), ".blora/memory.md").is_ok());
        symlink(outside.path(), root.path().join(".blora")).unwrap();
        assert!(validate_write_target(root.path(), ".blora/memory.md").is_err());
        std::fs::remove_file(root.path().join(".blora")).unwrap();
        std::fs::create_dir(root.path().join(".blora")).unwrap();
        symlink(
            outside.path().join("missing"),
            root.path().join(".blora/memory.md"),
        )
        .unwrap();
        assert!(validate_write_target(root.path(), ".blora/memory.md").is_err());
    }

    #[test]
    fn crewrouter_model_switch_requires_authenticated_user_without_admin_context() {
        let source = include_str!("workbench/crewrouter.rs");
        let start = source.find("pub(super) async fn set_key_models").unwrap();
        let body = &source[start..];
        assert!(body.contains("let _owner = current_user(&state, &headers)?"));
        assert!(body.contains("set_key_models(&id, &models)"));
    }
}
