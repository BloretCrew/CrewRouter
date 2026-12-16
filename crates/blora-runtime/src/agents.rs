// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

#[cfg(test)]
use blora_events::SubagentSpawned;
use blora_events::{KnownPayload, NewEvent, SubagentCompleted, SubagentFailed, SubagentMessage};
use blora_storage::{
    AgentAdmission, AgentCancelRequest, AgentRecord, CreateSession, FollowUpReservation,
};
use blora_types::{AgentId, BloraError, CancelToken, Mode, Result, RunId, SessionId, TaskId};
use chrono::Utc;
use serde_json::Value;

#[cfg(test)]
use crate::coordinator::SubagentSpawnFault;
use crate::coordinator::{RunOptions, Runtime};
mod cancellation;
mod lifecycle;
mod roles;
pub(crate) mod summary;
use cancellation::child_was_cancelled;
use roles::{child_run_options, format_agent, normalize_role, resolve_role, subagent_brief};
use summary::summarize_for_parent;

pub const MAX_SUBAGENT_DEPTH: u32 = 2;
pub const MAX_RUNNING_CHILDREN: u32 = 3;
pub const SUBAGENT_TURNS: u32 = 6;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum AgentMessageRelationship {
    ParentChild,
    Sibling,
    Team(blora_types::TeamId),
    None,
}

impl AgentMessageRelationship {
    fn team_id(&self) -> Option<&blora_types::TeamId> {
        match self {
            Self::Team(team_id) => Some(team_id),
            _ => None,
        }
    }
}

