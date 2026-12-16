// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Local SQLite persistence. The event table is the source of truth.

mod approvals;
mod memory;
mod onboarding;
mod preferences;
mod search;
mod sqlite;
mod store;
mod tasks;
mod usage_activity;
mod users;
mod workflows;

pub use approvals::ApprovalRecord;
pub use memory::InMemoryStore;
pub use preferences::{ShadowEvaluationRecord, ShadowEvaluationSummary, WorkspaceDefault};
pub use search::{SearchMatch, SearchPage};
pub use sqlite::AgentMessageMetrics;
pub use sqlite::InboxItem;
pub use sqlite::{
    AgentRunDurationMetrics, ArtifactRecord, CreateSession, GoalRecord, MemoryRecord,
    RunRequestRecord, SessionSpan, SessionSummary, SqliteStore, TeamAttachmentRecord,
    TeamColumnRecord, TeamLinkRecord, TeamRecord, TeamTaskRecord, UsageActivity, UsageSample,
    UsageTotals, WorkflowRecord, WorkflowRunRecord,
};
pub use store::RuntimeStore;
pub use tasks::{
    AgentAdmission, AgentCancelRequest, AgentFollowUpTask, AgentRecord, CreateTask,
    FollowUpReservation, TaskRecord, WorkspaceRecord,
};
pub use users::UserRecord;
