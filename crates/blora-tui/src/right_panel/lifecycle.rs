// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

#[derive(Default)]
pub(super) struct CancellationRegistry {
    tokens: std::sync::Arc<std::sync::Mutex<Vec<CancelToken>>>,
}

impl CancellationRegistry {
    pub(super) fn register(&self, token: CancelToken) {
        let mut tokens = self.tokens.lock().unwrap();
        tokens.retain(|token| !token.is_cancelled());
        tokens.push(token);
    }

    pub(super) fn guard(&self) -> CancelGuard {
        CancelGuard(self.tokens.clone())
    }
}

impl Drop for CancellationRegistry {
    fn drop(&mut self) {
        if let Ok(tokens) = self.tokens.lock() {
            for token in tokens.iter() {
                token.cancel();
            }
        }
    }
}

pub struct CancelGuard(std::sync::Arc<std::sync::Mutex<Vec<CancelToken>>>);

impl Drop for CancelGuard {
    fn drop(&mut self) {
        if let Ok(tokens) = self.0.lock() {
            for token in tokens.iter() {
                token.cancel();
            }
        }
    }
}

pub(super) struct RunRequest {
    pub(super) id: SessionId,
    pub(super) prompt: String,
    pub(super) cancel: CancelToken,
    pub(super) options: RunOptions,
}

