// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_types::{AgentId, ArtifactId, Mode, SessionId, SessionStatus};
use chrono::{DateTime, NaiveDate, Utc};

#[derive(Clone, Debug)]
pub struct CreateSession {
    pub title: Option<String>,
    pub workspace_path: String,
    pub mode: Mode,
    pub parent_session_id: Option<SessionId>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunRequestRecord {
    pub session_id: SessionId,
    pub request_id: String,
    pub prompt_hash: String,
    pub run_id: Option<String>,
    pub status: String,
    pub accepted_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

pub struct MemoryRecord {
    pub workspace_path: String,
    pub key: String,
    pub value: String,
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Debug)]
pub struct ArtifactRecord {
    pub id: ArtifactId,
    pub session_id: SessionId,
    pub kind: String,
    pub path: Option<String>,
    pub content: Option<String>,
    pub title: Option<String>,
    pub mime: Option<String>,
    pub size: Option<u64>,
    pub sha256: Option<String>,
    pub updated_at: DateTime<Utc>,
    pub deleted_at: Option<DateTime<Utc>>,
    pub version: u32,
    pub metadata: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, Debug)]
pub struct GoalRecord {
    pub id: blora_types::GoalId,
    pub session_id: SessionId,
    pub parent_goal_id: Option<blora_types::GoalId>,
    pub title: String,
    pub description: Option<String>,
    pub status: String,
    pub priority: i64,
    pub progress: i64,
    pub due_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Debug)]
pub struct TeamRecord {
    pub id: blora_types::TeamId,
    pub owner_session_id: Option<SessionId>,
    pub workspace_path: String,
    pub name: String,
    pub description: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Debug)]
pub struct TeamTaskRecord {
    pub dispatch_agent_id: Option<AgentId>,
    pub attempt: u32,
    pub max_attempts: u32,
    pub id: blora_types::TeamTaskId,
    pub team_id: blora_types::TeamId,
    pub column_id: Option<String>,
    pub title: String,
    pub description: Option<String>,
    pub status: String,
    pub priority: i64,
    pub assignee_agent_id: Option<AgentId>,
    pub depends_on_json: Option<String>,
    pub blocked_reason: Option<String>,
    pub review_state: Option<String>,
    pub heartbeat_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub completed_at: Option<DateTime<Utc>>,
}

#[derive(Clone, Debug)]
pub struct WorkflowRecord {
    pub id: blora_types::WorkflowId,
    pub session_id: SessionId,
    pub name: String,
    pub definition_json: String,
    pub status: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Debug)]
pub struct WorkflowRunRecord {
    pub id: blora_types::WorkflowRunId,
    pub workflow_id: blora_types::WorkflowId,
    pub status: String,
    pub current_step: i64,
    pub state_json: String,
    pub started_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
}

#[derive(Clone, Debug)]
pub struct TeamColumnRecord {
    pub id: String,
    pub team_id: blora_types::TeamId,
    pub name: String,
    pub position: i64,
    pub wip_limit: Option<i64>,
}

#[derive(Clone, Debug)]
pub struct TeamAttachmentRecord {
    pub id: String,
    pub name: String,
    pub mime: String,
    pub size: i64,
    pub sha256: String,
    pub path: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, Debug)]
pub struct TeamLinkRecord {
    pub id: String,
    pub kind: String,
    pub target: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Default)]
pub struct UsageTotals {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UsageSample {
    pub day: NaiveDate,
    pub model: String,
    pub session_id: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionSpan {
    pub id: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct UsageActivity {
    pub samples: Vec<UsageSample>,
    pub sessions: Vec<SessionSpan>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct AgentMessageMetrics {
    pub queued: u64,
    pub delivered: u64,
    pub pending: u64,
    pub failed: u64,
    pub delivery_latency_total_ms: u64,
    pub delivery_latency_samples: u64,
    pub delivery_retries: u64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct AgentRunDurationMetrics {
    pub duration_total_ms: u64,
    pub duration_samples: u64,
}

#[derive(Clone, Debug)]
pub struct SessionSummary {
    pub id: SessionId,
    #[doc(hidden)]
    pub parent_session_id: Option<SessionId>,
    pub title: Option<String>,
    pub workspace_path: String,
    pub mode: Mode,
    pub status: SessionStatus,
    pub updated_at: DateTime<Utc>,
    pub last_sequence: u64,
    pub latest_run_status: Option<String>,
}
