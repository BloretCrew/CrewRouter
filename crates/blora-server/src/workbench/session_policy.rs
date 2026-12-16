// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

pub(crate) fn idle(state: &AppState, id: &SessionId) -> Result<(), ApiError> {
    if state
        .cancels
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .contains_key(id.as_str())
        || state
            .runtime
            .show_session(id)?
            .runs
            .iter()
            .any(|run| !run.status.is_terminal() && run.status != blora_types::RunStatus::Paused)
    {
        return Err(ApiError("session is running".to_owned()));
    }
    Ok(())
}

pub(crate) fn session_workspace(
    state: &AppState,
    id: &SessionId,
) -> Result<std::path::PathBuf, ApiError> {
    let workspace = state.runtime.session_workspace_path(id)?;
    super::bounded_path(state, &workspace)
}

pub(crate) fn session(
    state: &AppState,
    headers: &HttpHeaderMap,
    id: &str,
) -> Result<(SessionId, std::path::PathBuf), ApiError> {
    let id = SessionId::parse(id)?;
    ensure_session(state, headers, &id)?;
    let workspace = session_workspace(state, &id)?;
    Ok((id, workspace))
}
