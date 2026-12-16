// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session cwd changes requested by the git worktree tool.

use super::*;

impl Runtime {
    pub(super) fn execution_workspace(
        &self,
        workspace: &str,
        session_id: &SessionId,
        requested: bool,
    ) -> Result<(Option<WorktreeHandle>, String)> {
        if requested && !self.config.features.worktree {
            return Err(BloraError::Policy(
                "worktree execution is disabled for this agent profile".to_owned(),
            ));
        }
        let worktree =
            if self.config.features.worktree && (requested || self.config.worktree_enabled()) {
                WorktreeHandle::create(workspace, session_id.as_str()).ok()
            } else {
                None
            };
        let exec_root = worktree
            .as_ref()
            .map(|handle| handle.path().display().to_string())
            .unwrap_or_else(|| workspace.to_owned());
        Ok((worktree, exec_root))
    }

    pub(super) fn worktree_session(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        action: &str,
        arguments: &Value,
        backend: &LocalBackend,
    ) -> Result<String> {
        let cwd = if action == "exit" {
            ".".to_owned()
        } else {
            let path = arguments
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| BloraError::Other("worktree enter needs path".to_owned()))?;
            let resolved = backend.policy().resolve(path)?;
            if !resolved.is_dir() {
                return Err(BloraError::Other(format!(
                    "worktree enter target is not a directory: {path}"
                )));
            }
            resolved
                .strip_prefix(backend.policy().workspace())
                .map(|relative| relative.to_string_lossy().replace('\\', "/"))
                .map_err(|_| BloraError::Policy("worktree escapes workspace".to_owned()))?
        };
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::SessionCwdChanged(SessionCwdChanged { cwd: cwd.clone() }),
        )?;
        Ok(if action == "exit" {
            "exited worktree; shell cwd is the workspace root".to_owned()
        } else {
            format!("entered worktree; shell cwd is {cwd}")
        })
    }
}
