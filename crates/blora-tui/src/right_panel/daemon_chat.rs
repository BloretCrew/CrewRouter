// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Side panel tools backed by the daemon instead of a local runtime.

use super::*;
use crate::daemon_client::{DaemonClient, DaemonClientError};

impl RightPanel {
    pub(crate) fn open_daemon_terminal(&mut self, workspace: &Path) {
        self.collapsed = false;
        if !self.tabs.contains(&Tab::Terminal) {
            self.tabs.push(Tab::Terminal);
            self.terminal_workspace = workspace.to_path_buf();
            match crate::right_terminal::TerminalPane::spawn(workspace, 34, 13) {
                Ok(pane) => self.terminal = Some(pane),
                Err(error) => self.terminal_error = error,
            }
        }
        if self.active != Tab::Terminal {
            self.transitions
                .start_page(self.reduce_motion, std::time::Instant::now());
        }
        self.active = Tab::Terminal;
        self.focused = true;
    }

    pub(crate) fn open_daemon_chat(
        &mut self,
        client: &DaemonClient,
        workspace: &Path,
    ) -> Result<(), String> {
        self.collapsed = false;
        if self.chat.is_some() {
            self.activate_daemon_chat();
            return Ok(());
        }
        let workspace_path = workspace.display().to_string();
        let created = client
            .create_session_with_options(None, Some(&workspace_path), Some(Mode::Code.as_str()))
            .map_err(|error| format!("无法创建侧聊会话：{error}"))?;
        let id = created
            .get("id")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| "daemon 未返回侧聊会话 ID".to_owned())
            .and_then(|id| SessionId::parse(id).map_err(|error| error.to_string()))?;
        if !self.tabs.contains(&Tab::Chat) {
            self.tabs.push(Tab::Chat);
        }
        self.chat = Some(SideChat::new(id, workspace));
        self.chat_error.clear();
        self.daemon_chat_request = None;
        self.daemon_chat_synced = None;
        self.activate_daemon_chat();
        Ok(())
    }

    fn activate_daemon_chat(&mut self) {
        if self.active != Tab::Chat {
            self.transitions
                .start_page(self.reduce_motion, std::time::Instant::now());
        }
        self.chat_error.clear();
        self.active = Tab::Chat;
        self.focused = true;
    }

    pub(crate) fn set_daemon_chat_error(&mut self, error: String) {
        self.collapsed = false;
        if !self.tabs.contains(&Tab::Chat) {
            self.tabs.push(Tab::Chat);
        }
        if self.active != Tab::Chat {
            self.transitions
                .start_page(self.reduce_motion, std::time::Instant::now());
        }
        self.chat = None;
        self.chat_error = error;
        self.active = Tab::Chat;
        self.focused = true;
    }

    pub(crate) fn daemon_mouse_action(
        &mut self,
        column: u16,
        row: u16,
        client: &DaemonClient,
        workspace: &Path,
    ) -> bool {
        match self.hit_action_at(column, row) {
            Some(Action::Tab(Tab::Terminal)) => {
                self.open_daemon_terminal(workspace);
                true
            }
            Some(Action::Tab(Tab::Chat)) => {
                if let Err(error) = self.open_daemon_chat(client, workspace) {
                    self.set_daemon_chat_error(error);
                }
                true
            }
            Some(Action::Tab(Tab::Info)) if self.active != Tab::Files => {
                self.open_info();
                self.focused = true;
                true
            }
            Some(Action::Close(tab @ (Tab::Terminal | Tab::Chat))) => {
                if tab == Tab::Chat {
                    self.cancel_daemon_chat(Some(client));
                }
                self.close(tab);
                true
            }
            Some(Action::Collapse) => {
                self.set_collapsed(true);
                true
            }
            Some(Action::Restore) => {
                self.set_collapsed(false);
                true
            }
            Some(Action::Restart) if self.active == Tab::Terminal => {
                self.restart_terminal();
                true
            }
            Some(Action::Focus) => {
                self.focused = true;
                true
            }
            _ => false,
        }
    }

    pub(crate) fn blur_if_outside(&mut self, column: u16, row: u16) {
        if !self
            .area
            .get()
            .is_some_and(|area| area.contains((column, row).into()))
        {
            self.focused = false;
        }
    }

    pub(crate) fn daemon_panel_event(
        &mut self,
        event: &Event,
        client: Option<&DaemonClient>,
    ) -> bool {
        if self.active == Tab::Files {
            return false;
        }
        if let Event::Mouse(mouse) = event {
            if !self
                .area
                .get()
                .is_some_and(|area| area.contains((mouse.column, mouse.row).into()))
            {
                return false;
            }
            let delta = match mouse.kind {
                MouseEventKind::ScrollDown => 3isize,
                MouseEventKind::ScrollUp => -3isize,
                _ => return false,
            };
            match self.active {
                Tab::Info => self.info.scroll_by(delta),
                Tab::Chat => {
                    if let Some(chat) = self.chat.as_mut() {
                        chat.scroll_page(delta > 0, delta.unsigned_abs() as usize);
                    }
                }
                Tab::Terminal => self.terminal_mouse_scroll(mouse, delta),
                _ => {}
            }
            return true;
        }
        if let Event::Key(key) = event {
            if !matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat) {
                return true;
            }
            if !self.focused {
                return false;
            }
            if key.modifiers.contains(KeyModifiers::CONTROL) {
                match key.code {
                    KeyCode::Char('g') => {
                        self.focused = false;
                        return true;
                    }
                    KeyCode::Char('w') => {
                        if self.active == Tab::Chat {
                            self.cancel_daemon_chat(client);
                        }
                        self.close(self.active);
                        return true;
                    }
                    KeyCode::Char('c') if self.active == Tab::Chat => {
                        self.cancel_daemon_chat(client);
                        return true;
                    }
                    _ => {}
                }
            }
            if key.code == KeyCode::Tab
                && (self.active != Tab::Terminal || key.modifiers.contains(KeyModifiers::CONTROL))
                && let Some(next) = self.cycle_tab()
            {
                self.active = next;
                self.focused = true;
                return true;
            }
        }
        if !self.focused || self.area.get().is_none() {
            return false;
        }
        match self.active {
            Tab::Terminal => {
                self.terminal_event(event);
                true
            }
            Tab::Chat => self
                .chat
                .as_mut()
                .is_some_and(|chat| chat::handle_event(chat, event, None)),
            _ => false,
        }
    }

    pub(crate) fn sync_daemon(
        &mut self,
        client: &DaemonClient,
        permission: blora_policy::PermissionMode,
        model: &str,
        provider: &str,
        token: Option<String>,
    ) {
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
        let Some(chat) = self.chat.as_ref() else {
            return;
        };
        let interval = if chat.running {
            std::time::Duration::from_millis(100)
        } else {
            std::time::Duration::from_millis(500)
        };
        let now = std::time::Instant::now();
        if self
            .daemon_chat_synced
            .is_some_and(|last| now.duration_since(last) < interval)
        {
            return;
        }
        self.daemon_chat_synced = Some(now);

        if !chat.running && !chat.queue.is_empty() {
            if let Some(request) = self.request(permission, model, provider, token) {
                let route = self.chat.as_ref().and_then(|chat| chat.route.clone());
                if let Some((model, provider)) = route
                    && (!model.is_empty() || !provider.is_empty())
                {
                    let _ = client.set_session_routing(
                        request.id.as_str(),
                        provider.as_str(),
                        model.as_str(),
                    );
                }
                let request_id = SessionId::generate().to_string();
                let run_permission = request.options.permission.unwrap_or(permission);
                match client.submit_main_run(
                    &request.id,
                    &request_id,
                    &request.prompt,
                    run_permission,
                    provider,
                    model,
                ) {
                    Ok(_) => self.daemon_chat_request = Some(request_id),
                    Err(error) => {
                        if let Some(chat) = self.chat.as_mut() {
                            chat.finish_run(format!("发送侧聊失败：{error}"));
                        }
                        return;
                    }
                }
            }
        }

        let Some(chat) = self.chat.as_mut() else {
            return;
        };
        let snapshot = match client.show_session(chat.id.as_str()) {
            Ok(snapshot) => snapshot,
            Err(error) => {
                chat.status = format!("侧聊同步失败：{error}");
                return;
            }
        };
        if snapshot.last_sequence > chat.projection.last_sequence
            && let Err(error) = client.advance_canonical_projection(
                &chat.id,
                snapshot.last_sequence,
                &mut chat.projection,
            )
        {
            chat.status = format!("侧聊同步失败：{error}");
        }
        if let Some(request_id) = self.daemon_chat_request.clone() {
            match client.run_status(chat.id.as_str(), &request_id) {
                Ok(status) if run_is_terminal(&status.status) => {
                    self.daemon_chat_request = None;
                    chat.finish_run(run_status_text(&status.status));
                }
                Ok(status) if status.status == "waiting_approval" => {
                    chat.status = "等待审批…（daemon 侧聊暂不支持审批）".to_owned();
                }
                Ok(_) => {}
                Err(DaemonClientError::Http { status: 404, .. }) => {}
                Err(error) => {
                    self.daemon_chat_request = None;
                    chat.finish_run(format!("侧聊状态获取失败：{error}"));
                }
            }
        } else if let Some(status) = snapshot.run_status.as_deref() {
            if status == "waiting_approval" {
                chat.status = "等待审批…（daemon 侧聊暂不支持审批）".to_owned();
            } else if chat.running && run_is_terminal(status) {
                chat.finish_run(run_status_text(status));
            }
        }
    }

    pub(crate) fn cancel_daemon_chat(&mut self, client: Option<&DaemonClient>) {
        let Some(chat) = self.chat.as_mut() else {
            return;
        };
        chat.cancel.cancel();
        chat.queue.clear();
        if self.daemon_chat_request.take().is_some() {
            if let Some(client) = client {
                let _ = client.cancel_session(chat.id.as_str());
            }
            chat.finish_run("已取消".to_owned());
        }
    }
}

fn run_is_terminal(status: &str) -> bool {
    matches!(status, "succeeded" | "failed" | "cancelled" | "interrupted")
}

fn run_status_text(status: &str) -> String {
    match status {
        "succeeded" => "已完成".to_owned(),
        "failed" => "运行失败".to_owned(),
        "cancelled" => "已取消".to_owned(),
        "interrupted" => "已中断".to_owned(),
        other => other.to_owned(),
    }
}
