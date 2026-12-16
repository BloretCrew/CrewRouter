// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Git workspace status parsing and presentation data.

use super::*;
use std::borrow::Cow;

use view::GitStatusInfo;

pub(super) struct HeaderCoordinator<'scope> {
    job: Option<thread::ScopedJoinHandle<'scope, (PathBuf, Option<GitStatusInfo>)>>,
    refresh_after: Instant,
    workspace: Option<PathBuf>,
}

fn current_workspace_result(
    result: std::thread::Result<(PathBuf, Option<GitStatusInfo>)>,
    workspace: &Path,
) -> Option<Option<GitStatusInfo>> {
    let Ok((path, info)) = result else {
        return None;
    };
    (path == workspace).then_some(info)
}

impl<'scope> HeaderCoordinator<'scope> {
    pub(super) fn new() -> Self {
        Self {
            job: None,
            refresh_after: Instant::now() - Duration::from_secs(1),
            workspace: None,
        }
    }

    pub(super) fn sync_workspace(
        &mut self,
        workspace: &Path,
        status: &mut Option<GitStatusInfo>,
    ) -> bool {
        if self.workspace.as_deref() == Some(workspace) {
            return false;
        }
        self.workspace = Some(workspace.to_path_buf());
        *status = None;
        true
    }

    pub(super) fn poll(
        &mut self,
        scope: &'scope thread::Scope<'scope, '_>,
        runtime: Option<&'scope Runtime>,
        workspace: &Path,
    ) -> Option<Option<GitStatusInfo>> {
        let mut update = None;
        if let Some(handle) = self.job.take_if(|handle| handle.is_finished())
            && let Some(info) = current_workspace_result(handle.join(), workspace)
        {
            update = Some(info);
        }
        if let Some(runtime) = runtime
            && self.job.is_none()
            && self.refresh_after.elapsed() >= Duration::from_secs(1)
        {
            self.refresh_after = Instant::now();
            let workspace = workspace.to_path_buf();
            self.job = Some(scope.spawn(move || {
                let info = runtime
                    .git_indicator(&workspace)
                    .ok()
                    .map(git_status_from_indicator);
                (workspace, info)
            }));
        }
        update
    }
}

pub(super) struct GitFrameCoordinator<'scope> {
    header: HeaderCoordinator<'scope>,
}

impl<'scope> GitFrameCoordinator<'scope> {
    pub(super) fn new() -> Self {
        Self {
            header: HeaderCoordinator::new(),
        }
    }

    pub(super) fn tick(
        &mut self,
        scope: &'scope thread::Scope<'scope, '_>,
        runtime: Option<&'scope Runtime>,
        workspace: &Path,
        status: &mut Option<GitStatusInfo>,
        dialog: Option<&mut view::GitDialog>,
        jobs: &mut git_dialog::GitJobs<'scope>,
    ) {
        if runtime.is_some() {
            self.header.sync_workspace(workspace, status);
        }
        if let Some(update) = self.header.poll(scope, runtime, workspace) {
            *status = update;
        }
        jobs.poll_diff(scope, runtime, workspace, dialog);
    }

    pub(super) fn finish_jobs(
        &mut self,
        runtime: Option<&Runtime>,
        workspace: &Path,
        dialog: Option<&mut view::GitDialog>,
        jobs: &mut git_dialog::GitJobs<'scope>,
    ) -> Option<GitStatusInfo> {
        jobs.finish_actions(runtime, workspace, dialog)
    }
}

pub(super) fn git_status_from_indicator(info: blora_runtime::GitIndicator) -> view::GitStatusInfo {
    view::GitStatusInfo {
        branch: info.branch,
        added: info.added,
        removed: info.removed,
        ahead: info.ahead,
        behind: info.behind,
        stashes: info.stashes,
        clean: info.clean,
        raw: String::new(),
        files: None,
        diff: String::new(),
        log: String::new(),
    }
}

pub(super) fn parse_git_status(info: &blora_runtime::WorkspaceInfo) -> view::GitStatusInfo {
    let mut branch = info.git_branch.trim().to_owned();
    if branch.is_empty() {
        branch = info
            .git_status
            .lines()
            .next()
            .unwrap_or("未检测到 Git")
            .to_owned();
    }
    let mut added = 0usize;
    let mut removed = 0usize;
    for line in info.git_numstat.lines() {
        let mut columns = line.split('\t');
        let (Some(additions), Some(deletions), Some(_path)) =
            (columns.next(), columns.next(), columns.next())
        else {
            continue;
        };
        added += additions.parse::<usize>().unwrap_or(0);
        removed += deletions.parse::<usize>().unwrap_or(0);
    }
    let (ahead, behind) = git_branch_counts(&info.git_branch_counts);
    let stashes = info
        .git_stashes
        .lines()
        .filter(|line| line.starts_with("stash@{"))
        .count();
    let clean = info
        .git_status
        .lines()
        .next()
        .is_some_and(|line| line.starts_with("## "))
        && info.git_status.lines().skip(1).all(str::is_empty);
    view::GitStatusInfo {
        branch,
        added,
        removed,
        ahead,
        behind,
        stashes,
        clean,
        raw: info.git_status.clone(),
        files: None,
        diff: info.git_diff.clone(),
        log: info.git_log.clone(),
    }
}

