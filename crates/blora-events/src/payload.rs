// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_content::AttachmentRef;
use blora_types::{
    Actor, AgentId, ApprovalId, ArtifactId, BloraError, HarnessKind, Mode, Result, RunId,
    SessionId, TaskId,
};
use blora_ui_protocol::UiDocument;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SessionCreated {
    pub title: Option<String>,
    pub workspace_path: String,
    pub mode: Mode,
    #[serde(default)]
    pub parent_session_id: Option<SessionId>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SessionResumed {
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SessionTitleChanged {
    pub title: String,
    #[serde(default)]
    pub generated: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct HarnessChanged {
    pub harness: HarnessKind,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ExternalSessionBound {
    pub harness: HarnessKind,
    /// Empty IDs invalidate a binding after an interrupted or failed run.
    pub external_session_id: String,
    pub cwd: String,
    pub synced_sequence: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ModeChanged {
    pub from: Mode,
    pub to: Mode,
}

/// The session-wide permission mode changed.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PermissionChanged {
    #[serde(default)]
    pub from: Option<String>,
    pub to: String,
    /// Who changed it: `runtime`, `user`, `agent`, or `tool`.
    #[serde(default)]
    pub source: Option<String>,
}

/// The agent entered or left plan mode.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PlanModeChanged {
    pub entered: bool,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SessionForked {
    pub source_session_id: SessionId,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SessionArchived {
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RunCreated {
    pub mode: Mode,
    pub model: Option<String>,
    /// Permission mode the run started under (`plan`, `ask`, `auto-edit`, `yolo`).
    #[serde(default)]
    pub permission_mode: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RunStarted {
    pub model: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct RunPaused {
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct RunCancelRequested {
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct RunCompleted {
    pub summary: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RunFailed {
    pub error: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct RunCancelled {
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RunRecoveryAcknowledged {
    pub request_id: String,
    pub replacement_request_id: String,
    pub history_reviewed: bool,
    pub tool_evidence_reviewed: bool,
    pub workspace_reviewed: bool,
    pub external_systems_reviewed: bool,
    pub side_effects_verified: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct UserInput {
    pub text: String,
    /// Files or images attached to this input.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<AttachmentRef>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AssistantDelta {
    pub text: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct AssistantMessageCompleted {
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<AttachmentRef>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AssistantReasoning {
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ModelRequested {
    pub provider: String,
    pub model: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ModelResponseCompleted {
    pub finish_reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ToolRequested {
    pub tool: String,
    pub arguments: Value,
    #[serde(default)]
    pub call_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ToolStarted {
    pub tool: String,
    #[serde(default)]
    pub call_id: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ToolOutput {
    pub text: String,
    #[serde(default)]
    pub call_id: Option<String>,
    /// True when the harness cut the raw result before recording it.
    #[serde(default)]
    pub truncated: bool,
    /// Durable references to images/files produced by the tool.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<AttachmentRef>,
    /// Extra tool metadata; `null` when absent.
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub metadata: Value,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ToolCompleted {
    pub tool: String,
    pub ok: bool,
    #[serde(default)]
    pub call_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ToolFailed {
    pub tool: String,
    pub error: String,
    #[serde(default)]
    pub call_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ApprovalRequested {
    pub approval_id: ApprovalId,
    pub capability: String,
    pub summary: String,
    #[serde(default = "default_policy_version")]
    pub policy_version: u32,
}

fn default_policy_version() -> u32 {
    1
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ApprovalResolved {
    pub approval_id: ApprovalId,
    pub decision: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PermissionReviewed {
    pub call_id: String,
    pub capability: String,
    pub source: String,
    pub decision: String,
    pub elapsed_ms: u64,
    /// Permission mode active when the decision was made.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    /// A bounded, redacted description of the requested target.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    /// Stable audit correlation digest over the redacted target, capability, and call ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_digest: Option<String>,
    /// `user`, `project`, `mode`, or `none`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule_source: Option<String>,
    /// `allow`, `ask`, `deny`, or `none` for the matching explicit rule.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule_decision: Option<String>,
    /// The configured execution boundary, such as `local` or `bwrap`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution_backend: Option<String>,
    /// Why model review was bypassed or fell back to human approval.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    #[serde(default = "default_policy_version")]
    pub policy_version: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PolicyDenied {
    pub capability: String,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TaskCreated {
    pub task_id: TaskId,
    pub title: String,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub delay_until: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TaskUpdated {
    pub task_id: TaskId,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TaskDeleted {
    pub task_id: TaskId,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TaskStarted {
    pub task_id: TaskId,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TaskProgress {
    pub task_id: TaskId,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TaskCompleted {
    pub task_id: TaskId,
    #[serde(default)]
    pub summary: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TaskFailed {
    pub task_id: TaskId,
    pub error: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TaskPaused {
    pub task_id: TaskId,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TaskWakeup {
    pub task_id: TaskId,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SubagentSpawned {
    pub agent_id: AgentId,
    pub role: String,
    #[serde(default)]
    pub child_session_id: Option<SessionId>,
    #[serde(default)]
    pub prompt: Option<String>,
    /// Nesting depth below the root session (1 for a direct child).
    #[serde(default)]
    pub depth: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SubagentResumed {
    pub agent_id: AgentId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_run_id: Option<RunId>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SubagentResumeFailed {
    pub agent_id: AgentId,
    pub restored_status: String,
    pub error: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AgentFollowUpTaskCreated {
    pub task_id: TaskId,
    pub agent_id: AgentId,
    pub child_session_id: SessionId,
    pub child_run_id: RunId,
    pub request_key: String,
    pub input_hash: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AgentFollowUpTaskCompleted {
    pub task_id: TaskId,
    pub agent_id: AgentId,
    pub child_session_id: SessionId,
    pub child_run_id: RunId,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AgentMessage {
    pub message_id: i64,
    #[serde(default = "agent_message_schema_version")]
    pub schema_version: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub correlation_id: Option<String>,
    #[serde(default = "default_agent_message_kind")]
    pub kind: String,
    pub sender_session_id: SessionId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_agent_id: Option<AgentId>,
    pub target_session_id: SessionId,
    pub target_agent_id: AgentId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team_id: Option<blora_types::TeamId>,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AgentMessageResponse {
    pub request_message_id: i64,
    pub response_message_id: Option<i64>,
    pub correlation_id: String,
    pub sender_session_id: SessionId,
    pub sender_agent_id: Option<AgentId>,
    pub target_session_id: SessionId,
    pub target_agent_id: AgentId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

fn agent_message_schema_version() -> u16 {
    1
}

fn default_agent_message_kind() -> String {
    "text".to_owned()
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SubagentMessage {
    pub agent_id: AgentId,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SubagentCompleted {
    pub agent_id: AgentId,
    #[serde(default)]
    pub summary: Option<String>,
    /// Token usage of the child session, rolled up for parent-side attribution.
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    #[serde(default)]
    pub turns: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SubagentFailed {
    pub agent_id: AgentId,
    pub error: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ContextSnapshotCreated {
    pub snapshot_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ContextDeltaCreated {
    pub snapshot_id: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ContextCompactionStarted {
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ContextCompactionCompleted {
    pub summary: String,
    /// Events with `sequence >= preserve_from_sequence` stay in the prompt verbatim.
    #[serde(default)]
    pub preserve_from_sequence: Option<u64>,
    #[serde(default)]
    pub tokens_before: u64,
    #[serde(default)]
    pub tokens_after: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ContextCompactionFailed {
    pub error: String,
    /// Consecutive failures so far; three trips the circuit breaker.
    #[serde(default)]
    pub consecutive_failures: u32,
}

/// Outcome of an external hook. Recorded so a failed or skipped hook is auditable.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct HookCompleted {
    pub hook: String,
    pub decision: String,
    #[serde(default)]
    pub reason: Option<String>,
    /// True when the hook errored or timed out and the harness continued.
    #[serde(default)]
    pub degraded: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RetryStarted {
    pub attempt: u32,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ProviderChanged {
    pub provider: String,
    pub model: String,
}

/// User (or fallback) selected a provider/model for subsequent turns.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RoutingChanged {
    #[serde(default)]
    pub from_provider: Option<String>,
    pub to_provider: String,
    #[serde(default)]
    pub from_model: Option<String>,
    pub to_model: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct UsageRecorded {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ArtifactCreated {
    pub artifact_id: ArtifactId,
    pub kind: String,
    pub path: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ArtifactUpdated {
    pub artifact_id: ArtifactId,
    pub version: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ArtifactDeleted {
    pub artifact_id: ArtifactId,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ArtifactPresented {
    pub artifact_id: ArtifactId,
}

/// A generated interface published to the user.
///
/// The document is already validated: it was accepted by the runtime before it
/// reached this event. Clients that cannot render it show `summary`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct UiPresented {
    pub document: UiDocument,
    /// The tool call that published the document.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct StructuredOutput {
    pub schema: Value,
    pub value: Value,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct GoalUpdated {
    pub goal_id: blora_types::GoalId,
    pub status: String,
    pub action: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TeamCreated {
    pub team_id: blora_types::TeamId,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TeamTaskUpdated {
    pub task_id: blora_types::TeamTaskId,
    pub status: String,
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<AgentId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_session_id: Option<SessionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempt: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occurred_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_summary: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WorkflowUpdated {
    pub workflow_id: blora_types::WorkflowId,
    pub status: String,
    pub step: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CheckpointCreated {
    pub sequence: u64,
    pub note: Option<String>,
}

/// One entry of the agent's working checklist.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PlanStep {
    pub title: String,
    /// `pending`, `in_progress`, or `done`.
    #[serde(default = "default_step_status")]
    pub status: String,
}

fn default_step_status() -> String {
    "pending".to_owned()
}

/// The agent replaced its checklist. The latest event is the whole plan.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PlanUpdated {
    pub steps: Vec<PlanStep>,
    #[serde(default)]
    pub note: Option<String>,
}

/// The session shell directory changed. `cwd` is relative to the workspace,
/// or `.` for the workspace root.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SessionCwdChanged {
    pub cwd: String,
}

/// One choice on a single-choice, multiple-choice, or yes/no question.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuestionChoice {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Selecting this choice reveals a text field. The typed text replaces the label.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub other: bool,
}

/// One question inside an [`InputRequested`] questionnaire.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AskedQuestion {
    pub id: String,
    /// `single`, `multi`, `boolean`, `text`, `folder`, or `file`.
    pub kind: String,
    pub question: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<QuestionChoice>,
}

impl AskedQuestion {
    /// A question reconstructed from an older event that only stored text and labels.
    pub fn from_legacy(question: &str, options: &[String]) -> Self {
        Self {
            id: "q1".to_owned(),
            kind: if options.is_empty() {
                "text".to_owned()
            } else {
                "single".to_owned()
            },
            question: question.to_owned(),
            header: None,
            options: options
                .iter()
                .map(|label| QuestionChoice {
                    label: label.clone(),
                    description: None,
                    other: false,
                })
                .collect(),
        }
    }

    /// Stable title used on each answer line. Colons are removed so the line parses.
    pub fn answer_title(&self) -> String {
        let raw = self
            .header
            .as_deref()
            .filter(|text| !text.trim().is_empty())
            .unwrap_or(self.question.as_str());
        let line = raw.lines().next().unwrap_or(raw);
        let title: String = line
            .chars()
            .filter(|ch| *ch != '：' && *ch != ':')
            .take(80)
            .collect();
        let title = title.trim();
        if title.is_empty() {
            "问题".to_owned()
        } else {
            title.to_owned()
        }
    }
}

/// The agent asked the user a question and the run waits for an answer.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct InputRequested {
    pub request_id: String,
    pub question: String,
    /// Labels of the first question, kept so older clients can still show them.
    #[serde(default)]
    pub options: Vec<String>,
    #[serde(default)]
    pub call_id: Option<String>,
    /// Every question in this call. Empty on events written before questionnaires.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub questions: Vec<AskedQuestion>,
}

/// The user answered an [`InputRequested`] question, or it was dismissed.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct InputProvided {
    pub request_id: String,
    /// `None` means the question was dismissed without an answer.
    #[serde(default)]
    pub answer: Option<String>,
}

/// A tool search made additional tools available to the session.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ToolDiscovered {
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub tools: Vec<String>,
    #[serde(default)]
    pub source: Option<String>,
}

/// A skill file was created, updated, or deleted by the agent.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SkillChanged {
    pub name: String,
    /// `create`, `update`, or `delete`.
    pub action: String,
    /// `workspace` or `global`.
    pub scope: String,
    pub path: String,
    /// Previous file contents, kept so the change can be undone.
    #[serde(default)]
    pub previous: Option<String>,
}

/// The runtime started an internal completion review for a run.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct RecapStarted {
    /// 1-based review cycle inside the run.
    #[serde(default)]
    pub cycle: u32,
}

/// The completion review finished. `status` is `completed`, `paused`, or
/// `impossible`; an incomplete review produces a [`RecapFeedback`] instead.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RecapCompleted {
    /// `completed`, `paused`, or `impossible`.
    pub status: String,
    /// Short user-facing summary.
    pub summary: String,
    #[serde(default)]
    pub reasons: Vec<String>,
    #[serde(default)]
    pub evidence: Vec<String>,
    #[serde(default)]
    pub needed_from_user: Option<String>,
    #[serde(default)]
    pub cycle: u32,
    /// Reviewer confidence in `[0, 1]`.
    #[serde(default)]
    pub confidence: f64,
}

/// The completion review found remaining work. The next model turn receives
/// this as a continuation instruction.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RecapFeedback {
    #[serde(default)]
    pub cycle: u32,
    pub summary: String,
    #[serde(default)]
    pub remaining: Vec<String>,
    #[serde(default)]
    pub reasons: Vec<String>,
}

/// The completion review could not produce a valid result. The run continues
/// as if review were disabled.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RecapFailed {
    pub error: String,
    #[serde(default)]
    pub cycle: u32,
}

/// Strongly-typed payloads. Unknown wire types stay as raw JSON on the envelope.
#[derive(Clone, Debug, PartialEq)]
pub enum KnownPayload {
    SessionCreated(SessionCreated),
    SessionResumed(SessionResumed),
    SessionTitleChanged(SessionTitleChanged),
    HarnessChanged(HarnessChanged),
    ExternalSessionBound(ExternalSessionBound),
    ModeChanged(ModeChanged),
    PermissionChanged(PermissionChanged),
    PlanModeChanged(PlanModeChanged),
    SessionForked(SessionForked),
    SessionArchived(SessionArchived),
    RunCreated(RunCreated),
    RunStarted(RunStarted),
    RunPaused(RunPaused),
    RunCancelRequested(RunCancelRequested),
    RunCompleted(RunCompleted),
    RunFailed(RunFailed),
    RunCancelled(RunCancelled),
    RunRecoveryAcknowledged(RunRecoveryAcknowledged),
    UserInput(UserInput),
    AssistantDelta(AssistantDelta),
    AssistantMessageCompleted(AssistantMessageCompleted),
    AssistantReasoning(AssistantReasoning),
    ModelRequested(ModelRequested),
    ModelResponseCompleted(ModelResponseCompleted),
    ToolRequested(ToolRequested),
    ToolStarted(ToolStarted),
    ToolDiscovered(ToolDiscovered),
    ToolOutput(ToolOutput),
    ToolCompleted(ToolCompleted),
    ToolFailed(ToolFailed),
    ApprovalRequested(ApprovalRequested),
    ApprovalResolved(ApprovalResolved),
    PermissionReviewed(PermissionReviewed),
    PolicyDenied(PolicyDenied),
    TaskCreated(TaskCreated),
    TaskUpdated(TaskUpdated),
    TaskDeleted(TaskDeleted),
    TaskStarted(TaskStarted),
    TaskProgress(TaskProgress),
    TaskCompleted(TaskCompleted),
    TaskFailed(TaskFailed),
    TaskPaused(TaskPaused),
    TaskWakeup(TaskWakeup),
    SubagentSpawned(SubagentSpawned),
    SubagentResumed(SubagentResumed),
    SubagentResumeFailed(SubagentResumeFailed),
    AgentFollowUpTaskCreated(AgentFollowUpTaskCreated),
    AgentFollowUpTaskCompleted(AgentFollowUpTaskCompleted),
    SubagentMessage(SubagentMessage),
    AgentMessageQueued(AgentMessage),
    AgentMessageDelivered(AgentMessage),
    AgentMessageRead(AgentMessage),
    AgentMessageRejected(AgentMessage),
    AgentMessageResponded(AgentMessageResponse),
    AgentMessageFailed(AgentMessageResponse),
    SubagentCompleted(SubagentCompleted),
    SubagentFailed(SubagentFailed),
    ContextSnapshotCreated(ContextSnapshotCreated),
    ContextDeltaCreated(ContextDeltaCreated),
    ContextCompactionStarted(ContextCompactionStarted),
    ContextCompactionCompleted(ContextCompactionCompleted),
    ContextCompactionFailed(ContextCompactionFailed),
    HookCompleted(HookCompleted),
    RetryStarted(RetryStarted),
    ProviderChanged(ProviderChanged),
    RoutingChanged(RoutingChanged),
    UsageRecorded(UsageRecorded),
    ArtifactCreated(ArtifactCreated),
    ArtifactUpdated(ArtifactUpdated),
    ArtifactDeleted(ArtifactDeleted),
    ArtifactPresented(ArtifactPresented),
    UiPresented(UiPresented),
    StructuredOutput(StructuredOutput),
    GoalUpdated(GoalUpdated),
    TeamCreated(TeamCreated),
    TeamTaskUpdated(TeamTaskUpdated),
    WorkflowUpdated(WorkflowUpdated),
    CheckpointCreated(CheckpointCreated),
    PlanUpdated(PlanUpdated),
    SessionCwdChanged(SessionCwdChanged),
    InputRequested(InputRequested),
    InputProvided(InputProvided),
    SkillChanged(SkillChanged),
    RecapStarted(RecapStarted),
    RecapCompleted(RecapCompleted),
    RecapFeedback(RecapFeedback),
    RecapFailed(RecapFailed),
}

impl KnownPayload {
    #[must_use]
    pub fn event_type(&self) -> &'static str {
        match self {
            Self::SessionCreated(_) => "session.created",
            Self::SessionResumed(_) => "session.resumed",
            Self::SessionTitleChanged(_) => "session.title.changed",
            Self::HarnessChanged(_) => "session.harness.changed",
            Self::ExternalSessionBound(_) => "session.external.bound",
            Self::ModeChanged(_) => "mode.changed",
            Self::PermissionChanged(_) => "permission.changed",
            Self::PlanModeChanged(_) => "plan.mode.changed",
            Self::SessionForked(_) => "session.forked",
            Self::SessionArchived(_) => "session.archived",
            Self::RunCreated(_) => "run.created",
            Self::RunStarted(_) => "run.started",
            Self::RunPaused(_) => "run.paused",
            Self::RunCancelRequested(_) => "run.cancel_requested",
            Self::RunCompleted(_) => "run.completed",
            Self::RunFailed(_) => "run.failed",
            Self::RunCancelled(_) => "run.cancelled",
            Self::RunRecoveryAcknowledged(_) => "run.recovery.acknowledged",
            Self::UserInput(_) => "user.input",
            Self::AssistantDelta(_) => "assistant.delta",
            Self::AssistantMessageCompleted(_) => "assistant.message.completed",
            Self::AssistantReasoning(_) => "assistant.reasoning",
            Self::ModelRequested(_) => "model.requested",
            Self::ModelResponseCompleted(_) => "model.response.completed",
            Self::ToolRequested(_) => "tool.requested",
            Self::ToolStarted(_) => "tool.started",
            Self::ToolDiscovered(_) => "tool.discovered",
            Self::ToolOutput(_) => "tool.output",
            Self::ToolCompleted(_) => "tool.completed",
            Self::ToolFailed(_) => "tool.failed",
            Self::ApprovalRequested(_) => "approval.requested",
            Self::ApprovalResolved(_) => "approval.resolved",
            Self::PermissionReviewed(_) => "permission.reviewed",
            Self::PolicyDenied(_) => "policy.denied",
            Self::TaskCreated(_) => "task.created",
            Self::TaskUpdated(_) => "task.updated",
            Self::TaskDeleted(_) => "task.deleted",
            Self::TaskStarted(_) => "task.started",
            Self::TaskProgress(_) => "task.progress",
            Self::TaskCompleted(_) => "task.completed",
            Self::TaskFailed(_) => "task.failed",
            Self::TaskPaused(_) => "task.paused",
            Self::TaskWakeup(_) => "task.wakeup",
            Self::SubagentSpawned(_) => "subagent.spawned",
            Self::SubagentResumed(_) => "subagent.resumed",
            Self::SubagentResumeFailed(_) => "subagent.resume_failed",
            Self::AgentFollowUpTaskCreated(_) => "agent.follow_up_task_created",
            Self::AgentFollowUpTaskCompleted(_) => "agent.follow_up_task_completed",
            Self::SubagentMessage(_) => "subagent.message",
            Self::AgentMessageQueued(_) => "agent.message.queued",
            Self::AgentMessageDelivered(_) => "agent.message.delivered",
            Self::AgentMessageRead(_) => "agent.message.read",
            Self::AgentMessageRejected(_) => "agent.message.rejected",
            Self::AgentMessageResponded(_) => "agent.message.responded",
            Self::AgentMessageFailed(_) => "agent.message.failed",
            Self::SubagentCompleted(_) => "subagent.completed",
            Self::SubagentFailed(_) => "subagent.failed",
            Self::ContextSnapshotCreated(_) => "context.snapshot.created",
            Self::ContextDeltaCreated(_) => "context.delta.created",
            Self::ContextCompactionStarted(_) => "context.compaction.started",
            Self::ContextCompactionCompleted(_) => "context.compaction.completed",
            Self::ContextCompactionFailed(_) => "context.compaction.failed",
            Self::HookCompleted(_) => "hook.completed",
            Self::RetryStarted(_) => "retry.started",
            Self::ProviderChanged(_) => "provider.changed",
            Self::RoutingChanged(_) => "routing.changed",
            Self::UsageRecorded(_) => "usage.recorded",
            Self::ArtifactCreated(_) => "artifact.created",
            Self::ArtifactUpdated(_) => "artifact.updated",
            Self::ArtifactDeleted(_) => "artifact.deleted",
            Self::ArtifactPresented(_) => "artifact.presented",
            Self::UiPresented(_) => "ui.presented",
            Self::StructuredOutput(_) => "structured.output",
            Self::GoalUpdated(_) => "goal.updated",
            Self::TeamCreated(_) => "team.created",
            Self::TeamTaskUpdated(_) => "team.task.updated",
            Self::WorkflowUpdated(_) => "workflow.updated",
            Self::CheckpointCreated(_) => "checkpoint.created",
            Self::PlanUpdated(_) => "plan.updated",
            Self::SessionCwdChanged(_) => "session.cwd.changed",
            Self::InputRequested(_) => "input.requested",
            Self::InputProvided(_) => "input.provided",
            Self::SkillChanged(_) => "skill.changed",
            Self::RecapStarted(_) => "recap.started",
            Self::RecapCompleted(_) => "recap.completed",
            Self::RecapFeedback(_) => "recap.feedback",
            Self::RecapFailed(_) => "recap.failed",
        }
    }

    #[must_use]
    pub fn default_actor(&self) -> Actor {
        match self {
            Self::UserInput(_)
            | Self::ApprovalResolved(_)
            | Self::InputProvided(_)
            | Self::RunRecoveryAcknowledged(_) => Actor::User,
            Self::PermissionChanged(_) => Actor::System,
            Self::PlanModeChanged(_) => Actor::Assistant,
            Self::AssistantDelta(_)
            | Self::AssistantMessageCompleted(_)
            | Self::AssistantReasoning(_)
            | Self::PlanUpdated(_)
            | Self::InputRequested(_)
            | Self::UiPresented(_)
            | Self::SkillChanged(_) => Actor::Assistant,
            Self::ToolRequested(_)
            | Self::ToolStarted(_)
            | Self::ToolOutput(_)
            | Self::ToolCompleted(_)
            | Self::ToolFailed(_) => Actor::Tool,
            Self::ToolDiscovered(_) => Actor::System,
            Self::TaskCreated(_)
            | Self::TaskStarted(_)
            | Self::TaskUpdated(_)
            | Self::TaskDeleted(_)
            | Self::TaskProgress(_)
            | Self::TaskCompleted(_)
            | Self::TaskFailed(_)
            | Self::TaskWakeup(_) => Actor::Scheduler,
            Self::SubagentSpawned(_)
            | Self::SubagentResumed(_)
            | Self::SubagentResumeFailed(_)
            | Self::AgentFollowUpTaskCreated(_)
            | Self::AgentFollowUpTaskCompleted(_)
            | Self::SubagentMessage(_)
            | Self::AgentMessageQueued(_)
            | Self::AgentMessageDelivered(_)
            | Self::AgentMessageRead(_)
            | Self::AgentMessageRejected(_)
            | Self::AgentMessageResponded(_)
            | Self::AgentMessageFailed(_)
            | Self::SubagentCompleted(_)
            | Self::SubagentFailed(_) => Actor::Subagent,
            _ => Actor::System,
        }
    }

    pub fn to_value(&self) -> Result<Value> {
        let value = match self {
            Self::SessionCreated(v) => serde_json::to_value(v),
            Self::SessionResumed(v) => serde_json::to_value(v),
            Self::SessionTitleChanged(v) => serde_json::to_value(v),
            Self::HarnessChanged(v) => serde_json::to_value(v),
            Self::ExternalSessionBound(v) => serde_json::to_value(v),
            Self::ModeChanged(v) => serde_json::to_value(v),
            Self::PermissionChanged(v) => serde_json::to_value(v),
            Self::PlanModeChanged(v) => serde_json::to_value(v),
            Self::SessionForked(v) => serde_json::to_value(v),
            Self::SessionArchived(v) => serde_json::to_value(v),
            Self::RunCreated(v) => serde_json::to_value(v),
            Self::RunStarted(v) => serde_json::to_value(v),
            Self::RunPaused(v) => serde_json::to_value(v),
            Self::RunCancelRequested(v) => serde_json::to_value(v),
            Self::RunCompleted(v) => serde_json::to_value(v),
            Self::RunFailed(v) => serde_json::to_value(v),
            Self::RunCancelled(v) => serde_json::to_value(v),
            Self::RunRecoveryAcknowledged(v) => serde_json::to_value(v),
            Self::UserInput(v) => serde_json::to_value(v),
            Self::AssistantDelta(v) => serde_json::to_value(v),
            Self::AssistantMessageCompleted(v) => serde_json::to_value(v),
            Self::AssistantReasoning(v) => serde_json::to_value(v),
            Self::ModelRequested(v) => serde_json::to_value(v),
            Self::ModelResponseCompleted(v) => serde_json::to_value(v),
            Self::ToolRequested(v) => serde_json::to_value(v),
            Self::ToolStarted(v) => serde_json::to_value(v),
            Self::ToolDiscovered(v) => serde_json::to_value(v),
            Self::ToolOutput(v) => serde_json::to_value(v),
            Self::ToolCompleted(v) => serde_json::to_value(v),
            Self::ToolFailed(v) => serde_json::to_value(v),
            Self::ApprovalRequested(v) => serde_json::to_value(v),
            Self::ApprovalResolved(v) => serde_json::to_value(v),
            Self::PermissionReviewed(v) => serde_json::to_value(v),
            Self::PolicyDenied(v) => serde_json::to_value(v),
            Self::TaskCreated(v) => serde_json::to_value(v),
            Self::TaskUpdated(v) => serde_json::to_value(v),
            Self::TaskDeleted(v) => serde_json::to_value(v),
            Self::TaskStarted(v) => serde_json::to_value(v),
            Self::TaskProgress(v) => serde_json::to_value(v),
            Self::TaskCompleted(v) => serde_json::to_value(v),
            Self::TaskFailed(v) => serde_json::to_value(v),
            Self::TaskPaused(v) => serde_json::to_value(v),
            Self::TaskWakeup(v) => serde_json::to_value(v),
            Self::SubagentSpawned(v) => serde_json::to_value(v),
            Self::SubagentResumed(v) => serde_json::to_value(v),
            Self::SubagentResumeFailed(v) => serde_json::to_value(v),
            Self::AgentFollowUpTaskCreated(v) => serde_json::to_value(v),
            Self::AgentFollowUpTaskCompleted(v) => serde_json::to_value(v),
            Self::SubagentMessage(v) => serde_json::to_value(v),
            Self::AgentMessageQueued(v)
            | Self::AgentMessageDelivered(v)
            | Self::AgentMessageRead(v)
            | Self::AgentMessageRejected(v) => serde_json::to_value(v),
            Self::AgentMessageResponded(v) | Self::AgentMessageFailed(v) => serde_json::to_value(v),
            Self::SubagentCompleted(v) => serde_json::to_value(v),
            Self::SubagentFailed(v) => serde_json::to_value(v),
            Self::ContextSnapshotCreated(v) => serde_json::to_value(v),
            Self::ContextDeltaCreated(v) => serde_json::to_value(v),
            Self::ContextCompactionStarted(v) => serde_json::to_value(v),
            Self::ContextCompactionCompleted(v) => serde_json::to_value(v),
            Self::ContextCompactionFailed(v) => serde_json::to_value(v),
            Self::HookCompleted(v) => serde_json::to_value(v),
            Self::RetryStarted(v) => serde_json::to_value(v),
            Self::ProviderChanged(v) => serde_json::to_value(v),
            Self::RoutingChanged(v) => serde_json::to_value(v),
            Self::UsageRecorded(v) => serde_json::to_value(v),
            Self::ArtifactCreated(v) => serde_json::to_value(v),
            Self::ArtifactUpdated(v) => serde_json::to_value(v),
            Self::ArtifactDeleted(v) => serde_json::to_value(v),
            Self::ArtifactPresented(v) => serde_json::to_value(v),
            Self::UiPresented(v) => serde_json::to_value(v),
            Self::StructuredOutput(v) => serde_json::to_value(v),
            Self::GoalUpdated(v) => serde_json::to_value(v),
            Self::TeamCreated(v) => serde_json::to_value(v),
            Self::TeamTaskUpdated(v) => serde_json::to_value(v),
            Self::WorkflowUpdated(v) => serde_json::to_value(v),
            Self::CheckpointCreated(v) => serde_json::to_value(v),
            Self::PlanUpdated(v) => serde_json::to_value(v),
            Self::SessionCwdChanged(v) => serde_json::to_value(v),
            Self::InputRequested(v) => serde_json::to_value(v),
            Self::InputProvided(v) => serde_json::to_value(v),
            Self::SkillChanged(v) => serde_json::to_value(v),
            Self::RecapStarted(v) => serde_json::to_value(v),
            Self::RecapCompleted(v) => serde_json::to_value(v),
            Self::RecapFeedback(v) => serde_json::to_value(v),
            Self::RecapFailed(v) => serde_json::to_value(v),
        };
        value.map_err(|err| BloraError::event(err.to_string()))
    }

    pub fn from_type(event_type: &str, payload: &Value) -> Result<Option<Self>> {
        let value = payload.clone();
        let known = match event_type {
            "session.created" => Self::SessionCreated(from_value(value)?),
            "session.resumed" => Self::SessionResumed(from_value(value)?),
            "session.title.changed" => Self::SessionTitleChanged(from_value(value)?),
            "session.harness.changed" => Self::HarnessChanged(from_value(value)?),
            "session.external.bound" => Self::ExternalSessionBound(from_value(value)?),
            "mode.changed" => Self::ModeChanged(from_value(value)?),
            "permission.changed" => Self::PermissionChanged(from_value(value)?),
            "plan.mode.changed" => Self::PlanModeChanged(from_value(value)?),
            "session.forked" => Self::SessionForked(from_value(value)?),
            "session.archived" => Self::SessionArchived(from_value(value)?),
            "run.created" => Self::RunCreated(from_value(value)?),
            "run.started" => Self::RunStarted(from_value(value)?),
            "run.paused" => Self::RunPaused(from_value(value)?),
            "run.cancel_requested" => Self::RunCancelRequested(from_value(value)?),
            "run.completed" => Self::RunCompleted(from_value(value)?),
            "run.failed" => Self::RunFailed(from_value(value)?),
            "run.cancelled" => Self::RunCancelled(from_value(value)?),
            "run.recovery.acknowledged" => Self::RunRecoveryAcknowledged(from_value(value)?),
            "user.input" => Self::UserInput(from_value(value)?),
            "assistant.delta" => Self::AssistantDelta(from_value(value)?),
            "assistant.message.completed" => Self::AssistantMessageCompleted(from_value(value)?),
            "assistant.reasoning" => Self::AssistantReasoning(from_value(value)?),
            "model.requested" => Self::ModelRequested(from_value(value)?),
            "model.response.completed" => Self::ModelResponseCompleted(from_value(value)?),
            "tool.requested" => Self::ToolRequested(from_value(value)?),
            "tool.started" => Self::ToolStarted(from_value(value)?),
            "tool.discovered" => Self::ToolDiscovered(from_value(value)?),
            "tool.output" => Self::ToolOutput(from_value(value)?),
            "tool.completed" => Self::ToolCompleted(from_value(value)?),
            "tool.failed" => Self::ToolFailed(from_value(value)?),
            "approval.requested" => Self::ApprovalRequested(from_value(value)?),
            "approval.resolved" => Self::ApprovalResolved(from_value(value)?),
            "permission.reviewed" => Self::PermissionReviewed(from_value(value)?),
            "policy.denied" => Self::PolicyDenied(from_value(value)?),
            "task.created" => Self::TaskCreated(from_value(value)?),
            "task.updated" => Self::TaskUpdated(from_value(value)?),
            "task.deleted" => Self::TaskDeleted(from_value(value)?),
            "task.started" => Self::TaskStarted(from_value(value)?),
            "task.progress" => Self::TaskProgress(from_value(value)?),
            "task.completed" => Self::TaskCompleted(from_value(value)?),
            "task.failed" => Self::TaskFailed(from_value(value)?),
            "task.paused" => Self::TaskPaused(from_value(value)?),
            "task.wakeup" => Self::TaskWakeup(from_value(value)?),
            "subagent.spawned" => Self::SubagentSpawned(from_value(value)?),
            "subagent.resumed" => Self::SubagentResumed(from_value(value)?),
            "subagent.resume_failed" => Self::SubagentResumeFailed(from_value(value)?),
            "agent.follow_up_task_created" => Self::AgentFollowUpTaskCreated(from_value(value)?),
            "agent.follow_up_task_completed" => {
                Self::AgentFollowUpTaskCompleted(from_value(value)?)
            }
            "subagent.message" => Self::SubagentMessage(from_value(value)?),
            "agent.message.queued" => Self::AgentMessageQueued(from_value(value)?),
            "agent.message.delivered" => Self::AgentMessageDelivered(from_value(value)?),
            "agent.message.read" => Self::AgentMessageRead(from_value(value)?),
            "agent.message.rejected" => Self::AgentMessageRejected(from_value(value)?),
            "agent.message.responded" => Self::AgentMessageResponded(from_value(value)?),
            "agent.message.failed" => Self::AgentMessageFailed(from_value(value)?),
            "subagent.completed" => Self::SubagentCompleted(from_value(value)?),
            "subagent.failed" => Self::SubagentFailed(from_value(value)?),
            "context.snapshot.created" => Self::ContextSnapshotCreated(from_value(value)?),
            "context.delta.created" => Self::ContextDeltaCreated(from_value(value)?),
            "context.compaction.started" => Self::ContextCompactionStarted(from_value(value)?),
            "context.compaction.completed" => Self::ContextCompactionCompleted(from_value(value)?),
            "context.compaction.failed" => Self::ContextCompactionFailed(from_value(value)?),
            "hook.completed" => Self::HookCompleted(from_value(value)?),
            "retry.started" => Self::RetryStarted(from_value(value)?),
            "provider.changed" => Self::ProviderChanged(from_value(value)?),
            "routing.changed" => Self::RoutingChanged(from_value(value)?),
            "usage.recorded" => Self::UsageRecorded(from_value(value)?),
            "artifact.created" => Self::ArtifactCreated(from_value(value)?),
            "artifact.updated" => Self::ArtifactUpdated(from_value(value)?),
            "artifact.deleted" => Self::ArtifactDeleted(from_value(value)?),
            "artifact.presented" => Self::ArtifactPresented(from_value(value)?),
            "ui.presented" => Self::UiPresented(from_value(value)?),
            "structured.output" => Self::StructuredOutput(from_value(value)?),
            "goal.updated" => Self::GoalUpdated(from_value(value)?),
            "team.created" => Self::TeamCreated(from_value(value)?),
            "team.task.updated" => Self::TeamTaskUpdated(from_value(value)?),
            "workflow.updated" => Self::WorkflowUpdated(from_value(value)?),
            "checkpoint.created" => Self::CheckpointCreated(from_value(value)?),
            "plan.updated" => Self::PlanUpdated(from_value(value)?),
            "session.cwd.changed" => Self::SessionCwdChanged(from_value(value)?),
            "input.requested" => Self::InputRequested(from_value(value)?),
            "input.provided" => Self::InputProvided(from_value(value)?),
            "skill.changed" => Self::SkillChanged(from_value(value)?),
            "recap.started" => Self::RecapStarted(from_value(value)?),
            "recap.completed" => Self::RecapCompleted(from_value(value)?),
            "recap.feedback" => Self::RecapFeedback(from_value(value)?),
            "recap.failed" => Self::RecapFailed(from_value(value)?),
            _ => return Ok(None),
        };
        Ok(Some(known))
    }
}

fn from_value<T: for<'de> Deserialize<'de>>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|err| BloraError::event(err.to_string()))
}

#[cfg(test)]
mod harness_tests {
    use super::*;

    #[test]
    fn run_recovery_acknowledgment_roundtrips_as_known_event() {
        let payload = KnownPayload::RunRecoveryAcknowledged(RunRecoveryAcknowledged {
            request_id: "req_interrupted".to_owned(),
            replacement_request_id: "req_new".to_owned(),
            side_effects_verified: false,
            history_reviewed: true,
            tool_evidence_reviewed: true,
            workspace_reviewed: true,
            external_systems_reviewed: true,
        });
        assert_eq!(payload.event_type(), "run.recovery.acknowledged");
        assert_eq!(
            KnownPayload::from_type(payload.event_type(), &payload.to_value().unwrap()).unwrap(),
            Some(payload)
        );
    }

    #[test]
    fn harness_events_roundtrip_and_unknown_remains_unknown() {
        let payloads = [
            KnownPayload::HarnessChanged(HarnessChanged {
                harness: HarnessKind::Codex,
            }),
            KnownPayload::ExternalSessionBound(ExternalSessionBound {
                harness: HarnessKind::Codex,
                external_session_id: "thread-1".into(),
                cwd: "/workspace".into(),
                synced_sequence: 42,
            }),
        ];
        for payload in payloads {
            assert_eq!(
                KnownPayload::from_type(payload.event_type(), &payload.to_value().unwrap())
                    .unwrap(),
                Some(payload)
            );
        }
        assert!(
            KnownPayload::from_type("future.harness.event", &serde_json::json!({}))
                .unwrap()
                .is_none()
        );
    }
}

#[cfg(test)]
mod permission_audit_tests {
    use super::*;

    #[test]
    fn permission_review_audit_fields_roundtrip_and_legacy_payload_defaults() {
        let legacy = serde_json::json!({
            "call_id": "call-1",
            "capability": "shell",
            "source": "model",
            "decision": "allow",
            "elapsed_ms": 9
        });
        let old: PermissionReviewed = serde_json::from_value(legacy).unwrap();
        assert_eq!(old.target, None);
        assert_eq!(old.permission_mode, None);
        assert_eq!(old.request_digest, None);
        assert_eq!(old.policy_version, default_policy_version());

        let event = KnownPayload::PermissionReviewed(PermissionReviewed {
            call_id: "call-2".into(),
            capability: "shell".into(),
            source: "model".into(),
            decision: "allow".into(),
            elapsed_ms: 12,
            permission_mode: Some("auto".into()),
            target: Some("cargo test -p blora-policy".into()),
            request_digest: Some("sha256:0123456789abcdef".into()),
            rule_source: Some("mode".into()),
            rule_decision: Some("ask".into()),
            execution_backend: Some("local".into()),
            fallback_reason: None,
            policy_version: 7,
        });
        assert_eq!(
            KnownPayload::from_type(event.event_type(), &event.to_value().unwrap()).unwrap(),
            Some(event)
        );
    }
}

#[cfg(test)]
mod team_task_audit_tests {
    use super::*;

    #[test]
    fn team_task_dispatch_audit_fields_roundtrip_and_legacy_payload_defaults() {
        let legacy = serde_json::json!({
            "task_id": blora_types::TeamTaskId::generate(),
            "status": "in_progress",
            "action": "dispatch"
        });
        let old: TeamTaskUpdated = serde_json::from_value(legacy).unwrap();
        assert_eq!(old.agent_id, None);
        assert_eq!(old.agent_session_id, None);
        assert_eq!(old.attempt, None);
        assert_eq!(old.result_summary, None);

        let event = KnownPayload::TeamTaskUpdated(TeamTaskUpdated {
            task_id: blora_types::TeamTaskId::generate(),
            status: "in_progress".to_owned(),
            action: "dispatch".to_owned(),
            agent_id: Some(AgentId::generate()),
            agent_session_id: Some(SessionId::generate()),
            attempt: Some(2),
            occurred_at: Some("2026-12-14T00:00:00Z".to_owned()),
            result_summary: None,
        });
        assert_eq!(
            KnownPayload::from_type(event.event_type(), &event.to_value().unwrap()).unwrap(),
            Some(event)
        );
    }
}

#[cfg(test)]
mod recap_tests {
    use super::*;

    #[test]
    fn recap_events_roundtrip() {
        let payload = KnownPayload::RecapCompleted(RecapCompleted {
            status: "paused".to_owned(),
            summary: "需要你提供 API key".to_owned(),
            reasons: vec!["缺少凭据".to_owned()],
            evidence: vec![],
            needed_from_user: Some("API key".to_owned()),
            cycle: 2,
            confidence: 0.8,
        });
        assert_eq!(payload.event_type(), "recap.completed");
        assert_eq!(
            KnownPayload::from_type(payload.event_type(), &payload.to_value().unwrap()).unwrap(),
            Some(payload)
        );

        let feedback = KnownPayload::RecapFeedback(RecapFeedback {
            cycle: 1,
            summary: "还差测试".to_owned(),
            remaining: vec!["运行 cargo test".to_owned()],
            reasons: vec!["没有测试输出".to_owned()],
        });
        assert_eq!(feedback.event_type(), "recap.feedback");
        assert_eq!(
            KnownPayload::from_type(feedback.event_type(), &feedback.to_value().unwrap()).unwrap(),
            Some(feedback)
        );
    }
}
