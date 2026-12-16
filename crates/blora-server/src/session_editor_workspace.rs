// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Validation for persisted TUI editor workspace state.

use super::ApiError;
use serde::Deserialize;

#[derive(Deserialize)]
pub(super) struct SessionEditorWorkspaceBody {
    pub state: String,
}

pub(super) fn validate_editor_workspace_state(state: &str) -> Result<(), ApiError> {
    if state.len() > 128 * 1024 {
        return Err(ApiError(
            "editor workspace state exceeds 128 KiB".to_owned(),
        ));
    }
    let value: serde_json::Value = serde_json::from_str(state)
        .map_err(|_| ApiError("editor workspace state must be valid JSON".to_owned()))?;
    if value["version"].as_u64() != Some(1) {
        return Err(ApiError(
            "unsupported editor workspace state version".to_owned(),
        ));
    }
    let safe_relative = |value: &serde_json::Value| {
        let path = std::path::Path::new(value.as_str()?);
        (!path.as_os_str().is_empty()
            && !path.is_absolute()
            && path
                .components()
                .all(|component| matches!(component, std::path::Component::Normal(_)))
            && !path
                .components()
                .any(|component| component.as_os_str() == ".git"))
        .then_some(())
    };
    if let Some(active) = value.get("active").filter(|active| !active.is_null())
        && safe_relative(active).is_none()
    {
        return Err(ApiError(
            "editor workspace active path is invalid".to_owned(),
        ));
    }
    if let Some(documents) = value.get("documents") {
        let Some(documents) = documents.as_array() else {
            return Err(ApiError(
                "editor workspace documents must be an array".to_owned(),
            ));
        };
        if documents.len() > 64 {
            return Err(ApiError(
                "editor workspace has more than 64 documents".to_owned(),
            ));
        }
        if documents
            .iter()
            .any(|document| safe_relative(&document["path"]).is_none())
        {
            return Err(ApiError(
                "editor workspace document path is invalid".to_owned(),
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_versioned_relative_workspace_state() {
        assert!(
            validate_editor_workspace_state(
                r#"{"version":1,"active":"src/main.rs","documents":[{"path":"src/main.rs"}]}"#
            )
            .is_ok()
        );
    }

    #[test]
    fn rejects_invalid_version_and_unsafe_paths() {
        for state in [
            r#"{"version":2}"#,
            r#"{"version":1,"active":"../secret"}"#,
            r#"{"version":1,"documents":[{"path":".git/config"}]}"#,
        ] {
            assert!(validate_editor_workspace_state(state).is_err(), "{state}");
        }
    }

    #[test]
    fn enforces_workspace_state_size_and_document_limit() {
        assert!(validate_editor_workspace_state(&" ".repeat(128 * 1024 + 1)).is_err());
        let documents = (0..65)
            .map(|_| r#"{"path":"src/file.rs"}"#)
            .collect::<Vec<_>>()
            .join(",");
        let state = format!(r#"{{"version":1,"documents":[{documents}]}}"#);
        assert!(validate_editor_workspace_state(&state).is_err());
    }
}
