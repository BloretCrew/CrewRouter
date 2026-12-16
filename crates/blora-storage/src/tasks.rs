// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_types::{AgentId, RunId, SessionId, TaskId, TaskStatus};
use chrono::{DateTime, Utc};

/// Result of atomically reserving a running-agent slot.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AgentAdmission {
    Admitted,
    ParentCapacity,
    GlobalCapacity,
    WorkspaceBusy,
    NotTerminal,
}

/// Persistent cancel-request outcome. This records a request, not confirmed stop.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AgentCancelRequest {
    Requested,
    AlreadyRequested,
    AlreadyTerminal,
    NotFound,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentFollowUpTask {
    pub id: TaskId,
    pub owner_session_id: SessionId,
    pub agent_id: AgentId,
    pub child_session_id: SessionId,
    pub run_id: RunId,
    pub request_key: String,
    pub input_hash: String,
    pub status: String,
    pub error: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FollowUpReservation {
    Created(AgentFollowUpTask),
    Existing(AgentFollowUpTask),
    InputConflict,
    AgentNotTerminal,
}

impl AgentAdmission {
    #[must_use]
    pub fn is_admitted(self) -> bool {
        self == Self::Admitted
    }
}

#[derive(Clone, Debug)]
pub struct CreateTask {
    pub session_id: SessionId,
    pub title: String,
    pub prompt: String,
    pub delay_until: Option<DateTime<Utc>>,
    pub max_attempts: u32,
    pub auto_approve: bool,
    pub cron: Option<String>,
}

#[derive(Clone, Debug)]
pub struct WorkspaceRecord {
    pub path: String,
    pub last_session_id: Option<SessionId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Debug)]
pub struct TaskRecord {
    pub id: TaskId,
    pub session_id: SessionId,
    pub title: String,
    pub prompt: String,
    pub status: TaskStatus,
    pub run_id: Option<RunId>,
    pub delay_until: Option<DateTime<Utc>>,
    pub attempt: u32,
    pub max_attempts: u32,
    pub auto_approve: bool,
    pub cron: Option<String>,
    pub error: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Debug)]
pub struct AgentRecord {
    pub id: AgentId,
    pub parent_session_id: SessionId,
    pub child_session_id: SessionId,
    pub role: String,
    pub depth: u32,
    pub status: String,
    pub budget_turns: u32,
    pub workspace_read_only: bool,
    pub summary: Option<String>,
    pub summary_delivered: bool,
    pub owner_pid: Option<u32>,
    pub cancel_requested: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}
