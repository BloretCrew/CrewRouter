// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use crate::daemon_client::{DaemonClient, DaemonClientError};
use crossterm::event::KeyCode;
use serde_json::Value;

use super::state::{InputMode, cancel_session_input};

#[derive(Default, Debug, PartialEq, Eq)]
pub(super) struct GitWorkspace {
    view: Option<Vec<String>>,
    changed_files: Vec<String>,
    commit_mode: u8,
    commit_message: String,
    sync_mode: u8,
    sync_direction: Option<String>,
}

impl GitWorkspace {
    pub(super) fn view(&self) -> Option<&[String]> {
        self.view.as_deref()
    }

    pub(super) fn commit_mode(&self) -> u8 {
        self.commit_mode
    }

    pub(super) fn sync_mode(&self) -> u8 {
        self.sync_mode
    }

    pub(super) fn open(&mut self, client: &DaemonClient, session_id: &str) -> String {
        match read_git_workspace(client, session_id) {
            Ok((lines, changed_files)) => {
                self.view = Some(lines);
                self.changed_files = changed_files;
                "Git status, changed files, diff and log. Press c to prepare a local commit."
                    .to_owned()
            }
            Err(error) => format!("读取 Git 工作区失败：{error}"),
        }
    }

    pub(super) fn cancel_input(
        &mut self,
        input_mode: &mut InputMode,
        prompt: &mut String,
        pending_answer: &mut Option<String>,
    ) {
        cancel_session_input(
            input_mode,
            prompt,
            pending_answer,
            &mut self.commit_mode,
            &mut self.commit_message,
        );
    }

    pub(super) fn submit_message(
        &mut self,
        input_mode: &mut InputMode,
        prompt: &mut String,
    ) -> String {
        submit_git_commit_message(
            prompt,
            &mut self.commit_message,
            &mut self.commit_mode,
            input_mode,
            self.changed_files.len(),
        )
    }

    pub(super) fn handle_key(
        &mut self,
        client: &DaemonClient,
        session_id: Option<&str>,
        key: KeyCode,
        input_mode: &mut InputMode,
        prompt: &mut String,
    ) -> Option<String> {
        match git_view_action(
            self.sync_mode,
            self.commit_mode,
            !self.changed_files.is_empty(),
            key,
        ) {
            GitViewAction::Sync(GitSyncAction::Confirm) => {
                let Some(session_id) = session_id else {
                    return Some(reject_git_sync_without_lease(
                        &mut self.sync_mode,
                        &mut self.sync_direction,
                    ));
                };
                let direction = self.sync_direction.clone().unwrap_or_default();
                let result = match client.git_sync(session_id, &direction) {
                    Ok(result) => GitSyncResult::Synced(
                        result["output"].as_str().unwrap_or("完成").to_owned(),
                    ),
                    Err(error) => GitSyncResult::Failed(error.to_string()),
                };
                Some(apply_git_sync_result(
                    &direction,
                    result,
                    &mut self.view,
                    &mut self.sync_mode,
                    &mut self.sync_direction,
                ))
            }
            GitViewAction::Sync(action) => {
                apply_git_sync_action(action, &mut self.sync_mode, &mut self.sync_direction)
            }
            GitViewAction::Commit(GitCommitAction::Begin) => {
                self.commit_mode = 1;
                Some(begin_git_commit(prompt, input_mode))
            }
            GitViewAction::Commit(GitCommitAction::Confirm) => {
                let Some(session_id) = session_id else {
                    self.commit_mode = 0;
                    return Some("session lease 已失效，未提交。".to_owned());
                };
                let result = match client.git_commit(
                    session_id,
                    &self.commit_message,
                    &self.changed_files,
                ) {
                    Ok(result) => GitCommitResult::Committed(
                        result["output"].as_str().unwrap_or("完成").to_owned(),
                    ),
                    Err(error) => GitCommitResult::Failed(error.to_string()),
                };
                Some(apply_git_commit_result(
                    result,
                    &mut self.view,
                    &mut self.commit_mode,
                    &mut self.changed_files,
                    &mut self.commit_message,
                ))
            }
            GitViewAction::Commit(action) => apply_git_commit_local_action(
                action,
                &mut self.view,
                &mut self.commit_mode,
                &mut self.commit_message,
            ),
            GitViewAction::Consume => None,
        }
    }

