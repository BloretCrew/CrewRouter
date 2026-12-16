// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Git dialog selection and commit operations.

use super::*;
use crate::interaction_state::git_file_double_click;
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::{Scope, ScopedJoinHandle};

struct Worker<'scope, T> {
    sender: Sender<T>,
    receiver: Receiver<T>,
    job: Option<ScopedJoinHandle<'scope, ()>>,
}

pub(super) struct InputContext<'scope, 'env, 'frame> {
    pub runtime: &'scope Runtime,
    pub scope: &'scope Scope<'scope, 'env>,
    pub workspace: &'frame Path,
    pub header: &'frame mut Option<view::GitStatusInfo>,
    pub file_click: &'frame mut FileClickState,
}

#[derive(Default)]
pub(super) struct FileClickState(Option<(String, Instant)>);

impl FileClickState {
    #[cfg(test)]
    pub(super) fn record_click(&mut self, path: &str, now: Instant) -> bool {
        self.is_double_click(path, now)
    }

    pub(super) fn clear(&mut self) {
        self.0 = None;
    }

    pub(super) fn reset_for_session_change(&mut self, changed: bool) {
        if changed {
            self.clear();
        }
    }

    pub(super) fn reset_when_dialog_closed(&mut self, dialog_open: bool) {
        if !dialog_open {
            self.clear();
        }
    }

    fn is_double_click(&mut self, path: &str, now: Instant) -> bool {
        let Some((previous_path, previous_at)) = self.0.take() else {
            self.0 = Some((path.to_owned(), now));
            return false;
        };
        let mut pending = Some((previous_path, previous_at));
        let is_double_click = git_file_double_click(&mut pending, path, now);
        self.0 = pending;
        is_double_click
    }
}

impl<T> Default for Worker<'_, T> {
    fn default() -> Self {
        let (sender, receiver) = mpsc::channel();
        Self {
            sender,
            receiver,
            job: None,
        }
    }
}

#[derive(Default)]
pub(super) struct GitJobs<'scope> {
    coordinator: DiffCoordinator,
    diff: Worker<'scope, (u64, PathBuf, String, Result<String>)>,
    message: Worker<'scope, (u64, String, Result<String>)>,
    sync: Worker<'scope, (u64, Result<String>)>,
}

impl<'scope> GitJobs<'scope> {
    pub(super) fn pointer_action(
        top: Option<DialogId>,
        hit: Option<&view::Hit>,
    ) -> GitPointerAction {
        if top.is_none() && matches!(hit, Some(view::Hit::GitStatus)) {
            GitPointerAction::Open
        } else if top == Some(DialogId::Git) {
            GitPointerAction::Dialog
        } else {
            GitPointerAction::Continue
        }
    }

    pub(super) fn dispatch_pointer(
        &mut self,
        top: Option<DialogId>,
        slot: &mut Option<view::GitDialog>,
        hit: Option<view::Hit>,
        context: InputContext<'scope, '_, '_>,
        runtime: &Runtime,
        stack: &mut DialogStack,
        status: &mut String,
        options: impl FnOnce() -> RunOptions,
        now: Instant,
    ) -> bool {
        match Self::pointer_action(top, hit.as_ref()) {
            GitPointerAction::Open => {
                if let Err(error) =
                    self.open_dialog_into(runtime, context.workspace, stack, context.header, slot)
                {
                    *status = error;
                }
                return true;
            }
            GitPointerAction::Continue => return false,
            GitPointerAction::Dialog => {}
        }
        if let Some(dialog) = slot.as_mut() {
            self.click(dialog, hit, context, options, now);
        }
        true
    }

    pub(super) fn key(
        &mut self,
        slot: &mut Option<view::GitDialog>,
        key: crossterm::event::KeyEvent,
        context: InputContext<'scope, '_, '_>,
    ) {
        let Some(dialog) = slot.as_mut() else { return };
        match dialog.handle_key(key) {
            view::GitDialogKeyAction::Close => *slot = None,
            view::GitDialogKeyAction::ClearFileClick => context.file_click.clear(),
            view::GitDialogKeyAction::Consume => {}
            view::GitDialogKeyAction::Ignore if !dialog.editing_message => match key.code {
                KeyCode::Char(' ') => {
                    dialog.toggle_selected_file_on_commit_page();
                }
                KeyCode::Insert => {
                    if let Some(text) = read_clipboard_text() {
                        dialog.append_message_paste(&text);
                    }
                }
                KeyCode::Enter => self.submit(dialog, context, false),
                _ => {}
            },
            view::GitDialogKeyAction::Ignore => {}
        }
    }

    pub(super) fn click(
        &mut self,
        dialog: &mut view::GitDialog,
        hit: Option<view::Hit>,
        context: InputContext<'scope, '_, '_>,
        options: impl FnOnce() -> RunOptions,
        now: Instant,
    ) {
        if !matches!(hit, Some(view::Hit::GitFile(_))) {
            context.file_click.clear();
        }
        match hit {
            Some(view::Hit::GitTab(page)) => dialog.select_page(page),
            Some(view::Hit::GitMessage) => dialog.editing_message = true,
            Some(view::Hit::GitGenerate) => self.start_message(
                dialog,
                context.runtime,
                context.workspace.to_path_buf(),
                options(),
                context.scope,
            ),
            Some(view::Hit::GitPrimary) => self.submit(dialog, context, true),
            Some(view::Hit::GitFile(index)) => {
                dialog.select_file_row(index);
                if let Some(file) = dialog.info.changed_files().get(index)
                    && context.file_click.is_double_click(&file.path, now)
                {
                    toggle_git_file(dialog);
                }
            }
            Some(view::Hit::GitRow(index) | view::Hit::GitAction(index)) => {
                dialog.select_file_row(index)
            }
            _ => {}
        }
    }

