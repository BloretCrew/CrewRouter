// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Local process and filesystem backend. All paths are resolved through policy.

use blora_policy::Policy;
mod attachment;
mod backend;
mod filesystem;
mod git_api;
mod git_status;
mod glob;
mod grep;
mod host;
mod isolation;
mod media;
mod path_policy;
mod process;
mod shell_api;
mod shell_cwd;
mod shell_process;
mod worktree;

pub use attachment::{AttachmentStore, image_mime_for};
pub use backend::ExecutionBackend;
pub use grep::{GrepOptions, OutputMode};

pub use git_status::{GitIndicator, parse_git_indicator};
pub use glob::glob_match;
pub use host::{
    HostShell, command, host_shell, open_url, path_is_absolute, quote, shell_command, terminate_pid,
};
pub use isolation::{Isolation, remote_command, remote_host, remote_root};
pub use process::{
    ProcessInfo, kill_process, kill_session_process, process_infos, session_process_info,
    session_process_infos,
};
pub use shell_api::{ShellKind, ShellOutput};
pub use shell_cwd::{CdTarget, join_cwd, plain_cd_target, shell_cwd_after};
pub use worktree::WorktreeHandle;

#[derive(Clone, Debug)]
pub struct LocalBackend {
    policy: Policy,
    process_session: Option<blora_types::SessionId>,
    isolation: Isolation,
    pub(crate) pty_enabled: bool,
}

impl LocalBackend {
    #[must_use]
    pub fn new(policy: Policy) -> Self {
        Self {
            policy,
            process_session: None,
            isolation: Isolation::Local,
            pty_enabled: false,
        }
    }

    #[must_use]
    pub fn with_process_session(mut self, id: &blora_types::SessionId) -> Self {
        self.process_session = Some(id.clone());
        self
    }

    #[must_use]
    pub fn with_isolation(mut self, isolation: Isolation) -> Self {
        self.isolation = isolation;
        self
    }

    #[must_use]
    pub fn with_pty_enabled(mut self, enabled: bool) -> Self {
        self.pty_enabled = enabled;
        self
    }

    #[must_use]
    pub fn policy(&self) -> &Policy {
        &self.policy
    }

    #[must_use]
    pub fn isolation(&self) -> Isolation {
        self.isolation
    }
}

pub(crate) use path_policy::{MAX_GLOB_MATCHES, relative_slashes, should_skip};

#[cfg(test)]
mod tests {
    use super::*;
    use blora_policy::Policy;
    use blora_types::{BloraError, CancelToken};
    use std::path::Path;
    use std::process::Command;
    use std::thread;
    use std::time::Duration;

    fn diff_repo() -> (tempfile::TempDir, LocalBackend) {
        let dir = tempfile::tempdir().unwrap();
        repo_git(dir.path(), &["init", "-q"]);
        repo_git(dir.path(), &["config", "user.name", "Diff Test"]);
        repo_git(
            dir.path(),
            &["config", "user.email", "diff@example.invalid"],
        );
        let backend = LocalBackend::new(Policy::new(dir.path(), true).unwrap());
        (dir, backend)
    }

    #[test]
    fn agent_git_diff_and_log_take_parameters() {
        let (dir, backend) = diff_repo();
        backend.write_file("a.txt", "one\n").unwrap();
        backend.write_file("b.txt", "bee\n").unwrap();
        repo_git(dir.path(), &["add", "."]);
        repo_git(dir.path(), &["commit", "-q", "-m", "first commit"]);
        backend.write_file("a.txt", "two\n").unwrap();
        backend.write_file("b.txt", "buzz\n").unwrap();
        repo_git(dir.path(), &["add", "b.txt"]);

        let full = backend.git_diff_with(false, false, None).unwrap();
        assert!(full.contains("-one\n+two"), "{full}");
        assert!(full.contains("b.txt"));
        let only_a = backend.git_diff_with(false, false, Some("a.txt")).unwrap();
        assert!(only_a.contains("a.txt") && !only_a.contains("b.txt"));
        let staged = backend.git_diff_with(true, false, None).unwrap();
        assert!(staged.contains("+buzz") && !staged.contains("a.txt"));
        let stat = backend.git_diff_with(false, true, None).unwrap();
        assert!(!stat.contains("@@") && stat.contains("a.txt"));
        assert!(backend.git_diff_with(false, false, Some("../x")).is_err());

        let log = backend.git_log_with(5, Some("a.txt")).unwrap();
        assert!(
            log.contains("first commit") && log.contains("Diff Test"),
            "{log}"
        );
        assert_eq!(log.lines().count(), 1);
    }

