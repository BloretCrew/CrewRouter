// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Machine-readable Git status snapshot collection.

use super::{GitIndicator, LocalBackend, command, parse_git_indicator, relative_slashes};
use blora_types::{BloraError, Result};
use std::path::{Path, PathBuf};

impl LocalBackend {
    pub(super) fn git_mutate(&self, args: &[&str]) -> Result<String> {
        let output = command("git")
            .args(args)
            .current_dir(self.policy.workspace())
            .output()
            .map_err(BloraError::exec)?;
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        if !output.status.success() {
            return Err(BloraError::Exec(text));
        }
        Ok(text)
    }

    pub(super) fn git(&self, args: &[&str]) -> Result<String> {
        let output = command("git")
            .args(args)
            .current_dir(self.policy.workspace())
            .output()
            .map_err(BloraError::exec)?;
        let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
        if !output.stderr.is_empty() {
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(&String::from_utf8_lossy(&output.stderr));
        }
        if text.trim().is_empty() {
            text = "(clean)".to_owned();
        }
        Ok(text)
    }

    pub fn git_commit_context(&self) -> Result<String> {
        self.policy
            .require(self.policy.file_read(), "git_commit_context")?;
        let diff = self.git_mutate(&["diff", "--no-ext-diff", "HEAD", "--"])?;
        let untracked = self.git_mutate(&["ls-files", "--others", "--exclude-standard"])?;
        let mut context = String::new();
        context.push_str("Tracked changes:\n");
        context.push_str(&diff.chars().take(16000).collect::<String>());
        context.push_str("\nUntracked file names:\n");
        context.push_str(&untracked.chars().take(2000).collect::<String>());
        if diff.trim().is_empty() && untracked.trim().is_empty() {
            return Err(BloraError::Exec("没有可用于生成提交信息的变更".to_owned()));
        }
        Ok(context)
    }

    pub fn git_sync(&self, pull: bool) -> Result<String> {
        self.policy.require(self.policy.file_write(), "git_sync")?;
        let upstream = self.git_mutate(&[
            "rev-parse",
            "--abbrev-ref",
            "--symbolic-full-name",
            "@{upstream}",
        ])?;
        let upstream = upstream.trim();
        let (remote, branch) = upstream
            .split_once('/')
            .ok_or_else(|| BloraError::Exec("无法识别当前分支的上游分支".to_owned()))?;
        if pull {
            let status = self.git_mutate(&["status", "--porcelain"])?;
            if !status.trim().is_empty() {
                return Err(BloraError::Exec(
                    "工作区存在未提交更改，请先提交或暂存后拉取".to_owned(),
                ));
            }
            self.git_mutate(&["pull", "--ff-only", "--", remote, branch])
        } else {
            self.git_mutate(&["push", "--", remote, &format!("HEAD:{branch}")])
        }
    }

    pub fn git_commit_selected(&self, message: &str, selected: &[String]) -> Result<String> {
        self.policy
            .require(self.policy.file_write(), "git_commit_selected")?;
        if message.trim().is_empty() {
            return Err(BloraError::Exec("commit message is empty".to_owned()));
        }
        if selected.is_empty() {
            return Err(BloraError::Exec("没有勾选要提交的文件".to_owned()));
        }
        let mut args = vec![
            "--literal-pathspecs",
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
        ];
        args.extend(selected.iter().map(String::as_str));
        let files = self.git_mutate(&args)?;
        let to_stage: Vec<&str> = files.split('\0').filter(|path| !path.is_empty()).collect();
        if !to_stage.is_empty() {
            let mut args = vec!["--literal-pathspecs", "add", "--"];
            args.extend(to_stage);
            self.git_mutate(&args)?;
        }
        let mut args = vec![
            "--literal-pathspecs",
            "commit",
            "-m",
            message.trim(),
            "--only",
            "--",
        ];
        args.extend(selected.iter().map(String::as_str));
        self.git_mutate(&args)
    }

    pub fn git_worktree(&self, action: &str, path: Option<&str>) -> Result<String> {
        match action {
            "list" | "" => {
                self.policy
                    .require(self.policy.file_read(), "git_worktree")?;
                self.git(&["worktree", "list"])
            }
            "add" => {
                let path =
                    path.ok_or_else(|| BloraError::Exec("worktree add needs path".to_owned()))?;
                self.policy.require(
                    self.policy.file_write(),
                    &format!("git worktree add {path}"),
                )?;
                let resolved = self.resolve_for_write(path)?;
                self.git(&[
                    "worktree",
                    "add",
                    "--detach",
                    &resolved.display().to_string(),
                    "HEAD",
                ])
            }
            "remove" => {
                let path =
                    path.ok_or_else(|| BloraError::Exec("worktree remove needs path".to_owned()))?;
                self.policy.require(
                    self.policy.file_write(),
                    &format!("git worktree remove {path}"),
                )?;
                let resolved = self.resolve_for_write(path)?;
                self.git(&["worktree", "remove", &resolved.display().to_string()])
            }
            other => Err(BloraError::Exec(format!(
                "unknown git_worktree action: {other}"
            ))),
        }
    }