    fn submit(
        &mut self,
        dialog: &mut view::GitDialog,
        context: InputContext<'scope, '_, '_>,
        mouse: bool,
    ) {
        match dialog.enter_action() {
            view::GitDialogEnterAction::Primary(action) => {
                match self.execute_primary(
                    action,
                    dialog,
                    context.runtime,
                    context.workspace,
                    context.scope,
                ) {
                    PrimaryActionResult::Commit(status) => *context.header = status,
                    _ if mouse => *context.header = None,
                    _ => {}
                }
            }
            view::GitDialogEnterAction::RefreshStatus if !mouse => {
                if let Ok(info) = context.runtime.workspace_info(context.workspace) {
                    dialog.info = parse_git_status(&info);
                    *context.header = Some(dialog.info.clone());
                }
            }
            _ if mouse => *context.header = None,
            _ => {}
        }
    }

    pub(super) fn coordinator(&mut self) -> &mut DiffCoordinator {
        &mut self.coordinator
    }

    pub(super) fn open_dialog_into(
        &mut self,
        runtime: &Runtime,
        workspace: &Path,
        stack: &mut crate::dialogs::DialogStack,
        header: &mut Option<view::GitStatusInfo>,
        dialog: &mut Option<view::GitDialog>,
    ) -> std::result::Result<(), String> {
        let (info, opened) = self.coordinator.open_dialog(runtime, workspace)?;
        *header = Some(info);
        *dialog = Some(opened);
        stack.activate(crate::dialogs::DialogId::Git);
        Ok(())
    }

    pub(super) fn poll_diff(
        &mut self,
        scope: &'scope Scope<'scope, '_>,
        runtime: Option<&'scope Runtime>,
        workspace: &Path,
        mut dialog: Option<&mut view::GitDialog>,
    ) {
        self.coordinator.poll(
            scope,
            runtime,
            workspace,
            dialog.as_deref_mut(),
            &mut self.diff.job,
            &self.diff.sender,
        );
        drain_diff_results(
            &self.diff.receiver,
            self.coordinator.generation(),
            workspace,
            dialog,
        );
    }

    pub(super) fn finish_actions(
        &mut self,
        runtime: Option<&Runtime>,
        workspace: &Path,
        dialog: Option<&mut view::GitDialog>,
    ) -> Option<view::GitStatusInfo> {
        side_jobs::reap_finished_slot(&mut self.message.job);
        let status = self.coordinator.apply_pending_results(
            &self.message.receiver,
            &self.sync.receiver,
            runtime,
            workspace,
            dialog,
        );
        side_jobs::reap_finished_slot(&mut self.sync.job);
        status
    }

    pub(super) fn actions_pending(&self) -> bool {
        self.message.job.is_some() || self.sync.job.is_some()
    }

    pub(super) fn start_message(
        &mut self,
        dialog: &mut view::GitDialog,
        runtime: &'scope Runtime,
        workspace: PathBuf,
        options: RunOptions,
        scope: &'scope Scope<'scope, '_>,
    ) {
        self.coordinator.start_message_generation(
            dialog,
            &mut self.message.job,
            &self.message.sender,
            runtime,
            workspace,
            options,
            scope,
        );
    }

