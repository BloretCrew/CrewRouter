// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::GitChangedFile;
use crossterm::event::KeyCode;
use std::cell::Cell;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContextAction {
    SetPage(usize),
    CyclePage(isize),
    SetRange(usize),
    CycleRange,
    Ignore,
}

impl ContextAction {
    pub fn from_key(code: KeyCode) -> Self {
        match code {
            KeyCode::Left | KeyCode::BackTab => Self::CyclePage(-1),
            KeyCode::Right | KeyCode::Tab => Self::CyclePage(1),
            KeyCode::Char('r' | 'R') => Self::CycleRange,
            _ => Self::Ignore,
        }
    }

    pub fn from_hit(hit: &super::Hit) -> Self {
        match hit {
            super::Hit::ContextTab(page) => Self::SetPage(*page),
            super::Hit::ContextRange(range) => Self::SetRange(*range),
            _ => Self::Ignore,
        }
    }
}

#[derive(Clone, Debug)]
/// Bloret PassPort device-flow login dialog shown while a login is pending.
pub struct PassportDialog {
    pub user_code: String,
    pub verification_uri: String,
    /// True once the browser hand-off has been attempted; switches the footer.
    pub opened_browser: bool,
}

#[derive(Clone, Debug)]
pub struct ProjectPicker {
    pub selected: usize,
    pub fullscreen: bool,
    pub minimized: bool,
}

impl ProjectPicker {
    pub fn move_selection(&mut self, down: bool, row_count: usize) {
        let last = row_count.saturating_sub(1).min(11);
        self.selected = if down {
            self.selected.saturating_add(1).min(last)
        } else {
            self.selected.min(last).saturating_sub(1)
        };
    }

    pub fn select_row(&mut self, index: usize, row_count: usize) -> bool {
        let count = row_count.min(12);
        if index >= count {
            return false;
        }
        self.selected = index;
        true
    }
}

#[derive(Clone, Debug)]
pub struct FolderPicker {
    pub path: std::path::PathBuf,
    pub entries: Vec<std::path::PathBuf>,
    pub selected: usize,
    pub scroll: usize,
    pub fullscreen: bool,
    pub minimized: bool,
}

impl FolderPicker {
    pub fn select_row(&mut self, index: usize) {
        self.selected = index.min(self.entries.len().saturating_sub(1));
        self.scroll = self.scroll.max(self.selected.saturating_sub(9));
    }

    pub fn scroll_by(&mut self, down: bool) {
        let maximum = self.entries.len().saturating_sub(1);
        self.scroll = if down {
            self.scroll.saturating_add(1).min(maximum)
        } else {
            self.scroll.saturating_sub(1)
        };
    }
}

#[derive(Clone, Debug)]
pub struct ToolCallDetail {
    pub name: String,
    pub status: String,
    pub arguments: Option<String>,
    pub output: Option<String>,
}

#[derive(Clone, Debug)]
pub struct ToolDialog {
    pub tools: Vec<ToolCallDetail>,
    pub selected: usize,
    /// First visible tool index.
    pub scroll: usize,
    /// Visible tool rows, filled in by the renderer.
    pub view_rows: Cell<usize>,
    pub fullscreen: bool,
    pub minimized: bool,
}

impl ToolDialog {
    pub fn new(tools: Vec<ToolCallDetail>) -> Self {
        Self {
            tools,
            selected: 0,
            scroll: 0,
            view_rows: Cell::new(1),
            fullscreen: false,
            minimized: false,
        }
    }

    fn max_scroll(&self) -> usize {
        self.tools.len().saturating_sub(self.view_rows.get().max(1))
    }

    pub fn select(&mut self, index: usize) {
        self.selected = index.min(self.tools.len().saturating_sub(1));
        self.ensure_visible();
    }

