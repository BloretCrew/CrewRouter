// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;
use serde_json::{Value, json};
use std::path::Path as FsPath;
use std::sync::Mutex;

static GIT_LOCK: Mutex<()> = Mutex::new(());

pub(super) async fn git_read(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path((id, action)): Path<(String, String)>,
    Query(query): Query<DiffQuery>,
) -> Result<Json<Value>, ApiError> {
    let (_, path) = session(&state, &headers, &id)?;
    git_workspace(&state, &path)?;
    blocking(move || {
        let _lock = GIT_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let result = match action.as_str() {
            "status" => {
                let status = state.runtime.git_indicator(&path)?;
                json!({"branch": status.branch, "added": status.added, "removed": status.removed, "ahead": status.ahead, "behind": status.behind, "stashes": status.stashes, "clean": status.clean})
            }
            "diff" if query.file.is_some() => json!({"diff": state.runtime.git_file_diff(&path, query.file.as_deref().unwrap_or_default())?}),
            "panel" => {
                let status = state.runtime.git_indicator(&path)?;
                json!({"branch": status.branch, "added": status.added, "removed": status.removed, "ahead": status.ahead, "behind": status.behind, "stashes": status.stashes, "clean": status.clean, "files": git_changed_files(&path)?, "log": state.runtime.git_log(&path)?})
            }
            "log" => json!({"log": state.runtime.git_log(&path)?}),
            "files" | "diff" => {
                let info = state.runtime.workspace_info(&path)?;
                if action == "files" {
                    json!({"status": info.git_status, "numstat": info.git_numstat, "files": git_changed_files(&path)?})
                } else {
                    json!({"diff": info.git_diff})
                }
            }
            _ => return Err(ApiError("unknown Git read action".to_owned())),
        };
        Ok(Json(result))
    })
    .await
}

#[derive(Deserialize)]
pub(super) struct DiffQuery {
    file: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct GitBody {
    #[serde(default)]
    confirmed: bool,
    #[serde(default)]
    message: String,
    #[serde(default)]
    files: Vec<String>,
    direction: Option<String>,
    provider: Option<String>,
    model: Option<String>,
}

pub(super) async fn git_write(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path((id, action)): Path<(String, String)>,
    Json(body): Json<GitBody>,
) -> Result<Json<Value>, ApiError> {
    let (id, path) = session(&state, &headers, &id)?;
    idle(&state, &id)?;
    git_workspace(&state, &path)?;
    if action != "message" && !body.confirmed {
        return Err(ApiError("confirmed: true is required".to_owned()));
    }
    for file in &body.files {
        validate_git_file(file)?;
    }
    if action == "sync" && !matches!(body.direction.as_deref(), Some("pull" | "push")) {
        return Err(ApiError("direction must be pull or push".to_owned()));
    }
    let projection = state.runtime.show_session(&id)?;
    let user = current_user(&state, &headers)?;
    blocking(move || {
        let _lock = GIT_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let output = match action.as_str() {
            "commit" => {
                for file in &body.files {
                    state.runtime.git_file_diff(&path, file)?;
                }
                state
                    .runtime
                    .git_commit_selected(&path, &body.message, &body.files)?
            }
            "sync" => state
                .runtime
                .git_sync(&path, body.direction.as_deref() == Some("pull"))?,
            "message" => state.runtime.generate_git_commit_message_selected(
                &path,
                &body.files,
                &RunOptions {
                    provider: body.provider.or(projection.provider).unwrap_or_default(),
                    model: body.model.or(projection.model).unwrap_or_default(),
                    passport_user_token: user.and_then(|user| {
                        if user
                            .passport_token_expires_at
                            .is_some_and(|at| at <= chrono::Utc::now())
                        {
                            None
                        } else {
                            user.passport_app_token
                        }
                    }),
                    ..RunOptions::default()
                },
            )?,
            _ => return Err(ApiError("unknown Git write action".to_owned())),
        };
        Ok(Json(if action == "message" {
            json!({"message": output})
        } else {
            json!({"output": output})
        }))
    })
    .await
}

fn git_workspace(state: &AppState, path: &FsPath) -> Result<(), ApiError> {
    let root = state
        .workspace
        .canonicalize()
        .map_err(|_| ApiError::forbidden())?;
    for ancestor in path.ancestors() {
        let git = ancestor.join(".git");
        if git.exists() {
            if !ancestor.starts_with(&root)
                || !git.is_dir()
                || !git.canonicalize().is_ok_and(|dir| dir.starts_with(&root))
            {
                return Err(ApiError::forbidden());
            }
            return Ok(());
        }
    }
    Err(ApiError("not a Git repository".to_owned()))
}

fn git_changed_files(path: &FsPath) -> Result<Vec<Value>, ApiError> {
    super::git_status::changed_files(path)
}

fn validate_git_file(file: &str) -> Result<(), ApiError> {
    let path = FsPath::new(file);
    if file.is_empty()
        || file.contains('\0')
        || path
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
        || path.components().any(|part| part.as_os_str() == ".git")
    {
        return Err(ApiError("invalid Git file path".to_owned()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn git_paths_are_literal_relative_files() {
        for path in [
            "",
            ".",
            "../secret",
            "/etc/passwd",
            "src/../../secret",
            ".git/config",
            "a\0b",
        ] {
            assert!(validate_git_file(path).is_err(), "{path:?}");
        }
        for path in ["中文 文件.rs", "-option", "src/file.rs", "a[b]*.txt"] {
            assert!(validate_git_file(path).is_ok(), "{path:?}");
        }
    }

    #[test]
    fn git_changed_files_skip_embedded_repository_directories() {
        let root = tempfile::tempdir().unwrap();
        let embedded = root.path().join("embedded");
        std::fs::create_dir(&embedded).unwrap();
        for dir in [root.path(), embedded.as_path()] {
            let output = blora_runtime::command("git")
                .arg("init")
                .current_dir(dir)
                .output()
                .unwrap();
            assert!(output.status.success());
        }
        std::fs::write(root.path().join("笔记.txt"), "new").unwrap();
        std::fs::write(embedded.join("inner.txt"), "inner").unwrap();
        let files = git_changed_files(root.path()).unwrap_or_else(|error| panic!("{}", error.0));
        let paths = files
            .iter()
            .filter_map(|file| file["path"].as_str())
            .collect::<Vec<_>>();
        assert!(paths.contains(&"笔记.txt"), "{paths:?}");
        assert!(!paths.iter().any(|path| path.ends_with('/')), "{paths:?}");
    }

    #[test]
    fn git_files_are_relative_to_nested_workspace() {
        let root = tempfile::tempdir().unwrap();
        let sub = root.path().join("子 目录");
        std::fs::create_dir(&sub).unwrap();
        let output = blora_runtime::command("git")
            .arg("init")
            .current_dir(root.path())
            .output()
            .unwrap();
        assert!(output.status.success());
        std::fs::write(sub.join("文件\".txt"), "new").unwrap();
        std::fs::write(root.path().join("outside.txt"), "not in workspace").unwrap();
        let files = git_changed_files(&sub).unwrap_or_else(|error| panic!("{}", error.0));
        assert_eq!(
            files,
            vec![json!({"path":"文件\".txt", "old_path":null, "status":"??"})]
        );
    }
}
