// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Authenticated controls for daemon-owned subagents.

use super::{
    AgentActivityPage, AgentInboxPage, AgentListEntry, AgentListResponse, DaemonClient,
    DaemonClientError, TeamBoard, encode_query_component,
};
use serde::Deserialize;

fn parse_agent_response(
    message_id: i64,
    response: &str,
) -> Result<(String, &str), DaemonClientError> {
    let response = response.trim_start_matches(char::is_whitespace);
    let has_explicit_key =
        response == "--key" || response.starts_with("--key ") || response.starts_with("--key\t");
    let (response_key, message) = if has_explicit_key {
        let response = response
            .strip_prefix("--key")
            .unwrap_or_default()
            .trim_start_matches(char::is_whitespace);
        let mut parts = response.splitn(2, char::is_whitespace);
        let key = parts
            .next()
            .ok_or_else(|| DaemonClientError::Decode("usage: --key <key> <text>".to_owned()))?;
        let message = parts
            .next()
            .ok_or_else(|| DaemonClientError::Decode("usage: --key <key> <text>".to_owned()))?
            .trim_start_matches(char::is_whitespace);
        (key.to_owned(), message)
    } else {
        (format!("tui-response-{message_id}"), response)
    };
    if response_key.trim().is_empty() || message.trim().is_empty() {
        return Err(DaemonClientError::Decode(
            "response key and message must not be empty".to_owned(),
        ));
    }
    Ok((response_key, message))
}

#[derive(Debug, Clone, Deserialize)]
pub struct AgentMutationResponse {
    pub agent_id: String,
    #[serde(default)]
    pub queued: bool,
    #[serde(default)]
    pub resumed: bool,
    #[serde(default)]
    pub message_id: Option<String>,
    #[serde(default)]
    pub run_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AgentCancelResponse {
    pub agent_id: String,
    pub outcome: AgentCancelOutcome,
    #[serde(default)]
    pub owner_online: Option<bool>,
}

impl AgentCancelResponse {
    #[must_use]
    pub fn cancel_requested(&self) -> bool {
        self.outcome.cancel_requested
    }