    pub fn move_selection(&mut self, delta: isize) {
        if self.tools.is_empty() {
            self.selected = 0;
            self.scroll = 0;
            return;
        }
        let index = if delta < 0 {
            self.selected.saturating_sub(delta.unsigned_abs())
        } else {
            self.selected.saturating_add(delta as usize)
        };
        self.selected = index.min(self.tools.len() - 1);
        self.ensure_visible();
    }

    pub fn page_by(&mut self, down: bool) {
        let page = self.view_rows.get().max(1);
        self.move_selection(if down {
            page as isize
        } else {
            -(page as isize)
        });
    }

    pub fn first(&mut self) {
        self.select(0);
    }

    pub fn last(&mut self) {
        self.select(self.tools.len().saturating_sub(1));
    }

    pub fn ensure_visible(&mut self) {
        let rows = self.view_rows.get().max(1);
        if self.selected < self.scroll {
            self.scroll = self.selected;
        } else if self.selected >= self.scroll.saturating_add(rows) {
            self.scroll = self.selected + 1 - rows;
        }
        self.scroll = self.scroll.min(self.max_scroll());
    }

    pub fn selected_tool(&self) -> Option<&ToolCallDetail> {
        self.tools.get(self.selected)
    }
}

#[derive(Clone, Debug)]
pub struct ToolDetailDialog {
    pub tool: ToolCallDetail,
    pub scroll: usize,
    /// Content lines beyond the viewport, filled in by the renderer.
    pub max_scroll: Cell<usize>,
    /// Visible body height, filled in by the renderer.
    pub viewport: Cell<usize>,
    pub fullscreen: bool,
    pub minimized: bool,
}

impl ToolDetailDialog {
    pub fn new(tool: ToolCallDetail) -> Self {
        Self {
            tool,
            scroll: 0,
            max_scroll: Cell::new(0),
            viewport: Cell::new(1),
            fullscreen: false,
            minimized: false,
        }
    }

    pub fn scroll_by(&mut self, down: bool) {
        let max = self.max_scroll.get();
        self.scroll = if down {
            self.scroll.saturating_add(1)
        } else {
            self.scroll.saturating_sub(1)
        }
        .min(max);
    }

    pub fn page_by(&mut self, down: bool) {
        let page = self.viewport.get().max(1);
        let max = self.max_scroll.get();
        self.scroll = if down {
            self.scroll.saturating_add(page)
        } else {
            self.scroll.saturating_sub(page)
        }
        .min(max);
    }

    pub fn scroll_home(&mut self) {
        self.scroll = 0;
    }

    pub fn scroll_end(&mut self) {
        self.scroll = self.max_scroll.get();
    }
}

#[derive(Clone, Debug)]
pub struct GitStatusInfo {
    pub branch: String,
    pub added: usize,
    pub removed: usize,
    pub ahead: usize,
    pub behind: usize,
    pub stashes: usize,
    pub clean: bool,
    pub raw: String,
    pub files: Option<Vec<GitChangedFile>>,
    pub diff: String,
    pub log: String,
}

