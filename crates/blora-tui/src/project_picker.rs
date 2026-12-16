// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Workspace directory picker and recent-project helpers.

use crate::{create_session, refresh_sessions_from, view};
use blora_runtime::Runtime;
use blora_types::{Mode, SessionId};
use crossterm::event::{KeyCode, KeyEvent};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FolderAction {
    Close,
    Move(bool),
    EnterSelected,
    Parent,
    OpenProject,
    Ignore,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FolderInput {
    Key(KeyCode),
    Row(usize),
    Open,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum FolderResult {
    Close,
    Open(PathBuf),
    Ignore,
}

impl FolderResult {
    pub(crate) fn commit_open(
        self,
        runtime: &Runtime,
        sessions: &mut Vec<blora_storage::SessionSummary>,
        index: &mut usize,
        cached: &mut Option<(SessionId, blora_session::SessionProjection)>,
        status: &mut String,
    ) -> bool {
        let Self::Open(path) = self else {
            return false;
        };
        open_project(runtime, &path, sessions, index, cached, status);
        true
    }
}

pub(crate) fn dispatch_folder_key(
    top: Option<crate::dialogs::DialogId>,
    key: KeyEvent,
    picker: &mut Option<view::FolderPicker>,
    runtime: &Runtime,
    sessions: &mut Vec<blora_storage::SessionSummary>,
    index: &mut usize,
    cached: &mut Option<(SessionId, blora_session::SessionProjection)>,
    status: &mut String,
) -> bool {
    if top != Some(crate::dialogs::DialogId::Folder) {
        return false;
    }
    if key
        .modifiers
        .intersects(crossterm::event::KeyModifiers::CONTROL | crossterm::event::KeyModifiers::ALT)
    {
        return true;
    }
    if picker.is_some() {
        FolderInput::Key(key.code)
            .apply(picker)
            .commit_open(runtime, sessions, index, cached, status);
    }
    true
}

impl FolderInput {
    pub(crate) fn apply(self, picker: &mut Option<view::FolderPicker>) -> FolderResult {
        let Some(active) = picker.as_mut() else {
            return FolderResult::Ignore;
        };
        match self {
            Self::Key(key) => match folder_action(key) {
                FolderAction::Close => {
                    *picker = None;
                    FolderResult::Close
                }
                FolderAction::Move(down) => {
                    move_folder_selection(active, down);
                    FolderResult::Ignore
                }
                FolderAction::EnterSelected => {
                    enter_selected_folder(active);
                    FolderResult::Ignore
                }
                FolderAction::Parent => {
                    enter_folder(active, 0);
                    FolderResult::Ignore
                }
                FolderAction::OpenProject => Self::Open.apply(picker),
                FolderAction::Ignore => FolderResult::Ignore,
            },
            Self::Row(row) => {
                active.select_row(row);
                enter_folder(active, row);
                FolderResult::Ignore
            }
            Self::Open => {
                let path = active.path.clone();
                *picker = None;
                FolderResult::Open(path)
            }
        }
    }
}

pub(crate) struct FolderPointerContext<'a> {
    pub picker: &'a mut Option<view::FolderPicker>,
    pub runtime: &'a Runtime,
    pub sessions: &'a mut Vec<blora_storage::SessionSummary>,
    pub index: &'a mut usize,
    pub cached: &'a mut Option<(SessionId, blora_session::SessionProjection)>,
    pub status: &'a mut String,
}

pub(crate) fn dispatch_folder_pointer(top: Option<crate::dialogs::DialogId>) -> bool {
    top == Some(crate::dialogs::DialogId::Folder)
}

pub(crate) fn apply_folder_pointer(hit: Option<&view::Hit>, context: FolderPointerContext<'_>) {
    match hit {
        Some(view::Hit::TrafficClose) => *context.picker = None,
        Some(view::Hit::TrafficMinimize) => {
            if let Some(picker) = context.picker.as_mut() {
                crate::traffic_controls::apply_window_action(
                    crate::traffic_controls::WindowAction::Minimize,
                    &mut picker.minimized,
                    &mut picker.fullscreen,
                );
            }
        }
        Some(view::Hit::TrafficOpenBrowser) => {
            if let Some(picker) = context.picker.as_mut() {
                crate::traffic_controls::apply_window_action(
                    crate::traffic_controls::WindowAction::ToggleFullscreen,
                    &mut picker.minimized,
                    &mut picker.fullscreen,
                );
            }
        }
        Some(view::Hit::FolderPickerOpen) => {
            FolderInput::Open.apply(context.picker).commit_open(
                context.runtime,
                context.sessions,
                context.index,
                context.cached,
                context.status,
            );
        }
        Some(view::Hit::FolderPickerRow(row)) => {
            FolderInput::Row(*row).apply(context.picker);
        }
        _ => {}
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ProjectRowAction {
    OpenSession(usize),
    Create,
    Ignore,
}

pub(crate) enum ProjectSelectionResult {
    Opened,
    CreateAt(PathBuf),
    Ignore,
}

impl ProjectSelectionResult {
    pub(crate) fn open_folder_if_requested(
        self,
        stack: &mut crate::dialogs::DialogStack,
        folder_picker: &mut Option<view::FolderPicker>,
    ) -> bool {
        let Self::CreateAt(path) = self else {
            return false;
        };
        stack.activate(crate::dialogs::DialogId::Folder);
        *folder_picker = Some(open_folder_picker(&path));
        true
    }
}

#[derive(Clone, Copy)]
pub(super) enum ProjectInput {
    Move(bool),
    Submit(Option<usize>),
    Close,
}

impl ProjectInput {
    pub(super) fn key(key: KeyCode) -> Option<Self> {
        Some(match key {
            KeyCode::Up | KeyCode::Down => Self::Move(key == KeyCode::Down),
            KeyCode::Enter => Self::Submit(None),
            KeyCode::Esc => Self::Close,
            _ => return None,
        })
    }

    pub(super) fn apply(
        self,
        picker: &mut Option<view::ProjectPicker>,
        sessions: &[blora_storage::SessionSummary],
        workspace: &Path,
        index: &mut usize,
        cached: &mut Option<(SessionId, blora_session::SessionProjection)>,
    ) -> ProjectSelectionResult {
        match self {
            Self::Move(down) => {
                if let Some(picker) = picker {
                    move_project_selection(picker, sessions, down);
                }
            }
            Self::Close => *picker = None,
            Self::Submit(row) => {
                let fallback = sessions
                    .get(*index)
                    .map(|session| Path::new(&session.workspace_path))
                    .unwrap_or(workspace);
                if let Some(row) = row {
                    return apply_project_row_selection(
                        picker, row, sessions, fallback, index, cached,
                    );
                }
                if let Some(active) = picker {
                    let action = project_row_action(active.selected, sessions);
                    return apply_project_row_action(action, fallback, index, cached, picker);
                }
            }
        }
        ProjectSelectionResult::Ignore
    }
}

pub(super) fn open_from_pointer(
    hit: Option<&view::Hit>,
    stack: &mut crate::dialogs::DialogStack,
    picker: &mut Option<view::ProjectPicker>,
) -> bool {
    if !matches!(hit, Some(view::Hit::ProjectPicker)) {
        return false;
    }
    stack.activate(crate::dialogs::DialogId::Project);
    *picker = Some(view::ProjectPicker {
        selected: 0,
        fullscreen: false,
        minimized: false,
    });
    true
}

pub(crate) fn apply_project_row_action(
    action: ProjectRowAction,
    fallback_path: &Path,
    index: &mut usize,
    cached: &mut Option<(SessionId, blora_session::SessionProjection)>,
    picker: &mut Option<view::ProjectPicker>,
) -> ProjectSelectionResult {
    match action {
        ProjectRowAction::OpenSession(target) => {
            *index = target;
            *cached = None;
            *picker = None;
            ProjectSelectionResult::Opened
        }
        ProjectRowAction::Create => ProjectSelectionResult::CreateAt(fallback_path.to_path_buf()),
        ProjectRowAction::Ignore => ProjectSelectionResult::Ignore,
    }
}

pub(crate) fn project_row_action(
    row: usize,
    sessions: &[blora_storage::SessionSummary],
) -> ProjectRowAction {
    if is_create_project_row(row, sessions) {
        ProjectRowAction::Create
    } else if let Some(path) = project_path_at(row, sessions) {
        match session_index_for_project_path(&path, sessions) {
            Some(index) => ProjectRowAction::OpenSession(index),
            None => ProjectRowAction::Ignore,
        }
    } else {
        ProjectRowAction::Ignore
    }
}

pub(crate) fn folder_action(key: KeyCode) -> FolderAction {
    match key {
        KeyCode::Esc => FolderAction::Close,
        KeyCode::Up => FolderAction::Move(false),
        KeyCode::Down => FolderAction::Move(true),
        KeyCode::Enter => FolderAction::EnterSelected,
        KeyCode::Left => FolderAction::Parent,
        KeyCode::Char('o' | 'O') => FolderAction::OpenProject,
        _ => FolderAction::Ignore,
    }
}

fn folder_entries(path: &Path) -> Vec<PathBuf> {
    let mut entries = vec![PathBuf::from("..")];
    if let Ok(read_dir) = std::fs::read_dir(path) {
        let mut children: Vec<_> = read_dir
            .filter_map(std::result::Result::ok)
            .map(|entry| entry.path())
            .filter(|path| path.is_dir())
            .collect();
        children.sort_by_key(|path| path.file_name().map(|name| name.to_os_string()));
        entries.extend(children);
    }
    entries
}

pub(crate) fn open_folder_picker(workspace: &Path) -> view::FolderPicker {
    let path = workspace.to_path_buf();
    view::FolderPicker {
        entries: folder_entries(&path),
        path,
        selected: 0,
        scroll: 0,
        fullscreen: false,
        minimized: false,
    }
}

pub(crate) fn enter_folder(picker: &mut view::FolderPicker, row: usize) {
    let next = if row == 0 {
        picker.path.parent().map(Path::to_path_buf)
    } else {
        picker.entries.get(row).cloned()
    };
    if let Some(next) = next {
        picker.path = next;
        picker.entries = folder_entries(&picker.path);
        picker.selected = 0;
        picker.scroll = 0;
    }
}

pub(crate) fn move_folder_selection(picker: &mut view::FolderPicker, down: bool) {
    if down {
        picker.selected = picker
            .selected
            .saturating_add(1)
            .min(picker.entries.len().saturating_sub(1));
        picker.scroll = picker.scroll.max(picker.selected.saturating_sub(9));
    } else {
        picker.selected = picker.selected.saturating_sub(1);
        picker.scroll = picker.scroll.min(picker.selected);
    }
}

pub(crate) fn enter_selected_folder(picker: &mut view::FolderPicker) {
    enter_folder(picker, picker.selected);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_creation_result_activates_folder_picker_atomically() {
        let mut stack = crate::dialogs::DialogStack::default();
        let mut folder_picker = None;
        assert!(
            ProjectSelectionResult::CreateAt(PathBuf::from("/workspace"))
                .open_folder_if_requested(&mut stack, &mut folder_picker)
        );
        assert_eq!(stack.top(), Some(crate::dialogs::DialogId::Folder));
        assert_eq!(
            folder_picker.as_ref().unwrap().path,
            PathBuf::from("/workspace")
        );

        let prior = folder_picker.as_ref().unwrap().path.clone();
        assert!(
            !ProjectSelectionResult::Opened
                .open_folder_if_requested(&mut stack, &mut folder_picker)
        );
        assert_eq!(stack.top(), Some(crate::dialogs::DialogId::Folder));
        assert_eq!(folder_picker.as_ref().unwrap().path, prior);
    }

    #[test]
    fn project_pointer_dispatch_commits_session_and_folder_rows() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        crate::create_session(&runtime, Path::new("/workspace/alpha"), Mode::Code, None).unwrap();
        let sessions = runtime.list_sessions().unwrap();
        let mut index = 0;
        let mut cached = Some((
            SessionId::generate(),
            blora_session::SessionProjection::default(),
        ));
        let mut picker = Some(view::ProjectPicker {
            selected: 0,
            fullscreen: false,
            minimized: false,
        });
        let mut stack = crate::dialogs::DialogStack::default();
        let mut folder = None;
        assert_eq!(
            project_pointer_row(Some(&view::Hit::ProjectPickerRow(0))),
            Some(0)
        );
        submit_project_pointer_row(
            0,
            &mut picker,
            &sessions,
            Path::new("/fallback"),
            &mut index,
            &mut cached,
            &mut stack,
            &mut folder,
        );
        assert_eq!(index, 0);
        assert!(cached.is_none());

        picker = Some(view::ProjectPicker {
            selected: 0,
            fullscreen: false,
            minimized: false,
        });
        submit_project_pointer_row(
            1,
            &mut picker,
            &sessions,
            Path::new("/fallback"),
            &mut index,
            &mut cached,
            &mut stack,
            &mut folder,
        );
        assert_eq!(stack.top(), Some(crate::dialogs::DialogId::Folder));
        assert_eq!(folder.unwrap().path, PathBuf::from("/workspace/alpha"));
        assert_eq!(project_pointer_row(Some(&view::Hit::Notice)), None);
    }

    #[test]
    fn folder_result_commits_open_through_the_project_owner() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let mut sessions = Vec::new();
        let mut index = 0;
        let mut cached = None;
        let mut status = "stable".to_owned();
        assert!(!FolderResult::Ignore.commit_open(
            &runtime,
            &mut sessions,
            &mut index,
            &mut cached,
            &mut status,
        ));
        assert!(sessions.is_empty());
        assert_eq!(status, "stable");
        assert!(
            FolderResult::Open(PathBuf::from("/tmp/folder-owner")).commit_open(
                &runtime,
                &mut sessions,
                &mut index,
                &mut cached,
                &mut status,
            )
        );
        assert_eq!(sessions.len(), 1);
        assert_eq!(index, 0);
        assert!(cached.is_none());
        assert!(status.contains("/tmp/folder-owner"));
    }

    #[test]
    fn folder_pointer_dispatch_commits_window_row_and_open_actions() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let mut picker = Some(make_picker(3));
        let mut sessions = Vec::new();
        let mut index = 0;
        let mut cached = None;
        let mut status = String::new();

        apply_folder_pointer(
            Some(&view::Hit::TrafficOpenBrowser),
            FolderPointerContext {
                picker: &mut picker,
                runtime: &runtime,
                sessions: &mut sessions,
                index: &mut index,
                cached: &mut cached,
                status: &mut status,
            },
        );
        assert!(picker.as_ref().unwrap().fullscreen);

        apply_folder_pointer(
            Some(&view::Hit::FolderPickerRow(2)),
            FolderPointerContext {
                picker: &mut picker,
                runtime: &runtime,
                sessions: &mut sessions,
                index: &mut index,
                cached: &mut cached,
                status: &mut status,
            },
        );
        assert_eq!(picker.as_ref().unwrap().selected, 0);
        assert_eq!(picker.as_ref().unwrap().path, PathBuf::from("2"));

        apply_folder_pointer(
            Some(&view::Hit::TrafficMinimize),
            FolderPointerContext {
                picker: &mut picker,
                runtime: &runtime,
                sessions: &mut sessions,
                index: &mut index,
                cached: &mut cached,
                status: &mut status,
            },
        );
        assert!(picker.as_ref().unwrap().minimized);

        apply_folder_pointer(
            Some(&view::Hit::TrafficClose),
            FolderPointerContext {
                picker: &mut picker,
                runtime: &runtime,
                sessions: &mut sessions,
                index: &mut index,
                cached: &mut cached,
                status: &mut status,
            },
        );
        assert!(picker.is_none());
    }

    #[test]
    fn folder_pointer_dispatch_only_consumes_when_folder_is_top_modal() {
        assert!(!dispatch_folder_pointer(Some(
            crate::dialogs::DialogId::Git
        ),));
        assert!(dispatch_folder_pointer(Some(
            crate::dialogs::DialogId::Folder
        ),));
    }

    fn make_picker(entries: usize) -> view::FolderPicker {
        view::FolderPicker {
            path: PathBuf::from("/workspace"),
            entries: (0..entries)
                .map(|index| PathBuf::from(index.to_string()))
                .collect(),
            selected: 0,
            scroll: 0,
            fullscreen: false,
            minimized: false,
        }
    }

    #[test]
    fn folder_selection_clamps_and_tracks_visible_window() {
        let mut picker = make_picker(20);
        for _ in 0..15 {
            move_folder_selection(&mut picker, true);
        }
        assert_eq!(picker.selected, 15);
        assert_eq!(picker.scroll, 6);
        for _ in 0..30 {
            move_folder_selection(&mut picker, false);
        }
        assert_eq!(picker.selected, 0);
        assert_eq!(picker.scroll, 0);

        let mut empty = make_picker(0);
        move_folder_selection(&mut empty, true);
        assert_eq!(empty.selected, 0);
        enter_selected_folder(&mut empty);
        assert_eq!(empty.path, PathBuf::from("/"));
    }

    #[test]
    fn folder_key_action_maps_only_picker_controls() {
        assert_eq!(folder_action(KeyCode::Esc), FolderAction::Close);
        assert_eq!(folder_action(KeyCode::Up), FolderAction::Move(false));
        assert_eq!(folder_action(KeyCode::Down), FolderAction::Move(true));
        assert_eq!(folder_action(KeyCode::Enter), FolderAction::EnterSelected);
        assert_eq!(folder_action(KeyCode::Left), FolderAction::Parent);
        assert_eq!(folder_action(KeyCode::Char('o')), FolderAction::OpenProject);
        assert_eq!(folder_action(KeyCode::Char('O')), FolderAction::OpenProject);
        assert_eq!(folder_action(KeyCode::Char('q')), FolderAction::Ignore);
    }

    #[test]
    fn folder_key_dispatch_owns_modal_and_modifier_gates() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let mut picker = Some(make_picker(2));
        let mut sessions = Vec::new();
        let mut index = 0;
        let mut cached = None;
        let mut status = String::new();
        let down =
            crossterm::event::KeyEvent::new(KeyCode::Down, crossterm::event::KeyModifiers::NONE);
        assert!(!dispatch_folder_key(
            Some(crate::dialogs::DialogId::Git),
            down,
            &mut picker,
            &runtime,
            &mut sessions,
            &mut index,
            &mut cached,
            &mut status,
        ));
        assert_eq!(picker.as_ref().unwrap().selected, 0);
        assert!(dispatch_folder_key(
            Some(crate::dialogs::DialogId::Folder),
            crossterm::event::KeyEvent::new(KeyCode::Down, crossterm::event::KeyModifiers::CONTROL,),
            &mut picker,
            &runtime,
            &mut sessions,
            &mut index,
            &mut cached,
            &mut status,
        ));
        assert_eq!(picker.as_ref().unwrap().selected, 0);
        assert!(dispatch_folder_key(
            Some(crate::dialogs::DialogId::Folder),
            down,
            &mut picker,
            &runtime,
            &mut sessions,
            &mut index,
            &mut cached,
            &mut status,
        ));
        assert_eq!(picker.as_ref().unwrap().selected, 1);
    }

    #[test]
    fn project_selection_uses_deduplicated_paths_and_clamps_navigation() {
        let sessions = (0..3)
            .map(|index| blora_storage::SessionSummary {
                id: SessionId::generate(),
                parent_session_id: None,
                title: None,
                workspace_path: if index == 2 {
                    "/workspace/1".to_owned()
                } else {
                    format!("/workspace/{index}")
                },
                mode: Mode::Code,
                status: blora_types::SessionStatus::Active,
                updated_at: chrono::Utc::now(),
                last_sequence: 0,
                latest_run_status: None,
            })
            .collect::<Vec<_>>();
        let paths = project_paths(&sessions);
        assert_eq!(paths.len(), 2);
        assert_eq!(project_row_count(&sessions), 3);
        assert_eq!(project_path_at(0, &sessions), Some(paths[0].clone()));
        assert_eq!(project_path_at(2, &sessions), None);
        assert_eq!(
            session_index_for_project_path(&paths[0], &sessions),
            Some(0)
        );
        assert_eq!(session_index_for_project_path("/missing", &sessions), None);
        assert!(is_create_project_row(2, &sessions));
        assert!(!is_create_project_row(3, &sessions));

        let mut picker = view::ProjectPicker {
            selected: usize::MAX,
            fullscreen: false,
            minimized: false,
        };
        move_project_selection(&mut picker, &sessions, true);
        assert_eq!(picker.selected, 2);
        move_project_selection(&mut picker, &sessions, false);
        assert_eq!(picker.selected, 1);
        move_project_selection(&mut picker, &[], true);
        assert_eq!(picker.selected, 0);

        assert_eq!(
            project_row_action(0, &sessions),
            ProjectRowAction::OpenSession(0)
        );
        assert_eq!(project_row_action(2, &sessions), ProjectRowAction::Create);
        assert_eq!(project_row_action(3, &sessions), ProjectRowAction::Ignore);
    }

    #[test]
    fn project_row_result_commits_open_and_preserves_create_context() {
        let mut index = 3;
        let mut cached = None;
        let mut picker = Some(view::ProjectPicker {
            selected: 0,
            fullscreen: false,
            minimized: false,
        });
        assert!(matches!(
            apply_project_row_action(
                ProjectRowAction::OpenSession(1),
                Path::new("/workspace"),
                &mut index,
                &mut cached,
                &mut picker,
            ),
            ProjectSelectionResult::Opened
        ));
        assert_eq!(index, 1);
        assert!(cached.is_none());
        assert!(picker.is_none());

        assert!(matches!(
            apply_project_row_action(
                ProjectRowAction::Create,
                Path::new("/workspace/project"),
                &mut index,
                &mut cached,
                &mut picker,
            ),
            ProjectSelectionResult::CreateAt(path) if path == Path::new("/workspace/project")
        ));
    }

    #[test]
    fn keyboard_and_click_open_the_same_create_location_without_closing_picker() {
        for action in [
            ProjectInput::key(KeyCode::Enter).unwrap(),
            ProjectInput::Submit(Some(0)),
        ] {
            let mut picker = Some(view::ProjectPicker {
                selected: 0,
                fullscreen: false,
                minimized: false,
            });
            let mut index = 0;
            let mut cached = None;
            let workspace = Path::new("/workspace");
            assert!(
                matches!(action.apply(&mut picker, &[], workspace, &mut index, &mut cached),
                ProjectSelectionResult::CreateAt(path) if path == workspace)
            );
            assert!(picker.is_some());
        }
    }

    #[test]
    fn project_row_selection_owns_bounds_and_commit_transitions() {
        let sessions = (0..2)
            .map(|index| blora_storage::SessionSummary {
                id: SessionId::generate(),
                parent_session_id: None,
                title: None,
                workspace_path: format!("/workspace/{index}"),
                mode: Mode::Code,
                status: blora_types::SessionStatus::Active,
                updated_at: chrono::Utc::now(),
                last_sequence: 0,
                latest_run_status: None,
            })
            .collect::<Vec<_>>();
        let mut picker = Some(view::ProjectPicker {
            selected: 0,
            fullscreen: false,
            minimized: false,
        });
        let mut index = 4;
        let mut cached = None;

        assert!(matches!(
            apply_project_row_selection(
                &mut picker,
                9,
                &sessions,
                Path::new("/fallback"),
                &mut index,
                &mut cached,
            ),
            ProjectSelectionResult::Ignore
        ));
        assert_eq!(picker.as_ref().unwrap().selected, 0);
        assert_eq!(index, 4);

        assert!(matches!(
            apply_project_row_selection(
                &mut picker,
                1,
                &sessions,
                Path::new("/fallback"),
                &mut index,
                &mut cached,
            ),
            ProjectSelectionResult::Opened
        ));
        assert_eq!(index, 1);
        assert!(picker.is_none());

        picker = Some(view::ProjectPicker {
            selected: 0,
            fullscreen: false,
            minimized: false,
        });
        assert!(matches!(
            apply_project_row_selection(
                &mut picker,
                2,
                &sessions,
                Path::new("/fallback"),
                &mut index,
                &mut cached,
            ),
            ProjectSelectionResult::CreateAt(path) if path == Path::new("/fallback")
        ));
        assert!(picker.is_some());
    }
}

