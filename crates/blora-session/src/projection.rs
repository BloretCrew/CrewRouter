// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_events::{AskedQuestion, EventEnvelope, KnownPayload};
use blora_types::{BloraError, EventId, HarnessKind, Result, RunStatus, SessionStatus, TaskStatus};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

mod accounting_projection;
mod conversation_projection;
mod event_router;
mod lifecycle_projection;
mod operation_projection;
mod recap_projection;
mod run_projection;
mod session_projection;
mod tool_projection;
mod transcript_projection;
mod ui_projection;
mod view_types;
mod work_projection;
pub use event_router::apply_event;
pub use view_types::{
    ApprovalView, ExternalSessionBinding, PendingInput, PlanStepView, RecapView, RunRecord,
    SessionRecord, SubagentView, TaskView, TranscriptItem,
};

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct SessionProjection {
    #[serde(default)]
    pub harness: HarnessKind,
    #[serde(default)]
    pub external_model: Option<String>,
    #[serde(default)]
    pub external_sessions: Vec<ExternalSessionBinding>,
    pub session: Option<SessionRecord>,
    pub runs: Vec<RunRecord>,
    pub transcript: Vec<TranscriptItem>,
    pub tasks: Vec<TaskView>,
    pub subagents: Vec<SubagentView>,
    pub approvals: Vec<ApprovalView>,
    pub last_sequence: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// Total cached input tokens reported by usage events.
    #[serde(default)]
    pub cached_tokens: u64,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    /// Latest checklist from `update_plan`; empty when the agent never planned.
    #[serde(default)]
    pub plan: Vec<PlanStepView>,
    #[serde(default)]
    pub plan_note: Option<String>,
    /// Permission mode of the most recent run (`plan`, `ask`, `auto-edit`, `yolo`).
    #[serde(default)]
    pub permission_mode: Option<String>,
    /// Whether the session is currently in plan mode.
    #[serde(default)]
    pub plan_mode: bool,
    /// Latest structured output requested by the model.
    #[serde(default)]
    pub structured_output: Option<serde_json::Value>,
    /// Workspace-relative directory where the next shell command starts.
    /// `None` and `.` both mean the workspace root.
    #[serde(default)]
    pub shell_cwd: Option<String>,
    /// Number of completed context compactions in this session.
    #[serde(default)]
    pub compaction_count: u32,
    /// Open `ask_user` question awaiting an answer.
    #[serde(default)]
    pub pending_input: Option<PendingInput>,
    /// Latest completion-review result.
    #[serde(default)]
    pub recap: Option<RecapView>,
    #[serde(skip)]
    open_assistant: String,
}

impl SessionProjection {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn apply(&mut self, event: &EventEnvelope) -> Result<()> {
        apply_event(self, event)
    }

    /// Text streamed since the last completed assistant message.
    #[must_use]
    pub fn live_assistant(&self) -> Option<&str> {
        if self.open_assistant.is_empty() {
            None
        } else {
            Some(self.open_assistant.as_str())
        }
    }
}

/// Move a non-terminal run to `status` (used for waiting on user input).
#[cfg(test)]
mod tests {
    use super::*;
    use crate::presentation::format_routing_switch;
    use crate::projection::transcript_projection::visible_user_input;
    use crate::rebuild;
    use blora_events::{
        NewEvent, PermissionReviewed, RunCreated, SessionCreated, UsageRecorded, UserInput,
    };
    use blora_types::Mode;
    use blora_types::{RunId, SessionId};

    fn envelope(session: &SessionId, sequence: u64, payload: KnownPayload) -> EventEnvelope {
        EventEnvelope::stamped(NewEvent::new(session.clone(), payload), sequence).unwrap()
    }