#[derive(Clone, Debug)]
pub struct GitDialog {
    pub info: GitStatusInfo,
    pub page: usize,
    pub selected: usize,
    pub message: String,
    pub editing_message: bool,
    pub generating_message: bool,
    pub syncing: bool,
    pub excluded_files: std::collections::HashSet<String>,
    pub diff_path: Option<String>,
    pub diff_text: String,
    pub diff_scroll: usize,
    pub scroll: usize,
    pub feedback: Option<String>,
    pub fullscreen: bool,
    pub minimized: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GitDialogKeyAction {
    Ignore,
    Consume,
    Close,
    ClearFileClick,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GitDialogEnterAction {
    RestoreMinimized,
    Primary(crate::git_status::GitPrimaryAction),
    RefreshStatus,
    Ignore,
}

impl GitDialog {
    pub fn new(info: GitStatusInfo) -> Self {
        Self {
            info,
            page: 0,
            selected: 0,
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
        }
    }

    pub fn edit_message_key(&mut self, key: crossterm::event::KeyEvent) -> bool {
        use crossterm::event::{KeyCode, KeyModifiers};
        if !self.editing_message {
            return false;
        }
        match key.code {
            KeyCode::Char(character) if !key.modifiers.contains(KeyModifiers::CONTROL) => {
                self.message.push(character);
                true
            }
            KeyCode::Backspace => {
                self.message.pop();
                true
            }
            KeyCode::Enter => {
                self.editing_message = false;
                true
            }
            _ => false,
        }
    }

    pub fn handle_key(&mut self, key: crossterm::event::KeyEvent) -> GitDialogKeyAction {
        use crossterm::event::KeyCode;
        if self.edit_message_key(key) {
            return GitDialogKeyAction::Consume;
        }
        if key.code == KeyCode::Esc {
            if self.editing_message {
                self.editing_message = false;
                return GitDialogKeyAction::Consume;
            }
            return GitDialogKeyAction::Close;
        }
        if self.navigate_key(key.code) {
            return if matches!(key.code, KeyCode::Up | KeyCode::Down) {
                GitDialogKeyAction::ClearFileClick
            } else {
                GitDialogKeyAction::Consume
            };
        }
        GitDialogKeyAction::Ignore
    }

    pub fn navigate_key(&mut self, key: crossterm::event::KeyCode) -> bool {
        use crossterm::event::KeyCode;
        match key {
            KeyCode::Left => self.move_page(false),
            KeyCode::Right => self.move_page(true),
            KeyCode::PageUp | KeyCode::PageDown => {
                let down = key == KeyCode::PageDown;
                if self.page > 0 {
                    self.scroll_body(down, 10);
                } else {
                    self.scroll_diff(down, 10);
                }
            }
            KeyCode::Up | KeyCode::Down => {
                if self.page > 0 {
                    let down = key == KeyCode::Down;
                    let maximum = if self.page == 1 {
                        self.info.log.lines().count().saturating_sub(1)
                    } else {
                        usize::MAX
                    };
                    self.scroll = if down {
                        self.scroll.saturating_add(1).min(maximum)
                    } else {
                        self.scroll.saturating_sub(1)
                    };
                } else {
                    self.move_file_selection(key == KeyCode::Down);
                }
            }
            _ => return false,
        }
        true
    }

    pub fn move_file_selection(&mut self, down: bool) {
        let maximum = self.info.changed_files().len().saturating_sub(1);
        self.selected = if down {
            self.selected.saturating_add(1).min(maximum)
        } else {
            self.selected.min(maximum).saturating_sub(1)
        };
        self.scroll = self.selected.saturating_sub(6);
    }

    pub fn select_file_row(&mut self, index: usize) {
        self.selected = index.min(self.info.changed_files().len().saturating_sub(1));
        self.scroll = self.selected.saturating_sub(6);
    }

    pub fn toggle_selected_file(&mut self) -> bool {
        let files = self.info.changed_files();
        let Some(file) = files.get(self.selected) else {
            return false;
        };
        if !self.excluded_files.remove(&file.path) {
            self.excluded_files.insert(file.path.clone());
        }
        self.feedback = None;
        true
    }

    pub fn append_message_paste(&mut self, text: &str) -> bool {
        if self.page != 0 {
            return false;
        }
        self.message.push_str(text.trim_end_matches(['\r', '\n']));
        self.editing_message = true;
        true
    }

    pub fn enter_action(&mut self) -> GitDialogEnterAction {
        if self.minimized {
            self.minimized = false;
            return GitDialogEnterAction::RestoreMinimized;
        }
        if self.page == 0 {
            GitDialogEnterAction::Primary(crate::git_status::git_primary_action(
                &self.info,
                &self.excluded_files,
            ))
        } else {
            GitDialogEnterAction::RefreshStatus
        }
    }

    pub fn toggle_selected_file_on_commit_page(&mut self) -> bool {
        self.page == 0 && self.toggle_selected_file()
    }

    pub fn select_page(&mut self, page: usize) {
        self.page = page.min(2);
        self.scroll = 0;
        self.selected = 0;
        self.editing_message = false;
    }

    pub fn move_page(&mut self, forward: bool) {
        let page = if forward {
            self.page.saturating_add(1).min(2)
        } else {
            self.page.saturating_sub(1)
        };
        self.select_page(page);
    }

    pub fn scroll_body(&mut self, down: bool, amount: usize) {
        let maximum = if self.page == 1 {
            self.info.log.lines().count().saturating_sub(1)
        } else {
            usize::MAX
        };
        self.scroll = if down {
            self.scroll.saturating_add(amount).min(maximum)
        } else {
            self.scroll.saturating_sub(amount)
        };
    }

    pub fn scroll_diff(&mut self, down: bool, amount: usize) {
        let maximum = self.diff_text.lines().count().saturating_sub(1);
        self.diff_scroll = if down {
            self.diff_scroll.saturating_add(amount).min(maximum)
        } else {
            self.diff_scroll.saturating_sub(amount)
        };
    }
}

#[derive(Clone, Debug)]
pub struct ContextDialog {
    pub scroll: usize,
    /// `0` current context, `1` overview, `2` models.
    pub page: usize,
    /// `0` all time, `1` last 7 days, `2` last 30 days.
    pub range: usize,
    pub fullscreen: bool,
    pub minimized: bool,
    pub activity: blora_storage::UsageActivity,
}

impl ContextDialog {
    pub fn scroll_by(&mut self, down: bool) {
        self.scroll = if down {
            self.scroll.saturating_add(1)
        } else {
            self.scroll.saturating_sub(1)
        };
    }

    pub fn set_page(&mut self, page: usize) {
        let page = page % 3;
        if page != self.page {
            self.page = page;
            self.scroll = 0;
        }
    }

    pub fn cycle_page(&mut self, step: isize) {
        let next = (self.page as isize + step).rem_euclid(3);
        self.set_page(usize::try_from(next).unwrap_or(0));
    }

    pub fn set_range(&mut self, range: usize) {
        let range = range % 3;
        if range != self.range {
            self.range = range;
            self.scroll = 0;
        }
    }

    /// Cycles the date filter on the overview and model pages.
    pub fn cycle_range(&mut self) {
        if self.page != 0 {
            self.set_range(self.range + 1);
        }
    }
}

/// Daemon runtime snapshot shown on the settings page.
#[derive(Clone, Debug, Default)]
pub struct DaemonSettings {
    pub available: bool,
    pub endpoint: String,
    pub active_runs: usize,
    pub waiting_sessions: usize,
    pub interrupted_requests: usize,
    pub loading: bool,
    pub error: Option<String>,
    pub permission_shadow_evaluation: bool,
    pub shadow_evaluations: Vec<crate::daemon_client::PermissionShadowEvaluation>,
}

#[derive(Clone, Debug)]
pub struct SettingsDialog {
    pub page: usize,
    pub selected: usize,
    pub fullscreen: bool,
    pub minimized: bool,
    pub daemon: DaemonSettings,
    pub(crate) web_editor: crate::web_settings::Editor,
    pub web_session: Option<blora_types::SessionId>,
    pub web_status: Option<Result<serde_json::Value, String>>,
    /// Row waiting for a second Enter press before a destructive action runs.
    pub daemon_confirm: Option<usize>,
}

impl Default for SettingsDialog {
    fn default() -> Self {
        Self::new(0)
    }
}

impl SettingsDialog {
    pub fn new(page: usize) -> Self {
        Self {
            page,
            selected: 0,
            fullscreen: false,
            minimized: false,
            daemon: DaemonSettings::default(),
            web_editor: Default::default(),
            web_session: None,
            web_status: None,
            daemon_confirm: None,
        }
    }

    /// Settings opened from a daemon-attached TUI can manage the running daemon.
    pub fn with_daemon(page: usize, endpoint: String) -> Self {
        let mut dialog = Self::new(page);
        dialog.daemon.available = true;
        dialog.daemon.endpoint = endpoint;
        dialog
    }

    pub fn move_selection(&mut self, down: bool, count: usize) {
        let maximum = count.saturating_sub(1);
        self.selected = if down {
            self.selected.saturating_add(1).min(maximum)
        } else {
            self.selected.min(maximum).saturating_sub(1)
        };
    }

    pub fn next_page(&mut self, page_count: usize) {
        self.page = self.page.saturating_add(1) % page_count.max(1);
        self.selected = 0;
    }

    pub fn select_page(&mut self, page: usize, page_count: usize) {
        self.page = page.min(page_count.saturating_sub(1));
        self.selected = 0;
    }

    pub fn select_row(&mut self, row: usize, count: usize) {
        self.selected = row.min(count.saturating_sub(1));
    }
}

#[derive(Clone, Debug)]
pub struct HarnessDialog {
    pub selected: usize,
    pub available: Vec<bool>,
    pub fullscreen: bool,
    pub minimized: bool,
}

impl HarnessDialog {
    pub fn new(current: blora_types::HarnessKind) -> Self {
        let kinds = blora_types::HarnessKind::all();
        Self {
            selected: kinds.iter().position(|kind| *kind == current).unwrap_or(0),
            available: kinds
                .into_iter()
                .map(|kind| blora_harness::detect(kind).is_some())
                .collect(),
            fullscreen: false,
            minimized: false,
        }
    }

    pub fn select(&mut self, index: usize) -> Option<blora_types::HarnessKind> {
        if self.minimized || !self.available.get(index).copied().unwrap_or(false) {
            return None;
        }
        self.selected = index;
        blora_types::HarnessKind::all().get(index).copied()
    }

    pub fn key(&mut self, key: crossterm::event::KeyCode) -> Option<blora_types::HarnessKind> {
        use crossterm::event::KeyCode;
        if self.minimized {
            if key == KeyCode::Enter {
                self.minimized = false;
            }
            return None;
        }
        match key {
            KeyCode::Up => self.selected = self.selected.saturating_sub(1),
            KeyCode::Down => {
                self.selected = (self.selected + 1)
                    .min(blora_types::HarnessKind::all().len().saturating_sub(1));
            }
            KeyCode::Enter => return self.select(self.selected),
            _ => {}
        }
        None
    }
}

#[cfg(test)]
mod settings_tests {
    use super::SettingsDialog;

    #[test]
    fn settings_navigation_clamps_rows_and_resets_page_selection() {
        let mut dialog = SettingsDialog {
            selected: usize::MAX,
            ..SettingsDialog::new(0)
        };
        dialog.move_selection(true, 5);
        assert_eq!(dialog.selected, 4);
        dialog.move_selection(true, 5);
        assert_eq!(dialog.selected, 4);
        dialog.move_selection(false, 5);
        assert_eq!(dialog.selected, 3);
        dialog.select_row(usize::MAX, 0);
        assert_eq!(dialog.selected, 0);
        dialog.next_page(3);
        assert_eq!((dialog.page, dialog.selected), (1, 0));
        dialog.select_page(usize::MAX, 3);
        assert_eq!((dialog.page, dialog.selected), (2, 0));
    }
}

#[cfg(test)]
mod git_dialog_tests {
    use super::{GitDialog, GitStatusInfo};
    use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

    fn dialog(raw: &str) -> GitDialog {
        GitDialog::new(GitStatusInfo {
            branch: "main".to_owned(),
            added: 0,
            removed: 0,
            ahead: 0,
            behind: 0,
            stashes: 0,
            clean: false,
            raw: raw.to_owned(),
            files: None,
            diff: String::new(),
            log: String::new(),
        })
    }

    #[test]
    fn git_file_selection_clamps_and_tracks_visible_window() {
        let mut git_dialog = dialog("header\n M one.rs\n M two.rs\n M three.rs\n");
        git_dialog.select_file_row(usize::MAX);
        assert_eq!(git_dialog.selected, 2);
        assert_eq!(git_dialog.scroll, 0);
        git_dialog.move_file_selection(true);
        assert_eq!(git_dialog.selected, 2);
        git_dialog.move_file_selection(false);
        assert_eq!(git_dialog.selected, 1);
        git_dialog.select_file_row(usize::MAX);
        git_dialog.select_file_row(0);
        assert_eq!((git_dialog.selected, git_dialog.scroll), (0, 0));

        let mut empty = dialog("");
        empty.select_file_row(usize::MAX);
        empty.move_file_selection(true);
        assert_eq!((empty.selected, empty.scroll), (0, 0));
    }

    #[test]
    fn git_message_editor_owns_text_keys_and_finishes_on_enter() {
        let mut git_dialog = dialog("");
        assert!(
            !git_dialog.edit_message_key(KeyEvent::new(KeyCode::Char('x'), KeyModifiers::NONE))
        );
        git_dialog.editing_message = true;
        assert!(
            git_dialog.edit_message_key(KeyEvent::new(KeyCode::Char('你'), KeyModifiers::NONE))
        );
        assert_eq!(git_dialog.message, "你");
        assert!(
            !git_dialog.edit_message_key(KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL))
        );
        assert!(git_dialog.edit_message_key(KeyEvent::new(KeyCode::Backspace, KeyModifiers::NONE)));
        assert!(git_dialog.message.is_empty());
        assert!(git_dialog.edit_message_key(KeyEvent::new(KeyCode::Char('x'), KeyModifiers::NONE)));
        assert!(git_dialog.edit_message_key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE)));
        assert!(!git_dialog.editing_message);
        assert_eq!(git_dialog.message, "x");
    }

    #[test]
    fn git_dialog_navigation_owns_page_file_and_content_scrolling() {
        use crossterm::event::KeyCode;

        let mut git_dialog = dialog("header\n M one.rs\n M two.rs\n");
        git_dialog.info.log = "first\nsecond\nthird\n".to_owned();
        assert!(git_dialog.navigate_key(KeyCode::Down));
        assert_eq!(git_dialog.selected, 1);
        assert!(git_dialog.navigate_key(KeyCode::Right));
        assert_eq!(git_dialog.page, 1);
        assert!(git_dialog.navigate_key(KeyCode::Down));
        assert_eq!(git_dialog.scroll, 1);
        assert!(git_dialog.navigate_key(KeyCode::PageDown));
        assert_eq!(git_dialog.scroll, 2);
        assert!(git_dialog.navigate_key(KeyCode::Left));
        assert_eq!((git_dialog.page, git_dialog.scroll), (0, 0));
        assert!(!git_dialog.navigate_key(KeyCode::Enter));
    }

    #[test]
    fn git_dialog_key_owner_preserves_escape_and_file_click_semantics() {
        use super::GitDialogKeyAction;
        use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

        let mut git_dialog = dialog("");
        assert_eq!(
            git_dialog.handle_key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE)),
            GitDialogKeyAction::Close
        );
        git_dialog.editing_message = true;
        assert_eq!(
            git_dialog.handle_key(KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE)),
            GitDialogKeyAction::Consume
        );
        assert!(!git_dialog.editing_message);
        assert_eq!(
            git_dialog.handle_key(KeyEvent::new(KeyCode::Down, KeyModifiers::NONE)),
            GitDialogKeyAction::ClearFileClick
        );
        assert_eq!(
            git_dialog.handle_key(KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE)),
            GitDialogKeyAction::Ignore
        );
    }

    #[test]
    fn git_dialog_enter_and_commit_page_actions_own_local_state_gates() {
        use super::GitDialogEnterAction;
        use crate::git_status::GitPrimaryAction;

        let mut git_dialog = dialog("header\n M one.rs\n");
        git_dialog.minimized = true;
        assert_eq!(
            git_dialog.enter_action(),
            GitDialogEnterAction::RestoreMinimized
        );
        assert!(!git_dialog.minimized);
        assert_eq!(
            git_dialog.enter_action(),
            GitDialogEnterAction::Primary(GitPrimaryAction::Commit(1))
        );
        assert!(git_dialog.append_message_paste("draft\r\n"));
        assert_eq!(git_dialog.message, "draft");
        assert!(git_dialog.editing_message);
        assert!(git_dialog.toggle_selected_file_on_commit_page());
        assert!(git_dialog.excluded_files.contains("one.rs"));
        git_dialog.page = 1;
        assert_eq!(
            git_dialog.enter_action(),
            GitDialogEnterAction::RefreshStatus
        );
        assert!(!git_dialog.append_message_paste("ignored"));
        assert!(!git_dialog.toggle_selected_file_on_commit_page());
        assert_eq!(git_dialog.message, "draft");
    }

    #[test]
    fn git_pages_reset_selection_and_scroll_the_active_content() {
        let mut git_dialog = dialog("header\n M one.rs\n M two.rs\n");
        git_dialog.selected = 1;
        git_dialog.scroll = 5;
        git_dialog.editing_message = true;
        git_dialog.select_page(1);
        assert_eq!(git_dialog.page, 1);
        assert_eq!(git_dialog.selected, 0);
        assert_eq!(git_dialog.scroll, 0);
        assert!(!git_dialog.editing_message);
        git_dialog.info.log = "one\ntwo\nthree".to_owned();
        git_dialog.scroll_body(true, 20);
        assert_eq!(git_dialog.scroll, 2);
        git_dialog.scroll_body(false, 1);
        assert_eq!(git_dialog.scroll, 1);

        git_dialog.page = 0;
        git_dialog.diff_text = "one\ntwo\nthree".to_owned();
        git_dialog.scroll_diff(true, 8);
        assert_eq!(git_dialog.diff_scroll, 2);
        git_dialog.scroll_diff(false, 1);
        assert_eq!(git_dialog.diff_scroll, 1);
        git_dialog.move_page(true);
        assert_eq!(git_dialog.page, 1);
        git_dialog.move_page(false);
        assert_eq!(git_dialog.page, 0);
        git_dialog.move_page(false);
        assert_eq!(git_dialog.page, 0);
    }
}

