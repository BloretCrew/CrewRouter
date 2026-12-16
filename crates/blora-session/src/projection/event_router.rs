// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_events::{EventEnvelope, KnownPayload};
use blora_types::{BloraError, Result};

use super::SessionProjection;
use super::accounting_projection::apply_accounting_event;
use super::conversation_projection::apply_conversation_event;
use super::lifecycle_projection::apply_lifecycle_event;
use super::operation_projection::apply_operation_event;
use super::recap_projection::apply_recap_event;
use super::run_projection::apply_run_event;
use super::session_projection::apply_session_event;
use super::tool_projection::apply_tool_event;
use super::transcript_projection::apply_model_event;
use super::ui_projection::apply_ui_event;
use super::work_projection::apply_work_event;

pub fn apply_event(projection: &mut SessionProjection, event: &EventEnvelope) -> Result<()> {
    event.validate()?;
    let expected = projection.last_sequence + 1;
    if event.sequence != expected {
        return Err(BloraError::SequenceMismatch {
            expected,
            actual: event.sequence,
        });
    }
    projection.last_sequence = event.sequence;

    let Some(payload) = event.decode_payload()? else {
        return Ok(());
    };

    match payload {
        KnownPayload::SessionCreated(_)
        | KnownPayload::SessionResumed(_)
        | KnownPayload::SessionTitleChanged(_)
        | KnownPayload::HarnessChanged(_)
        | KnownPayload::ExternalSessionBound(_)
        | KnownPayload::ModeChanged(_)
        | KnownPayload::SessionForked(_)
        | KnownPayload::SessionArchived(_) => {
            apply_session_event(projection, event, payload)?;
        }
        KnownPayload::PermissionChanged(_)
        | KnownPayload::PermissionReviewed(_)
        | KnownPayload::PlanModeChanged(_)
        | KnownPayload::StructuredOutput(_)
        | KnownPayload::SessionCwdChanged(_)
        | KnownPayload::PlanUpdated(_)
        | KnownPayload::SkillChanged(_) => {
            apply_operation_event(projection, event, payload)?;
        }
        KnownPayload::RunCreated(_) | KnownPayload::RunCancelRequested(_) => {
            apply_run_event(projection, event, payload)?;
        }
        KnownPayload::UserInput(_)
        | KnownPayload::AssistantDelta(_)
        | KnownPayload::AssistantMessageCompleted(_)
        | KnownPayload::AssistantReasoning(_)
        | KnownPayload::InputRequested(_)
        | KnownPayload::InputProvided(_) => {
            apply_conversation_event(projection, event, payload)?;
        }
        KnownPayload::ToolRequested(_)
        | KnownPayload::ToolStarted(_)
        | KnownPayload::ToolOutput(_)
        | KnownPayload::ToolCompleted(_)
        | KnownPayload::ToolFailed(_) => {
            apply_tool_event(projection, event, payload)?;
        }
        KnownPayload::ApprovalRequested(_)
        | KnownPayload::ApprovalResolved(_)
        | KnownPayload::UsageRecorded(_) => {
            apply_accounting_event(projection, event, &payload);
        }
        KnownPayload::TaskCreated(_)
        | KnownPayload::TaskStarted(_)
        | KnownPayload::TaskCompleted(_)
        | KnownPayload::TaskFailed(_)
        | KnownPayload::TaskPaused(_)
        | KnownPayload::TaskWakeup(_)
        | KnownPayload::SubagentSpawned(_)
        | KnownPayload::SubagentResumed(_)
        | KnownPayload::SubagentResumeFailed(_)
        | KnownPayload::SubagentMessage(_)
        | KnownPayload::AgentMessageQueued(_)
        | KnownPayload::AgentMessageDelivered(_)
        | KnownPayload::AgentMessageRejected(_)
        | KnownPayload::SubagentCompleted(_)
        | KnownPayload::SubagentFailed(_) => {
            apply_work_event(projection, event, &payload);
        }
        KnownPayload::UiPresented(_) => {
            apply_ui_event(projection, event, payload)?;
        }
        KnownPayload::ModelRequested(_)
        | KnownPayload::RoutingChanged(_)
        | KnownPayload::ProviderChanged(_) => {
            apply_model_event(projection, event, payload)?;
        }
        KnownPayload::RecapStarted(_)
        | KnownPayload::RecapCompleted(_)
        | KnownPayload::RecapFeedback(_)
        | KnownPayload::RecapFailed(_) => {
            apply_recap_event(projection, event, payload)?;
        }
        other => apply_lifecycle_event(projection, event, &other)?,
    }

    if let Some(session) = projection.session.as_mut() {
        session.updated_at = event.timestamp;
    }
    Ok(())
}