    pub(super) fn execute_primary(
        &mut self,
        action: view::GitPrimaryAction,
        dialog: &mut view::GitDialog,
        runtime: &'scope Runtime,
        workspace: &Path,
        scope: &'scope Scope<'scope, '_>,
    ) -> PrimaryActionResult {
        execute_primary_action(
            action,
            dialog,
            runtime,
            workspace,
            &mut self.sync.job,
            &mut self.coordinator,
            &self.sync.sender,
            scope,
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum GitPointerAction {
    Continue,
    Open,
    Dialog,
}

#[derive(Default)]
pub(super) struct DiffCoordinator {
    generation: u64,
    requested: Option<(PathBuf, String, String)>,
    message: u64,
    sync: u64,
}

impl DiffCoordinator {
    pub(super) fn start_message_generation<'scope>(
        &mut self,
        dialog: &mut view::GitDialog,
        active_job: &mut Option<std::thread::ScopedJoinHandle<'scope, ()>>,
        sender: &std::sync::mpsc::Sender<(u64, String, Result<String>)>,
        runtime: &'scope Runtime,
        workspace: PathBuf,
        options: blora_runtime::RunOptions,
        scope: &'scope std::thread::Scope<'scope, '_>,
    ) -> bool {
        if !message_generation_can_start(dialog.generating_message, active_job.is_some()) {
            return false;
        }
        let generation = self.next_message();
        dialog.generating_message = true;
        dialog.editing_message = false;
        dialog.feedback = None;
        let original_message = dialog.message.clone();
        let sender = sender.clone();
        *active_job = Some(scope.spawn(move || {
            let result = runtime.generate_git_commit_message(&workspace, &options);
            let _ = sender.send((generation, original_message, result));
        }));
        true
    }

    pub(super) fn open_dialog(
        &mut self,
        runtime: &Runtime,
        workspace: &Path,
    ) -> std::result::Result<(view::GitStatusInfo, view::GitDialog), String> {
        let info = runtime
            .workspace_info(workspace)
            .map(|raw| parse_git_status(&raw))
            .map_err(|error| error.to_string())?;
        self.invalidate_session();
        Ok((info.clone(), view::GitDialog::new(info)))
    }

    pub(super) fn invalidate_session(&mut self) {
        self.invalidate();
        self.message = self.message.wrapping_add(1);
        self.sync = self.sync.wrapping_add(1);
    }

    pub(super) fn next_message(&mut self) -> u64 {
        self.message = self.message.wrapping_add(1);
        self.message
    }

    pub(super) fn next_sync(&mut self) -> u64 {
        self.sync = self.sync.wrapping_add(1);
        self.sync
    }

    pub(super) fn drain_generated_messages(
        &self,
        receiver: &std::sync::mpsc::Receiver<(u64, String, Result<String>)>,
        dialog: Option<&mut view::GitDialog>,
    ) -> usize {
        drain_generated_messages(receiver, self.message, dialog)
    }

    pub(super) fn apply_sync_results(
        &self,
        receiver: &std::sync::mpsc::Receiver<(u64, Result<String>)>,
        runtime: Option<&Runtime>,
        workspace: &Path,
        dialog: Option<&mut view::GitDialog>,
    ) -> Option<view::GitStatusInfo> {
        apply_sync_results(receiver, self.sync, runtime, workspace, dialog)
    }

    pub(super) fn apply_pending_results(
        &self,
        generated: &std::sync::mpsc::Receiver<(u64, String, Result<String>)>,
        sync: &std::sync::mpsc::Receiver<(u64, Result<String>)>,
        runtime: Option<&Runtime>,
        workspace: &Path,
        dialog: Option<&mut view::GitDialog>,
    ) -> Option<view::GitStatusInfo> {
        let mut dialog = dialog;
        self.drain_generated_messages(generated, dialog.as_deref_mut());
        self.apply_sync_results(sync, runtime, workspace, dialog)
    }

    pub(super) fn poll<'scope>(
        &mut self,
        scope: &'scope std::thread::Scope<'scope, '_>,
        runtime: Option<&'scope Runtime>,
        workspace: &Path,
        dialog: Option<&mut view::GitDialog>,
        job: &mut Option<std::thread::ScopedJoinHandle<'scope, ()>>,
        sender: &std::sync::mpsc::Sender<(u64, PathBuf, String, Result<String>)>,
    ) {
        if job.as_ref().is_some_and(|job| job.is_finished())
            && let Some(job) = job.take()
        {
            let _ = job.join();
        }
        let Some(dialog) = dialog else {
            self.clear_dialog();
            return;
        };
        let Some(runtime) = runtime else {
            return;
        };
        if dialog.page != 0 {
            return;
        }
        let file = dialog
            .info
            .changed_files()
            .get(dialog.selected)
            .map(|file| file.path.clone());
        let Some(file) = file else {
            dialog.diff_path = None;
            dialog.diff_text.clear();
            return;
        };
        if dialog.diff_path.as_ref() != Some(&file) {
            self.invalidate();
            dialog.diff_path = Some(file.clone());
            dialog.diff_text = "正在读取差异…".to_owned();
            dialog.diff_scroll = 0;
        }
        let fingerprint = format!("{}{}", dialog.info.raw, dialog.info.diff);
        if self.requested_for(workspace, &file, &fingerprint) || job.is_some() {
            return;
        }
        let generation = self.begin(workspace.to_path_buf(), file.clone(), fingerprint);
        dialog.diff_path = Some(file.clone());
        dialog.diff_text = "正在读取差异…".to_owned();
        dialog.diff_scroll = 0;
        let sender = sender.clone();
        let path = workspace.to_path_buf();
        *job = Some(scope.spawn(move || {
            let result = if let Some((old, new)) = file.split_once(" -> ") {
                runtime.git_file_diff(&path, old).and_then(|mut diff| {
                    diff.push_str(&runtime.git_file_diff(&path, new)?);
                    Ok(diff)
                })
            } else {
                runtime.git_file_diff(&path, &file)
            };
            let _ = sender.send((generation, path, file, result));
        }));
    }

    pub(super) fn invalidate(&mut self) {
        self.requested = None;
        self.generation = self.generation.wrapping_add(1);
    }

    pub(super) fn clear_dialog(&mut self) {
        if self.requested.take().is_some() {
            self.generation = self.generation.wrapping_add(1);
        }
    }

    pub(super) fn requested_for(&self, workspace: &Path, file: &str, fingerprint: &str) -> bool {
        self.requested.as_ref()
            == Some(&(
                workspace.to_path_buf(),
                file.to_owned(),
                fingerprint.to_owned(),
            ))
    }

    pub(super) fn begin(&mut self, workspace: PathBuf, file: String, fingerprint: String) -> u64 {
        self.generation = self.generation.wrapping_add(1);
        self.requested = Some((workspace, file, fingerprint));
        self.generation
    }

    pub(super) fn generation(&self) -> u64 {
        self.generation
    }
}

fn message_generation_can_start(dialog_busy: bool, worker_active: bool) -> bool {
    !dialog_busy && !worker_active
}

pub(super) fn toggle_git_file(dialog: &mut view::GitDialog) {
    dialog.toggle_selected_file();
}

pub(super) fn apply_diff_result(dialog: &mut view::GitDialog, result: Result<String>) {
    dialog.diff_text = match result {
        Ok(text) if text.is_empty() => "没有代码差异".to_owned(),
        Ok(text) => text,
        Err(error) => format!("读取差异失败：{error}"),
    };
}

pub(super) fn apply_current_diff_result(
    dialog: &mut view::GitDialog,
    generation_matches: bool,
    workspace_matches: bool,
    file: &str,
    result: Result<String>,
) -> bool {
    if !generation_matches
        || !workspace_matches
        || !dialog
            .info
            .changed_files()
            .get(dialog.selected)
            .is_some_and(|selected| selected.path == file)
    {
        return false;
    }
    apply_diff_result(dialog, result);
    true
}

pub(super) fn drain_diff_results(
    receiver: &std::sync::mpsc::Receiver<(u64, std::path::PathBuf, String, Result<String>)>,
    generation: u64,
    workspace: &Path,
    dialog: Option<&mut view::GitDialog>,
) -> usize {
    let mut applied = 0;
    let Some(dialog) = dialog else {
        return applied;
    };
    while let Ok((result_generation, result_workspace, file, result)) = receiver.try_recv() {
        applied += usize::from(apply_current_diff_result(
            dialog,
            result_generation == generation,
            result_workspace == workspace,
            &file,
            result,
        ));
    }
    applied
}

pub(super) fn apply_generated_message(
    dialog: &mut view::GitDialog,
    original_message: &str,
    result: Result<String>,
) {
    dialog.generating_message = false;
    match result {
        Ok(message) if dialog.message == original_message => {
            dialog.message = message;
            dialog.feedback = None;
        }
        Ok(_) => dialog.feedback = Some("已保留手动编辑的提交消息".to_owned()),
        Err(error) => dialog.feedback = Some(error.to_string()),
    }
}

pub(super) fn drain_generated_messages(
    receiver: &std::sync::mpsc::Receiver<(u64, String, Result<String>)>,
    generation: u64,
    dialog: Option<&mut view::GitDialog>,
) -> usize {
    let Some(dialog) = dialog else {
        return 0;
    };
    let mut applied = 0;
    while let Ok((result_generation, original_message, result)) = receiver.try_recv() {
        if result_generation != generation || !dialog.generating_message {
            continue;
        }
        apply_generated_message(dialog, &original_message, result);
        applied += 1;
    }
    applied
}

pub(super) fn apply_sync_result(
    generation_matches: bool,
    dialog: Option<&mut view::GitDialog>,
    result: Result<String>,
) -> bool {
    if !generation_matches {
        return false;
    }
    let Some(dialog) = dialog else {
        return false;
    };
    dialog.syncing = false;
    dialog.feedback = Some(match result {
        Ok(_) => "同步完成".to_owned(),
        Err(error) => error.to_string(),
    });
    true
}

pub(super) fn drain_sync_results(
    receiver: &std::sync::mpsc::Receiver<(u64, Result<String>)>,
    generation: u64,
    dialog: Option<&mut view::GitDialog>,
) -> bool {
    let mut refresh_workspace = false;
    let mut dialog = dialog;
    while let Ok((result_generation, result)) = receiver.try_recv() {
        if !apply_sync_result(
            result_generation == generation,
            dialog.as_deref_mut(),
            result,
        ) {
            continue;
        }
        refresh_workspace = dialog
            .as_deref()
            .is_some_and(|dialog| dialog.feedback.as_deref() == Some("同步完成"));
    }
    refresh_workspace
}

pub(super) fn apply_sync_results(
    receiver: &std::sync::mpsc::Receiver<(u64, Result<String>)>,
    generation: u64,
    runtime: Option<&Runtime>,
    workspace: &Path,
    dialog: Option<&mut view::GitDialog>,
) -> Option<view::GitStatusInfo> {
    let mut dialog = dialog;
    if !drain_sync_results(receiver, generation, dialog.as_deref_mut()) {
        return None;
    }
    let info = parse_git_status(&runtime?.workspace_info(workspace).ok()?);
    if let Some(dialog) = dialog {
        dialog.info = info.clone();
    }
    Some(info)
}

pub(super) fn selected_git_paths(dialog: &view::GitDialog) -> Vec<String> {
    dialog
        .info
        .changed_files()
        .iter()
        .filter(|file| !dialog.excluded_files.contains(&file.path))
        .flat_map(|file| {
            file.original_path
                .iter()
                .chain(std::iter::once(&file.path))
                .cloned()
        })
        .collect()
}

pub(super) struct GitCommitProjection {
    pub(super) status: Option<view::GitStatusInfo>,
}

pub(super) fn commit_git_dialog(
    runtime: &Runtime,
    workspace: &Path,
    dialog: &mut view::GitDialog,
) -> GitCommitProjection {
    if dialog.message.trim().is_empty() {
        dialog.editing_message = true;
        dialog.feedback = Some("请先输入提交说明".to_owned());
        return GitCommitProjection {
            status: runtime
                .workspace_info(workspace)
                .ok()
                .map(|info| parse_git_status(&info)),
        };
    }
    let selected = selected_git_paths(dialog);
    if selected.is_empty() {
        dialog.feedback = Some("请勾选要提交的文件".to_owned());
        return GitCommitProjection {
            status: runtime
                .workspace_info(workspace)
                .ok()
                .map(|info| parse_git_status(&info)),
        };
    }
    match runtime.git_commit_selected(workspace, &dialog.message, &selected) {
        Ok(_) => {
            dialog.message.clear();
            dialog.excluded_files.clear();
            dialog.feedback = Some("提交成功".to_owned());
            let status = runtime
                .workspace_info(workspace)
                .ok()
                .map(|info| parse_git_status(&info));
            if let Some(info) = status.as_ref() {
                dialog.info = info.clone();
            }
            GitCommitProjection { status }
        }
        Err(err) => {
            dialog.feedback = Some(err.to_string());
            dialog.page = 2;
            dialog.scroll = 0;
            dialog.editing_message = false;
            GitCommitProjection {
                status: runtime
                    .workspace_info(workspace)
                    .ok()
                    .map(|info| parse_git_status(&info)),
            }
        }
    }
}

pub(super) fn start_sync<'scope>(
    action: view::GitPrimaryAction,
    dialog: &mut view::GitDialog,
    active_job: &mut Option<std::thread::ScopedJoinHandle<'scope, ()>>,
    coordinator: &mut DiffCoordinator,
    sender: &std::sync::mpsc::Sender<(u64, Result<String>)>,
    workspace: PathBuf,
    runtime: &'scope Runtime,
    scope: &'scope std::thread::Scope<'scope, '_>,
) -> bool {
    if !can_start_sync(action, dialog.syncing, active_job.is_some()) {
        return false;
    }
    dialog.syncing = true;
    dialog.feedback = None;
    let generation = coordinator.next_sync();
    let sender = sender.clone();
    *active_job = Some(scope.spawn(move || {
        let result = runtime.git_sync(&workspace, matches!(action, view::GitPrimaryAction::Pull));
        let _ = sender.send((generation, result));
    }));
    true
}