impl RightPanel {
    pub(crate) fn start_requested_run<'scope>(
        &mut self,
        scope: &'scope thread::Scope<'scope, '_>,
        runtime: &'scope Runtime,
        permission: blora_policy::PermissionMode,
        model: &str,
        provider: &str,
        token: Option<String>,
    ) -> Option<thread::ScopedJoinHandle<'scope, ()>> {
        let request = self.request(permission, model, provider, token)?;
        let sender = self.done_tx.clone();
        Some(scope.spawn(move || {
            let result = runtime.run(
                &request.id,
                &request.prompt,
                &request.cancel,
                &request.options,
            );
            let status = result
                .map(|_| i18n::tr("right.done", "已完成"))
                .unwrap_or_else(|error| error.to_string());
            let _ = sender.send((request.id, status));
        }))
    }

    pub(super) fn cycle_tab(&self) -> Option<Tab> {
        let index = self.tabs.iter().position(|tab| *tab == self.active)?;
        self.tabs.get((index + 1) % self.tabs.len()).copied()
    }

    pub(super) fn request(
        &mut self,
        permission: blora_policy::PermissionMode,
        model: &str,
        provider: &str,
        token: Option<String>,
    ) -> Option<RunRequest> {
        let chat = self.chat.as_mut()?;
        if chat.running || chat.queue.is_empty() {
            return None;
        }
        let (model, provider) = chat.route.get_or_insert_with(|| {
            let resolved_provider = if provider.is_empty() {
                std::env::var("BLORA_PROVIDER").unwrap_or_default()
            } else {
                provider.to_owned()
            };
            let resolved_model = if model.is_empty() {
                std::env::var("BLORA_MODEL").unwrap_or_default()
            } else {
                model.to_owned()
            };
            (resolved_model, resolved_provider)
        });
        if crate::passport_login_required(provider, token.as_deref()) {
            chat.status = i18n::tr("right.login", "请先在主会话 /login 登录");
            return None;
        }
        let prompt = chat.queue.pop_front()?;
        chat.cancel = CancelToken::new();
        self.cancellations.register(chat.cancel.clone());
        chat.running = true;
        chat.status = i18n::tr("right.running", "运行中…");
        Some(RunRequest {
            id: chat.id.clone(),
            prompt,
            cancel: chat.cancel.clone(),
            options: crate::tui_run_options(
                *chat.permission.get_or_insert(permission),
                model,
                provider,
                token,
            ),
        })
    }

    pub fn sync(&mut self, runtime: &Runtime, workspace: &Path, area: Rect) {
        self.workspace_state
            .save_if_due(&self.files, runtime, workspace);
        let drawer_open = self.mobile_drawer.replace(false);
        self.area.set(self.regions(area).1);
        if self.area.get().is_none() && !drawer_open {
            self.focused = false;
        }
        if self.tabs.contains(&Tab::Files) {
            self.sync_files(runtime, workspace);
        }
        if self.files.pending_leave.is_some() {
            self.dismiss_file_overlays();
        } else if self
            .document_picker
            .as_ref()
            .is_some_and(|picker| picker.root != self.files.root)
        {
            self.document_picker = None;
        }
        if let Some(picker) = self.document_picker.as_mut() {
            picker.sync();
        }
        if let Some(terminal) = self.terminal.as_mut() {
            terminal.poll();
            if terminal.take_changed() {
                self.redraw_requested.set(true);
            }
            if let Some(area) = self.area.get() {
                let _ =
                    terminal.resize(area.width.saturating_sub(1), area.height.saturating_sub(4));
            }
        }
        if let Some(chat) = self.chat.as_mut() {
            chat.drain_completions(&self.done_rx);
            let _ = runtime.refresh_projection(&chat.id, &mut chat.projection);
        }
    }

    pub(super) fn sync_files(&mut self, runtime: &Runtime, workspace: &Path) {
        self.files.sync(workspace);
        self.workspace_state
            .restore_if_changed(&mut self.files, runtime);
        if matches!(self.files.pending_leave, Some(files::Leave::Project(_))) {
            self.active = Tab::Files;
            self.focused = true;
        }
    }

    pub fn guard_file_leave(&mut self) -> bool {
        if !self.files.any_dirty() {
            return true;
        }
        self.files.pending_leave = Some(files::Leave::Close);
        self.dismiss_file_overlays();
        self.active = Tab::Files;
        self.focused = true;
        self.collapsed = false;
        false
    }

    pub(super) fn dismiss_file_overlays(&mut self) {
        self.document_picker = None;
        self.files.dismiss_comparison();
        self.editor_dragging = false;
    }

    pub(super) fn confirm_file_leave(&mut self, save: bool) {
        if matches!(
            self.files.pending_leave,
            Some(files::Leave::Close | files::Leave::Project(_))
        ) {
            self.workspace_state.queue(&self.files);
        }
        let Some(leave) = self.files.confirm(save) else {
            return;
        };
        match leave {
            files::Leave::Back => self.files.back(),
            files::Leave::Refresh => self.files.refresh(),
            files::Leave::Close => self.finish_close(Tab::Files),
            files::Leave::Project(root) => self.files.sync(&root),
            files::Leave::CloseDocument(_) => {}
        }
    }

    pub(crate) fn open(&mut self, tab: Tab, runtime: &Runtime, workspace: &Path) {
        self.collapsed = false;
        if !self.tabs.contains(&tab) {
            self.tabs.push(tab);
            match tab {
                Tab::Terminal => {
                    self.terminal_workspace = workspace.to_path_buf();
                    match crate::right_terminal::TerminalPane::spawn(workspace, 34, 13) {
                        Ok(pane) => self.terminal = Some(pane),
                        Err(error) => self.terminal_error = error,
                    }
                }
                Tab::Chat => match runtime.create_session(CreateSession {
                    title: None,
                    workspace_path: workspace.display().to_string(),
                    mode: Mode::Code,
                    parent_session_id: None,
                }) {
                    Ok(session) => {
                        self.chat = Some(SideChat::new(session, workspace));
                    }
                    Err(error) => self.chat_error = error.to_string(),
                },
                _ => {}
            }
        }
        if self.active != tab {
            self.transitions
                .start_page(self.reduce_motion, std::time::Instant::now());
        }
        self.active = tab;
        if tab == Tab::Files {
            self.editor_focus = false;
        }
        self.focused = true;
    }

    pub(super) fn restart_terminal(&mut self) {
        if self
            .terminal
            .as_ref()
            .is_some_and(|pane| pane.exit_status().is_none() && pane.error().is_none())
        {
            return;
        }
        self.terminal = None;
        self.terminal_error.clear();
        let area = self
            .area
            .get()
            .map(|area| layout::body(Rect::new(area.x + 1, area.y, area.width - 1, area.height)));
        let (cols, rows) = area
            .map(|rect| (rect.width, rect.height.saturating_sub(1)))
            .unwrap_or((34, 13));
        match crate::right_terminal::TerminalPane::spawn(&self.terminal_workspace, cols, rows) {
            Ok(pane) => self.terminal = Some(pane),
            Err(error) => self.terminal_error = error,
        }
    }

    pub(super) fn close(&mut self, tab: Tab) {
        if tab == Tab::Info {
            return;
        }
        if tab == Tab::Files && !self.guard_file_leave() {
            return;
        }
        if tab == Tab::Files {
            self.workspace_state.queue(&self.files);
        }
        self.finish_close(tab);
    }

    pub(super) fn finish_close(&mut self, tab: Tab) {
        self.tabs.retain(|item| *item != tab);
        match tab {
            Tab::Files => {
                self.dismiss_file_overlays();
                self.files.close();
                self.workspace_state.reset_restored_root();
            }
            Tab::Terminal => {
                self.terminal = None;
                self.terminal_error.clear();
            }
            Tab::Chat => {
                self.chat_error.clear();
                if let Some(chat) = self.chat.take() {
                    chat.close();
                }
            }
            _ => {}
        }
        if self.active == tab {
            self.active = Tab::Info;
        }
        self.focused = false;
    }
}