    fn repo_git(path: &Path, args: &[&str]) {
        let output = Command::new("git")
            .args(args)
            .current_dir(path)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn repo_git_text(path: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .args(args)
            .current_dir(path)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    }

    #[test]
    fn git_commit_selected_handles_staged_deletion_with_missing_parent() {
        let (dir, backend) = diff_repo();
        let path = "node_modules/axios/dist/axios.js.map";
        backend.write_file(path, "map\n").unwrap();
        repo_git(dir.path(), &["add", "."]);
        repo_git(dir.path(), &["commit", "-qm", "initial"]);
        repo_git(dir.path(), &["rm", path]);
        assert!(!dir.path().join("node_modules").exists());

        backend
            .git_commit_selected("remove map", &[path.to_owned()])
            .unwrap();

        assert_eq!(
            repo_git_text(dir.path(), &["show", "--format=", "--name-status", "HEAD"]),
            format!("D\t{path}\n")
        );
        assert!(repo_git_text(dir.path(), &["status", "--porcelain"]).is_empty());
    }

    #[test]
    fn git_commit_selected_mixes_deletions_and_preserves_excluded_changes() {
        let (dir, backend) = diff_repo();
        for path in [
            "staged-delete.txt",
            "unstaged-delete.txt",
            "edit.txt",
            "other.txt",
        ] {
            backend.write_file(path, "original\n").unwrap();
        }
        repo_git(dir.path(), &["add", "."]);
        repo_git(dir.path(), &["commit", "-qm", "initial"]);
        repo_git(dir.path(), &["rm", "staged-delete.txt"]);
        std::fs::remove_file(dir.path().join("unstaged-delete.txt")).unwrap();
        backend.write_file("edit.txt", "updated\n").unwrap();
        backend.write_file("new.txt", "new\n").unwrap();
        backend.write_file("other.txt", "staged other\n").unwrap();
        repo_git(dir.path(), &["add", "other.txt"]);
        backend.write_file("other.txt", "working other\n").unwrap();

        backend
            .git_commit_selected(
                "selected changes",
                &[
                    "staged-delete.txt",
                    "unstaged-delete.txt",
                    "edit.txt",
                    "new.txt",
                ]
                .map(str::to_owned),
            )
            .unwrap();

        assert_eq!(
            repo_git_text(dir.path(), &["show", "--format=", "--name-status", "HEAD"]),
            "M\tedit.txt\nA\tnew.txt\nD\tstaged-delete.txt\nD\tunstaged-delete.txt\n"
        );
        assert_eq!(
            repo_git_text(dir.path(), &["status", "--porcelain"]),
            "MM other.txt\n"
        );
        assert_eq!(
            repo_git_text(dir.path(), &["show", "HEAD:other.txt"]),
            "original\n"
        );
        assert_eq!(
            repo_git_text(dir.path(), &["show", ":other.txt"]),
            "staged other\n"
        );
        assert_eq!(backend.read_file("other.txt").unwrap(), "working other\n");
    }

    #[test]
    fn git_commit_selected_treats_paths_literally_on_initial_commit() {
        let (dir, backend) = diff_repo();
        backend.write_file("new [file].txt", "selected\n").unwrap();
        backend.write_file("new f.txt", "excluded\n").unwrap();
        repo_git(dir.path(), &["add", "new f.txt"]);

        backend
            .git_commit_selected("initial", &["new [file].txt".to_owned()])
            .unwrap();

        assert_eq!(
            repo_git_text(dir.path(), &["ls-tree", "--name-only", "HEAD"]),
            "new [file].txt\n"
        );
        assert_eq!(
            repo_git_text(dir.path(), &["status", "--porcelain"]),
            "A  \"new f.txt\"\n"
        );
    }

    #[test]
    fn git_file_diff_combines_staged_and_unstaged_without_other_files() {
        let (dir, backend) = diff_repo();
        backend.write_file("tracked.txt", "original\n").unwrap();
        repo_git(dir.path(), &["add", "."]);
        repo_git(dir.path(), &["commit", "-qm", "initial"]);
        assert_eq!(backend.git_file_diff("tracked.txt").unwrap(), "");
        backend.write_file("tracked.txt", "staged\n").unwrap();
        assert!(
            backend
                .git_file_diff("tracked.txt")
                .unwrap()
                .contains("-original\n+staged")
        );
        repo_git(dir.path(), &["add", "tracked.txt"]);
        assert!(
            backend
                .git_file_diff("tracked.txt")
                .unwrap()
                .contains("-original\n+staged")
        );
        backend.write_file("tracked.txt", "working\n").unwrap();
        backend
            .write_file("other.txt", "must not appear\n")
            .unwrap();
        let diff = backend.git_file_diff("tracked.txt").unwrap();
        assert!(diff.contains("@@"));
        assert!(diff.contains("-original\n+working\n"));
        assert!(!diff.contains("staged"));
        assert!(!diff.contains("other.txt"));
        assert!(!diff.contains(&dir.path().display().to_string()));
        assert!(backend.git_diff().unwrap().contains("tracked.txt"));
        assert!(!backend.git_diff().unwrap().contains("@@"));
        assert_eq!(backend.git_file_diff("./tracked.txt").unwrap(), diff);
        // Canonicalize because /var is a symlink to /private/var on macOS and
        // the policy compares against the canonical workspace root.
        let absolute = dir.path().join("tracked.txt").canonicalize().unwrap();
        assert_eq!(
            backend.git_file_diff(absolute.to_str().unwrap()).unwrap(),
            diff
        );
    }

    #[test]
    fn git_file_diff_untracked_is_complete_and_literal() {
        let (dir, backend) = diff_repo();
        let contents = format!("{}last line\n", "long line\n".repeat(120_000));
        backend.write_file("new [file].txt", &contents).unwrap();
        backend.write_file("new f.txt", "unrelated\n").unwrap();
        let diff = backend.git_file_diff("new [file].txt").unwrap();
        assert!(diff.contains("--- /dev/null"));
        assert!(diff.contains("+last line\n"));
        assert_eq!(
            diff.lines().filter(|line| *line == "+long line").count(),
            120_000
        );
        assert!(!diff.contains("unrelated"));
        assert!(!diff.contains(&dir.path().display().to_string()));
    }

    #[test]
    fn git_file_diff_handles_deleted_files_and_missing_parents() {
        let (dir, backend) = diff_repo();
        backend.write_file("sub/deleted.txt", "removed\n").unwrap();
        repo_git(dir.path(), &["add", "."]);
        repo_git(dir.path(), &["commit", "-qm", "initial"]);
        std::fs::remove_dir_all(dir.path().join("sub")).unwrap();
        assert!(backend.git_file_diff("sub").is_err());
        let diff = backend.git_file_diff("sub/deleted.txt").unwrap();
        assert!(diff.contains("deleted file mode"));
        assert!(diff.contains("-removed"));
        repo_git(dir.path(), &["add", "-u"]);
        assert_eq!(backend.git_file_diff("sub/deleted.txt").unwrap(), diff);
    }

    #[test]
    fn git_file_diff_shows_both_sides_of_renamed_paths() {
        let (dir, backend) = diff_repo();
        backend.write_file("old.txt", "renamed\n").unwrap();
        repo_git(dir.path(), &["add", "."]);
        repo_git(dir.path(), &["commit", "-qm", "initial"]);
        repo_git(dir.path(), &["mv", "old.txt", "new.txt"]);
        let old = backend.git_file_diff("old.txt").unwrap();
        let new = backend.git_file_diff("new.txt").unwrap();
        assert!(old.contains("-renamed"));
        assert!(!old.contains("new.txt"));
        assert!(new.contains("+renamed"));
        assert!(!new.contains("old.txt"));
    }

    #[test]
    fn git_file_diff_unborn_includes_index_and_worktree_patches() {
        let (dir, backend) = diff_repo();
        backend.write_file("new.txt", "staged\n").unwrap();
        repo_git(dir.path(), &["add", "new.txt"]);
        backend.write_file("new.txt", "working\n").unwrap();
        let diff = backend.git_file_diff("new.txt").unwrap();
        assert!(diff.contains("--- /dev/null"));
        assert!(diff.contains("+staged"));
        assert!(diff.contains("-staged\n+working"));
        std::fs::remove_file(dir.path().join("new.txt")).unwrap();
        assert!(
            backend
                .git_file_diff("new.txt")
                .unwrap()
                .contains("-staged")
        );
    }

    #[test]
    fn git_file_diff_describes_binary_files() {
        let (dir, backend) = diff_repo();
        std::fs::write(dir.path().join("binary.dat"), b"before\0data").unwrap();
        assert!(
            backend
                .git_file_diff("binary.dat")
                .unwrap()
                .contains("Binary files")
        );
        repo_git(dir.path(), &["add", "."]);
        repo_git(dir.path(), &["commit", "-qm", "initial"]);
        std::fs::write(dir.path().join("binary.dat"), b"after\0data").unwrap();
        let diff = backend.git_file_diff("binary.dat").unwrap();
        assert!(diff.contains("Binary files"));
        assert!(!diff.contains(&dir.path().display().to_string()));
    }

    #[test]
    fn git_file_diff_rejects_traversal_and_directory_pathspecs() {
        let (_dir, backend) = diff_repo();
        for file in [
            "../outside",
            "sub/../../outside",
            "",
            ".",
            "./",
            ":(glob)*",
            "sub/../file",
        ] {
            let result = backend.git_file_diff(file);
            if file == ":(glob)*" {
                assert_eq!(result.unwrap(), "");
            } else {
                assert!(result.is_err(), "accepted {file}");
            }
        }
        let outside = tempfile::tempdir().unwrap();
        assert!(
            backend
                .git_file_diff(outside.path().join("missing").to_str().unwrap())
                .is_err()
        );
        assert_eq!(backend.git_file_diff("missing.txt").unwrap(), "");
    }

    #[cfg(unix)]
    #[test]
    fn git_file_diff_rejects_symlinks_to_outside_even_for_deleted_children() {
        let (dir, backend) = diff_repo();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret.txt"), "secret outside\n").unwrap();
        std::os::unix::fs::symlink(outside.path(), dir.path().join("link")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("missing"), dir.path().join("dangling"))
            .unwrap();
        for file in [
            "link/secret.txt",
            "link/deleted.txt",
            "dangling",
            "dangling/deleted.txt",
        ] {
            let err = backend.git_file_diff(file).unwrap_err().to_string();
            assert!(!err.contains(&outside.path().display().to_string()));
            assert!(!err.contains("secret outside"));
        }
    }

    #[test]
    fn git_file_diff_disables_external_diff_and_textconv() {
        let (dir, backend) = diff_repo();
        backend
            .write_file(".gitattributes", "*.txt diff=blocked\n")
            .unwrap();
        backend.write_file("file.txt", "before\n").unwrap();
        repo_git(dir.path(), &["add", "."]);
        repo_git(dir.path(), &["commit", "-qm", "initial"]);
        repo_git(
            dir.path(),
            &["config", "diff.blocked.command", "not-a-real-diff-command"],
        );
        repo_git(
            dir.path(),
            &[
                "config",
                "diff.blocked.textconv",
                "not-a-real-textconv-command",
            ],
        );
        repo_git(dir.path(), &["config", "color.ui", "always"]);
        backend.write_file("file.txt", "after\n").unwrap();
        let diff = backend.git_file_diff("file.txt").unwrap();
        assert!(diff.contains("-before\n+after"));
        assert!(!diff.contains('\u{1b}'));
    }

    #[test]
    fn reads_and_writes_inside_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let policy = Policy::new(dir.path(), true).unwrap();
        let backend = LocalBackend::new(policy);
        backend.write_file("notes.txt", "hello").unwrap();
        assert_eq!(backend.read_file("notes.txt").unwrap(), "hello");
        assert!(backend.list_dir(".").unwrap().contains("notes.txt"));
        assert!(backend.search("hello", None).unwrap().contains("notes.txt"));
        backend
            .apply_patch("notes.txt", "hello", "hallo", false)
            .unwrap();
        assert_eq!(backend.read_file("notes.txt").unwrap(), "hallo");
    }