#[cfg(test)]
mod context_dialog_tests {
    use super::ContextDialog;

    #[test]
    fn context_action_maps_keyboard_navigation_and_range_keys() {
        use super::ContextAction;
        use crossterm::event::KeyCode;

        assert_eq!(
            ContextAction::from_key(KeyCode::Left),
            ContextAction::CyclePage(-1)
        );
        assert_eq!(
            ContextAction::from_key(KeyCode::Tab),
            ContextAction::CyclePage(1)
        );
        assert_eq!(
            ContextAction::from_key(KeyCode::Char('R')),
            ContextAction::CycleRange
        );
        assert_eq!(ContextAction::from_key(KeyCode::Esc), ContextAction::Ignore);
    }

    #[test]
    fn context_scroll_is_saturating_and_page_changes_reset_it() {
        let mut dialog = ContextDialog {
            scroll: usize::MAX,
            page: 0,
            range: 0,
            fullscreen: false,
            minimized: false,
            activity: Default::default(),
        };
        dialog.scroll_by(true);
        assert_eq!(dialog.scroll, usize::MAX);
        dialog.scroll_by(false);
        assert_eq!(dialog.scroll, usize::MAX - 1);
        dialog.set_page(1);
        assert_eq!(dialog.scroll, 0);
    }
}