fn can_start_sync(action: view::GitPrimaryAction, syncing: bool, has_job: bool) -> bool {
    matches!(
        action,
        view::GitPrimaryAction::Pull | view::GitPrimaryAction::Push
    ) && !syncing
        && !has_job
}

pub(super) enum PrimaryActionResult {
    Commit(Option<view::GitStatusInfo>),
    SyncStarted,
    Ignored,
}

pub(super) fn execute_primary_action<'scope>(
    action: view::GitPrimaryAction,
    dialog: &mut view::GitDialog,
    runtime: &'scope Runtime,
    workspace: &Path,
    active_job: &mut Option<std::thread::ScopedJoinHandle<'scope, ()>>,
    coordinator: &mut DiffCoordinator,
    sender: &std::sync::mpsc::Sender<(u64, Result<String>)>,
    scope: &'scope std::thread::Scope<'scope, '_>,
) -> PrimaryActionResult {
    match action {
        view::GitPrimaryAction::Commit(_) => {
            PrimaryActionResult::Commit(commit_git_dialog(runtime, workspace, dialog).status)
        }
        action @ (view::GitPrimaryAction::Pull | view::GitPrimaryAction::Push) => {
            if start_sync(
                action,
                dialog,
                active_job,
                coordinator,
                sender,
                workspace.to_path_buf(),
                runtime,
                scope,
            ) {
                PrimaryActionResult::SyncStarted
            } else {
                PrimaryActionResult::Ignored
            }
        }
        view::GitPrimaryAction::None => PrimaryActionResult::Ignored,
    }
}

