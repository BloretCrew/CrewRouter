// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Canonical event log types. Unknown event types are preserved and skipped
//! by projections instead of failing session replay.

mod envelope;
mod payload;

pub use envelope::{EventEnvelope, NewEvent};
pub use payload::{
    AgentFollowUpTaskCompleted, AgentFollowUpTaskCreated, AgentMessage, AgentMessageResponse,
    ApprovalRequested, ApprovalResolved, ArtifactCreated, ArtifactDeleted, ArtifactPresented,
    ArtifactUpdated, AskedQuestion, AssistantDelta, AssistantMessageCompleted, AssistantReasoning,
    CheckpointCreated, ContextCompactionCompleted, ContextCompactionFailed,
    ContextCompactionStarted, ContextDeltaCreated, ContextSnapshotCreated, ExternalSessionBound,
    GoalUpdated, HarnessChanged, HookCompleted, InputProvided, InputRequested, KnownPayload,
    ModeChanged, ModelRequested, ModelResponseCompleted, PermissionChanged, PermissionReviewed,
    PlanModeChanged, PlanStep, PlanUpdated, PolicyDenied, ProviderChanged, QuestionChoice,
    RecapCompleted, RecapFailed, RecapFeedback, RecapStarted, RetryStarted, RoutingChanged,
    RunCancelRequested, RunCancelled, RunCompleted, RunCreated, RunFailed, RunPaused,
    RunRecoveryAcknowledged, RunStarted, SessionArchived, SessionCreated, SessionCwdChanged,
    SessionForked, SessionResumed, SessionTitleChanged, SkillChanged, StructuredOutput,
    SubagentCompleted, SubagentFailed, SubagentMessage, SubagentResumeFailed, SubagentResumed,
    SubagentSpawned, TaskCompleted, TaskCreated, TaskDeleted, TaskFailed, TaskPaused, TaskProgress,
    TaskStarted, TaskUpdated, TaskWakeup, TeamCreated, TeamTaskUpdated, ToolCompleted,
    ToolDiscovered, ToolFailed, ToolOutput, ToolRequested, ToolStarted, UiPresented, UsageRecorded,
    UserInput, WorkflowUpdated,
};