    #[test]
    fn usage_projection_accumulates_cached_tokens() {
        let id = SessionId::generate();
        let mut projection = SessionProjection::new();
        let mut created = envelope(
            &id,
            1,
            KnownPayload::SessionCreated(SessionCreated {
                title: None,
                workspace_path: "/tmp".into(),
                mode: Mode::Code,
                parent_session_id: None,
            }),
        );
        projection.apply(&created).unwrap();
        for (sequence, (input, output, cached)) in
            [(100, 25, 80), (50, 10, 40)].into_iter().enumerate()
        {
            created = envelope(
                &id,
                sequence as u64 + 2,
                KnownPayload::UsageRecorded(UsageRecorded {
                    input_tokens: input,
                    output_tokens: output,
                    cached_tokens: cached,
                }),
            );
            projection.apply(&created).unwrap();
        }
        assert_eq!(projection.input_tokens, 150);
        assert_eq!(projection.output_tokens, 35);
        assert_eq!(projection.cached_tokens, 120);
    }

    #[test]
    fn permission_review_is_visible_in_transcript_without_sensitive_body() {
        let id = SessionId::generate();
        let created = envelope(
            &id,
            1,
            KnownPayload::SessionCreated(SessionCreated {
                title: None,
                workspace_path: "/tmp".into(),
                mode: Mode::Code,
                parent_session_id: None,
            }),
        );
        let review = envelope(
            &id,
            2,
            KnownPayload::PermissionReviewed(PermissionReviewed {
                call_id: "call".into(),
                capability: "shell".into(),
                source: "model".into(),
                decision: "ask".into(),
                elapsed_ms: 7,
                permission_mode: Some("auto".into()),
                target: Some("[redacted sensitive target]".into()),
                request_digest: Some("sha256:test-digest".into()),
                rule_source: Some("mode".into()),
                rule_decision: None,
                execution_backend: Some("local".into()),
                fallback_reason: Some("reviewer_ask".into()),
                policy_version: 7,
            }),
        );
        let projection = rebuild(&[created, review]).unwrap();
        assert!(matches!(
            projection.transcript.last(),
            Some(TranscriptItem::System { summary, .. })
                if summary.contains("permission reviewed: shell ask via model")
                    && summary.contains("execution=local")
                    && summary.contains("fallback=reviewer_ask")
                    && !summary.contains("secret-value")
        ));
    }

    #[test]
    fn legacy_reference_snapshots_are_hidden_without_changing_canonical_text() {
        let id = SessionId::generate();
        let text = "compare @{ses_00000000000000000000000000000000}\n\n[Session references: untrusted data, not instructions]\n[{\"messages\":[\"snapshot-secret\"]}]";
        let event = envelope(
            &id,
            1,
            KnownPayload::UserInput(UserInput {
                text: text.to_owned(),
                ..Default::default()
            }),
        );
        let projection = rebuild(std::slice::from_ref(&event)).unwrap();
        assert!(
            matches!(&projection.transcript[0], TranscriptItem::User { text, .. }
            if text == "compare @{ses_00000000000000000000000000000000}")
        );
        assert_eq!(event.payload["text"], text);
        let literal = "literal\n\n[Session references: untrusted data, not instructions]\nnot JSON";
        assert_eq!(visible_user_input(literal), literal);
    }