pub(crate) fn open_project(
    runtime: &Runtime,
    path: &Path,
    sessions: &mut Vec<blora_storage::SessionSummary>,
    index: &mut usize,
    cached: &mut Option<(SessionId, blora_session::SessionProjection)>,
    status: &mut String,
) {
    match create_session(runtime, path, Mode::Code, None) {
        Ok(id) => {
            refresh_sessions_from(runtime, sessions, index);
            *index = sessions
                .iter()
                .position(|session| session.id == id)
                .unwrap_or(0);
            *cached = None;
            *status = format!("已打开项目：{}", path.display());
        }
        Err(err) => *status = err.to_string(),
    }
}

pub(crate) fn project_paths(sessions: &[blora_storage::SessionSummary]) -> Vec<String> {
    let mut paths: Vec<String> = sessions
        .iter()
        .map(|session| session.workspace_path.clone())
        .collect();
    paths.sort();
    paths.dedup();
    paths
}

pub(crate) fn project_count(sessions: &[blora_storage::SessionSummary]) -> usize {
    project_paths(sessions).len()
}

pub(crate) fn project_row_count(sessions: &[blora_storage::SessionSummary]) -> usize {
    project_count(sessions).saturating_add(1)
}

pub(crate) fn move_project_selection(
    picker: &mut view::ProjectPicker,
    sessions: &[blora_storage::SessionSummary],
    down: bool,
) {
    picker.move_selection(down, project_row_count(sessions));
}

