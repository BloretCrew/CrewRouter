// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Runtime operation state projection for permission, cwd, plans, and skills.

use super::*;
use crate::projection::run_projection::{run_mut, touch_run};

pub(super) fn apply_operation_event(
    projection: &mut SessionProjection,
    event: &EventEnvelope,
    payload: KnownPayload,
) -> Result<bool> {
    match payload {
        KnownPayload::PermissionReviewed(reviewed) => {
            let target = reviewed
                .target
                .as_deref()
                .map(|target| format!("; target={target}"))
                .unwrap_or_default();
            let backend = reviewed
                .execution_backend
                .as_deref()
                .map(|backend| format!("; execution={backend}"))
                .unwrap_or_default();
            let fallback = reviewed
                .fallback_reason
                .as_deref()
                .map(|reason| format!("; fallback={reason}"))
                .unwrap_or_default();
            projection.transcript.push(TranscriptItem::System {
                summary: format!(
                    "permission reviewed: {} {} via {}{}{}{} (policy v{})",
                    reviewed.capability,
                    reviewed.decision,
                    reviewed.source,
                    target,
                    backend,
                    fallback,
                    reviewed.policy_version
                ),
                event_id: event.event_id.clone(),
            });
        }
        KnownPayload::PermissionChanged(changed) => {
            projection.permission_mode = Some(changed.to.clone());
            projection.plan_mode = changed.to == "plan";
        }
        KnownPayload::PlanModeChanged(changed) => {
            projection.plan_mode = changed.entered;
        }
        KnownPayload::StructuredOutput(output) => {
            projection.structured_output = Some(output.value);
            touch_run(projection, event)?;
        }
        KnownPayload::SessionCwdChanged(changed) => {
            if projection.shell_cwd.as_deref().unwrap_or(".") != changed.cwd {
                projection.external_sessions.clear();
            }
            projection.shell_cwd = Some(changed.cwd);
            if event.run_id.is_some() {
                let run = run_mut(projection, event)?;
                run.updated_at = event.timestamp;
            }
        }
        KnownPayload::PlanUpdated(plan) => {
            projection.plan = plan
                .steps
                .into_iter()
                .map(|step| PlanStepView {
                    title: step.title,
                    status: step.status,
                })
                .collect();
            projection.plan_note = plan.note;
            if event.run_id.is_some() {
                let run = run_mut(projection, event)?;
                run.updated_at = event.timestamp;
            }
        }
        KnownPayload::SkillChanged(changed) => {
            projection.transcript.push(TranscriptItem::System {
                summary: format!(
                    "skill.{}: {} ({})",
                    changed.action, changed.name, changed.scope
                ),
                event_id: event.event_id.clone(),
            });
        }
        _ => return Ok(false),
    }
    Ok(true)
}