#[cfg(test)]
mod tool_dialog_tests {
    use super::{ToolCallDetail, ToolDetailDialog, ToolDialog};

    fn tool() -> ToolCallDetail {
        ToolCallDetail {
            name: "read_file".to_owned(),
            status: "completed".to_owned(),
            arguments: None,
            output: None,
        }
    }

    #[test]
    fn tool_dialog_selection_stays_in_bounds_and_scrolls_into_view() {
        let mut dialog = ToolDialog::new((0..5).map(|_| tool()).collect());
        dialog.view_rows.set(2);
        assert_eq!(dialog.selected, 0);
        dialog.move_selection(-1);
        assert_eq!(dialog.selected, 0);
        dialog.move_selection(1);
        assert_eq!(dialog.selected, 1);
        dialog.last();
        assert_eq!(dialog.selected, 4);
        assert_eq!(dialog.scroll, 3);
        dialog.first();
        assert_eq!(dialog.selected, 0);
        assert_eq!(dialog.scroll, 0);
        dialog.page_by(true);
        assert_eq!(dialog.selected, 2);
        dialog.move_selection(isize::MAX);
        assert_eq!(dialog.selected, 4);
        assert_eq!(dialog.scroll, 3);

        let mut empty = ToolDialog::new(Vec::new());
        empty.move_selection(1);
        assert_eq!(empty.selected, 0);
        assert_eq!(empty.scroll, 0);
        assert!(empty.selected_tool().is_none());
    }

