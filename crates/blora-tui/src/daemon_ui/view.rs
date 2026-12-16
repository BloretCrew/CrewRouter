// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Safe display formatting for daemon event and run status records.

use super::editor::{DaemonDocument, DaemonFilePreview};
pub(super) use super::presentation::run_request_notice;
use super::presentation::{InputState, PageState, input_text, input_title, page_title};
use super::sessions::ViewerSessionRow;
use super::state::show_transcript;
use super::usage_view::{UsageViewState, daemon_usage_lines};
use crate::daemon_client::SessionSnapshot;
use ratatui::layout::{Constraint, Direction, Layout};
use ratatui::style::{Color, Style};
use ratatui::text::Line;
use ratatui::widgets::{Block, Borders, List, ListItem, Paragraph};
use serde_json::Value;

pub(super) struct DaemonViewState<'a> {
    pub selected: usize,
    pub sessions: &'a [ViewerSessionRow],
    pub lease_open: bool,
    pub mode_picker: Option<usize>,
    pub session_mode: Option<&'a str>,
    pub usage_view: Option<&'a UsageViewState>,
    pub git_view: Option<&'a [String]>,
    pub git_sync_mode: u8,
    pub git_commit_mode: u8,
    pub file_document: Option<&'a DaemonDocument>,
    pub file_browser: bool,
    pub file_preview: Option<&'a DaemonFilePreview>,
    pub workspace_entries: &'a [String],
    pub workspace_selection: usize,
    pub transcript_lines: &'a [Line<'static>],
    pub search_mode: bool,
    pub input_mode: bool,
    pub creating_session: bool,
    pub checking_request: bool,
    pub pending_answer: bool,
    pub steer_mode: bool,
    pub search_query: &'a str,
    pub prompt: &'a str,
    pub message: &'a str,
}

pub(super) fn draw_page(frame: &mut ratatui::Frame<'_>, state: &DaemonViewState<'_>) {
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Min(5), Constraint::Length(3)])
        .split(frame.area());
    let show_transcript = show_transcript(
        state.lease_open,
        state.mode_picker.is_some(),
        state.usage_view.is_some(),
        state.git_view.is_some(),
        state.file_document.is_some(),
        state.file_browser,
    );
    let items = if show_transcript {
        Vec::new()
    } else if let Some(selected_mode) = state.mode_picker {
        crate::view::MODE_OPTIONS
            .iter()
            .enumerate()
            .map(|(index, option)| {
                let marker = if state.session_mode == Some(option.mode.as_str()) {
                    "●"
                } else {
                    "○"
                };
                ListItem::new(format!(
                    "{marker} {} · {}",
                    option.title, option.description
                ))
                .style(if index == selected_mode {
                    Style::default().fg(Color::Black).bg(Color::Cyan)
                } else {
                    Style::default()
                })
            })
            .collect::<Vec<_>>()
    } else if let Some((activity, page, range, scroll)) = state.usage_view {
        daemon_usage_lines(
            activity,
            *page,
            *range,
            chunks[0].width,
            chunks[0].height,
            *scroll,
        )
        .into_iter()
        .map(ListItem::new)
        .collect()
    } else if let Some(lines) = state.git_view {
        lines.iter().cloned().map(ListItem::new).collect()
    } else if let Some(document) = state.file_document {
        document
            .visible_lines(chunks[0].height.saturating_sub(2) as usize)
            .map(|(line, has_cursor)| {
                if has_cursor {
                    ListItem::new(format!("{line}  ◀"))
                } else {
                    ListItem::new(line)
                }
            })
            .collect()
    } else if state.file_browser {
        if let Some(preview) = state.file_preview {
            std::iter::once(ListItem::new(format!(
                "{}  [e 编辑 · Enter 返回]",
                preview.path
            )))
            .chain(preview.lines.iter().cloned().map(ListItem::new))
            .collect()
        } else {
            state
                .workspace_entries
                .iter()
                .enumerate()
                .map(|(index, entry)| {
                    ListItem::new(entry.clone()).style(if index == state.workspace_selection {
                        Style::default().fg(Color::Black).bg(Color::Cyan)
                    } else {
                        Style::default()
                    })
                })
                .collect()
        }
    } else {
        state
            .sessions
            .iter()
            .enumerate()
            .map(|(index, session)| {
                let title = session.title.as_deref().unwrap_or("(无标题)");
                let snippet = session.displayed_preview();
                let line = if snippet.is_empty() {
                    format!("{title}  {}  {}", session.displayed_status(), session.id)
                } else {
                    format!("{title}  {snippet}  {}", session.id)
                };
                ListItem::new(line).style(if index == state.selected {
                    Style::default().fg(Color::Black).bg(Color::Cyan)
                } else {
                    Style::default()
                })
            })
            .collect()
    };
    let selected_session_archived = state
        .sessions
        .get(state.selected)
        .is_some_and(|session| session.status.as_deref() == Some("archived"));
    let title = page_title(&PageState {
        mode_picker: state.mode_picker.is_some(),
        usage_view: state.usage_view.is_some(),
        file_document: state.file_document.is_some(),
        git_sync_mode: state.git_sync_mode,
        git_commit_mode: state.git_commit_mode,
        git_view: state.git_view.is_some(),
        file_browser: state.file_browser,
        session_attached: state.lease_open,
        search_mode: state.search_mode,
        selected_session_archived,
    });
    if show_transcript {
        let inner = Block::default()
            .title(title)
            .borders(Borders::ALL)
            .inner(chunks[0]);
        frame.render_widget(
            Block::default().title(title).borders(Borders::ALL),
            chunks[0],
        );
        crate::conversation::render_readonly_lines(
            frame,
            inner,
            state.transcript_lines,
            0,
            None,
            &crate::theme::Theme::current(),
        );
    } else {
        frame.render_widget(
            List::new(items).block(Block::default().title(title).borders(Borders::ALL)),
            chunks[0],
        );
    }
    let input_state = InputState {
        usage_page: state.usage_view.map(|(_, page, _, _)| *page),
        usage_range: state.usage_view.map_or(0, |(_, _, range, _)| *range),
        search_mode: state.search_mode,
        input_mode: state.input_mode,
        git_commit_mode: state.git_commit_mode,
        creating_session: state.creating_session,
        checking_request: state.checking_request,
        pending_answer: state.pending_answer,
        steer_mode: state.steer_mode,
    };
    frame.render_widget(
        Paragraph::new(input_text(
            &input_state,
            state.search_query,
            state.prompt,
            state.message,
        ))
        .block(Block::default().borders(Borders::ALL).title(input_title(
            state.usage_view.is_some(),
            state.search_mode,
            state.input_mode,
        ))),
        chunks[1],
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renderer_keeps_empty_session_page_drawable() {
        let backend = ratatui::backend::TestBackend::new(40, 12);
        let mut terminal = ratatui::Terminal::new(backend).unwrap();
        terminal
            .draw(|frame| {
                draw_page(
                    frame,
                    &DaemonViewState {
                        selected: 0,
                        sessions: &[],
                        lease_open: false,
                        mode_picker: None,
                        session_mode: None,
                        usage_view: None,
                        git_view: None,
                        git_sync_mode: 0,
                        git_commit_mode: 0,
                        file_document: None,
                        file_browser: false,
                        file_preview: None,
                        workspace_entries: &[],
                        workspace_selection: 0,
                        transcript_lines: &[],
                        search_mode: false,
                        input_mode: false,
                        creating_session: false,
                        checking_request: false,
                        pending_answer: false,
                        steer_mode: false,
                        search_query: "",
                        prompt: "",
                        message: "empty",
                    },
                );
            })
            .unwrap();
        let buffer = terminal.backend().buffer().clone();
        assert!(buffer.content().iter().any(|cell| cell.symbol() == "e"));
    }
}

