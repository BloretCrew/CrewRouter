// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Object-safe persistence interface consumed by the Blora runtime.

use crate::*;
use blora_events::*;
use blora_session::*;
use blora_types::*;
use chrono::{DateTime, Utc};

/// Runtime persistence contract. Implementations must preserve append-only
/// event history, monotonically increasing per-session sequence numbers,
/// atomic task claims, conditional approval updates, and FIFO steer consumption.
pub trait RuntimeStore: Send + Sync {
    fn get_team_task_for_agent(&self, _agent: &AgentId) -> Result<Option<TeamTaskRecord>> {
        Err(BloraError::storage("team task lookup not supported"))
    }
    fn team_agent_ids(&self, _workspace: &str) -> Result<Vec<(blora_types::TeamId, AgentId)>> {
        Err(BloraError::storage("team agent lookup not supported"))
    }
    fn agent_is_active_in_team(
        &self,
        _team: &blora_types::TeamId,
        _agent: &AgentId,
    ) -> Result<bool> {
        Err(BloraError::storage("team agent lookup not supported"))
    }
    fn claim_team_task(
        &self,
        _id: &blora_types::TeamTaskId,
        _assignee: Option<&str>,
        _column_id: Option<&str>,
    ) -> Result<bool> {
        Err(BloraError::storage("team task claim not supported"))
    }
    fn record_team_task_dispatch(
        &self,
        _id: &blora_types::TeamTaskId,
        _agent: &AgentId,
    ) -> Result<()> {
        Err(BloraError::storage("team task dispatch not supported"))
    }
    fn record_team_task_dispatch_with_event(
        &self,
        _id: &blora_types::TeamTaskId,
        _agent: &AgentId,
        _event: NewEvent,
    ) -> Result<EventEnvelope> {
        Err(BloraError::storage("team task dispatch not supported"))
    }
    fn set_team_task_status_with_event(
        &self,
        _id: &blora_types::TeamTaskId,
        _status: &str,
        _column_id: Option<&str>,
        _assignee: Option<&str>,
        _blocked_reason: Option<&str>,
        _review_state: Option<&str>,
        _event: NewEvent,
    ) -> Result<Option<EventEnvelope>> {
        Err(BloraError::storage("team task event update not supported"))
    }
    fn retry_team_task(
        &self,
        _id: &blora_types::TeamTaskId,
        _column_id: Option<&str>,
    ) -> Result<bool> {
        Err(BloraError::storage("team task retry not supported"))
    }
    fn retry_team_task_with_event(
        &self,
        _id: &blora_types::TeamTaskId,
        _column_id: Option<&str>,
        _event: NewEvent,
    ) -> Result<Option<EventEnvelope>> {
        Err(BloraError::storage("team task retry not supported"))
    }
    fn cancel_team_task(&self, _id: &blora_types::TeamTaskId) -> Result<bool> {
        Err(BloraError::storage("team task cancellation not supported"))
    }
    fn cancel_team_task_with_event(
        &self,
        _id: &blora_types::TeamTaskId,
        _event: NewEvent,
    ) -> Result<Option<EventEnvelope>> {
        Err(BloraError::storage("team task cancellation not supported"))
    }
    fn reconcile_stale_team_dispatches(
        &self,
        _stale_before: DateTime<Utc>,
    ) -> Result<Vec<(blora_types::TeamTaskId, AgentId, SessionId, SessionId, u32)>> {
        Err(BloraError::storage("team task recovery not supported"))
    }
    fn finish_agent_and_team_task_with_events(
        &self,
        _id: &AgentId,
        _agent_status: &str,
        _summary: Option<&str>,
        _agent_event: NewEvent,
        _team_status: Option<&str>,
        _team_event: Option<NewEvent>,
        _follow_up_run: Option<&RunId>,
        _now: DateTime<Utc>,
        _expected_updated_at: Option<DateTime<Utc>>,
    ) -> Result<(Option<EventEnvelope>, Option<EventEnvelope>)> {
        Err(BloraError::storage("atomic agent completion not supported"))
    }
    fn reserve_agent_follow_up(
        &self,
        _owner: &SessionId,
        _agent: &AgentId,
        _task: &TaskId,
        _run: &RunId,
        _request_key: &str,
        _input_hash: &str,
        _now: DateTime<Utc>,
        _parent_max: u32,
        _global_max: u32,
        _owner_pid: u32,
        _read_only: bool,
    ) -> Result<FollowUpReservation> {
        Err(BloraError::storage("agent follow-up not supported"))
    }
    fn get_agent_follow_up(
        &self,
        _owner: &SessionId,
        _request_key: &str,
    ) -> Result<Option<AgentFollowUpTask>> {
        Err(BloraError::storage("agent follow-up not supported"))
    }
    fn update_agent_follow_up(
        &self,
        _task: &TaskId,
        _status: &str,
        _error: Option<&str>,
        _now: DateTime<Utc>,
    ) -> Result<()> {
        Err(BloraError::storage("agent follow-up not supported"))
    }
    fn restore_agent_after_resume_launch_failure(
        &self,
        _id: &AgentId,
        _status: &str,
        _summary: Option<&str>,
        _expected_updated_at: DateTime<Utc>,
        _now: DateTime<Utc>,
        _error: &str,
        _message_id: Option<i64>,
    ) -> Result<bool> {
        Err(BloraError::storage("agent resume recovery not supported"))
    }
    fn agent_message_metrics(&self, _workspace: &str) -> Result<AgentMessageMetrics> {
        Err(BloraError::storage("agent message metrics not supported"))
    }
    fn agent_run_duration_metrics(&self, _workspace: &str) -> Result<AgentRunDurationMetrics> {
        Err(BloraError::storage("agent run metrics not supported"))
    }
    fn pending_agent_messages(&self, _session: &SessionId) -> Result<Vec<InboxItem>> {
        Err(BloraError::storage("agent message inbox not supported"))
    }
    fn deliver_agent_message(
        &self,
        _id: i64,
        _event: NewEvent,
    ) -> Result<Option<Vec<EventEnvelope>>> {
        Err(BloraError::storage("agent message delivery not supported"))
    }
    fn record_agent_message_delivered(&self, _id: i64) -> Result<bool> {
        Err(BloraError::storage("agent message delivery not supported"))
    }
    fn list_agent_messages(
        &self,
        _agent: &AgentId,
        _status: Option<&str>,
        _after: i64,
        _limit: usize,
    ) -> Result<Vec<InboxItem>> {
        Err(BloraError::storage("agent message listing not supported"))
    }
    fn list_visible_agent_messages(
        &self,
        _agent: &AgentId,
        _visible_sessions: &[SessionId],
        _team_ids: &[blora_types::TeamId],
        _status: Option<&str>,
        _after: i64,
        _limit: usize,
    ) -> Result<Vec<InboxItem>> {
        Err(BloraError::storage("agent message listing not supported"))
    }
    fn insert_agent_message(
        &self,
        _target_session: &SessionId,
        _sender_session: &SessionId,
        _sender_agent: Option<&AgentId>,
        _target_agent: &AgentId,
        _team: Option<&blora_types::TeamId>,
        _key: &str,
        _text: &str,
        _wake: bool,
        _kind: &str,
        _correlation_id: Option<&str>,
        _event: Box<dyn FnOnce(i64) -> KnownPayload + Send>,
    ) -> Result<(InboxItem, Option<EventEnvelope>)> {
        Err(BloraError::storage("agent message insertion not supported"))
    }
    fn get_agent_message(&self, _id: i64) -> Result<Option<InboxItem>> {
        Err(BloraError::storage("agent message lookup not supported"))
    }
    fn mark_agent_message_read_for_agent(
        &self,
        _id: i64,
        _agent: &AgentId,
        _team_ids: &[blora_types::TeamId],
    ) -> Result<Option<EventEnvelope>> {
        Err(BloraError::storage("agent message read not supported"))
    }
    fn complete_agent_message_response(
        &self,
        _request_id: i64,
        _responder_session: &SessionId,
        _response_key: &str,
        _response_text: Option<&str>,
        _failure_reason: Option<&str>,
        _event: Box<dyn FnOnce(blora_events::AgentMessageResponse) -> KnownPayload + Send>,
    ) -> Result<Option<(i64, EventEnvelope)>> {
        Err(BloraError::storage("agent message response not supported"))
    }
    fn list_agents_for_message_wakeup(&self) -> Result<Vec<AgentRecord>> {
        Err(BloraError::storage("agent message wakeup not supported"))
    }
    fn recover_agent_follow_up_tasks(&self, _now: DateTime<Utc>) -> Result<usize> {
        Err(BloraError::storage(
            "agent follow-up recovery not supported",
        ))
    }

