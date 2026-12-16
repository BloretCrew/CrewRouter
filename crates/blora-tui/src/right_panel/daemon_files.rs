// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Daemon-backed file browsing and editor synchronization.

use super::*;

impl RightPanel {
    pub(crate) fn open_daemon_document(&mut self, path: PathBuf, contents: String) -> bool {
        if self.files.activate_path(&path) {
            self.active = Tab::Files;
        } else if self.files.documents.len() >= 64 {
            return false;
        } else {
            self.files.capture_active_document();
            self.files.active_document = None;
            self.files.preview_path = Some(path.clone());
            self.files.preview = None;
            self.files.editor = Some(editor::Editor::from_daemon(&path, contents));
            self.files.scroll = 0;
            self.files.horizontal = 0;
            self.files.register_active_document(path);
        }
        if !self.tabs.contains(&Tab::Files) {
            self.tabs.push(Tab::Files);
        }
        self.active = Tab::Files;
        self.editor_focus = true;
        self.focused = true;
        true
    }

    pub(crate) fn show_daemon_directory(
        &mut self,
        listing: crate::daemon_client::DirectoryListing,
    ) {
        self.files.capture_active_document();
        self.files.active_document = None;
        self.files.editor = None;
        self.files.preview = None;
        self.files.preview_path = None;
        self.files.directory = PathBuf::from(listing.path);
        self.files.entries = listing
            .entries
            .into_iter()
            .filter_map(|entry| {
                let name = Path::new(&entry.name);
                if name.file_name() != Some(name.as_os_str()) || entry.name == ".git" {
                    return None;
                }
                Some(files::FileEntry {
                    path: self.files.directory.join(name),
                    directory: entry.directory,
                })
            })
            .collect();
        self.files.selected = 0;
        self.files.scroll = 0;
        self.files.horizontal = 0;
        self.files.message.clear();
        if !self.tabs.contains(&Tab::Files) {
            self.tabs.push(Tab::Files);
        }
        self.active = Tab::Files;
        self.editor_focus = true;
        self.focused = true;
    }

    pub(crate) fn daemon_file_action(&mut self, event: &Event) -> Option<DaemonFileAction> {
        use DaemonFileAction as File;
        let parent = || self.files.directory.parent().map(Path::to_path_buf);
        let select = |index: usize| {
            let entry = self.files.entries.get(index)?;
            Some(if entry.directory {
                File::Browse(entry.path.clone())
            } else {
                File::Open(entry.path.clone())
            })
        };
        if let Event::Mouse(mouse) = event
            && mouse.kind == MouseEventKind::Down(MouseButton::Left)
        {
            return match self.hit_action_at(mouse.column, mouse.row) {
                Some(Action::Tab(Tab::Info)) if self.active == Tab::Files => Some(File::Hide),
                Some(Action::Tab(Tab::Files)) if self.active != Tab::Files => {
                    Some(File::Browse(self.files.directory.clone()))
                }
                Some(Action::File(index)) if self.active == Tab::Files => select(index),
                Some(Action::Back) if self.active == Tab::Files => {
                    Some(parent().map_or(File::Hide, File::Browse))
                }
                Some(Action::Explorer | Action::Refresh) if self.active == Tab::Files => {
                    Some(File::Browse(self.files.directory.clone()))
                }
                Some(Action::FileSave) if self.active == Tab::Files => Some(File::Save),
                Some(Action::Close(Tab::Files)) => Some(File::Hide),
                Some(Action::Document(path)) if self.active == Tab::Files => {
                    self.files.activate_path(&path);
                    Some(File::Handled)
                }
                Some(Action::DocumentCycle(back)) if self.active == Tab::Files => {
                    self.files.cycle_document(back);
                    Some(File::Handled)
                }
                Some(Action::CloseDocument(path)) if self.active == Tab::Files => {
                    if let Some(index) =
                        self.files.documents.iter().position(|doc| doc.path == path)
                    {
                        self.files.close_document(index);
                    }
                    Some(File::Handled)
                }
                _ => None,
            };
        }
        let Event::Key(key) = event else { return None };
        if self.active != Tab::Files || !self.focused {
            return (key.kind == KeyEventKind::Press && key.code == KeyCode::F(6))
                .then(|| File::Browse(self.files.directory.clone()));
        }
        if key.kind != KeyEventKind::Press {
            return None;
        }
        if key.code == KeyCode::F(6) && self.files.preview_path.is_some() {
            return Some(File::Browse(self.files.directory.clone()));
        }
        if self.files.preview_path.is_some() {
            return None;
        }
        Some(match key.code {
            KeyCode::Esc => File::Hide,
            KeyCode::Backspace | KeyCode::Left => parent().map_or(File::Hide, File::Browse),
            KeyCode::Enter | KeyCode::Right => {
                return select(self.files.selected).or(Some(File::Handled));
            }
            KeyCode::Char('r') => File::Browse(self.files.directory.clone()),
            KeyCode::Up => {
                self.files.selected = self.files.selected.saturating_sub(1);
                File::Handled
            }
            KeyCode::Down => {
                self.files.selected =
                    (self.files.selected + 1).min(self.files.entries.len().saturating_sub(1));
                File::Handled
            }
            _ => File::Handled,
        })
    }