#[cfg(test)]
mod tests {
    use super::Runtime;
    use super::git_status::parse_git_status;
    use super::*;
    use crate::view;
    use std::path::PathBuf;

    #[test]
    fn git_pointer_routing_preserves_modal_priority() {
        assert_eq!(
            GitJobs::pointer_action(None, Some(&view::Hit::GitStatus)),
            GitPointerAction::Open
        );
        assert_eq!(
            GitJobs::pointer_action(
                Some(crate::dialogs::DialogId::Git),
                Some(&view::Hit::GitStatus)
            ),
            GitPointerAction::Dialog
        );
        assert_eq!(
            GitJobs::pointer_action(
                Some(crate::dialogs::DialogId::Tool),
                Some(&view::Hit::GitStatus)
            ),
            GitPointerAction::Continue
        );
        assert_eq!(
            GitJobs::pointer_action(Some(crate::dialogs::DialogId::Git), None),
            GitPointerAction::Dialog
        );
    }

    #[test]
    fn async_generation_tokens_invalidate_session_bound_results() {
        let mut generations = DiffCoordinator::default();
        let first_message = generations.next_message();
        let first_sync = generations.next_sync();

        generations.invalidate_session();
        let next_message = generations.next_message();
        let next_sync = generations.next_sync();
        assert!(next_message > first_message + 1);
        assert!(next_sync > first_sync + 1);
    }

    #[test]
    fn opening_git_dialog_loads_status_and_invalidates_old_async_identity_only_on_success() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let mut coordinator = DiffCoordinator::default();
        let generation = coordinator.generation();
        let workspace = std::env::temp_dir().join(format!(
            "blora-git-open-missing-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap()
        ));
        assert!(coordinator.open_dialog(&runtime, &workspace).is_err());
        assert_eq!(coordinator.generation(), generation);