pub(super) fn session_projection_lines(
    snapshot: &SessionSnapshot,
    width: usize,
) -> Vec<Line<'static>> {
    crate::session_snapshot_view::SessionDisplaySnapshot::from_daemon(snapshot)
        .transcript_ratatui_lines(width, &crate::theme::Theme::current())
}

pub(super) fn event_display_line(sequence: u64, event: &Value) -> String {
    let kind = event["type"].as_str().unwrap_or("event");
    if kind == "run.recovery.acknowledged" {
        return format!(
            "[{sequence}] 用户声明已检查 history={} tools={} workspace={} external_systems={}；request {} → {}（side_effects_verified={}；该声明不证明副作用安全）",
            event["payload"]["history_reviewed"]
                .as_bool()
                .unwrap_or(false),
            event["payload"]["tool_evidence_reviewed"]
                .as_bool()
                .unwrap_or(false),
            event["payload"]["workspace_reviewed"]
                .as_bool()
                .unwrap_or(false),
            event["payload"]["external_systems_reviewed"]
                .as_bool()
                .unwrap_or(false),
            event["payload"]["request_id"].as_str().unwrap_or("unknown"),
            event["payload"]["replacement_request_id"]
                .as_str()
                .unwrap_or("unknown"),
            event["payload"]["side_effects_verified"]
                .as_bool()
                .unwrap_or(false)
        );
    }
    let summary = event["payload"]["text"].as_str().unwrap_or("");
    if summary.is_empty() {
        format!("[{sequence}] {kind}")
    } else {
        format!("[{sequence}] {kind}: {summary}")
    }
}

pub(super) fn interrupted_run_notice(snapshot: &SessionSnapshot) -> Option<&'static str> {
    (snapshot.run_status.as_deref() == Some("interrupted")).then_some(
        "此 session 有 interrupted run；副作用结果未知且不会自动恢复。检查历史/工具详情及工作区后，再决定是否以新请求重新运行。",
    )
}