    pub(crate) fn daemon_has_document(&self, path: &Path) -> bool {
        self.files
            .documents
            .iter()
            .any(|document| document.path == path)
    }

    pub(crate) fn daemon_editor_dirty(&self) -> bool {
        self.files.any_dirty()
    }

    pub(crate) fn daemon_document(&self) -> Option<(&Path, &str)> {
        self.files
            .preview_path
            .as_deref()
            .zip(self.files.editor.as_ref().map(editor::Editor::text))
    }

    pub(crate) fn save_daemon_document(&mut self, path: &Path, text: String) {
        if self.files.preview_path.as_deref() == Some(path) {
            if let Some(editor) = self.files.editor.as_mut() {
                editor.mark_daemon_saved(&text);
            }
            self.files.capture_active_document();
        } else if let Some(document) = self
            .files
            .documents
            .iter_mut()
            .find(|document| document.path == path)
        {
            if let Some(editor) = document.editor.as_mut() {
                editor.mark_daemon_saved(&text);
            }
        }
    }

    pub(crate) fn hide_daemon_editor(&mut self) {
        self.active = Tab::Info;
        self.editor_focus = false;
        self.focused = false;
    }

    pub(super) fn file_search_event(&mut self, event: &Event) -> bool {
        if self.active == Tab::Files
            && self
                .files
                .editor
                .as_ref()
                .is_some_and(|editor| editor.has_find() || editor.goto_is_open())
        {
            if let Some(editor) = self.files.editor.as_mut() {
                let goto_open = editor.goto_is_open();
                match event {
                    Event::Paste(text) => {
                        if goto_open {
                            editor.goto_paste(text);
                        } else {
                            editor.find_paste(text);
                        }
                    }
                    Event::Key(key)
                        if matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat) =>
                    {
                        if goto_open {
                            if editor.goto_key(*key) == editor::GotoAction::Jump {
                                self.files.scroll = editor.position().0;
                            }
                        } else {
                            match editor.find_key(*key) {
                                editor::FindAction::Next | editor::FindAction::Prev => {
                                    self.files.scroll = editor.position().0;
                                }
                                editor::FindAction::Replace => {
                                    self.files.message = "已替换当前匹配".into();
                                    self.files.scroll = editor.position().0;
                                }
                                editor::FindAction::ReplaceAll => {
                                    self.files.message = "已替换全部匹配".into();
                                    self.files.scroll = editor.position().0;
                                }
                                _ => {}
                            }
                        }
                    }
                    _ => {}
                }
            }
            self.files.reveal_cursor(self.editor_area.get());
            return true;
        }
        false
    }

    pub(crate) fn daemon_editor_event(&mut self, event: &Event) -> bool {
        if self.active != Tab::Files || !self.focused {
            return false;
        }
        if self.file_search_event(event) {
            return true;
        }
        if let Event::Key(key) = event
            && key.kind == KeyEventKind::Press
        {
            if key.code == KeyCode::Esc {
                self.hide_daemon_editor();
                return true;
            }
            if key.code == KeyCode::Tab && key.modifiers.contains(KeyModifiers::CONTROL) {
                self.files
                    .cycle_document(key.modifiers.contains(KeyModifiers::SHIFT));
                return true;
            }
        }
        if let Some(editor) = self.files.editor.as_mut() {
            match event {
                Event::Key(key) if key.kind == KeyEventKind::Press => editor.key(*key),
                Event::Paste(text) => editor.insert(text),
                _ => return false,
            }
            self.files.reveal_cursor(self.editor_area.get());
            return true;
        }
        false
    }
}
