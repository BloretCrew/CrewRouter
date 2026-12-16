// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::inbox::read_item;
use super::*;
use sha2::{Digest, Sha256};

#[cfg(test)]
mod tests {
    use super::*;

    fn append_test_run(
        store: &SqliteStore,
        session: &SessionId,
        run: &RunId,
        payload: KnownPayload,
    ) {
        let mut event = NewEvent::new(session.clone(), payload);
        event.run_id = Some(run.clone());
        store.append(event).unwrap();
    }

    #[test]
    fn agent_run_duration_metrics_count_only_terminal_agent_runs_in_workspace() {
        let store = SqliteStore::open_in_memory().unwrap();
        let parent = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp/metrics".into(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let child = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp/metrics".into(),
                mode: blora_types::Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let agent = AgentId::generate();
        let now = chrono::Utc::now();
        store
            .insert_agent(&crate::AgentRecord {
                id: agent,
                parent_session_id: parent,
                child_session_id: child.clone(),
                role: "worker".into(),
                depth: 1,
                status: "completed".into(),
                budget_turns: 1,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: None,
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let run = RunId::generate();
        append_test_run(
            &store,
            &child,
            &run,
            KnownPayload::RunCreated(blora_events::RunCreated {
                mode: blora_types::Mode::Code,
                model: None,
                permission_mode: None,
            }),
        );
        append_test_run(
            &store,
            &child,
            &run,
            KnownPayload::RunStarted(blora_events::RunStarted { model: None }),
        );
        append_test_run(
            &store,
            &child,
            &run,
            KnownPayload::RunCompleted(blora_events::RunCompleted::default()),
        );
        let metrics = store.agent_run_duration_metrics("/tmp/metrics").unwrap();
        assert_eq!(metrics.duration_samples, 1);
        assert!(metrics.duration_total_ms < 10_000);
        assert_eq!(
            store
                .agent_run_duration_metrics("/tmp/other")
                .unwrap()
                .duration_samples,
            0
        );
    }

    #[test]
    fn delivery_retry_metrics_derive_from_message_linked_canonical_resume_failures() {
        let store = SqliteStore::open_in_memory().unwrap();
        let parent = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp/retry-metrics".into(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let child = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp/retry-metrics".into(),
                mode: blora_types::Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let agent_id = AgentId::generate();
        let now = chrono::Utc::now();
        store
            .insert_agent(&crate::AgentRecord {
                id: agent_id.clone(),
                parent_session_id: parent.clone(),
                child_session_id: child.clone(),
                role: "worker".into(),
                depth: 1,
                status: "completed".into(),
                budget_turns: 1,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: None,
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let message_event =
            |target_session: SessionId, target_agent: AgentId, sender_session: SessionId| {
                move |message_id| {
                    KnownPayload::AgentMessageQueued(blora_events::AgentMessage {
                        message_id,
                        schema_version: 1,
                        correlation_id: None,
                        kind: "text".into(),
                        sender_session_id: sender_session,
                        sender_agent_id: None,
                        target_session_id: target_session,
                        target_agent_id: target_agent,
                        team_id: None,
                        summary: "wake".into(),
                        text: Some("wake".into()),
                        reason: None,
                    })
                }
            };
        let (message, _) = store
            .insert_agent_message(
                &child,
                &parent,
                None,
                &agent_id,
                None,
                "retry",
                "wake",
                true,
                "text",
                None,
                message_event(child.clone(), agent_id.clone(), parent.clone()),
            )
            .unwrap();
        let (single_failure, _) = store
            .insert_agent_message(
                &child,
                &parent,
                None,
                &agent_id,
                None,
                "single",
                "wake once",
                true,
                "text",
                None,
                message_event(child.clone(), agent_id.clone(), parent.clone()),
            )
            .unwrap();
        for message_id in [message.id, message.id, single_failure.id] {
            store
                .append(NewEvent::new(
                    parent.clone(),
                    KnownPayload::SubagentResumeFailed(blora_events::SubagentResumeFailed {
                        agent_id: agent_id.clone(),
                        restored_status: "completed".to_owned(),
                        error: "worker launch failed".to_owned(),
                        message_id: Some(message_id),
                    }),
                 ))
                .unwrap();
        }
        let metrics = store.agent_message_metrics("/tmp/retry-metrics").unwrap();
        assert_eq!(metrics.delivery_retries, 1);
    }

    #[test]
    fn idle_wake_messages_are_found_for_restart_recovery() {
        let store = SqliteStore::open_in_memory().unwrap();
        let parent = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".into(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let child = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".into(),
                mode: blora_types::Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let agent = AgentId::generate();
        let now = chrono::Utc::now();
        store
            .insert_agent(&crate::AgentRecord {
                id: agent.clone(),
                parent_session_id: parent.clone(),
                child_session_id: child.clone(),
                role: "worker".into(),
                depth: 1,
                status: "completed".into(),
                budget_turns: 1,
                workspace_read_only: false,
                summary: Some("done".into()),
                summary_delivered: false,
                owner_pid: None,
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let sender_for_event = parent.clone();
        let child_for_event = child.clone();
        let agent_for_event = agent.clone();
        store
            .insert_agent_message(
                &child,
                &parent,
                None,
                &agent,
                None,
                "wake-key",
                "continue",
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
                        target_session_id: child_for_event,
                        target_agent_id: agent_for_event,
                        team_id: None,
                        summary: "continue".into(),
                        text: Some("continue".into()),
                        reason: None,
                    })
                }),
            )
            .unwrap();

        let agents = store.list_agents_for_message_wakeup().unwrap();
        assert_eq!(agents.len(), 1);
        assert_eq!(agents[0].id, agent);
    }

    #[test]
    fn agent_message_queue_is_idempotent_and_event_uses_database_id() {
        let store = SqliteStore::open_in_memory().unwrap();
        let sender = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let child = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: Some(sender.clone()),
            })
            .unwrap();
        let agent = AgentId::generate();
        let now = chrono::Utc::now();
        store
            .insert_agent(&crate::AgentRecord {
                id: agent.clone(),
                parent_session_id: sender.clone(),
                child_session_id: child.clone(),
                role: "worker".to_owned(),
                depth: 1,
                status: "running".to_owned(),
                budget_turns: 1,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: None,
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let make_event = |text: &str, kind: &str, correlation_id: Option<&str>| {
            let sender = sender.clone();
            let child = child.clone();
            let agent = agent.clone();
            let text = text.to_owned();
            let kind = kind.to_owned();
            let correlation_id = correlation_id.map(str::to_owned);
            Box::new(move |id| {
                KnownPayload::AgentMessageQueued(blora_events::AgentMessage {
                    message_id: id,
                    schema_version: 1,
                    correlation_id,
                    kind,
                    sender_session_id: sender,
                    sender_agent_id: None,
                    target_session_id: child,
                    target_agent_id: agent,
                    team_id: None,
                    summary: text.chars().take(160).collect(),
                    text: Some(text),
                    reason: None,
                })
            }) as Box<dyn FnOnce(i64) -> KnownPayload + Send>
        };
        let (first, queued) = store
            .insert_agent_message(
                &child,
                &sender,
                None,
                &agent,
                None,
                "key",
                "hello",
                false,
                "text",
                None,
                make_event("hello", "text", None),
            )
            .unwrap();
        let (_structured, structured_event) = store
            .insert_agent_message(
                &child,
                &sender,
                None,
                &agent,
                None,
                "structured",
                "do the task",
                false,
                "task",
                Some("corr-1"),
                make_event("do the task", "task", Some("corr-1")),
            )
            .unwrap();
        let queued_payload = structured_event.unwrap();
        assert_eq!(queued_payload.payload["kind"], "task");
        assert_eq!(queued_payload.payload["correlation_id"], "corr-1");
        assert!(queued.is_some());
        let (retry, duplicate_event) = store
            .insert_agent_message(
                &child,
                &sender,
                None,
                &agent,
                None,
                "key",
                "hello",
                false,
                "text",
                None,
                make_event("hello", "text", None),
            )
            .unwrap();
        assert_eq!(first.id, retry.id);
        assert!(duplicate_event.is_none());
        assert_eq!(
            store
                .agent_message_metrics("/tmp")
                .unwrap()
                .delivery_retries,
            0
        );
        let other_sender = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let other_child = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: Some(other_sender.clone()),
            })
            .unwrap();
        let other_agent = AgentId::generate();
        store
            .insert_agent(&crate::AgentRecord {
                id: other_agent,
                parent_session_id: other_sender.clone(),
                child_session_id: other_child,
                role: "worker".to_owned(),
                depth: 1,
                status: "running".to_owned(),
                budget_turns: 1,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: None,
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let (different_sender, _) = store
            .insert_agent_message(
                &child,
                &other_sender,
                None,
                &agent,
                None,
                "key",
                "same key from other sender",
                false,
                "text",
                None,
                make_event("same key from other sender", "text", None),
            )
            .unwrap();
        assert_ne!(first.id, different_sender.id);
        assert_eq!(
            store
                .agent_message_metrics("/tmp")
                .unwrap()
                .delivery_retries,
            0
        );
        let events = store.load_events(&child).unwrap();
        let queued = events
            .iter()
            .filter(|event| event.event_type == "agent.message.queued")
            .collect::<Vec<_>>();
        assert_eq!(queued.len(), 3);
        assert_eq!(queued[0].payload["message_id"].as_i64(), Some(first.id));
    }

    #[test]
    fn agent_message_listing_is_scoped_to_related_session_or_shared_team() {
        let store = SqliteStore::open_in_memory().unwrap();
        let parent = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let sibling = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let target_session = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let target = AgentId::generate();
        let now = chrono::Utc::now();
        for (agent, child) in [
            (target.clone(), target_session.clone()),
            (AgentId::generate(), sibling.clone()),
        ] {
            store
                .insert_agent(&crate::AgentRecord {
                    id: agent,
                    parent_session_id: parent.clone(),
                    child_session_id: child,
                    role: "worker".to_owned(),
                    depth: 1,
                    status: "running".to_owned(),
                    budget_turns: 1,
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
        let sender = AgentId::generate();
        let make_event = |sender_session: SessionId| {
            let sender_agent = sender.clone();
            let target_session = target_session.clone();
            let target_agent = target.clone();
            Box::new(move |id| {
                KnownPayload::AgentMessageQueued(blora_events::AgentMessage {
                    message_id: id,
                    schema_version: 1,
                    correlation_id: None,
                    kind: "text".to_owned(),
                    sender_session_id: sender_session,
                    sender_agent_id: Some(sender_agent),
                    target_session_id: target_session,
                    target_agent_id: target_agent,
                    team_id: None,
                    summary: "message".into(),
                    text: Some("message".into()),
                    reason: None,
                })
            }) as Box<dyn FnOnce(i64) -> KnownPayload + Send>
        };
        store
            .insert_agent_message(
                &target_session,
                &sibling,
                Some(&sender),
                &target,
                None,
                "message-key",
                "secret message",
                false,
                "text",
                None,
                make_event(sibling.clone()),
            )
            .unwrap();
        assert_eq!(
            store
                .list_agent_messages_for_session(&target, &sibling, &[], None, 0, 10)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            store
                .list_agent_messages_for_session(&target, &target_session, &[], None, 0, 10)
                .unwrap()
                .len(),
            1
        );
        assert!(
            store
                .list_agent_messages_for_session(&target, &SessionId::generate(), &[], None, 0, 10,)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn visible_agent_message_listing_pages_across_sessions_and_teams() {
        let store = SqliteStore::open_in_memory().unwrap();
        let target_session = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let first_sender = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let second_sender = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let target = AgentId::generate();
        let now = chrono::Utc::now();
        store
            .insert_agent(&crate::AgentRecord {
                id: target.clone(),
                parent_session_id: first_sender.clone(),
                child_session_id: target_session.clone(),
                role: "worker".to_owned(),
                depth: 1,
                status: "running".to_owned(),
                budget_turns: 1,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: None,
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let sender_agent = AgentId::generate();
        let second_sender_agent = AgentId::generate();
        let team_id = blora_types::TeamId::generate();
        store
            .insert_team(&crate::TeamRecord {
                owner_session_id: None,
                id: team_id.clone(),
                workspace_path: "/tmp".to_owned(),
                name: "visible messages".to_owned(),
                description: None,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        for (agent, child, title) in [
            (sender_agent.clone(), first_sender.clone(), "first sender"),
            (
                second_sender_agent.clone(),
                second_sender.clone(),
                "second sender",
            ),
        ] {
            store
                .insert_agent(&crate::AgentRecord {
                    id: agent.clone(),
                    parent_session_id: first_sender.clone(),
                    child_session_id: child.clone(),
                    role: "worker".to_owned(),
                    depth: 1,
                    status: "running".to_owned(),
                    budget_turns: 1,
                    workspace_read_only: false,
                    summary: None,
                    summary_delivered: false,
                    owner_pid: None,
                    cancel_requested: false,
                    created_at: now,
                    updated_at: now,
                })
                .unwrap();
            let task = blora_types::TeamTaskId::generate();
            store
                .insert_team_task(&crate::TeamTaskRecord {
                    dispatch_agent_id: None,
                    attempt: 0,
                    max_attempts: 1,
                    id: task.clone(),
                    team_id: team_id.clone(),
                    column_id: None,
                    title: title.to_owned(),
                    description: None,
                        status: "ready".to_owned(),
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
            store.claim_team_task(&task, None, None).unwrap();
            store.record_team_task_dispatch(&task, &agent).unwrap();
        }
        let target_task = blora_types::TeamTaskId::generate();
        store
            .insert_team_task(&crate::TeamTaskRecord {
                dispatch_agent_id: None,
                attempt: 0,
                max_attempts: 1,
                id: target_task.clone(),
                team_id: team_id.clone(),
                column_id: None,
                title: "target".to_owned(),
                description: None,
                status: "ready".to_owned(),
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
        store.claim_team_task(&target_task, None, None).unwrap();
        store
            .record_team_task_dispatch(&target_task, &target)
            .unwrap();
        for (index, (sender_session, message_sender)) in [
            (&first_sender, &sender_agent),
            (&second_sender, &second_sender_agent),
        ]
        .into_iter()
        .enumerate()
        {
            let event_sender = sender_session.clone();
            let event_sender_agent = message_sender.clone();
            let event_target = target.clone();
            let event_target_session = target_session.clone();
            store
                .insert_agent_message(
                    &target_session,
                    sender_session,
                    Some(message_sender),
                    &target,
                    None,
                    &format!("key-{index}"),
                    &format!("message-{index}"),
                    false,
                    "text",
                    None,
                    Box::new(move |id| {
                        KnownPayload::AgentMessageQueued(blora_events::AgentMessage {
                            message_id: id,
                            schema_version: 1,
                            correlation_id: None,
                            kind: "text".to_owned(),
                            sender_session_id: event_sender,
                            sender_agent_id: Some(event_sender_agent),
                            target_session_id: event_target_session,
                            target_agent_id: event_target,
                            team_id: None,
                            summary: format!("message-{index}"),
                            text: Some(format!("message-{index}")),
                            reason: None,
                        })
                    }),
                )
                .unwrap();
        }
        let visible_sessions = [first_sender.clone(), second_sender.clone()];
        let page_one = store
            .list_visible_agent_messages(&target, &visible_sessions, &[], None, 0, 1, None)
            .unwrap();
        assert_eq!(page_one.len(), 1);
        assert_eq!(page_one[0].text, "message-0");
        let page_two = store
            .list_visible_agent_messages(&target, &visible_sessions, &[], None, page_one[0].id, 2, None)
            .unwrap();
        assert_eq!(page_two.len(), 1);
        assert_eq!(page_two[0].text, "message-1");
        assert!(
            store
                .list_visible_agent_messages(&target, &[], &[], None, 0, 10, None)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn visible_listing_includes_only_active_dispatch_team_members() {
        let store = SqliteStore::open_in_memory().unwrap();
        let workspace = "/tmp";
        let parent = store
            .create_session(CreateSession {
                title: None,
                workspace_path: workspace.to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let sender_session = store
            .create_session(CreateSession {
                title: None,
                workspace_path: workspace.to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let target_session = store
            .create_session(CreateSession {
                title: None,
                workspace_path: workspace.to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let sender = AgentId::generate();
        let target = AgentId::generate();
        let now = chrono::Utc::now();
        for (id, child) in [
            (sender.clone(), sender_session.clone()),
            (target.clone(), target_session.clone()),
        ] {
            store
                .insert_agent(&crate::AgentRecord {
                    id,
                    parent_session_id: parent.clone(),
                    child_session_id: child,
                    role: "worker".to_owned(),
                    depth: 1,
                    status: "running".to_owned(),
                    budget_turns: 1,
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
        let team_id = blora_types::TeamId::generate();
        store
            .insert_team(&crate::TeamRecord {
                owner_session_id: None,
                id: team_id.clone(),
                workspace_path: workspace.to_owned(),
                name: "team".to_owned(),
                description: None,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let task = blora_types::TeamTaskId::generate();
        let target_task = blora_types::TeamTaskId::generate();
        store
            .insert_team_task(&crate::TeamTaskRecord {
                dispatch_agent_id: None,
                attempt: 0,
                max_attempts: 3,
                id: task.clone(),
                team_id: team_id.clone(),
                column_id: None,
                title: "task".to_owned(),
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
        store.record_team_task_dispatch(&task, &sender).unwrap();
        store
            .insert_team_task(&crate::TeamTaskRecord {
                dispatch_agent_id: None,
                attempt: 0,
                max_attempts: 3,
                id: target_task.clone(),
                team_id: team_id.clone(),
                column_id: None,
                title: "target task".to_owned(),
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
        store
            .record_team_task_dispatch(&target_task, &target)
            .unwrap();
        let event_target = target.clone();
        let event_target_session = target_session.clone();
        let event_sender = sender.clone();
        let event_sender_session = sender_session.clone();
        let event_team = team_id.clone();
        let (message, _) = store
            .insert_agent_message(
                &target_session,
                &sender_session,
                Some(&sender),
                &target,
                Some(&team_id),
                "team-msg",
                "team body",
                false,
                "text",
                None,
                Box::new(move |id| {
                    KnownPayload::AgentMessageQueued(blora_events::AgentMessage {
                        message_id: id,
                        schema_version: 1,
                        correlation_id: None,
                        kind: "text".to_owned(),
                        sender_session_id: event_sender_session,
                        sender_agent_id: Some(event_sender),
                        target_session_id: event_target_session,
                        target_agent_id: event_target,
                        team_id: Some(event_team),
                        summary: "team body".to_owned(),
                        text: Some("team body".to_owned()),
                        reason: None,
                    })
                }),
            )
            .unwrap();
        let page = store
            .list_visible_agent_messages(&target, &[], std::slice::from_ref(&team_id), None, 0, 10, None)
            .unwrap();
        assert_eq!(page.len(), 1);
        assert_eq!(page[0].id, message.id);
        assert!(store.record_agent_message_delivered(message.id).unwrap());
        assert!(
            store
                .mark_agent_message_read_for_agent(
                    message.id,
                    &target,
                    std::slice::from_ref(&team_id)
                )
                .unwrap()
                .is_some()
        );
        let event_target = target.clone();
        let event_target_session = target_session.clone();
        let event_sender = sender.clone();
        let event_sender_session = sender_session.clone();
        let event_team = team_id.clone();
        let (second_message, _) = store
            .insert_agent_message(
                &target_session,
                &sender_session,
                Some(&sender),
                &target,
                Some(&team_id),
                "team-msg-after-revoke",
                "must remain unread",
                false,
                "text",
                None,
                Box::new(move |id| {
                    KnownPayload::AgentMessageQueued(blora_events::AgentMessage {
                        message_id: id,
                        schema_version: 1,
                        correlation_id: None,
                        kind: "text".to_owned(),
                        sender_session_id: event_sender_session,
                        sender_agent_id: Some(event_sender),
                        target_session_id: event_target_session,
                        target_agent_id: event_target,
                        team_id: Some(event_team),
                        summary: "must remain unread".to_owned(),
                        text: Some("must remain unread".to_owned()),
                        reason: None,
                    })
                }),
            )
            .unwrap();
        assert!(
            store
                .record_agent_message_delivered(second_message.id)
                .unwrap()
        );
        store
            .set_team_task_status(&task, "review", None, None, None, None)
            .unwrap();
        store
            .set_team_task_status(&task, "done", None, None, None, None)
            .unwrap();
        assert!(!store.agent_is_active_in_team(&team_id, &sender).unwrap());
        assert!(store.agent_is_active_in_team(&team_id, &target).unwrap());
        assert!(
            store
                .mark_agent_message_read_for_agent(
                    second_message.id,
                    &target,
                    std::slice::from_ref(&team_id),
                )
                .unwrap()
                .is_none()
        );
        assert_eq!(
            store
                .get_agent_message(second_message.id)
                .unwrap()
                .unwrap()
                .status,
            "delivered"
        );
        assert!(
            store
                .list_visible_agent_messages(&target, &[], &[], None, 0, 10, None)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn agent_message_delivery_commits_transcript_and_status_once() {
        let store = SqliteStore::open_in_memory().unwrap();
        let sender = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let child = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: Some(sender.clone()),
            })
            .unwrap();
        let agent = AgentId::generate();
        let now = chrono::Utc::now();
        store
            .insert_agent(&crate::AgentRecord {
                id: agent.clone(),
                parent_session_id: sender.clone(),
                child_session_id: child.clone(),
                role: "worker".to_owned(),
                depth: 1,
                status: "running".to_owned(),
                budget_turns: 1,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: None,
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let sender_copy = sender.clone();
        let child_copy = child.clone();
        let agent_copy = agent.clone();
        let (item, _) = store
            .insert_agent_message(
                &child,
                &sender,
                None,
                &agent,
                None,
                "deliver-key",
                "deliver me",
                false,
                "text",
                None,
                Box::new(move |id| {
                    KnownPayload::AgentMessageQueued(blora_events::AgentMessage {
                        message_id: id,
                        schema_version: 1,
                        correlation_id: None,
                        kind: "text".to_owned(),
                        sender_session_id: sender_copy,
                        sender_agent_id: None,
                        target_session_id: child_copy,
                        target_agent_id: agent_copy,
                        team_id: None,
                        summary: "deliver me".to_owned(),
                        text: Some("deliver me".to_owned()),
                        reason: None,
                    })
                }),
            )
            .unwrap();
        let input = NewEvent::new(
            child.clone(),
            KnownPayload::UserInput(blora_events::UserInput {
                text: format!("[agent message from {sender}]\ndeliver me"),
                attachments: Vec::new(),
            }),
        );
        let delivered = store
            .deliver_agent_message(item.id, input.clone())
            .unwrap()
            .unwrap();
        assert_eq!(delivered.len(), 2);
        assert_eq!(delivered[0].event_type, "user.input");
        assert_eq!(delivered[1].event_type, "agent.message.delivered");
        assert!(
            store
                .deliver_agent_message(item.id, input)
                .unwrap()
                .is_none()
        );
        let rows = store
            .list_agent_messages(&agent, Some("delivered"), 0, 10)
            .unwrap();
        assert_eq!(rows.len(), 1);
        let read = store.mark_agent_message_read(item.id).unwrap().unwrap();
        assert_eq!(read.event_type, "agent.message.read");
        assert!(store.mark_agent_message_read(item.id).unwrap().is_none());
        let events = store.load_events(&child).unwrap();
        assert!(events.iter().any(|event| {
            event.event_type == "agent.message.queued" && event.payload["kind"] == "text"
        }));
        assert_eq!(
            store
                .list_agent_messages(&agent, Some("read"), 0, 10)
                .unwrap()
                .len(),
            1
        );
        let events = store.load_events(&child).unwrap();
        assert_eq!(
            events
                .iter()
                .filter(|event| event.event_type == "agent.message.delivered")
                .count(),
            1
        );
        let metrics = store.agent_message_metrics("/tmp").unwrap();
        assert_eq!(metrics.queued, 1);
        assert_eq!(metrics.delivered, 1);
        assert_eq!(metrics.pending, 0);
        assert_eq!(metrics.delivery_latency_samples, 1);
        assert_eq!(metrics.delivery_retries, 0);
        assert_eq!(
            events
                .iter()
                .filter(|event| event.event_type == "agent.message.read")
                .count(),
            1
        );
        assert_eq!(
            events
                .iter()
                .filter(|event| event.event_type == "user.input"
                    && event.payload["text"]
                        .as_str()
                        .unwrap()
                        .contains("deliver me"))
                .count(),
            1
        );
    }

    #[test]
    fn correlated_response_is_atomic_idempotent_and_preserves_failure_state() {
        let store = SqliteStore::open_in_memory().unwrap();
        let sender = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let child = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: Some(sender.clone()),
            })
            .unwrap();
        let agent = AgentId::generate();
        let sender_agent = AgentId::generate();
        let sender_child = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: Some(sender.clone()),
            })
            .unwrap();
        let now = Utc::now();
        store
            .insert_agent(&crate::AgentRecord {
                id: agent.clone(),
                parent_session_id: sender.clone(),
                child_session_id: child.clone(),
                role: "worker".to_owned(),
                depth: 1,
                status: "running".to_owned(),
                budget_turns: 2,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: None,
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        store
            .insert_agent(&crate::AgentRecord {
                id: sender_agent.clone(),
                parent_session_id: sender.clone(),
                child_session_id: sender_child.clone(),
                role: "worker".to_owned(),
                depth: 1,
                status: "running".to_owned(),
                budget_turns: 2,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: None,
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let (request, _) = store
            .insert_agent_message(
                &child,
                &sender_child,
                Some(&sender_agent),
                &agent,
                None,
                "request-key",
                "do task",
                false,
                "task",
                Some("corr"),
                Box::new(|id| {
                    KnownPayload::AgentMessageQueued(blora_events::AgentMessage {
                        message_id: id,
                        schema_version: 1,
                        correlation_id: Some("corr".to_owned()),
                        kind: "task".to_owned(),
                        sender_session_id: sender_child.clone(),
                        sender_agent_id: Some(sender_agent.clone()),
                        target_session_id: child.clone(),
                        target_agent_id: agent.clone(),
                        team_id: None,
                        summary: "do task".to_owned(),
                        text: Some("do task".to_owned()),
                        reason: None,
                    })
                }),
            )
            .unwrap();
        store.record_agent_message_delivered(request.id).unwrap();
        let result = store
            .complete_agent_message_response(
                request.id,
                &child,
                "response-key",
                Some("done"),
                None,
                Box::new(KnownPayload::AgentMessageResponded),
            )
            .unwrap()
            .unwrap();
        assert_eq!(result.1.event_type, "agent.message.responded");
        assert_eq!(
            store.get_agent_message(request.id).unwrap().unwrap().status,
            "responded"
        );
        assert_eq!(
            store
                .get_agent_message(result.0)
                .unwrap()
                .unwrap()
                .correlation_id
                .as_deref(),
            Some("corr")
        );
        assert_eq!(
            store
                .get_agent_message(result.0)
                .unwrap()
                .unwrap()
                .target_agent_id
                .as_ref(),
            Some(&sender_agent)
        );
        assert_eq!(
            store
                .load_events(&sender_child)
                .unwrap()
                .iter()
                .filter(|event| event.event_type == "agent.message.queued")
                .count(),
            1
        );
        let retry = store
            .complete_agent_message_response(
                request.id,
                &child,
                "response-key",
                Some("done"),
                None,
                Box::new(KnownPayload::AgentMessageResponded),
            )
            .unwrap()
            .unwrap();
        assert_eq!(retry.0, result.0);
        assert_eq!(retry.1.event_type, "agent.message.responded");
        let conflict = store.complete_agent_message_response(
            request.id,
            &child,
            "response-key",
            Some("different body"),
            None,
            Box::new(KnownPayload::AgentMessageResponded),
        );
        assert!(conflict.is_err());
        assert!(
            store
                .complete_agent_message_response(
                    request.id,
                    &child,
                    "other",
                    Some("different"),
                    None,
                    Box::new(KnownPayload::AgentMessageResponded),
                )
                .unwrap()
                .is_none()
        );
        let (failed_request, _) = store
            .insert_agent_message(
                &child,
                &sender_child,
                Some(&sender_agent),
                &agent,
                None,
                "failure-request-key",
                "check permission",
                false,
                "approval_request",
                Some("corr-failure"),
                Box::new(|id| {
                    KnownPayload::AgentMessageQueued(blora_events::AgentMessage {
                        message_id: id,
                        schema_version: 1,
                        correlation_id: Some("corr-failure".to_owned()),
                        kind: "approval_request".to_owned(),
                        sender_session_id: sender_child.clone(),
                        sender_agent_id: Some(sender_agent.clone()),
                        target_session_id: child.clone(),
                        target_agent_id: agent.clone(),
                        team_id: None,
                        summary: "check permission".to_owned(),
                        text: Some("check permission".to_owned()),
                        reason: None,
                    })
                }),
            )
            .unwrap();
        store
            .record_agent_message_delivered(failed_request.id)
            .unwrap();
        let failed = store
            .complete_agent_message_response(
                failed_request.id,
                &child,
                "failure-key",
                None,
                Some("approval denied"),
                Box::new(KnownPayload::AgentMessageFailed),
            )
            .unwrap()
            .unwrap();
        assert_eq!(failed.1.event_type, "agent.message.failed");
        assert_eq!(
            store
                .get_agent_message(failed_request.id)
                .unwrap()
                .unwrap()
                .status,
            "failed"
        );
        let failure_message = store.get_agent_message(failed.0).unwrap().unwrap();
        assert_eq!(failure_message.text, "approval denied");
        assert_eq!(
            failure_message.rejection_reason.as_deref(),
            Some("approval denied")
        );
        let failure_retry = store
            .complete_agent_message_response(
                failed_request.id,
                &child,
                "failure-key",
                None,
                Some("approval denied"),
                Box::new(KnownPayload::AgentMessageFailed),
            )
            .unwrap()
            .unwrap();
        assert_eq!(failure_retry.0, failed.0);
        assert_eq!(failure_retry.1.event_type, "agent.message.failed");
        assert!(
            store
                .complete_agent_message_response(
                    failed_request.id,
                    &child,
                    "failure-key",
                    None,
                    Some("different reason"),
                    Box::new(KnownPayload::AgentMessageFailed),
                )
                .is_err()
        );
    }

    #[test]
    fn team_message_response_is_rejected_after_sender_dispatch_ends() {
        let store = SqliteStore::open_in_memory().unwrap();
        let parent = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".into(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let sender_session = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".into(),
                mode: blora_types::Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let target_session = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".into(),
                mode: blora_types::Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let sender = AgentId::generate();
        let target = AgentId::generate();
        let now = Utc::now();
        for (id, child) in [
            (sender.clone(), sender_session.clone()),
            (target.clone(), target_session.clone()),
        ] {
            store
                .insert_agent(&crate::AgentRecord {
                    id,
                    parent_session_id: parent.clone(),
                    child_session_id: child,
                    role: "worker".into(),
                    depth: 1,
                    status: "running".into(),
                    budget_turns: 2,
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
        let team = blora_types::TeamId::generate();
        store
            .insert_team(&crate::TeamRecord {
                owner_session_id: Some(parent),
                id: team.clone(),
                workspace_path: "/tmp".into(),
                name: "response revocation".into(),
                description: None,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let sender_task = blora_types::TeamTaskId::generate();
        let target_task = blora_types::TeamTaskId::generate();
        for (task, agent) in [
            (sender_task.clone(), sender.clone()),
            (target_task, target.clone()),
        ] {
            store
                .insert_team_task(&crate::TeamTaskRecord {
                    dispatch_agent_id: None,
                    attempt: 0,
                    max_attempts: 2,
                    id: task.clone(),
                    team_id: team.clone(),
                    column_id: None,
                    title: "active response dispatch".into(),
                    description: None,
                    status: "in_progress".into(),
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
            store.record_team_task_dispatch(&task, &agent).unwrap();
        }
        let event_sender = sender.clone();
        let event_target = target.clone();
        let event_sender_session = sender_session.clone();
        let event_target_session = target_session.clone();
        let event_team = team.clone();
        let (request, _) = store
            .insert_agent_message(
                &target_session,
                &sender_session,
                Some(&sender),
                &target,
                Some(&team),
                "team-request",
                "complete task",
                false,
                "task",
                Some("team-correlation"),
                Box::new(move |id| {
                    KnownPayload::AgentMessageQueued(blora_events::AgentMessage {
                        message_id: id,
                        schema_version: 1,
                        correlation_id: Some("team-correlation".into()),
                        kind: "task".into(),
                        sender_session_id: event_sender_session,
                        sender_agent_id: Some(event_sender),
                        target_session_id: event_target_session,
                        target_agent_id: event_target,
                        team_id: Some(event_team),
                        summary: "complete task".into(),
                        text: Some("complete task".into()),
                        reason: None,
                    })
                }),
            )
            .unwrap();
        store.record_agent_message_delivered(request.id).unwrap();
        store
            .set_team_task_status(&sender_task, "review", None, None, None, None)
            .unwrap();
        store
            .set_team_task_status(&sender_task, "done", None, None, None, None)
            .unwrap();
        assert!(
            store
                .complete_agent_message_response(
                    request.id,
                    &target_session,
                    "response-after-revoke",
                    Some("completed"),
                    None,
                    Box::new(KnownPayload::AgentMessageResponded),
                )
                .is_err()
        );
        assert_eq!(
            store.get_agent_message(request.id).unwrap().unwrap().status,
            "delivered"
        );
    }

    #[test]
    fn finishing_agent_rejects_undelivered_messages_atomically() {
        let store = SqliteStore::open_in_memory().unwrap();
        let parent = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let child = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: blora_types::Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let agent = AgentId::generate();
        let now = chrono::Utc::now();
        store
            .insert_agent(&crate::AgentRecord {
                id: agent.clone(),
                parent_session_id: parent.clone(),
                child_session_id: child.clone(),
                role: "worker".to_owned(),
                depth: 1,
                status: "running".to_owned(),
                budget_turns: 1,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: None,
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let parent_for_event = parent.clone();
        let child_for_event = child.clone();
        let agent_for_event = agent.clone();
        let (message, _) = store
            .insert_agent_message(
                &child,
                &parent,
                None,
                &agent,
                None,
                "finish-key",
                "still queued",
                false,
                "text",
                None,
                move |message_id| {
                    KnownPayload::AgentMessageQueued(blora_events::AgentMessage {
                        message_id,
                        schema_version: 1,
                        correlation_id: None,
                        kind: "text".to_owned(),
                        sender_session_id: parent_for_event,
                        sender_agent_id: None,
                        target_session_id: child_for_event,
                        target_agent_id: agent_for_event,
                        team_id: None,
                        summary: "still queued".to_owned(),
                        text: Some("still queued".to_owned()),
                        reason: None,
                    })
                },
            )
            .unwrap();
        let finished = store
            .finish_agent_with_event(
                &agent,
                "completed",
                Some("done"),
                KnownPayload::SubagentCompleted(blora_events::SubagentCompleted {
                    agent_id: agent.clone(),
                    summary: Some("done".to_owned()),
                    input_tokens: 0,
                    output_tokens: 0,
                    turns: 0,
                }),
                now,
                None,
            )
            .unwrap();
        assert!(finished);
        let messages = store
            .list_agent_messages(&agent, Some("rejected"), 0, 10)
            .unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].id, message.id);
        assert_eq!(messages[0].status, "rejected");
        let events = store.load_events(&child).unwrap();
        assert_eq!(
            events
                .iter()
                .filter(|event| event.event_type == "agent.message.rejected")
                .count(),
            1
        );
        assert_eq!(
            events
                .iter()
                .filter(|event| event.event_type == "agent.message.queued")
                .count(),
            1
        );
    }
}

impl SqliteStore {
    pub fn agent_message_metrics(
        &self,
        workspace_path: &str,
    ) -> Result<crate::AgentMessageMetrics> {
        let conn = self.lock();
        let (queued, delivered, pending, failed, latency_total, latency_samples, delivery_retries): (i64, i64, i64, i64, i64, i64, i64) = conn.query_row(
            "SELECT COUNT(*),
                    COALESCE(SUM(CASE WHEN m.consumed_at IS NOT NULL THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN m.status='pending' THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN m.status IN ('failed','rejected') THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN m.consumed_at IS NOT NULL THEN MAX(0, CAST((julianday(m.consumed_at)-julianday(m.created_at))*86400000 AS INTEGER)) ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN m.consumed_at IS NOT NULL THEN 1 ELSE 0 END), 0),
                    COALESCE((SELECT SUM(MAX(0, retry_count - 1)) FROM (
                                SELECT COUNT(*) AS retry_count FROM events e
                                JOIN sessions event_session ON event_session.id=e.session_id
                                WHERE event_session.workspace_path=?1
                                  AND e.event_type='subagent.resume_failed'
                                  AND json_extract(e.payload, '$.message_id')=m.id
                                GROUP BY json_extract(e.payload, '$.message_id')
                              )), 0)
             FROM steers m JOIN sessions s ON s.id=m.session_id
             WHERE m.mode='agent_message' AND s.workspace_path=?1",
            [workspace_path],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?)),
        ).map_err(BloraError::storage)?;
        Ok(crate::AgentMessageMetrics {
            queued: queued.max(0) as u64,
            delivered: delivered.max(0) as u64,
            pending: pending.max(0) as u64,
            failed: failed.max(0) as u64,
            delivery_latency_total_ms: latency_total.max(0) as u64,
            delivery_latency_samples: latency_samples.max(0) as u64,
            delivery_retries: delivery_retries.max(0) as u64,
        })
    }

    pub fn agent_run_duration_metrics(
        &self,
        workspace_path: &str,
    ) -> Result<crate::AgentRunDurationMetrics> {
        let conn = self.lock();
        let (total, samples): (i64, i64) = conn.query_row(
            "SELECT COALESCE(SUM(MAX(0, CAST((julianday(r.updated_at)-julianday(r.created_at))*86400000 AS INTEGER))), 0),
                    COUNT(*)
             FROM runs r
             JOIN agents a ON a.child_session_id=r.session_id
             JOIN sessions s ON s.id=r.session_id
             WHERE s.workspace_path=?1 AND r.status IN ('completed','failed','cancelled')",
            [workspace_path],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).map_err(BloraError::storage)?;
        Ok(crate::AgentRunDurationMetrics {
            duration_total_ms: total.max(0) as u64,
            duration_samples: samples.max(0) as u64,
        })
    }

    pub fn list_agents_for_message_wakeup(&self) -> Result<Vec<crate::AgentRecord>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT DISTINCT agents.id, agents.parent_session_id, agents.child_session_id,
                        agents.role, agents.depth, agents.status, agents.budget_turns, agents.summary,
                        agents.summary_delivered, agents.owner_pid, agents.cancel_requested,
                        agents.created_at, agents.updated_at, agents.workspace_read_only
                 FROM agents JOIN steers ON steers.target_agent_id=agents.id
                 WHERE agents.status IN ('completed','failed')
                   AND agents.cancel_requested=0 AND steers.mode='agent_message'
                   AND steers.status='pending' AND steers.wake_requested=1
                 ORDER BY agents.created_at",
            )
            .map_err(BloraError::storage)?;
        let ids = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(BloraError::storage)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(BloraError::storage)?;
        drop(stmt);
        drop(conn);
        ids.into_iter()
            .map(|id| self.get_agent(&AgentId::parse(&id)?))
            .collect()
    }

    pub fn pending_agent_messages(&self, session: &SessionId) -> Result<Vec<InboxItem>> {
        let conn = self.lock();
        let now = self.clock.now();
        let mut stmt = conn.prepare(
            "SELECT id, mode, message, attachments, client_message_id, status, sender_session_id,
                    sender_agent_id, target_agent_id, message_team_id, wake_requested, created_at,
                    message_kind, correlation_id, rejection_reason
             FROM steers WHERE session_id=?1 AND mode='agent_message' AND status='pending'
             ORDER BY id",
        ).map_err(BloraError::storage)?;
        stmt.query_map([session.as_str()], move |row| read_item(row, now))
            .map_err(BloraError::storage)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(BloraError::storage)
    }

    pub fn deliver_agent_message(
        &self,
        id: i64,
        event: NewEvent,
    ) -> Result<Option<Vec<EventEnvelope>>> {
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let item: Option<String> = tx.query_row(
            "SELECT session_id FROM steers WHERE id=?1 AND mode='agent_message' AND status='pending'",
            [id], |row| row.get(0),
        ).optional().map_err(BloraError::storage)?;
        let Some(session) = item else {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(None);
        };
        if session != event.session_id.as_str() {
            return Err(BloraError::storage(
                "agent message delivery session mismatch",
            ));
        }
        let payload = self.agent_message_status_payload(&tx, id, None)?;
        let Some(payload) = payload else {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(None);
        };
        let mut input_event = event;
        input_event
            .metadata
            .insert("agent_message_id".to_owned(), serde_json::json!(id));
        let envelope = self.append_in_transaction(&tx, input_event)?;
        tx.execute(
            "UPDATE steers SET status='delivered', consumed_at=?2 WHERE id=?1 AND status='pending'",
            params![id, self.clock.now().to_rfc3339()],
        )
        .map_err(BloraError::storage)?;
        let delivered_event =
            self.append_agent_event(&tx, &session, KnownPayload::AgentMessageDelivered(payload))?;
        tx.commit().map_err(BloraError::storage)?;
        Ok(Some(vec![envelope, delivered_event]))
    }

    pub fn record_agent_message_delivered(&self, id: i64) -> Result<bool> {
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let payload = self.agent_message_status_payload(&tx, id, None)?;
        let Some(payload) = payload else {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(false);
        };
        let changed = tx
            .execute(
                "UPDATE steers SET status='delivered', consumed_at=?2 WHERE id=?1 AND mode='agent_message' AND status='pending'",
                params![id, self.clock.now().to_rfc3339()],
            )
            .map_err(BloraError::storage)?;
        if changed == 0 {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(false);
        }
        let target_session = payload.target_session_id.clone();
        self.append_agent_event(
            &tx,
            target_session.as_str(),
            KnownPayload::AgentMessageDelivered(payload),
        )?;
        tx.commit().map_err(BloraError::storage)?;
        Ok(true)
    }

    fn agent_message_status_payload(
        &self,
        tx: &rusqlite::Transaction<'_>,
        id: i64,
        reason: Option<&str>,
    ) -> Result<Option<blora_events::AgentMessage>> {
        let row: Option<(String,String,Option<String>,Option<String>,Option<String>,String,String,String,Option<String>)> = tx.query_row(
            "SELECT session_id,sender_session_id,sender_agent_id,target_agent_id,message_team_id,agent_message_key,message,message_kind,correlation_id FROM steers WHERE id=?1 AND mode='agent_message'",
            [id], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?,row.get(5)?,row.get(6)?,row.get(7)?,row.get(8)?)),
        ).optional().map_err(BloraError::storage)?;
        row.map(
            |(
                target_session,
                sender_session,
                sender_agent,
                target_agent,
                team,
                _key,
                text,
                kind,
                correlation_id,
            )| {
                Ok(blora_events::AgentMessage {
                    message_id: id,
                    schema_version: 1,
                    correlation_id,
                    kind,
                    sender_session_id: SessionId::parse(&sender_session)?,
                    sender_agent_id: sender_agent.as_deref().map(AgentId::parse).transpose()?,
                    target_session_id: SessionId::parse(&target_session)?,
                    target_agent_id: AgentId::parse(
                        target_agent
                            .as_deref()
                            .ok_or_else(|| BloraError::storage("agent message missing target"))?,
                    )?,
                    team_id: team
                        .as_deref()
                        .map(blora_types::TeamId::parse)
                        .transpose()?,
                    summary: text.chars().take(160).collect(),
                    text: Some(text),
                    reason: reason.map(str::to_owned),
                })
            },
        )
        .transpose()
    }

    pub fn insert_agent_message(
        &self,
        target_session: &SessionId,
        sender_session: &SessionId,
        sender_agent: Option<&AgentId>,
        target_agent: &AgentId,
        team: Option<&blora_types::TeamId>,
        key: &str,
        text: &str,
        wake: bool,
        kind: &str,
        correlation_id: Option<&str>,
        event: impl FnOnce(i64) -> KnownPayload,
    ) -> Result<(InboxItem, Option<EventEnvelope>)> {
        if key.trim().is_empty() || text.trim().is_empty() {
            return Err(BloraError::storage(
                "agent message key and text are required",
            ));
        }
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        super::event_store::session_exists(&tx, target_session)?;
        super::event_store::session_exists(&tx, sender_session)?;
        let digest = format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&(kind, correlation_id, text)).map_err(BloraError::storage)?
            )
        );
        let existing: Option<(i64, String, String, String, String, String, Option<String>, String, String, String)> = tx.query_row(
            "SELECT id, mode, message, attachments, client_message_id, status, submission_hash, sender_session_id, session_id, created_at
             FROM steers WHERE sender_session_id=?1 AND target_agent_id=?2 AND agent_message_key=?3",
            params![sender_session.as_str(), target_agent.as_str(), key],
            |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?,row.get(5)?,row.get(6)?,row.get(7)?,row.get(8)?,row.get(9)?)),
        ).optional().map_err(BloraError::storage)?;
        let now = self.clock.now();
        let (item, event) = if let Some((
            id,
            mode,
            message,
            attachments,
            client_key,
            status,
            original,
            stored_sender_session,
            _stored_session,
            created_at,
        )) = existing
        {
            if original.as_deref() != Some(digest.as_str()) {
                return Err(BloraError::storage(
                    "agent message idempotency key conflict",
                ));
            }
            let original_item: (Option<String>, Option<String>, Option<String>, bool, String, Option<String>, Option<String>) = tx.query_row(
                "SELECT sender_session_id, sender_agent_id, message_team_id, wake_requested, message_kind, correlation_id, rejection_reason FROM steers WHERE id=?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?)),
            ).map_err(BloraError::storage)?;
            if original_item.4 != kind || original_item.5.as_deref() != correlation_id {
                return Err(BloraError::storage(
                    "agent message idempotency key conflicts with stored kind or correlation_id",
                ));
            }
            let attachments = serde_json::from_str(&attachments).map_err(BloraError::storage)?;
            let message_team_id = original_item
                .2
                .as_deref()
                .map(blora_types::TeamId::parse)
                .transpose()?;
            let message_kind = Some(original_item.4.clone());
            let correlation_id = original_item.5.clone();
            let (response_deadline_at, response_overdue) = super::inbox::response_deadline(
                Some(&created_at),
                &status,
                message_kind.as_deref(),
                correlation_id.as_deref(),
                now,
            );
            let item = InboxItem {
                id,
                mode,
                text: message,
                attachments,
                client_message_id: client_key,
                status,
                created_at: Some(created_at),
                sender_session_id: Some(SessionId::parse(&stored_sender_session)?),
                // The sender metadata stays immutable across idempotent retries.
                sender_agent_id: original_item.1.as_deref().map(AgentId::parse).transpose()?,
                target_agent_id: Some(target_agent.clone()),
                message_team_id,
                wake_requested: original_item.3,
                message_kind,
                correlation_id,
                rejection_reason: original_item.6.clone(),
                response_deadline_at,
                response_overdue,
            };
            (item, None)
        } else {
            let linked_target: Option<String> = tx
                .query_row(
                    "SELECT child_session_id FROM agents WHERE id=?1",
                    [target_agent.as_str()],
                    |row| row.get(0),
                )
                .optional()
                .map_err(BloraError::storage)?;
            if linked_target.as_deref() != Some(target_session.as_str()) {
                return Err(BloraError::storage("agent message target session mismatch"));
            }
            let now = self.clock.now().to_rfc3339();
            let inbox_key = format!("agent-message:{}:{}", sender_session, key);
            let inserted = tx
                .execute(
                    "INSERT INTO steers (session_id, mode, message, attachments, client_message_id,
                 created_at, submission_hash, sender_session_id, sender_agent_id, target_agent_id,
                 message_team_id, agent_message_key, wake_requested, status, message_kind, correlation_id)
                 VALUES (?1,'agent_message',?2,'[]',?3,?4,?5,?6,?7,?8,?9,?11,?10,'pending',?12,?13)",
                    params![
                        target_session.as_str(),
                        text,
                        inbox_key,
                        now.clone(),
                        digest,
                        sender_session.as_str(),
                        sender_agent.map(AgentId::as_str),
                        target_agent.as_str(),
                        team.map(blora_types::TeamId::as_str),
                        wake,
                        key,
                        kind,
                        correlation_id
                    ],
                )
                .map_err(BloraError::storage)?;
            if inserted != 1 {
                return Err(BloraError::storage("agent message could not be inserted"));
            }
            let id = tx.last_insert_rowid();
            let (response_deadline_at, response_overdue) = super::inbox::response_deadline(
                Some(&now),
                "pending",
                Some(kind),
                correlation_id,
                self.clock.now(),
            );
            let item = InboxItem {
                id,
                mode: "agent_message".to_owned(),
                text: text.to_owned(),
                attachments: serde_json::json!([]),
                client_message_id: key.to_owned(),
                status: "pending".to_owned(),
                created_at: Some(now),
                sender_session_id: Some(sender_session.clone()),
                sender_agent_id: sender_agent.cloned(),
                target_agent_id: Some(target_agent.clone()),
                message_team_id: team.cloned(),
                wake_requested: wake,
                message_kind: Some(kind.to_owned()),
                correlation_id: correlation_id.map(str::to_owned),
                rejection_reason: None,
                response_deadline_at,
                response_overdue,
            };
            let envelope = self.append_agent_event(&tx, target_session.as_str(), event(id))?;
            (item, Some(envelope))
        };
        tx.commit().map_err(BloraError::storage)?;
        Ok((item, event))
    }

    pub fn list_agent_messages(
        &self,
        agent: &AgentId,
        status: Option<&str>,
        after: i64,
        limit: usize,
    ) -> Result<Vec<InboxItem>> {
        let conn = self.lock();
        let now = self.clock.now();
        let mut stmt = conn.prepare(
            "SELECT id, mode, message, attachments, client_message_id, status, sender_session_id,
                    sender_agent_id, target_agent_id, message_team_id, wake_requested, created_at,
                    message_kind, correlation_id, rejection_reason
             FROM steers WHERE target_agent_id=?1 AND mode='agent_message'
               AND (?2 IS NULL OR status=?2) AND id>?3 ORDER BY id LIMIT ?4",
        ).map_err(BloraError::storage)?;
        stmt.query_map(
            params![agent.as_str(), status, after, limit.clamp(1, 100) as i64],
            move |row| read_item(row, now),
        )
        .map_err(BloraError::storage)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(BloraError::storage)
    }

    pub fn list_agent_messages_for_session(
        &self,
        agent: &AgentId,
        session: &SessionId,
        team_ids: &[blora_types::TeamId],
        status: Option<&str>,
        after: i64,
        limit: usize,
    ) -> Result<Vec<InboxItem>> {
        let conn = self.lock();
        let now = self.clock.now();
        let team_placeholders = std::iter::repeat_n("?", team_ids.len())
            .collect::<Vec<_>>()
            .join(",");
        let team_clause = if team_ids.is_empty() {
            "0".to_owned()
        } else {
            format!("message_team_id IN ({team_placeholders})")
        };
        let status_parameter = team_ids.len() + 3;
        let after_parameter = status_parameter + 1;
        let limit_parameter = after_parameter + 1;
        let sql = format!(
            "SELECT id, mode, message, attachments, client_message_id, status, sender_session_id,
                    sender_agent_id, target_agent_id, message_team_id, wake_requested, created_at,
                    message_kind, correlation_id, rejection_reason
             FROM steers
             WHERE mode='agent_message' AND target_agent_id=?1
                 AND (sender_session_id=?2 OR session_id=?2 OR {team_clause})
               AND (?{status_parameter} IS NULL OR status=?{status_parameter})
               AND id>?{after_parameter}
             ORDER BY id LIMIT ?{limit_parameter}"
        );
        let mut values = vec![
            rusqlite::types::Value::Text(agent.to_string()),
            rusqlite::types::Value::Text(session.to_string()),
        ];
        values.extend(
            team_ids
                .iter()
                .map(|team| rusqlite::types::Value::Text(team.to_string())),
        );
        values.push(status.map_or(rusqlite::types::Value::Null, |status| {
            rusqlite::types::Value::Text(status.to_owned())
        }));
        values.push(rusqlite::types::Value::Integer(after.max(0)));
        values.push(rusqlite::types::Value::Integer(limit.clamp(1, 100) as i64));
        let mut stmt = conn.prepare(&sql).map_err(BloraError::storage)?;
        stmt.query_map(rusqlite::params_from_iter(values), move |row| {
            read_item(row, now)
        })
        .map_err(BloraError::storage)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(BloraError::storage)
    }

    pub fn list_visible_agent_messages(
        &self,
        agent: &AgentId,
        visible_sessions: &[SessionId],
        team_ids: &[blora_types::TeamId],
        status: Option<&str>,
        after: i64,
        limit: usize,
        sender_session_id: Option<&SessionId>,
    ) -> Result<Vec<InboxItem>> {
        if visible_sessions.is_empty() && team_ids.is_empty() && sender_session_id.is_none() {
            return Ok(Vec::new());
        }
        let conn = self.lock();
        let now = self.clock.now();
        let mut stmt = conn
            .prepare(
                "SELECT id, mode, message, attachments, client_message_id, status, sender_session_id,
                        sender_agent_id, target_agent_id, message_team_id, wake_requested, created_at,
                        message_kind, correlation_id, rejection_reason
                 FROM steers
                 WHERE mode='agent_message' AND target_agent_id=?1
                   AND id>?2
                   AND (?3 IS NULL OR status=?3)
                   AND (?4 IS NULL OR sender_session_id=?4)
                 ORDER BY id",
            )
            .map_err(BloraError::storage)?;
        let rows = stmt
            .query_map(
                params![
                    agent.as_str(),
                    after.max(0),
                    status,
                    sender_session_id.map(SessionId::as_str),
                ],
                move |row| read_item(row, now),
            )
            .map_err(BloraError::storage)?;
        let mut messages = Vec::new();
        for row in rows {
            let message = row.map_err(BloraError::storage)?;
            let session_visible = message.sender_session_id.as_ref().is_some_and(|session| {
                visible_sessions.contains(session)
            });
            let team_visible = message.message_team_id.as_ref().is_some_and(|team| {
                team_ids.contains(team)
                    && message.sender_session_id.as_ref().is_some_and(|sender| {
                        self.store_team_message_is_active_in_transaction(
                            &conn,
                            agent,
                            sender,
                            team,
                        )
                        .unwrap_or(false)
                    })
            });
            if session_visible || team_visible {
                messages.push(message);
            }
            if messages.len() >= limit.clamp(1, 101) {
                break;
            }
        }
        Ok(messages)
    }

    fn store_team_message_is_active_in_transaction(
        &self,
        conn: &rusqlite::Connection,
        agent: &AgentId,
        sender_session: &SessionId,
        team: &blora_types::TeamId,
    ) -> Result<bool> {
        conn.query_row(
            "SELECT EXISTS (
               SELECT 1 FROM team_tasks recipient_task
               WHERE recipient_task.dispatch_agent_id=?1
                 AND recipient_task.team_id=?2
                 AND recipient_task.status IN ('in_progress','review')
             ) AND EXISTS (
               SELECT 1 FROM agents sender
               JOIN team_tasks sender_task ON sender_task.dispatch_agent_id=sender.id
               WHERE sender.child_session_id=?3
                 AND sender_task.team_id=?2
                 AND sender_task.status IN ('in_progress','review')
             )",
            params![agent.as_str(), team.as_str(), sender_session.as_str()],
            |row| row.get(0),
        )
        .map_err(BloraError::storage)
    }

    pub fn get_agent_message(&self, id: i64) -> Result<Option<InboxItem>> {
        let conn = self.lock();
        let now = self.clock.now();
        conn.query_row(
            "SELECT id, mode, message, attachments, client_message_id, status, sender_session_id,
                    sender_agent_id, target_agent_id, message_team_id, wake_requested, created_at,
                    message_kind, correlation_id, rejection_reason
             FROM steers WHERE id=?1 AND mode='agent_message'",
            [id],
            move |row| read_item(row, now),
        )
        .optional()
        .map_err(BloraError::storage)
    }

    pub fn complete_agent_message_response(
        &self,
        request_id: i64,
        responder_session: &SessionId,
        response_key: &str,
        response_text: Option<&str>,
        failure_reason: Option<&str>,
        event: impl FnOnce(blora_events::AgentMessageResponse) -> KnownPayload,
    ) -> Result<Option<(i64, EventEnvelope)>> {
        if response_key.trim().is_empty() || response_key.len() > 256 {
            return Err(BloraError::storage("response key must be 1..=256 bytes"));
        }
        if response_text.is_some_and(|text| text.trim().is_empty() || text.chars().count() > 20_000)
            || failure_reason.is_some_and(|reason| reason.trim().is_empty() || reason.len() > 2048)
            || response_text.is_some() == failure_reason.is_some()
        {
            return Err(BloraError::storage(
                "response must contain text or a failure reason",
            ));
        }
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let request: Option<(
            String,
            Option<String>,
            String,
            String,
            String,
            String,
            String,
            Option<String>,
            Option<String>,
        )> = tx
            .query_row(
                "SELECT sender_session_id,sender_agent_id,session_id,target_agent_id,message_kind,
                        status,message,correlation_id,message_team_id
                 FROM steers WHERE id=?1 AND mode='agent_message'",
                [request_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                        row.get(8)?,
                    ))
                },
            )
            .optional()
            .map_err(BloraError::storage)?;
        let Some((
            sender,
            sender_agent,
            target_session,
            target_agent,
            kind,
            status,
            _text,
            correlation,
            message_team,
        )) = request
        else {
            return Ok(None);
        };
        let sender_agent_id = sender_agent
            .as_deref()
            .map(AgentId::parse)
            .transpose()?
            .ok_or_else(|| {
                BloraError::Policy("correlated responses require an agent sender".to_owned())
            })?;
        let Some(correlation_id) = correlation.filter(|value| !value.trim().is_empty()) else {
            return Err(BloraError::storage("request message has no correlation_id"));
        };
        if status != "delivered" && status != "read" && status != "responded" && status != "failed"
        {
            return Err(BloraError::IllegalTransition {
                from: status.clone(),
                to: "responded".to_owned(),
            });
        }
        if target_session != responder_session.as_str() {
            return Err(BloraError::Policy(
                "response agent does not match the request recipient".to_owned(),
            ));
        }
        if !matches!(
            kind.as_str(),
            "task" | "approval_request" | "shutdown_request"
        ) {
            return Err(BloraError::Policy(format!(
                "message kind {kind} is not a correlated request"
            )));
        }
        let responder_agent: Option<String> = tx
            .query_row(
                "SELECT id FROM agents WHERE child_session_id=?1",
                [responder_session.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(BloraError::storage)?;
        if responder_agent.as_deref() != Some(target_agent.as_str()) {
            return Err(BloraError::Policy(
                "response agent does not match the request recipient".to_owned(),
            ));
        }
        if let Some(team) = message_team.as_deref() {
            let active: bool = tx
                .query_row(
                    "SELECT
                        EXISTS(SELECT 1 FROM team_tasks WHERE team_id=?1 AND dispatch_agent_id=?2 AND status IN ('in_progress','review'))
                        AND EXISTS(SELECT 1 FROM team_tasks WHERE team_id=?1 AND dispatch_agent_id=?3 AND status IN ('in_progress','review'))
                        AND EXISTS(SELECT 1 FROM agents WHERE id=?3 AND child_session_id=?4)",
                    params![team, target_agent.as_str(), sender_agent_id.as_str(), sender],
                    |row| row.get(0),
                )
                .map_err(BloraError::storage)?;
            if !active {
                return Err(BloraError::Policy(
                    "team dispatch ended before the response was accepted".to_owned(),
                ));
            }
        }
        if status == "responded" || status == "failed" {
            let previous: Option<(i64, String, String, Option<String>)> = tx.query_row(
                "SELECT id,message,message_kind,rejection_reason FROM steers WHERE mode='agent_message' AND sender_session_id=?1
                   AND sender_agent_id=?2 AND target_agent_id=?3 AND agent_message_key=?4",
                params![responder_session.as_str(), target_agent.as_str(), sender_agent_id.as_str(), response_key],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            ).optional().map_err(BloraError::storage)?;
            if let Some((id, text, kind, reason)) = previous {
                if response_text.is_some_and(|response| response != text)
                    || reason.as_deref() != failure_reason
                    || kind
                        != if response_text.is_some() {
                            "task_result"
                        } else {
                            "status"
                        }
                {
                    return Err(BloraError::storage("response idempotency key conflict"));
                }
                let event =
                    Self::response_event_in_transaction(&tx, responder_session, request_id)?;
                tx.commit().map_err(BloraError::storage)?;
                return Ok(Some((id, event)));
            }
            tx.commit().map_err(BloraError::storage)?;
            return Ok(None);
        }
        let existing: Option<(i64, String, Option<String>, String, String, String)> = tx
            .query_row(
                "SELECT id,message,correlation_id,status,agent_message_key,message_kind FROM steers WHERE mode='agent_message' AND sender_session_id=?1
                   AND sender_agent_id=?2 AND target_agent_id=?3 AND agent_message_key=?4",
                params![
                    responder_session.as_str(),
                    target_agent,
                    sender_agent_id.as_str(),
                    response_key
                ],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
            )
            .optional()
            .map_err(BloraError::storage)?;
        if let Some((id, text, stored_correlation, status, stored_key, stored_kind)) = existing {
            let expected_body = response_text.unwrap_or_else(|| failure_reason.unwrap_or_default());
            if expected_body != text
                || stored_correlation.as_deref() != Some(correlation_id.as_str())
                || stored_key != response_key
                || stored_kind
                    != if response_text.is_some() {
                        "task_result"
                    } else {
                        "status"
                    }
            {
                return Err(BloraError::storage("response idempotency key conflict"));
            }
            if status != "responded" && status != "failed" {
                return Err(BloraError::IllegalTransition {
                    from: status,
                    to: "response replay".to_owned(),
                });
            }
            let event = Self::response_event_in_transaction(&tx, responder_session, request_id)?;
            tx.commit().map_err(BloraError::storage)?;
            return Ok(Some((id, event)));
        }
        if status == "responded" || status == "failed" {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(None);
        }
        let target_agent_id = sender_agent_id;
        let sender_session_id = SessionId::parse(&sender)?;
        let response_kind = if response_text.is_some() {
            "task_result"
        } else {
            "status"
        };
        let response_body = response_text.unwrap_or_else(|| failure_reason.unwrap_or_default());
        tx.execute(
            "INSERT INTO steers (session_id,mode,message,attachments,client_message_id,created_at,
                sender_session_id,sender_agent_id,target_agent_id,agent_message_key,status,message_kind,correlation_id,wake_requested,rejection_reason)
             VALUES (?1,'agent_message',?2,'[]',?3,?4,?5,?6,?7,?8,'pending',?9,?10,1,?11)",
            params![sender_session_id.as_str(), response_body, format!("agent-message:{}:{}", responder_session, response_key), self.clock.now().to_rfc3339(), responder_session.as_str(), Some(target_agent.as_str()), target_agent_id.as_str(), response_key, response_kind, correlation_id, failure_reason],
        ).map_err(BloraError::storage)?;
        let response_message_id = Some(tx.last_insert_rowid());
        let payload = blora_events::AgentMessageResponse {
            request_message_id: request_id,
            response_message_id,
            correlation_id: correlation_id.clone(),
            sender_session_id: responder_session.clone(),
            sender_agent_id: tx
                .query_row(
                    "SELECT id FROM agents WHERE child_session_id=?1",
                    [responder_session.as_str()],
                    |row| row.get::<_, String>(0),
                )
                .optional()
                .map_err(BloraError::storage)?
                .map(|value| AgentId::parse(&value))
                .transpose()?,
            target_session_id: sender_session_id.clone(),
            target_agent_id: target_agent_id.clone(),
            summary: response_text.map(|text| text.chars().take(160).collect()),
            reason: failure_reason.map(str::to_owned),
        };
        let event = event(payload);
        let envelope = self.append_agent_event(&tx, responder_session.as_str(), event)?;
        let response_payload = blora_events::AgentMessage {
            message_id: response_message_id.expect("response row was inserted"),
            schema_version: 1,
            correlation_id: Some(correlation_id.clone()),
            kind: response_kind.to_owned(),
            sender_session_id: responder_session.clone(),
            sender_agent_id: Some(AgentId::parse(&target_agent)?),
            target_session_id: sender_session_id.clone(),
            target_agent_id: target_agent_id.clone(),
            team_id: None,
            summary: response_body.chars().take(160).collect(),
            text: Some(response_body.to_owned()),
            reason: failure_reason.map(str::to_owned),
        };
        let requester_session = sender_session_id.as_str().to_owned();
        self.append_agent_event(
            &tx,
            &requester_session,
            KnownPayload::AgentMessageQueued(response_payload),
        )?;
        if response_text.is_some() {
            tx.execute(
                "UPDATE steers SET status='responded', consumed_at=?2 WHERE id=?1",
                params![request_id, self.clock.now().to_rfc3339()],
            )
            .map_err(BloraError::storage)?;
        } else {
            tx.execute("UPDATE steers SET status='failed', rejection_reason=?2, consumed_at=?3 WHERE id=?1", params![request_id, failure_reason, self.clock.now().to_rfc3339()]).map_err(BloraError::storage)?;
        }
        tx.commit().map_err(BloraError::storage)?;
        Ok(Some((response_message_id.unwrap_or(request_id), envelope)))
    }

    fn response_event_in_transaction(
        tx: &rusqlite::Transaction<'_>,
        session: &SessionId,
        request_id: i64,
    ) -> Result<EventEnvelope> {
        let row = tx.query_row(
            "SELECT event_id, schema_version, session_id, run_id, turn_id, parent_event_id,
                    causation_id, sequence, timestamp, actor, visibility, event_type, payload, metadata
             FROM events WHERE session_id=?1 AND event_type IN ('agent.message.responded','agent.message.failed')
               AND json_extract(payload, '$.request_message_id')=?2 ORDER BY sequence DESC LIMIT 1",
            params![session.as_str(), request_id],
            |row| Ok(event_store::EventRow {
                event_id: row.get(0)?, schema_version: row.get(1)?, session_id: row.get(2)?,
                run_id: row.get(3)?, turn_id: row.get(4)?, parent_event_id: row.get(5)?,
                causation_id: row.get(6)?, sequence: row.get(7)?, timestamp: row.get(8)?,
                actor: row.get(9)?, visibility: row.get(10)?, event_type: row.get(11)?,
                payload: row.get(12)?, metadata: row.get(13)?,
            }),
        ).map_err(BloraError::storage)?;
        row.into_envelope()
    }

    pub fn update_agent_message(
        &self,
        id: i64,
        status: &str,
        reason: Option<&str>,
        _event: KnownPayload,
    ) -> Result<Option<EventEnvelope>> {
        if !matches!(status, "delivered" | "read" | "rejected" | "failed") {
            return Err(BloraError::storage("invalid agent message status"));
        }
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let envelope = self.update_agent_message_in_transaction(&tx, id, status, reason)?;
        tx.commit().map_err(BloraError::storage)?;
        Ok(envelope)
    }

    fn update_agent_message_in_transaction(
        &self,
        tx: &rusqlite::Transaction<'_>,
        id: i64,
        status: &str,
        reason: Option<&str>,
    ) -> Result<Option<EventEnvelope>> {
        if !matches!(status, "delivered" | "read" | "rejected" | "failed") {
            return Err(BloraError::storage("invalid agent message status"));
        }
        let record: Option<(String,String,Option<String>,Option<String>,Option<String>,String,String,String,Option<String>)> = tx.query_row(
            "SELECT session_id,sender_session_id,sender_agent_id,target_agent_id,message_team_id,message,status,message_kind,correlation_id
             FROM steers WHERE id=?1 AND mode='agent_message' AND status IN ('pending','delivered')",
            [id], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?,row.get(5)?,row.get(6)?,row.get(7)?,row.get(8)?)),
        ).optional().map_err(BloraError::storage)?;
        let Some((
            session,
            sender_session,
            sender_agent,
            target_agent,
            team,
            text,
            previous_status,
            kind,
            correlation_id,
        )) = record
        else {
            return Ok(None);
        };
        if (status == "read" && previous_status != "delivered")
            || (status != "read" && previous_status != "pending")
        {
            return Ok(None);
        }
        tx.execute(
            "UPDATE steers SET status=?2, rejection_reason=?3, consumed_at=?4 WHERE id=?1 AND status=?5",
            params![id,status,reason,self.clock.now().to_rfc3339(),previous_status],
        ).map_err(BloraError::storage)?;
        let payload = blora_events::AgentMessage {
            message_id: id,
            schema_version: 1,
            correlation_id,
            kind,
            sender_session_id: SessionId::parse(&sender_session)?,
            sender_agent_id: sender_agent.as_deref().map(AgentId::parse).transpose()?,
            target_session_id: SessionId::parse(&session)?,
            target_agent_id: AgentId::parse(
                target_agent
                    .as_deref()
                    .ok_or_else(|| BloraError::storage("agent message target is missing"))?,
            )?,
            team_id: team
                .as_deref()
                .map(blora_types::TeamId::parse)
                .transpose()?,
            summary: text.chars().take(160).collect(),
            text: Some(text),
            reason: reason.map(str::to_owned),
        };
        let event = match status {
            "delivered" => KnownPayload::AgentMessageDelivered(payload),
            "read" => KnownPayload::AgentMessageRead(payload),
            _ => KnownPayload::AgentMessageRejected(payload),
        };
        let envelope = self.append_agent_event(tx, &session, event)?;
        Ok(Some(envelope))
    }

    pub fn mark_agent_message_read(&self, id: i64) -> Result<Option<EventEnvelope>> {
        self.update_agent_message(
            id,
            "read",
            None,
            KnownPayload::RunPaused(Default::default()),
        )
    }

    pub fn mark_agent_message_read_for_agent(
        &self,
        id: i64,
        agent: &AgentId,
        team_ids: &[blora_types::TeamId],
    ) -> Result<Option<EventEnvelope>> {
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let message: Option<(Option<String>, Option<String>, Option<String>)> = tx
            .query_row(
                "SELECT message_team_id, sender_agent_id, sender_session_id FROM steers
                 WHERE id=?1 AND mode='agent_message' AND target_agent_id=?2 AND status='delivered'",
                params![id, agent.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(BloraError::storage)?;
        let Some((team, sender_agent, sender_session)) = message else {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(None);
        };
        if let Some(team) = team {
            let authorized = team_ids.iter().any(|team_id| team_id.as_str() == team);
            let Some(sender_agent) = sender_agent else {
                tx.commit().map_err(BloraError::storage)?;
                return Ok(None);
            };
            let sender_session = sender_session.unwrap_or_default();
            let active: bool = tx
                .query_row(
                    "SELECT
                        EXISTS(SELECT 1 FROM team_tasks WHERE team_id=?1 AND dispatch_agent_id=?2 AND status IN ('in_progress','review'))
                        AND EXISTS(SELECT 1 FROM team_tasks WHERE team_id=?1 AND dispatch_agent_id=?3 AND status IN ('in_progress','review'))
                        AND EXISTS(SELECT 1 FROM agents WHERE id=?3 AND child_session_id=?4)",
                    params![team, agent.as_str(), sender_agent, sender_session],
                    |row| row.get(0),
                )
                .map_err(BloraError::storage)?;
            if !authorized || !active {
                tx.commit().map_err(BloraError::storage)?;
                return Ok(None);
            }
        }
        let event = self.update_agent_message_in_transaction(&tx, id, "read", None)?;
        tx.commit().map_err(BloraError::storage)?;
        Ok(event)
    }
}