    pub fn git_status(&self) -> Result<String> {
        self.policy.require(self.policy.file_read(), "git_status")?;
        self.git(&["status", "--short", "--branch"])
    }

    pub fn git_branch_counts(&self) -> Result<String> {
        self.policy
            .require(self.policy.file_read(), "git_branch_counts")?;
        self.git(&[
            "status",
            "--porcelain=v2",
            "--branch",
            "--untracked-files=no",
        ])
    }

    pub fn git_diff(&self) -> Result<String> {
        self.policy.require(self.policy.file_read(), "git_diff")?;
        self.git(&["diff", "--stat", "HEAD"])
    }

    pub fn git_numstat(&self) -> Result<String> {
        self.policy
            .require(self.policy.file_read(), "git_numstat")?;
        self.git(&["diff", "--numstat", "HEAD"])
    }

    /// Diff for the agent tool. `staged` compares the index with HEAD; otherwise
    /// the working tree is compared with HEAD. `stat` returns only the summary.
    /// `path` limits the diff to one workspace path.
    pub fn git_diff_with(&self, staged: bool, stat: bool, path: Option<&str>) -> Result<String> {
        self.policy.require(self.policy.file_read(), "git_diff")?;
        let mut args: Vec<String> = vec!["diff".into(), "--no-color".into()];
        if staged {
            args.push("--cached".into());
        } else {
            args.push("HEAD".into());
        }
        if stat {
            args.push("--stat".into());
        }
        if let Some(path) = path
            .map(str::trim)
            .filter(|path| !path.is_empty() && *path != ".")
        {
            args.push("--".into());
            args.push(self.workspace_pathspec(path)?);
        }
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.git(&refs)
    }

    /// Linear commit history for the agent tool, newest first.
    pub fn git_log_with(&self, limit: usize, path: Option<&str>) -> Result<String> {
        self.policy.require(self.policy.file_read(), "git_log")?;
        let limit = format!("-{}", limit.clamp(1, 200));
        let mut args: Vec<String> = vec![
            "log".into(),
            "--color=never".into(),
            limit,
            "--date=short".into(),
            "--format=%h %ad %an %s".into(),
        ];
        if let Some(path) = path
            .map(str::trim)
            .filter(|path| !path.is_empty() && *path != ".")
        {
            args.push("--".into());
            args.push(self.workspace_pathspec(path)?);
        }
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.git(&refs)
    }

    fn workspace_pathspec(&self, path: &str) -> Result<String> {
        let resolved = self.policy.resolve(path)?;
        let relative = resolved
            .strip_prefix(self.policy.workspace())
            .map_err(|_| BloraError::Policy(format!("path outside workspace: {path}")))?;
        let text = relative.to_string_lossy().into_owned();
        Ok(if text.is_empty() {
            ".".to_owned()
        } else {
            text
        })
    }

    pub fn git_log(&self) -> Result<String> {
        self.policy.require(self.policy.file_read(), "git_log")?;
        self.git(&[
            "log",
            "--graph",
            "--all",
            "--topo-order",
            "--decorate=short",
            "--color=never",
            "-100",
            "--oneline",
        ])
    }

    pub fn git_branch(&self) -> Result<String> {
        self.policy.require(self.policy.file_read(), "git_branch")?;
        self.git(&["branch", "-vv"])
    }

    pub fn git_stashes(&self) -> Result<String> {
        self.policy
            .require(self.policy.file_read(), "git_stashes")?;
        self.git(&["stash", "list", "--format=%gd"])
    }