    #[test]
    fn tool_detail_scroll_clamps_to_rendered_content() {
        let mut detail = ToolDetailDialog::new(tool());
        detail.max_scroll.set(10);
        detail.viewport.set(4);
        detail.scroll_by(true);
        assert_eq!(detail.scroll, 1);
        detail.scroll_end();
        assert_eq!(detail.scroll, 10);
        detail.scroll_by(true);
        assert_eq!(detail.scroll, 10);
        detail.page_by(false);
        assert_eq!(detail.scroll, 6);
        detail.scroll_home();
        assert_eq!(detail.scroll, 0);
        detail.page_by(true);
        assert_eq!(detail.scroll, 4);

        detail.max_scroll.set(0);
        detail.scroll_by(false);
        assert_eq!(detail.scroll, 0);
    }
}

#[cfg(test)]
mod folder_picker_tests {
    use super::FolderPicker;
    use std::path::PathBuf;

    #[test]
    fn folder_row_selection_and_scroll_stay_in_bounds() {
        let mut picker = FolderPicker {
            path: PathBuf::from("/workspace"),
            entries: (0..20)
                .map(|index| PathBuf::from(index.to_string()))
                .collect(),
            selected: 0,
            scroll: 0,
            fullscreen: false,
            minimized: false,
        };
        picker.select_row(usize::MAX);
        assert_eq!(picker.selected, 19);
        assert_eq!(picker.scroll, 10);
        picker.scroll_by(true);
        assert_eq!(picker.scroll, 11);
        picker.scroll_by(false);
        assert_eq!(picker.scroll, 10);
        picker.select_row(0);
        assert_eq!(picker.selected, 0);

        picker.entries.clear();
        picker.select_row(usize::MAX);
        picker.scroll_by(true);
        assert_eq!((picker.selected, picker.scroll), (0, 0));
    }
}

#[cfg(test)]
mod project_picker_tests {
    use super::ProjectPicker;

    #[test]
    fn project_selection_clamps_keyboard_but_rejects_invalid_pointer_rows() {
        let mut picker = ProjectPicker {
            selected: usize::MAX,
            fullscreen: false,
            minimized: false,
        };
        picker.move_selection(true, 20);
        assert_eq!(picker.selected, 11);
        picker.move_selection(true, 0);
        assert_eq!(picker.selected, 0);
        assert!(picker.select_row(2, 3));
        assert_eq!(picker.selected, 2);
        assert!(!picker.select_row(3, 3));
        assert_eq!(picker.selected, 2);
        picker.move_selection(false, 3);
        assert_eq!(picker.selected, 1);
    }
}