    #[cfg(test)]
    pub(super) fn fixture() -> Self {
        Self {
            view: Some(vec!["status".to_owned()]),
            changed_files: vec!["file.rs".to_owned()],
            commit_mode: 2,
            commit_message: "commit".to_owned(),
            sync_mode: 1,
            sync_direction: Some("push".to_owned()),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum GitSyncAction {
    Ignore,
    Cancel,
    Begin,
    Choose(String),
    Confirm,
    Reject,
}

pub(super) fn git_sync_key(mode: u8, code: KeyCode) -> GitSyncAction {
    match (mode, code) {
        (0, KeyCode::Char('s')) => GitSyncAction::Begin,
        (_, KeyCode::Esc) if mode > 0 => GitSyncAction::Cancel,
        (1, KeyCode::Char('p')) => GitSyncAction::Choose("pull".to_owned()),
        (1, KeyCode::Char('u')) => GitSyncAction::Choose("push".to_owned()),
        (2, KeyCode::Char('y')) => GitSyncAction::Confirm,
        (1 | 2, KeyCode::Char('n')) => GitSyncAction::Reject,
        _ => GitSyncAction::Ignore,
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum GitViewAction {
    Sync(GitSyncAction),
    Commit(GitCommitAction),
    Consume,
}

pub(super) fn git_view_action(
    sync_mode: u8,
    commit_mode: u8,
    has_changed_files: bool,
    code: KeyCode,
) -> GitViewAction {
    let sync = git_sync_key(sync_mode, code);
    if sync != GitSyncAction::Ignore && commit_mode == 0 {
        GitViewAction::Sync(sync)
    } else {
        let commit = git_commit_key(commit_mode, has_changed_files, code);
        if commit == GitCommitAction::Ignore {
            GitViewAction::Consume
        } else {
            GitViewAction::Commit(commit)
        }
    }
}

pub(super) fn git_sync_notice(direction: &str) -> String {
    format!("即将执行 Git {direction}；确认远端状态与方向后按 y，按 n 取消。")
}

pub(super) fn apply_git_sync_action(
    action: GitSyncAction,
    mode: &mut u8,
    direction: &mut Option<String>,
) -> Option<String> {
    match action {
        GitSyncAction::Cancel => {
            *mode = 0;
            *direction = None;
            Some("已取消 Git sync。".to_owned())
        }
        GitSyncAction::Begin if *mode == 0 => {
            *mode = 1;
            Some("选择远端同步方向：p pull 或 u push；随后仍需按 y 确认。".to_owned())
        }
        GitSyncAction::Choose(next) => {
            *direction = Some(next.clone());
            *mode = 2;
            Some(git_sync_notice(&next))
        }
        GitSyncAction::Reject => {
            *mode = 0;
            *direction = None;
            Some("已取消 Git sync；未发送请求。".to_owned())
        }
        GitSyncAction::Ignore | GitSyncAction::Begin | GitSyncAction::Confirm => None,
    }
}

pub(super) fn git_commit_confirmation_notice(file_count: usize, message: &str) -> String {
    format!("将提交 {file_count} 个变更文件：{message}。按 y 明确确认提交，n 取消。")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum GitCommitAction {
    Ignore,
    Close,
    Begin,
    NoChanges,
    Confirm,
    Reject,
    Cancel,
}

pub(super) fn git_commit_key(mode: u8, has_changed_files: bool, code: KeyCode) -> GitCommitAction {
    match (mode, code) {
        (0, KeyCode::Esc) => GitCommitAction::Close,
        (0, KeyCode::Char('c')) if has_changed_files => GitCommitAction::Begin,
        (0, KeyCode::Char('c')) => GitCommitAction::NoChanges,
        (2, KeyCode::Esc) => GitCommitAction::Cancel,
        (2, KeyCode::Char('y')) => GitCommitAction::Confirm,
        (2, KeyCode::Char('n')) => GitCommitAction::Reject,
        _ => GitCommitAction::Ignore,
    }
}

pub(super) fn apply_git_commit_local_action(
    action: GitCommitAction,
    view: &mut Option<Vec<String>>,
    mode: &mut u8,
    commit_message: &mut String,
) -> Option<String> {
    match action {
        GitCommitAction::Close => {
            *view = None;
            Some("已关闭 Git 工作区视图。".to_owned())
        }
        GitCommitAction::Cancel => {
            *mode = 0;
            commit_message.clear();
            Some("已取消 Git 提交确认。".to_owned())
        }
        GitCommitAction::Reject => {
            *mode = 0;
            commit_message.clear();
            Some("已取消 Git commit。".to_owned())
        }
        GitCommitAction::NoChanges => Some("没有可提交的变更文件。".to_owned()),
        GitCommitAction::Ignore | GitCommitAction::Begin | GitCommitAction::Confirm => None,
    }
}

pub(super) enum GitCommitResult {
    Committed(String),
    Failed(String),
}

pub(super) fn submit_git_commit_message(
    prompt: &mut String,
    commit_message: &mut String,
    commit_mode: &mut u8,
    input_mode: &mut super::state::InputMode,
    changed_file_count: usize,
) -> String {
    if prompt.trim().is_empty() {
        return "提交说明不能为空。".to_owned();
    }
    *commit_message = prompt.trim().to_owned();
    prompt.clear();
    *input_mode = super::state::InputMode::Inactive;
    *commit_mode = 2;
    git_commit_confirmation_notice(changed_file_count, commit_message)
}

pub(super) fn begin_git_commit(
    prompt: &mut String,
    input_mode: &mut super::state::InputMode,
) -> String {
    prompt.clear();
    *input_mode = super::state::InputMode::Plain;
    "请输入提交说明；提交前还需要一次明确确认。".to_owned()
}

pub(super) fn apply_git_commit_result(
    result: GitCommitResult,
    view: &mut Option<Vec<String>>,
    mode: &mut u8,
    changed_files: &mut Vec<String>,
    commit_message: &mut String,
) -> String {
    *mode = 0;
    commit_message.clear();
    match result {
        GitCommitResult::Committed(output) => {
            *view = None;
            changed_files.clear();
            format!("Git commit 完成：{output}")
        }
        GitCommitResult::Failed(error) => {
            format!("Git commit 失败；未隐藏工作区状态：{error}")
        }
    }
}

pub(super) enum GitSyncResult {
    Synced(String),
    Failed(String),
}

pub(super) fn apply_git_sync_result(
    direction: &str,
    result: GitSyncResult,
    view: &mut Option<Vec<String>>,
    mode: &mut u8,
    selected_direction: &mut Option<String>,
) -> String {
    *mode = 0;
    *selected_direction = None;
    match result {
        GitSyncResult::Synced(output) => {
            *view = None;
            format!("Git {direction} 完成：{output}")
        }
        GitSyncResult::Failed(error) => format!("Git sync 失败；未隐藏原状态：{error}"),
    }
}

pub(super) fn reject_git_sync_without_lease(
    mode: &mut u8,
    direction: &mut Option<String>,
) -> String {
    *mode = 0;
    *direction = None;
    "session lease 已失效，未执行 Git sync。".to_owned()
}

pub(super) fn read_git_workspace(
    client: &DaemonClient,
    session_id: &str,
) -> Result<(Vec<String>, Vec<String>), DaemonClientError> {
    let status = client.git_read(session_id, "status", None)?;
    let files = client.git_read(session_id, "files", None)?;
    let diff = client.git_read(session_id, "diff", None)?;
    let log = client.git_read(session_id, "log", None)?;
    Ok(format_git_workspace(&status, &files, &diff, &log))
}

fn format_git_workspace(
    status: &Value,
    files: &Value,
    diff: &Value,
    log: &Value,
) -> (Vec<String>, Vec<String>) {
    let file_rows = files["files"].as_array().cloned().unwrap_or_default();
    let visible_file_rows = file_rows.iter().take(40).collect::<Vec<_>>();
    let mut changed_files = Vec::new();
    for file in &visible_file_rows {
        for key in ["path", "old_path"] {
            if let Some(path) = file[key].as_str()
                && !changed_files.iter().any(|known| known == path)
            {
                changed_files.push(path.to_owned());
            }
        }
    }
    let mut lines = vec![
        format!(
            "Git branch: {}  clean={}",
            status["branch"].as_str().unwrap_or("unknown"),
            status["clean"].as_bool().unwrap_or(false)
        ),
        format!(
            "Ahead {} · behind {} · added {} · removed {}",
            status["ahead"].as_u64().unwrap_or(0),
            status["behind"].as_u64().unwrap_or(0),
            status["added"].as_u64().unwrap_or(0),
            status["removed"].as_u64().unwrap_or(0)
        ),
        "Changed files:".to_owned(),
    ];
    if file_rows.is_empty() {
        lines.push("(none)".to_owned());
    } else {
        for file in &visible_file_rows {
            lines.push(format!(
                "{} {}{}",
                file["status"].as_str().unwrap_or("??"),
                file["path"].as_str().unwrap_or("?"),
                file["old_path"]
                    .as_str()
                    .map(|old| format!(" ← {old}"))
                    .unwrap_or_default()
            ));
        }
    }
    if file_rows.len() > 40 {
        lines.push(format!(
            "… {} additional file entries hidden; commit will only include the displayed entries …",
            file_rows.len() - 40
        ));
    }
    lines.push("Diff:".to_owned());
    let diff_lines = diff["diff"]
        .as_str()
        .unwrap_or("")
        .lines()
        .collect::<Vec<_>>();
    lines.extend(diff_lines.iter().take(40).map(|line| (*line).to_owned()));
    if diff_lines.len() > 40 {
        lines.push("… diff truncated …".to_owned());
    }
    lines.push("Recent commits:".to_owned());
    let log_lines = log["log"]
        .as_str()
        .unwrap_or("")
        .lines()
        .collect::<Vec<_>>();
    lines.extend(log_lines.iter().take(20).map(|line| (*line).to_owned()));
    if log_lines.len() > 20 {
        lines.push("… log truncated …".to_owned());
    }
    (lines, changed_files)
}

#[cfg(test)]
mod tests {
    use super::{GitWorkspace, InputMode, format_git_workspace};
    use serde_json::json;

    #[test]
    fn workspace_keeps_the_composer_open_until_the_commit_message_is_valid() {
        let mut git = GitWorkspace {
            commit_mode: 1,
            ..GitWorkspace::fixture()
        };
        let mut mode = InputMode::Plain;
        let mut prompt = "  ".to_owned();

        assert_eq!(
            git.submit_message(&mut mode, &mut prompt),
            "提交说明不能为空。"
        );
        assert_eq!(mode, InputMode::Plain);
        assert_eq!(git.commit_mode(), 1);

        prompt = "  update docs  ".to_owned();
        let notice = git.submit_message(&mut mode, &mut prompt);
        assert!(notice.contains("update docs"));
        assert!(prompt.is_empty());
        assert_eq!(mode, InputMode::Inactive);
        assert_eq!(git.commit_mode(), 2);
        assert_eq!(git.commit_message, "update docs");
    }

    #[test]
    fn git_workspace_output_limits_rows_and_deduplicates_commit_paths() {
        let files = (0..41)
            .map(|index| {
                json!({
                    "status": "M",
                    "path": format!("file-{index}.txt"),
                    "old_path": if index == 0 { Some("old.txt") } else { None }
                })
            })
            .collect::<Vec<_>>();
        let (lines, changed_files) = format_git_workspace(
            &json!({"branch":"main", "clean":false, "ahead":1, "behind":2}),
            &json!({"files":files}),
            &json!({"diff":"line 1\nline 2"}),
            &json!({"log":"commit 1"}),
        );

        assert_eq!(changed_files.len(), 41);
        assert_eq!(changed_files[0], "file-0.txt");
        assert_eq!(changed_files[1], "old.txt");
        assert!(lines.contains(&"… 1 additional file entries hidden; commit will only include the displayed entries …".to_owned()));
        assert!(lines.contains(&"line 1".to_owned()));
        assert!(lines.contains(&"commit 1".to_owned()));
    }

    #[test]
    fn git_workspace_output_handles_missing_optional_data() {
        let (lines, changed_files) =
            format_git_workspace(&json!({}), &json!({}), &json!({}), &json!({}));
        assert_eq!(changed_files, Vec::<String>::new());
        assert!(lines.contains(&"(none)".to_owned()));
        assert!(lines.contains(&"Git branch: unknown  clean=false".to_owned()));
    }
}

#[cfg(test)]
mod sync_tests {
    use super::super::state::InputMode;
    use super::{
        GitCommitAction, GitCommitResult, GitSyncAction, GitSyncResult, GitViewAction,
        apply_git_commit_local_action, apply_git_commit_result, apply_git_sync_action,
        apply_git_sync_result, begin_git_commit, git_commit_confirmation_notice, git_commit_key,
        git_sync_key, git_sync_notice, git_view_action, reject_git_sync_without_lease,
        submit_git_commit_message,
    };
    use crossterm::event::KeyCode;

    #[test]
    fn commit_message_submission_validates_and_enters_confirmation_state() {
        let mut prompt = "   ".to_owned();
        let mut commit_message = String::new();
        let mut commit_mode = 1;
        let mut input_mode = InputMode::Plain;
        assert_eq!(
            submit_git_commit_message(
                &mut prompt,
                &mut commit_message,
                &mut commit_mode,
                &mut input_mode,
                3,
            ),
            "提交说明不能为空。"
        );
        assert_eq!(prompt, "   ");
        assert_eq!(commit_mode, 1);
        assert_eq!(input_mode, InputMode::Plain);

        assert_eq!(
            begin_git_commit(&mut prompt, &mut input_mode),
            "请输入提交说明；提交前还需要一次明确确认。"
        );
        assert!(prompt.is_empty());
        assert_eq!(input_mode, InputMode::Plain);
        prompt = "  update docs  ".to_owned();
        assert_eq!(
            submit_git_commit_message(
                &mut prompt,
                &mut commit_message,
                &mut commit_mode,
                &mut input_mode,
                3,
            ),
            git_commit_confirmation_notice(3, "update docs")
        );
        assert_eq!(commit_message, "update docs");
        assert!(prompt.is_empty());
        assert_eq!(commit_mode, 2);
        assert_eq!(input_mode, InputMode::Inactive);
    }

    #[test]
    fn git_sync_keys_follow_begin_choose_confirm_and_cancel_sequence() {
        assert_eq!(git_sync_key(0, KeyCode::Char('s')), GitSyncAction::Begin);
        assert_eq!(
            git_sync_key(1, KeyCode::Char('p')),
            GitSyncAction::Choose("pull".to_owned())
        );
        assert_eq!(
            git_sync_key(1, KeyCode::Char('u')),
            GitSyncAction::Choose("push".to_owned())
        );
        assert_eq!(git_sync_key(2, KeyCode::Char('y')), GitSyncAction::Confirm);
        assert_eq!(git_sync_key(1, KeyCode::Char('n')), GitSyncAction::Reject);
        assert_eq!(git_sync_key(2, KeyCode::Esc), GitSyncAction::Cancel);
        assert_eq!(git_sync_key(0, KeyCode::Esc), GitSyncAction::Ignore);
        assert_eq!(
            git_sync_notice("pull"),
            "即将执行 Git pull；确认远端状态与方向后按 y，按 n 取消。"
        );
    }

    #[test]
    fn git_view_action_preserves_sync_priority_and_consumes_unhandled_keys() {
        assert_eq!(
            git_view_action(0, 0, true, KeyCode::Char('s')),
            GitViewAction::Sync(GitSyncAction::Begin)
        );
        assert_eq!(
            git_view_action(0, 2, true, KeyCode::Char('s')),
            GitViewAction::Consume
        );
        assert_eq!(
            git_view_action(0, 0, false, KeyCode::Char('x')),
            GitViewAction::Consume
        );
    }

    #[test]
    fn git_sync_local_actions_apply_mode_and_direction_consistently() {
        let mut mode = 0;
        let mut direction = None;
        assert!(
            apply_git_sync_action(GitSyncAction::Begin, &mut mode, &mut direction)
                .unwrap()
                .contains("选择远端")
        );
        assert_eq!(mode, 1);
        assert_eq!(
            apply_git_sync_action(
                GitSyncAction::Choose("pull".to_owned()),
                &mut mode,
                &mut direction,
            ),
            Some(git_sync_notice("pull"))
        );
        assert_eq!(mode, 2);
        assert_eq!(direction.as_deref(), Some("pull"));
        assert_eq!(
            apply_git_sync_action(GitSyncAction::Reject, &mut mode, &mut direction),
            Some("已取消 Git sync；未发送请求。".to_owned())
        );
        assert_eq!(mode, 0);
        assert_eq!(direction, None);
    }

    #[test]
    fn missing_lease_clears_git_sync_confirmation_state() {
        let mut mode = 2;
        let mut direction = Some("push".to_owned());
        assert_eq!(
            reject_git_sync_without_lease(&mut mode, &mut direction),
            "session lease 已失效，未执行 Git sync。"
        );
        assert_eq!(mode, 0);
        assert!(direction.is_none());
    }

    #[test]
    fn git_commit_keys_respect_empty_changes_and_confirmation_stage() {
        assert_eq!(
            git_commit_key(0, false, KeyCode::Char('c')),
            GitCommitAction::NoChanges
        );
        assert_eq!(
            git_commit_key(0, true, KeyCode::Char('c')),
            GitCommitAction::Begin
        );
        assert_eq!(
            git_commit_key(1, true, KeyCode::Esc),
            GitCommitAction::Ignore
        );
        assert_eq!(
            git_commit_key(2, true, KeyCode::Char('y')),
            GitCommitAction::Confirm
        );
        assert_eq!(
            git_commit_key(2, true, KeyCode::Char('n')),
            GitCommitAction::Reject
        );
        assert_eq!(
            git_commit_key(2, true, KeyCode::Esc),
            GitCommitAction::Cancel
        );
        assert_eq!(
            git_commit_key(0, true, KeyCode::Esc),
            GitCommitAction::Close
        );
    }

    #[test]
    fn git_commit_local_actions_apply_close_and_cancel_state() {
        let mut view = Some(vec!["status".to_owned()]);
        let mut mode = 2;
        let mut message = "draft".to_owned();
        assert_eq!(
            apply_git_commit_local_action(
                GitCommitAction::Cancel,
                &mut view,
                &mut mode,
                &mut message,
            ),
            Some("已取消 Git 提交确认。".to_owned())
        );
        assert_eq!(mode, 0);
        assert!(message.is_empty());
        assert!(view.is_some());
        assert_eq!(
            apply_git_commit_local_action(
                GitCommitAction::Close,
                &mut view,
                &mut mode,
                &mut message,
            ),
            Some("已关闭 Git 工作区视图。".to_owned())
        );
        assert!(view.is_none());
    }

    #[test]
    fn commit_confirmation_notice_includes_file_count_and_message() {
        assert_eq!(
            git_commit_confirmation_notice(3, "fix issue"),
            "将提交 3 个变更文件：fix issue。按 y 明确确认提交，n 取消。"
        );
    }

    #[test]
    fn applying_git_results_clears_only_state_invalidated_by_success() {
        let mut view = Some(vec!["status".to_owned()]);
        let mut commit_mode = 2;
        let mut changed_files = vec!["tracked.txt".to_owned()];
        let mut commit_message = "message".to_owned();
        assert_eq!(
            apply_git_commit_result(
                GitCommitResult::Failed("rejected".to_owned()),
                &mut view,
                &mut commit_mode,
                &mut changed_files,
                &mut commit_message,
            ),
            "Git commit 失败；未隐藏工作区状态：rejected"
        );
        assert_eq!(view, Some(vec!["status".to_owned()]));
        assert_eq!(changed_files, vec!["tracked.txt"]);
        assert!(commit_message.is_empty());
        assert_eq!(commit_mode, 0);

        let mut sync_mode = 2;
        let mut direction = Some("pull".to_owned());
        assert_eq!(
            apply_git_sync_result(
                "pull",
                GitSyncResult::Synced("updated".to_owned()),
                &mut view,
                &mut sync_mode,
                &mut direction,
            ),
            "Git pull 完成：updated"
        );
        assert_eq!(view, None);
        assert_eq!(sync_mode, 0);
        assert_eq!(direction, None);
    }
}
