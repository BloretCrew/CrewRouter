// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;
use crate::agents::format_agent_message_text;

pub(super) struct TurnInputs {
    pub(super) tools: Vec<ToolDeclaration>,
    pub(super) tool_names: Vec<String>,
}

impl Runtime {
    pub(super) fn prepare_turn_inputs(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        mode: Mode,
        options: &RunOptions,
        permission_mode: &mut PermissionMode,
        environment: &mut EnvSnapshot,
        tool_catalog: &mut tool_lifecycle::RunToolCatalog,
    ) -> Result<TurnInputs> {
        let current = self.show_session(session_id)?;
        run_context::refresh_environment(environment, &current);
        if !options.internal {
            self.record_turn_boundary_inputs(session_id, run_id, turn_id)?;
        }
        let mut tools = tool_catalog.refresh_for_turn(
            self,
            session_id,
            mode,
            options,
            permission_mode,
            environment,
        )?;
        let visible = self.web_visibility(session_id, *permission_mode);
        tools.retain(|tool| visible(&tool.name));
        let tool_names = tools.iter().map(|tool| tool.name.clone()).collect();
        Ok(TurnInputs { tools, tool_names })
    }

    pub(super) fn record_turn_boundary_inputs(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
    ) -> Result<()> {
        for pending in self.store.pending_agent_messages(session_id)? {
            let references = self.session_reference_context(session_id, &pending.text)?;
            let mut text = pending.text.clone();
            self.apply_user_prompt_submit_hook(session_id, &mut text)?;
            let sender_session = pending
                .sender_session_id
                .clone()
                .ok_or_else(|| BloraError::storage("agent message missing sender session"))?;
            let text = format_agent_message_text(&sender_session, text);
            let mut event = NewEvent::new(
                session_id.clone(),
                KnownPayload::UserInput(blora_events::UserInput {
                    text,
                    attachments: Vec::new(),
                }),
            )
            .with_run(run_id.clone())
            .with_turn(turn_id.clone());
            if let Some(references) = references {
                event
                    .metadata
                    .insert("session_reference_context".to_owned(), references);
            }
            event.metadata.insert(
                "agent_message_source".to_owned(),
                serde_json::json!({
                    "message_id": pending.id,
                    "sender_session_id": pending.sender_session_id,
                    "sender_agent_id": pending.sender_agent_id,
                }),
            );
            if let Some(events) = self.store.deliver_agent_message(pending.id, event)? {
                for event in &events {
                    self.notify(event);
                }
            }
        }
        for pending in self.pending_inputs(session_id)? {
            if pending.mode != "steer" || pending.status != "pending" {
                continue;
            }
            let Some(claim) = self.claim_input(session_id, pending.id)? else {
                continue;
            };
            let item = claim.item();
            let references = self.session_reference_context(session_id, &item.text)?;
            let mut text = item.text.clone();
            self.apply_user_prompt_submit_hook(session_id, &mut text)?;
            self.emit_referenced_input(
                session_id,
                run_id,
                turn_id,
                text,
                references,
                crate::inbox::attachments(item)?,
                Some(item.id),
            )?;
        }
        let summaries = self.undelivered_subagents(session_id)?;
        let per_summary_budget = self
            .config
            .limits
            .max_subagent_summary_chars
            .checked_div(summaries.len().max(1))
            .unwrap_or(0);
        for agent in summaries {
            let Some(summary) = agent.summary.as_deref() else {
                continue;
            };
            let (summary, truncated) =
                crate::agents::summary::bounded_pending_summary_with_reference(
                    summary,
                    per_summary_budget,
                    Some(&agent.child_session_id),
                );
            let event = NewEvent::new(
                session_id.clone(),
                KnownPayload::UserInput(blora_events::UserInput {
                    text: format!(
                        "[subagent-result] {} {} (shared workspace)
{summary}",
                        agent.role, agent.id
                    ),
                    attachments: Vec::new(),
                }),
            )
            .with_run(run_id.clone())
            .with_turn(turn_id.clone());
            if let Some(stored) = self.store.deliver_agent_summary(&agent, event)? {
                self.notify(&stored);
                if truncated {
                    self.record_summary_truncation();
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use blora_events::{EventEnvelope, KnownPayload, SubagentSpawned};
    use blora_storage::{AgentRecord, CreateSession, SqliteStore};

    #[test]
    fn next_turn_injects_pending_summary_with_child_reference() {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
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
        let agent_id = blora_types::AgentId::generate();
        let now = chrono::Utc::now();
        runtime
            .store
            .insert_agent(&AgentRecord {
                id: agent_id.clone(),
                parent_session_id: parent.clone(),
                child_session_id: child.clone(),
                role: "worker".into(),
                depth: 1,
                status: "completed".into(),
                budget_turns: 6,
                workspace_read_only: false,
                summary: Some("bounded result".repeat(100)),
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
                    agent_id,
                    role: "worker".into(),
                    child_session_id: Some(child.clone()),
                    prompt: None,
                    depth: 1,
                }),
            )
            .unwrap();
        let run_id = RunId::generate();
        let turn_id = TurnId::generate();
        runtime
            .record_turn_boundary_inputs(&parent, &run_id, &turn_id)
            .unwrap();
        runtime
            .record_turn_boundary_inputs(&parent, &run_id, &turn_id)
            .unwrap();
        assert!(
            runtime
                .pending_subagent_summaries(&parent)
                .unwrap()
                .is_empty()
        );
        let mut inputs = runtime
            .events(&parent)
            .unwrap()
            .into_iter()
            .filter(|event: &EventEnvelope| event.event_type == "user.input");
        let injected = inputs.next().unwrap();
        assert!(inputs.next().is_none());
        assert!(
            injected.payload["text"]
                .as_str()
                .unwrap()
                .contains("subagent-result")
        );
        assert!(
            injected.payload["text"]
                .as_str()
                .unwrap()
                .contains(&format!("child session {child}"))
        );
    }
}