        let current = std::env::current_dir().unwrap();
        let (info, dialog) = coordinator.open_dialog(&runtime, &current).unwrap();
        assert_eq!(dialog.info.raw, info.raw);
        assert!(coordinator.generation() > generation);
    }

    #[test]
    fn opening_git_dialog_commits_header_stack_and_dialog_only_on_success() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let mut jobs = GitJobs::default();
        let mut stack = crate::dialogs::DialogStack::default();
        let mut header = None;
        let mut dialog = None;
        jobs.open_dialog_into(
            &runtime,
            &std::env::current_dir().unwrap(),
            &mut stack,
            &mut header,
            &mut dialog,
        )
        .unwrap();
        assert_eq!(stack.top(), Some(crate::dialogs::DialogId::Git));
        assert!(header.is_some());
        assert!(dialog.is_some());

        let prior_header = header.as_ref().unwrap().branch.clone();
        let prior_dialog = dialog.as_ref().unwrap().info.branch.clone();
        let prior_top = stack.top();
        let missing = std::env::temp_dir().join(format!(
            "blora-git-open-into-missing-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap()
        ));
        assert!(
            jobs.open_dialog_into(&runtime, &missing, &mut stack, &mut header, &mut dialog)
                .is_err()
        );
        assert_eq!(stack.top(), prior_top);
        assert_eq!(header.as_ref().unwrap().branch, prior_header);
        assert_eq!(dialog.as_ref().unwrap().info.branch, prior_dialog);
    }
    use std::time::{Duration, Instant};

    #[test]
    fn diff_coordinator_keys_requests_and_invalidates_stale_generations() {
        let workspace = PathBuf::from("/workspace");
        let mut coordinator = DiffCoordinator::default();
        let first = coordinator.begin(workspace.clone(), "a.rs".to_owned(), "one".to_owned());
        assert!(coordinator.requested_for(&workspace, "a.rs", "one"));
        assert!(!coordinator.requested_for(&workspace, "a.rs", "two"));
        coordinator.invalidate();
        assert!(coordinator.generation() > first);
        assert!(!coordinator.requested_for(&workspace, "a.rs", "one"));
        let second = coordinator.begin(workspace.clone(), "b.rs".to_owned(), "two".to_owned());
        coordinator.clear_dialog();
        assert!(coordinator.generation() > second);
        assert!(!coordinator.requested_for(&workspace, "b.rs", "two"));
    }

    #[test]
    fn diff_poll_without_runtime_preserves_dialog_diff_state() {
        let mut dialog = view::GitDialog::new(view::GitStatusInfo {
            branch: "main".to_owned(),
            added: 0,
            removed: 0,
            ahead: 0,
            behind: 0,
            stashes: 0,
            clean: false,
            raw: " M tracked.rs".to_owned(),
            files: Some(vec![super::super::git_status::GitChangedFile {
                original_path: None,
                path: "tracked.rs".to_owned(),
                status: "M".to_owned(),
                staged: false,
            }]),
            diff: String::new(),
            log: String::new(),
        });
        dialog.diff_path = Some("previous.rs".to_owned());
        dialog.diff_text = "previous diff".to_owned();
        dialog.diff_scroll = 7;
        let (sender, _receiver) = std::sync::mpsc::channel();
        let mut coordinator = DiffCoordinator::default();

        std::thread::scope(|scope| {
            let mut job = None;
            coordinator.poll(
                scope,
                None,
                Path::new("/workspace"),
                Some(&mut dialog),
                &mut job,
                &sender,
            );
            assert!(job.is_none());
        });

        assert_eq!(dialog.diff_path.as_deref(), Some("previous.rs"));
        assert_eq!(dialog.diff_text, "previous diff");
        assert_eq!(dialog.diff_scroll, 7);
        assert_eq!(coordinator.generation(), 0);
    }

    #[test]
    fn async_git_results_update_dialog_without_overwriting_manual_edits() {
        let mut dialog = view::GitDialog::new(view::GitStatusInfo {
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
        apply_diff_result(&mut dialog, Ok(String::new()));
        assert_eq!(dialog.diff_text, "没有代码差异");
        apply_diff_result(
            &mut dialog,
            Err(blora_types::BloraError::Other("offline".into())),
        );
        assert_eq!(dialog.diff_text, "读取差异失败：offline");

        dialog.generating_message = true;
        dialog.message = "my edit".to_owned();
        apply_generated_message(&mut dialog, "original", Ok("generated".to_owned()));
        assert!(!dialog.generating_message);
        assert_eq!(dialog.message, "my edit");
        assert_eq!(dialog.feedback.as_deref(), Some("已保留手动编辑的提交消息"));

        dialog.generating_message = true;
        apply_generated_message(&mut dialog, "my edit", Ok("generated".to_owned()));
        assert_eq!(dialog.message, "generated");
        assert_eq!(dialog.feedback, None);
    }

    #[test]
    fn generated_message_drain_filters_stale_and_inactive_results() {
        let mut dialog = view::GitDialog::new(view::GitStatusInfo {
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
        let (sender, receiver) = std::sync::mpsc::channel();
        sender
            .send((4, "old".to_owned(), Ok("stale".to_owned())))
            .unwrap();
        dialog.generating_message = true;
        assert_eq!(drain_generated_messages(&receiver, 5, Some(&mut dialog)), 0);
        assert_eq!(dialog.message, "");
        assert!(dialog.generating_message);

        sender
            .send((5, "".to_owned(), Ok("fresh".to_owned())))
            .unwrap();
        assert_eq!(drain_generated_messages(&receiver, 5, Some(&mut dialog)), 1);
        assert_eq!(dialog.message, "fresh");
        assert!(!dialog.generating_message);

        sender
            .send((5, "fresh".to_owned(), Ok("ignored".to_owned())))
            .unwrap();
        assert_eq!(drain_generated_messages(&receiver, 5, Some(&mut dialog)), 0);
        assert_eq!(dialog.message, "fresh");
    }

    #[test]
    fn message_generation_respects_busy_dialog_and_existing_worker() {
        assert!(!message_generation_can_start(true, false));
        assert!(!message_generation_can_start(false, true));
        assert!(message_generation_can_start(false, false));
    }

    #[test]
    fn coordinator_applies_generated_and_sync_results_in_one_pending_result_pass() {
        let mut dialog =
            view::GitDialog::new(parse_git_status(&blora_runtime::WorkspaceInfo::default()));
        dialog.generating_message = true;
        dialog.message = "draft".to_owned();
        dialog.syncing = true;
        let mut jobs = GitJobs::default();
        jobs.message
            .sender
            .send((2, "before edit".to_owned(), Ok("generated".to_owned())))
            .unwrap();
        jobs.sync.sender.send((3, Ok("synced".to_owned()))).unwrap();
        jobs.coordinator = DiffCoordinator {
            message: 2,
            sync: 3,
            ..DiffCoordinator::default()
        };
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let info = jobs.finish_actions(
            Some(&runtime),
            &std::env::current_dir().unwrap(),
            Some(&mut dialog),
        );
        assert!(info.is_some());
        assert_eq!(dialog.message, "draft");
        assert_eq!(dialog.feedback.as_deref(), Some("同步完成"));
        assert!(!dialog.generating_message);
        assert!(!dialog.syncing);
    }

    #[test]
    fn sync_result_clears_state_only_for_current_dialog_generation() {
        let mut dialog = view::GitDialog::new(view::GitStatusInfo {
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
        dialog.syncing = true;
        assert!(!apply_sync_result(
            false,
            Some(&mut dialog),
            Ok(String::new())
        ));
        assert!(dialog.syncing);
        assert!(apply_sync_result(
            true,
            Some(&mut dialog),
            Err(blora_types::BloraError::Other("offline".into()))
        ));
        assert!(!dialog.syncing);
        assert_eq!(dialog.feedback.as_deref(), Some("offline"));
    }

    #[test]
    fn sync_result_drain_reports_only_successful_current_generation() {
        use std::sync::mpsc;

        let (sender, receiver) = mpsc::channel();
        let mut dialog = view::GitDialog::new(view::GitStatusInfo {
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
        dialog.syncing = true;
        sender.send((4, Ok(String::new()))).unwrap();
        sender
            .send((5, Err(blora_types::BloraError::Other("offline".into()))))
            .unwrap();
        sender.send((5, Ok("synced".into()))).unwrap();

        assert!(drain_sync_results(&receiver, 5, Some(&mut dialog)));
        assert!(!dialog.syncing);
        assert_eq!(dialog.feedback.as_deref(), Some("同步完成"));
        assert!(!drain_sync_results(&receiver, 5, Some(&mut dialog)));
    }

    #[test]
    fn stale_git_diff_results_do_not_replace_the_selected_file_diff() {
        let mut dialog = view::GitDialog::new(view::GitStatusInfo {
            branch: "main".to_owned(),
            added: 1,
            removed: 0,
            ahead: 0,
            behind: 0,
            stashes: 0,
            clean: false,
            raw: String::new(),
            files: Some(vec![crate::git_status::GitChangedFile {
                path: "src/current.rs".to_owned(),
                original_path: None,
                status: "M".to_owned(),
                staged: false,
            }]),
            diff: String::new(),
            log: String::new(),
        });
        dialog.diff_text = "current".to_owned();
        assert!(!apply_current_diff_result(
            &mut dialog,
            false,
            true,
            "src/current.rs",
            Ok("stale".to_owned())
        ));
        assert!(!apply_current_diff_result(
            &mut dialog,
            true,
            true,
            "src/other.rs",
            Ok("stale".to_owned())
        ));
        assert!(apply_current_diff_result(
            &mut dialog,
            true,
            true,
            "src/current.rs",
            Ok("fresh".to_owned())
        ));
        assert_eq!(dialog.diff_text, "fresh");
    }

    #[test]
    fn diff_result_drain_applies_only_the_current_workspace_generation_and_file() {
        use std::sync::mpsc;

        let workspace = PathBuf::from("/workspace");
        let (sender, receiver) = mpsc::channel();
        sender
            .send((
                4,
                PathBuf::from("/old-workspace"),
                "src/current.rs".to_owned(),
                Ok("old".to_owned()),
            ))
            .unwrap();
        sender
            .send((
                3,
                workspace.clone(),
                "src/current.rs".to_owned(),
                Ok("old generation".to_owned()),
            ))
            .unwrap();
        sender
            .send((
                4,
                workspace.clone(),
                "src/other.rs".to_owned(),
                Ok("other file".to_owned()),
            ))
            .unwrap();
        sender
            .send((
                4,
                workspace.clone(),
                "src/current.rs".to_owned(),
                Ok("current diff".to_owned()),
            ))
            .unwrap();

        let mut dialog = view::GitDialog::new(view::GitStatusInfo {
            branch: "main".to_owned(),
            added: 1,
            removed: 0,
            ahead: 0,
            behind: 0,
            stashes: 0,
            clean: false,
            raw: String::new(),
            files: Some(vec![crate::git_status::GitChangedFile {
                path: "src/current.rs".to_owned(),
                original_path: None,
                status: "M".to_owned(),
                staged: false,
            }]),
            diff: String::new(),
            log: String::new(),
        });
        assert_eq!(
            drain_diff_results(&receiver, 4, &workspace, Some(&mut dialog)),
            1
        );
        assert_eq!(dialog.diff_text, "current diff");
        assert_eq!(drain_diff_results(&receiver, 4, &workspace, None), 0);
    }

    #[test]
    fn commit_dialog_handles_real_git_quoted_paths_and_reports_full_failure() {
        use std::process::Command;
        struct Repo(PathBuf);
        impl Drop for Repo {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let repo = Repo(std::env::temp_dir().join(format!(
            "blora-git-dialog-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap()
        )));
        std::fs::create_dir(&repo.0).unwrap();
        let git = |args: &[&str]| {
            let output = Command::new("git")
                .args(args)
                .current_dir(&repo.0)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8(output.stdout).unwrap()
        };
        git(&["init", "-q"]);
        git(&["config", "user.name", "Test"]);
        git(&["config", "user.email", "test@example.invalid"]);
        git(&["config", "core.quotePath", "true"]);
        std::fs::write(repo.0.join("old 中文.txt"), "original\n").unwrap();
        std::fs::write(repo.0.join("delete me.txt"), "removed\n").unwrap();
        git(&["add", "."]);
        git(&["commit", "-qm", "initial"]);
        git(&["mv", "old 中文.txt", "new 中文.txt"]);
        git(&["rm", "delete me.txt"]);
        std::fs::write(repo.0.join("new file.txt"), "new\n").unwrap();
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let mut dialog = view::GitDialog {
            info: parse_git_status(&runtime.workspace_info(&repo.0).unwrap()),
            page: 0,
            selected: 0,
            message: "quoted paths".to_owned(),
            editing_message: false,
            generating_message: false,
            syncing: false,
            excluded_files: Default::default(),
            diff_path: None,
            diff_text: String::new(),
            diff_scroll: 0,
            scroll: 0,
            feedback: None,
            fullscreen: false,
            minimized: false,
        };
        let refreshed = commit_git_dialog(&runtime, &repo.0, &mut dialog);
        assert_eq!(dialog.feedback.as_deref(), Some("提交成功"));
        assert!(refreshed.status.is_some());
        assert!(git(&["status", "--porcelain"]).is_empty());
        assert_eq!(git(&["show", "HEAD:new 中文.txt"]), "original\n");
        assert!(!git(&["ls-tree", "--name-only", "HEAD"]).contains("old"));

        dialog.info.raw = "## main\n M missing file.txt".to_owned();
        dialog.message = "failure".to_owned();
        dialog.scroll = 100;
        let refreshed = commit_git_dialog(&runtime, &repo.0, &mut dialog);
        assert!(refreshed.status.is_some());
        assert_eq!(dialog.page, 2);
        assert_eq!(dialog.scroll, 0);
        assert!(
            dialog
                .feedback
                .as_deref()
                .unwrap()
                .contains("missing file.txt")
        );
    }

    #[test]
    fn input_preserves_header_on_keyboard_noop_but_clears_it_on_primary_click() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let workspace = tempfile::tempdir().unwrap();
        let mut info = parse_git_status(&blora_runtime::WorkspaceInfo::default());
        info.clean = true;
        let mut header = Some(info.clone());
        let mut dialog = Some(view::GitDialog::new(info));
        let mut file_click = FileClickState::default();
        thread::scope(|scope| {
            let mut jobs = GitJobs::default();
            let enter = crossterm::event::KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE);
            dialog.as_mut().unwrap().editing_message = true;
            jobs.key(
                &mut dialog,
                enter,
                InputContext {
                    runtime: &runtime,
                    scope,
                    workspace: workspace.path(),
                    header: &mut header,
                    file_click: &mut file_click,
                },
            );
            assert!(!dialog.as_ref().unwrap().editing_message);
            jobs.key(
                &mut dialog,
                enter,
                InputContext {
                    runtime: &runtime,
                    scope,
                    workspace: workspace.path(),
                    header: &mut header,
                    file_click: &mut file_click,
                },
            );
            assert!(header.is_some());
            jobs.click(
                dialog.as_mut().unwrap(),
                Some(view::Hit::GitPrimary),
                InputContext {
                    runtime: &runtime,
                    scope,
                    workspace: workspace.path(),
                    header: &mut header,
                    file_click: &mut file_click,
                },
                || panic!("not message generation"),
                Instant::now(),
            );
            assert!(header.is_none());
        });
    }

    #[test]
    fn file_click_selects_first_and_toggles_only_on_second_click() {
        let now = Instant::now();
        let mut pending = FileClickState::default();
        assert!(!pending.is_double_click("one.rs", now));
        assert!(pending.is_double_click("one.rs", now + Duration::from_millis(100)));
        assert!(!pending.is_double_click("one.rs", now + Duration::from_millis(200)));
        assert!(!pending.is_double_click("other.rs", now + Duration::from_millis(300)));
        assert!(!pending.is_double_click("other.rs", now + Duration::from_secs(1)));
    }

    #[test]
    fn file_click_owner_resets_at_session_and_dialog_boundaries() {
        let now = Instant::now();
        let mut state = FileClickState::default();
        assert!(!state.is_double_click("one.rs", now));
        state.reset_when_dialog_closed(true);
        assert!(state.is_double_click("one.rs", now + Duration::from_millis(100)));

        assert!(!state.is_double_click("one.rs", now + Duration::from_millis(200)));
        state.reset_for_session_change(true);
        assert!(!state.is_double_click("one.rs", now + Duration::from_millis(300)));
    }

    #[test]
    fn file_toggle_changes_commit_selection_without_staging() {
        let mut dialog = view::GitDialog {
            info: view::GitStatusInfo {
                branch: "main".into(),
                added: 0,
                removed: 0,
                ahead: 0,
                behind: 0,
                stashes: 0,
                clean: false,
                raw: "## main\n M src/lib.rs\n?? notes.txt".into(),
                files: None,
                diff: String::new(),
                log: String::new(),
            },
            page: 0,
            selected: 1,
            message: String::new(),
            editing_message: false,
            generating_message: false,
            syncing: false,
            excluded_files: Default::default(),
            diff_path: None,
            diff_text: String::new(),
            diff_scroll: 0,
            scroll: 0,
            feedback: None,
            fullscreen: false,
            minimized: false,
        };
        toggle_git_file(&mut dialog);
        assert!(dialog.excluded_files.contains("notes.txt"));
        assert_eq!(
            view::git_primary_action(&dialog.info, &dialog.excluded_files),
            view::GitPrimaryAction::Commit(1)
        );
        toggle_git_file(&mut dialog);
        assert!(dialog.excluded_files.is_empty());
    }

    #[test]
    fn sync_start_rejects_non_sync_actions_and_existing_jobs_without_mutation() {
        assert!(!can_start_sync(view::GitPrimaryAction::None, false, false));
        assert!(!can_start_sync(
            view::GitPrimaryAction::Commit(1),
            false,
            false
        ));
        assert!(!can_start_sync(view::GitPrimaryAction::Pull, true, false));
        assert!(!can_start_sync(view::GitPrimaryAction::Push, false, true));
        assert!(can_start_sync(view::GitPrimaryAction::Pull, false, false));
        assert!(can_start_sync(view::GitPrimaryAction::Push, false, false));
    }
}