    #[test]
    fn glob_and_search_include_filter_files() {
        let dir = tempfile::tempdir().unwrap();
        let policy = Policy::new(dir.path(), true).unwrap();
        let backend = LocalBackend::new(policy);
        backend.write_file("src/lib.rs", "fn hit() {}\n").unwrap();
        backend
            .write_file("src/deep/more.rs", "fn hit() {}\n")
            .unwrap();
        backend.write_file("notes/hit.md", "hit\n").unwrap();
        backend
            .write_file("target/skip.rs", "fn hit() {}\n")
            .unwrap();

        let only_md = backend.search_with("hit", None, Some("*.md"), 10).unwrap();
        assert!(only_md.contains("notes/hit.md"));
        assert!(!only_md.contains("lib.rs"));
        let capped = backend.search_with("hit", None, None, 1).unwrap();
        assert!(capped.contains("truncated at 1 matches"));
    }

    #[test]
    fn apply_patch_requires_unique_match() {
        let dir = tempfile::tempdir().unwrap();
        let policy = Policy::new(dir.path(), true).unwrap();
        let backend = LocalBackend::new(policy);
        backend.write_file("a.txt", "x\nx\n").unwrap();
        let err = backend.apply_patch("a.txt", "x", "y", false).unwrap_err();
        assert!(err.to_string().contains("matches 2 places"));
        assert_eq!(backend.apply_patch("a.txt", "x", "y", true).unwrap(), 2);
        assert_eq!(backend.read_file("a.txt").unwrap(), "y\ny\n");
        assert!(backend.apply_patch("a.txt", "zzz", "y", false).is_err());
    }