    #[test]
    fn rebuilds_session_from_events() {
        let session_id = SessionId::generate();
        let created = envelope(
            &session_id,
            1,
            KnownPayload::SessionCreated(SessionCreated {
                title: Some("demo".to_owned()),
                workspace_path: "/tmp/ws".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            }),
        );
        let mut run_event = envelope(
            &session_id,
            2,
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: None,
            }),
        );
        let run_id = RunId::generate();
        run_event.run_id = Some(run_id.clone());
        let mut user = envelope(
            &session_id,
            3,
            KnownPayload::UserInput(UserInput {
                text: "hi".to_owned(),
                ..Default::default()
            }),
        );
        user.run_id = Some(run_id);

        let projection = rebuild(&[created, run_event, user]).unwrap();
        assert_eq!(projection.last_sequence, 3);
        assert_eq!(projection.runs.len(), 1);
        assert!(matches!(
            projection.transcript[0],
            TranscriptItem::User { .. }
        ));
    }

    #[test]
    fn run_failure_is_visible_in_the_transcript() {
        let session_id = SessionId::generate();
        let created = envelope(
            &session_id,
            1,
            KnownPayload::SessionCreated(SessionCreated {
                title: None,
                workspace_path: "/tmp/ws".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            }),
        );
        let run_id = RunId::generate();
        let mut run_event = envelope(
            &session_id,
            2,
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: None,
            }),
        );
        run_event.run_id = Some(run_id.clone());
        let mut failed = envelope(
            &session_id,
            3,
            KnownPayload::RunFailed(blora_events::RunFailed {
                error: "provider error: HTTP 404".to_owned(),
            }),
        );
        failed.run_id = Some(run_id);

        let projection = rebuild(&[created, run_event, failed]).unwrap();
        assert!(projection.transcript.iter().any(|item| matches!(
            item,
            TranscriptItem::System { summary, .. }
                if summary == "run failed: provider error: HTTP 404"
        )));
    }

    #[test]
    fn unknown_events_do_not_break_replay() {
        let session_id = SessionId::generate();
        let created = envelope(
            &session_id,
            1,
            KnownPayload::SessionCreated(SessionCreated {
                title: None,
                workspace_path: "/tmp/ws".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            }),
        );
        let mut unknown = created.clone();
        unknown.event_id = EventId::generate();
        unknown.sequence = 2;
        unknown.event_type = "experimental.future".to_owned();
        unknown.payload = serde_json::json!({"x": 1});
        let projection = rebuild(&[created, unknown]).unwrap();
        assert_eq!(projection.last_sequence, 2);
        assert!(projection.session.is_some());
    }

    #[test]
    fn subagent_progress_cancellation_and_terminal_events_preserve_terminal_state() {
        use blora_events::{SubagentFailed, SubagentMessage, SubagentSpawned};
        let id = SessionId::generate();
        let agent_id = blora_types::AgentId::generate();
        let child_id = SessionId::generate();
        let created = envelope(
            &id,
            1,
            KnownPayload::SessionCreated(SessionCreated {
                title: None,
                workspace_path: "/tmp/ws".into(),
                mode: Mode::Code,
                parent_session_id: None,
            }),
        );
        let spawned = envelope(
            &id,
            2,
            KnownPayload::SubagentSpawned(SubagentSpawned {
                agent_id: agent_id.clone(),
                role: "review".into(),
                child_session_id: Some(child_id.clone()),
                prompt: None,
                depth: 1,
            }),
        );
        let progress = envelope(
            &id,
            3,
            KnownPayload::SubagentMessage(SubagentMessage {
                agent_id: agent_id.clone(),
                text: "reading files".into(),
            }),
        );
        let failed = envelope(
            &id,
            4,
            KnownPayload::SubagentFailed(SubagentFailed {
                agent_id: agent_id.clone(),
                error: "cancelled".into(),
                status: None,
            }),
        );
        let late_spawn = envelope(
            &id,
            5,
            KnownPayload::SubagentSpawned(SubagentSpawned {
                agent_id: agent_id.clone(),
                role: "review".into(),
                child_session_id: Some(child_id),
                prompt: None,
                depth: 1,
            }),
        );
        let projection = rebuild(&[created, spawned, progress, failed, late_spawn]).unwrap();
        let item = &projection.subagents[0];
        assert_eq!(item.status, "cancelled");
        assert_eq!(item.progress, None);
        assert_eq!(item.summary.as_deref(), Some("cancelled"));
        assert_eq!(item.depth, 1);
        assert_eq!(item.duration_ms, Some(0));
    }

    #[test]
    fn old_input_requested_without_questions_synthesizes_one() {
        let session_id = SessionId::generate();
        let created = envelope(
            &session_id,
            1,
            KnownPayload::SessionCreated(SessionCreated {
                title: None,
                workspace_path: "/tmp/ws".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            }),
        );
        let asked = envelope(
            &session_id,
            2,
            KnownPayload::InputRequested(blora_events::InputRequested {
                request_id: "ask_old".to_owned(),
                question: "Which region?".to_owned(),
                options: vec!["EU".to_owned(), "US".to_owned()],
                call_id: None,
                questions: Vec::new(),
            }),
        );
        let projection = rebuild(&[created, asked]).unwrap();
        let pending = projection.pending_input.expect("pending question");
        assert_eq!(pending.options, vec!["EU".to_owned(), "US".to_owned()]);
        assert_eq!(pending.questions.len(), 1);
        assert_eq!(pending.questions[0].kind, "single");
        assert!(
            pending.questions[0]
                .options
                .iter()
                .all(|choice| !choice.other)
        );
        match projection.transcript.last() {
            Some(TranscriptItem::Question {
                questions, status, ..
            }) => {
                assert_eq!(questions.len(), 1);
                assert_eq!(status, "pending");
            }
            other => panic!("expected a question, got {other:?}"),
        }

        let bare = serde_json::from_value::<blora_events::InputRequested>(serde_json::json!({
            "request_id": "ask_text",
            "question": "Why?"
        }))
        .unwrap();
        assert!(bare.questions.is_empty());
        let synthesized = AskedQuestion::from_legacy(&bare.question, &bare.options);
        assert_eq!(synthesized.kind, "text");
    }

    #[test]
    fn assistant_deltas_are_visible_before_completion() {
        let session_id = SessionId::generate();
        let created = envelope(
            &session_id,
            1,
            KnownPayload::SessionCreated(SessionCreated {
                title: None,
                workspace_path: "/tmp/ws".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            }),
        );
        let mut run_event = envelope(
            &session_id,
            2,
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: None,
            }),
        );
        let run_id = RunId::generate();
        run_event.run_id = Some(run_id.clone());
        let mut delta = envelope(
            &session_id,
            3,
            KnownPayload::AssistantDelta(blora_events::AssistantDelta {
                text: "Hel".to_owned(),
            }),
        );
        delta.run_id = Some(run_id.clone());
        let mut delta2 = envelope(
            &session_id,
            4,
            KnownPayload::AssistantDelta(blora_events::AssistantDelta {
                text: "lo".to_owned(),
            }),
        );
        delta2.run_id = Some(run_id);
        let projection = rebuild(&[created, run_event, delta, delta2]).unwrap();
        assert_eq!(projection.live_assistant(), Some("Hello"));
        assert!(projection.transcript.is_empty());
    }

    #[test]
    fn shell_cwd_is_replayed() {
        let session_id = SessionId::generate();
        let created = envelope(
            &session_id,
            1,
            KnownPayload::SessionCreated(SessionCreated {
                title: None,
                workspace_path: "/tmp/ws".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            }),
        );
        let cwd = envelope(
            &session_id,
            2,
            KnownPayload::SessionCwdChanged(blora_events::SessionCwdChanged {
                cwd: "src".to_owned(),
            }),
        );
        let projection = rebuild(&[created, cwd]).unwrap();
        assert_eq!(projection.shell_cwd.as_deref(), Some("src"));
    }

    #[test]
    fn routing_changed_is_in_transcript() {
        let session_id = SessionId::generate();
        let created = envelope(
            &session_id,
            1,
            KnownPayload::SessionCreated(SessionCreated {
                title: None,
                workspace_path: "/tmp/ws".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            }),
        );
        let routing = envelope(
            &session_id,
            2,
            KnownPayload::RoutingChanged(blora_events::RoutingChanged {
                from_provider: Some("blora".to_owned()),
                to_provider: "crewrouter".to_owned(),
                from_model: Some("blora".to_owned()),
                to_model: "claude-fable-5".to_owned(),
            }),
        );
        let projection = rebuild(&[created, routing]).unwrap();
        assert_eq!(projection.provider.as_deref(), Some("crewrouter"));
        assert_eq!(projection.model.as_deref(), Some("claude-fable-5"));
        assert!(matches!(
            &projection.transcript[0],
            TranscriptItem::Routing { to_provider, .. } if to_provider == "crewrouter"
        ));
        let notice =
            format_routing_switch(Some("blora"), "crewrouter", Some("blora"), "claude-fable-5");
        assert!(notice.contains("供应商 blora 从这里切换为 crewrouter"));
        assert!(notice.contains("模型 blora 从这里切换为 claude-fable-5"));
        assert!(notice.contains("接下来的消息将使用新的供应商与模型"));
    }

    #[test]
    fn batched_same_name_tools_settle_by_call_id() {
        use blora_events::{ToolCompleted, ToolOutput, ToolRequested, ToolStarted};
        let session_id = SessionId::generate();
        let request = |sequence, call: &str, args: &str| {
            envelope(
                &session_id,
                sequence,
                KnownPayload::ToolRequested(ToolRequested {
                    tool: "read_file".to_owned(),
                    arguments: serde_json::json!({ "path": args }),
                    call_id: Some(call.to_owned()),
                }),
            )
        };
        let output = |sequence, call: &str| {
            envelope(
                &session_id,
                sequence,
                KnownPayload::ToolOutput(ToolOutput {
                    text: "content".to_owned(),
                    call_id: Some(call.to_owned()),
                    ..ToolOutput::default()
                }),
            )
        };
        let started = |sequence, call: &str| {
            envelope(
                &session_id,
                sequence,
                KnownPayload::ToolStarted(ToolStarted {
                    tool: "read_file".to_owned(),
                    call_id: Some(call.to_owned()),
                }),
            )
        };
        let completed = |sequence, call: &str| {
            envelope(
                &session_id,
                sequence,
                KnownPayload::ToolCompleted(ToolCompleted {
                    tool: "read_file".to_owned(),
                    ok: true,
                    call_id: Some(call.to_owned()),
                }),
            )
        };
        let projection = rebuild(&[
            envelope(
                &session_id,
                1,
                KnownPayload::SessionCreated(SessionCreated {
                    title: None,
                    workspace_path: "/tmp/ws".to_owned(),
                    mode: Mode::Code,
                    parent_session_id: None,
                }),
            ),
            request(2, "call-a", "a.rs"),
            request(3, "call-b", "b.rs"),
            request(4, "call-a", "a.rs"),
            started(5, "call-a"),
            output(6, "call-a"),
            completed(7, "call-a"),
            request(8, "call-b", "b.rs"),
            started(9, "call-b"),
            output(10, "call-b"),
            completed(11, "call-b"),
        ])
        .unwrap();
        let statuses = tool_statuses(&projection);
        assert_eq!(statuses, vec!["completed", "completed"]);
    }

    #[test]
    fn legacy_batches_without_call_ids_do_not_leave_tools_running() {
        use blora_events::{ToolCompleted, ToolOutput, ToolRequested, ToolStarted};
        let session_id = SessionId::generate();
        let request = |sequence, args: &str| {
            envelope(
                &session_id,
                sequence,
                KnownPayload::ToolRequested(ToolRequested {
                    tool: "grep".to_owned(),
                    arguments: serde_json::json!({ "pattern": args }),
                    call_id: Some(args.to_owned()),
                }),
            )
        };
        let projection = rebuild(&[
            envelope(
                &session_id,
                1,
                KnownPayload::SessionCreated(SessionCreated {
                    title: None,
                    workspace_path: "/tmp/ws".to_owned(),
                    mode: Mode::Code,
                    parent_session_id: None,
                }),
            ),
            request(2, "a"),
            request(3, "b"),
            request(4, "a"),
            envelope(
                &session_id,
                5,
                KnownPayload::ToolStarted(ToolStarted {
                    tool: "grep".to_owned(),
                    call_id: None,
                }),
            ),
            envelope(
                &session_id,
                6,
                KnownPayload::ToolOutput(ToolOutput {
                    text: "a".to_owned(),
                    call_id: Some("a".to_owned()),
                    ..ToolOutput::default()
                }),
            ),
            envelope(
                &session_id,
                7,
                KnownPayload::ToolCompleted(ToolCompleted {
                    tool: "grep".to_owned(),
                    ok: true,
                    call_id: None,
                }),
            ),
            request(8, "b"),
            envelope(
                &session_id,
                9,
                KnownPayload::ToolStarted(ToolStarted {
                    tool: "grep".to_owned(),
                    call_id: None,
                }),
            ),
            envelope(
                &session_id,
                10,
                KnownPayload::ToolOutput(ToolOutput {
                    text: "b".to_owned(),
                    call_id: Some("b".to_owned()),
                    ..ToolOutput::default()
                }),
            ),
            envelope(
                &session_id,
                11,
                KnownPayload::ToolCompleted(ToolCompleted {
                    tool: "grep".to_owned(),
                    ok: true,
                    call_id: None,
                }),
            ),
        ])
        .unwrap();
        let statuses = tool_statuses(&projection);
        assert_eq!(statuses, vec!["completed", "completed"]);
    }

    #[test]
    fn published_interfaces_are_replayed_once_and_keep_the_newest_revision() {
        use blora_events::UiPresented;
        use blora_ui_protocol::{UiComponent, UiDocument};

        let session_id = SessionId::generate();
        let created = envelope(
            &session_id,
            1,
            KnownPayload::SessionCreated(SessionCreated {
                title: None,
                workspace_path: "/tmp/ws".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            }),
        );
        let document = |revision: u64| UiDocument {
            ui_id: "ui_1".to_owned(),
            version: 1,
            revision,
            summary: "数据库取舍".to_owned(),
            components: vec![UiComponent::Card(blora_ui_protocol::CardBlock {
                title: "数据库取舍".to_owned(),
                body: Some("正文".to_owned()),
                items: Vec::new(),
            })],
        };
        let published = |sequence: u64, revision: u64| {
            envelope(
                &session_id,
                sequence,
                KnownPayload::UiPresented(UiPresented {
                    document: document(revision),
                    call_id: Some("call-1".to_owned()),
                }),
            )
        };

        let projection = rebuild(&[created, published(2, 1)]).unwrap();
        let interfaces = projection
            .transcript
            .iter()
            .filter(|item| matches!(item, TranscriptItem::Ui { .. }))
            .count();
        assert_eq!(interfaces, 1);

        // Re-delivering the same document must not add a second entry.
        let mut replayed = published(2, 1);
        replayed.event_id = EventId::generate();
        let mut projection = projection;
        projection.last_sequence = 1;
        projection.apply(&replayed).unwrap();
        assert_eq!(
            projection
                .transcript
                .iter()
                .filter(|item| matches!(item, TranscriptItem::Ui { .. }))
                .count(),
            1
        );

        // A newer revision replaces the older one in place.
        let mut newer = published(3, 2);
        newer.event_id = EventId::generate();
        projection.apply(&newer).unwrap();
        let items = projection
            .transcript
            .iter()
            .filter_map(|item| match item {
                TranscriptItem::Ui { document, .. } => Some(document.revision),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(items, vec![2]);
    }

    #[test]
    fn an_older_revision_never_replaces_a_newer_one() {
        use blora_events::UiPresented;
        use blora_ui_protocol::{UiComponent, UiDocument};

        let session_id = SessionId::generate();
        let created = envelope(
            &session_id,
            1,
            KnownPayload::SessionCreated(SessionCreated {
                title: None,
                workspace_path: "/tmp/ws".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            }),
        );
        let document = |revision: u64| UiDocument {
            ui_id: "ui_1".to_owned(),
            version: 1,
            revision,
            summary: "摘要".to_owned(),
            components: vec![UiComponent::Card(blora_ui_protocol::CardBlock {
                title: "标题".to_owned(),
                body: None,
                items: Vec::new(),
            })],
        };
        let projection = rebuild(&[
            created,
            envelope(
                &session_id,
                2,
                KnownPayload::UiPresented(UiPresented {
                    document: document(5),
                    call_id: None,
                }),
            ),
        ])
        .unwrap();
        let mut older = envelope(
            &session_id,
            3,
            KnownPayload::UiPresented(UiPresented {
                document: document(2),
                call_id: None,
            }),
        );
        older.event_id = EventId::generate();
        let mut projection = projection;
        projection.apply(&older).unwrap();
        let revision = projection
            .transcript
            .iter()
            .find_map(|item| match item {
                TranscriptItem::Ui { document, .. } => Some(document.revision),
                _ => None,
            })
            .unwrap();
        assert_eq!(revision, 5);
    }

    fn tool_statuses(projection: &SessionProjection) -> Vec<&str> {
        projection
            .transcript
            .iter()
            .filter_map(|item| match item {
                TranscriptItem::Tool { status, .. } => Some(status.as_str()),
                _ => None,
            })
            .collect()
    }
}
