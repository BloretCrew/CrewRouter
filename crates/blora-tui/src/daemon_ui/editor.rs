// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Daemon workspace document editing state and cursor persistence.

use super::DaemonClient;
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use serde_json::Value;

pub(super) struct Workspace {
    browser_open: bool,
    path: String,
    entries: Vec<String>,
    selection: usize,
    preview: Option<DaemonFilePreview>,
    document: Option<DaemonDocument>,
    saved: DaemonWorkspaceState,
}

impl Default for Workspace {
    fn default() -> Self {
        Self {
            browser_open: false,
            path: String::new(),
            entries: Vec::new(),
            selection: 0,
            preview: None,
            document: None,
            saved: DaemonWorkspaceState {
                version: 1,
                ..DaemonWorkspaceState::default()
            },
        }
    }
}

impl Workspace {
    #[cfg(test)]
    pub(super) fn browser_fixture() -> Self {
        Self {
            browser_open: true,
            path: "/workspace".to_owned(),
            entries: vec!["file.rs".to_owned()],
            selection: 1,
            preview: Some(DaemonFilePreview {
                path: "file.rs".to_owned(),
                lines: vec!["contents".to_owned()],
                contents: "contents".to_owned(),
                revision: "revision".to_owned(),
            }),
            ..Self::default()
        }
    }

    #[cfg(test)]
    pub(super) fn assert_browser_reset(&self) {
        assert!(!self.browser_open);
        assert!(self.path.is_empty());
        assert!(self.entries.is_empty());
        assert_eq!(self.selection, 0);
        assert!(self.preview.is_none());
    }

    pub(super) fn browser_open(&self) -> bool {
        self.browser_open
    }

    pub(super) fn listing(&self) -> (&[String], usize) {
        (&self.entries, self.selection)
    }

    pub(super) fn preview(&self) -> Option<&DaemonFilePreview> {
        self.preview.as_ref()
    }

    pub(super) fn document(&self) -> Option<&DaemonDocument> {
        self.document.as_ref()
    }

    pub(super) fn reset_browser(&mut self) {
        self.browser_open = false;
        self.path.clear();
        self.entries.clear();
        self.selection = 0;
        self.preview = None;
    }

    pub(super) fn open(&mut self, client: &DaemonClient, session_id: &str) -> String {
        apply_open_workspace_result(
            open_workspace(client, session_id),
            &mut self.browser_open,
            &mut self.path,
            &mut self.entries,
            &mut self.selection,
            &mut self.preview,
            &mut self.saved,
        )
    }

    pub(super) fn paste(&mut self, text: &str) -> Option<&'static str> {
        paste_into_document(self.document.as_mut()?, text).notice()
    }

    pub(super) fn editor_key(
        &mut self,
        client: &DaemonClient,
        session_id: Option<&str>,
        key: KeyEvent,
    ) -> Option<String> {
        let document = self.document.as_mut()?;
        match editor_key_action(key) {
            action @ (EditorKeyAction::Close | EditorKeyAction::Discard) => {
                let result = close_editor(
                    editor_exit_action(
                        document.dirty(),
                        session_id.is_some(),
                        matches!(action, EditorKeyAction::Discard),
                    ),
                    client,
                    session_id,
                    &mut self.saved,
                    document,
                );
                Some(apply_editor_close_result(result, &mut self.document))
            }
            EditorKeyAction::Save => Some(save_document_action(
                session_id,
                &mut self.saved,
                self.preview.as_mut(),
                document,
                |session_id, state, document| save_document(client, session_id, state, document),
            )),
            EditorKeyAction::Edit => {
                handle_key(document, key);
                None
            }
            EditorKeyAction::Ignore => None,
        }
    }

    pub(super) fn browser_key(
        &mut self,
        client: &DaemonClient,
        session_id: Option<&str>,
        key: KeyCode,
        message: &mut String,
    ) {
        match workspace_browser_action(
            key,
            self.preview.is_some(),
            self.path.is_empty(),
            self.selection,
            self.entries.len(),
        ) {
            WorkspaceBrowserAction::EnterPreviewEditor => {
                if let Some(preview) = self.preview.as_ref() {
                    *message = apply_enter_preview_result(
                        enter_preview_editor(preview, &self.saved),
                        &mut self.document,
                    );
                }
            }
            action @ (WorkspaceBrowserAction::ClosePreview
            | WorkspaceBrowserAction::CloseBrowser
            | WorkspaceBrowserAction::Select(_)) => {
                if let Some(notice) = apply_workspace_browser_local_action(
                    action,
                    &mut self.browser_open,
                    &self.path,
                    &mut self.selection,
                    &mut self.preview,
                ) {
                    *message = notice;
                }
            }
            action @ (WorkspaceBrowserAction::Parent | WorkspaceBrowserAction::Refresh) => {
                let intent = if matches!(action, WorkspaceBrowserAction::Parent) {
                    WorkspaceNavigationIntent::Parent
                } else {
                    WorkspaceNavigationIntent::Refresh
                };
                navigate_workspace_action(
                    session_id,
                    intent,
                    self.enter_state(message, true),
                    |session_id, path| navigate_workspace(client, session_id, path),
                );
            }
            WorkspaceBrowserAction::Enter => {
                workspace_enter(client, session_id, self.enter_state(message, false));
            }
            WorkspaceBrowserAction::Ignore => {}
        }
    }

    fn enter_state<'state>(
        &'state mut self,
        message: &'state mut String,
        display_path: bool,
    ) -> WorkspaceEnterState<'state> {
        WorkspaceEnterState {
            path: &mut self.path,
            entries: &mut self.entries,
            selection: &mut self.selection,
            preview: &mut self.preview,
            message,
            display_path,
        }
    }
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub(super) struct DaemonWorkspaceState {
    pub(super) version: u32,
    pub(super) documents: Vec<DaemonWorkspaceDocument>,
    pub(super) active: Option<String>,
}

pub(super) fn restore_workspace_state(raw: Option<&str>) -> (DaemonWorkspaceState, String) {
    match raw {
        Some(raw) => match serde_json::from_str::<DaemonWorkspaceState>(raw) {
            Ok(saved) if saved.version == 1 => (
                saved,
                "workspace 根目录（目录以 / 结尾）；已恢复文件位置。".to_owned(),
            ),
            Ok(_) => (
                DaemonWorkspaceState {
                    version: 1,
                    ..DaemonWorkspaceState::default()
                },
                "editor workspace state version unsupported; position restore skipped".to_owned(),
            ),
            Err(error) => (
                DaemonWorkspaceState {
                    version: 1,
                    ..DaemonWorkspaceState::default()
                },
                format!("editor workspace state malformed; restore skipped: {error}"),
            ),
        },
        None => (
            DaemonWorkspaceState {
                version: 1,
                ..DaemonWorkspaceState::default()
            },
            "workspace 根目录（目录以 / 结尾）。".to_owned(),
        ),
    }
}