    #[test]
    fn cancellation_stops_long_foreground_command() {
        let dir = tempfile::tempdir().unwrap();
        let backend = LocalBackend::new(Policy::new(dir.path(), true).unwrap());
        let token = CancelToken::new();
        let cancel = token.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(100));
            cancel.cancel();
        });
        let command = if host_shell() == HostShell::Cmd {
            "ping -n 30 127.0.0.1 >NUL"
        } else if host_shell() == HostShell::PowerShell {
            "Start-Sleep -Seconds 30"
        } else {
            "sleep 30"
        };
        let result =
            backend.shell_prepared_cancellable(command, ".", ShellKind::Foreground(None), &token);
        assert!(matches!(result, Err(BloraError::Cancelled)), "{result:?}");
    }

    #[cfg(unix)]
    #[test]
    fn cancellation_terminates_descendant_processes_in_the_group() {
        let dir = tempfile::tempdir().unwrap();
        let backend = LocalBackend::new(Policy::new(dir.path(), true).unwrap());
        let token = CancelToken::new();
        let cancel = token.clone();
        let marker = dir.path().join("orphan-survived");
        let command = format!(
            "(sleep 1; printf survived > {}) & sleep 30",
            marker.display()
        );
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(200));
            cancel.cancel();
        });
        let result =
            backend.shell_prepared_cancellable(&command, ".", ShellKind::Foreground(None), &token);
        assert!(matches!(result, Err(BloraError::Cancelled)), "{result:?}");
        thread::sleep(Duration::from_millis(1_200));
        assert!(
            !marker.exists(),
            "descendant process escaped the terminated process group"
        );
    }

    #[cfg(unix)]
    #[test]
    fn cancellation_and_timeout_stop_descendants_holding_inherited_shell_pipes() {
        let dir = tempfile::tempdir().unwrap();
        let backend = LocalBackend::new(Policy::new(dir.path(), true).unwrap());
        for cancel in [false, true] {
            let token = CancelToken::new();
            if cancel {
                let token = token.clone();
                thread::spawn(move || {
                    thread::sleep(Duration::from_millis(250));
                    token.cancel();
                });
            }
            let started = std::time::Instant::now();
            let result = backend.shell_prepared_cancellable(
                "(sleep 2; touch survived) & exit 0",
                ".",
                ShellKind::Foreground(Some(Duration::from_millis(if cancel {
                    1_500
                } else {
                    250
                }))),
                &token,
            );
            assert!(started.elapsed() < Duration::from_millis(1_500));
            if cancel {
                assert!(matches!(result, Err(BloraError::Cancelled)), "{result:?}");
            } else {
                assert!(
                    matches!(result, Err(BloraError::Exec(ref error)) if error.contains("timed out")),
                    "{result:?}"
                );
            }
        }
        thread::sleep(Duration::from_secs(2));
        assert!(!dir.path().join("survived").exists());
    }

    #[cfg(windows)]
    #[test]
    fn cancellation_terminates_windows_descendant_processes() {
        let dir = tempfile::tempdir().unwrap();
        let backend = LocalBackend::new(Policy::new(dir.path(), true).unwrap());
        backend
            .write_file(
                "parent.ps1",
                "$child = Start-Process powershell.exe -NoNewWindow -PassThru -ArgumentList '-NoProfile', '-NonInteractive', '-File', 'child.ps1'\n$child.WaitForExit()\n",
            )
            .unwrap();
        backend
            .write_file(
                "child.ps1",
                "Set-Content ready started\nStart-Sleep -Seconds 4\nSet-Content survived orphan\n",
            )
            .unwrap();
        let token = CancelToken::new();
        let cancel = token.clone();
        let ready = dir.path().join("ready");
        let watcher = thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while !ready.exists() && std::time::Instant::now() < deadline {
                thread::sleep(Duration::from_millis(20));
            }
            let started = ready.exists();
            cancel.cancel();
            started
        });
        let result = backend.shell_prepared_cancellable(
            "powershell.exe -NoProfile -NonInteractive -File parent.ps1",
            ".",
            ShellKind::Foreground(None),
            &token,
        );
        assert!(watcher.join().unwrap(), "descendant process did not start");
        assert!(matches!(result, Err(BloraError::Cancelled)), "{result:?}");
        thread::sleep(Duration::from_secs(4));
        assert!(
            !dir.path().join("survived").exists(),
            "descendant process escaped the Windows Job Object"
        );
    }

    #[cfg(windows)]
    #[test]
    fn background_kill_closes_windows_job_object_tree() {
        let dir = tempfile::tempdir().unwrap();
        let backend = LocalBackend::new(Policy::new(dir.path(), true).unwrap());
        backend
            .write_file(
                "background-child.ps1",
                "Set-Content ready started\nStart-Sleep -Seconds 4\nSet-Content survived orphan\n",
            )
            .unwrap();
        let started = backend
            .shell_background(
                "powershell.exe -NoProfile -NonInteractive -File background-child.ps1",
            )
            .unwrap();
        let key = started.split_whitespace().nth(2).unwrap().to_owned();
        let ready = dir.path().join("ready");
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while !ready.exists() && std::time::Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        assert!(ready.exists(), "background child did not start");
        backend.process_kill(&key).unwrap();
        thread::sleep(Duration::from_secs(4));
        assert!(!dir.path().join("survived").exists());
    }

    #[test]
    fn shell_starts_in_the_requested_directory_and_rejects_escape() {
        let dir = tempfile::tempdir().unwrap();
        let backend = LocalBackend::new(Policy::new(dir.path(), true).unwrap());
        backend.write_file("sub/note.txt", "inside\n").unwrap();
        let output = backend
            .shell_prepared("cat note.txt", "sub", ShellKind::Foreground(None))
            .unwrap();
        assert!(output.success);
        assert!(output.text.contains("inside"));
        assert!(backend.normalize_cwd("../..").is_err());
        assert!(backend.normalize_cwd("sub/note.txt").is_err());
    }

    #[test]
    fn bare_cd_stays_inside_the_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let backend = LocalBackend::new(Policy::new(dir.path(), true).unwrap());
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        let moved = backend
            .shell_prepared("cd sub", ".", ShellKind::Foreground(None))
            .unwrap();
        assert!(moved.success);
        assert_eq!(shell_cwd_after(".", "cd sub", true), "sub");
        assert_eq!(shell_cwd_after("sub", "cd ~", true), ".");
        assert_eq!(shell_cwd_after("sub", "pwd", true), "sub");
        assert_eq!(shell_cwd_after("sub", "cd ..", false), "sub");
        assert!(plain_cd_target("cd sub && ls").is_none());
        assert_eq!(join_cwd("src", r"C:\Windows"), r"C:\Windows");
        assert_eq!(join_cwd("src", r"\\server\share"), r"\\server\share");
        assert_eq!(join_cwd("src", "lib.rs"), "src/lib.rs");
        let escaped = backend.shell_prepared("cd ..", ".", ShellKind::Foreground(None));
        assert!(escaped.is_err());
    }

    #[test]
    fn read_file_describes_png_instead_of_lossy_text() {
        let dir = tempfile::tempdir().unwrap();
        let backend = LocalBackend::new(Policy::new(dir.path(), true).unwrap());
        let mut bytes = vec![0u8; 24];
        bytes[0..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        bytes[12..16].copy_from_slice(b"IHDR");
        bytes[16..20].copy_from_slice(&8u32.to_be_bytes());
        bytes[20..24].copy_from_slice(&4u32.to_be_bytes());
        let path = dir.path().join("icon.png");
        std::fs::write(&path, &bytes).unwrap();
        let text = backend.read_file("icon.png").unwrap();
        assert!(text.contains("image/png 8x4"));
        assert!(!text.contains('\u{fffd}'));
    }

    #[test]
    fn git_indicator_reports_a_dirty_worktree_and_rejects_a_plain_directory() {
        let dir = tempfile::tempdir().unwrap();
        let plain = LocalBackend::new(Policy::new(dir.path(), true).unwrap());
        assert!(plain.git_indicator().is_err());

        assert!(
            Command::new("git")
                .args(["init"])
                .current_dir(dir.path())
                .status()
                .unwrap()
                .success()
        );
        std::fs::write(dir.path().join("notes.txt"), "hello\n").unwrap();
        let backend = LocalBackend::new(Policy::new(dir.path(), true).unwrap());
        let info = backend.git_indicator().unwrap();
        assert!(!info.clean);
        assert!(!info.branch.is_empty());

        if !chinese_locale_available() {
            return;
        }
        let output = Command::new("git")
            .args([
                "status",
                "--porcelain=v2",
                "--branch",
                "--untracked-files=normal",
            ])
            .env("LC_ALL", "zh_CN.UTF-8")
            .env("LANG", "zh_CN.UTF-8")
            .current_dir(dir.path())
            .output()
            .unwrap();
        assert!(output.status.success());
        let text = String::from_utf8_lossy(&output.stdout);
        assert!(
            text.lines().any(|line| line.starts_with("# branch.head ")),
            "{text}"
        );
        let parsed = parse_git_indicator(&text, "", "");
        assert!(!parsed.clean);
        assert_eq!(parsed.branch, info.branch);
    }

    #[test]
    fn git_log_preserves_merge_topology_and_other_branch_refs() {
        let dir = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            let output = Command::new("git")
                .args(args)
                .current_dir(dir.path())
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        git(&["init", "-b", "main"]);
        git(&["config", "user.name", "Test"]);
        git(&["config", "user.email", "test@example.invalid"]);
        git(&["commit", "--allow-empty", "-m", "root"]);
        git(&["checkout", "-b", "feature"]);
        git(&["commit", "--allow-empty", "-m", "feature commit"]);
        git(&["checkout", "main"]);
        git(&["commit", "--allow-empty", "-m", "main commit"]);
        git(&["merge", "--no-ff", "feature", "-m", "merge feature"]);
        git(&["checkout", "-b", "unmerged"]);
        git(&["commit", "--allow-empty", "-m", "unmerged commit"]);
        git(&["checkout", "main"]);
        let backend = LocalBackend::new(Policy::new(dir.path(), true).unwrap());
        let log = backend.git_log().unwrap();
        assert!(log.contains("|\\"), "{log}");
        assert!(log.contains("HEAD -> main"), "{log}");
        assert!(log.contains("unmerged"), "{log}");
        assert!(log.contains("feature commit"), "{log}");
        assert!(!log.contains('\x1b'));
    }

    fn chinese_locale_available() -> bool {
        Command::new("locale")
            .arg("-a")
            .output()
            .map(|output| {
                String::from_utf8_lossy(&output.stdout)
                    .lines()
                    .any(|line| line.to_ascii_lowercase().starts_with("zh_cn"))
            })
            .unwrap_or(false)
    }
}