    /// Read the version and non-secret settings JSON for an owner and canonical workspace.
    /// Only a missing record is `Ok(None)` (version zero); errors must fail closed.
    fn web_access(&self, _owner: &str, _workspace: &str) -> Result<Option<(u64, String)>> {
        Err(BloraError::storage("web access settings not supported"))
    }

    /// Atomically replace caller-validated JSON if the current version equals `expected`.
    /// Return the new version; zero is only valid for creating a missing record.
    fn set_web_access(
        &self,
        _owner: &str,
        _workspace: &str,
        _expected: u64,
        _settings: &str,
    ) -> Result<u64> {
        Err(BloraError::storage("web access settings not supported"))
    }

    fn add_team_attachment(
        &self,
        task_id: &blora_types::TeamTaskId,
        name: &str,
        mime: &str,
        size: i64,
        sha256: &str,
        path: &str,
    ) -> Result<()>;
    fn add_team_comment(
        &self,
        task_id: &blora_types::TeamTaskId,
        author: &str,
        body: &str,
    ) -> Result<()>;
    fn add_team_link(
        &self,
        task_id: &blora_types::TeamTaskId,
        kind: &str,
        target: &str,
    ) -> Result<()>;
    fn append(&self, new: NewEvent) -> Result<EventEnvelope>;
    fn cas_task_status(
        &self,
        task_id: &TaskId,
        from: &[TaskStatus],
        to: TaskStatus,
        now: DateTime<Utc>,
        error: Option<&str>,
        run_id: Option<&RunId>,
    ) -> Result<bool>;
    fn claim_due_tasks(&self, now: DateTime<Utc>) -> Result<Vec<TaskRecord>>;
    fn clear_passport_users(&self) -> Result<usize>;
    fn complete_onboarding(&self, surface: &str, version: u32) -> Result<()>;
    fn create_session(&self, spec: CreateSession) -> Result<SessionId>;
    fn create_user(&self, name: &str) -> Result<(UserRecord, String)>;
    fn delete_artifact(&self, id: &ArtifactId) -> Result<bool>;
    fn delete_memory(&self, workspace_path: &str, key: &str) -> Result<bool>;
    fn delete_task(&self, task_id: &TaskId) -> Result<bool>;
    fn delete_team(&self, id: &blora_types::TeamId) -> Result<bool>;
    fn delete_team_task(&self, id: &blora_types::TeamTaskId) -> Result<bool>;
    fn delete_workflow(&self, id: &blora_types::WorkflowId) -> Result<bool>;
    fn enable_session_tool(
        &self,
        session_id: &SessionId,
        tool_name: &str,
        source: &str,
    ) -> Result<()>;
    fn get_agent(&self, agent_id: &AgentId) -> Result<AgentRecord>;
    fn get_approval(&self, id: &ApprovalId) -> Result<ApprovalRecord>;
    fn get_goal(&self, id: &blora_types::GoalId) -> Result<Option<GoalRecord>>;
    fn get_memory(&self, workspace_path: &str, key: &str) -> Result<Option<MemoryRecord>>;
    fn get_session_setting(&self, session_id: &SessionId, key: &str) -> Result<Option<String>>;
    fn get_task(&self, task_id: &TaskId) -> Result<TaskRecord>;
    fn get_team(&self, id: &blora_types::TeamId) -> Result<Option<TeamRecord>>;
    fn get_team_task(&self, id: &blora_types::TeamTaskId) -> Result<Option<TeamTaskRecord>>;
    fn get_workflow(&self, id: &blora_types::WorkflowId) -> Result<Option<WorkflowRecord>>;
    fn heartbeat_team_task(&self, id: &blora_types::TeamTaskId) -> Result<bool>;
    fn insert_agent(&self, record: &AgentRecord) -> Result<()>;
    fn try_insert_running_agent(&self, record: &AgentRecord, max: u32) -> Result<bool>;
    fn admit_running_agent(
        &self,
        record: &AgentRecord,
        parent_max: u32,
        global_max: u32,
    ) -> Result<AgentAdmission>;
    fn rollback_running_agent(&self, id: &AgentId) -> Result<bool>;
    fn admit_spawned_agent(
        &self,
        record: &AgentRecord,
        parent_max: u32,
        global_max: u32,
        prompt: &str,
    ) -> Result<(AgentAdmission, Option<EventEnvelope>)>;
    fn list_running_agents(&self) -> Result<Vec<AgentRecord>>;
    fn agent_for_child_session(&self, child: &SessionId) -> Result<Option<AgentRecord>>;
    fn queue_agent_steer(&self, id: &AgentId, message: &str) -> Result<Option<i64>>;
    fn request_agent_cancel(&self, id: &AgentId) -> Result<bool>;
    fn request_agent_cancel_status(
        &self,
        id: &AgentId,
    ) -> Result<(AgentCancelRequest, Option<u32>)>;
    fn agent_cancel_requested(&self, id: &AgentId) -> Result<bool>;
    fn list_cancel_requested_agents(&self) -> Result<Vec<AgentRecord>>;
    fn finish_agent_if_running(
        &self,
        id: &AgentId,
        status: &str,
        summary: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<bool>;
    fn finish_agent_with_event(
        &self,
        id: &AgentId,
        status: &str,
        summary: Option<&str>,
        payload: KnownPayload,
        now: DateTime<Utc>,
        expected_updated_at: Option<DateTime<Utc>>,
    ) -> Result<bool>;
    fn insert_approval(&self, record: &ApprovalRecord) -> Result<()>;
    fn insert_artifact(
        &self,
        id: &blora_types::ArtifactId,
        session_id: &SessionId,
        kind: &str,
        path: Option<&str>,
        content: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<()>;
    fn insert_artifact_record(&self, record: &ArtifactRecord) -> Result<()>;
    fn insert_checkpoint(
        &self,
        session_id: &SessionId,
        run_id: Option<&RunId>,
        sequence: u64,
        note: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<()>;
    fn insert_goal(&self, goal: &GoalRecord) -> Result<()>;
    fn insert_task(&self, id: &TaskId, spec: &CreateTask, now: DateTime<Utc>) -> Result<()>;
    fn insert_team(&self, team: &TeamRecord) -> Result<()>;
    fn insert_team_column(&self, column: &TeamColumnRecord) -> Result<()>;
    fn insert_team_task(&self, task: &TeamTaskRecord) -> Result<()>;
    fn insert_workflow(&self, workflow: &WorkflowRecord) -> Result<()>;
    fn insert_workflow_run(&self, run: &WorkflowRunRecord) -> Result<()>;
    fn last_sequence(&self, session_id: &SessionId) -> Result<u64>;
    fn latest_workflow_run(
        &self,
        workflow_id: &blora_types::WorkflowId,
    ) -> Result<Option<WorkflowRunRecord>>;
    fn list_agents(&self, parent: &SessionId) -> Result<Vec<AgentRecord>>;
    fn list_all_pending_approvals(&self) -> Result<Vec<ApprovalRecord>>;
    fn list_artifacts(&self, session_id: Option<&SessionId>) -> Result<Vec<ArtifactRecord>>;
    fn get_artifact(&self, id: &ArtifactId) -> Result<Option<ArtifactRecord>>;
    fn list_goals(&self, session_id: &SessionId) -> Result<Vec<GoalRecord>>;
    fn list_memories(&self, workspace_path: &str) -> Result<Vec<MemoryRecord>>;
    fn list_pending_approvals(&self, session_id: &SessionId) -> Result<Vec<ApprovalRecord>>;
    fn list_sessions(&self) -> Result<Vec<SessionSummary>>;
    fn list_workspaces(&self) -> Result<Vec<WorkspaceRecord>>;
    fn add_workspace(&self, path: &str, now: DateTime<Utc>) -> Result<()>;
    fn prune_empty_sessions(&self, keep: Option<&SessionId>) -> Result<usize> {
        let _ = keep;
        Ok(0)
    }
    fn list_session_tools(&self, session_id: &SessionId) -> Result<Vec<String>>;
    fn list_sessions_for_user(&self, user_id: Option<&str>) -> Result<Vec<crate::SessionSummary>>;
    fn list_tasks(&self, session_id: Option<&SessionId>) -> Result<Vec<TaskRecord>>;
    fn list_team_attachments(
        &self,
        task_id: &blora_types::TeamTaskId,
    ) -> Result<Vec<TeamAttachmentRecord>>;
    fn list_team_columns(&self, team_id: &blora_types::TeamId) -> Result<Vec<TeamColumnRecord>>;
    fn list_team_comments(
        &self,
        task_id: &blora_types::TeamTaskId,
    ) -> Result<Vec<(String, String, DateTime<Utc>)>>;
    fn list_team_links(&self, task_id: &blora_types::TeamTaskId) -> Result<Vec<TeamLinkRecord>>;
    fn list_team_tasks(&self, team_id: &blora_types::TeamId) -> Result<Vec<TeamTaskRecord>>;
    fn list_teams(&self, workspace_path: &str) -> Result<Vec<TeamRecord>>;
    fn list_users(&self) -> Result<Vec<UserRecord>>;
    fn list_workflows(&self, session_id: &SessionId) -> Result<Vec<WorkflowRecord>>;
    fn load_events(&self, session_id: &SessionId) -> Result<Vec<EventEnvelope>>;
    fn session_workspace_path(&self, session_id: &SessionId) -> Result<String>;
    fn usage_activity_for_user(&self, user_id: Option<&str>, limit: usize)
    -> Result<UsageActivity>;
    fn load_events_after(&self, session_id: &SessionId, after: u64) -> Result<Vec<EventEnvelope>>;
    fn load_events_after_limit(
        &self,
        session_id: &SessionId,
        after: u64,
        limit: usize,
    ) -> Result<Vec<EventEnvelope>>;
    fn load_projection(&self, session_id: &SessionId) -> Result<SessionProjection>;
    /// Append the parent input and acknowledge this version of the result atomically.
    fn deliver_agent_summary(
        &self,
        agent: &AgentRecord,
        event: NewEvent,
    ) -> Result<Option<EventEnvelope>>;
    fn onboarding_version(&self, surface: &str) -> Result<u32>;
    /// Atomically reserve an idempotency key within a session. Returns whether it was new.
    fn reserve_run_request(
        &self,
        session_id: &SessionId,
        request_id: &str,
        prompt_hash: &str,
    ) -> Result<bool>;
    fn get_run_request(
        &self,
        session_id: &SessionId,
        request_id: &str,
    ) -> Result<Option<RunRequestRecord>>;
    fn list_run_requests(&self, session_id: &SessionId) -> Result<Vec<RunRequestRecord>>;
    fn finish_run_request(
        &self,
        session_id: &SessionId,
        request_id: &str,
        run_id: Option<&str>,
        status: &str,
    ) -> Result<()>;
    /// Mark in-flight requests interrupted after acquiring exclusive runtime ownership.
    fn recover_interrupted_run_requests(&self) -> Result<usize>;
    fn inbox_push(
        &self,
        session: &SessionId,
        mode: &str,
        text: &str,
        attachments: &serde_json::Value,
        key: &str,
    ) -> Result<InboxItem>;
    fn inbox_list(&self, session: &SessionId) -> Result<Vec<InboxItem>>;
    fn inbox_update(
        &self,
        session: &SessionId,
        id: i64,
        action: &str,
        text: Option<&str>,
    ) -> Result<bool>;
    fn inbox_paused(&self, session: &SessionId) -> Result<bool>;
    fn queue_steer(&self, session_id: &SessionId, message: &str) -> Result<()>;
    fn reschedule_task(
        &self,
        task_id: &TaskId,
        delay_until: DateTime<Utc>,
        now: DateTime<Utc>,
        error: &str,
    ) -> Result<()>;
    fn resolve_approval_row(
        &self,
        id: &ApprovalId,
        decision: &str,
        now: DateTime<Utc>,
    ) -> Result<bool>;
    fn run_task_now(&self, task_id: &TaskId, now: DateTime<Utc>) -> Result<bool>;
    fn running_child_count(&self, parent: &SessionId) -> Result<u32>;
    fn search_transcripts(
        &self,
        query: &str,
        limit: usize,
        exclude: Option<&SessionId>,
        user_id: Option<&str>,
    ) -> Result<Vec<SearchMatch>>;
    #[allow(clippy::type_complexity)]
    fn search_transcripts_page(
        &self,
        query: &str,
        limit: usize,
        exclude: Option<&SessionId>,
        user_id: Option<&str>,
        cursor: Option<&(String, i64)>,
    ) -> Result<(Vec<SearchMatch>, Option<(String, i64)>)>;
    fn session_message_previews(
        &self,
        session_ids: &[SessionId],
    ) -> Result<Vec<(SessionId, u64, Option<String>)>>;
    fn session_parent(&self, session_id: &SessionId) -> Result<Option<SessionId>>;
    fn session_user_id(&self, session_id: &SessionId) -> Result<Option<String>>;
    fn has_owned_sessions(&self) -> Result<bool>;
    fn set_session_setting(&self, session_id: &SessionId, key: &str, value: &str) -> Result<()>;
    fn set_session_user(&self, session_id: &SessionId, user_id: &str) -> Result<()>;
    fn set_task_attempt(&self, task_id: &TaskId, attempt: u32, now: DateTime<Utc>) -> Result<()>;
    fn set_team_task_status(
        &self,
        id: &blora_types::TeamTaskId,
        status: &str,
        column_id: Option<&str>,
        assignee: Option<&str>,
        blocked_reason: Option<&str>,
        review_state: Option<&str>,
    ) -> Result<bool>;
    fn tui_editor_workspace(&self, workspace: &str) -> Result<Option<String>>;
    fn set_tui_editor_workspace(&self, workspace: &str, state: &str) -> Result<()>;
    fn set_tui_message_roles(&self, enabled: bool) -> Result<()>;
    fn set_tui_reduce_motion(&self, enabled: bool) -> Result<()>;
    fn take_steers(&self, session_id: &SessionId) -> Result<Vec<String>>;
    fn tui_message_roles(&self) -> Result<bool>;
    fn tui_reduce_motion(&self) -> Result<bool>;
    fn tui_permission_mode(&self) -> Result<Option<String>> {
        Ok(None)
    }
    fn tui_shadow_evaluation(&self) -> Result<bool> {
        Ok(false)
    }
    fn set_tui_shadow_evaluation(&self, _enabled: bool) -> Result<()> {
        Err(BloraError::storage(
            "shadow evaluation preference not supported",
        ))
    }
    fn record_shadow_evaluation(&self, _record: &ShadowEvaluationRecord) -> Result<()> {
        Err(BloraError::storage(
            "shadow evaluation storage not supported",
        ))
    }
    fn clear_shadow_evaluations_before(&self, _before: &str) -> Result<usize> {
        Err(BloraError::storage(
            "shadow evaluation storage not supported",
        ))
    }
    fn list_shadow_evaluations(&self, _limit: usize) -> Result<Vec<ShadowEvaluationSummary>> {
        Err(BloraError::storage(
            "shadow evaluation storage not supported",
        ))
    }
    fn label_shadow_evaluation(&self, _candidate_id: &str, _verdict: &str) -> Result<()> {
        Err(BloraError::storage(
            "shadow evaluation storage not supported",
        ))
    }
    fn set_tui_permission_mode(&self, mode: &str) -> Result<()> {
        let _ = mode;
        Ok(())
    }
    /// Provider/model remembered for new sessions in `workspace`.
    ///
    /// Defaulted so third-party `RuntimeStore` implementations (the SDK
    /// re-exports this trait as `Store`) keep compiling.
    fn tui_workspace_default(&self, workspace: &str) -> Result<Option<WorkspaceDefault>> {
        let _ = workspace;
        Ok(None)
    }
    fn set_tui_workspace_default(
        &self,
        workspace: &str,
        provider: &str,
        model: &str,
    ) -> Result<()> {
        let _ = (workspace, provider, model);
        Ok(())
    }
    fn resume_agent_if_terminal(
        &self,
        id: &AgentId,
        owner_pid: u32,
        now: DateTime<Utc>,
    ) -> Result<bool>;
    fn admit_resumed_agent_if_terminal(
        &self,
        id: &AgentId,
        parent_max: u32,
        global_max: u32,
        owner_pid: u32,
        now: DateTime<Utc>,
        workspace_read_only: bool,
        resume: Option<(DateTime<Utc>, &RunId)>,
    ) -> Result<AgentAdmission>;
    fn update_agent(
        &self,
        agent_id: &AgentId,
        status: &str,
        summary: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<()>;
    fn update_artifact(
        &self,
        id: &ArtifactId,
        title: Option<&str>,
        content: Option<&str>,
        path: Option<&str>,
        mime: Option<&str>,
        size: Option<u64>,
        sha256: Option<&str>,
        metadata: Option<&str>,
    ) -> Result<bool>;
    fn update_goal(
        &self,
        id: &blora_types::GoalId,
        title: Option<&str>,
        description: Option<&str>,
        status: Option<&str>,
        priority: Option<i64>,
        progress: Option<i64>,
        due_at: Option<DateTime<Utc>>,
    ) -> Result<bool>;
    fn update_passport_tokens(
        &self,
        username: &str,
        app_token: &str,
        refresh_token: Option<&str>,
        token_expires_at: Option<DateTime<Utc>>,
    ) -> Result<Option<UserRecord>>;
    fn update_task_fields(
        &self,
        task_id: &TaskId,
        title: Option<&str>,
        prompt: Option<&str>,
        cron: Option<&str>,
        max_attempts: Option<u32>,
        now: DateTime<Utc>,
    ) -> Result<bool>;
    fn update_workflow_run(
        &self,
        id: &blora_types::WorkflowRunId,
        status: &str,
        current_step: i64,
        state_json: &str,
        finished: bool,
    ) -> Result<bool>;
    fn upsert_memory(
        &self,
        workspace_path: &str,
        key: &str,
        value: &str,
        now: DateTime<Utc>,
    ) -> Result<()>;
    fn upsert_passport_user(
        &self,
        username: &str,
        nickname: Option<&str>,
        avatar: Option<&str>,
        email: Option<&str>,
        app_token: Option<&str>,
        refresh_token: Option<&str>,
        token_expires_at: Option<DateTime<Utc>>,
    ) -> Result<UserRecord>;
    fn usage_activity(&self) -> Result<UsageActivity>;
    fn usage_totals(&self, session_id: Option<&SessionId>) -> Result<UsageTotals>;
    fn user_by_passport_username(&self, username: &str) -> Result<Option<UserRecord>>;
    fn user_by_token(&self, token: &str) -> Result<Option<UserRecord>>;
}

impl RuntimeStore for SqliteStore {
    fn get_team_task_for_agent(&self, agent: &AgentId) -> Result<Option<TeamTaskRecord>> {
        SqliteStore::get_team_task_for_agent(self, agent)
    }
    fn team_agent_ids(&self, workspace: &str) -> Result<Vec<(blora_types::TeamId, AgentId)>> {
        SqliteStore::team_agent_ids(self, workspace)
    }
    fn agent_is_active_in_team(&self, team: &blora_types::TeamId, agent: &AgentId) -> Result<bool> {
        SqliteStore::agent_is_active_in_team(self, team, agent)
    }
    fn claim_team_task(
        &self,
        id: &blora_types::TeamTaskId,
        assignee: Option<&str>,
        column_id: Option<&str>,
    ) -> Result<bool> {
        SqliteStore::claim_team_task(self, id, assignee, column_id)
    }
    fn record_team_task_dispatch(
        &self,
        id: &blora_types::TeamTaskId,
        agent: &AgentId,
    ) -> Result<()> {
        SqliteStore::record_team_task_dispatch(self, id, agent)
    }
    fn record_team_task_dispatch_with_event(
        &self,
        id: &blora_types::TeamTaskId,
        agent: &AgentId,
        event: NewEvent,
    ) -> Result<EventEnvelope> {
        SqliteStore::record_team_task_dispatch_with_event(self, id, agent, event)
    }
    fn set_team_task_status_with_event(
        &self,
        id: &blora_types::TeamTaskId,
        status: &str,
        column_id: Option<&str>,
        assignee: Option<&str>,
        blocked_reason: Option<&str>,
        review_state: Option<&str>,
        event: NewEvent,
    ) -> Result<Option<EventEnvelope>> {
        SqliteStore::set_team_task_status_with_event(
            self,
            id,
            status,
            column_id,
            assignee,
            blocked_reason,
            review_state,
            event,
        )
    }
    fn retry_team_task(
        &self,
        id: &blora_types::TeamTaskId,
        column_id: Option<&str>,
    ) -> Result<bool> {
        SqliteStore::retry_team_task(self, id, column_id)
    }
    fn retry_team_task_with_event(
        &self,
        id: &blora_types::TeamTaskId,
        column_id: Option<&str>,
        event: NewEvent,
    ) -> Result<Option<EventEnvelope>> {
        SqliteStore::retry_team_task_with_event(self, id, column_id, event)
    }
    fn cancel_team_task(&self, id: &blora_types::TeamTaskId) -> Result<bool> {
        SqliteStore::cancel_team_task(self, id)
    }
    fn cancel_team_task_with_event(
        &self,
        id: &blora_types::TeamTaskId,
        event: NewEvent,
    ) -> Result<Option<EventEnvelope>> {
        SqliteStore::cancel_team_task_with_event(self, id, event)
    }
    fn reconcile_stale_team_dispatches(
        &self,
        stale_before: DateTime<Utc>,
    ) -> Result<Vec<(blora_types::TeamTaskId, AgentId, SessionId, SessionId, u32)>> {
        SqliteStore::reconcile_stale_team_dispatches(self, stale_before)
    }
    fn finish_agent_and_team_task_with_events(
        &self,
        id: &AgentId,
        agent_status: &str,
        summary: Option<&str>,
        agent_event: NewEvent,
        team_status: Option<&str>,
        team_event: Option<NewEvent>,
        follow_up_run: Option<&RunId>,
        now: DateTime<Utc>,
        expected_updated_at: Option<DateTime<Utc>>,
    ) -> Result<(Option<EventEnvelope>, Option<EventEnvelope>)> {
        SqliteStore::finish_agent_and_team_task_with_events(
            self,
            id,
            agent_status,
            summary,
            agent_event,
            team_status,
            team_event,
            follow_up_run,
            now,
            expected_updated_at,
        )
    }
    fn reserve_agent_follow_up(
        &self,
        owner: &SessionId,
        agent: &AgentId,
        task: &TaskId,
        run: &RunId,
        request_key: &str,
        input_hash: &str,
        now: DateTime<Utc>,
        parent_max: u32,
        global_max: u32,
        owner_pid: u32,
        read_only: bool,
    ) -> Result<FollowUpReservation> {
        SqliteStore::reserve_agent_follow_up(
            self,
            owner,
            agent,
            task,
            run,
            request_key,
            input_hash,
            now,
            parent_max,
            global_max,
            owner_pid,
            read_only,
        )
    }
    fn get_agent_follow_up(
        &self,
        owner: &SessionId,
        request_key: &str,
    ) -> Result<Option<AgentFollowUpTask>> {
        SqliteStore::get_agent_follow_up(self, owner, request_key)
    }
    fn update_agent_follow_up(
        &self,
        task: &TaskId,
        status: &str,
        error: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<()> {
        SqliteStore::update_agent_follow_up(self, task, status, error, now)
    }
    fn restore_agent_after_resume_launch_failure(
        &self,
        id: &AgentId,
        status: &str,
        summary: Option<&str>,
        expected_updated_at: DateTime<Utc>,
        now: DateTime<Utc>,
        error: &str,
        message_id: Option<i64>,
    ) -> Result<bool> {
        SqliteStore::restore_agent_after_resume_launch_failure(
            self,
            id,
            status,
            summary,
            expected_updated_at,
            now,
            error,
            message_id,
        )
    }
    fn agent_message_metrics(&self, workspace: &str) -> Result<AgentMessageMetrics> {
        SqliteStore::agent_message_metrics(self, workspace)
    }
    fn agent_run_duration_metrics(&self, workspace: &str) -> Result<AgentRunDurationMetrics> {
        SqliteStore::agent_run_duration_metrics(self, workspace)
    }
    fn pending_agent_messages(&self, session: &SessionId) -> Result<Vec<InboxItem>> {
        SqliteStore::pending_agent_messages(self, session)
    }
    fn deliver_agent_message(
        &self,
        id: i64,
        event: NewEvent,
    ) -> Result<Option<Vec<EventEnvelope>>> {
        SqliteStore::deliver_agent_message(self, id, event)
    }
    fn record_agent_message_delivered(&self, id: i64) -> Result<bool> {
        SqliteStore::record_agent_message_delivered(self, id)
    }
    fn list_agent_messages(
        &self,
        agent: &AgentId,
        status: Option<&str>,
        after: i64,
        limit: usize,
    ) -> Result<Vec<InboxItem>> {
        SqliteStore::list_agent_messages(self, agent, status, after, limit)
    }
    fn list_visible_agent_messages(
        &self,
        agent: &AgentId,
        visible_sessions: &[SessionId],
        team_ids: &[blora_types::TeamId],
        status: Option<&str>,
        after: i64,
        limit: usize,
    ) -> Result<Vec<InboxItem>> {
        SqliteStore::list_visible_agent_messages(
            self,
            agent,
            visible_sessions,
            team_ids,
            status,
            after,
            limit,
        )
    }
    fn insert_agent_message(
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
        event: Box<dyn FnOnce(i64) -> KnownPayload + Send>,
    ) -> Result<(InboxItem, Option<EventEnvelope>)> {
        SqliteStore::insert_agent_message(
            self,
            target_session,
            sender_session,
            sender_agent,
            target_agent,
            team,
            key,
            text,
            wake,
            kind,
            correlation_id,
            event,
        )
    }
    fn get_agent_message(&self, id: i64) -> Result<Option<InboxItem>> {
        SqliteStore::get_agent_message(self, id)
    }
    fn mark_agent_message_read_for_agent(
        &self,
        id: i64,
        agent: &AgentId,
        team_ids: &[blora_types::TeamId],
    ) -> Result<Option<EventEnvelope>> {
        SqliteStore::mark_agent_message_read_for_agent(self, id, agent, team_ids)
    }
    fn complete_agent_message_response(
        &self,
        request_id: i64,
        responder_session: &SessionId,
        response_key: &str,
        response_text: Option<&str>,
        failure_reason: Option<&str>,
        event: Box<dyn FnOnce(blora_events::AgentMessageResponse) -> KnownPayload + Send>,
    ) -> Result<Option<(i64, EventEnvelope)>> {
        SqliteStore::complete_agent_message_response(
            self,
            request_id,
            responder_session,
            response_key,
            response_text,
            failure_reason,
            event,
        )
    }
    fn list_agents_for_message_wakeup(&self) -> Result<Vec<AgentRecord>> {
        SqliteStore::list_agents_for_message_wakeup(self)
    }
    fn recover_agent_follow_up_tasks(&self, now: DateTime<Utc>) -> Result<usize> {
        SqliteStore::recover_agent_follow_up_tasks(self, now)
    }
    fn tui_shadow_evaluation(&self) -> Result<bool> {
        SqliteStore::tui_shadow_evaluation(self)
    }
    fn set_tui_shadow_evaluation(&self, enabled: bool) -> Result<()> {
        SqliteStore::set_tui_shadow_evaluation(self, enabled)
    }
    fn record_shadow_evaluation(&self, record: &ShadowEvaluationRecord) -> Result<()> {
        SqliteStore::record_shadow_evaluation(self, record)
    }
    fn clear_shadow_evaluations_before(&self, before: &str) -> Result<usize> {
        SqliteStore::clear_shadow_evaluations_before(self, before)
    }
    fn list_shadow_evaluations(&self, limit: usize) -> Result<Vec<ShadowEvaluationSummary>> {
        SqliteStore::list_shadow_evaluations(self, limit)
    }
    fn label_shadow_evaluation(&self, candidate_id: &str, verdict: &str) -> Result<()> {
        SqliteStore::label_shadow_evaluation(self, candidate_id, verdict)
    }
    fn web_access(&self, owner: &str, workspace: &str) -> Result<Option<(u64, String)>> {
        SqliteStore::web_access(self, owner, workspace)
    }

    fn set_web_access(
        &self,
        owner: &str,
        workspace: &str,
        expected: u64,
        settings: &str,
    ) -> Result<u64> {
        SqliteStore::set_web_access(self, owner, workspace, expected, settings)
    }

    fn add_team_attachment(
        &self,
        task_id: &blora_types::TeamTaskId,
        name: &str,
        mime: &str,
        size: i64,
        sha256: &str,
        path: &str,
    ) -> Result<()> {
        SqliteStore::add_team_attachment(self, task_id, name, mime, size, sha256, path)
    }
    fn add_team_comment(
        &self,
        task_id: &blora_types::TeamTaskId,
        author: &str,
        body: &str,
    ) -> Result<()> {
        SqliteStore::add_team_comment(self, task_id, author, body)
    }
    fn add_team_link(
        &self,
        task_id: &blora_types::TeamTaskId,
        kind: &str,
        target: &str,
    ) -> Result<()> {
        SqliteStore::add_team_link(self, task_id, kind, target)
    }
    fn append(&self, new: NewEvent) -> Result<EventEnvelope> {
        SqliteStore::append(self, new)
    }
    fn cas_task_status(
        &self,
        task_id: &TaskId,
        from: &[TaskStatus],
        to: TaskStatus,
        now: DateTime<Utc>,
        error: Option<&str>,
        run_id: Option<&RunId>,
    ) -> Result<bool> {
        SqliteStore::cas_task_status(self, task_id, from, to, now, error, run_id)
    }
    fn claim_due_tasks(&self, now: DateTime<Utc>) -> Result<Vec<TaskRecord>> {
        SqliteStore::claim_due_tasks(self, now)
    }
    fn clear_passport_users(&self) -> Result<usize> {
        SqliteStore::clear_passport_users(self)
    }
    fn complete_onboarding(&self, surface: &str, version: u32) -> Result<()> {
        SqliteStore::complete_onboarding(self, surface, version)
    }
    fn create_session(&self, spec: CreateSession) -> Result<SessionId> {
        SqliteStore::create_session(self, spec)
    }
    fn create_user(&self, name: &str) -> Result<(UserRecord, String)> {
        SqliteStore::create_user(self, name)
    }
    fn delete_artifact(&self, id: &ArtifactId) -> Result<bool> {
        SqliteStore::delete_artifact(self, id)
    }
    fn delete_memory(&self, workspace_path: &str, key: &str) -> Result<bool> {
        SqliteStore::delete_memory(self, workspace_path, key)
    }
    fn delete_task(&self, task_id: &TaskId) -> Result<bool> {
        SqliteStore::delete_task(self, task_id)
    }
    fn delete_team(&self, id: &blora_types::TeamId) -> Result<bool> {
        SqliteStore::delete_team(self, id)
    }
    fn delete_team_task(&self, id: &blora_types::TeamTaskId) -> Result<bool> {
        SqliteStore::delete_team_task(self, id)
    }
    fn delete_workflow(&self, id: &blora_types::WorkflowId) -> Result<bool> {
        SqliteStore::delete_workflow(self, id)
    }
    fn enable_session_tool(
        &self,
        session_id: &SessionId,
        tool_name: &str,
        source: &str,
    ) -> Result<()> {
        SqliteStore::enable_session_tool(self, session_id, tool_name, source)
    }
    fn get_agent(&self, agent_id: &AgentId) -> Result<AgentRecord> {
        SqliteStore::get_agent(self, agent_id)
    }
    fn get_approval(&self, id: &ApprovalId) -> Result<ApprovalRecord> {
        SqliteStore::get_approval(self, id)
    }
    fn get_goal(&self, id: &blora_types::GoalId) -> Result<Option<GoalRecord>> {
        SqliteStore::get_goal(self, id)
    }
    fn get_memory(&self, workspace_path: &str, key: &str) -> Result<Option<MemoryRecord>> {
        SqliteStore::get_memory(self, workspace_path, key)
    }
    fn get_session_setting(&self, session_id: &SessionId, key: &str) -> Result<Option<String>> {
        SqliteStore::get_session_setting(self, session_id, key)
    }
    fn get_task(&self, task_id: &TaskId) -> Result<TaskRecord> {
        SqliteStore::get_task(self, task_id)
    }
    fn get_team(&self, id: &blora_types::TeamId) -> Result<Option<TeamRecord>> {
        SqliteStore::get_team(self, id)
    }
    fn get_team_task(&self, id: &blora_types::TeamTaskId) -> Result<Option<TeamTaskRecord>> {
        SqliteStore::get_team_task(self, id)
    }
    fn get_workflow(&self, id: &blora_types::WorkflowId) -> Result<Option<WorkflowRecord>> {
        SqliteStore::get_workflow(self, id)
    }
    fn heartbeat_team_task(&self, id: &blora_types::TeamTaskId) -> Result<bool> {
        SqliteStore::heartbeat_team_task(self, id)
    }
    fn insert_agent(&self, record: &AgentRecord) -> Result<()> {
        SqliteStore::insert_agent(self, record)
    }
    fn try_insert_running_agent(&self, record: &AgentRecord, max: u32) -> Result<bool> {
        SqliteStore::try_insert_running_agent(self, record, max)
    }
    fn admit_running_agent(
        &self,
        record: &AgentRecord,
        parent_max: u32,
        global_max: u32,
    ) -> Result<AgentAdmission> {
        SqliteStore::admit_running_agent(self, record, parent_max, global_max)
    }
    fn rollback_running_agent(&self, id: &AgentId) -> Result<bool> {
        SqliteStore::rollback_running_agent(self, id)
    }
    fn admit_spawned_agent(
        &self,
        record: &AgentRecord,
        parent_max: u32,
        global_max: u32,
        prompt: &str,
    ) -> Result<(AgentAdmission, Option<EventEnvelope>)> {
        SqliteStore::admit_spawned_agent(self, record, parent_max, global_max, prompt)
    }
    fn list_running_agents(&self) -> Result<Vec<AgentRecord>> {
        SqliteStore::list_running_agents(self)
    }
    fn agent_for_child_session(&self, child: &SessionId) -> Result<Option<AgentRecord>> {
        SqliteStore::agent_for_child_session(self, child)
    }
    fn queue_agent_steer(&self, id: &AgentId, message: &str) -> Result<Option<i64>> {
        SqliteStore::queue_agent_steer(self, id, message)
    }
    fn request_agent_cancel(&self, id: &AgentId) -> Result<bool> {
        SqliteStore::request_agent_cancel(self, id)
    }
    fn request_agent_cancel_status(
        &self,
        id: &AgentId,
    ) -> Result<(AgentCancelRequest, Option<u32>)> {
        SqliteStore::request_agent_cancel_status(self, id)
    }
    fn agent_cancel_requested(&self, id: &AgentId) -> Result<bool> {
        SqliteStore::agent_cancel_requested(self, id)
    }
    fn list_cancel_requested_agents(&self) -> Result<Vec<AgentRecord>> {
        SqliteStore::list_cancel_requested_agents(self)
    }
    fn finish_agent_if_running(
        &self,
        id: &AgentId,
        status: &str,
        summary: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<bool> {
        SqliteStore::finish_agent_if_running(self, id, status, summary, now)
    }
    fn finish_agent_with_event(
        &self,
        id: &AgentId,
        status: &str,
        summary: Option<&str>,
        payload: KnownPayload,
        now: DateTime<Utc>,
        expected_updated_at: Option<DateTime<Utc>>,
    ) -> Result<bool> {
        SqliteStore::finish_agent_with_event(
            self,
            id,
            status,
            summary,
            payload,
            now,
            expected_updated_at,
        )
    }
    fn insert_approval(&self, record: &ApprovalRecord) -> Result<()> {
        SqliteStore::insert_approval(self, record)
    }
    fn insert_artifact(
        &self,
        id: &blora_types::ArtifactId,
        session_id: &SessionId,
        kind: &str,
        path: Option<&str>,
        content: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<()> {
        SqliteStore::insert_artifact(self, id, session_id, kind, path, content, now)
    }
    fn insert_artifact_record(&self, record: &ArtifactRecord) -> Result<()> {
        SqliteStore::insert_artifact_record(self, record)
    }
    fn insert_checkpoint(
        &self,
        session_id: &SessionId,
        run_id: Option<&RunId>,
        sequence: u64,
        note: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<()> {
        SqliteStore::insert_checkpoint(self, session_id, run_id, sequence, note, now)
    }
    fn insert_goal(&self, goal: &GoalRecord) -> Result<()> {
        SqliteStore::insert_goal(self, goal)
    }
    fn insert_task(&self, id: &TaskId, spec: &CreateTask, now: DateTime<Utc>) -> Result<()> {
        SqliteStore::insert_task(self, id, spec, now)
    }
    fn insert_team(&self, team: &TeamRecord) -> Result<()> {
        SqliteStore::insert_team(self, team)
    }
    fn insert_team_column(&self, column: &TeamColumnRecord) -> Result<()> {
        SqliteStore::insert_team_column(self, column)
    }
    fn insert_team_task(&self, task: &TeamTaskRecord) -> Result<()> {
        SqliteStore::insert_team_task(self, task)
    }
    fn insert_workflow(&self, workflow: &WorkflowRecord) -> Result<()> {
        SqliteStore::insert_workflow(self, workflow)
    }
    fn insert_workflow_run(&self, run: &WorkflowRunRecord) -> Result<()> {
        SqliteStore::insert_workflow_run(self, run)
    }
    fn last_sequence(&self, session_id: &SessionId) -> Result<u64> {
        SqliteStore::last_sequence(self, session_id)
    }
    fn latest_workflow_run(
        &self,
        workflow_id: &blora_types::WorkflowId,
    ) -> Result<Option<WorkflowRunRecord>> {
        SqliteStore::latest_workflow_run(self, workflow_id)
    }
    fn list_agents(&self, parent: &SessionId) -> Result<Vec<AgentRecord>> {
        SqliteStore::list_agents(self, parent)
    }
    fn list_all_pending_approvals(&self) -> Result<Vec<ApprovalRecord>> {
        SqliteStore::list_all_pending_approvals(self)
    }
    fn list_artifacts(&self, session_id: Option<&SessionId>) -> Result<Vec<ArtifactRecord>> {
        SqliteStore::list_artifacts(self, session_id)
    }
    fn get_artifact(&self, id: &ArtifactId) -> Result<Option<ArtifactRecord>> {
        SqliteStore::get_artifact(self, id)
    }
    fn list_goals(&self, session_id: &SessionId) -> Result<Vec<GoalRecord>> {
        SqliteStore::list_goals(self, session_id)
    }
    fn list_memories(&self, workspace_path: &str) -> Result<Vec<MemoryRecord>> {
        SqliteStore::list_memories(self, workspace_path)
    }
    fn list_pending_approvals(&self, session_id: &SessionId) -> Result<Vec<ApprovalRecord>> {
        SqliteStore::list_pending_approvals(self, session_id)
    }
    fn list_sessions(&self) -> Result<Vec<SessionSummary>> {
        SqliteStore::list_sessions(self)
    }
    fn list_workspaces(&self) -> Result<Vec<WorkspaceRecord>> {
        SqliteStore::list_workspaces(self)
    }
    fn add_workspace(&self, path: &str, now: DateTime<Utc>) -> Result<()> {
        SqliteStore::add_workspace(self, path, now)
    }
    fn prune_empty_sessions(&self, keep: Option<&SessionId>) -> Result<usize> {
        SqliteStore::prune_empty_sessions(self, keep)
    }
    fn list_session_tools(&self, session_id: &SessionId) -> Result<Vec<String>> {
        SqliteStore::list_session_tools(self, session_id)
    }
    fn list_sessions_for_user(&self, user_id: Option<&str>) -> Result<Vec<crate::SessionSummary>> {
        SqliteStore::list_sessions_for_user(self, user_id)
    }
    fn list_tasks(&self, session_id: Option<&SessionId>) -> Result<Vec<TaskRecord>> {
        SqliteStore::list_tasks(self, session_id)
    }
    fn list_team_attachments(
        &self,
        task_id: &blora_types::TeamTaskId,
    ) -> Result<Vec<TeamAttachmentRecord>> {
        SqliteStore::list_team_attachments(self, task_id)
    }
    fn list_team_columns(&self, team_id: &blora_types::TeamId) -> Result<Vec<TeamColumnRecord>> {
        SqliteStore::list_team_columns(self, team_id)
    }
    fn list_team_comments(
        &self,
        task_id: &blora_types::TeamTaskId,
    ) -> Result<Vec<(String, String, DateTime<Utc>)>> {
        SqliteStore::list_team_comments(self, task_id)
    }
    fn list_team_links(&self, task_id: &blora_types::TeamTaskId) -> Result<Vec<TeamLinkRecord>> {
        SqliteStore::list_team_links(self, task_id)
    }
    fn list_team_tasks(&self, team_id: &blora_types::TeamId) -> Result<Vec<TeamTaskRecord>> {
        SqliteStore::list_team_tasks(self, team_id)
    }
    fn list_teams(&self, workspace_path: &str) -> Result<Vec<TeamRecord>> {
        SqliteStore::list_teams(self, workspace_path)
    }
    fn list_users(&self) -> Result<Vec<UserRecord>> {
        SqliteStore::list_users(self)
    }
    fn list_workflows(&self, session_id: &SessionId) -> Result<Vec<WorkflowRecord>> {
        SqliteStore::list_workflows(self, session_id)
    }
    fn load_events(&self, session_id: &SessionId) -> Result<Vec<EventEnvelope>> {
        SqliteStore::load_events(self, session_id)
    }
    fn usage_activity_for_user(
        &self,
        user_id: Option<&str>,
        limit: usize,
    ) -> Result<UsageActivity> {
        SqliteStore::usage_activity_for_user(self, user_id, limit)
    }
    fn session_workspace_path(&self, session_id: &SessionId) -> Result<String> {
        SqliteStore::session_workspace_path(self, session_id)
    }
    fn load_events_after(&self, session_id: &SessionId, after: u64) -> Result<Vec<EventEnvelope>> {
        SqliteStore::load_events_after(self, session_id, after)
    }
    fn load_events_after_limit(
        &self,
        session_id: &SessionId,
        after: u64,
        limit: usize,
    ) -> Result<Vec<EventEnvelope>> {
        SqliteStore::load_events_after_limit(self, session_id, after, limit)
    }
    fn load_projection(&self, session_id: &SessionId) -> Result<SessionProjection> {
        SqliteStore::load_projection(self, session_id)
    }
    fn deliver_agent_summary(
        &self,
        agent: &AgentRecord,
        event: NewEvent,
    ) -> Result<Option<EventEnvelope>> {
        SqliteStore::deliver_agent_summary(self, agent, event)
    }
    fn onboarding_version(&self, surface: &str) -> Result<u32> {
        SqliteStore::onboarding_version(self, surface)
    }
    fn reserve_run_request(
        &self,
        session_id: &SessionId,
        request_id: &str,
        prompt_hash: &str,
    ) -> Result<bool> {
        SqliteStore::reserve_run_request(self, session_id, request_id, prompt_hash)
    }
    fn get_run_request(
        &self,
        session_id: &SessionId,
        request_id: &str,
    ) -> Result<Option<RunRequestRecord>> {
        SqliteStore::get_run_request(self, session_id, request_id)
    }
    fn list_run_requests(&self, session_id: &SessionId) -> Result<Vec<RunRequestRecord>> {
        SqliteStore::list_run_requests(self, session_id)
    }
    fn finish_run_request(
        &self,
        session_id: &SessionId,
        request_id: &str,
        run_id: Option<&str>,
        status: &str,
    ) -> Result<()> {
        SqliteStore::finish_run_request(self, session_id, request_id, run_id, status)
    }
    fn recover_interrupted_run_requests(&self) -> Result<usize> {
        SqliteStore::recover_interrupted_run_requests(self)
    }
    fn inbox_push(
        &self,
        session: &SessionId,
        mode: &str,
        text: &str,
        attachments: &serde_json::Value,
        key: &str,
    ) -> Result<InboxItem> {
        SqliteStore::inbox_push(self, session, mode, text, attachments, key)
    }
    fn inbox_list(&self, session: &SessionId) -> Result<Vec<InboxItem>> {
        SqliteStore::inbox_list(self, session)
    }
    fn inbox_update(
        &self,
        session: &SessionId,
        id: i64,
        action: &str,
        text: Option<&str>,
    ) -> Result<bool> {
        SqliteStore::inbox_update(self, session, id, action, text)
    }
    fn inbox_paused(&self, session: &SessionId) -> Result<bool> {
        SqliteStore::inbox_paused(self, session)
    }
    fn queue_steer(&self, session_id: &SessionId, message: &str) -> Result<()> {
        SqliteStore::queue_steer(self, session_id, message)
    }
    fn reschedule_task(
        &self,
        task_id: &TaskId,
        delay_until: DateTime<Utc>,
        now: DateTime<Utc>,
        error: &str,
    ) -> Result<()> {
        SqliteStore::reschedule_task(self, task_id, delay_until, now, error)
    }
    fn resolve_approval_row(
        &self,
        id: &ApprovalId,
        decision: &str,
        now: DateTime<Utc>,
    ) -> Result<bool> {
        SqliteStore::resolve_approval_row(self, id, decision, now)
    }
    fn run_task_now(&self, task_id: &TaskId, now: DateTime<Utc>) -> Result<bool> {
        SqliteStore::run_task_now(self, task_id, now)
    }
    fn running_child_count(&self, parent: &SessionId) -> Result<u32> {
        SqliteStore::running_child_count(self, parent)
    }
    fn search_transcripts(
        &self,
        query: &str,
        limit: usize,
        exclude: Option<&SessionId>,
        user_id: Option<&str>,
    ) -> Result<Vec<SearchMatch>> {
        SqliteStore::search_transcripts(self, query, limit, exclude, user_id)
    }
    fn search_transcripts_page(
        &self,
        query: &str,
        limit: usize,
        exclude: Option<&SessionId>,
        user_id: Option<&str>,
        cursor: Option<&(String, i64)>,
    ) -> Result<(Vec<SearchMatch>, Option<(String, i64)>)> {
        SqliteStore::search_transcripts_page(self, query, limit, exclude, user_id, cursor)
    }
    fn session_message_previews(
        &self,
        session_ids: &[SessionId],
    ) -> Result<Vec<(SessionId, u64, Option<String>)>> {
        SqliteStore::session_message_previews(self, session_ids)
    }
    fn session_parent(&self, session_id: &SessionId) -> Result<Option<SessionId>> {
        SqliteStore::session_parent(self, session_id)
    }
    fn session_user_id(&self, session_id: &SessionId) -> Result<Option<String>> {
        SqliteStore::session_user_id(self, session_id)
    }
    fn has_owned_sessions(&self) -> Result<bool> {
        SqliteStore::has_owned_sessions(self)
    }
    fn set_session_setting(&self, session_id: &SessionId, key: &str, value: &str) -> Result<()> {
        SqliteStore::set_session_setting(self, session_id, key, value)
    }
    fn set_session_user(&self, session_id: &SessionId, user_id: &str) -> Result<()> {
        SqliteStore::set_session_user(self, session_id, user_id)
    }
    fn set_task_attempt(&self, task_id: &TaskId, attempt: u32, now: DateTime<Utc>) -> Result<()> {
        SqliteStore::set_task_attempt(self, task_id, attempt, now)
    }
    fn set_team_task_status(
        &self,
        id: &blora_types::TeamTaskId,
        status: &str,
        column_id: Option<&str>,
        assignee: Option<&str>,
        blocked_reason: Option<&str>,
        review_state: Option<&str>,
    ) -> Result<bool> {
        SqliteStore::set_team_task_status(
            self,
            id,
            status,
            column_id,
            assignee,
            blocked_reason,
            review_state,
        )
    }
    fn tui_editor_workspace(&self, workspace: &str) -> Result<Option<String>> {
        SqliteStore::tui_editor_workspace(self, workspace)
    }
    fn set_tui_editor_workspace(&self, workspace: &str, state: &str) -> Result<()> {
        SqliteStore::set_tui_editor_workspace(self, workspace, state)
    }
    fn set_tui_message_roles(&self, enabled: bool) -> Result<()> {
        SqliteStore::set_tui_message_roles(self, enabled)
    }
    fn set_tui_reduce_motion(&self, enabled: bool) -> Result<()> {
        SqliteStore::set_tui_reduce_motion(self, enabled)
    }
    fn take_steers(&self, session_id: &SessionId) -> Result<Vec<String>> {
        SqliteStore::take_steers(self, session_id)
    }
    fn tui_message_roles(&self) -> Result<bool> {
        SqliteStore::tui_message_roles(self)
    }
    fn tui_reduce_motion(&self) -> Result<bool> {
        SqliteStore::tui_reduce_motion(self)
    }
    fn tui_permission_mode(&self) -> Result<Option<String>> {
        SqliteStore::tui_permission_mode(self)
    }
    fn set_tui_permission_mode(&self, mode: &str) -> Result<()> {
        SqliteStore::set_tui_permission_mode(self, mode)
    }
    fn tui_workspace_default(&self, workspace: &str) -> Result<Option<WorkspaceDefault>> {
        SqliteStore::tui_workspace_default(self, workspace)
    }
    fn set_tui_workspace_default(
        &self,
        workspace: &str,
        provider: &str,
        model: &str,
    ) -> Result<()> {
        SqliteStore::set_tui_workspace_default(self, workspace, provider, model)
    }
    fn resume_agent_if_terminal(
        &self,
        id: &AgentId,
        owner_pid: u32,
        now: DateTime<Utc>,
    ) -> Result<bool> {
        SqliteStore::resume_agent_if_terminal(self, id, owner_pid, now)
    }
    fn admit_resumed_agent_if_terminal(
        &self,
        id: &AgentId,
        parent_max: u32,
        global_max: u32,
        owner_pid: u32,
        now: DateTime<Utc>,
        workspace_read_only: bool,
        resume: Option<(DateTime<Utc>, &RunId)>,
    ) -> Result<AgentAdmission> {
        SqliteStore::admit_resumed_agent_if_terminal(
            self,
            id,
            parent_max,
            global_max,
            owner_pid,
            now,
            workspace_read_only,
            resume,
        )
    }
    fn update_agent(
        &self,
        agent_id: &AgentId,
        status: &str,
        summary: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<()> {
        SqliteStore::update_agent(self, agent_id, status, summary, now)
    }
    fn update_artifact(
        &self,
        id: &ArtifactId,
        title: Option<&str>,
        content: Option<&str>,
        path: Option<&str>,
        mime: Option<&str>,
        size: Option<u64>,
        sha256: Option<&str>,
        metadata: Option<&str>,
    ) -> Result<bool> {
        SqliteStore::update_artifact(self, id, title, content, path, mime, size, sha256, metadata)
    }
    fn update_goal(
        &self,
        id: &blora_types::GoalId,
        title: Option<&str>,
        description: Option<&str>,
        status: Option<&str>,
        priority: Option<i64>,
        progress: Option<i64>,
        due_at: Option<DateTime<Utc>>,
    ) -> Result<bool> {
        SqliteStore::update_goal(
            self,
            id,
            title,
            description,
            status,
            priority,
            progress,
            due_at,
        )
    }
    fn update_passport_tokens(
        &self,
        username: &str,
        app_token: &str,
        refresh_token: Option<&str>,
        token_expires_at: Option<DateTime<Utc>>,
    ) -> Result<Option<UserRecord>> {
        SqliteStore::update_passport_tokens(
            self,
            username,
            app_token,
            refresh_token,
            token_expires_at,
        )
    }
    fn update_task_fields(
        &self,
        task_id: &TaskId,
        title: Option<&str>,
        prompt: Option<&str>,
        cron: Option<&str>,
        max_attempts: Option<u32>,
        now: DateTime<Utc>,
    ) -> Result<bool> {
        SqliteStore::update_task_fields(self, task_id, title, prompt, cron, max_attempts, now)
    }
    fn update_workflow_run(
        &self,
        id: &blora_types::WorkflowRunId,
        status: &str,
        current_step: i64,
        state_json: &str,
        finished: bool,
    ) -> Result<bool> {
        SqliteStore::update_workflow_run(self, id, status, current_step, state_json, finished)
    }
    fn upsert_memory(
        &self,
        workspace_path: &str,
        key: &str,
        value: &str,
        now: DateTime<Utc>,
    ) -> Result<()> {
        SqliteStore::upsert_memory(self, workspace_path, key, value, now)
    }
    fn upsert_passport_user(
        &self,
        username: &str,
        nickname: Option<&str>,
        avatar: Option<&str>,
        email: Option<&str>,
        app_token: Option<&str>,
        refresh_token: Option<&str>,
        token_expires_at: Option<DateTime<Utc>>,
    ) -> Result<UserRecord> {
        SqliteStore::upsert_passport_user(
            self,
            username,
            nickname,
            avatar,
            email,
            app_token,
            refresh_token,
            token_expires_at,
        )
    }
    fn usage_activity(&self) -> Result<UsageActivity> {
        SqliteStore::usage_activity(self)
    }
    fn usage_totals(&self, session_id: Option<&SessionId>) -> Result<UsageTotals> {
        SqliteStore::usage_totals(self, session_id)
    }
    fn user_by_passport_username(&self, username: &str) -> Result<Option<UserRecord>> {
        SqliteStore::user_by_passport_username(self, username)
    }
    fn user_by_token(&self, token: &str) -> Result<Option<UserRecord>> {
        SqliteStore::user_by_token(self, token)
    }
}