pub(super) fn git_branch_counts(status: &str) -> (usize, usize) {
    status
        .lines()
        .find_map(|line| {
            let counts = line.strip_prefix("# branch.ab ")?;
            let mut parts = counts.split_whitespace();
            let ahead = parts.next()?.strip_prefix('+')?.parse().ok()?;
            let behind = parts.next()?.strip_prefix('-')?.parse().ok()?;
            Some((ahead, behind))
        })
        .unwrap_or((0, 0))
}

#[cfg(test)]
mod tool_summary_click_tests {
    use super::*;

    #[test]
    fn summary_click_opens_for_its_own_session_only() {
        let mut click = ToolSummaryClick::default();
        let now = Instant::now();
        let main = view::Hit::ToolSummary(vec![0]);
        let side = view::Hit::SideToolSummary(blora_types::SessionId::generate(), vec![0]);
        assert!(click.register(Some(&main), now));
        assert!(click.register(Some(&side), now));
    }

    #[test]
    fn a_single_click_opens_the_summary() {
        let mut click = ToolSummaryClick::default();
        let now = Instant::now();
        let first = view::Hit::ToolSummary(vec![2, 3]);
        assert!(click.register(Some(&first), now));
        assert!(!click.register(None, now));
        assert!(!click.register(Some(&view::Hit::ContextUsage), now));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_header_results_for_a_previous_workspace() {
        let result = Ok((PathBuf::from("/old/workspace"), None));
        assert!(current_workspace_result(result, Path::new("/new/workspace")).is_none());
    }

    #[test]
    fn accepts_header_result_only_for_current_workspace() {
        let result = Ok((PathBuf::from("/workspace"), None));
        assert!(current_workspace_result(result, Path::new("/workspace")).is_some());
    }

    #[test]
    fn workspace_sync_invalidates_status_only_when_the_path_changes() {
        let mut coordinator = HeaderCoordinator::new();
        let mut status = Some(GitStatusInfo {
            branch: "main".to_owned(),
            added: 0,
            removed: 0,
            ahead: 0,
            behind: 0,
            stashes: 0,
            clean: true,
            raw: String::new(),
            files: None,
            diff: String::new(),
            log: String::new(),
        });
        assert!(coordinator.sync_workspace(Path::new("/one"), &mut status));
        assert!(status.is_none());
        status = Some(GitStatusInfo {
            branch: "main".to_owned(),
            added: 0,
            removed: 0,
            ahead: 0,
            behind: 0,
            stashes: 0,
            clean: true,
            raw: String::new(),
            files: None,
            diff: String::new(),
            log: String::new(),
        });
        assert!(!coordinator.sync_workspace(Path::new("/one"), &mut status));
        assert!(status.is_some());
        assert!(coordinator.sync_workspace(Path::new("/two"), &mut status));
        assert!(status.is_none());
    }

    #[test]
    fn parses_clean_tracking_and_stash_counts() {
        let info = blora_runtime::WorkspaceInfo {
            git_status: "## main...origin/main [领先 5，落后 2]".into(),
            git_branch_counts: "# branch.head main\n# branch.ab +5 -2".into(),
            git_stashes: "stash@{0}\nstash@{1}".into(),
            ..Default::default()
        };
        let status = parse_git_status(&info);
        assert!(status.clean);
        assert_eq!((status.ahead, status.behind, status.stashes), (5, 2, 2));
        assert_eq!(git_branch_counts("# branch.ab +154 -0"), (154, 0));
        assert_eq!(git_branch_counts("# branch.head main"), (0, 0));
    }

    #[test]
    fn parses_numstat_with_binary_files_and_skips_summary() {
        let info = blora_runtime::WorkspaceInfo {
            git_status: "## main\n M src/lib.rs".into(),
            git_numstat: "12\t3\tsrc/lib.rs\n-\t-\timage.png\n4\t0\tnew file.rs\n 2 files changed, 16 insertions(+)".into(),
            ..Default::default()
        };
        let status = parse_git_status(&info);
        assert!(!status.clean);
        assert_eq!((status.added, status.removed), (16, 3));
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct GitChangedFile {
    pub original_path: Option<String>,
    pub path: String,
    pub status: String,
    pub staged: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum GitPrimaryAction {
    Commit(usize),
    Pull,
    Push,
    None,
}

impl GitStatusInfo {
    pub(crate) fn changed_files(&self) -> Cow<'_, [GitChangedFile]> {
        match &self.files {
            Some(files) => Cow::Borrowed(files),
            None => Cow::Owned(git_changed_files(&self.raw)),
        }
    }
}

fn decode_git_path(path: &str) -> String {
    let Some(quoted) = path.strip_prefix('"').and_then(|p| p.strip_suffix('"')) else {
        return path.to_owned();
    };
    let mut bytes = quoted.bytes().peekable();
    let mut decoded = Vec::new();
    while let Some(byte) = bytes.next() {
        if byte != b'\\' {
            decoded.push(byte);
            continue;
        }
        let Some(escaped) = bytes.next() else { break };
        if (b'0'..=b'7').contains(&escaped) {
            let mut value = escaped - b'0';
            for _ in 0..2 {
                if let Some(next) = bytes.next_if(|next| (b'0'..=b'7').contains(next)) {
                    value = value.wrapping_mul(8).wrapping_add(next - b'0');
                } else {
                    break;
                }
            }
            decoded.push(value);
        } else {
            decoded.push(match escaped {
                b'a' => 7,
                b'b' => 8,
                b't' => b'\t',
                b'n' => b'\n',
                b'v' => 11,
                b'f' => 12,
                b'r' => b'\r',
                other => other,
            });
        }
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

pub(crate) fn git_changed_files(raw: &str) -> Vec<GitChangedFile> {
    raw.lines()
        .skip(1)
        .filter_map(|line| {
            let status = line.get(..2)?.to_owned();
            let path = line.get(3..)?.to_owned();
            if path.is_empty() || status == "!!" {
                return None;
            }
            let (original_path, path) = if status.contains(['R', 'C']) {
                let mut quoted = false;
                let mut escaped = false;
                let split = path.char_indices().find_map(|(index, ch)| {
                    if escaped {
                        escaped = false;
                    } else if quoted && ch == '\\' {
                        escaped = true;
                    } else if ch == '"' {
                        quoted = !quoted;
                    } else if !quoted && path[index..].starts_with(" -> ") {
                        return Some(index);
                    }
                    None
                })?;
                let (old, new) = (&path[..split], &path[split + 4..]);
                (
                    status.contains('R').then(|| decode_git_path(old)),
                    decode_git_path(new),
                )
            } else {
                (None, decode_git_path(&path))
            };
            // An untracked embedded repository or worktree is listed by Git as
            // a directory entry with a trailing slash; it has no file diff.
            if path.ends_with('/') {
                return None;
            }
            Some(GitChangedFile {
                original_path,
                staged: status.as_bytes()[0] != b' ' && status.as_bytes()[0] != b'?',
                path,
                status,
            })
        })
        .collect()
}

pub(crate) fn git_primary_action(
    info: &GitStatusInfo,
    excluded: &std::collections::HashSet<String>,
) -> GitPrimaryAction {
    let files = info.changed_files();
    let count = files
        .iter()
        .filter(|file| !excluded.contains(&file.path))
        .count();
    if !files.is_empty() {
        GitPrimaryAction::Commit(count)
    } else if info.behind > 0 {
        GitPrimaryAction::Pull
    } else if info.ahead > 0 {
        GitPrimaryAction::Push
    } else {
        GitPrimaryAction::None
    }
}

#[cfg(test)]
mod git_status_domain_tests {
    use super::*;

    #[test]
    fn parses_real_status_paths_and_quoted_rename_pairs() {
        let files = git_changed_files(
            r#"## main
 D "node_modules/a file.txt"
?? "\344\270\255\346\226\207.txt"
R  "old -> name.txt" -> "new name.txt"
?? plain -> name.txt
?? "tab\tquote\"slash\\.txt""#,
        );
        assert_eq!(files[0].path, "node_modules/a file.txt");
        assert_eq!(files[1].path, "中文.txt");
        assert_eq!(files[2].original_path.as_deref(), Some("old -> name.txt"));
        assert_eq!(files[2].path, "new name.txt");
        assert_eq!(files[3].path, "plain -> name.txt");
        assert!(files[3].original_path.is_none());
        assert_eq!(files[4].path, "tab\tquote\"slash\\.txt");
    }

    #[test]
    fn skips_untracked_directory_entries() {
        let files = git_changed_files("## main\n?? embedded/\n?? notes.txt\n");
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "notes.txt");
        assert_eq!(files[0].status, "??");
    }

    #[test]
    fn primary_action_counts_selected_files_before_tracking_actions() {
        let info = GitStatusInfo {
            branch: "main".into(),
            added: 0,
            removed: 0,
            ahead: 2,
            behind: 1,
            stashes: 0,
            clean: false,
            raw: "## main\n M src/lib.rs\n?? notes.txt".into(),
            files: None,
            diff: String::new(),
            log: String::new(),
        };
        let mut excluded = std::collections::HashSet::new();
        assert_eq!(
            git_primary_action(&info, &excluded),
            GitPrimaryAction::Commit(2)
        );
        excluded.insert("src/lib.rs".into());
        assert_eq!(
            git_primary_action(&info, &excluded),
            GitPrimaryAction::Commit(1)
        );
        excluded.insert("notes.txt".into());
        assert_eq!(
            git_primary_action(&info, &excluded),
            GitPrimaryAction::Commit(0)
        );
        let mut clean = info.clone();
        clean.raw = "## main".into();
        assert_eq!(
            git_primary_action(&clean, &excluded),
            GitPrimaryAction::Pull
        );
        clean.behind = 0;
        assert_eq!(
            git_primary_action(&clean, &excluded),
            GitPrimaryAction::Push
        );
    }
}
