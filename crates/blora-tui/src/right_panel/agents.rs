// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Current session's direct subagents and their process controls.

use super::{Action, RightPanel, Tab};
use crate::{daemon_client::DaemonClient, view::FrameModel};
use blora_runtime::{RunOptions, Runtime};
use blora_session::SubagentView;
use blora_types::{AgentId, SessionId};
use ratatui::{Frame, layout::Rect, style::Modifier, widgets::Paragraph};

pub(super) struct State {
    selected: usize,
    visible: usize,
    show_all: bool,
    expanded: Option<AgentId>,
    pub(super) input: Option<AgentInput>,
    pub(super) confirmation: Option<AgentId>,
    error: Option<String>,
    notice: Option<String>,
    control_error: Option<String>,
    control_error_agent: Option<AgentId>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AgentInputAction {
    Steer,
    Resume,
}

#[derive(Clone, Debug)]
pub(super) struct AgentInput {
    action: AgentInputAction,
    agent: AgentId,
    prompt: String,
}

impl Default for State {
    fn default() -> Self {
        Self {
            selected: 0,
            visible: 0,
            show_all: false,
            expanded: None,
            input: None,
            confirmation: None,
            error: None,
            notice: None,
            control_error: None,
            control_error_agent: None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Outcome {
    SteerSubmitted,
    CancelRequested,
    CancelAlreadyTerminal,
    ResumeSubmitted,
}

impl State {
    fn set_show_all(&mut self, show_all: bool) {
        self.show_all = show_all;
        self.selected = 0;
    }

    fn sync(&mut self, items: &[SubagentView]) {
        self.visible = visible_items(items, self.show_all).len();
        self.selected = self.selected.min(self.visible.saturating_sub(1));
        if self
            .expanded
            .as_ref()
            .is_some_and(|id| !items.iter().any(|item| &item.id == id))
        {
            self.expanded = None;
        }
    }

    fn deny_control(&mut self, action: AgentKeyAction, agent: &AgentId) -> bool {
        if self.control_error.is_some()
            && matches!(
                action,
                AgentKeyAction::Steer(_) | AgentKeyAction::Cancel(_) | AgentKeyAction::Resume(_)
            )
        {
            self.control_error_agent = Some(agent.clone());
            self.error = self.control_error.clone();
            self.notice = None;
            true
        } else {
            false
        }
    }

    fn retry_after_new_projection(&mut self) {
        if self.error == self.control_error {
            self.error = None;
        }
        self.control_error = None;
        self.control_error_agent = None;
    }

    fn handle_key(
        &mut self,
        key: crossterm::event::KeyCode,
        items: &[SubagentView],
        control: AgentControl<'_>,
        parent_session: Option<&SessionId>,
    ) -> AgentRoute {
        use crossterm::event::KeyCode;

        if let Some(input) = self.input.as_mut() {
            match key {
                KeyCode::Esc => self.input = None,
                KeyCode::Backspace => {
                    input.prompt.pop();
                }
                KeyCode::Enter => {
                    let input = self.input.take().expect("checked input");
                    if input.prompt.trim().is_empty() {
                        self.input = Some(input);
                        self.error = Some("请输入非空消息".to_owned());
                    } else {
                        self.submit_input(input, control);
                    }
                }
                KeyCode::Char(ch) => input.prompt.push(ch),
                _ => {}
            }
            return AgentRoute::None;
        }

        if let Some(agent) = self.confirmation.take() {
            match key {
                KeyCode::Char('y') => self.cancel(agent, items, control),
                KeyCode::Char('n') | KeyCode::Esc => {
                    self.notice = Some("未发送取消请求".to_owned());
                    self.error = None;
                }
                _ => self.confirmation = Some(agent),
            }
            return AgentRoute::None;
        }

        if key == KeyCode::Char('a') {
            self.show_all = !self.show_all;
            self.sync(items);
            self.error = None;
            return AgentRoute::None;
        }

        if matches!(key, KeyCode::Char('p') | KeyCode::Esc)
            && let Some(parent) = parent_session.cloned()
        {
            self.notice = Some("返回 parent 会话".to_owned());
            self.error = None;
            return AgentRoute::Select(parent);
        }

        if let Some(selected) = selected_after_key(self.selected, self.visible, key) {
            self.selected = selected;
            self.expanded = None;
            self.error = None;
            return AgentRoute::None;
        }
        let items = visible_items(items, self.show_all);
        let Some(item) = items.get(self.selected) else {
            return AgentRoute::None;
        };
        let action = key_action_for_item(key, item, self.selected);
        if let Some(action) = action.clone()
            && self.deny_control(action, &item.id)
        {
            return AgentRoute::None;
        }
        match action {
            Some(AgentKeyAction::OpenChild(_)) => {
                return item
                    .child_session_id
                    .clone()
                    .map_or(AgentRoute::None, AgentRoute::Select);
            }
            Some(AgentKeyAction::Steer(_)) => {
                self.input = Some(AgentInput {
                    action: AgentInputAction::Steer,
                    agent: item.id.clone(),
                    prompt: String::new(),
                });
                self.notice = None;
            }
            Some(AgentKeyAction::Cancel(_)) => {
                self.confirmation = Some(item.id.clone());
                self.notice = None;
                self.error = None;
            }
            Some(AgentKeyAction::Resume(_)) => {
                self.input = Some(AgentInput {
                    action: AgentInputAction::Resume,
                    agent: item.id.clone(),
                    prompt: String::new(),
                });
                self.notice = None;
            }
            Some(AgentKeyAction::Expand(_)) => {
                self.expanded = if self.expanded.as_ref() == Some(&item.id) {
                    None
                } else {
                    Some(item.id.clone())
                };
            }
            None => {}
        }
        AgentRoute::None
    }

    fn submit_input(&mut self, input: AgentInput, control: AgentControl<'_>) {
        let result = match (input.action, control) {
            (AgentInputAction::Steer, AgentControl::Local(runtime)) => runtime
                .steer_subagent(&input.agent, input.prompt.trim())
                .map(|()| Outcome::SteerSubmitted),
            (AgentInputAction::Steer, AgentControl::Daemon(client)) => client
                .steer_agent(input.agent.as_str(), input.prompt.trim())
                .map(|_| Outcome::SteerSubmitted)
                .map_err(|error| blora_types::BloraError::Other(error.to_string())),
            (AgentInputAction::Resume, AgentControl::Local(runtime)) => {
                let options = RunOptions {
                    interactive: true,
                    can_ask: true,
                    ..RunOptions::default()
                };
                runtime
                    .resume_subagent(&input.agent, input.prompt.trim(), &options)
                    .map(|_| Outcome::ResumeSubmitted)
            }
            (AgentInputAction::Resume, AgentControl::Daemon(client)) => client
                .resume_agent(input.agent.as_str(), input.prompt.trim())
                .map(|_| Outcome::ResumeSubmitted)
                .map_err(|error| blora_types::BloraError::Other(error.to_string())),
            #[cfg(test)]
            (_, AgentControl::Inert) => match input.action {
                AgentInputAction::Steer => Ok(Outcome::SteerSubmitted),
                AgentInputAction::Resume => Ok(Outcome::ResumeSubmitted),
            },
        };
        match result {
            Ok(Outcome::SteerSubmitted) => {
                self.control_error = None;
                self.notice = Some(format!("引导消息已提交给 {}", input.agent));
                self.error = None;
            }
            Ok(Outcome::ResumeSubmitted) => {
                self.control_error = None;
                self.notice = Some(format!("恢复请求已提交给 {}", input.agent));
                self.error = None;
            }
            Ok(_) => {}
            Err(error) => {
                self.error = Some(error.to_string());
                self.notice = None;
            }
        }
    }

    fn cancel(&mut self, agent: AgentId, items: &[SubagentView], control: AgentControl<'_>) {
        if !items
            .iter()
            .any(|item| item.id == agent && item.status == "running")
        {
            self.error = Some("子代理已不在 running 状态".to_owned());
            return;
        }
        let result = match control {
            AgentControl::Local(runtime) => runtime
                .request_subagent_cancel(&agent)
                .map(|_| Outcome::CancelRequested)
                .map_err(|error| error.to_string()),
            AgentControl::Daemon(client) => client
                .cancel_agent(agent.as_str())
                .map(|response| {
                    if response.cancel_requested() {
                        Outcome::CancelRequested
                    } else {
                        Outcome::CancelAlreadyTerminal
                    }
                })
                .map_err(|error| error.to_string()),
            #[cfg(test)]
            AgentControl::Inert => Ok(Outcome::CancelRequested),
        };
        match result {
            Ok(Outcome::CancelRequested) => {
                self.notice = Some("取消请求已发，等待终态".to_owned());
                self.error = None;
            }
            Ok(Outcome::CancelAlreadyTerminal) => {
                self.notice = Some("子代理已经是终态".to_owned());
                self.error = None;
            }
            Ok(_) => {}
            Err(error) => {
                self.error = Some(error);
                self.notice = None;
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum AgentRoute {
    None,
    Select(SessionId),
}

impl AgentRoute {
    pub(crate) fn selection(&self) -> Option<SessionId> {
        match self {
            Self::None => None,
            Self::Select(id) => Some(id.clone()),
        }
    }
}

#[cfg(test)]
fn render_rows(state: &mut State, items: &[SubagentView]) -> Vec<(bool, String)> {
    state.sync(items);
    visible_items(items, state.show_all)
        .iter()
        .enumerate()
        .map(|(index, item)| (index == state.selected, row_text(item)))
        .collect()
}

#[derive(Clone, Copy)]
pub(crate) enum AgentControl<'a> {
    Local(&'a Runtime),
    Daemon(&'a DaemonClient),
    #[cfg(test)]
    Inert,
}

impl RightPanel {
    pub(super) fn render_agents(
        &self,
        frame: &mut Frame<'_>,
        body: Rect,
        model: &FrameModel<'_>,
        hits: &mut Vec<(Rect, Action)>,
        theme: &crate::theme::Theme,
    ) {
        let all_items = model
            .projection
            .map(|projection| projection.subagents.as_slice())
            .unwrap_or_default();
        let items = visible_items(all_items, self.agents.show_all);
        let selected = self.agents.selected.min(items.len().saturating_sub(1));
        let running = all_items
            .iter()
            .filter(|item| item.status == "running")
            .count();
        let filter = if self.agents.show_all {
            "all"
        } else {
            "active"
        };
        let header = format!(
            "子代理 · 共享工作区  {running} running · {} total · {filter}",
            all_items.len()
        );
        frame.render_widget(
            Paragraph::new(header).style(theme.fg(theme.text).add_modifier(Modifier::BOLD)),
            Rect::new(body.x, body.y, body.width, 1),
        );
        if let Some(child) = current_child(model) {
            let parent = parent_label(model);
            frame.render_widget(
                Paragraph::new(super::layout::clip(
                    &format!("{} · 父会话 {parent}", child.role),
                    body.width as usize,
                ))
                .style(theme.fg(theme.text_dim)),
                Rect::new(body.x, body.y.saturating_add(1), body.width, 1),
            );
        }
        if items.is_empty() {
            frame.render_widget(
                Paragraph::new(if all_items.is_empty() {
                    "当前会话没有子代理"
                } else {
                    "当前没有运行中的子代理 · a 查看全部"
                })
                .style(theme.fg(theme.text_dim)),
                Rect::new(
                    body.x,
                    body.y.saturating_add(2),
                    body.width,
                    body.height.saturating_sub(2),
                ),
            );
            self.render_agent_status(frame, body, model, theme);
            return;
        }
        let list_height = body.height.saturating_sub(6) as usize;
        let first = selected.saturating_sub(list_height.saturating_sub(1));
        let mut y = body.y.saturating_add(2);
        let bottom = y.saturating_add(list_height as u16);
        for (index, item) in items.iter().enumerate().skip(first).take(list_height) {
            if y >= bottom {
                break;
            }
            let row = Rect::new(body.x, y, body.width, 1);
            let style = if index == selected {
                theme.fg(theme.rose).bg(theme.hairline)
            } else {
                theme.fg(theme.text)
            };
            frame.render_widget(
                Paragraph::new(super::layout::clip(&row_text(item), row.width as usize))
                    .style(style),
                row,
            );
            hits.push((row, Action::Agent(index)));
            y += 1;
            if self.agents.expanded.as_ref() == Some(&item.id) && y < bottom {
                frame.render_widget(
                    Paragraph::new(summary_lines(item).join("\n"))
                        .wrap(ratatui::widgets::Wrap { trim: false })
                        .style(theme.fg(theme.text_dim)),
                    Rect::new(body.x, y, body.width, bottom - y),
                );
                break;
            }
        }
        self.render_agent_status(frame, body, model, theme);
    }
}

impl RightPanel {
    fn render_agent_status(
        &self,
        frame: &mut Frame<'_>,
        body: Rect,
        model: &FrameModel<'_>,
        theme: &crate::theme::Theme,
    ) {
        if let Some(input) = &self.agents.input {
            self.render_agent_input(frame, body, input, theme);
        } else if self.agents.confirmation.is_some() {
            self.render_cancel_confirmation(frame, body, theme);
        }
        let row = Rect::new(body.x, body.bottom().saturating_sub(3), body.width, 1);
        if let Some(error) = self.agents.error.as_deref() {
            frame.render_widget(
                Paragraph::new(super::layout::clip(
                    &format!("错误：{error} · 可重新操作"),
                    body.width as usize,
                ))
                .style(theme.fg(theme.rust)),
                row,
            );
        } else if let Some(notice) = self.agents.notice.as_deref() {
            frame.render_widget(
                Paragraph::new(super::layout::clip(notice, body.width as usize))
                    .style(theme.fg(theme.text_dim)),
                row,
            );
        }
        let help = help_text(&self.agents, current_child(model).is_some(), model.running);
        frame.render_widget(
            Paragraph::new(super::layout::clip(help, body.width as usize))
                .style(theme.fg(theme.text_mute)),
            Rect::new(body.x, body.bottom().saturating_sub(1), body.width, 1),
        );
    }

    fn render_agent_input(
        &self,
        frame: &mut Frame<'_>,
        body: Rect,
        input: &AgentInput,
        theme: &crate::theme::Theme,
    ) {
        let label = match input.action {
            AgentInputAction::Steer => "引导消息",
            AgentInputAction::Resume => "恢复 prompt",
        };
        let text = format!("{label} {} · {}", &input.agent.as_str()[..10], input.prompt);
        frame.render_widget(
            Paragraph::new(super::layout::clip(&text, body.width as usize))
                .style(theme.fg(theme.text).bg(theme.hairline)),
            Rect::new(body.x, body.bottom().saturating_sub(4), body.width, 1),
        );
    }

    fn render_cancel_confirmation(
        &self,
        frame: &mut Frame<'_>,
        body: Rect,
        theme: &crate::theme::Theme,
    ) {
        frame.render_widget(
            Paragraph::new("确认发送取消请求？y 确认，n/Esc 保留运行")
                .style(theme.fg(theme.amber).bg(theme.hairline)),
            Rect::new(body.x, body.bottom().saturating_sub(4), body.width, 1),
        );
    }
}

fn help_text(state: &State, child: bool, running: bool) -> &'static str {
    if state.input.is_some() {
        "Enter 提交 · Esc 取消输入 · 输入期间导航暂停"
    } else if state.confirmation.is_some() {
        "y 确认取消请求 · n/Esc 保留运行"
    } else if child {
        "p 返回父会话 · Esc 返回 Info"
    } else if running {
        "↑/↓ 选择 · Enter child · s 引导 · x 取消 · y 摘要 · a 全部 · Esc Info"
    } else {
        "↑/↓ 选择 · Enter child · r 恢复 · y 摘要 · a 全部 · p parent · Esc Info"
    }
}

fn current_child(model: &FrameModel<'_>) -> Option<ChildContext> {
    let session = model.sessions.get(model.index)?;
    session.parent_session_id.as_ref()?;
    let agent = model.projection.and_then(|projection| {
        projection
            .subagents
            .iter()
            .find(|item| item.child_session_id.as_ref() == Some(&session.id))
    });
    let role = agent.map(|item| item.role.clone()).unwrap_or_else(|| {
        model
            .projection
            .and_then(|projection| projection.session.as_ref())
            .and_then(|record| record.title.as_deref())
            .and_then(|title| title.strip_prefix("subagent:"))
            .unwrap_or("agent")
            .to_owned()
    });
    Some(ChildContext { role })
}

struct ChildContext {
    role: String,
}

fn parent_label(model: &FrameModel<'_>) -> String {
    model
        .projection
        .and_then(|projection| projection.session.as_ref())
        .and_then(|session| session.parent_session_id.as_ref())
        .map(ToString::to_string)
        .unwrap_or_else(|| "parent".to_owned())
}

fn visible_items(items: &[SubagentView], show_all: bool) -> Vec<&SubagentView> {
    items
        .iter()
        .filter(|item| show_all || !is_terminal_status(&item.status))
        .collect()
}

fn is_terminal_status(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "cancelled" | "interrupted")
}

fn duration_text(ms: u64) -> String {
    let seconds = ms / 1000;
    if seconds < 60 {
        format!("{seconds}s")
    } else if seconds < 3600 {
        format!("{}m{}s", seconds / 60, seconds % 60)
    } else {
        format!("{}h{}m", seconds / 3600, (seconds % 3600) / 60)
    }
}

fn row_text(item: &SubagentView) -> String {
    let duration = item
        .duration_ms
        .or_else(|| {
            item.spawned_at
                .map(|start| (chrono::Utc::now() - start).num_milliseconds().max(0) as u64)
        })
        .map(duration_text)
        .unwrap_or_else(|| "-".to_owned());
    let progress = item
        .progress
        .as_deref()
        .or(item.summary.as_deref())
        .unwrap_or("")
        .lines()
        .next()
        .unwrap_or("");
    format!(
        "{}  {}  {}  {}  {} tok  {} turn  {}",
        item.role,
        item.status,
        &item.id.as_str()[..item.id.as_str().len().min(10)],
        duration,
        item.input_tokens.saturating_add(item.output_tokens),
        item.turns,
        progress
    )
}

pub(super) fn selected_after_key(
    selected: usize,
    len: usize,
    key: crossterm::event::KeyCode,
) -> Option<usize> {
    match key {
        crossterm::event::KeyCode::Up => Some(selected.saturating_sub(1)),
        crossterm::event::KeyCode::Down if len > 0 => Some((selected + 1).min(len - 1)),
        _ => None,
    }
}

impl RightPanel {
    pub(crate) fn set_agents_show_all(&mut self, show_all: bool) {
        self.agents.set_show_all(show_all);
    }

    pub(crate) fn sync_agents(&mut self, items: &[SubagentView]) {
        self.agents.sync(items);
    }

    pub(crate) fn set_agent_control_error(&mut self, error: Option<String>) {
        match error {
            Some(error) => {
                if self.agents.control_error.as_ref() != Some(&error) {
                    self.agents.error = Some(error.clone());
                    self.agents.notice = None;
                }
                self.agents.control_error = Some(error);
            }
            None => {
                let was_blocked = self.agents.control_error.is_some();
                self.agents.retry_after_new_projection();
                if was_blocked {
                    self.agents.notice = Some("Agents API 权限已恢复，可重试控制".to_owned());
                }
            }
        }
    }

    pub(crate) fn agents_key_route(
        &mut self,
        key: crossterm::event::KeyCode,
        items: &[SubagentView],
        control: AgentControl<'_>,
        parent_session: Option<&SessionId>,
    ) -> AgentRoute {
        let was_capturing = self.agents_capture_active();
        let route = self.agents.handle_key(key, items, control, parent_session);
        if route.selection().is_none()
            && !was_capturing
            && self.agents.input.is_none()
            && self.agents.confirmation.is_none()
            && key == crossterm::event::KeyCode::Esc
        {
            self.active = Tab::Info;
        }
        route
    }

    pub(super) fn focus_agent(&mut self, index: usize) {
        if index < self.agents.visible {
            self.agents.selected = index;
            self.agents.expanded = None;
            self.agents.error = None;
            self.focused = true;
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum AgentKeyAction {
    OpenChild(usize),
    Steer(usize),
    Cancel(usize),
    Resume(usize),
    Expand(usize),
}

#[cfg(test)]
fn key_action(
    key: crossterm::event::KeyCode,
    items: &[SubagentView],
    selected: usize,
) -> Option<AgentKeyAction> {
    let item = items.get(selected)?;
    key_action_for_item(key, item, selected)
}

fn key_action_for_item(
    key: crossterm::event::KeyCode,
    item: &SubagentView,
    selected: usize,
) -> Option<AgentKeyAction> {
    match key {
        crossterm::event::KeyCode::Enter | crossterm::event::KeyCode::Char('g') => {
            Some(AgentKeyAction::OpenChild(selected))
        }
        crossterm::event::KeyCode::Char('s') if item.status == "running" => {
            Some(AgentKeyAction::Steer(selected))
        }
        crossterm::event::KeyCode::Char('x') if item.status == "running" => {
            Some(AgentKeyAction::Cancel(selected))
        }
        crossterm::event::KeyCode::Char('r') if is_terminal_status(&item.status) => {
            Some(AgentKeyAction::Resume(selected))
        }
        crossterm::event::KeyCode::Char('y') => Some(AgentKeyAction::Expand(selected)),
        _ => None,
    }
}

pub(super) fn summary_lines(item: &SubagentView) -> Vec<String> {
    vec![
        format!("role: {}", item.role),
        format!("status: {}", item.status),
        "工作区：与父会话共享".to_owned(),
        format!("depth: {}", item.depth),
        format!(
            "duration: {}",
            item.duration_ms
                .map(duration_text)
                .unwrap_or_else(|| "-".to_owned())
        ),
        format!(
            "tokens: {} (input {}, output {})",
            item.input_tokens.saturating_add(item.output_tokens),
            item.input_tokens,
            item.output_tokens
        ),
        format!("turns: {}", item.turns),
        format!("agent: {}", item.id),
        format!(
            "session: {}",
            item.child_session_id
                .as_ref()
                .map(ToString::to_string)
                .unwrap_or_else(|| "-".to_owned())
        ),
        "".to_owned(),
        format!(
            "progress: {}",
            item.progress.as_deref().unwrap_or("no progress yet")
        ),
        "".to_owned(),
        item.summary
            .clone()
            .unwrap_or_else(|| "no summary yet".to_owned()),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use blora_events::{
        EventEnvelope, KnownPayload, NewEvent, SessionCreated, SubagentCompleted, SubagentMessage,
        SubagentResumed,
    };
    use blora_session::SessionProjection;
    use blora_types::{AgentId, SessionId};
    use ratatui::{Terminal, backend::TestBackend};

    fn item(status: &str, summary: Option<&str>) -> SubagentView {
        SubagentView {
            id: AgentId::generate(),
            role: "review".to_owned(),
            child_session_id: Some(SessionId::generate()),
            status: status.to_owned(),
            summary: summary.map(str::to_owned),
            depth: 1,
            spawned_at: None,
            duration_ms: None,
            input_tokens: 0,
            output_tokens: 0,
            turns: 0,
            progress: None,
        }
    }

    fn subagent_event(session: &SessionId, sequence: u64, payload: KnownPayload) -> EventEnvelope {
        EventEnvelope::stamped(NewEvent::new(session.clone(), payload), sequence).unwrap()
    }

    #[test]
    fn summary_lines_preserve_all_terminal_states_and_session_links() {
        for status in ["running", "completed", "failed", "cancelled", "interrupted"] {
            let item = item(status, Some("result"));
            let lines = summary_lines(&item);
            assert!(
                lines
                    .iter()
                    .any(|line| line == &format!("status: {status}"))
            );
            assert!(lines.iter().any(|line| line.contains("result")));
            assert!(lines.iter().any(|line| line.starts_with("session: ses_")));
        }
    }

    #[test]
    fn active_filter_keeps_terminal_rows_available_in_all_view() {
        let items = [
            item("running", Some("working")),
            item("completed", Some("done")),
            item("cancelled", Some("cancelled")),
        ];
        let mut state = State::default();
        state.sync(&items);
        assert_eq!(state.visible, 1);
        let active = render_rows(&mut state, &items);
        assert_eq!(active.len(), 1);
        assert!(active[0].1.contains("running"));

        state.show_all = true;
        state.sync(&items);
        assert_eq!(state.visible, 3);
        let all = render_rows(&mut state, &items);
        assert_eq!(all.len(), 3);
        assert!(all[1].1.contains("completed"));
        assert!(all[2].1.contains("cancelled"));
    }

    #[test]
    fn empty_and_populated_agent_panes_are_text_readable_without_color() {
        let empty = summary_lines(&item("completed", None));
        assert!(empty.iter().any(|line| line.contains("no summary yet")));

        let mut terminal = Terminal::new(TestBackend::new(48, 12)).unwrap();
        terminal
            .draw(|frame| {
                frame.render_widget(
                    Paragraph::new(summary_lines(&item("failed", Some("boom"))).join("\n")),
                    Rect::new(0, 0, 48, 12),
                );
            })
            .unwrap();
        let rendered = terminal.backend().buffer().content();
        let text = rendered
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(text.contains("failed"));
        assert!(text.contains("review"));
    }

    #[test]
    fn keyboard_actions_only_expose_valid_lifecycle_controls() {
        use crossterm::event::KeyCode;

        let running = [item("running", None)];
        assert_eq!(
            key_action(KeyCode::Char('s'), &running, 0),
            Some(AgentKeyAction::Steer(0))
        );
        assert_eq!(
            key_action(KeyCode::Char('x'), &running, 0),
            Some(AgentKeyAction::Cancel(0))
        );
        assert_eq!(key_action(KeyCode::Char('r'), &running, 0), None);

        let terminal = [item("completed", Some("done"))];
        assert_eq!(
            key_action(KeyCode::Char('r'), &terminal, 0),
            Some(AgentKeyAction::Resume(0))
        );
        assert_eq!(key_action(KeyCode::Char('x'), &terminal, 0), None);
        assert_eq!(key_action(KeyCode::Enter, &terminal, 1), None);
    }

    #[test]
    fn selection_navigation_clamps_and_empty_panels_do_not_move() {
        use crossterm::event::KeyCode;

        assert_eq!(selected_after_key(0, 3, KeyCode::Up), Some(0));
        assert_eq!(selected_after_key(0, 3, KeyCode::Down), Some(1));
        assert_eq!(selected_after_key(2, 3, KeyCode::Down), Some(2));
        assert_eq!(selected_after_key(0, 0, KeyCode::Down), None);
    }

    #[test]
    fn selected_row_is_synchronized_from_projection_state() {
        let items = [item("running", None), item("completed", Some("done"))];
        let mut state = State::default();
        state.sync(&items);
        state.show_all = true;
        state.sync(&items);
        assert_eq!(state.visible, 2);
        let rows = render_rows(&mut state, &items);
        assert!(rows[0].0);
        assert!(!rows[1].0);

        state.selected = 1;
        let rows = render_rows(&mut state, &items[..1]);
        assert_eq!(rows.len(), 1);
        assert!(rows[0].0);
        state.sync(&[]);
        assert_eq!(state.selected, 0);
        assert_eq!(state.visible, 0);
    }

    #[test]
    fn old_snapshot_then_new_events_merges_once_and_never_rolls_terminal_back() {
        let session_id = SessionId::parse("ses_snapshot_merge").unwrap();
        let child_id = SessionId::generate();
        let agent_id = AgentId::generate();
        let mut projection = SessionProjection::new();
        let created = subagent_event(
            &session_id,
            1,
            KnownPayload::SessionCreated(SessionCreated {
                title: Some("parent".to_owned()),
                workspace_path: "/tmp/ws".to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            }),
        );
        let working = subagent_event(
            &session_id,
            2,
            KnownPayload::SubagentSpawned(blora_events::SubagentSpawned {
                agent_id: agent_id.clone(),
                role: "review".to_owned(),
                child_session_id: Some(child_id.clone()),
                prompt: None,
                depth: 1,
            }),
        );
        projection.apply(&created).unwrap();
        projection.apply(&working).unwrap();
        let snapshot = projection.clone();
        assert_eq!(snapshot.subagents.len(), 1);
        assert_eq!(snapshot.subagents[0].status, "running");

        let terminal = subagent_event(
            &session_id,
            3,
            KnownPayload::SubagentCompleted(SubagentCompleted {
                agent_id: agent_id.clone(),
                summary: Some("finished".to_owned()),
                input_tokens: 10,
                output_tokens: 20,
                turns: 2,
            }),
        );
        let new_resume = subagent_event(
            &session_id,
            4,
            KnownPayload::SubagentResumed(SubagentResumed {
                agent_id: agent_id.clone(),
                child_run_id: None,
            }),
        );
        projection.apply(&terminal).unwrap();
        projection.apply(&new_resume).unwrap();
        assert_eq!(projection.last_sequence, 4);
        assert_eq!(projection.subagents[0].status, "running");

        let stale_progress = subagent_event(
            &session_id,
            3,
            KnownPayload::SubagentMessage(SubagentMessage {
                agent_id: agent_id.clone(),
                text: "stale progress".to_owned(),
            }),
        );
        let completed_again = subagent_event(
            &session_id,
            5,
            KnownPayload::SubagentCompleted(SubagentCompleted {
                agent_id: agent_id.clone(),
                summary: Some("second finish".to_owned()),
                input_tokens: 11,
                output_tokens: 21,
                turns: 3,
            }),
        );
        projection.apply(&completed_again).unwrap();
        let before_stale = projection.clone();
        let state = State::default();
        let rows = visible_items(&projection.subagents, state.show_all);
        assert!(rows.is_empty());
        if stale_progress.sequence > projection.last_sequence {
            projection.apply(&stale_progress).unwrap();
        }
        assert_eq!(projection, before_stale);
        assert_eq!(projection.subagents.len(), 1);
        assert_eq!(projection.subagents[0].id, agent_id);
        assert_eq!(projection.subagents[0].status, "completed");
        assert_eq!(
            projection.subagents[0].summary.as_deref(),
            Some("second finish")
        );
        assert_eq!(snapshot.subagents[0].id, agent_id);
    }

    #[test]
    fn cancel_requires_confirmation_and_reports_request_not_stopped() {
        use crossterm::event::KeyCode;

        let running = [item("running", None)];
        let mut state = State::default();
        state.sync(&running);
        state.handle_key(KeyCode::Char('x'), &running, AgentControl::Inert, None);
        assert_eq!(state.confirmation, Some(running[0].id.clone()));
        assert!(state.notice.is_none());

        state.handle_key(KeyCode::Char('n'), &running, AgentControl::Inert, None);
        assert!(state.confirmation.is_none());
        assert_eq!(state.notice.as_deref(), Some("未发送取消请求"));

        state.handle_key(KeyCode::Char('x'), &running, AgentControl::Inert, None);
        state.handle_key(KeyCode::Char('y'), &running, AgentControl::Inert, None);
        assert!(state.confirmation.is_none());
        assert_eq!(state.notice.as_deref(), Some("取消请求已发，等待终态"));
    }

    #[test]
    fn input_mode_captures_navigation_and_submits_steer_after_editing() {
        use crossterm::event::KeyCode;

        let running = [item("running", None)];
        let mut state = State::default();
        state.sync(&running);
        state.handle_key(KeyCode::Char('s'), &running, AgentControl::Inert, None);
        assert!(state.input.is_some());

        state.handle_key(KeyCode::Char('n'), &running, AgentControl::Inert, None);
        state.handle_key(KeyCode::Down, &running, AgentControl::Inert, None);
        state.handle_key(KeyCode::Char('x'), &running, AgentControl::Inert, None);
        assert_eq!(state.input.as_ref().unwrap().prompt, "nx");
        assert!(state.confirmation.is_none());

        state.handle_key(KeyCode::Enter, &running, AgentControl::Inert, None);
        assert!(state.input.is_none());
        assert!(
            state
                .notice
                .as_deref()
                .is_some_and(|notice| notice.contains("引导消息已提交"))
        );
    }

    #[test]
    fn failed_action_remains_visible_for_retry() {
        let mut state = State::default();
        state.error = Some("daemon unavailable".to_owned());
        let items = [item("running", None)];
        state.sync(&items);
        state.handle_key(
            crossterm::event::KeyCode::Char('s'),
            &items,
            AgentControl::Inert,
            None,
        );
        assert_eq!(state.error.as_deref(), Some("daemon unavailable"));
        assert!(state.input.is_some());
    }

    #[test]
    fn forbidden_controls_stay_blocked_until_an_authorized_refresh() {
        use crossterm::event::KeyCode;

        let running = [item("running", None)];
        let terminal = [item("completed", Some("done"))];
        let mut state = State::default();
        state.sync(&running);
        state.control_error = Some("Agents API 权限不足（HTTP 403）".to_owned());

        for key in [KeyCode::Char('s'), KeyCode::Char('x')] {
            state.handle_key(key, &running, AgentControl::Inert, None);
            assert!(state.input.is_none());
            assert!(state.confirmation.is_none());
            assert_eq!(state.error.as_deref(), state.control_error.as_deref());
        }
        state.sync(&terminal);
        state.show_all = true;
        state.handle_key(KeyCode::Char('r'), &terminal, AgentControl::Inert, None);
        assert!(state.input.is_none());
        assert_eq!(state.error.as_deref(), state.control_error.as_deref());

        state.retry_after_new_projection();
        state.handle_key(KeyCode::Char('r'), &terminal, AgentControl::Inert, None);
        assert!(state.input.is_some());
    }

    #[test]
    fn resume_only_starts_for_terminal_agent_and_requires_prompt() {
        use crossterm::event::KeyCode;

        let running = [item("running", None)];
        let mut state = State::default();
        state.sync(&running);
        state.show_all = true;
        state.handle_key(KeyCode::Char('r'), &running, AgentControl::Inert, None);
        assert!(state.input.is_none());

        let terminal = [item("completed", Some("done"))];
        state.sync(&terminal);
        state.handle_key(KeyCode::Char('r'), &terminal, AgentControl::Inert, None);
        assert!(state.input.is_some());
        state.handle_key(KeyCode::Enter, &terminal, AgentControl::Inert, None);
        assert_eq!(state.error.as_deref(), Some("请输入非空消息"));
        state.handle_key(KeyCode::Char('p'), &terminal, AgentControl::Inert, None);
        assert_eq!(state.input.as_ref().unwrap().prompt, "p");
        state.handle_key(KeyCode::Enter, &terminal, AgentControl::Inert, None);
        assert!(
            state
                .notice
                .as_deref()
                .is_some_and(|notice| notice.contains("恢复请求已提交"))
        );
    }

    #[test]
    fn child_open_and_parent_shortcut_return_session_identities() {
        use crossterm::event::KeyCode;

        let child = item("running", None);
        let child_id = child.child_session_id.clone().unwrap();
        let items = [child];
        let mut state = State::default();
        state.sync(&items);
        let route = state.handle_key(KeyCode::Enter, &items, AgentControl::Inert, None);
        assert_eq!(route.selection(), Some(child_id));
        let parent = SessionId::generate();
        let route = state.handle_key(KeyCode::Esc, &[], AgentControl::Inert, Some(&parent));
        assert_eq!(route.selection(), Some(parent));
    }

    #[test]
    fn help_lists_lifecycle_controls_and_narrow_text_stays_explicit() {
        let state = State::default();
        let running = help_text(&state, false, true);
        assert!(running.contains("s 引导"));
        assert!(running.contains("x 取消"));
        assert!(running.contains("Enter child"));
        let terminal = help_text(&state, false, false);
        assert!(terminal.contains("r 恢复"));
        assert!(terminal.contains("p parent"));
    }

    #[test]
    fn narrow_agents_drawer_keeps_generated_rows_and_controls_reachable() {
        let mut projection = SessionProjection::new();
        projection.subagents = vec![item("running", Some("working"))];
        let children = [projection.subagents[0].clone()];
        let mut panel = RightPanel::default();
        panel.open_agents(true);
        panel.set_mobile_area(Some(Rect::new(0, 0, 80, 24)));
        panel.area.set(Some(Rect::new(0, 0, 80, 24)));
        panel.sync_agents(&children);
        let model = FrameModel {
            suppress_cursor: false,
            dialog_stack: &[],
            workspace: std::path::Path::new("/tmp"),
            sessions: &[],
            index: 0,
            sidebar: &crate::view::SidebarState::default(),
            right_panel: Some(&panel),
            mobile_drawer: crate::view::MobileDrawer::Right,
            drawer_progress: 1.0,
            projection: Some(&projection),
            pending: &[],
            input: "",
            status: "",
            notice: None,
            paste_preview: None,
            passport_dialog: None,
            provider_dialog: None,
            add_provider_dialog: None,
            theme_dialog: None,
            connect_dialog: None,
            context_dialog: None,
            settings_dialog: None,
            harness_dialog: None,
            permission_dialog: None,
            tool_dialog: None,
            tool_detail_dialog: None,
            slash_hits: &[],
            slash_selected: 0,
            mentions: None,
            search: None,
            hide_tools: false,
            message_roles: true,
            scroll: 0,
            permission_mode: blora_policy::PermissionMode::Ask,
            model: "",
            provider: "",
            mode_menu: None,
            project_picker: None,
            folder_picker: None,
            question_dialog: None,
            session_picker: None,
            git_dialog: None,
            git_status: None,
            user_label: "you",
            running: true,
            tick: 0,
            pointer: None,
            text_selection: None,
        };
        let mut hits = Vec::new();
        let theme = crate::theme::Theme::current();
        let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
        terminal
            .draw(|frame| {
                panel.render_agents(frame, Rect::new(0, 2, 80, 20), &model, &mut hits, &theme)
            })
            .unwrap();
        let screen = terminal.backend().buffer();
        let text = screen
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect::<String>();
        assert!(text.contains("current") || text.contains("running"));
        assert!(text.contains("total"));
        assert!(
            hits.iter()
                .any(|(_, action)| matches!(action, Action::Agent(0)))
        );
        assert!(text.contains("s ") || text.contains("Steer"));
    }

    #[test]
    fn agent_escape_returns_to_info_without_touching_quit_guard() {
        let mut panel = RightPanel::default();
        panel.active = Tab::Agents;
        panel.focused = true;
        panel.files.editor = Some(crate::right_panel::editor::Editor::from_daemon(
            std::path::Path::new("agent-test.rs"),
            "saved".to_owned(),
        ));
        if let Some(editor) = panel.files.editor.as_mut() {
            editor.insert("!");
        }
        assert!(!panel.guard_file_leave());
        panel.active = Tab::Agents;
        panel.agents_key_route(
            crossterm::event::KeyCode::Esc,
            &[],
            AgentControl::Inert,
            None,
        );
        assert_eq!(panel.active, Tab::Info);
        assert!(panel.files.any_dirty());
    }
}