    /// Full file patch, including staged and unstaged changes.
    pub fn git_file_diff(&self, file: &str) -> Result<String> {
        use std::path::Component;

        let invalid_path = || BloraError::Policy("invalid Git file path".to_owned());
        let workspace = self.policy.workspace();
        let requested = Path::new(file);
        let relative = if requested.is_absolute() {
            requested
                .strip_prefix(workspace)
                .map_err(|_| invalid_path())?
        } else {
            requested
        };
        if relative.as_os_str().is_empty()
            || relative
                .components()
                .any(|part| !matches!(part, Component::Normal(_) | Component::CurDir))
        {
            return Err(invalid_path());
        }
        let relative: PathBuf = relative
            .components()
            .filter(|part| matches!(part, Component::Normal(_)))
            .map(|part| part.as_os_str())
            .collect();
        let label = relative_slashes(&relative, Path::new(""));
        if label.is_empty() {
            return Err(invalid_path());
        }
        self.policy
            .require(self.policy.file_read_path(&label), "git_file_diff")?;
        let mut candidate = workspace.to_path_buf();
        for part in relative.components() {
            candidate.push(part.as_os_str());
            match candidate.canonicalize() {
                Ok(resolved) if !resolved.starts_with(workspace) => return Err(invalid_path()),
                Ok(_) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    if std::fs::symlink_metadata(&candidate).is_ok() {
                        return Err(invalid_path());
                    }
                }
                Err(_) => return Err(invalid_path()),
            }
        }
        if candidate.is_dir() {
            return Err(invalid_path());
        }

        let run = |args: &[&str], diff: bool| -> Result<std::process::Output> {
            let output = command("git")
                .args(args)
                .current_dir(workspace)
                .env("LC_ALL", "C")
                .env("GIT_LITERAL_PATHSPECS", "1")
                .output()
                .map_err(|_| BloraError::Exec("could not run Git file diff".to_owned()))?;
            if !output.status.success() && !(diff && output.status.code() == Some(1)) {
                return Err(BloraError::Exec("Git file diff failed".to_owned()));
            }
            Ok(output)
        };
        let indexed = run(&["ls-files", "--cached", "-z", "--", &label], false)?;
        let head = command("git")
            .args(["rev-parse", "--verify", "HEAD"])
            .current_dir(workspace)
            .output()
            .map_err(|_| BloraError::Exec("could not resolve Git HEAD".to_owned()))?
            .status
            .success();
        if indexed
            .stdout
            .split(|byte| *byte == 0)
            .any(|entry| !entry.is_empty() && entry != label.as_bytes())
        {
            return Err(invalid_path());
        }
        let committed = if head {
            let tree = run(&["ls-tree", "-z", "HEAD", "--", &label], false)?;
            if tree.stdout.starts_with(b"040000 tree ") {
                return Err(invalid_path());
            }
            !tree.stdout.is_empty()
        } else {
            false
        };
        let patch = |extra: &[&str]| -> Result<String> {
            let mut args = vec![
                "diff",
                "--patch",
                "--no-ext-diff",
                "--no-textconv",
                "--color=never",
                "--no-renames",
                "--no-relative",
                "--src-prefix=a/",
                "--dst-prefix=b/",
            ];
            args.extend_from_slice(extra);
            args.extend_from_slice(&["--", &label]);
            Ok(String::from_utf8_lossy(&run(&args, true)?.stdout).into_owned())
        };
        if !indexed.stdout.is_empty() || committed {
            if head {
                patch(&["HEAD"])
            } else {
                let mut text = patch(&["--cached"])?;
                text.push_str(&patch(&[])?);
                Ok(text)
            }
        } else if candidate.exists() {
            let output = run(
                &[
                    "diff",
                    "--patch",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--color=never",
                    "--no-index",
                    "--src-prefix=a/",
                    "--dst-prefix=b/",
                    "--",
                    "/dev/null",
                    &label,
                ],
                true,
            )?;
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        } else {
            Ok(String::new())
        }
    }

    /// Header-sized Git snapshot. Three commands, no diff, log, or directory listing.
    /// Fails when `path` is not a Git work tree so callers can hide the indicator.
    pub fn git_indicator(&self) -> Result<GitIndicator> {
        self.policy
            .require(self.policy.file_read(), "git_indicator")?;
        let status = self.git_strict(&[
            "status",
            "--porcelain=v2",
            "--branch",
            "--untracked-files=normal",
        ])?;
        let numstat = self
            .git_strict(&["diff", "--numstat", "HEAD"])
            .unwrap_or_default();
        let stashes = self
            .git_strict(&["stash", "list", "--format=%gd"])
            .unwrap_or_default();
        Ok(parse_git_indicator(&status, &numstat, &stashes))
    }

    fn git_strict(&self, args: &[&str]) -> Result<String> {
        let output = command("git")
            .args(args)
            .current_dir(self.policy.workspace())
            .env("LC_ALL", "C")
            .output()
            .map_err(BloraError::exec)?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr);
            let text = err.trim();
            return Err(BloraError::Exec(if text.is_empty() {
                "git failed".to_owned()
            } else {
                text.to_owned()
            }));
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }
}