    #[must_use]
    pub fn terminal(&self) -> bool {
        self.outcome.status == "already_terminal"
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct AgentCancelOutcome {
    pub status: String,
    pub cancel_requested: bool,
}

fn format_team_board_task(task: super::TeamBoardTask) -> String {
    let can_cancel = matches!(
        task.status.as_str(),
        "backlog" | "ready" | "in_progress" | "review" | "blocked" | "interrupted"
    );
    let can_retry = matches!(task.status.as_str(), "failed" | "interrupted" | "cancelled")
        && task.attempt < task.max_attempts;
    let mut actions = Vec::new();
    if can_cancel {
        actions.push("cancel");
    }
    if can_retry {
        actions.push("retry");
    }
    let action_hint = if actions.is_empty() {
        "无可用操作".to_owned()
    } else {
        format!("可用: {}", actions.join("/"))
    };
    format!(
        "{} [{}] {} · {}/{} · {action_hint}",
        task.id, task.status, task.title, task.attempt, task.max_attempts
    )
}

impl DaemonClient {
    pub fn team_board_command(
        &self,
        session_id: &str,
        args: &str,
    ) -> Result<String, DaemonClientError> {
        let mut parts = args.split_whitespace();
        let first = parts.next();
        if first.is_none() || first == Some("list") {
            let teams: serde_json::Value = self.get_json(&format!(
                "/api/sessions/{}/teams",
                encode_query_component(session_id)
            ))?;
            let teams = teams["teams"].as_array().cloned().unwrap_or_default();
            if teams.is_empty() {
                return Ok("当前会话没有团队".to_owned());
            }
            let mut output = Vec::new();
            for team in teams {
                let team_id = team["id"].as_str().unwrap_or_default();
                let name = team["name"].as_str().unwrap_or("团队");
                let board = self.team_board(team_id)?;
                output.push(format!("团队 {name} ({team_id})"));
                if board.tasks.is_empty() {
                    output.push("  暂无任务".to_owned());
                } else {
                    output.extend(board.tasks.into_iter().map(format_team_board_task));
                }
            }
            return Ok(output.join("\n"));
        }

        let team_id = first.unwrap_or_default();
        let action = parts.next().unwrap_or("list");
        match action {
            "list" => {
                let board = self.team_board(team_id)?;
                Ok(board.tasks.into_iter().map(format_team_board_task).collect::<Vec<_>>().join("\n"))
            }
            "move" => {
                let task_id = parts.next().ok_or_else(|| DaemonClientError::Decode("usage: team-board <team-id> move <task-id> <column-id>".to_owned()))?;
                let column_id = parts.next().ok_or_else(|| DaemonClientError::Decode("usage: team-board <team-id> move <task-id> <column-id>".to_owned()))?;
                self.move_team_task(team_id, task_id, column_id)?;
                Ok(format!("已移动任务 {task_id} 到 {column_id}"))
            }
            "cancel" => {
                let task_id = parts.next().ok_or_else(|| DaemonClientError::Decode("usage: team-board <team-id> cancel <task-id>".to_owned()))?;
                let result = self.cancel_team_task(team_id, task_id)?;
                Ok(if result["cancelled"] == true { format!("已取消任务 {task_id}") } else { format!("任务 {task_id} 已终止") })
            }
            "retry" => {
                let task_id = parts.next().ok_or_else(|| DaemonClientError::Decode("usage: team-board <team-id> retry <task-id>".to_owned()))?;
                let result = self.retry_team_task(team_id, task_id)?;
                Ok(if result["queued"] == true { format!("已将任务 {task_id} 放回队列") } else { format!("任务 {task_id} 当前不可重试") })
            }
            _ => Err(DaemonClientError::Decode("usage: team-board [list | <team-id> [move <task-id> <column-id> | cancel <task-id> | retry <task-id>]]".to_owned())),
        }
    }

    pub fn agent_inbox_command(
        &self,
        session_id: &str,
        args: &str,
    ) -> Result<String, DaemonClientError> {
        let agent_id = args.split_whitespace().next().unwrap_or_default();
        let remainder = args
            .trim_start_matches(char::is_whitespace)
            .strip_prefix(agent_id)
            .unwrap_or_default()
            .trim_start_matches(char::is_whitespace);
        let (action, action_remainder) = remainder
            .split_once(char::is_whitespace)
            .map_or((remainder, ""), |(action, rest)| (action, rest));
        let action = if action.is_empty() { "list" } else { action };
        if agent_id.is_empty() {
            return Err(DaemonClientError::Decode("usage: agent-inbox <agent-id> [list [status] | read <message-id> | respond <message-id> [--key <key>] <text>]".to_owned()));
        }
        let agents = self.list_agent_details(session_id)?;
        if !agents.iter().any(|agent| agent.agent_id == agent_id) {
            return Err(DaemonClientError::Decode(
                "Agent is not in the active session roster".to_owned(),
            ));
        }
        match action {
            "list" => {
                let status = (!action_remainder.is_empty()).then_some(action_remainder);
                let page = self.agent_inbox(agent_id, 0, 50, status)?;
                if page.messages.is_empty() {
                    return Ok("暂无 Agent 消息".to_owned());
                }
                Ok(page.messages.into_iter().map(|message| {
                    format!("#{} [{}] {}", message.id, message.status, message.text.unwrap_or_else(|| "(无正文)".to_owned()))
                }).collect::<Vec<_>>().join("\n"))
            }
            "read" => {
                let id = action_remainder.split_whitespace().next().and_then(|value| value.parse::<i64>().ok()).ok_or_else(|| DaemonClientError::Decode("usage: agent-inbox <agent-id> read <message-id>".to_owned()))?;
                self.mark_agent_message_read(agent_id, id)?;
                Ok(format!("已标记消息 #{id} 已读"))
            }
            "respond" => {
                let mut response_parts = action_remainder.splitn(2, char::is_whitespace);
                let id = response_parts.next().and_then(|value| value.parse::<i64>().ok()).ok_or_else(|| DaemonClientError::Decode("usage: agent-inbox <agent-id> respond <message-id> <text>".to_owned()))?;
                let response = response_parts.next().ok_or_else(|| DaemonClientError::Decode("usage: agent-inbox <agent-id> respond <message-id> [--key <key>] <text>".to_owned()))?;
                let (response_key, message) = parse_agent_response(id, response)?;
                self.respond_to_agent_message(agent_id, id, &response_key, Some(message), None)?;
                Ok(format!("已回复消息 #{id}"))
            }
            _ => Err(DaemonClientError::Decode("usage: agent-inbox <agent-id> [list [status] | read <message-id> | respond <message-id> <text>]".to_owned())),
        }
    }

    pub fn agent_inbox(
        &self,
        agent_id: &str,
        after: i64,
        limit: usize,
        status: Option<&str>,
    ) -> Result<AgentInboxPage, DaemonClientError> {
        let mut query = format!("after={}&limit={}", after.max(0), limit.clamp(1, 100));
        if let Some(status) = status {
            query.push_str(&format!("&status={}", encode_query_component(status)));
        }
        self.get_json(&format!(
            "/api/agents/{}/messages?{query}",
            encode_query_component(agent_id)
        ))
    }

    pub fn send_agent_message(
        &self,
        agent_id: &str,
        sender_session_id: &str,
        message_id: &str,
        message: &str,
        delivery: &str,
    ) -> Result<serde_json::Value, DaemonClientError> {
        self.post_json(
            &format!("/api/agents/{}/messages", encode_query_component(agent_id)),
            &serde_json::json!({
                "sender_session_id": sender_session_id, "message_id": message_id,
                "message": message, "delivery": delivery,
            }),
        )
    }

    pub fn mark_agent_message_read(
        &self,
        agent_id: &str,
        message_id: i64,
    ) -> Result<serde_json::Value, DaemonClientError> {
        self.post_json(
            &format!(
                "/api/agents/{}/{message_id}/read",
                encode_query_component(agent_id)
            ),
            &serde_json::json!({}),
        )
    }

    pub fn respond_to_agent_message(
        &self,
        agent_id: &str,
        message_id: i64,
        response_key: &str,
        message: Option<&str>,
        reason: Option<&str>,
    ) -> Result<serde_json::Value, DaemonClientError> {
        self.post_json(
            &format!("/api/agents/{}/{message_id}/respond", encode_query_component(agent_id)),
            &serde_json::json!({"response_key": response_key, "message": message, "reason": reason}),
        )
    }

    pub fn team_board(&self, team_id: &str) -> Result<TeamBoard, DaemonClientError> {
        self.get_json(&format!(
            "/api/teams/{}/board",
            encode_query_component(team_id)
        ))
    }

    pub fn move_team_task(
        &self,
        team_id: &str,
        task_id: &str,
        column_id: &str,
    ) -> Result<serde_json::Value, DaemonClientError> {
        self.post_json(
            &format!(
                "/api/teams/{}/tasks/{}/move",
                encode_query_component(team_id),
                encode_query_component(task_id)
            ),
            &serde_json::json!({"column_id": column_id}),
        )
    }

    pub fn cancel_team_task(
        &self,
        team_id: &str,
        task_id: &str,
    ) -> Result<serde_json::Value, DaemonClientError> {
        self.post_json(
            &format!(
                "/api/teams/{}/tasks/{}/cancel",
                encode_query_component(team_id),
                encode_query_component(task_id)
            ),
            &serde_json::json!({}),
        )
    }

    pub fn retry_team_task(
        &self,
        team_id: &str,
        task_id: &str,
    ) -> Result<serde_json::Value, DaemonClientError> {
        self.post_json(
            &format!(
                "/api/teams/{}/tasks/{}/retry",
                encode_query_component(team_id),
                encode_query_component(task_id)
            ),
            &serde_json::json!({}),
        )
    }

    pub fn agent_activity(
        &self,
        session_id: &str,
        after: Option<&super::AgentActivityCursor>,
        limit: usize,
    ) -> Result<AgentActivityPage, DaemonClientError> {
        let mut query = format!("limit={}", limit.clamp(1, 100));
        if let Some(cursor) = after {
            query.push_str(&format!(
                "&after_session_id={}&after_sequence={}&after_timestamp={}",
                encode_query_component(&cursor.session_id),
                cursor.sequence,
                encode_query_component(&cursor.timestamp),
            ));
        }
        self.get_json(&format!(
            "/api/sessions/{}/agent-activity?{query}",
            encode_query_component(session_id)
        ))
    }

    pub fn list_agent_details(
        &self,
        session_id: &str,
    ) -> Result<Vec<AgentListEntry>, DaemonClientError> {
        let response: AgentListResponse = self.get_json(&format!(
            "/api/sessions/{}/agents",
            encode_query_component(session_id)
        ))?;
        Ok(response.agents)
    }

    pub fn steer_agent(
        &self,
        agent_id: &str,
        message: &str,
    ) -> Result<AgentMutationResponse, DaemonClientError> {
        self.post_json(
            &format!("/api/agents/{}/steer", encode_query_component(agent_id)),
            &serde_json::json!({"message":message}),
        )
    }

    pub fn cancel_agent(&self, agent_id: &str) -> Result<AgentCancelResponse, DaemonClientError> {
        self.post_json(
            &format!("/api/agents/{}/cancel", encode_query_component(agent_id)),
            &serde_json::json!({}),
        )
    }

    pub fn resume_agent(
        &self,
        agent_id: &str,
        prompt: &str,
    ) -> Result<AgentMutationResponse, DaemonClientError> {
        self.resume_agent_with_permission(agent_id, prompt, false)
    }

    pub fn resume_agent_with_permission(
        &self,
        agent_id: &str,
        prompt: &str,
        auto_approve: bool,
    ) -> Result<AgentMutationResponse, DaemonClientError> {
        self.post_json(
            &format!("/api/agents/{}/resume", encode_query_component(agent_id)),
            &serde_json::json!({
                "prompt": prompt,
                "auto_approve": auto_approve,
                "confirmed": auto_approve,
            }),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon_client::AgentActivityCursor;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    #[test]
    fn agent_response_parser_keeps_default_body_and_supports_explicit_retry_key() {
        let (key, message) = parse_agent_response(7, "first  second").unwrap();
        assert_eq!(key, "tui-response-7");
        assert_eq!(message, "first  second");

        let (key, message) = parse_agent_response(7, "--key retry-2 revised response").unwrap();
        assert_eq!(key, "retry-2");
        assert_eq!(message, "revised response");
        assert!(parse_agent_response(7, "--key retry-2   ").is_err());
    }

    #[test]
    fn activity_request_encodes_composite_cursor_and_decodes_page() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for request_index in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut chunk = [0_u8; 1024];
                while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                    let count = stream.read(&mut chunk).unwrap();
                    assert_ne!(count, 0, "request closed before its headers completed");
                    request.extend_from_slice(&chunk[..count]);
                }
                let request = String::from_utf8_lossy(&request);
                let body = if request_index == 0 {
                    assert!(request.starts_with("GET /health "));
                    r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","instance_id":null,"capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#
                } else {
                    assert!(request.contains("after_session_id=ses_parent"));
                    assert!(request.contains("after_sequence=8"));
                    r#"{"items":[{"session_id":"ses_parent","sequence":9,"timestamp":"2026-12-15T00:00:00Z","type":"subagent.spawned","summary":"Agent spawned","actor":"system"}],"next_after":null,"has_more":false}"#
                };
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
            }
        });
        let client = DaemonClient::connect(address).unwrap();
        let page = client
            .agent_activity(
                "ses_parent",
                Some(&AgentActivityCursor {
                    session_id: "ses_parent".into(),
                    sequence: 8,
                    timestamp: "2026-12-14T23:59:00Z".into(),
                }),
                20,
            )
            .unwrap();
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].sequence, 9);
        server.join().unwrap();
    }

    #[test]
    fn team_board_decodes_columns_and_task_dispatch_fields() {
        let board: TeamBoard = serde_json::from_value(serde_json::json!({
            "columns": [{"id":"ready","name":"Ready","position":0,"wip_limit":null}],
            "tasks": [{"id":"task-1","column_id":"ready","title":"Review","status":"ready","priority":1,"assignee":null,"attempt":2,"max_attempts":4}]
        })).unwrap();
        assert_eq!(board.columns[0].id, "ready");
        assert_eq!(board.tasks[0].title, "Review");
        assert_eq!(board.tasks[0].attempt, 2);
        assert_eq!(board.tasks[0].max_attempts, 4);
        let legacy: TeamBoard = serde_json::from_value(serde_json::json!({
            "columns": [],
            "tasks": [{"id":"task-legacy","title":"Legacy","status":"ready","priority":0}]
        }))
        .unwrap();
        assert_eq!(legacy.tasks[0].max_attempts, 3);
    }

    #[test]
    fn team_board_task_action_hints_match_persisted_status_rules() {
        let task = |status: &str, attempt, max_attempts| super::super::TeamBoardTask {
            id: "task".to_owned(),
            column_id: None,
            title: "Example".to_owned(),
            status: status.to_owned(),
            priority: 0,
            assignee: None,
            attempt,
            max_attempts,
        };
        assert!(format_team_board_task(task("interrupted", 1, 3)).contains("cancel/retry"));
        assert!(format_team_board_task(task("cancelled", 1, 3)).contains("retry"));
        assert!(!format_team_board_task(task("cancelled", 1, 3)).contains("cancel/retry"));
        assert!(format_team_board_task(task("failed", 3, 3)).contains("无可用操作"));
        assert!(format_team_board_task(task("in_progress", 1, 3)).contains("可用: cancel"));
        assert!(format_team_board_task(task("done", 1, 3)).contains("无可用操作"));
    }

    #[test]
    fn team_board_command_lists_only_teams_visible_to_the_current_session() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for request_index in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut chunk = [0_u8; 1024];
                loop {
                    let count = stream.read(&mut chunk).unwrap();
                    assert_ne!(count, 0, "request closed before completion");
                    request.extend_from_slice(&chunk[..count]);
                    let Some(header_end) = request
                        .windows(4)
                        .position(|window| window == b"\r\n\r\n")
                        .map(|index| index + 4)
                    else {
                        continue;
                    };
                    let headers = String::from_utf8_lossy(&request[..header_end]);
                    let length = headers
                        .lines()
                        .find_map(|line| line.strip_prefix("Content-Length: "))
                        .and_then(|value| value.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    if request.len() >= header_end + length {
                        break;
                    }
                }
                let text = String::from_utf8_lossy(&request);
                let body = match request_index {
                    0 => {
                        assert!(text.starts_with("GET /health "));
                        r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","instance_id":null,"capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#
                    }
                    1 => {
                        assert!(text.contains("/api/sessions/ses_owner/teams"));
                        r#"{"teams":[{"id":"team_a","name":"Research"}]}"#
                    }
                    _ => {
                        assert!(text.contains("/api/teams/team_a/board"));
                        r#"{"columns":[],"tasks":[{"id":"task_1","title":"Inspect","status":"ready","priority":0,"attempt":1,"max_attempts":3}]}"#
                    }
                };
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let client = DaemonClient::connect(address).unwrap();
        let output = client.team_board_command("ses_owner", "").unwrap();
        assert!(output.contains("Research (team_a)"));
        assert!(output.contains("task_1 [ready] Inspect · 1/3"));
        server.join().unwrap();
    }

    #[test]
    fn team_board_command_sends_move_cancel_and_retry_requests() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for request_index in 0..4 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut chunk = [0_u8; 1024];
                loop {
                    let count = stream.read(&mut chunk).unwrap();
                    assert_ne!(count, 0, "request closed before completion");
                    request.extend_from_slice(&chunk[..count]);
                    let Some(header_end) = request
                        .windows(4)
                        .position(|window| window == b"\r\n\r\n")
                        .map(|index| index + 4)
                    else {
                        continue;
                    };
                    let headers = String::from_utf8_lossy(&request[..header_end]);
                    let length = headers
                        .lines()
                        .find_map(|line| line.strip_prefix("Content-Length: "))
                        .and_then(|value| value.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    if request.len() >= header_end + length {
                        break;
                    }
                }
                let text = String::from_utf8_lossy(&request);
                let body = match request_index {
                    0 => {
                        assert!(text.starts_with("GET /health "));
                        r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","instance_id":null,"capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#
                    }
                    1 => {
                        assert!(text.starts_with("POST /api/teams/team_a/tasks/task_1/move "));
                        assert!(text.ends_with("{\"column_id\":\"doing\"}"));
                        r#"{"moved":true}"#
                    }
                    2 => {
                        assert!(text.starts_with("POST /api/teams/team_a/tasks/task_1/cancel "));
                        assert!(text.ends_with("{}"));
                        r#"{"cancelled":true}"#
                    }
                    _ => {
                        assert!(text.starts_with("POST /api/teams/team_a/tasks/task_1/retry "));
                        assert!(text.ends_with("{}"));
                        r#"{"queued":false}"#
                    }
                };
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let client = DaemonClient::connect(address).unwrap();
        assert!(
            client
                .team_board_command("ses_owner", "team_a move task_1 doing")
                .unwrap()
                .contains("doing")
        );
        assert!(
            client
                .team_board_command("ses_owner", "team_a cancel task_1")
                .unwrap()
                .contains("已取消")
        );
        assert!(
            client
                .team_board_command("ses_owner", "team_a retry task_1")
                .unwrap()
                .contains("不可重试")
        );
        server.join().unwrap();
    }

    #[test]
    fn agent_inbox_respond_preserves_message_text_and_uses_idempotency_key() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for request_index in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut chunk = [0_u8; 2048];
                loop {
                    let count = stream.read(&mut chunk).unwrap();
                    assert_ne!(count, 0, "request closed before completion");
                    request.extend_from_slice(&chunk[..count]);
                    let Some(header_end) = request
                        .windows(4)
                        .position(|window| window == b"\r\n\r\n")
                        .map(|index| index + 4)
                    else {
                        continue;
                    };
                    let headers = String::from_utf8_lossy(&request[..header_end]);
                    let content_length = headers
                        .lines()
                        .find_map(|line| line.strip_prefix("Content-Length: "))
                        .and_then(|value| value.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    if request.len() >= header_end + content_length {
                        break;
                    }
                }
                let text = String::from_utf8_lossy(&request);
                let response = match request_index {
                    0 => {
                        assert!(text.starts_with("GET /health "));
                        r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","instance_id":null,"capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#
                    }
                    1 => {
                        r#"{"agents":[{"agent_id":"agt_worker","parent_session_id":"ses_parent","child_session_id":"ses_child","role":"worker","status":"running","summary":null,"depth":1,"duration_ms":10,"input_tokens":0,"output_tokens":0,"turns":1,"progress":null,"cancel_requested":false,"owner_online":true}]}"#
                    }
                    _ => {
                        assert!(text.starts_with("POST /api/agents/agt_worker/1/respond "));
                        let body = text.split("\r\n\r\n").nth(1).unwrap_or_default();
                        let value: serde_json::Value = serde_json::from_str(body).unwrap();
                        assert_eq!(value["message"], "first  second");
                        assert_eq!(value["response_key"], "tui-response-1");
                        r#"{"status":"responded"}"#
                    }
                };
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
            }
        });
        let client = DaemonClient::connect(address).unwrap();
        let result = client
            .agent_inbox_command("ses_parent", "agt_worker respond 1 first  second")
            .unwrap();
        assert_eq!(result, "已回复消息 #1");
        server.join().unwrap();
    }
}