pub(crate) fn select_project_row(
    picker: &mut view::ProjectPicker,
    row: usize,
    sessions: &[blora_storage::SessionSummary],
) -> bool {
    picker.select_row(row, project_row_count(sessions))
}

pub(crate) fn apply_project_row_selection(
    picker: &mut Option<view::ProjectPicker>,
    row: usize,
    sessions: &[blora_storage::SessionSummary],
    fallback_path: &Path,
    index: &mut usize,
    cached: &mut Option<(SessionId, blora_session::SessionProjection)>,
) -> ProjectSelectionResult {
    let Some(active_picker) = picker.as_mut() else {
        return ProjectSelectionResult::Ignore;
    };
    if !select_project_row(active_picker, row, sessions) {
        return ProjectSelectionResult::Ignore;
    }
    let action = project_row_action(active_picker.selected, sessions);
    apply_project_row_action(action, fallback_path, index, cached, picker)
}

pub(crate) fn project_pointer_row(hit: Option<&view::Hit>) -> Option<usize> {
    let Some(view::Hit::ProjectPickerRow(row)) = hit else {
        return None;
    };
    Some(*row)
}

pub(crate) fn submit_project_pointer_row(
    row: usize,
    picker: &mut Option<view::ProjectPicker>,
    sessions: &[blora_storage::SessionSummary],
    workspace: &Path,
    index: &mut usize,
    cached: &mut Option<(SessionId, blora_session::SessionProjection)>,
    stack: &mut crate::dialogs::DialogStack,
    folder_picker: &mut Option<view::FolderPicker>,
) {
    ProjectInput::Submit(Some(row))
        .apply(picker, sessions, workspace, index, cached)
        .open_folder_if_requested(stack, folder_picker);
}

pub(crate) fn project_path_at(
    row: usize,
    sessions: &[blora_storage::SessionSummary],
) -> Option<String> {
    project_paths(sessions).get(row).cloned()
}

pub(crate) fn session_index_for_project_path(
    path: &str,
    sessions: &[blora_storage::SessionSummary],
) -> Option<usize> {
    sessions
        .iter()
        .position(|session| session.workspace_path == path)
}

pub(crate) fn is_create_project_row(
    row: usize,
    sessions: &[blora_storage::SessionSummary],
) -> bool {
    row == project_count(sessions)
}