pub(super) fn workspace_state_read_error(error: impl std::fmt::Display) -> String {
    format!("workspace 已打开，但 editor state 读取失败：{error}")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum WorkspaceBrowserAction {
    EnterPreviewEditor,
    ClosePreview,
    CloseBrowser,
    Parent,
    Refresh,
    Select(usize),
    Enter,
    Ignore,
}

pub(super) fn apply_workspace_browser_local_action(
    action: WorkspaceBrowserAction,
    file_browser: &mut bool,
    path: &str,
    selection: &mut usize,
    preview: &mut Option<DaemonFilePreview>,
) -> Option<String> {
    match action {
        WorkspaceBrowserAction::ClosePreview => {
            *preview = None;
            Some(format!("目录：{}", workspace_display_path(path)))
        }
        WorkspaceBrowserAction::CloseBrowser => {
            *file_browser = false;
            Some("已关闭 workspace 浏览。".to_owned())
        }
        WorkspaceBrowserAction::Select(next) => {
            *selection = next;
            None
        }
        _ => None,
    }
}

pub(super) fn workspace_browser_action(
    key: KeyCode,
    has_preview: bool,
    at_root: bool,
    selection: usize,
    entry_count: usize,
) -> WorkspaceBrowserAction {
    match key {
        KeyCode::Char('e') if has_preview => WorkspaceBrowserAction::EnterPreviewEditor,
        KeyCode::Esc if has_preview => WorkspaceBrowserAction::ClosePreview,
        KeyCode::Esc if at_root => WorkspaceBrowserAction::CloseBrowser,
        KeyCode::Esc => WorkspaceBrowserAction::Parent,
        KeyCode::Char('r') if !has_preview => WorkspaceBrowserAction::Refresh,
        KeyCode::Up if !has_preview => {
            WorkspaceBrowserAction::Select(move_workspace_selection(selection, entry_count, false))
        }
        KeyCode::Down if !has_preview => {
            WorkspaceBrowserAction::Select(move_workspace_selection(selection, entry_count, true))
        }
        KeyCode::Enter if has_preview || selection < entry_count => WorkspaceBrowserAction::Enter,
        _ => WorkspaceBrowserAction::Ignore,
    }
}

pub(super) enum OpenWorkspaceResult {
    Opened {
        entries: Vec<String>,
        state: DaemonWorkspaceState,
        message: String,
    },
    ListFailed(String),
}

pub(super) fn apply_open_workspace_result(
    result: OpenWorkspaceResult,
    file_browser: &mut bool,
    path: &mut String,
    entries: &mut Vec<String>,
    selection: &mut usize,
    preview: &mut Option<DaemonFilePreview>,
    state: &mut DaemonWorkspaceState,
) -> String {
    match result {
        OpenWorkspaceResult::Opened {
            entries: next_entries,
            state: next_state,
            message,
        } => {
            *entries = next_entries;
            path.clear();
            *selection = 0;
            *preview = None;
            *file_browser = true;
            *state = next_state;
            message
        }
        OpenWorkspaceResult::ListFailed(error) => format!("读取 workspace 失败：{error}"),
    }
}

pub(super) enum WorkspaceNavigationResult {
    Listed { path: String, entries: Vec<String> },
    Failed(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum WorkspaceNavigationIntent {
    Parent,
    Refresh,
}

pub(super) fn apply_workspace_navigation(
    path: &mut String,
    entries: &mut Vec<String>,
    selection: &mut usize,
    next_path: String,
    next_entries: Vec<String>,
) {
    *path = next_path;
    *entries = next_entries;
    *selection = 0;
}

pub(super) fn navigate_workspace(
    client: &DaemonClient,
    session_id: &str,
    path: &str,
) -> WorkspaceNavigationResult {
    match client.workspace_list(session_id, path) {
        Ok(response) => WorkspaceNavigationResult::Listed {
            path: path.to_owned(),
            entries: workspace_entry_names(&response),
        },
        Err(error) => WorkspaceNavigationResult::Failed(error.to_string()),
    }
}

pub(super) fn navigate_workspace_action(
    session_id: Option<&str>,
    intent: WorkspaceNavigationIntent,
    state: WorkspaceEnterState<'_>,
    mut navigate: impl FnMut(&str, &str) -> WorkspaceNavigationResult,
) {
    let Some(session_id) = session_id else {
        return;
    };
    let target = if intent == WorkspaceNavigationIntent::Parent {
        workspace_parent_path(state.path)
    } else {
        state.path.clone()
    };
    let failure_prefix = if intent == WorkspaceNavigationIntent::Parent {
        "返回上级目录失败"
    } else {
        "刷新 workspace 失败"
    };
    match navigate(session_id, &target) {
        WorkspaceNavigationResult::Listed { path, entries } => {
            if intent == WorkspaceNavigationIntent::Refresh {
                *state.selection = (*state.selection).min(entries.len().saturating_sub(1));
                *state.path = path;
                *state.entries = entries;
            } else {
                apply_workspace_navigation(
                    state.path,
                    state.entries,
                    state.selection,
                    path,
                    entries,
                );
            }
            *state.message = if intent == WorkspaceNavigationIntent::Parent {
                format!("目录：{}", workspace_display_path(state.path))
            } else {
                "workspace 目录已刷新。".to_owned()
            };
        }
        WorkspaceNavigationResult::Failed(error) => {
            *state.message = format!("{failure_prefix}：{error}");
        }
    }
}

pub(super) enum FilePreviewResult {
    Opened(DaemonFilePreview),
    Invalid(PreviewError),
    Failed(String),
}

pub(super) fn open_file_preview(
    client: &DaemonClient,
    session_id: &str,
    path: &str,
) -> FilePreviewResult {
    match client.workspace_file(session_id, path) {
        Ok(response) => match decode_file_preview(path.to_owned(), &response) {
            Ok(preview) => FilePreviewResult::Opened(preview),
            Err(error) => FilePreviewResult::Invalid(error),
        },
        Err(error) => FilePreviewResult::Failed(error.to_string()),
    }
}

pub(super) fn open_workspace(client: &DaemonClient, session_id: &str) -> OpenWorkspaceResult {
    let result = match client.workspace_list(session_id, "") {
        Ok(result) => result,
        Err(error) => return OpenWorkspaceResult::ListFailed(error.to_string()),
    };
    let entries = workspace_entry_names(&result);
    match client.session_editor_workspace(session_id) {
        Ok(raw) => {
            let (state, message) = restore_workspace_state(raw.as_deref());
            OpenWorkspaceResult::Opened {
                entries,
                state,
                message,
            }
        }
        Err(error) => OpenWorkspaceResult::Opened {
            entries,
            state: DaemonWorkspaceState {
                version: 1,
                ..DaemonWorkspaceState::default()
            },
            message: workspace_state_read_error(error),
        },
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub(super) struct DaemonWorkspaceDocument {
    pub(super) path: String,
    pub(super) cursor: usize,
}

#[derive(Debug)]
pub(super) struct DaemonFilePreview {
    pub(super) path: String,
    pub(super) lines: Vec<String>,
    pub(super) contents: String,
    pub(super) revision: String,
}

pub(super) enum OpenPreviewDocumentResult {
    Opened(DaemonDocument),
    TooLargeOrBinary,
}

pub(super) fn open_preview_document(
    preview: &DaemonFilePreview,
    state: &DaemonWorkspaceState,
) -> OpenPreviewDocumentResult {
    if preview.contents.len() > 2 * 1024 * 1024 || preview.contents.contains('\0') {
        return OpenPreviewDocumentResult::TooLargeOrBinary;
    }
    let cursor = restored_editor_cursor(state, &preview.path, &preview.contents);
    OpenPreviewDocumentResult::Opened(DaemonDocument {
        path: preview.path.clone(),
        contents: preview.contents.clone(),
        original: preview.contents.clone(),
        revision: preview.revision.clone(),
        cursor,
    })
}

pub(super) fn enter_preview_editor(
    preview: &DaemonFilePreview,
    state: &DaemonWorkspaceState,
) -> (Option<DaemonDocument>, String) {
    match open_preview_document(preview, state) {
        OpenPreviewDocumentResult::Opened(document) => {
            let message = format!(
                "编辑：{}。Ctrl+S 保存；stale revision 会拒绝覆盖。",
                document.path
            );
            (Some(document), message)
        }
        OpenPreviewDocumentResult::TooLargeOrBinary => (
            None,
            "该文件超过编辑大小限制或包含二进制内容，保持只读。".to_owned(),
        ),
    }
}

pub(super) fn apply_enter_preview_result(
    result: (Option<DaemonDocument>, String),
    document: &mut Option<DaemonDocument>,
) -> String {
    let (opened, notice) = result;
    if let Some(opened) = opened {
        *document = Some(opened);
    }
    notice
}

pub(super) fn sync_saved_preview(
    preview: Option<&mut DaemonFilePreview>,
    document: &DaemonDocument,
) {
    let Some(preview) = preview.filter(|preview| preview.path == document.path) else {
        return;
    };
    preview.contents = document.contents.clone();
    preview.revision = document.revision.clone();
    preview.lines = document
        .contents
        .lines()
        .take(200)
        .map(str::to_owned)
        .collect();
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PreviewError {
    MissingContents,
    MissingRevision,
    TooLargeOrBinary,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum WorkspaceEnterAction {
    ClosePreview,
    OpenDirectory(String),
    OpenFile(String),
    Ignore,
}

pub(super) fn workspace_enter_action(
    preview_open: bool,
    selection: Option<&str>,
    current_path: &str,
) -> WorkspaceEnterAction {
    if preview_open {
        return WorkspaceEnterAction::ClosePreview;
    }
    let Some(entry) = selection else {
        return WorkspaceEnterAction::Ignore;
    };
    let path = workspace_child_path(current_path, entry);
    if entry.ends_with('/') {
        WorkspaceEnterAction::OpenDirectory(path)
    } else {
        WorkspaceEnterAction::OpenFile(path)
    }
}

pub(super) struct WorkspaceEnterState<'a> {
    pub(super) path: &'a mut String,
    pub(super) entries: &'a mut Vec<String>,
    pub(super) selection: &'a mut usize,
    pub(super) preview: &'a mut Option<DaemonFilePreview>,
    pub(super) message: &'a mut String,
    pub(super) display_path: bool,
}

pub(super) fn workspace_enter_with(
    session_id: Option<&str>,
    state: WorkspaceEnterState<'_>,
    mut navigate: impl FnMut(&str, &str) -> WorkspaceNavigationResult,
    mut open_file: impl FnMut(&str, &str) -> FilePreviewResult,
) {
    match workspace_enter_action(
        state.preview.is_some(),
        state.entries.get(*state.selection).map(String::as_str),
        state.path,
    ) {
        WorkspaceEnterAction::ClosePreview => {
            *state.preview = None;
            *state.message = format!("目录：{}", workspace_display_path(state.path));
        }
        WorkspaceEnterAction::OpenDirectory(path) => {
            if let Some(session_id) = session_id {
                match navigate(session_id, &path) {
                    WorkspaceNavigationResult::Listed {
                        path: next_path,
                        entries,
                    } => {
                        apply_workspace_navigation(
                            state.path,
                            state.entries,
                            state.selection,
                            next_path,
                            entries,
                        );
                        *state.message = if state.display_path {
                            format!("目录：{}", workspace_display_path(state.path))
                        } else {
                            format!("目录：{}", state.path)
                        };
                    }
                    WorkspaceNavigationResult::Failed(error) => {
                        *state.message = format!("读取目录失败：{error}");
                    }
                }
            }
        }
        WorkspaceEnterAction::OpenFile(path) => {
            if let Some(session_id) = session_id {
                match open_file(session_id, &path) {
                    FilePreviewResult::Opened(preview) => {
                        *state.preview = Some(preview);
                        *state.message =
                            format!("文件预览：{path}（最多显示前 200 行，按 e 编辑）");
                    }
                    FilePreviewResult::Invalid(error) => {
                        *state.message = match error {
                            PreviewError::MissingContents => {
                                "daemon 未返回 UTF-8 文本，文件保持不可编辑。".to_owned()
                            }
                            PreviewError::MissingRevision => {
                                "daemon 未返回文件 revision，拒绝打开可编辑副本。".to_owned()
                            }
                            PreviewError::TooLargeOrBinary => {
                                "文件超过编辑大小限制或包含二进制内容，保持只读。".to_owned()
                            }
                        };
                    }
                    FilePreviewResult::Failed(error) => {
                        *state.message = format!("读取文件失败：{error}");
                    }
                }
            }
        }
        WorkspaceEnterAction::Ignore => {}
    }
}

pub(super) fn workspace_enter(
    client: &DaemonClient,
    session_id: Option<&str>,
    state: WorkspaceEnterState<'_>,
) {
    workspace_enter_with(
        session_id,
        state,
        |session_id, path| navigate_workspace(client, session_id, path),
        |session_id, path| open_file_preview(client, session_id, path),
    );
}

pub(super) fn move_workspace_selection(selected: usize, entry_count: usize, down: bool) -> usize {
    if down {
        selected
            .saturating_add(1)
            .min(entry_count.saturating_sub(1))
    } else {
        selected
            .min(entry_count.saturating_sub(1))
            .saturating_sub(1)
    }
}

pub(super) fn decode_file_preview(
    path: String,
    response: &Value,
) -> Result<DaemonFilePreview, PreviewError> {
    let contents = response["contents"]
        .as_str()
        .ok_or(PreviewError::MissingContents)?;
    let revision = response["revision"]
        .as_str()
        .ok_or(PreviewError::MissingRevision)?;
    if contents.len() > 2 * 1024 * 1024 || contents.contains('\0') {
        return Err(PreviewError::TooLargeOrBinary);
    }
    Ok(DaemonFilePreview {
        path,
        lines: contents.lines().take(200).map(str::to_owned).collect(),
        contents: contents.to_owned(),
        revision: revision.to_owned(),
    })
}

pub(super) struct DaemonDocument {
    pub(super) path: String,
    pub(super) contents: String,
    pub(super) original: String,
    pub(super) revision: String,
    pub(super) cursor: usize,
}

pub(super) enum PasteResult {
    Inserted,
    TooLarge,
}

impl PasteResult {
    pub(super) fn notice(&self) -> Option<&'static str> {
        match self {
            Self::Inserted => None,
            Self::TooLarge => Some("粘贴内容超出 2 MiB 文件上限，未插入。"),
        }
    }
}

pub(super) fn paste_into_document(document: &mut DaemonDocument, text: &str) -> PasteResult {
    if document.contents.len().saturating_add(text.len()) > 2 * 1024 * 1024 {
        return PasteResult::TooLarge;
    }
    document.insert(text);
    PasteResult::Inserted
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum EditorExitAction {
    StayDirty,
    StayWithoutLease,
    SavePositionAndClose,
    DiscardAndClose,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum EditorKeyAction {
    Close,
    Discard,
    Save,
    Edit,
    Ignore,
}

pub(super) fn editor_key_action(key: crossterm::event::KeyEvent) -> EditorKeyAction {
    match key.code {
        KeyCode::Esc => EditorKeyAction::Close,
        KeyCode::Char('q') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            EditorKeyAction::Discard
        }
        KeyCode::Char('s') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            EditorKeyAction::Save
        }
        _ if handleable_editor_key(key) => EditorKeyAction::Edit,
        _ => EditorKeyAction::Ignore,
    }
}

fn handleable_editor_key(key: crossterm::event::KeyEvent) -> bool {
    match key.code {
        KeyCode::Left
        | KeyCode::Right
        | KeyCode::Home
        | KeyCode::End
        | KeyCode::Backspace
        | KeyCode::Delete
        | KeyCode::Enter
        | KeyCode::Tab => true,
        KeyCode::Char(_) => !key
            .modifiers
            .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER),
        _ => false,
    }
}

pub(super) fn editor_exit_action(
    dirty: bool,
    has_lease: bool,
    explicit_discard: bool,
) -> EditorExitAction {
    if explicit_discard {
        EditorExitAction::DiscardAndClose
    } else if dirty {
        EditorExitAction::StayDirty
    } else if has_lease {
        EditorExitAction::SavePositionAndClose
    } else {
        EditorExitAction::StayWithoutLease
    }
}

pub(super) enum EditorCloseResult {
    Stay(String),
    Close(String),
}

pub(super) fn apply_editor_close_result(
    result: EditorCloseResult,
    document: &mut Option<DaemonDocument>,
) -> String {
    match result {
        EditorCloseResult::Stay(notice) => notice,
        EditorCloseResult::Close(notice) => {
            *document = None;
            notice
        }
    }
}

pub(super) fn close_editor(
    action: EditorExitAction,
    client: &DaemonClient,
    session_id: Option<&str>,
    state: &mut DaemonWorkspaceState,
    document: &DaemonDocument,
) -> EditorCloseResult {
    match action {
        EditorExitAction::StayDirty => EditorCloseResult::Stay(
            "草稿尚未保存；Ctrl+S 保存，Ctrl+Q 明确放弃，Esc 保留在编辑器。".to_owned(),
        ),
        EditorExitAction::StayWithoutLease => EditorCloseResult::Stay(
            "session lease 已失效；文件编辑状态无法保存，仍保留在编辑器。".to_owned(),
        ),
        EditorExitAction::SavePositionAndClose => {
            let Some(session_id) = session_id else {
                return EditorCloseResult::Stay(
                    "session lease 已失效；文件编辑状态无法保存，仍保留在编辑器。".to_owned(),
                );
            };
            match save_document_position(client, session_id, state, document) {
                Ok(()) => EditorCloseResult::Close("已返回文件预览；位置状态已保存。".to_owned()),
                Err(error) => EditorCloseResult::Stay(format!(
                    "editor 位置状态未保存，仍保留在编辑器：{error}"
                )),
            }
        }
        EditorExitAction::DiscardAndClose => {
            let message = if let Some(session_id) = session_id {
                match save_document_position(client, session_id, state, document) {
                    Ok(()) => "已明确放弃未保存草稿；editor 位置状态已保存。".to_owned(),
                    Err(error) => format!("草稿已放弃；editor 位置状态未保存：{error}"),
                }
            } else {
                "已明确放弃未保存草稿；session lease 已失效，位置状态未保存。".to_owned()
            };
            EditorCloseResult::Close(message)
        }
    }
}

pub(super) fn handle_key(document: &mut DaemonDocument, key: KeyEvent) -> bool {
    match key.code {
        KeyCode::Left => document.move_cursor_left(),
        KeyCode::Right => document.move_cursor_right(),
        KeyCode::Home => {
            document.cursor = document.contents[..document.cursor]
                .rfind('\n')
                .map_or(0, |index| index + 1);
        }
        KeyCode::End => {
            document.cursor += document.contents[document.cursor..]
                .find('\n')
                .unwrap_or(document.contents.len() - document.cursor);
        }
        KeyCode::Backspace => document.backspace(),
        KeyCode::Delete => document.delete(),
        KeyCode::Enter => document.insert("\n"),
        KeyCode::Tab => document.insert("\t"),
        KeyCode::Char(character)
            if !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER) =>
        {
            document.insert(&character.to_string());
        }
        _ => return false,
    }
    true
}

impl DaemonDocument {
    pub(super) fn dirty(&self) -> bool {
        self.contents != self.original
    }

    pub(super) fn visible_lines(&self, height: usize) -> impl Iterator<Item = (&str, bool)> {
        let prefix = &self.contents[..self.cursor];
        let mut breaks = prefix.rmatch_indices('\n');
        let cursor_line_start = breaks.next().map_or(0, |(offset, _)| offset + 1);
        let start = height
            .checked_sub(1)
            .filter(|&above| above > 0)
            .map_or(cursor_line_start, |above| {
                breaks.nth(above - 1).map_or(0, |(offset, _)| offset + 1)
            });
        let mut offset = start;
        self.contents[start..]
            .split('\n')
            .take(height)
            .map(move |line| {
                let has_cursor = offset == cursor_line_start;
                offset += line.len() + 1;
                (line, has_cursor)
            })
    }

    pub(super) fn move_cursor_left(&mut self) {
        self.cursor = self.contents[..self.cursor]
            .char_indices()
            .next_back()
            .map_or(0, |(index, _)| index);
    }

    pub(super) fn move_cursor_right(&mut self) {
        self.cursor += self.contents[self.cursor..]
            .chars()
            .next()
            .map_or(0, char::len_utf8);
    }

    pub(super) fn insert(&mut self, text: &str) {
        let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
        self.contents.insert_str(self.cursor, &normalized);
        self.cursor += normalized.len();
    }

    pub(super) fn backspace(&mut self) {
        if self.cursor == 0 {
            return;
        }
        let start = self.contents[..self.cursor]
            .char_indices()
            .next_back()
            .map_or(0, |(index, _)| index);
        self.contents.replace_range(start..self.cursor, "");
        self.cursor = start;
    }

    pub(super) fn delete(&mut self) {
        if self.cursor == self.contents.len() {
            return;
        }
        let end = self.cursor
            + self.contents[self.cursor..]
                .chars()
                .next()
                .map_or(0, char::len_utf8);
        self.contents.replace_range(self.cursor..end, "");
    }
}

pub(super) fn remember_editor_document(
    state: &mut DaemonWorkspaceState,
    document: &DaemonDocument,
) {
    state.version = 1;
    state.active = Some(document.path.clone());
    if let Some(saved) = state
        .documents
        .iter_mut()
        .find(|saved| saved.path == document.path)
    {
        saved.cursor = document.cursor;
    } else {
        if state.documents.len() >= 64 {
            state.documents.remove(0);
        }
        state.documents.push(DaemonWorkspaceDocument {
            path: document.path.clone(),
            cursor: document.cursor,
        });
    }
}

fn save_daemon_workspace_state(
    client: &DaemonClient,
    session_id: &str,
    state: &DaemonWorkspaceState,
) -> Result<(), String> {
    let serialized = serde_json::to_string(state).map_err(|error| error.to_string())?;
    client
        .update_session_editor_workspace(session_id, &serialized)
        .map_err(|error| error.to_string())?;
    Ok(())
}

pub(super) fn save_document_position(
    client: &DaemonClient,
    session_id: &str,
    state: &mut DaemonWorkspaceState,
    document: &DaemonDocument,
) -> Result<(), String> {
    remember_editor_document(state, document);
    save_daemon_workspace_state(client, session_id, state)
}

pub(super) enum SaveDocumentResult {
    Saved { state_error: Option<String> },
    Failed(String),
}

pub(super) fn apply_save_result(
    result: SaveDocumentResult,
    preview: Option<&mut DaemonFilePreview>,
    document: &DaemonDocument,
) -> String {
    match result {
        SaveDocumentResult::Saved { state_error } => {
            sync_saved_preview(preview, document);
            let mut message = format!("已保存 {}。", document.path);
            if let Some(error) = state_error {
                message.push_str(&format!(" editor 位置状态保存失败：{error}"));
            }
            message
        }
        SaveDocumentResult::Failed(error) => {
            format!("保存失败，草稿仍保留；若为 409，请重新读取并手动比较：{error}")
        }
    }
}

pub(super) fn save_document(
    client: &DaemonClient,
    session_id: &str,
    state: &mut DaemonWorkspaceState,
    document: &mut DaemonDocument,
) -> SaveDocumentResult {
    let receipt = match client.write_workspace_file(
        session_id,
        &document.path,
        &document.contents,
        &document.revision,
    ) {
        Ok(receipt) => receipt,
        Err(error) => return SaveDocumentResult::Failed(error.to_string()),
    };
    document.revision = receipt["revision"]
        .as_str()
        .unwrap_or(&document.revision)
        .to_owned();
    document.original = document.contents.clone();
    remember_editor_document(state, document);
    let state_error = save_daemon_workspace_state(client, session_id, state).err();
    SaveDocumentResult::Saved { state_error }
}

pub(super) fn save_document_action(
    session_id: Option<&str>,
    state: &mut DaemonWorkspaceState,
    preview: Option<&mut DaemonFilePreview>,
    document: &mut DaemonDocument,
    save: impl FnOnce(&str, &mut DaemonWorkspaceState, &mut DaemonDocument) -> SaveDocumentResult,
) -> String {
    if !document.dirty() {
        return format!("{} 没有未保存修改。", document.path);
    }
    let Some(session_id) = session_id else {
        return "session lease 已失效，草稿仍保留在当前界面。".to_owned();
    };
    apply_save_result(save(session_id, state, document), preview, document)
}

pub(super) fn restored_editor_cursor(
    state: &DaemonWorkspaceState,
    path: &str,
    contents: &str,
) -> usize {
    let Some(document) = state
        .documents
        .iter()
        .find(|document| document.path == path)
    else {
        return 0;
    };
    let mut cursor = document.cursor.min(contents.len());
    while !contents.is_char_boundary(cursor) {
        cursor = cursor.saturating_sub(1);
    }
    cursor
}

pub(super) fn workspace_entry_names(response: &Value) -> Vec<String> {
    response["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|entry| entry.trim_end_matches('/') != ".git")
        .map(str::to_owned)
        .collect()
}

pub(super) fn workspace_display_path(path: &str) -> &str {
    if path.is_empty() { "." } else { path }
}

pub(super) fn workspace_child_path(parent: &str, entry: &str) -> String {
    let child = entry.trim_end_matches('/');
    if parent.is_empty() {
        child.to_owned()
    } else {
        format!("{parent}/{child}")
    }
}

pub(super) fn workspace_parent_path(path: &str) -> String {
    std::path::Path::new(path)
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .map(|parent| parent.to_string_lossy().into_owned())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::{
        DaemonDocument, DaemonFilePreview, DaemonWorkspaceDocument, DaemonWorkspaceState,
        EditorExitAction, EditorKeyAction, FilePreviewResult, OpenPreviewDocumentResult,
        OpenWorkspaceResult, PasteResult, PreviewError, SaveDocumentResult, WorkspaceBrowserAction,
        WorkspaceEnterAction, WorkspaceEnterState, WorkspaceNavigationIntent,
        WorkspaceNavigationResult, apply_editor_close_result, apply_enter_preview_result,
        apply_open_workspace_result, apply_save_result, apply_workspace_browser_local_action,
        apply_workspace_navigation, decode_file_preview, editor_exit_action, editor_key_action,
        enter_preview_editor, handle_key, move_workspace_selection, navigate_workspace_action,
        open_preview_document, paste_into_document, restore_workspace_state, save_document_action,
        sync_saved_preview, workspace_browser_action, workspace_child_path, workspace_display_path,
        workspace_enter_action, workspace_enter_with, workspace_parent_path,
    };
    use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
    use serde_json::json;

    #[test]
    fn workspace_browser_key_routing_preserves_preview_and_navigation_priority() {
        assert_eq!(
            workspace_browser_action(KeyCode::Esc, true, false, 0, 2),
            WorkspaceBrowserAction::ClosePreview
        );
        assert_eq!(
            workspace_browser_action(KeyCode::Esc, false, true, 0, 2),
            WorkspaceBrowserAction::CloseBrowser
        );
        assert_eq!(
            workspace_browser_action(KeyCode::Esc, false, false, 0, 2),
            WorkspaceBrowserAction::Parent
        );
        assert_eq!(
            workspace_browser_action(KeyCode::Char('r'), true, false, 0, 2),
            WorkspaceBrowserAction::Ignore
        );
        assert_eq!(
            workspace_browser_action(KeyCode::Char('e'), true, false, 0, 2),
            WorkspaceBrowserAction::EnterPreviewEditor
        );
        assert_eq!(
            workspace_browser_action(KeyCode::Down, false, false, 0, 2),
            WorkspaceBrowserAction::Select(1)
        );
        assert_eq!(
            workspace_browser_action(KeyCode::Down, false, false, 1, 2),
            WorkspaceBrowserAction::Select(1)
        );
        assert_eq!(
            workspace_browser_action(KeyCode::Up, true, false, 1, 2),
            WorkspaceBrowserAction::Ignore
        );
        assert_eq!(
            workspace_browser_action(KeyCode::Enter, false, false, 0, 0),
            WorkspaceBrowserAction::Ignore
        );
        assert_eq!(
            workspace_browser_action(KeyCode::Enter, false, false, 4, 2),
            WorkspaceBrowserAction::Ignore
        );
        assert_eq!(
            workspace_browser_action(KeyCode::Enter, true, false, 4, 2),
            WorkspaceBrowserAction::Enter
        );
    }

    #[test]
    fn workspace_browser_local_actions_commit_selection_and_close_state() {
        let mut file_browser = true;
        let mut selection = 0;
        let mut preview = Some(DaemonFilePreview {
            path: "src/main.rs".to_owned(),
            lines: vec!["fn main() {}".to_owned()],
            contents: "fn main() {}".to_owned(),
            revision: "rev".to_owned(),
        });
        assert_eq!(
            apply_workspace_browser_local_action(
                WorkspaceBrowserAction::Select(2),
                &mut file_browser,
                "src",
                &mut selection,
                &mut preview,
            ),
            None
        );
        assert_eq!(selection, 2);
        assert_eq!(
            apply_workspace_browser_local_action(
                WorkspaceBrowserAction::ClosePreview,
                &mut file_browser,
                "src",
                &mut selection,
                &mut preview,
            )
            .as_deref(),
            Some("目录：src")
        );
        assert!(preview.is_none());
        assert_eq!(
            apply_workspace_browser_local_action(
                WorkspaceBrowserAction::CloseBrowser,
                &mut file_browser,
                "src",
                &mut selection,
                &mut preview,
            )
            .as_deref(),
            Some("已关闭 workspace 浏览。")
        );
        assert!(!file_browser);
    }

    #[test]
    fn editor_close_projection_retains_or_clears_document_by_result() {
        let make_document = || DaemonDocument {
            path: "main.rs".to_owned(),
            contents: "fn main() {}".to_owned(),
            original: "fn main() {}".to_owned(),
            revision: "rev".to_owned(),
            cursor: 0,
        };
        let mut active = Some(make_document());
        assert_eq!(
            apply_editor_close_result(
                super::EditorCloseResult::Stay("stay".to_owned()),
                &mut active,
            ),
            "stay"
        );
        assert!(active.is_some());
        assert_eq!(
            apply_editor_close_result(
                super::EditorCloseResult::Close("closed".to_owned()),
                &mut active,
            ),
            "closed"
        );
        assert!(active.is_none());
    }

    #[test]
    fn preview_editor_result_commits_open_and_preserves_document_on_failure() {
        let make_document = |path: &str| DaemonDocument {
            path: path.to_owned(),
            contents: "text".to_owned(),
            original: "text".to_owned(),
            revision: "rev".to_owned(),
            cursor: 0,
        };
        let mut active = Some(make_document("old.txt"));
        let notice = apply_enter_preview_result(
            (Some(make_document("new.txt")), "opened".to_owned()),
            &mut active,
        );
        assert_eq!(notice, "opened");
        assert_eq!(
            active.as_ref().map(|document| document.path.as_str()),
            Some("new.txt")
        );

        let notice = apply_enter_preview_result((None, "read-only".to_owned()), &mut active);
        assert_eq!(notice, "read-only");
        assert_eq!(
            active.as_ref().map(|document| document.path.as_str()),
            Some("new.txt")
        );
    }

    #[test]
    fn editor_key_routing_prioritizes_shortcuts_and_ignores_modified_text() {
        assert_eq!(
            editor_key_action(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE)),
            EditorKeyAction::Close
        );
        assert_eq!(
            editor_key_action(KeyEvent::new(KeyCode::Char('q'), KeyModifiers::CONTROL)),
            EditorKeyAction::Discard
        );
        assert_eq!(
            editor_key_action(KeyEvent::new(KeyCode::Char('s'), KeyModifiers::CONTROL)),
            EditorKeyAction::Save
        );
        assert_eq!(
            editor_key_action(KeyEvent::new(KeyCode::Char('x'), KeyModifiers::NONE)),
            EditorKeyAction::Edit
        );
        assert_eq!(
            editor_key_action(KeyEvent::new(KeyCode::Char('x'), KeyModifiers::CONTROL)),
            EditorKeyAction::Ignore
        );
    }

    #[test]
    fn paste_respects_document_size_limit_without_partial_insert() {
        let mut document = DaemonDocument {
            path: "file.txt".to_owned(),
            contents: "a".repeat(2 * 1024 * 1024 - 1),
            original: String::new(),
            revision: String::new(),
            cursor: 0,
        };
        assert!(matches!(
            paste_into_document(&mut document, "b"),
            PasteResult::Inserted
        ));
        assert_eq!(document.contents.len(), 2 * 1024 * 1024);

        let result = paste_into_document(&mut document, "c");
        assert!(matches!(result, PasteResult::TooLarge));
        assert_eq!(
            result.notice(),
            Some("粘贴内容超出 2 MiB 文件上限，未插入。")
        );
        assert_eq!(document.contents.len(), 2 * 1024 * 1024);
    }

    #[test]
    fn workspace_selection_movement_and_refresh_clamp_to_available_entries() {
        assert_eq!(move_workspace_selection(0, 3, false), 0);
        assert_eq!(move_workspace_selection(1, 3, false), 0);
        assert_eq!(move_workspace_selection(1, 3, true), 2);
        assert_eq!(move_workspace_selection(2, 3, true), 2);
        assert_eq!(move_workspace_selection(5, 0, true), 0);
    }

    #[test]
    fn applying_workspace_navigation_replaces_directory_and_resets_selection() {
        let mut path = "src/old".to_owned();
        let mut entries = vec!["old.txt".to_owned()];
        let mut selection = 5;
        apply_workspace_navigation(
            &mut path,
            &mut entries,
            &mut selection,
            "src/new".to_owned(),
            vec!["new.txt".to_owned(), "nested/".to_owned()],
        );
        assert_eq!(path, "src/new");
        assert_eq!(entries, vec!["new.txt", "nested/"]);
        assert_eq!(selection, 0);
    }

    #[test]
    fn applying_workspace_open_resets_browser_only_on_success() {
        let mut file_browser = false;
        let mut path = "old/path".to_owned();
        let mut entries = vec!["old".to_owned()];
        let mut selection = 3;
        let mut preview = Some(DaemonFilePreview {
            path: "old/file".to_owned(),
            lines: Vec::new(),
            contents: String::new(),
            revision: String::new(),
        });
        let mut state = DaemonWorkspaceState::default();
        assert_eq!(
            apply_open_workspace_result(
                OpenWorkspaceResult::Opened {
                    entries: vec!["root/".to_owned()],
                    state: DaemonWorkspaceState {
                        version: 1,
                        ..DaemonWorkspaceState::default()
                    },
                    message: "opened".to_owned(),
                },
                &mut file_browser,
                &mut path,
                &mut entries,
                &mut selection,
                &mut preview,
                &mut state,
            ),
            "opened"
        );
        assert!(file_browser);
        assert!(path.is_empty());
        assert_eq!(entries, vec!["root/"]);
        assert_eq!(selection, 0);
        assert!(preview.is_none());
        assert_eq!(state.version, 1);

        assert_eq!(
            apply_open_workspace_result(
                OpenWorkspaceResult::ListFailed("offline".to_owned()),
                &mut file_browser,
                &mut path,
                &mut entries,
                &mut selection,
                &mut preview,
                &mut state,
            ),
            "读取 workspace 失败：offline"
        );
        assert!(file_browser);
        assert_eq!(entries, vec!["root/"]);
    }

    #[test]
    fn workspace_navigation_action_resets_or_clamps_selection_by_intent() {
        let mut path = "src/old".to_owned();
        let mut entries = vec!["old".to_owned()];
        let mut selection = 0;
        let mut preview = None;
        let mut message = String::new();
        navigate_workspace_action(
            Some("ses_test"),
            WorkspaceNavigationIntent::Parent,
            WorkspaceEnterState {
                path: &mut path,
                entries: &mut entries,
                selection: &mut selection,
                preview: &mut preview,
                message: &mut message,
                display_path: true,
            },
            |session_id, target| {
                assert_eq!(session_id, "ses_test");
                assert_eq!(target, "src");
                WorkspaceNavigationResult::Listed {
                    path: target.to_owned(),
                    entries: vec!["one".to_owned(), "two".to_owned()],
                }
            },
        );
        assert_eq!(path, "src");
        assert_eq!(selection, 0);
        assert_eq!(message, "目录：src");

        selection = 9;
        navigate_workspace_action(
            Some("ses_test"),
            WorkspaceNavigationIntent::Refresh,
            WorkspaceEnterState {
                path: &mut path,
                entries: &mut entries,
                selection: &mut selection,
                preview: &mut preview,
                message: &mut message,
                display_path: true,
            },
            |_, target| {
                assert_eq!(target, "src");
                WorkspaceNavigationResult::Listed {
                    path: target.to_owned(),
                    entries: vec!["one".to_owned(), "two".to_owned()],
                }
            },
        );
        assert_eq!(selection, 1);
        assert_eq!(entries, vec!["one", "two"]);
        assert_eq!(message, "workspace 目录已刷新。");

        navigate_workspace_action(
            Some("ses_test"),
            WorkspaceNavigationIntent::Refresh,
            WorkspaceEnterState {
                path: &mut path,
                entries: &mut entries,
                selection: &mut selection,
                preview: &mut preview,
                message: &mut message,
                display_path: true,
            },
            |_, _| WorkspaceNavigationResult::Failed("offline".to_owned()),
        );
        assert_eq!(selection, 1);
        assert_eq!(entries, vec!["one", "two"]);
        assert_eq!(message, "刷新 workspace 失败：offline");
    }

    #[test]
    fn opening_preview_document_restores_cursor_and_fails_closed_for_unsafe_content() {
        let preview = DaemonFilePreview {
            path: "src/file.txt".to_owned(),
            lines: vec!["first".to_owned(), "second".to_owned()],
            contents: "first\nsecond".to_owned(),
            revision: "rev_1".to_owned(),
        };
        let state = DaemonWorkspaceState {
            version: 1,
            documents: vec![DaemonWorkspaceDocument {
                path: preview.path.clone(),
                cursor: 8,
            }],
            active: Some(preview.path.clone()),
        };
        match open_preview_document(&preview, &state) {
            OpenPreviewDocumentResult::Opened(document) => {
                assert_eq!(document.path, preview.path);
                assert_eq!(document.contents, preview.contents);
                assert_eq!(document.original, preview.contents);
                assert_eq!(document.revision, preview.revision);
                assert_eq!(document.cursor, 8);
            }
            OpenPreviewDocumentResult::TooLargeOrBinary => panic!("expected text document"),
        }
        let (document, notice) = enter_preview_editor(&preview, &state);
        assert_eq!(document.as_ref().map(|document| document.cursor), Some(8));
        assert_eq!(
            notice,
            "编辑：src/file.txt。Ctrl+S 保存；stale revision 会拒绝覆盖。"
        );

        let binary = DaemonFilePreview {
            contents: "text\0binary".to_owned(),
            ..preview
        };
        let (document, notice) = enter_preview_editor(&binary, &state);
        assert!(document.is_none());
        assert_eq!(notice, "该文件超过编辑大小限制或包含二进制内容，保持只读。");
        assert!(matches!(
            open_preview_document(&binary, &state),
            OpenPreviewDocumentResult::TooLargeOrBinary
        ));
    }

    #[test]
    fn applying_save_result_syncs_preview_only_on_success_and_preserves_notice() {
        let document = DaemonDocument {
            path: "src/file.txt".to_owned(),
            contents: "updated\nsecond".to_owned(),
            original: "first\nsecond".to_owned(),
            revision: "rev_2".to_owned(),
            cursor: 3,
        };
        let mut preview = DaemonFilePreview {
            path: document.path.clone(),
            lines: vec!["first".to_owned(), "second".to_owned()],
            contents: "first\nsecond".to_owned(),
            revision: "rev_1".to_owned(),
        };
        let notice = apply_save_result(
            SaveDocumentResult::Saved {
                state_error: Some("state unavailable".to_owned()),
            },
            Some(&mut preview),
            &document,
        );
        assert_eq!(preview.contents, document.contents);
        assert_eq!(preview.revision, document.revision);
        assert_eq!(
            notice,
            "已保存 src/file.txt。 editor 位置状态保存失败：state unavailable"
        );

        let notice = apply_save_result(
            SaveDocumentResult::Failed("stale".to_owned()),
            Some(&mut preview),
            &document,
        );
        assert_eq!(preview.contents, document.contents);
        assert!(notice.contains("保存失败，草稿仍保留"));
        assert!(notice.ends_with("stale"));
    }

    #[test]
    fn save_action_keeps_clean_and_unleased_drafts_without_backend_calls() {
        let mut state = DaemonWorkspaceState::default();
        let mut save_called = false;
        let mut clean = DaemonDocument {
            path: "src/file.txt".to_owned(),
            contents: "same".to_owned(),
            original: "same".to_owned(),
            revision: "rev_1".to_owned(),
            cursor: 0,
        };
        assert_eq!(
            save_document_action(None, &mut state, None, &mut clean, |_, _, _| {
                save_called = true;
                SaveDocumentResult::Failed("unexpected save".to_owned())
            }),
            "src/file.txt 没有未保存修改。"
        );

        let mut dirty = DaemonDocument {
            contents: "changed".to_owned(),
            ..clean
        };
        assert_eq!(
            save_document_action(None, &mut state, None, &mut dirty, |_, _, _| {
                save_called = true;
                SaveDocumentResult::Failed("unexpected save".to_owned())
            }),
            "session lease 已失效，草稿仍保留在当前界面。"
        );
        assert_eq!(dirty.contents, "changed");
        assert!(!save_called);
    }

    #[test]
    fn file_preview_requires_revision_and_rejects_binary_or_oversized_contents() {
        assert_eq!(
            decode_file_preview("a.txt".to_owned(), &json!({"contents":"hello"})).unwrap_err(),
            PreviewError::MissingRevision
        );
        assert_eq!(
            decode_file_preview(
                "a.txt".to_owned(),
                &json!({"contents":"a\0b", "revision":"r1"})
            )
            .unwrap_err(),
            PreviewError::TooLargeOrBinary
        );
        assert_eq!(
            decode_file_preview(
                "a.txt".to_owned(),
                &json!({"contents":"x".repeat(2 * 1024 * 1024 + 1), "revision":"r1"})
            )
            .unwrap_err(),
            PreviewError::TooLargeOrBinary
        );
    }

    #[test]
    fn file_preview_preserves_complete_contents_and_limits_display_lines() {
        let contents = (0..205)
            .map(|line| format!("line-{line}"))
            .collect::<Vec<_>>()
            .join("\n");
        let preview = decode_file_preview(
            "src/main.rs".to_owned(),
            &json!({"contents":contents, "revision":"etag-1"}),
        )
        .unwrap();
        assert_eq!(preview.path, "src/main.rs");
        assert_eq!(preview.revision, "etag-1");
        assert_eq!(preview.contents.lines().count(), 205);
        assert_eq!(preview.lines.len(), 200);
        assert_eq!(preview.lines.last().map(String::as_str), Some("line-199"));
    }

    #[test]
    fn saved_preview_updates_only_matching_path_and_caps_display_lines() {
        let contents = (0..205)
            .map(|index| format!("line-{index}"))
            .collect::<Vec<_>>()
            .join("\n");
        let document = DaemonDocument {
            path: "src/main.rs".to_owned(),
            contents: contents.clone(),
            original: String::new(),
            revision: "new-revision".to_owned(),
            cursor: 8,
        };
        let mut preview = DaemonFilePreview {
            path: "src/main.rs".to_owned(),
            lines: vec!["old".to_owned()],
            contents: "old".to_owned(),
            revision: "old-revision".to_owned(),
        };
        sync_saved_preview(Some(&mut preview), &document);
        assert_eq!(preview.contents, contents);
        assert_eq!(preview.revision, "new-revision");
        assert_eq!(preview.lines.len(), 200);
        assert_eq!(preview.lines.last().map(String::as_str), Some("line-199"));

        let mut unrelated = DaemonFilePreview {
            path: "README.md".to_owned(),
            lines: vec!["keep".to_owned()],
            contents: "keep".to_owned(),
            revision: "keep-revision".to_owned(),
        };
        sync_saved_preview(Some(&mut unrelated), &document);
        assert_eq!(unrelated.contents, "keep");
        sync_saved_preview(None, &document);
    }

    #[test]
    fn editor_exit_requires_explicit_discard_and_live_lease_for_position_save() {
        assert_eq!(
            editor_exit_action(true, true, false),
            EditorExitAction::StayDirty
        );
        assert_eq!(
            editor_exit_action(true, false, false),
            EditorExitAction::StayDirty
        );
        assert_eq!(
            editor_exit_action(false, false, false),
            EditorExitAction::StayWithoutLease
        );
        assert_eq!(
            editor_exit_action(false, true, false),
            EditorExitAction::SavePositionAndClose
        );
        assert_eq!(
            editor_exit_action(true, false, true),
            EditorExitAction::DiscardAndClose
        );
    }

    #[test]
    fn daemon_editor_only_builds_viewport_rows_around_the_cursor() {
        let contents = "first\n\n第三行\nfourth\n";
        let mut document = DaemonDocument {
            path: "test.txt".into(),
            contents: contents.into(),
            original: contents.into(),
            revision: String::new(),
            cursor: contents.find('三').unwrap(),
        };
        assert_eq!(
            document.visible_lines(2).collect::<Vec<_>>(),
            [("", false), ("第三行", true)]
        );
        assert_eq!(document.visible_lines(0).count(), 0);
        document.cursor = contents.len();
        assert_eq!(
            document.visible_lines(2).collect::<Vec<_>>(),
            [("fourth", false), ("", true)]
        );
        document.cursor = 0;
        assert_eq!(
            document.visible_lines(2).collect::<Vec<_>>(),
            [("first", true), ("", false)]
        );
    }

    #[test]
    fn daemon_document_editing_preserves_utf8_cursor_boundaries() {
        let mut document = DaemonDocument {
            path: "edit.txt".to_owned(),
            contents: "a🙂b".to_owned(),
            original: "a🙂b".to_owned(),
            revision: "revision".to_owned(),
            cursor: 1,
        };
        document.move_cursor_right();
        document.insert("中");
        assert_eq!(document.contents, "a🙂中b");
        assert_eq!(&document.contents[document.cursor..], "b");
        document.backspace();
        assert_eq!(document.contents, "a🙂b");
        document.delete();
        assert_eq!(document.contents, "a🙂");
        assert!(document.dirty());
    }

    #[test]
    fn editor_key_owner_handles_unicode_edits_and_line_boundaries() {
        let mut document = DaemonDocument {
            path: "edit.txt".to_owned(),
            contents: "ab\ncd".to_owned(),
            original: "ab\ncd".to_owned(),
            revision: String::new(),
            cursor: 1,
        };
        let key = |code| KeyEvent::new(code, KeyModifiers::NONE);
        assert!(handle_key(&mut document, key(KeyCode::End)));
        assert_eq!(document.cursor, 2);
        assert!(handle_key(&mut document, key(KeyCode::Enter)));
        assert_eq!(document.contents, "ab\n\ncd");
        assert!(handle_key(&mut document, key(KeyCode::Char('界'))));
        assert_eq!(document.contents, "ab\n界\ncd");
        assert!(!handle_key(&mut document, key(KeyCode::Esc)));
        assert!(!handle_key(
            &mut document,
            KeyEvent::new(KeyCode::Char('x'), KeyModifiers::CONTROL)
        ));
    }

    #[test]
    fn workspace_browser_paths_keep_root_relative_and_parent_navigation() {
        assert_eq!(workspace_display_path(""), ".");
        assert_eq!(workspace_display_path("src"), "src");
        assert_eq!(workspace_child_path("", "src/"), "src");
        assert_eq!(workspace_child_path("src", "main.rs"), "src/main.rs");
        assert_eq!(workspace_parent_path("src/nested"), "src");
        assert_eq!(workspace_parent_path("src"), "");
    }

    #[test]
    fn workspace_enter_decision_separates_preview_directory_file_and_empty_selection() {
        assert_eq!(
            workspace_enter_action(true, Some("file.txt"), "src"),
            WorkspaceEnterAction::ClosePreview
        );
        assert_eq!(
            workspace_enter_action(false, Some("nested/"), "src"),
            WorkspaceEnterAction::OpenDirectory("src/nested".to_owned())
        );
        assert_eq!(
            workspace_enter_action(false, Some("main.rs"), "src"),
            WorkspaceEnterAction::OpenFile("src/main.rs".to_owned())
        );
        assert_eq!(
            workspace_enter_action(false, None, ""),
            WorkspaceEnterAction::Ignore
        );
    }

    #[test]
    fn workspace_enter_closes_preview_without_backend_and_ignores_empty_selection() {
        let mut path = "src".to_owned();
        let mut entries = Vec::new();
        let mut selection = 0;
        let mut preview = Some(DaemonFilePreview {
            path: "src/file.txt".to_owned(),
            lines: Vec::new(),
            contents: String::new(),
            revision: "rev_1".to_owned(),
        });
        let mut message = String::new();
        let called = std::cell::Cell::new(false);
        workspace_enter_with(
            None,
            WorkspaceEnterState {
                path: &mut path,
                entries: &mut entries,
                selection: &mut selection,
                preview: &mut preview,
                message: &mut message,
                display_path: true,
            },
            |_, _| {
                called.set(true);
                WorkspaceNavigationResult::Failed("unexpected".to_owned())
            },
            |_, _| {
                called.set(true);
                FilePreviewResult::Failed("unexpected".to_owned())
            },
        );
        assert!(preview.is_none());
        assert_eq!(message, "目录：src");
        assert!(!called.get());

        message.clear();
        workspace_enter_with(
            None,
            WorkspaceEnterState {
                path: &mut path,
                entries: &mut entries,
                selection: &mut selection,
                preview: &mut preview,
                message: &mut message,
                display_path: true,
            },
            |_, _| unreachable!(),
            |_, _| unreachable!(),
        );
        assert!(message.is_empty());
    }

    #[test]
    fn workspace_state_restore_accepts_v1_and_degrades_invalid_payloads() {
        let (saved, message) = restore_workspace_state(Some(
            r#"{"version":1,"documents":[{"path":"src/main.rs","cursor":7}],"active":"src/main.rs"}"#,
        ));
        assert_eq!(saved.version, 1);
        assert_eq!(saved.active.as_deref(), Some("src/main.rs"));
        assert!(message.contains("已恢复文件位置"));

        let (missing, message) = restore_workspace_state(None);
        assert_eq!(missing.version, 1);
        assert!(message.contains("workspace 根目录"));

        let (unsupported, message) =
            restore_workspace_state(Some(r#"{"version":2,"documents":[],"active":null}"#));
        assert_eq!(unsupported.version, 1);
        assert!(message.contains("version unsupported"));

        let (malformed, message) = restore_workspace_state(Some("not json"));
        assert_eq!(malformed.version, 1);
        assert!(message.contains("malformed"));
    }
}