pub(crate) fn format_agent_message_text(
    sender_session: &SessionId,
    text: impl AsRef<str>,
) -> String {
    format!("[agent message from {sender_session}]\n{}", text.as_ref())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SubagentCancel {
    Requested,
    AlreadyRequested,
    AlreadyTerminal,
}

#[derive(Clone, Debug)]
pub struct SubagentDetails {
    pub agent_id: AgentId,
    pub parent_session_id: SessionId,
    pub child_session_id: SessionId,
    pub workspace_path: String,
    pub role: String,
    pub status: String,
    pub summary: Option<String>,
    pub depth: u32,
    pub duration_ms: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub turns: u32,
    pub progress: Option<String>,
    pub cancel_requested: bool,
    pub owner_online: bool,
    pub team_dispatches: Vec<AgentTeamDispatch>,
    pub available_operations: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct AgentTeamDispatch {
    pub team_id: blora_types::TeamId,
    pub task_id: blora_types::TeamTaskId,
    pub status: String,
    pub attempt: u32,
    pub max_attempts: u32,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SubagentMetricsSnapshot {
    pub spawn_count: u64,
    pub spawn_latency_total_ms: u64,
    pub spawn_refusals: u64,
    pub running_count: u64,
    pub cancel_requests: u64,
    pub cancel_latency_total_ms: u64,
    pub resume_count: u64,
    pub summary_truncations: u64,
}

#[derive(Clone, Debug)]
pub struct AgentActivityItem {
    pub session_id: SessionId,
    pub sequence: u64,
    pub timestamp: chrono::DateTime<chrono::Utc>,
    pub event_type: String,
    pub summary: String,
    pub actor: blora_types::Actor,
}

#[derive(Debug, Default)]
pub(crate) struct SubagentMetrics {
    spawn_count: AtomicU64,
    spawn_latency_total_ms: AtomicU64,
    spawn_refusals: AtomicU64,
    running_count: AtomicU64,
    cancel_requests: AtomicU64,
    cancel_latency_total_ms: AtomicU64,
    resume_count: AtomicU64,
    summary_truncations: AtomicU64,
}

impl SubagentMetrics {
    fn snapshot(&self) -> SubagentMetricsSnapshot {
        SubagentMetricsSnapshot {
            spawn_count: self.spawn_count.load(Ordering::Relaxed),
            spawn_latency_total_ms: self.spawn_latency_total_ms.load(Ordering::Relaxed),
            spawn_refusals: self.spawn_refusals.load(Ordering::Relaxed),
            running_count: self.running_count.load(Ordering::Relaxed),
            cancel_requests: self.cancel_requests.load(Ordering::Relaxed),
            cancel_latency_total_ms: self.cancel_latency_total_ms.load(Ordering::Relaxed),
            resume_count: self.resume_count.load(Ordering::Relaxed),
            summary_truncations: self.summary_truncations.load(Ordering::Relaxed),
        }
    }
}

impl From<SubagentCancel> for () {
    fn from(_: SubagentCancel) {}
}

struct PreparedSubagent {
    agent_id: AgentId,
    child_session: SessionId,
    child_run: RunId,
    child_options: RunOptions,
    child_prompt: String,
    role: String,
    cancel: CancelToken,
    shutdown: CancelToken,
    resume_previous: Option<AgentRecord>,
    resume_admitted_at: Option<chrono::DateTime<Utc>>,
    trigger_message_id: Option<i64>,
}

impl Clone for PreparedSubagent {
    fn clone(&self) -> Self {
        Self {
            agent_id: self.agent_id.clone(),
            child_session: self.child_session.clone(),
            child_run: self.child_run.clone(),
            child_options: self.child_options.clone(),
            child_prompt: self.child_prompt.clone(),
            role: self.role.clone(),
            cancel: self.cancel.clone(),
            shutdown: self.shutdown.clone(),
            resume_previous: self.resume_previous.clone(),
            resume_admitted_at: self.resume_admitted_at,
            trigger_message_id: self.trigger_message_id,
        }
    }
}

impl Runtime {
    pub fn agent_message_metrics(
        &self,
        workspace_path: &str,
    ) -> Result<blora_storage::AgentMessageMetrics> {
        self.store.agent_message_metrics(workspace_path)
    }

    pub fn agent_run_duration_metrics(
        &self,
        workspace_path: &str,
    ) -> Result<blora_storage::AgentRunDurationMetrics> {
        self.store.agent_run_duration_metrics(workspace_path)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn manage_subagent_tool(
        &self,
        session_id: &SessionId,
        run_id: &blora_types::RunId,
        turn_id: &blora_types::TurnId,
        arguments: &Value,
        options: &RunOptions,
        cancel: &CancelToken,
    ) -> Result<String> {
        self.subagent_tool(session_id, run_id, turn_id, arguments, options, cancel)
    }

    pub(crate) fn handoff_tool(&self, session_id: &SessionId, arguments: &Value) -> Result<String> {
        self.record_subagent_handoff(session_id, arguments)
    }

    pub(crate) fn delegate_tool(
        &self,
        session_id: &SessionId,
        arguments: &Value,
        options: &RunOptions,
        cancel: &CancelToken,
    ) -> Result<String> {
        let prompt = arguments
            .get("prompt")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let role = arguments
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or("worker");
        self.spawn_subagent(session_id, role, prompt, options, cancel)
    }

    pub fn session_depth(&self, session_id: &SessionId) -> Result<u32> {
        let mut depth = 0;
        let mut current = self.store.session_parent(session_id)?;
        while let Some(parent) = current {
            depth += 1;
            if depth > 8 {
                break;
            }
            current = self.store.session_parent(&parent)?;
        }
        Ok(depth)
    }

    pub fn list_subagents(&self, session_id: &SessionId) -> Result<Vec<AgentRecord>> {
        self.store.list_agents(session_id)
    }

    /// Safe subagent metadata for session APIs. The runtime is the only layer
    /// that joins agent rows with child projections.
    pub fn list_subagent_details(
        &self,
        session_id: &SessionId,
        status: Option<&str>,
        include_descendants: bool,
    ) -> Result<Vec<SubagentDetails>> {
        let mut parents = vec![session_id.clone()];
        if include_descendants {
            let mut index = 0;
            while index < parents.len() && parents.len() < 256 {
                let parent = parents[index].clone();
                index += 1;
                for agent in self.store.list_agents(&parent)? {
                    if !parents.contains(&agent.child_session_id) {
                        parents.push(agent.child_session_id);
                    }
                }
            }
        }
        let mut out = Vec::new();
        for parent in parents {
            for agent in self.store.list_agents(&parent)? {
                if status.is_some_and(|status| agent.status != status) {
                    continue;
                }
                out.push(self.subagent_details(agent)?);
            }
        }
        out.sort_by_key(|agent| (agent.depth, agent.agent_id.to_string()));
        Ok(out)
    }

    pub fn subagent_metrics(&self) -> SubagentMetricsSnapshot {
        self.subagent_metrics.snapshot()
    }

    pub fn agent_activity(
        &self,
        root: &SessionId,
        after_session: Option<&SessionId>,
        after_sequence: u64,
        after_timestamp: Option<chrono::DateTime<chrono::Utc>>,
        limit: usize,
    ) -> Result<(Vec<AgentActivityItem>, bool)> {
        let mut sessions = vec![root.clone()];
        let mut index = 0;
        while index < sessions.len() && sessions.len() < 256 {
            let parent = sessions[index].clone();
            index += 1;
            for agent in self.store.list_agents(&parent)? {
                if !sessions.contains(&agent.child_session_id) {
                    sessions.push(agent.child_session_id);
                }
            }
        }
        let mut activity = Vec::new();
        for session in sessions {
            let mut after = if after_session.is_some_and(|cursor| cursor == &session) {
                after_sequence
            } else {
                0
            };
            loop {
                let events = self.store.load_events_after_limit(&session, after, 1_000)?;
                if events.is_empty() {
                    break;
                }
                let reached_end = events.len() < 1_000;
                for event in events {
                    after = event.sequence;
                    if event.visibility != blora_types::Visibility::User {
                        continue;
                    }
                    if let (Some(cursor_session), Some(cursor_timestamp)) =
                        (after_session, after_timestamp)
                    {
                        if session == *cursor_session
                            && (event.sequence < after_sequence
                                || (event.sequence == after_sequence
                                    && event.timestamp != cursor_timestamp))
                        {
                            continue;
                        }
                    }
                    let Ok(Some(payload)) = event.decode_payload() else {
                        continue;
                    };
                    let summary = match payload {
                        KnownPayload::SubagentSpawned(value) => {
                            format!("Agent {} spawned ({})", value.agent_id, value.role)
                        }
                        KnownPayload::SubagentResumed(value) => {
                            format!("Agent {} resumed", value.agent_id)
                        }
                        KnownPayload::SubagentResumeFailed(value) => {
                            format!("Agent {} resume failed", value.agent_id)
                        }
                        KnownPayload::AgentFollowUpTaskCreated(value) => format!(
                            "Follow-up task {} created for Agent {}",
                            value.task_id, value.agent_id
                        ),
                        KnownPayload::AgentFollowUpTaskCompleted(value) => format!(
                            "Follow-up task {} {} for Agent {}",
                            value.task_id, value.status, value.agent_id
                        ),
                        KnownPayload::AgentMessageQueued(value) => format!(
                            "{} message queued for Agent {}",
                            value.kind, value.target_agent_id
                        ),
                        KnownPayload::AgentMessageDelivered(value) => format!(
                            "Message {} delivered to Agent {}",
                            value.message_id, value.target_agent_id
                        ),
                        KnownPayload::AgentMessageRead(value) => format!(
                            "Message {} read by Agent {}",
                            value.message_id, value.target_agent_id
                        ),
                        KnownPayload::AgentMessageRejected(value) => format!(
                            "Message {} rejected for Agent {}",
                            value.message_id, value.target_agent_id
                        ),
                        KnownPayload::AgentMessageResponded(value) => format!(
                            "Agent {} responded to request {}",
                            value.target_agent_id, value.request_message_id
                        ),
                        KnownPayload::AgentMessageFailed(value) => format!(
                            "Agent {} failed request {}",
                            value.target_agent_id, value.request_message_id
                        ),
                        KnownPayload::SubagentCompleted(value) => {
                            format!("Agent {} completed", value.agent_id)
                        }
                        KnownPayload::SubagentFailed(value) => {
                            format!("Agent {} failed", value.agent_id)
                        }
                        KnownPayload::TeamTaskUpdated(value) => format!(
                            "Team task {} {} ({})",
                            value.task_id, value.action, value.status
                        ),
                        _ => continue,
                    };
                    activity.push(AgentActivityItem {
                        session_id: event.session_id,
                        sequence: event.sequence,
                        timestamp: event.timestamp,
                        event_type: event.event_type,
                        summary,
                        actor: event.actor,
                    });
                }
                if reached_end {
                    break;
                }
            }
        }
        activity.sort_by(|left, right| {
            (left.timestamp, left.session_id.as_str(), left.sequence).cmp(&(
                right.timestamp,
                right.session_id.as_str(),
                right.sequence,
            ))
        });
        if let (Some(cursor_session), Some(cursor_timestamp)) = (after_session, after_timestamp) {
            let cursor_event = self
                .store
                .load_events(cursor_session)?
                .into_iter()
                .find(|event| event.sequence == after_sequence);
            let cursor_found = cursor_event.is_some_and(|event| {
                event.sequence == after_sequence
                    && event.timestamp.timestamp_millis() == cursor_timestamp.timestamp_millis()
                    && event.visibility == blora_types::Visibility::User
                    && matches!(
                        event.event_type.as_str(),
                        "subagent.spawned"
                            | "subagent.resumed"
                            | "subagent.resume_failed"
                            | "agent.follow_up_task_created"
                            | "agent.follow_up_task_completed"
                            | "agent.message.queued"
                            | "agent.message.delivered"
                            | "agent.message.read"
                            | "agent.message.rejected"
                            | "agent.message.responded"
                            | "agent.message.failed"
                            | "subagent.completed"
                            | "subagent.failed"
                            | "team.task.updated"
                    )
            });
            if !cursor_found {
                return Err(BloraError::Other(format!(
                    "invalid activity cursor for session {cursor_session} at sequence {after_sequence}"
                )));
            }
            let cursor = (cursor_timestamp, cursor_session.as_str(), after_sequence);
            activity
                .retain(|item| (item.timestamp, item.session_id.as_str(), item.sequence) > cursor);
        } else if after_session.is_some() || after_sequence != 0 || after_timestamp.is_some() {
            return Err(BloraError::Other("incomplete activity cursor".to_owned()));
        }
        let page_limit = limit.clamp(1, 100);
        let has_more = activity.len() > page_limit;
        activity.truncate(page_limit);
        Ok((activity, has_more))
    }

    fn subagent_details(&self, agent: AgentRecord) -> Result<SubagentDetails> {
        let workspace_path = self.session_workspace_path(&agent.child_session_id)?;
        let projection = self.show_session(&agent.child_session_id).ok();
        let input_tokens = projection
            .as_ref()
            .map_or(0, |projection| projection.input_tokens);
        let output_tokens = projection
            .as_ref()
            .map_or(0, |projection| projection.output_tokens);
        let turns = projection.as_ref().map_or(0, |projection| {
            u32::try_from(
                projection
                    .transcript
                    .iter()
                    .filter(|item| matches!(item, blora_session::TranscriptItem::Assistant { .. }))
                    .count(),
            )
            .unwrap_or(u32::MAX)
        });
        let view = self
            .show_session(&agent.parent_session_id)?
            .subagents
            .into_iter()
            .find(|item| item.id == agent.id);
        let started_at = view
            .as_ref()
            .and_then(|item| item.spawned_at)
            .unwrap_or(agent.created_at);
        let progress = view.and_then(|item| item.progress);
        let team_dispatches = self
            .store
            .get_team_task_for_agent(&agent.id)?
            .map(|task| {
                vec![AgentTeamDispatch {
                    team_id: task.team_id,
                    task_id: task.id,
                    status: task.status,
                    attempt: task.attempt,
                    max_attempts: task.max_attempts,
                }]
            })
            .unwrap_or_default();
        let available_operations = match agent.status.as_str() {
            "running" => vec![
                "message".to_owned(),
                "steer".to_owned(),
                "cancel".to_owned(),
            ],
            "completed" | "failed" | "interrupted" => {
                vec!["resume".to_owned(), "follow_up".to_owned()]
            }
            _ => Vec::new(),
        };
        let end = if agent.status == "running" {
            Utc::now()
        } else {
            agent.updated_at
        };
        Ok(SubagentDetails {
            agent_id: agent.id,
            parent_session_id: agent.parent_session_id,
            child_session_id: agent.child_session_id,
            workspace_path,
            role: agent.role,
            status: agent.status,
            summary: agent.summary,
            depth: agent.depth,
            duration_ms: (end - started_at).num_milliseconds().max(0) as u64,
            input_tokens,
            output_tokens,
            turns,
            progress,
            cancel_requested: agent.cancel_requested,
            owner_online: agent.owner_pid.is_some_and(lifecycle::process_is_alive),
            team_dispatches,
            available_operations,
        })
    }

    fn prepare_subagent(
        &self,
        parent_session: &SessionId,
        role: &str,
        prompt: &str,
        options: &RunOptions,
        parent_cancel: &CancelToken,
    ) -> Result<PreparedSubagent> {
        let spawn_started = Instant::now();
        if self.subagent_shutdown.is_cancelled() {
            self.subagent_metrics
                .spawn_refusals
                .fetch_add(1, Ordering::Relaxed);
            return Err(BloraError::Cancelled);
        }
        if prompt.trim().is_empty() {
            self.subagent_metrics
                .spawn_refusals
                .fetch_add(1, Ordering::Relaxed);
            return Err(BloraError::Other(
                "subagent prompt must not be empty".to_owned(),
            ));
        }
        let role = normalize_role(role);
        let depth = self.session_depth(parent_session)? + 1;
        if depth > MAX_SUBAGENT_DEPTH {
            self.subagent_metrics
                .spawn_refusals
                .fetch_add(1, Ordering::Relaxed);
            return Err(BloraError::Policy(format!(
                "subagent depth {depth} exceeds {MAX_SUBAGENT_DEPTH}"
            )));
        }
        self.reconcile_stale_agents()?;
        let parent = self
            .show_session(parent_session)?
            .session
            .ok_or_else(|| BloraError::SessionNotFound(parent_session.to_string()))?;
        let role_spec = resolve_role(
            &parent.workspace_path,
            &role,
            &self.config.home,
            self.config.inherit_env,
        )?;
        let child_options = child_run_options(options, &role_spec, depth);
        let child_session = self.create_session(CreateSession {
            title: Some(format!("subagent:{role}")),
            workspace_path: parent.workspace_path.clone(),
            mode: if parent.mode == Mode::Imagine {
                Mode::Code
            } else {
                parent.mode
            },
            parent_session_id: Some(parent_session.clone()),
        })?;
        let agent_id = AgentId::generate();
        let record = AgentRecord {
            id: agent_id.clone(),
            parent_session_id: parent_session.clone(),
            child_session_id: child_session.clone(),
            role: role.clone(),
            depth,
            status: "running".to_owned(),
            budget_turns: role_spec.budget,
            workspace_read_only: child_options.read_only,
            summary: None,
            summary_delivered: false,
            owner_pid: Some(std::process::id()),
            cancel_requested: false,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        };
        #[cfg(test)]
        let spawn_event_allowed = {
            let mut fault = self
                .subagent_spawn_fault
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if *fault == SubagentSpawnFault::SpawnEvent {
                *fault = SubagentSpawnFault::None;
                false
            } else {
                true
            }
        };
        let admission = {
            let _workers = self
                .subagent_workers
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if self.subagent_shutdown.is_cancelled() {
                Err(BloraError::Cancelled)
            } else {
                #[cfg(test)]
                let event_prompt = spawn_event_allowed.then_some(prompt);
                #[cfg(not(test))]
                let event_prompt = Some(prompt);
                event_prompt
                    .ok_or_else(|| BloraError::Event("injected spawn event failure".to_owned()))
                    .and_then(|event_prompt| {
                        self.store.admit_spawned_agent(
                            &record,
                            MAX_RUNNING_CHILDREN,
                            self.config.limits.max_running_subagents.max(1),
                            event_prompt,
                        )
                    })
            }
        };
        let (admission, event) = match admission {
            Ok(admission) => admission,
            Err(error) => {
                self.subagent_metrics
                    .spawn_refusals
                    .fetch_add(1, Ordering::Relaxed);
                let _ = self.archive_session(&child_session);
                return Err(error);
            }
        };
        if !admission.is_admitted() {
            self.subagent_metrics
                .spawn_refusals
                .fetch_add(1, Ordering::Relaxed);
            let _ = self.archive_session(&child_session);
            return Err(admission_error(
                admission,
                self.config.limits.max_running_subagents,
            ));
        }
        let token = parent_cancel.child();
        self.subagent_cancels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(agent_id.clone(), token.clone());
        self.subagent_owners
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(
                child_session.clone(),
                (parent_session.clone(), role.clone()),
            );
        if let Some(event) = event {
            self.notify(&event);
        }
        self.subagent_metrics
            .spawn_count
            .fetch_add(1, Ordering::Relaxed);
        self.subagent_metrics
            .running_count
            .fetch_add(1, Ordering::Relaxed);
        self.subagent_metrics.spawn_latency_total_ms.fetch_add(
            u64::try_from(spawn_started.elapsed().as_millis()).unwrap_or(u64::MAX),
            Ordering::Relaxed,
        );
        let can_delegate = child_options.role_tool_allowed("subagent")
            || child_options.role_tool_allowed("delegate");
        Ok(PreparedSubagent {
            agent_id,
            child_session: child_session.clone(),
            child_run: RunId::generate(),
            child_options,
            child_prompt: subagent_brief(&role, &role_spec.duty, prompt, can_delegate),
            role: role.clone(),
            cancel: token,
            shutdown: self.subagent_shutdown.clone(),
            resume_previous: None,
            resume_admitted_at: None,
            trigger_message_id: None,
        })
    }

    fn finish_subagent(
        &self,
        prepared: PreparedSubagent,
        result: Result<blora_types::RunId>,
    ) -> Result<String> {
        let PreparedSubagent {
            agent_id,
            child_session,
            child_run,
            role,
            cancel,
            child_options,
            ..
        } = prepared;
        let control = self.store.get_agent(&agent_id).ok();
        let projection = self.show_session(&child_session).ok();
        let run_status = projection
            .as_ref()
            .and_then(|projection| projection.runs.iter().find(|run| run.id == child_run))
            .map(|run| run.status);
        let cancelled = child_was_cancelled(
            run_status,
            cancel.is_cancelled(),
            control.as_ref().map(|agent| agent.status.as_str()),
        );
        let last = projection.as_ref().and_then(|p| {
            p.transcript.iter().rev().find_map(|item| match item {
                blora_session::TranscriptItem::Assistant { text, .. } => Some(text.clone()),
                _ => None,
            })
        });
        let handoff = self
            .subagent_handoffs
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&child_session);
        let summary = handoff
            .or(last)
            .unwrap_or_else(|| "subagent finished without text".to_owned());
        let summary = self.summarize_parent_summary(
            &summary,
            self.config.limits.max_subagent_summary_chars,
            &child_session,
            child_options.passport_user_token.as_deref(),
        );
        let (input_tokens, output_tokens, turns) = projection
            .as_ref()
            .map(|p| {
                (
                    p.input_tokens,
                    p.output_tokens,
                    p.transcript
                        .iter()
                        .filter(|i| matches!(i, blora_session::TranscriptItem::Assistant { .. }))
                        .count() as u32,
                )
            })
            .unwrap_or_default();
        let failed_error = result.as_ref().err().map(ToString::to_string);
        let (status, payload, output) = if cancelled {
            (
                "cancelled",
                KnownPayload::SubagentFailed(SubagentFailed {
                    agent_id: agent_id.clone(),
                    error: "cancelled".to_owned(),
                    status: Some("cancelled".to_owned()),
                }),
                "cancelled".to_owned(),
            )
        } else if failed_error.is_none() {
            (
                "completed",
                KnownPayload::SubagentCompleted(SubagentCompleted {
                    agent_id: agent_id.clone(),
                    summary: Some(summary.clone()),
                    input_tokens,
                    output_tokens,
                    turns,
                }),
                summary.clone(),
            )
        } else {
            let error = self.summarize_parent_summary(
                &failed_error.unwrap_or_else(|| "subagent failed".to_owned()),
                self.config.limits.max_subagent_summary_chars,
                &child_session,
                child_options.passport_user_token.as_deref(),
            );
            (
                "failed",
                KnownPayload::SubagentFailed(SubagentFailed {
                    agent_id: agent_id.clone(),
                    error: error.clone(),
                    status: Some("failed".to_owned()),
                }),
                error,
            )
        };
        let team_completion =
            self.team_task_completion_event(&agent_id, &child_session, status, &output)?;
        let team_status = team_completion
            .as_ref()
            .map(|(team_status, _)| team_status.clone());
        let team_event = team_completion.map(|(_, event)| event);
        let completion = self.store.finish_agent_and_team_task_with_events(
            &agent_id,
            status,
            Some(&output),
            NewEvent::new(
                control
                    .as_ref()
                    .ok_or_else(|| BloraError::AgentNotFound(agent_id.to_string()))?
                    .parent_session_id
                    .clone(),
                payload,
            ),
            team_status.as_deref(),
            team_event,
            Some(&child_run),
            Utc::now(),
            control.as_ref().map(|agent| agent.updated_at),
        );
        let (agent_event, team_event) = match completion {
            Ok(events) => events,
            Err(error) => {
                let _ = self.store.finish_agent_if_running(
                    &agent_id,
                    "failed",
                    Some("failed to persist subagent completion"),
                    Utc::now(),
                );
                self.subagent_metrics
                    .running_count
                    .fetch_sub(1, Ordering::Relaxed);
                self.release_local_agent(&agent_id, &child_session);
                self.join_finished_subagents();
                return Err(error);
            }
        };
        self.subagent_metrics
            .running_count
            .fetch_sub(1, Ordering::Relaxed);
        self.release_local_agent(&agent_id, &child_session);
        if let Some(event) = agent_event.as_ref() {
            self.notify(event);
        }
        if let Some(event) = team_event.as_ref() {
            self.notify(event);
        }
        self.join_finished_subagents();
        Ok(format!(
            "<subagent role=\"{role}\" status=\"{status}\" workspace=\"shared\" turns=\"{turns}\" tokens=\"{}\">\n{output}\n</subagent>",
            input_tokens + output_tokens
        ))
    }

    pub fn spawn_subagent(
        &self,
        parent_session: &SessionId,
        role: &str,
        prompt: &str,
        options: &RunOptions,
        cancel: &CancelToken,
    ) -> Result<String> {
        let prepared = self.prepare_subagent(parent_session, role, prompt, options, cancel)?;
        let result = lifecycle::run_child_cancellable(self, &prepared);
        self.finish_subagent(prepared, result)
    }

    /// Start a child agent on its own thread and return its agent id immediately.
    pub fn spawn_subagent_background(
        &self,
        parent_session: &SessionId,
        role: &str,
        prompt: &str,
        options: &RunOptions,
    ) -> Result<String> {
        lifecycle::spawn_background_cancellable(
            self,
            parent_session,
            role,
            prompt,
            options,
            &CancelToken::new(),
        )
    }

    fn join_finished_subagents(&self) {
        let mut finished = {
            let mut workers = self
                .subagent_workers
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let ids = workers
                .iter()
                .filter_map(|(id, worker)| worker.is_finished().then_some(id.clone()))
                .collect::<Vec<_>>();
            ids.into_iter()
                .filter_map(|id| workers.remove(&id))
                .collect::<Vec<_>>()
        };
        let mut retiring = self
            .subagent_retiring
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut still_retiring = Vec::with_capacity(retiring.len());
        for worker in retiring.drain(..) {
            if worker.is_finished() {
                finished.push(worker);
            } else {
                still_retiring.push(worker);
            }
        }
        *retiring = still_retiring;
        drop(retiring);
        for worker in finished {
            if worker.join().is_err() {
                self.subagent_zombie
                    .store(true, std::sync::atomic::Ordering::SeqCst);
            }
        }
    }

    /// Resume a finished subagent with a new prompt, reusing its child session.
    pub fn resume_subagent(
        &self,
        agent_id: &AgentId,
        prompt: &str,
        options: &RunOptions,
    ) -> Result<String> {
        self.resume_subagent_with_run(agent_id, prompt, options)?;
        Ok(agent_id.to_string())
    }

    /// Schedule a new run in the existing child session and return its ID.
    pub fn resume_subagent_with_run(
        &self,
        agent_id: &AgentId,
        prompt: &str,
        options: &RunOptions,
    ) -> Result<RunId> {
        self.resume_subagent_with_trigger(agent_id, prompt, options, None)
    }

    fn resume_subagent_with_trigger(
        &self,
        agent_id: &AgentId,
        prompt: &str,
        options: &RunOptions,
        trigger_message_id: Option<i64>,
    ) -> Result<RunId> {
        if self.subagent_shutdown.is_cancelled() {
            return Err(BloraError::Cancelled);
        }
        if prompt.trim().is_empty() {
            return Err(BloraError::Other(
                "subagent resume needs a prompt".to_owned(),
            ));
        }
        self.reconcile_stale_agents()?;
        let agent = self.store.get_agent(agent_id)?;
        if agent.status == "running" {
            return Err(BloraError::IllegalTransition {
                from: "running".to_owned(),
                to: "resumed".to_owned(),
            });
        }
        let parent = self
            .show_session(&agent.parent_session_id)?
            .session
            .ok_or_else(|| BloraError::SessionNotFound(agent.parent_session_id.to_string()))?;
        let role_spec = resolve_role(
            &parent.workspace_path,
            &agent.role,
            &self.config.home,
            self.config.inherit_env,
        )?;
        let mut child_options = child_run_options(options, &role_spec, agent.depth);
        if agent.workspace_read_only {
            child_options.read_only = true;
            child_options.auto_approve = false;
            child_options.permission = Some(blora_policy::PermissionMode::Plan);
        }
        let workspace_read_only = child_options.read_only;
        let token = CancelToken::new();
        let child_run = RunId::generate();
        let resume_admitted_at = Utc::now();
        let prepared = PreparedSubagent {
            agent_id: agent.id.clone(),
            child_session: agent.child_session_id.clone(),
            child_run: child_run.clone(),
            child_prompt: subagent_brief(
                &agent.role,
                &role_spec.duty,
                prompt,
                child_options.role_tool_allowed("subagent")
                    || child_options.role_tool_allowed("delegate"),
            ),
            child_options,
            role: agent.role.clone(),
            cancel: token.clone(),
            shutdown: self.subagent_shutdown.clone(),
            resume_previous: Some(agent.clone()),
            resume_admitted_at: Some(resume_admitted_at),
            trigger_message_id,
        };
        let global_max = self.config.limits.max_running_subagents.max(1);
        let admission = {
            let _workers = self
                .subagent_workers
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if self.subagent_shutdown.is_cancelled() {
                return Err(BloraError::Cancelled);
            }
            self.store.admit_resumed_agent_if_terminal(
                agent_id,
                MAX_RUNNING_CHILDREN,
                global_max,
                std::process::id(),
                resume_admitted_at,
                workspace_read_only,
                Some((agent.updated_at, &child_run)),
            )?
        };
        if !admission.is_admitted() {
            self.subagent_metrics
                .spawn_refusals
                .fetch_add(1, Ordering::Relaxed);
            return Err(if admission == AgentAdmission::NotTerminal {
                BloraError::IllegalTransition {
                    from: "changed state".to_owned(),
                    to: "resumed".to_owned(),
                }
            } else {
                admission_error(admission, global_max)
            });
        }
        self.subagent_metrics
            .resume_count
            .fetch_add(1, Ordering::Relaxed);
        self.subagent_metrics
            .running_count
            .fetch_add(1, Ordering::Relaxed);
        self.subagent_owners
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(
                agent.child_session_id.clone(),
                (agent.parent_session_id.clone(), agent.role.clone()),
            );
        self.subagent_cancels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(agent.id.clone(), prepared.cancel.clone());
        self.launch_background_subagent(prepared)
    }

    /// Create a bounded follow-up run in a terminal agent's existing session.
    /// Role restrictions, workspace access, and resume admission remain those
    /// established for the original agent.
    pub fn follow_up_subagent_with_run(
        &self,
        agent_id: &AgentId,
        prompt: &str,
        options: &RunOptions,
    ) -> Result<RunId> {
        self.follow_up_subagent_with_task(
            agent_id,
            prompt,
            &TaskId::generate().to_string(),
            options,
        )
        .map(|(_, run)| run)
    }

    pub fn follow_up_subagent_with_task(
        &self,
        agent_id: &AgentId,
        prompt: &str,
        request_key: &str,
        options: &RunOptions,
    ) -> Result<(TaskId, RunId)> {
        if prompt.trim().is_empty() || request_key.trim().is_empty() {
            return Err(BloraError::Other(
                "follow-up prompt and request key are required".into(),
            ));
        }
        let agent = self.store.get_agent(agent_id)?;
        let input_hash = {
            use sha2::{Digest, Sha256};
            format!("{:x}", Sha256::digest(prompt.as_bytes()))
        };
        if let Some(existing) = self
            .store
            .get_agent_follow_up(&agent.parent_session_id, request_key)?
        {
            if existing.agent_id != *agent_id || existing.input_hash != input_hash {
                return Err(BloraError::IllegalTransition {
                    from: "request key already used".into(),
                    to: "different follow-up".into(),
                });
            }
            return Ok((existing.id, existing.run_id));
        }
        if self.subagent_shutdown.is_cancelled() {
            return Err(BloraError::Cancelled);
        }
        self.reconcile_stale_agents()?;
        let parent = self
            .show_session(&agent.parent_session_id)?
            .session
            .ok_or_else(|| BloraError::SessionNotFound(agent.parent_session_id.to_string()))?;
        let role_spec = resolve_role(
            &parent.workspace_path,
            &agent.role,
            &self.config.home,
            self.config.inherit_env,
        )?;
        let mut child_options = child_run_options(options, &role_spec, agent.depth);
        if agent.workspace_read_only {
            child_options.read_only = true;
            child_options.auto_approve = false;
            child_options.permission = Some(blora_policy::PermissionMode::Plan);
        }
        let workspace_read_only = child_options.read_only;
        let child_run = RunId::generate();
        let task_id = TaskId::generate();
        let admitted_at = Utc::now();
        let token = CancelToken::new();
        let prepared = PreparedSubagent {
            agent_id: agent.id.clone(),
            child_session: agent.child_session_id.clone(),
            child_run: child_run.clone(),
            child_prompt: subagent_brief(
                &agent.role,
                &role_spec.duty,
                prompt,
                child_options.role_tool_allowed("subagent")
                    || child_options.role_tool_allowed("delegate"),
            ),
            child_options,
            role: agent.role.clone(),
            cancel: token.clone(),
            shutdown: self.subagent_shutdown.clone(),
            resume_previous: Some(agent.clone()),
            resume_admitted_at: Some(admitted_at),
            trigger_message_id: None,
        };
        let reservation = self.store.reserve_agent_follow_up(
            &agent.parent_session_id,
            agent_id,
            &task_id,
            &child_run,
            request_key,
            &input_hash,
            admitted_at,
            MAX_RUNNING_CHILDREN,
            self.config.limits.max_running_subagents.max(1),
            std::process::id(),
            workspace_read_only,
        )?;
        let task = match reservation {
            FollowUpReservation::Created(task) => task,
            FollowUpReservation::Existing(task) => return Ok((task.id, task.run_id)),
            FollowUpReservation::InputConflict => {
                return Err(BloraError::IllegalTransition {
                    from: "request key already used".into(),
                    to: "different follow-up".into(),
                });
            }
            FollowUpReservation::AgentNotTerminal => {
                return Err(BloraError::IllegalTransition {
                    from: agent.status,
                    to: "follow_up".into(),
                });
            }
        };
        self.subagent_metrics
            .resume_count
            .fetch_add(1, Ordering::Relaxed);
        self.subagent_metrics
            .running_count
            .fetch_add(1, Ordering::Relaxed);
        self.subagent_owners
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(
                agent.child_session_id.clone(),
                (agent.parent_session_id.clone(), agent.role.clone()),
            );
        self.subagent_cancels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(agent.id.clone(), prepared.cancel.clone());
        match self.launch_background_subagent(prepared) {
            Ok(run) => Ok((task.id, run)),
            Err(error) => {
                let _ = self.store.update_agent_follow_up(
                    &task.id,
                    "failed",
                    Some(&error.to_string()),
                    Utc::now(),
                );
                Err(error)
            }
        }
    }

    pub fn get_follow_up_task(
        &self,
        owner_session: &SessionId,
        request_key: &str,
    ) -> Result<Option<blora_storage::AgentFollowUpTask>> {
        self.store.get_agent_follow_up(owner_session, request_key)
    }

    fn launch_background_subagent(&self, prepared: PreparedSubagent) -> Result<RunId> {
        let launch = lifecycle::launch_prepared(self, prepared.clone());
        if let Err(error) = launch {
            let rollback = prepared.resume_previous.as_ref().map(|previous| {
                self.store.restore_agent_after_resume_launch_failure(
                    &prepared.agent_id,
                    &previous.status,
                    previous.summary.as_deref(),
                    prepared
                        .resume_admitted_at
                        .expect("resume reservation timestamp"),
                    Utc::now(),
                    &error.to_string(),
                    prepared.trigger_message_id,
                )
            });
            self.release_local_agent(&prepared.agent_id, &prepared.child_session);
            self.subagent_metrics
                .running_count
                .fetch_sub(1, Ordering::Relaxed);
            if let Some(rollback) = rollback {
                if !rollback? {
                    self.store.update_agent(
                        &prepared.agent_id,
                        "failed",
                        Some("resume launch failed after conflicting transition"),
                        Utc::now(),
                    )?;
                }
            }
            if prepared.resume_previous.is_none() {
                self.store.finish_agent_with_event(
                    &prepared.agent_id,
                    "failed",
                    Some(&error.to_string()),
                    KnownPayload::SubagentFailed(SubagentFailed {
                        agent_id: prepared.agent_id.clone(),
                        error: error.to_string(),
                        status: Some("failed".to_owned()),
                    }),
                    Utc::now(),
                    None,
                )?;
            }
            return Err(error);
        }
        if let Some(previous) = prepared.resume_previous.as_ref() {
            let pending_messages = self.store.pending_agent_messages(&prepared.child_session)?;
            for item in pending_messages {
                if item.wake_requested {
                    let sender = item
                        .sender_session_id
                        .clone()
                        .unwrap_or_else(|| previous.parent_session_id.clone());
                    self.record_agent_message_dispatch(
                        &sender,
                        &prepared.child_session,
                        &prepared.agent_id,
                        item.message_team_id.as_ref(),
                        &item,
                    )?;
                }
            }
        }
        launch
    }

    /// Peek at completed subagent summaries awaiting delivery to the parent.
    pub fn pending_subagent_summaries(
        &self,
        parent_session: &SessionId,
    ) -> Result<Vec<(AgentId, String, String)>> {
        Ok(self
            .undelivered_subagents(parent_session)?
            .into_iter()
            .filter_map(|agent| Some((agent.id, agent.role, agent.summary?)))
            .collect())
    }

    pub(crate) fn undelivered_subagents(
        &self,
        parent_session: &SessionId,
    ) -> Result<Vec<AgentRecord>> {
        Ok(self
            .list_subagents(parent_session)?
            .into_iter()
            .filter(|agent| {
                agent.status == "completed" && !agent.summary_delivered && agent.summary.is_some()
            })
            .collect())
    }

    /// Mark a running subagent as cancelled and signal its run to stop.
    pub(crate) fn record_subagent_handoff(
        &self,
        session_id: &SessionId,
        args: &Value,
    ) -> Result<String> {
        let summary = args
            .get("summary")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if summary.is_empty() {
            return Err(BloraError::Other("handoff needs summary".to_owned()));
        }
        let files = args
            .get("files")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let text = if files.is_empty() {
            summary.to_owned()
        } else {
            format!("{summary}\n\nfiles:\n{files}")
        };
        if self.store.session_parent(session_id)?.is_some() {
            self.subagent_handoffs
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .insert(session_id.clone(), text.clone());
        }
        Ok(format!(
            "HANDOFF recorded. Stop calling tools and confirm you are done.\n{text}"
        ))
    }

    pub(crate) fn relay_subagent_progress(&self, child: &SessionId, text: &str) -> Result<()> {
        let text = self.redact_subagent_text(text, None);
        let text: String = text.trim().chars().take(400).collect();
        if text.is_empty() {
            return Ok(());
        }
        let Some(agent) = self.store.agent_for_child_session(child)? else {
            return Ok(());
        };
        if agent.status != "running" {
            return Ok(());
        }
        self.emit(
            &agent.parent_session_id,
            None,
            None,
            KnownPayload::SubagentMessage(SubagentMessage {
                agent_id: agent.id,
                text,
            }),
        )
    }

    pub fn cancel_subagent(&self, agent_id: &AgentId) -> Result<()> {
        let _: () = self.request_subagent_cancel(agent_id)?.into();
        Ok(())
    }

    /// Request cancellation without claiming the worker has already stopped.
    pub fn request_subagent_cancel(&self, agent_id: &AgentId) -> Result<SubagentCancel> {
        self.request_subagent_cancel_with_owner(agent_id)
            .map(|(outcome, _)| outcome)
    }

    /// Request cancellation and report whether the recorded worker process is alive.
    pub fn request_subagent_cancel_with_owner(
        &self,
        agent_id: &AgentId,
    ) -> Result<(SubagentCancel, bool)> {
        let local = self
            .subagent_cancels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(agent_id)
            .cloned();
        let (requested, owner_pid) = self.store.request_agent_cancel_status(agent_id)?;
        let outcome = match requested {
            AgentCancelRequest::Requested => SubagentCancel::Requested,
            AgentCancelRequest::AlreadyRequested => SubagentCancel::AlreadyRequested,
            AgentCancelRequest::AlreadyTerminal => SubagentCancel::AlreadyTerminal,
            AgentCancelRequest::NotFound => {
                return Err(BloraError::AgentNotFound(agent_id.to_string()));
            }
        };
        if matches!(
            outcome,
            SubagentCancel::Requested | SubagentCancel::AlreadyRequested
        ) && let Some(token) = local
        {
            token.cancel();
        }
        if outcome == SubagentCancel::Requested {
            self.subagent_metrics
                .cancel_requests
                .fetch_add(1, Ordering::Relaxed);
        }
        Ok((outcome, owner_pid.is_some_and(lifecycle::process_is_alive)))
    }

    fn summarize_parent_summary(
        &self,
        text: &str,
        max_chars: usize,
        child_session: &SessionId,
        passport_token: Option<&str>,
    ) -> String {
        let text = self.redact_subagent_text(text, passport_token);
        let bounded = summarize_for_parent(&text, max_chars, child_session);
        if bounded.chars().count() < text.trim().chars().count() {
            self.subagent_metrics
                .summary_truncations
                .fetch_add(1, Ordering::Relaxed);
        }
        bounded
    }

    fn redact_subagent_text(&self, text: &str, passport_token: Option<&str>) -> String {
        let provider_keys = [
            "BLORA_API_KEY",
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "GEMINI_API_KEY",
        ]
        .into_iter()
        .filter(|_| self.config.inherit_env)
        .filter_map(|name| std::env::var(name).ok());
        summary::redact_credentials(text, provider_keys.chain(passport_token.map(str::to_owned)))
    }

    pub(crate) fn record_summary_truncation(&self) {
        self.subagent_metrics
            .summary_truncations
            .fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn release_local_agent(&self, agent_id: &AgentId, child_session: &SessionId) {
        self.subagent_cancels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(agent_id);
        self.subagent_handoffs
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(child_session);
        self.subagent_owners
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(child_session);
    }

    pub fn send_agent_message(
        &self,
        sender_session: &SessionId,
        target_agent: &AgentId,
        key: &str,
        text: &str,
        delivery: &str,
        options: &RunOptions,
        _cancel: &CancelToken,
    ) -> Result<blora_storage::InboxItem> {
        self.send_structured_agent_message(
            sender_session,
            target_agent,
            key,
            "text",
            None,
            text,
            delivery,
            options,
            _cancel,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn send_structured_agent_message(
        &self,
        sender_session: &SessionId,
        target_agent: &AgentId,
        key: &str,
        kind: &str,
        correlation_id: Option<&str>,
        text: &str,
        delivery: &str,
        options: &RunOptions,
        _cancel: &CancelToken,
    ) -> Result<blora_storage::InboxItem> {
        if kind.is_empty()
            || kind.len() > 64
            || kind.chars().any(|character| character.is_control())
        {
            return Err(BloraError::Other(format!(
                "agent message kind must be 1..=64 bytes without control characters: {kind}"
            )));
        }
        if correlation_id.is_some_and(|value| value.trim().is_empty() || value.len() > 256) {
            return Err(BloraError::Other(
                "correlation_id must be 1..=256 bytes".to_owned(),
            ));
        }
        if !matches!(delivery, "queue" | "wake") {
            return Err(BloraError::Other(
                "delivery must be queue or wake".to_owned(),
            ));
        }
        if key.trim().is_empty()
            || key.len() > 256
            || text.trim().is_empty()
            || text.chars().count() > 20_000
        {
            return Err(BloraError::Other(
                "message key must be 1..=256 bytes and text must be 1..=20000 characters"
                    .to_owned(),
            ));
        }
        let sender_projection = self.show_session(sender_session)?;
        let sender_workspace = sender_projection
            .session
            .as_ref()
            .ok_or_else(|| BloraError::SessionNotFound(sender_session.to_string()))?
            .workspace_path
            .clone();
        if sender_projection.harness != blora_types::HarnessKind::Blora {
            return Err(BloraError::Policy(
                "agent messages require Blora sessions".to_owned(),
            ));
        }
        let target = self.store.get_agent(target_agent)?;
        if target.cancel_requested {
            return Err(BloraError::IllegalTransition {
                from: "cancel requested".to_owned(),
                to: "message accepted".to_owned(),
            });
        }
        if self.show_session(&target.child_session_id)?.harness != blora_types::HarnessKind::Blora {
            return Err(BloraError::Policy(
                "agent messages require Blora sessions".to_owned(),
            ));
        }
        let sender_agent = self.store.agent_for_child_session(sender_session)?;
        if sender_session == &target.child_session_id {
            return Err(BloraError::Policy(
                "an agent cannot send a message to itself".to_owned(),
            ));
        }
        if let Some(sender_agent) = sender_agent.as_ref() {
            if sender_agent.status != "running" || sender_agent.cancel_requested {
                return Err(BloraError::Policy(
                    "only a running agent may send messages".to_owned(),
                ));
            }
        }
        let relationship = self.agent_message_authorization(sender_session, &target)?;
        if relationship == AgentMessageRelationship::None {
            let target_workspace = self.session_workspace_path(&target.child_session_id)?;
            if !same_workspace(&sender_workspace, &target_workspace) {
                return Err(BloraError::Policy(
                    "agent messages require the same workspace".to_owned(),
                ));
            }
            if sender_session == &target.child_session_id {
                return Err(BloraError::Policy(
                    "an agent cannot send a message to itself".to_owned(),
                ));
            }
            return Err(BloraError::Policy(
                "sender and target are not linked subagents or members of the same team".to_owned(),
            ));
        }
        let team = relationship.team_id().cloned();
        if matches!(
            target.status.as_str(),
            "failed" | "cancelled" | "interrupted" | "archived"
        ) && !(delivery == "wake" && target.status == "failed")
        {
            return Err(BloraError::IllegalTransition {
                from: target.status,
                to: "message accepted".to_owned(),
            });
        }
        if target.status != "running" && delivery == "queue" {
            return Err(BloraError::IllegalTransition {
                from: target.status,
                to: "message accepted".to_owned(),
            });
        }
        let sender_id = sender_agent.as_ref().map(|agent| &agent.id);
        let sender_session_for_event = sender_session.clone();
        let target_session_for_event = target.child_session_id.clone();
        let target_agent_for_event = target.id.clone();
        let sender_agent_for_event = sender_id.cloned();
        let team_for_event = team.clone();
        let text_for_event = text.to_owned();
        let kind_for_event = kind.to_owned();
        let correlation_id_for_event = correlation_id.map(str::to_owned);
        let sender_session_for_queue_event = sender_session_for_event.clone();
        let (item, queued_event) = self.store.insert_agent_message(
            &target.child_session_id,
            sender_session,
            sender_id,
            target_agent,
            team.as_ref(),
            key,
            text,
            delivery == "wake",
            kind,
            correlation_id,
            Box::new(move |message_id| {
                KnownPayload::AgentMessageQueued(blora_events::AgentMessage {
                    message_id,
                    schema_version: 1,
                    correlation_id: correlation_id_for_event,
                    kind: kind_for_event,
                    sender_session_id: sender_session_for_queue_event,
                    sender_agent_id: sender_agent_for_event,
                    target_session_id: target_session_for_event,
                    target_agent_id: target_agent_for_event,
                    team_id: team_for_event,
                    summary: text_for_event.chars().take(160).collect(),
                    text: Some(text_for_event),
                    reason: None,
                })
            }),
        )?;
        if item.text != text {
            return Err(BloraError::storage(
                "agent message idempotency key conflict",
            ));
        }
        if let Some(event) = queued_event.as_ref() {
            self.notify(event);
        }
        let newly_queued = queued_event.is_some();
        if delivery == "wake" && !newly_queued && item.status != "pending" {
            return Ok(item);
        }
        if delivery == "wake" {
            let current = self.store.get_agent(target_agent)?;
            if current.status == "completed" || current.status == "failed" {
                let prompt = "You have pending agent messages. Read and respond to each in order.";
                self.resume_subagent_with_trigger(target_agent, prompt, options, Some(item.id))?;
            } else if current.status != "running" {
                return Err(BloraError::IllegalTransition {
                    from: current.status,
                    to: "message accepted".to_owned(),
                });
            } else {
                let _ = self.force_interrupt_subagent_turn(&target.child_session_id);
            }
        }
        let latest = self
            .store
            .get_agent_message(item.id)?
            .ok_or_else(|| BloraError::storage("queued agent message disappeared"))?;
        Ok(latest)
    }

    pub(crate) fn record_agent_message_dispatch(
        &self,
        sender_session: &SessionId,
        target_session: &SessionId,
        target_agent: &AgentId,
        team: Option<&blora_types::TeamId>,
        item: &blora_storage::InboxItem,
    ) -> Result<()> {
        let run_id = self.last_paused_run(target_session)?;
        let turn_id = blora_types::TurnId::generate();
        let event = NewEvent::new(
            target_session.clone(),
            KnownPayload::UserInput(blora_events::UserInput {
                text: format_agent_message_text(sender_session, item.text.clone()),
                attachments: Vec::new(),
            }),
        );
        let mut event = if let Some(run_id) = run_id {
            event.with_run(run_id).with_turn(turn_id)
        } else {
            event
        };
        event.metadata.insert(
            "agent_message_source".to_owned(),
            serde_json::json!({
                "message_id": item.id,
                "sender_session_id": sender_session,
                "target_agent_id": target_agent,
                "team_id": team,
            }),
        );
        if let Some(events) = self.store.deliver_agent_message(item.id, event)? {
            for event in &events {
                self.notify(event);
            }
        }
        Ok(())
    }

    pub(crate) fn signal_subagent_message(&self, session: &SessionId) -> bool {
        let token = self
            .sampling
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(session)
            .cloned();
        let Some(token) = token else {
            return false;
        };
        token.cancel();
        true
    }

    fn force_interrupt_subagent_turn(&self, session: &SessionId) -> bool {
        let token = self
            .sampling
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(session)
            .cloned();
        let Some(token) = token else {
            return false;
        };
        token.cancel();
        true
    }

    pub(crate) fn agent_message_authorization(
        &self,
        sender_session: &SessionId,
        target: &blora_storage::AgentRecord,
    ) -> Result<AgentMessageRelationship> {
        let Some(sender_workspace) = self.session_workspace_path(sender_session).ok() else {
            return Ok(AgentMessageRelationship::None);
        };
        let target_workspace = self.session_workspace_path(&target.child_session_id)?;
        if !same_workspace(&sender_workspace, &target_workspace) {
            return Ok(AgentMessageRelationship::None);
        }
        if sender_session == &target.child_session_id {
            return Ok(AgentMessageRelationship::None);
        }
        if sender_session == &target.parent_session_id {
            return Ok(AgentMessageRelationship::ParentChild);
        }
        let sender_agent = self.store.agent_for_child_session(sender_session)?;
        if let Some(sender_agent) = sender_agent.as_ref() {
            if sender_agent.id != target.id {
                if let Some(team_id) =
                    self.shared_active_team(&sender_workspace, &sender_agent.id, &target.id)?
                {
                    return Ok(AgentMessageRelationship::Team(team_id));
                }
                if sender_agent.parent_session_id == target.parent_session_id {
                    return Ok(AgentMessageRelationship::Sibling);
                }
            }
        }
        Ok(AgentMessageRelationship::None)
    }

    pub(crate) fn shared_active_team(
        &self,
        workspace: &str,
        left: &AgentId,
        right: &AgentId,
    ) -> Result<Option<blora_types::TeamId>> {
        let workspace_teams = self.store.team_agent_ids(&canonical_workspace(workspace))?;
        for (team_id, member) in &workspace_teams {
            if member != right {
                continue;
            }
            let left_is_member = workspace_teams
                .iter()
                .any(|(candidate, agent)| candidate == team_id && agent == left);
            if left_is_member
                && self.store.agent_is_active_in_team(team_id, left)?
                && self.store.agent_is_active_in_team(team_id, right)?
            {
                return Ok(Some(team_id.clone()));
            }
        }
        Ok(None)
    }

    pub(crate) fn agent_message_visible_for_sender_session(
        &self,
        agent_id: &AgentId,
        session_id: &SessionId,
    ) -> Result<Option<(SessionId, Option<blora_types::TeamId>)>> {
        let agent = self.store.get_agent(agent_id)?;
        let sender_agent = self.store.agent_for_child_session(session_id)?;
        let relationship = self.agent_message_authorization(session_id, &agent)?;
        Ok(match relationship {
            AgentMessageRelationship::ParentChild => Some((agent.parent_session_id.clone(), None)),
            AgentMessageRelationship::Sibling => {
                sender_agent.map(|sender| (sender.child_session_id, None))
            }
            AgentMessageRelationship::Team(team_id) => {
                sender_agent.map(|sender| (sender.child_session_id, Some(team_id)))
            }
            AgentMessageRelationship::None => None,
        })
    }

    pub fn agent_message_visibility_scope(
        &self,
        agent_id: &AgentId,
        sessions: &[SessionId],
    ) -> Result<(Vec<SessionId>, Vec<blora_types::TeamId>)> {
        let mut visible_sessions = Vec::new();
        let mut team_ids = Vec::new();
        for session in sessions {
            if let Some((visible_session, team)) =
                self.agent_message_visible_for_sender_session(agent_id, session)?
            {
                visible_sessions.push(visible_session);
                if let Some(team) = team {
                    team_ids.push(team);
                }
            }
        }
        visible_sessions.sort_by(|left, right| left.as_str().cmp(right.as_str()));
        visible_sessions.dedup();
        team_ids.sort_by(|left, right| left.as_str().cmp(right.as_str()));
        team_ids.dedup();
        Ok((visible_sessions, team_ids))
    }

    pub fn agent_messages(
        &self,
        agent: &AgentId,
        status: Option<&str>,
        after: i64,
        limit: usize,
    ) -> Result<Vec<blora_storage::InboxItem>> {
        if status.is_some_and(|status| {
            !matches!(
                status,
                "pending" | "delivered" | "read" | "responded" | "rejected" | "failed"
            )
        }) {
            return Err(BloraError::Other(
                "unsupported agent message status".to_owned(),
            ));
        }
        self.store
            .list_agent_messages(agent, status, after.max(0), limit.clamp(1, 100))
    }

    pub fn mark_agent_message_read(&self, agent_id: &AgentId, message_id: i64) -> Result<bool> {
        let agent = self.store.get_agent(agent_id)?;
        let Some(message) = self.store.get_agent_message(message_id)? else {
            return Ok(false);
        };
        if message.target_agent_id.as_ref() != Some(&agent.id) {
            return Ok(false);
        }
        if message.status == "read" {
            return Ok(false);
        }
        if message.status != "delivered" {
            return Ok(false);
        }
        let workspace = self.session_workspace_path(&agent.child_session_id)?;
        let teams = self
            .store
            .team_agent_ids(&canonical_workspace(&workspace))?;
        let mut active_teams = Vec::new();
        for (team, _) in teams.iter().filter(|(_, member)| member == agent_id) {
            if self.store.agent_is_active_in_team(team, agent_id)? {
                active_teams.push(team.clone());
            }
        }
        if let (Some(team_id), Some(sender_session), Some(sender_agent)) = (
            message.message_team_id.as_ref(),
            message.sender_session_id.as_ref(),
            message.sender_agent_id.as_ref(),
        ) {
            let relationship = self.agent_message_authorization(sender_session, &agent)?;
            let sender_still_active = self.store.agent_is_active_in_team(team_id, sender_agent)?;
            let target_still_active = self.store.agent_is_active_in_team(team_id, agent_id)?;
            if !active_teams.contains(team_id)
                || !sender_still_active
                || !target_still_active
                || matches!(relationship, AgentMessageRelationship::None)
                || relationship.team_id() != Some(team_id)
            {
                return Ok(false);
            }
        }
        if let Some(event) =
            self.store
                .mark_agent_message_read_for_agent(message_id, agent_id, &active_teams)?
        {
            self.notify(&event);
            Ok(true)
        } else {
            Ok(false)
        }
    }

    pub fn respond_to_agent_message(
        &self,
        responder: &AgentId,
        request_id: i64,
        response_key: &str,
        response_text: Option<&str>,
        failure_reason: Option<&str>,
    ) -> Result<bool> {
        let agent = self.store.get_agent(responder)?;
        if agent.status != "running" || agent.cancel_requested {
            return Err(BloraError::IllegalTransition {
                from: agent.status,
                to: "respond to agent message".to_owned(),
            });
        }
        if let Some(message) = self.store.get_agent_message(request_id)? {
            if message.target_agent_id.as_ref() != Some(responder) {
                return Err(BloraError::Policy(
                    "response agent does not match the request recipient".to_owned(),
                ));
            }
            if let (Some(team_id), Some(sender_session), Some(sender_agent)) = (
                message.message_team_id.as_ref(),
                message.sender_session_id.as_ref(),
                message.sender_agent_id.as_ref(),
            ) {
                let relationship = self.agent_message_authorization(sender_session, &agent)?;
                if relationship.team_id() != Some(team_id)
                    || !self.store.agent_is_active_in_team(team_id, sender_agent)?
                    || !self.store.agent_is_active_in_team(team_id, responder)?
                {
                    return Err(BloraError::Policy(
                        "team dispatch ended before the response was accepted".to_owned(),
                    ));
                }
            }
        }
        let responder_session = agent.child_session_id.clone();
        let is_response = response_text.is_some();
        let outcome = self.store.complete_agent_message_response(
            request_id,
            &responder_session,
            response_key,
            response_text,
            failure_reason,
            Box::new(move |payload| {
                if is_response {
                    KnownPayload::AgentMessageResponded(payload)
                } else {
                    KnownPayload::AgentMessageFailed(payload)
                }
            }),
        )?;
        if let Some((_, event)) = outcome {
            self.notify(&event);
            let request = self
                .store
                .get_agent_message(request_id)?
                .ok_or_else(|| BloraError::storage("responded request disappeared"))?;
            if let (Some(requester), Some(requester_session)) = (
                request.sender_agent_id.as_ref(),
                request.sender_session_id.as_ref(),
            ) {
                let _ = self.signal_subagent_message(requester_session);
                if let Ok(record) = self.store.get_agent(requester)
                    && record.status != "running"
                {
                    let _ = self.agent_message_wakeup(requester);
                }
            }
            Ok(true)
        } else {
            Ok(false)
        }
    }

    /// Read a message by its durable queue identifier. Used by authenticated
    /// adapters that need to establish delivery before recording a read receipt.
    pub fn get_agent_message(&self, message_id: i64) -> Result<Option<blora_storage::InboxItem>> {
        self.store.get_agent_message(message_id)
    }

    pub fn record_agent_message_delivered(
        &self,
        message_id: i64,
        sender_session: &SessionId,
        target_agent: &AgentId,
    ) -> Result<bool> {
        let item = self
            .store
            .get_agent_message(message_id)?
            .ok_or_else(|| BloraError::Other("agent message not found".to_owned()))?;
        if item.target_agent_id.as_ref() != Some(target_agent) {
            return Ok(false);
        }
        let before = item.status == "delivered";
        if item.sender_session_id.as_ref() != Some(sender_session) {
            return Err(BloraError::Policy(
                "message delivery sender does not match the queued message".to_owned(),
            ));
        }
        if !before {
            self.store.record_agent_message_delivered(message_id)?;
        }
        Ok(!before
            && self
                .store
                .get_agent_message(message_id)?
                .is_some_and(|item| item.status == "delivered"))
    }

    /// Record delivery for API integrations using the same canonical event
    /// transaction as background message delivery.
    pub fn deliver_agent_message(
        &self,
        sender_session: &SessionId,
        target_session: &SessionId,
        target_agent: &AgentId,
        team: Option<&blora_types::TeamId>,
        item: &blora_storage::InboxItem,
    ) -> Result<()> {
        self.record_agent_message_dispatch(sender_session, target_session, target_agent, team, item)
    }

    pub fn agent_messages_for_session(
        &self,
        agent_id: &AgentId,
        session_id: &SessionId,
        status: Option<&str>,
        after: i64,
        limit: usize,
    ) -> Result<Vec<blora_storage::InboxItem>> {
        if status.is_some_and(|status| {
            !matches!(
                status,
                "pending" | "delivered" | "read" | "responded" | "rejected" | "failed"
            )
        }) {
            return Err(BloraError::Other(
                "unsupported agent message status".to_owned(),
            ));
        }
        let Some((visible_session, team)) =
            self.agent_message_visible_for_sender_session(agent_id, session_id)?
        else {
            return Ok(Vec::new());
        };
        let target = self.store.get_agent(agent_id)?;
        let sessions = [
            visible_session,
            target.parent_session_id,
            target.child_session_id,
        ];
        let active_teams = match team.as_ref() {
            Some(team) => vec![team.clone()],
            None => Vec::new(),
        };
        self.store.list_visible_agent_messages(
            agent_id,
            &sessions,
            &active_teams,
            status,
            after.max(0),
            limit.clamp(1, 100),
        )
    }

    pub fn agent_message_wakeup(&self, agent: &AgentId) -> Result<bool> {
        let record = self.store.get_agent(agent)?;
        let has_pending_wake = self
            .store
            .pending_agent_messages(&record.child_session_id)?
            .iter()
            .any(|message| message.wake_requested);
        if record.status == "running" || !has_pending_wake {
            return Ok(false);
        }
        self.resume_subagent_with_run(
            agent,
            "You have pending agent messages. Read and respond to each in order.",
            &RunOptions::default(),
        )?;
        Ok(true)
    }

    /// Resume idle subagents that have durable wake messages after process recovery.
    pub fn recover_agent_message_wakeups(&self) -> Result<usize> {
        let mut resumed = 0;
        for agent in self.store.list_agents_for_message_wakeup()? {
            match self.agent_message_wakeup(&agent.id) {
                Ok(true) => resumed += 1,
                Ok(false) => {}
                Err(BloraError::AgentCapacity(_)) | Err(BloraError::IllegalTransition { .. }) => {}
                Err(error) => return Err(error),
            }
        }
        Ok(resumed)
    }

    /// Queue a steering message for a running subagent. It is delivered as the
    /// next user turn in the child session.
    pub fn steer_subagent(&self, agent_id: &AgentId, message: &str) -> Result<()> {
        self.queue_subagent_steer(agent_id, message)?
            .ok_or_else(|| {
                BloraError::Other(format!("subagent {agent_id} is not accepting messages"))
            })?;
        Ok(())
    }

    pub fn queue_subagent_steer(&self, agent_id: &AgentId, message: &str) -> Result<Option<i64>> {
        let message = message.trim();
        if message.is_empty() {
            return Err(BloraError::Other(
                "steering message must not be empty".to_owned(),
            ));
        }
        self.store.queue_agent_steer(agent_id, message)
    }

    /// Wait for a subagent to leave `running`, up to `timeout`.
    pub fn wait_subagent(&self, agent_id: &AgentId, timeout: Duration) -> Result<String> {
        let deadline = Instant::now() + timeout;
        loop {
            let agent = self.store.get_agent(agent_id)?;
            if agent.status != "running" {
                return Ok(format!(
                    "{} {} (shared workspace) {}",
                    agent.id,
                    agent.status,
                    agent.summary.unwrap_or_default()
                ));
            }
            if Instant::now() >= deadline {
                return Ok(format!("{} still running (timeout)", agent.id));
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    #[allow(clippy::too_many_arguments)]

    pub(crate) fn agent_message_tool(
        &self,
        sender: &SessionId,
        arguments: &Value,
        options: &RunOptions,
        cancel: &CancelToken,
    ) -> Result<String> {
        let action = arguments
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or("send");
        if action == "respond" || action == "fail" {
            let request_id = arguments
                .get("message_id")
                .and_then(Value::as_i64)
                .ok_or_else(|| BloraError::Other("response needs numeric message_id".to_owned()))?;
            let response = arguments.get("message").and_then(Value::as_str);
            let reason = arguments.get("reason").and_then(Value::as_str);
            let key = arguments
                .get("response_key")
                .and_then(Value::as_str)
                .ok_or_else(|| BloraError::Other("response needs response_key".to_owned()))?;
            let responder = self.store.agent_for_child_session(sender)?.ok_or_else(|| {
                BloraError::Policy("only an agent session can respond".to_owned())
            })?;
            let recorded = self.respond_to_agent_message(
                &responder.id,
                request_id,
                key,
                if action == "respond" { response } else { None },
                if action == "fail" { reason } else { None },
            )?;
            return Ok(if recorded {
                "response recorded"
            } else {
                "response already recorded"
            }
            .to_owned());
        }
        if action == "read" {
            let sender_agent = self.store.agent_for_child_session(sender)?;
            let recipient = arguments
                .get("target_agent_id")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    BloraError::Other("agent_message read needs target_agent_id".to_owned())
                })
                .and_then(AgentId::parse)?;
            if sender_agent
                .as_ref()
                .is_none_or(|sender| sender.id != recipient)
            {
                return Err(BloraError::Policy(
                    "read receipt must be issued by the message recipient".to_owned(),
                ));
            }
            let target = arguments
                .get("target_agent_id")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    BloraError::Other("agent_message read needs target_agent_id".to_owned())
                })
                .and_then(AgentId::parse)?;
            let message_id = arguments
                .get("message_id")
                .and_then(Value::as_i64)
                .ok_or_else(|| {
                    BloraError::Other("agent_message read needs numeric message_id".to_owned())
                })?;
            return Ok(if self.mark_agent_message_read(&target, message_id)? {
                format!("message {message_id} marked read")
            } else {
                format!("message {message_id} is not awaiting a read receipt")
            });
        }
        if action != "send" {
            return Err(BloraError::Other(
                "agent_message action must be send, read, respond or fail".to_owned(),
            ));
        }
        let target = arguments
            .get("target_agent_id")
            .and_then(Value::as_str)
            .ok_or_else(|| BloraError::Other("agent_message needs target_agent_id".to_owned()))
            .and_then(AgentId::parse)?;
        let message = arguments
            .get("message")
            .and_then(Value::as_str)
            .ok_or_else(|| BloraError::Other("agent_message needs message".to_owned()))?;
        let key = arguments
            .get("message_id")
            .and_then(Value::as_str)
            .ok_or_else(|| BloraError::Other("agent_message needs message_id".to_owned()))?;
        let delivery = arguments
            .get("delivery")
            .and_then(Value::as_str)
            .unwrap_or("queue");
        let kind = arguments
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("text");
        let correlation_id = arguments.get("correlation_id").and_then(Value::as_str);
        let item = self.send_structured_agent_message(
            sender,
            &target,
            key,
            kind,
            correlation_id,
            message,
            delivery,
            options,
            cancel,
        )?;
        Ok(format!(
            "message {} to {} is {}",
            item.id, target, item.status
        ))
    }

    pub(crate) fn subagent_tool(
        &self,
        session_id: &SessionId,
        run_id: &blora_types::RunId,
        turn_id: &blora_types::TurnId,
        arguments: &Value,
        options: &RunOptions,
        cancel: &CancelToken,
    ) -> Result<String> {
        let action = arguments
            .get("action")
            .and_then(Value::as_str)
            .ok_or_else(|| BloraError::Other("subagent needs action".to_owned()))?;
        let agent_id = arguments
            .get("agent_id")
            .and_then(Value::as_str)
            .map(AgentId::parse)
            .transpose()?;
        if let Some(id) = agent_id.as_ref()
            && !matches!(action, "spawn" | "list")
            && self.get_subagent(id)?.parent_session_id != *session_id
        {
            return Err(BloraError::Policy(format!(
                "subagent {id} is not a child of this session"
            )));
        }
        match action {
            "spawn" => {
                let role = arguments
                    .get("role")
                    .and_then(Value::as_str)
                    .unwrap_or("worker");
                let prompt = arguments
                    .get("prompt")
                    .and_then(Value::as_str)
                    .filter(|prompt| !prompt.trim().is_empty())
                    .ok_or_else(|| BloraError::Other("subagent spawn needs prompt".to_owned()))?;
                let background = arguments
                    .get("background")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                if background {
                    let prepared =
                        self.prepare_subagent(session_id, role, prompt, options, cancel)?;
                    let child = prepared.child_session.clone();
                    let agent_id = prepared.agent_id.clone();
                    self.launch_background_subagent(prepared)?;
                    Ok(format!(
                        "spawned subagent {agent_id} in background (session {child}, shared workspace)"
                    ))
                } else {
                    self.spawn_subagent(session_id, role, prompt, options, cancel)
                }
            }
            "list" => {
                let agents = self.list_subagents(session_id)?;
                if agents.is_empty() {
                    return Ok("(no subagents)".to_owned());
                }
                Ok(agents
                    .iter()
                    .map(format_agent)
                    .collect::<Vec<_>>()
                    .join("\n"))
            }
            "send" => {
                let id = require_agent_id(agent_id)?;
                let message = arguments
                    .get("message")
                    .and_then(Value::as_str)
                    .filter(|message| !message.trim().is_empty())
                    .ok_or_else(|| BloraError::Other("subagent send needs message".to_owned()))?;
                self.steer_subagent(&id, message)?;
                self.emit(
                    session_id,
                    Some(run_id),
                    Some(turn_id),
                    KnownPayload::SubagentMessage(SubagentMessage {
                        agent_id: id.clone(),
                        text: message.to_owned(),
                    }),
                )?;
                Ok(format!("sent message to {id}"))
            }
            "wait" => {
                let id = require_agent_id(agent_id)?;
                let timeout = arguments
                    .get("timeout_seconds")
                    .and_then(Value::as_u64)
                    .map_or(60, |value| value.clamp(1, 600));
                self.wait_subagent(&id, Duration::from_secs(timeout))
            }
            "resume" => {
                let id = require_agent_id(agent_id)?;
                let prompt = arguments
                    .get("prompt")
                    .and_then(Value::as_str)
                    .filter(|prompt| !prompt.trim().is_empty())
                    .ok_or_else(|| BloraError::Other("subagent resume needs prompt".to_owned()))?;
                self.resume_subagent(&id, prompt, options)
                    .map(|id| format!("resumed subagent {id}"))
            }
            "close" => {
                let id = require_agent_id(agent_id)?;
                let status = match self.request_subagent_cancel(&id)? {
                    SubagentCancel::Requested => "cancellation requested",
                    SubagentCancel::AlreadyRequested => "cancellation already requested",
                    SubagentCancel::AlreadyTerminal => "already terminal",
                };
                Ok(format!("subagent {id}: {status}"))
            }
            "status" => {
                let id = require_agent_id(agent_id)?;
                Ok(format_agent(&self.get_subagent(&id)?))
            }
            other => Err(BloraError::Other(format!(
                "unknown subagent action: {other}"
            ))),
        }
    }
}

fn require_agent_id(id: Option<AgentId>) -> Result<AgentId> {
    id.ok_or_else(|| BloraError::Other("subagent action needs agent_id".to_owned()))
}

pub(crate) fn same_workspace(left: &str, right: &str) -> bool {
    if left == right {
        return true;
    }
    match (canonical_workspace(left), canonical_workspace(right)) {
        (left, right) => left == right,
    }
}

pub(crate) fn canonical_workspace(workspace: &str) -> String {
    std::path::Path::new(workspace)
        .canonicalize()
        .unwrap_or_else(|_| std::path::Path::new(workspace).to_path_buf())
        .to_string_lossy()
        .into_owned()
}

fn admission_error(admission: AgentAdmission, global_max: u32) -> BloraError {
    match admission {
        AgentAdmission::ParentCapacity => BloraError::AgentCapacity(format!(
            "too many running subagents for this parent ({MAX_RUNNING_CHILDREN}/{MAX_RUNNING_CHILDREN})"
        )),
        AgentAdmission::GlobalCapacity => BloraError::AgentCapacity(format!(
            "runtime subagent capacity exhausted ({global_max}/{global_max})"
        )),
        AgentAdmission::WorkspaceBusy => BloraError::Policy(
            "a writable subagent is already running in this shared workspace".to_owned(),
        ),
        AgentAdmission::NotTerminal => {
            BloraError::Other("subagent changed state before admission".to_owned())
        }
        AgentAdmission::Admitted => {
            BloraError::Other("subagent admission unexpectedly refused".to_owned())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn insert_message_test_agent(
        runtime: &Runtime,
        parent_session_id: &SessionId,
        workspace_path: &str,
        status: &str,
    ) -> AgentRecord {
        let now = Utc::now();
        let child_session_id = runtime
            .store
            .create_session(CreateSession {
                title: None,
                workspace_path: workspace_path.to_owned(),
                mode: Mode::Code,
                parent_session_id: Some(parent_session_id.clone()),
            })
            .unwrap();
        let agent = AgentRecord {
            id: AgentId::generate(),
            parent_session_id: parent_session_id.clone(),
            child_session_id,
            role: "worker".to_owned(),
            depth: 1,
            status: status.to_owned(),
            budget_turns: 4,
            workspace_read_only: false,
            summary: None,
            summary_delivered: false,
            owner_pid: None,
            cancel_requested: false,
            created_at: now,
            updated_at: now,
        };
        runtime.store.insert_agent(&agent).unwrap();
        agent
    }

    fn insert_message_test_team_task(
        runtime: &Runtime,
        team_id: &blora_types::TeamId,
        agent: &AgentRecord,
        now: chrono::DateTime<Utc>,
    ) -> blora_types::TeamTaskId {
        let task_id = blora_types::TeamTaskId::generate();
        runtime
            .store
            .insert_team_task(&blora_storage::TeamTaskRecord {
                dispatch_agent_id: None,
                attempt: 0,
                max_attempts: 3,
                id: task_id.clone(),
                team_id: team_id.clone(),
                column_id: None,
                title: "message authorization task".to_owned(),
                description: None,
                status: "in_progress".to_owned(),
                priority: 0,
                assignee_agent_id: None,
                depends_on_json: None,
                blocked_reason: None,
                review_state: None,
                heartbeat_at: None,
                created_at: now,
                updated_at: now,
                completed_at: None,
            })
            .unwrap();
        runtime
            .store
            .record_team_task_dispatch(&task_id, &agent.id)
            .unwrap();
        task_id
    }

    #[test]
    fn agent_activity_uses_stable_cursor_and_skips_unknown_events() {
        let runtime = Runtime::with_config(
            blora_storage::SqliteStore::open_in_memory().unwrap(),
            crate::RuntimeConfig::sdk_default(),
        );
        let parent = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: ".".into(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        runtime
            .store
            .append(NewEvent::new(
                parent.clone(),
                KnownPayload::SubagentSpawned(SubagentSpawned {
                    agent_id: AgentId::generate(),
                    role: "worker".into(),
                    child_session_id: None,
                    prompt: None,
                    depth: 1,
                }),
            ))
            .unwrap();
        runtime
            .store
            .append(NewEvent::new(
                parent.clone(),
                KnownPayload::AgentMessageRejected(blora_events::AgentMessage {
                    message_id: 7,
                    schema_version: 1,
                    correlation_id: None,
                    kind: "text".into(),
                    sender_session_id: parent.clone(),
                    sender_agent_id: None,
                    target_session_id: parent.clone(),
                    target_agent_id: AgentId::generate(),
                    team_id: None,
                    summary: "rejected".into(),
                    text: None,
                    reason: None,
                }),
            ))
            .unwrap();
        let first = runtime.agent_activity(&parent, None, 0, None, 1).unwrap();
        assert!(first.1);
        assert_eq!(first.0.len(), 1);
        let item = &first.0[0];
        let second = runtime
            .agent_activity(
                &parent,
                Some(&item.session_id),
                item.sequence,
                Some(item.timestamp),
                10,
            )
            .unwrap();
        assert!(!second.1, "{:?}", second);
        assert_eq!(second.0.len(), 1);
    }

    #[test]
    fn parent_can_queue_and_wake_message_for_child_turn_boundary() {
        let runtime = Runtime::with_config(
            blora_storage::SqliteStore::open_in_memory().unwrap(),
            crate::RuntimeConfig::sdk_default(),
        );
        crate::test_support::install(
            &runtime,
            std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
        );
        let workspace = tempfile::tempdir().unwrap();
        let alias = workspace.path().to_string_lossy().into_owned();
        let parent = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: alias.clone(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        runtime
            .spawn_subagent(
                &parent,
                "worker",
                "initial task",
                &RunOptions {
                    auto_approve: true,
                    max_turns: 2,
                    ..RunOptions::default()
                },
                &CancelToken::new(),
            )
            .unwrap();
        let child = runtime.list_subagents(&parent).unwrap().remove(0);
        assert_eq!(child.status, "completed");
        let message = runtime
            .send_agent_message(
                &parent,
                &child.id,
                "message-1",
                "first queued message",
                "wake",
                &RunOptions {
                    auto_approve: true,
                    ..RunOptions::default()
                },
                &CancelToken::new(),
            )
            .unwrap();
        assert_eq!(runtime.get_subagent(&child.id).unwrap().status, "running");
        assert!(
            runtime
                .events(&child.child_session_id)
                .unwrap()
                .iter()
                .any(|event| {
                    event.event_type == "agent.message.delivered"
                        && event.payload["message_id"] == message.id
                })
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        while runtime.get_subagent(&child.id).unwrap().status == "running"
            && Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(10));
        }
        let events = runtime.events(&child.child_session_id).unwrap();
        assert!(
            events
                .iter()
                .any(|event| event.event_type == "agent.message.delivered")
        );
        assert!(events.iter().any(|event| {
            event.event_type == "user.input"
                && event.payload["text"]
                    .as_str()
                    .unwrap()
                    .contains("first queued message")
        }));
    }

    #[test]
    fn message_key_is_bounded_at_runtime_boundary() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let directory = tempfile::tempdir().unwrap();
        let parent = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: directory.path().to_string_lossy().into_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        runtime
            .spawn_subagent_background(&parent, "worker", "wait", &RunOptions::default())
            .unwrap();
        let agent = runtime.list_subagents(&parent).unwrap().remove(0);
        let result = runtime.send_agent_message(
            &parent,
            &agent.id,
            &"k".repeat(257),
            "message",
            "queue",
            &RunOptions::default(),
            &CancelToken::new(),
        );
        assert!(matches!(result, Err(BloraError::Other(message)) if message.contains("256")));
    }

    #[test]
    fn structured_message_kind_and_correlation_are_persisted_and_idempotent() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let directory = tempfile::tempdir().unwrap();
        let parent = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: directory.path().to_string_lossy().into_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        runtime
            .spawn_subagent_background(&parent, "worker", "wait", &RunOptions::default())
            .unwrap();
        let agent = runtime.list_subagents(&parent).unwrap().remove(0);
        let agent_id = agent.id.clone();
        let options = RunOptions::default();
        let cancel = CancelToken::new();
        let first = runtime
            .send_structured_agent_message(
                &parent,
                &agent_id,
                "task-request-1",
                "task",
                Some("corr-7"),
                "implement the endpoint",
                "queue",
                &options,
                &cancel,
            )
            .unwrap();
        let retry = runtime
            .send_structured_agent_message(
                &parent,
                &agent_id,
                "task-request-1",
                "task",
                Some("corr-7"),
                "implement the endpoint",
                "queue",
                &options,
                &cancel,
            )
            .unwrap();
        assert_eq!(first.id, retry.id);
        let events = runtime.events(&agent.child_session_id).unwrap();
        let queued = events
            .iter()
            .find(|event| event.event_type == "agent.message.queued")
            .unwrap();
        assert_eq!(queued.payload["kind"], "task");
        assert_eq!(queued.payload["correlation_id"], "corr-7");
        assert!(
            runtime
                .send_structured_agent_message(
                    &parent,
                    &agent_id,
                    "task-request-1",
                    "task_result",
                    Some("corr-7"),
                    "different body",
                    "queue",
                    &options,
                    &cancel,
                )
                .is_err()
        );
    }

    #[test]
    fn message_wake_interrupts_an_active_model_turn_without_finishing_agent() {
        struct BlockingProvider {
            entered: std::sync::Arc<std::sync::Barrier>,
            released: std::sync::Arc<std::sync::atomic::AtomicBool>,
            calls: std::sync::Arc<std::sync::atomic::AtomicUsize>,
            cancelled: std::sync::Arc<std::sync::atomic::AtomicBool>,
        }

        impl blora_model::Provider for BlockingProvider {
            fn name(&self) -> &str {
                "blocking-test"
            }

            fn complete(
                &self,
                _request: &blora_model::CompletionRequest,
                cancel: &CancelToken,
                _on_event: &mut dyn FnMut(blora_model::StreamEvent) -> Result<()>,
            ) -> Result<blora_model::Completion> {
                if self.calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    self.entered.wait();
                    let deadline = Instant::now() + Duration::from_secs(5);
                    while !self.released.load(Ordering::SeqCst) && Instant::now() < deadline {
                        if cancel.is_cancelled() {
                            self.cancelled.store(true, Ordering::SeqCst);
                            return Err(BloraError::Cancelled);
                        }
                        std::thread::sleep(Duration::from_millis(5));
                    }
                }
                Ok(blora_model::Completion {
                    text: "finished after message".to_owned(),
                    finish_reason: "stop".to_owned(),
                    ..blora_model::Completion::default()
                })
            }
        }

        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let entered = std::sync::Arc::new(std::sync::Barrier::new(2));
        let released = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        crate::test_support::install(
            &runtime,
            std::sync::Arc::new(BlockingProvider {
                entered: entered.clone(),
                released: released.clone(),
                calls,
                cancelled: cancelled.clone(),
            }),
        );
        let workspace = tempfile::tempdir().unwrap();
        let parent = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: workspace.path().to_string_lossy().into_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let agent_id = AgentId::parse(
            &runtime
                .spawn_subagent_background(
                    &parent,
                    "worker",
                    "wait for a message",
                    &RunOptions {
                        auto_approve: true,
                        ..RunOptions::default()
                    },
                )
                .unwrap(),
        )
        .unwrap();
        entered.wait();
        let agent = runtime.get_subagent(&agent_id).unwrap();
        let sampling_deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if runtime
                .sampling
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .contains_key(&agent.child_session_id)
            {
                break;
            }
            assert!(
                Instant::now() < sampling_deadline,
                "model request did not register sampling token"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        let send_runtime = runtime.clone();
        let send_agent_id = agent_id.clone();
        let send_parent = parent.clone();
        std::thread::spawn(move || {
            send_runtime
                .send_agent_message(
                    &send_parent,
                    &send_agent_id,
                    "active-turn-message",
                    "interrupt and read this message",
                    "wake",
                    &RunOptions::default(),
                    &CancelToken::new(),
                )
                .unwrap();
        });
        let cancellation_deadline = Instant::now() + Duration::from_secs(5);
        while !cancelled.load(Ordering::SeqCst) && Instant::now() < cancellation_deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(
            cancelled.load(Ordering::SeqCst),
            "wake must cancel the active model request"
        );
        released.store(true, Ordering::SeqCst);
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let current = runtime.get_subagent(&agent_id).unwrap();
            if current.status != "running" {
                assert_eq!(
                    current.status,
                    "completed",
                    "summary: {:?}; events: {:?}",
                    current.summary,
                    runtime
                        .events(&agent.child_session_id)
                        .unwrap()
                        .iter()
                        .map(|event| (&event.event_type, &event.payload))
                        .collect::<Vec<_>>()
                );
                break;
            }
            assert!(
                Instant::now() < deadline,
                "message wake did not resume the turn"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        let events = runtime.events(&agent.child_session_id).unwrap();
        assert!(
            events
                .iter()
                .any(|event| event.event_type == "agent.message.delivered")
        );
        assert!(events.iter().any(|event| {
            event.event_type == "user.input"
                && event.payload["text"]
                    .as_str()
                    .is_some_and(|text| text.contains("interrupt and read this message"))
        }));
        assert_eq!(
            events
                .iter()
                .filter(|event| {
                    event.event_type == "user.input"
                        && event.payload["text"]
                            .as_str()
                            .is_some_and(|text| text.contains("interrupt and read this message"))
                })
                .count(),
            1
        );
        assert!(events.iter().any(|event| {
            event.event_type == "model.response.completed"
                && event.payload["finish_reason"] == "steer"
        }));
    }

    #[test]
    fn retrying_pending_wake_retries_after_resume_launch_failure() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        crate::test_support::install(
            &runtime,
            std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
        );
        let workspace = tempfile::tempdir().unwrap();
        let parent = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: workspace.path().to_string_lossy().into_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let options = RunOptions {
            auto_approve: true,
            ..RunOptions::default()
        };
        let agent_id = AgentId::parse(
            &runtime
                .spawn_subagent_background(&parent, "worker", "initial task", &options)
                .unwrap(),
        )
        .unwrap();
        let child_session = runtime.get_subagent(&agent_id).unwrap().child_session_id;
        let deadline = Instant::now() + Duration::from_secs(5);
        while runtime.get_subagent(&agent_id).unwrap().status == "running"
            && Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(runtime.get_subagent(&agent_id).unwrap().status, "completed");
        runtime
            .resume_subagent_with_run(&agent_id, "resume task for agent message", &options)
            .unwrap();
        let resume_deadline = Instant::now() + Duration::from_secs(5);
        while runtime.get_subagent(&agent_id).unwrap().status == "running"
            && Instant::now() < resume_deadline
        {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(runtime.get_subagent(&agent_id).unwrap().status, "completed");
        *runtime.subagent_spawn_fault.lock().unwrap() = SubagentSpawnFault::WorkerLaunch;
        let before = runtime.events(&child_session).unwrap().len();
        let first = runtime.send_agent_message(
            &parent,
            &agent_id,
            "idempotent-message",
            "deliver once",
            "wake",
            &options,
            &CancelToken::new(),
        );
        assert!(first.is_err());
        let restored = runtime.get_subagent(&agent_id).unwrap();
        assert_eq!(
            restored.status, "completed",
            "agent after resume launch failure: {restored:?}"
        );
        let parent_events = runtime.events(&parent).unwrap();
        assert!(
            parent_events
                .iter()
                .any(|event| event.event_type == "subagent.resumed")
        );
        assert_eq!(
            parent_events
                .iter()
                .filter(|event| event.event_type == "subagent.resume_failed")
                .count(),
            1
        );
        assert!(parent_events.iter().any(|event| {
            event.event_type == "subagent.resume_failed" && event.payload["message_id"] == 1
        }));
        assert_eq!(
            blora_session::rebuild(&parent_events).unwrap().subagents[0].status,
            "completed"
        );
        let pending_inbox = runtime
            .store
            .pending_agent_messages(&child_session)
            .unwrap();
        assert!(
            pending_inbox.iter().any(|message| {
                message.client_message_id.ends_with(":idempotent-message")
                    && message.status == "pending"
            }),
            "pending inbox after launch failure: {pending_inbox:?}"
        );
        let after_first = runtime.events(&child_session).unwrap().len();
        let retry = runtime
            .send_agent_message(
                &parent,
                &agent_id,
                "idempotent-message",
                "deliver once",
                "wake",
                &options,
                &CancelToken::new(),
            )
            .unwrap();
        assert_eq!(retry.id, 1);
        assert!(matches!(retry.status.as_str(), "pending" | "delivered"));
        assert!(after_first > before);
        if retry.status == "pending" && runtime.last_paused_run(&child_session).unwrap().is_some() {
            runtime
                .resume_subagent_with_run(&agent_id, "resume queued agent message", &options)
                .unwrap();
        }
        let delivery_deadline = Instant::now() + Duration::from_secs(5);
        while !runtime
            .agent_messages(&agent_id, Some("delivered"), 0, 10)
            .unwrap()
            .iter()
            .any(|message| message.id == retry.id)
            && Instant::now() < delivery_deadline
        {
            std::thread::sleep(Duration::from_millis(10));
        }
        let messages = runtime.agent_messages(&agent_id, None, 0, 10).unwrap();
        assert_eq!(messages.len(), 1);
        assert!(matches!(
            messages[0].status.as_str(),
            "pending" | "delivered"
        ));
        let events = runtime.events(&child_session).unwrap();
        assert!(events.len() >= after_first);
        if messages[0].status == "delivered" {
            assert_eq!(
                events
                    .iter()
                    .filter(|event| event.event_type == "agent.message.delivered")
                    .count(),
                1
            );
            assert_eq!(
                events
                    .iter()
                    .filter(|event| {
                        event.event_type == "user.input"
                            && event
                                .metadata
                                .get("agent_message_source")
                                .is_some_and(|source| source["message_id"] == 1)
                    })
                    .count(),
                1
            );
        }
    }

    #[test]
    fn restart_recovers_idle_agent_with_pending_wake_message() {
        let directory = tempfile::tempdir().unwrap();
        let database = directory.path().join("agent-message-recovery.sqlite");
        let (parent, agent_id, child_session) = {
            let runtime = Runtime::new(blora_storage::SqliteStore::open(&database).unwrap());
            crate::test_support::install(
                &runtime,
                std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
            );
            let parent = runtime
                .create_session(CreateSession {
                    title: None,
                    workspace_path: directory.path().to_string_lossy().into_owned(),
                    mode: Mode::Code,
                    parent_session_id: None,
                })
                .unwrap();
            let agent_id = AgentId::parse(
                &runtime
                    .spawn_subagent_background(
                        &parent,
                        "worker",
                        "initial task",
                        &RunOptions {
                            auto_approve: true,
                            ..RunOptions::default()
                        },
                    )
                    .unwrap(),
            )
            .unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            while runtime.get_subagent(&agent_id).unwrap().status == "running"
                && Instant::now() < deadline
            {
                std::thread::sleep(Duration::from_millis(10));
            }
            assert_eq!(runtime.get_subagent(&agent_id).unwrap().status, "completed");
            let child_session = runtime.get_subagent(&agent_id).unwrap().child_session_id;
            let sender = parent.clone();
            let target_session = child_session.clone();
            let target_agent = agent_id.clone();
            let sender_for_event = sender.clone();
            let target_session_for_event = target_session.clone();
            let target_agent_for_event = target_agent.clone();
            runtime
                .store
                .insert_agent_message(
                    &target_session,
                    &sender,
                    None,
                    &target_agent,
                    None,
                    "restart-wake",
                    "resume after restart",
                    true,
                    "text",
                    None,
                    Box::new(move |message_id| {
                        KnownPayload::AgentMessageQueued(blora_events::AgentMessage {
                            message_id,
                            schema_version: 1,
                            correlation_id: None,
                            kind: "text".to_owned(),
                            sender_session_id: sender_for_event,
                            sender_agent_id: None,
                            target_session_id: target_session_for_event,
                            target_agent_id: target_agent_for_event,
                            team_id: None,
                            summary: "resume after restart".into(),
                            text: Some("resume after restart".into()),
                            reason: None,
                        })
                    }),
                )
                .unwrap();
            runtime.request_subagent_shutdown();
            (parent, agent_id, child_session)
        };

        let recovered = Runtime::new(blora_storage::SqliteStore::open(&database).unwrap());
        crate::test_support::install(
            &recovered,
            std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
        );
        let pending = recovered
            .store
            .pending_agent_messages(&child_session)
            .unwrap();
        assert!(pending.iter().any(|message| message.wake_requested));
        assert_eq!(recovered.recover_agent_message_wakeups().unwrap(), 1);
        let deadline = Instant::now() + Duration::from_secs(5);
        while recovered.get_subagent(&agent_id).unwrap().status == "running"
            && Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(
            recovered.get_subagent(&agent_id).unwrap().status,
            "completed"
        );
        assert!(
            recovered
                .events(&child_session)
                .unwrap()
                .iter()
                .any(|event| event.event_type == "agent.message.delivered")
        );
        assert!(
            recovered
                .events(&parent)
                .unwrap()
                .iter()
                .any(|event| event.event_type == "subagent.resumed")
        );
    }

    #[test]
    fn same_workspace_paths_accept_parent_child_message() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        crate::test_support::install(
            &runtime,
            std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
        );
        let workspace = tempfile::tempdir().unwrap();
        let team_workspace = workspace.path().to_string_lossy().into_owned();
        let parent = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: workspace.path().to_string_lossy().into_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        runtime
            .spawn_subagent_background(
                &parent,
                "worker",
                "initial task",
                &RunOptions {
                    auto_approve: true,
                    ..RunOptions::default()
                },
            )
            .unwrap();
        let child = runtime.list_subagents(&parent).unwrap().remove(0);
        let deadline = Instant::now() + Duration::from_secs(5);
        while runtime.get_subagent(&child.id).unwrap().status != "running"
            && Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(runtime.get_subagent(&child.id).unwrap().status, "running");
        let unrelated_sender = AgentId::generate();
        let unrelated_session = runtime
            .store
            .create_session(CreateSession {
                title: None,
                workspace_path: workspace.path().to_string_lossy().into_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let unrelated_child_session = runtime
            .store
            .create_session(CreateSession {
                title: None,
                workspace_path: workspace.path().to_string_lossy().into_owned(),
                mode: Mode::Code,
                parent_session_id: Some(unrelated_session.clone()),
            })
            .unwrap();
        runtime
            .store
            .insert_agent(&blora_storage::AgentRecord {
                id: unrelated_sender.clone(),
                parent_session_id: unrelated_session,
                child_session_id: unrelated_child_session.clone(),
                role: "worker".to_owned(),
                depth: 1,
                status: "running".to_owned(),
                budget_turns: 1,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: None,
                cancel_requested: false,
                created_at: Utc::now(),
                updated_at: Utc::now(),
            })
            .unwrap();
        let now = Utc::now();
        let alias_team = blora_types::TeamId::generate();
        let alias_task = blora_types::TeamTaskId::generate();
        runtime
            .store
            .insert_team(&blora_storage::TeamRecord {
                owner_session_id: None,
                id: alias_team.clone(),
                workspace_path: team_workspace,
                name: "alias message team".to_owned(),
                description: None,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        runtime
            .store
            .insert_team_task(&blora_storage::TeamTaskRecord {
                dispatch_agent_id: None,
                attempt: 0,
                max_attempts: 3,
                id: alias_task.clone(),
                team_id: alias_team.clone(),
                column_id: None,
                title: "alias message link".to_owned(),
                description: None,
                status: "in_progress".to_owned(),
                priority: 0,
                assignee_agent_id: None,
                depends_on_json: None,
                blocked_reason: None,
                review_state: None,
                heartbeat_at: None,
                created_at: now,
                updated_at: now,
                completed_at: None,
            })
            .unwrap();
        runtime
            .store
            .record_team_task_dispatch(&alias_task, &child.id)
            .unwrap();
        let sender_task = blora_types::TeamTaskId::generate();
        runtime
            .store
            .insert_team_task(&blora_storage::TeamTaskRecord {
                dispatch_agent_id: None,
                attempt: 0,
                max_attempts: 3,
                id: sender_task.clone(),
                team_id: alias_team.clone(),
                column_id: None,
                title: "sender link".to_owned(),
                description: None,
                status: "in_progress".to_owned(),
                priority: 0,
                assignee_agent_id: None,
                depends_on_json: None,
                blocked_reason: None,
                review_state: None,
                heartbeat_at: None,
                created_at: now,
                updated_at: now,
                completed_at: None,
            })
            .unwrap();
        runtime
            .store
            .record_team_task_dispatch(&sender_task, &unrelated_sender)
            .unwrap();
        runtime
            .send_agent_message(
                &unrelated_child_session,
                &child.id,
                "path-alias",
                "equivalent workspace path",
                "queue",
                &RunOptions::default(),
                &CancelToken::new(),
            )
            .unwrap();
        runtime
            .store
            .set_team_task_status(&sender_task, "done", None, None, None, None)
            .unwrap();
        assert!(
            runtime
                .send_agent_message(
                    &unrelated_child_session,
                    &child.id,
                    "inactive-sender",
                    "must be rejected",
                    "queue",
                    &RunOptions::default(),
                    &CancelToken::new(),
                )
                .is_err()
        );
    }

    #[test]
    fn team_tagged_messages_revoke_with_dispatch_and_sibling_messages_remain_available() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let workspace = tempfile::tempdir().unwrap();
        let workspace_path = workspace.path().to_string_lossy().into_owned();
        let parent = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: workspace_path.clone(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let sender = insert_message_test_agent(&runtime, &parent, &workspace_path, "running");
        let target = insert_message_test_agent(&runtime, &parent, &workspace_path, "running");
        let team = blora_types::TeamId::generate();
        let now = Utc::now();
        runtime
            .store
            .insert_team(&blora_storage::TeamRecord {
                owner_session_id: Some(parent.clone()),
                id: team.clone(),
                workspace_path: workspace_path.clone(),
                name: "message authorization".to_owned(),
                description: None,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let sender_task = insert_message_test_team_task(&runtime, &team, &sender, now);
        let target_task = insert_message_test_team_task(&runtime, &team, &target, now);

        let options = RunOptions::default();
        let cancel = CancelToken::new();
        let queued = runtime
            .send_agent_message(
                &sender.child_session_id,
                &target.id,
                "team-message-before-revoke",
                "visible while both dispatches are active",
                "queue",
                &options,
                &cancel,
            )
            .unwrap();
        assert_eq!(queued.message_team_id.as_ref(), Some(&team));
        runtime
            .record_agent_message_delivered(queued.id, &sender.child_session_id, &target.id)
            .unwrap();
        assert_eq!(
            runtime
                .agent_messages_for_session(&target.id, &sender.child_session_id, None, 0, 10)
                .unwrap()
                .len(),
            1
        );

        runtime
            .store
            .set_team_task_status(&sender_task, "done", None, None, None, None)
            .unwrap();
        assert!(
            runtime
                .visible_agent_messages(&target.id, &[], std::slice::from_ref(&team), None, 0, 10,)
                .unwrap()
                .is_empty()
        );
        // Sibling authorization is independent of team dispatch. Once the
        // team dispatch ends, a new message is still allowed as a sibling.
        let sibling_message = runtime
            .send_agent_message(
                &sender.child_session_id,
                &target.id,
                "sibling-message-after-team-revoke",
                "sibling relationship remains active",
                "queue",
                &options,
                &cancel,
            )
            .unwrap();
        assert!(sibling_message.message_team_id.is_none());
        let visible = runtime
            .agent_messages_for_session(&target.id, &sender.child_session_id, None, 0, 10)
            .unwrap();
        assert_eq!(visible.len(), 2);
        assert!(
            visible
                .iter()
                .any(|message| message.id == sibling_message.id)
        );
        assert!(visible.iter().any(|message| message.id == queued.id));

        // The direct sibling endpoint remains available even when the target's
        // team dispatch ends. Team broadcasts only address active dispatches.
        runtime
            .store
            .set_team_task_status(&target_task, "done", None, None, None, None)
            .unwrap();

        runtime
            .store
            .update_agent(&target.id, "completed", Some("finished"), Utc::now())
            .unwrap();
        assert!(
            runtime
                .send_agent_message(
                    &sender.child_session_id,
                    &target.id,
                    "team-message-to-terminal-target",
                    "terminal targets reject queue delivery",
                    "queue",
                    &options,
                    &cancel,
                )
                .is_err()
        );
    }

    #[test]
    fn resume_subagent_reuses_child_session_and_completes() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        crate::test_support::install(
            &runtime,
            std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
        );
        let workspace = tempfile::tempdir().unwrap();
        let parent = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: workspace.path().to_string_lossy().into_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let options = RunOptions {
            auto_approve: true,
            ..RunOptions::default()
        };
        let _ = runtime
            .spawn_subagent(
                &parent,
                "worker",
                "initial task",
                &options,
                &CancelToken::new(),
            )
            .unwrap();
        let agent = runtime.list_subagents(&parent).unwrap().remove(0);
        assert_eq!(agent.status, "completed");
        let id = agent.id.clone();
        let child_session = agent.child_session_id.clone();
        let child_run = runtime
            .resume_subagent_with_run(&id, "continue task", &options)
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            let resumed = runtime.get_subagent(&id).unwrap();
            if resumed.status != "running" {
                assert_eq!(resumed.status, "completed");
                assert_eq!(resumed.child_session_id, child_session);
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "resume did not finish"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        let events = runtime.events(&parent).unwrap();
        let resume_index = events
            .iter()
            .position(|event| event.event_type == "subagent.resumed")
            .expect("resume must publish a canonical event");
        assert_eq!(
            events[resume_index].payload["child_run_id"],
            child_run.as_str()
        );
        let child_projection = runtime.show_session(&child_session).unwrap();
        assert_eq!(child_projection.runs.last().unwrap().id, child_run);
        let during_resume = blora_session::rebuild(&events[..=resume_index]).unwrap();
        assert_eq!(during_resume.subagents[0].status, "running");
        assert_eq!(during_resume.subagents[0].summary, None);
        assert_eq!(
            during_resume.subagents[0].child_session_id,
            Some(child_session.clone())
        );
        assert_eq!(
            blora_session::rebuild(&events).unwrap().subagents[0].status,
            "completed"
        );
        let (follow_up_task_id, follow_up_run) = runtime
            .follow_up_subagent_with_task(
                &id,
                "follow up on the result",
                "completion-event-test",
                &options,
            )
            .unwrap();
        assert_ne!(follow_up_run, child_run);
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        loop {
            let resumed = runtime.get_subagent(&id).unwrap();
            if resumed.status != "running" {
                assert_eq!(resumed.status, "completed");
                assert_eq!(resumed.child_session_id, child_session);
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "follow-up did not finish"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(runtime.events(&parent).unwrap().iter().any(|event| {
            event.event_type == "subagent.resumed"
                && event.payload["child_run_id"] == follow_up_run.as_str()
        }));
        let follow_up = runtime
            .get_follow_up_task(&parent, "completion-event-test")
            .unwrap();
        assert_eq!(follow_up.as_ref().unwrap().id, follow_up_task_id);
        let events = runtime.events(&parent).unwrap();
        assert!(events.iter().any(|event| {
            event.event_type == "agent.follow_up_task_completed"
                && event.payload["task_id"] == follow_up_task_id.as_str()
                && event.payload["child_run_id"] == follow_up_run.as_str()
                && event.payload["status"] == "completed"
        }));
    }

    #[test]
    fn resume_rejects_running_child_and_empty_prompt() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let workspace = tempfile::tempdir().unwrap();
        let parent = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: workspace.path().to_string_lossy().into_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let options = RunOptions {
            ..RunOptions::default()
        };
        let prepared = runtime
            .prepare_subagent(
                &parent,
                "worker",
                "initial task",
                &options,
                &CancelToken::new(),
            )
            .unwrap();
        let id = runtime.list_subagents(&parent).unwrap().remove(0).id;
        assert!(runtime.resume_subagent(&id, "again", &options).is_err());
        assert!(runtime.resume_subagent(&id, "  ", &options).is_err());
        assert_eq!(runtime.get_subagent(&id).unwrap().status, "running");
        drop(prepared);
    }

    #[test]
    fn spawn_event_failure_rolls_back_agent_and_archives_child() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let workspace = tempfile::tempdir().unwrap();
        let parent = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: workspace.path().to_string_lossy().into_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        *runtime.subagent_spawn_fault.lock().unwrap() = SubagentSpawnFault::SpawnEvent;
        let error = runtime
            .spawn_subagent(
                &parent,
                "worker",
                "must roll back",
                &RunOptions {
                    ..RunOptions::default()
                },
                &CancelToken::new(),
            )
            .unwrap_err();
        assert!(error.to_string().contains("injected spawn event failure"));
        assert!(runtime.list_subagents(&parent).unwrap().is_empty());
        assert!(runtime.subagent_cancels.lock().unwrap().is_empty());
        assert!(runtime.subagent_owners.lock().unwrap().is_empty());
        let child = runtime
            .list_sessions()
            .unwrap()
            .into_iter()
            .find(|session| session.title.as_deref() == Some("subagent:worker"))
            .expect("child session remains discoverable for archive audit");
        assert_eq!(child.status, blora_types::SessionStatus::Archived);
    }

    #[test]
    fn thread_launch_failure_records_one_terminal_event_and_releases_admission() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        crate::test_support::install(
            &runtime,
            std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
        );
        let parent = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: ".".into(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        *runtime.subagent_spawn_fault.lock().unwrap() = SubagentSpawnFault::WorkerLaunch;
        let options = RunOptions {
            ..RunOptions::default()
        };
        let error = runtime
            .spawn_subagent_background(&parent, "worker", "launch failure", &options)
            .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("injected subagent thread launch failure")
        );
        assert!(runtime.subagent_workers.lock().unwrap().is_empty());
        assert!(runtime.subagent_owners.lock().unwrap().is_empty());
        let failed = runtime.list_subagents(&parent).unwrap().remove(0);
        assert_eq!(failed.status, "failed");
        assert_eq!(
            runtime.show_session(&parent).unwrap().subagents[0].status,
            "failed"
        );
        assert_eq!(
            runtime
                .events(&parent)
                .unwrap()
                .iter()
                .filter(|event| event.event_type == "subagent.failed")
                .count(),
            1
        );
        assert!(
            runtime
                .events(&failed.child_session_id)
                .unwrap()
                .iter()
                .all(|event| event.event_type != "run.created")
        );
        let id = AgentId::parse(
            runtime
                .spawn_subagent_background(&parent, "worker", "retry", &options)
                .unwrap(),
        )
        .unwrap();
        assert!(
            runtime
                .wait_subagent(&id, Duration::from_secs(5))
                .unwrap()
                .contains("completed")
        );
    }

    #[test]
    fn background_worker_panic_becomes_failed_terminal_agent() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let workspace = tempfile::tempdir().unwrap();
        let parent = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: workspace.path().to_string_lossy().into_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        *runtime.subagent_spawn_fault.lock().unwrap() = SubagentSpawnFault::WorkerPanic;
        let id = AgentId::parse(
            runtime
                .spawn_subagent_background(
                    &parent,
                    "worker",
                    "panic test",
                    &RunOptions {
                        ..RunOptions::default()
                    },
                )
                .unwrap(),
        )
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let agent = runtime.get_subagent(&id).unwrap();
            if agent.status != "running" {
                assert_eq!(agent.status, "failed");
                assert!(
                    agent
                        .summary
                        .as_deref()
                        .is_some_and(|summary| summary.starts_with("subagent worker panicked"))
                );
                assert!(
                    agent.summary.as_deref().is_some_and(
                        |summary| summary.contains(&agent.child_session_id.to_string())
                    )
                );
                break;
            }
            assert!(
                Instant::now() < deadline,
                "panic did not reach terminal state"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(runtime.subagent_cancels.lock().unwrap().is_empty());
        assert!(runtime.subagent_owners.lock().unwrap().is_empty());
        let stopped = runtime.request_subagent_shutdown();
        assert_eq!(stopped, 0);
        await_subagent_shutdown(&runtime);
        assert!(runtime.subagent_workers.lock().unwrap().is_empty());
    }

    #[test]
    fn global_capacity_is_shared_across_parent_sessions() {
        let mut config = crate::RuntimeConfig::legacy();
        config.limits.max_running_subagents = 1;
        let runtime = Runtime::with_config(
            blora_storage::SqliteStore::open_in_memory().unwrap(),
            config,
        );
        let workspace = tempfile::tempdir().unwrap();
        let workspace = workspace.path().to_string_lossy().into_owned();
        let first = runtime
            .create_session(CreateSession {
                title: Some("first".into()),
                workspace_path: workspace.clone(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let second = runtime
            .create_session(CreateSession {
                title: Some("second".into()),
                workspace_path: workspace,
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let options = RunOptions {
            ..RunOptions::default()
        };
        let held = runtime
            .prepare_subagent(&first, "worker", "hold slot", &options, &CancelToken::new())
            .unwrap();
        let error_result: Result<PreparedSubagent> = runtime.prepare_subagent(
            &second,
            "worker",
            "must be rejected",
            &options,
            &CancelToken::new(),
        );
        let error = error_result
            .err()
            .expect("global cap must reject second parent");
        assert!(
            error
                .to_string()
                .contains("runtime subagent capacity exhausted")
        );
        assert_eq!(runtime.list_subagents(&first).unwrap().len(), 1);
        assert!(runtime.list_subagents(&second).unwrap().is_empty());
        assert_eq!(runtime.store.list_running_agents().unwrap().len(), 1);
        drop(held);
    }

    #[test]
    fn shutdown_cancels_background_worker_and_is_idempotent() {
        struct WaitForShutdown;
        impl blora_model::Provider for WaitForShutdown {
            fn name(&self) -> &str {
                "scripted"
            }

            fn complete(
                &self,
                _request: &blora_model::CompletionRequest,
                cancel: &CancelToken,
                _on_event: &mut dyn FnMut(blora_model::StreamEvent) -> Result<()>,
            ) -> Result<blora_model::Completion> {
                while !cancel.is_cancelled() {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(BloraError::Cancelled)
            }
        }
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let workspace = tempfile::tempdir().unwrap();
        let parent = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: workspace.path().to_string_lossy().into_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        *runtime.test_provider.lock().unwrap() = Some(std::sync::Arc::new(WaitForShutdown));
        let id = AgentId::parse(
            runtime
                .spawn_subagent_background(
                    &parent,
                    "code",
                    "wait",
                    &RunOptions {
                        auto_approve: true,
                        ..RunOptions::default()
                    },
                )
                .unwrap(),
        )
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while runtime.get_subagent(&id).unwrap().status != "running" {
            assert!(Instant::now() < deadline, "worker did not start");
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(runtime.request_subagent_shutdown(), 1);
        await_subagent_shutdown(&runtime);
        assert_eq!(runtime.get_subagent(&id).unwrap().status, "cancelled");
        assert_eq!(runtime.subagent_metrics().running_count, 0);
        assert_eq!(runtime.request_subagent_shutdown(), 0);
        assert!(
            runtime
                .prepare_subagent(
                    &parent,
                    "worker",
                    "after shutdown",
                    &RunOptions {
                        auto_approve: true,
                        ..RunOptions::default()
                    },
                    &CancelToken::new(),
                )
                .is_err()
        );
    }

    #[test]
    fn shutdown_after_admission_refuses_background_registration() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let parent = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: ".".into(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let prepared = runtime
            .prepare_subagent(
                &parent,
                "worker",
                "stop before registration",
                &RunOptions::default(),
                &CancelToken::new(),
            )
            .unwrap();
        let id = prepared.agent_id.clone();
        assert_eq!(runtime.request_subagent_shutdown(), 1);
        assert!(runtime.subagent_shutdown_pending().unwrap());
        assert!(matches!(
            runtime.launch_background_subagent(prepared),
            Err(BloraError::Cancelled)
        ));
        assert!(runtime.subagent_workers.lock().unwrap().is_empty());
        assert_eq!(runtime.subagent_metrics().running_count, 0);
        assert_eq!(runtime.get_subagent(&id).unwrap().status, "failed");
        assert_eq!(
            runtime.show_session(&parent).unwrap().subagents[0].status,
            "failed"
        );
        assert!(!runtime.subagent_shutdown_pending().unwrap());
    }

    fn await_subagent_shutdown(runtime: &Runtime) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while runtime.subagent_shutdown_pending().unwrap() {
            assert!(Instant::now() < deadline, "subagents did not stop");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn shutdown_retains_a_worker_until_its_provider_returns() {
        struct BlockedProvider {
            entered: std::sync::mpsc::Sender<()>,
            release: std::sync::Mutex<std::sync::mpsc::Receiver<()>>,
        }

        impl blora_model::Provider for BlockedProvider {
            fn name(&self) -> &str {
                "scripted"
            }

            fn complete(
                &self,
                _request: &blora_model::CompletionRequest,
                cancel: &CancelToken,
                _on_event: &mut dyn FnMut(blora_model::StreamEvent) -> Result<()>,
            ) -> Result<blora_model::Completion> {
                self.entered.send(()).unwrap();
                self.release.lock().unwrap().recv().unwrap();
                assert!(cancel.is_cancelled());
                Err(BloraError::Cancelled)
            }
        }

        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let workspace = tempfile::tempdir().unwrap();
        let parent = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: workspace.path().display().to_string(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        *runtime.test_provider.lock().unwrap() = Some(std::sync::Arc::new(BlockedProvider {
            entered: entered_tx,
            release: std::sync::Mutex::new(release_rx),
        }));
        let id = AgentId::parse(
            runtime
                .spawn_subagent_background(
                    &parent,
                    "worker",
                    "wait for provider release",
                    &RunOptions {
                        ..RunOptions::default()
                    },
                )
                .unwrap(),
        )
        .unwrap();
        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(runtime.request_subagent_shutdown(), 1);
        assert!(runtime.subagent_shutdown_pending().unwrap());
        assert_eq!(runtime.get_subagent(&id).unwrap().status, "running");
        assert_eq!(runtime.subagent_workers.lock().unwrap().len(), 1);
        assert_eq!(
            runtime.request_subagent_cancel(&id).unwrap(),
            SubagentCancel::Requested
        );
        assert_eq!(
            runtime.request_subagent_cancel(&id).unwrap(),
            SubagentCancel::AlreadyRequested
        );
        assert!(runtime.get_subagent(&id).unwrap().cancel_requested);
        release_tx.send(()).unwrap();
        await_subagent_shutdown(&runtime);
        assert_eq!(runtime.get_subagent(&id).unwrap().status, "cancelled");
        assert_eq!(
            runtime.show_session(&parent).unwrap().subagents[0].status,
            "cancelled"
        );
    }

    #[test]
    fn stale_agent_reconciliation_is_idempotent_and_emits_failure() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let parent = runtime
            .create_session(CreateSession {
                title: Some("parent".into()),
                workspace_path: ".".into(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let child = runtime
            .create_session(CreateSession {
                title: Some("child".into()),
                workspace_path: ".".into(),
                mode: Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let id = AgentId::generate();
        let now = Utc::now();
        runtime
            .store
            .insert_agent(&AgentRecord {
                id: id.clone(),
                parent_session_id: parent.clone(),
                child_session_id: child,
                role: "worker".into(),
                depth: 1,
                status: "running".into(),
                budget_turns: SUBAGENT_TURNS,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: None,
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        runtime
            .append_event(
                &parent,
                None,
                KnownPayload::SubagentSpawned(SubagentSpawned {
                    agent_id: id.clone(),
                    role: "worker".into(),
                    child_session_id: None,
                    prompt: Some("work".into()),
                    depth: 1,
                }),
            )
            .unwrap();
        assert_eq!(runtime.reconcile_stale_agents().unwrap(), 1);
        assert_eq!(runtime.get_subagent(&id).unwrap().status, "interrupted");
        assert_eq!(
            runtime.show_session(&parent).unwrap().subagents[0].status,
            "interrupted"
        );
        assert_eq!(runtime.subagent_metrics().running_count, 0);
        assert!(
            runtime
                .get_subagent(&id)
                .unwrap()
                .summary
                .as_deref()
                .is_some_and(|summary| summary.starts_with("interrupted"))
        );
        assert_eq!(runtime.reconcile_stale_agents().unwrap(), 0);
        let event = runtime
            .events(&parent)
            .unwrap()
            .into_iter()
            .rev()
            .find(|event| event.event_type == "subagent.failed")
            .unwrap();
        let child_session = runtime.get_subagent(&id).unwrap().child_session_id;
        assert!(
            event.payload["error"]
                .as_str()
                .unwrap()
                .contains(&format!("child session {child_session}"))
        );
    }

    #[test]
    fn crash_before_resumed_run_starts_does_not_reuse_old_completion() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        crate::test_support::install(
            &runtime,
            std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
        );
        let workspace = tempfile::tempdir().unwrap();
        let parent = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: workspace.path().display().to_string(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        runtime
            .spawn_subagent(
                &parent,
                "research",
                "initial task",
                &RunOptions {
                    ..RunOptions::default()
                },
                &CancelToken::new(),
            )
            .unwrap();
        let agent = runtime.list_subagents(&parent).unwrap().remove(0);
        let reserved_run = RunId::generate();
        assert_eq!(
            runtime
                .store
                .admit_resumed_agent_if_terminal(
                    &agent.id,
                    3,
                    8,
                    0,
                    Utc::now(),
                    true,
                    Some((agent.updated_at, &reserved_run)),
                )
                .unwrap(),
            AgentAdmission::Admitted
        );
        let other_run = runtime
            .run(
                &agent.child_session_id,
                "independent child session run",
                &CancelToken::new(),
                &RunOptions {
                    ..RunOptions::default()
                },
            )
            .unwrap();
        assert_ne!(other_run, reserved_run);
        assert_eq!(
            runtime.show_session(&parent).unwrap().subagents[0].status,
            "running"
        );
        assert_eq!(runtime.reconcile_stale_agents().unwrap(), 1);
        assert_eq!(
            runtime.show_session(&parent).unwrap().subagents[0].status,
            "interrupted"
        );
    }

    #[test]
    fn restart_inherits_resumed_child_terminal_state_from_durable_events() {
        let dir = tempfile::tempdir().unwrap();
        let database = dir.path().join("state.sqlite");
        let parent;
        let child;
        let agent_id = AgentId::generate();
        let run_id = RunId::generate();
        {
            let runtime = Runtime::new(blora_storage::SqliteStore::open(&database).unwrap());
            parent = runtime
                .create_session(CreateSession {
                    title: Some("crash-recovery-parent".into()),
                    workspace_path: dir.path().display().to_string(),
                    mode: Mode::Code,
                    parent_session_id: None,
                })
                .unwrap();
            child = runtime
                .create_session(CreateSession {
                    title: Some("crash-recovery-child".into()),
                    workspace_path: dir.path().display().to_string(),
                    mode: Mode::Code,
                    parent_session_id: Some(parent.clone()),
                })
                .unwrap();
            runtime
                .append_event(
                    &parent,
                    None,
                    KnownPayload::SubagentSpawned(SubagentSpawned {
                        agent_id: agent_id.clone(),
                        role: "worker".into(),
                        child_session_id: Some(child.clone()),
                        prompt: None,
                        depth: 1,
                    }),
                )
                .unwrap();
            runtime
                .append_event(
                    &parent,
                    None,
                    KnownPayload::SubagentResumed(blora_events::SubagentResumed {
                        agent_id: agent_id.clone(),
                        child_run_id: Some(run_id.clone()),
                    }),
                )
                .unwrap();
            runtime
                .append_event(
                    &child,
                    Some(&run_id),
                    KnownPayload::RunCreated(blora_events::RunCreated {
                        mode: Mode::Code,
                        model: None,
                        permission_mode: None,
                    }),
                )
                .unwrap();
            runtime
                .append_event(
                    &child,
                    Some(&run_id),
                    KnownPayload::RunCancelled(blora_events::RunCancelled {
                        reason: Some("user cancelled".into()),
                    }),
                )
                .unwrap();
            let now = Utc::now();
            runtime
                .store
                .insert_agent(&AgentRecord {
                    id: agent_id.clone(),
                    parent_session_id: parent.clone(),
                    child_session_id: child.clone(),
                    role: "worker".into(),
                    depth: 1,
                    status: "running".into(),
                    budget_turns: SUBAGENT_TURNS,
                    workspace_read_only: false,
                    summary: None,
                    summary_delivered: false,
                    owner_pid: None,
                    cancel_requested: false,
                    created_at: now,
                    updated_at: now,
                })
                .unwrap();
        }

        let recovered = Runtime::new(blora_storage::SqliteStore::open(&database).unwrap());
        assert_eq!(recovered.reconcile_stale_agents().unwrap(), 1);
        let agent = recovered.get_subagent(&agent_id).unwrap();
        assert_eq!(agent.status, "cancelled");
        let summary = agent.summary.as_deref().unwrap();
        assert!(summary.starts_with("cancelled"));
        assert!(summary.contains(&format!("child session {child}")));
        assert_eq!(
            recovered.show_session(&parent).unwrap().subagents[0].status,
            "cancelled"
        );
        assert_eq!(recovered.reconcile_stale_agents().unwrap(), 0);
    }

    #[test]
    fn subagent_details_filter_and_aggregate_without_exposing_prompt() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let parent = runtime
            .create_session(CreateSession {
                title: Some("parent".into()),
                workspace_path: ".".into(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let child = runtime
            .create_session(CreateSession {
                title: Some("child".into()),
                workspace_path: ".".into(),
                mode: Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let id = AgentId::generate();
        let now = Utc::now();
        runtime
            .store
            .insert_agent(&AgentRecord {
                id: id.clone(),
                parent_session_id: parent.clone(),
                child_session_id: child.clone(),
                role: "worker".into(),
                depth: 1,
                status: "completed".into(),
                budget_turns: 6,
                workspace_read_only: false,
                summary: Some("safe summary".into()),
                summary_delivered: false,
                owner_pid: None,
                cancel_requested: false,
                created_at: now,
                updated_at: now + chrono::Duration::milliseconds(25),
            })
            .unwrap();
        let details = runtime.list_subagent_details(&parent, None, false).unwrap();
        assert_eq!(details.len(), 1);
        assert_eq!(details[0].agent_id, id);
        assert_eq!(details[0].duration_ms, 25);
        assert_eq!(details[0].progress, None);
        assert!(
            runtime
                .list_subagent_details(&parent, Some("running"), false)
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            runtime
                .list_subagent_details(&parent, Some("completed"), false)
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn subagent_metrics_count_refusal_cancel_and_summary_truncation() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let parent = runtime
            .create_session(CreateSession {
                title: Some("parent".into()),
                workspace_path: ".".into(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        assert!(
            runtime
                .prepare_subagent(
                    &parent,
                    "worker",
                    "",
                    &RunOptions::default(),
                    &CancelToken::new()
                )
                .is_err()
        );
        let metrics = runtime.subagent_metrics();
        assert_eq!(metrics.spawn_refusals, 1);
        assert_eq!(metrics.spawn_count, 0);
        runtime.record_summary_truncation();
        assert_eq!(runtime.subagent_metrics().summary_truncations, 1);
    }

    #[test]
    fn parent_handoff_keeps_files_and_redacts_the_child_completion_credential() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let parent = runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: ".".into(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let credential = "test-only-passport-credential";
        let options = RunOptions {
            passport_user_token: Some(credential.to_owned()),
            ..RunOptions::default()
        };
        let prepared = runtime
            .prepare_subagent(
                &parent,
                "research",
                "handoff test",
                &options,
                &CancelToken::new(),
            )
            .unwrap();
        runtime
            .record_subagent_handoff(
                &prepared.child_session,
                &serde_json::json!({
                    "summary": format!("Reviewed with {credential}"),
                    "files": "src/lib.rs",
                }),
            )
            .unwrap();
        let output = runtime
            .finish_subagent(prepared, Ok(blora_types::RunId::generate()))
            .unwrap();
        assert!(output.contains("Reviewed with [redacted]"));
        assert!(output.contains("src/lib.rs"));
        assert!(!output.contains(credential));
        let agent = runtime.list_subagents(&parent).unwrap().remove(0);
        assert!(agent.summary.as_deref().unwrap().contains("[redacted]"));
        let events = runtime.events(&parent).unwrap();
        let completion = events
            .iter()
            .find(|event| event.event_type == "subagent.completed")
            .unwrap();
        assert!(!completion.payload.to_string().contains(credential));
    }

    #[test]
    fn child_handoff_and_progress_are_reported_to_parent() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let parent = runtime
            .create_session(CreateSession {
                title: Some("parent".into()),
                workspace_path: ".".into(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let child = runtime
            .create_session(CreateSession {
                title: Some("child".into()),
                workspace_path: ".".into(),
                mode: Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let id = AgentId::generate();
        let now = Utc::now();
        runtime
            .store
            .insert_agent(&AgentRecord {
                id: id.clone(),
                parent_session_id: parent.clone(),
                child_session_id: child.clone(),
                role: "worker".into(),
                depth: 1,
                status: "running".into(),
                budget_turns: 6,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: Some(std::process::id()),
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        runtime
            .append_event(
                &parent,
                None,
                KnownPayload::SubagentSpawned(SubagentSpawned {
                    agent_id: id.clone(),
                    role: "worker".into(),
                    child_session_id: Some(child.clone()),
                    prompt: None,
                    depth: 1,
                }),
            )
            .unwrap();
        runtime
            .subagent_owners
            .lock()
            .unwrap()
            .insert(child.clone(), (parent.clone(), "worker".into()));
        runtime
            .record_subagent_handoff(
                &child,
                &serde_json::json!({"summary":"report","files":"a.rs"}),
            )
            .unwrap();
        runtime
            .relay_subagent_progress(&child, "progress update")
            .unwrap();
        let events = runtime.events(&parent).unwrap();
        assert!(events.iter().any(|e| e.event_type == "subagent.message"));
        assert!(
            runtime
                .subagent_handoffs
                .lock()
                .unwrap()
                .get(&child)
                .unwrap()
                .contains("files:")
        );
    }

    #[test]
    fn brief_states_role_task_and_report_contract() {
        let brief = subagent_brief(
            "review",
            "ordered by severity",
            "  check the parser  ",
            true,
        );
        assert!(brief.starts_with("[subagent:review]"));
        assert!(brief.contains("ordered by severity"));
        assert!(brief.contains("<task>\ncheck the parser\n</task>"));
        assert!(brief.contains("The parent only sees that final message"));
        assert!(!brief.contains("Do not spawn"));
        assert!(
            subagent_brief("code", "code duty", "x", false)
                .contains("Do not spawn another subagent.")
        );
        assert!(
            subagent_brief("other", "self-contained task", "x", true)
                .contains("self-contained task")
        );
    }
}
