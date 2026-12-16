// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Typed response payloads for daemon API operations.

use serde::Deserialize;
#[derive(Debug, Clone, Deserialize)]
pub struct Health {
    pub service: String,
    pub protocol_version: u64,
    pub status: String,
    pub instance_id: Option<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DaemonSessionSummary {
    pub id: String,
    #[serde(default)]
    pub parent_session_id: Option<String>,
    pub title: Option<String>,
    pub workspace_path: String,
    pub mode: String,
    pub status: String,
    pub updated_at: String,
    pub last_sequence: u64,
    #[serde(default)]
    pub run_status: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AgentListResponse {
    pub agents: Vec<AgentListEntry>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AgentListEntry {
    #[serde(alias = "id")]
    pub agent_id: String,
    pub parent_session_id: String,
    pub child_session_id: String,
    #[serde(default)]
    pub workspace_path: String,
    pub role: String,
    pub status: String,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub depth: u32,
    #[serde(default)]
    pub duration_ms: u64,
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    #[serde(default)]
    pub turns: u32,
    #[serde(default)]
    pub progress: Option<String>,
    #[serde(default)]
    pub cancel_requested: bool,
    #[serde(default)]
    pub owner_online: bool,
    #[serde(default)]
    pub team_dispatches: Vec<AgentTeamDispatchEntry>,
    #[serde(default)]
    pub available_operations: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
pub struct AgentTeamDispatchEntry {
    pub team_id: String,
    pub task_id: String,
    pub status: String,
    pub attempt: u32,
    pub max_attempts: u32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AgentActivityPage {
    #[serde(default)]
    pub items: Vec<AgentActivityEntry>,
    #[serde(default)]
    pub next_after: Option<AgentActivityCursor>,
    #[serde(default)]
    pub has_more: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AgentActivityEntry {
    pub session_id: String,
    pub sequence: u64,
    pub timestamp: String,
    #[serde(rename = "type")]
    pub event_type: String,
    pub summary: String,
    pub actor: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AgentActivityCursor {
    pub session_id: String,
    pub sequence: u64,
    pub timestamp: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TeamBoard {
    #[serde(default)]
    pub columns: Vec<TeamBoardColumn>,
    #[serde(default)]
    pub tasks: Vec<TeamBoardTask>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TeamBoardColumn {
    pub id: String,
    pub name: String,
    pub position: i64,
    pub wip_limit: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TeamBoardTask {
    pub id: String,
    pub column_id: Option<String>,
    pub title: String,
    pub status: String,
    pub priority: i64,
    pub assignee: Option<String>,
    #[serde(default)]
    pub attempt: u32,
    #[serde(default = "default_team_task_max_attempts")]
    pub max_attempts: u32,
}

fn default_team_task_max_attempts() -> u32 {
    3
}

#[derive(Debug, Clone, Deserialize)]
pub struct AgentInboxPage {
    #[serde(default)]
    pub messages: Vec<AgentInboxMessage>,
    pub next_after: Option<i64>,
    #[serde(default)]
    pub has_more: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AgentInboxMessage {
    pub id: i64,
    pub status: String,
    #[serde(default)]
    pub message_kind: Option<String>,
    #[serde(default)]
    pub correlation_id: Option<String>,
    #[serde(default)]
    pub sender_session_id: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SessionPreview {
    pub id: String,
    pub last_sequence: u64,
    pub preview: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SessionSearchPage {
    pub hits: Vec<blora_storage::SearchMatch>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RunReceipt {
    pub session_id: String,
    pub request_id: String,
    pub status: String,
    pub run_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RecoveryGuidance {
    pub outcome: String,
    pub automatic_replay: bool,
    pub checks: Vec<String>,
    pub next_step: String,
    #[serde(default)]
    pub recorded_tools: Vec<RecordedToolEvidence>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RecordedToolEvidence {
    pub sequence: u64,
    pub tool: Option<String>,
    pub event: String,
    pub verification_focus: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RunRequestStatus {
    pub session_id: String,
    pub request_id: String,
    pub run_id: Option<String>,
    pub status: String,
    #[serde(default)]
    pub recovery_replacement_request_id: Option<String>,
    #[serde(default)]
    pub recovery_guidance: Option<RecoveryGuidance>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TuiPreferences {
    pub reduce_motion: bool,
    pub message_roles: bool,
    pub onboarding_version: u32,
    #[serde(default)]
    pub workspace_provider: Option<String>,
    #[serde(default)]
    pub workspace_model: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub permission_shadow_evaluation: bool,
    #[serde(default)]
    pub(crate) permission_shadow_evaluations: Vec<PermissionShadowEvaluation>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PermissionShadowEvaluation {
    pub candidate_id: String,
    pub capability: String,
    pub shadow_verdict: String,
    pub human_verdict: Option<String>,
    pub provider: String,
    pub model: String,
    pub elapsed_ms: u64,
    pub policy_version: u32,
    pub created_at: String,
}

impl From<blora_storage::ShadowEvaluationSummary> for PermissionShadowEvaluation {
    fn from(record: blora_storage::ShadowEvaluationSummary) -> Self {
        Self {
            candidate_id: record.candidate_id,
            capability: record.capability,
            shadow_verdict: record.shadow_verdict,
            human_verdict: record.human_verdict,
            provider: record.provider,
            model: record.model,
            elapsed_ms: record.elapsed_ms,
            policy_version: record.policy_version,
            created_at: record.created_at,
        }
    }
}

impl TuiPreferences {
    /// Remembered provider/model for the requested workspace, when both are set.
    #[must_use]
    pub fn workspace_default(&self) -> Option<(String, String)> {
        let provider = self.workspace_provider.as_deref()?.trim();
        let model = self.workspace_model.as_deref()?.trim();
        (!provider.is_empty() && !model.is_empty()).then(|| (provider.to_owned(), model.to_owned()))
    }
}

#[derive(Debug, Clone)]
pub struct DaemonUsageActivity {
    pub samples: Vec<blora_storage::UsageSample>,
    pub sessions: Vec<blora_storage::SessionSpan>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DaemonUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
}

/// Runtime work reported by the daemon control endpoint.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct DaemonRuntimeStatus {
    #[serde(default)]
    pub active_runs: Vec<String>,
    #[serde(default)]
    pub waiting_sessions: Vec<String>,
    #[serde(default)]
    pub active_sessions: Vec<DaemonActiveSession>,
    #[serde(default)]
    pub interrupted_requests: Vec<DaemonInterruptedRequest>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct DaemonActiveSession {
    pub session_id: String,
    #[serde(default)]
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct DaemonInterruptedRequest {
    pub session_id: String,
    #[serde(default)]
    pub request_id: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DaemonTask {
    pub id: String,
    pub title: String,
    pub status: String,
    pub session_id: String,
    pub attempt: u32,
    pub cron: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ClientLease {
    pub client_id: String,
    pub lease_seconds: u64,
}

#[derive(Deserialize)]
pub(crate) struct DirectoryListing {
    pub path: String,
    pub entries: Vec<DirectoryEntry>,
}

#[derive(Deserialize)]
pub(crate) struct DirectoryEntry {
    pub name: String,
    pub directory: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_summary_requires_server_identity_and_lifecycle_fields() {
        let valid = serde_json::json!({
            "id": "ses_1",
            "workspace_path": "/workspace",
            "mode": "code",
            "status": "active",
            "updated_at": "now",
            "last_sequence": 3
        });
        let summary: DaemonSessionSummary = serde_json::from_value(valid.clone()).unwrap();
        assert_eq!(summary.id, "ses_1");
        assert_eq!(summary.last_sequence, 3);

        let mut malformed = valid;
        malformed.as_object_mut().unwrap().remove("id");
        assert!(serde_json::from_value::<DaemonSessionSummary>(malformed).is_err());
    }
}
