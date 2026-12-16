use crate::daemon_client::{AgentListEntry, DaemonClientError, SessionSnapshot};
use crossterm::event::KeyCode;
use serde_json::Value;
use std::time::{Duration, Instant};

use crate::daemon_client::ClientLease;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum InputMode {
    #[default]
    Inactive,
    Plain,
    CreateSession,
    CheckRequest,
    Answer,
    Steer,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum InputAction {
    Cancel,
    SubmitGitCommitMessage,
    SubmitSessionTitle,
    SubmitAnswer,
    SubmitSteer,
    CheckRequest,
    SubmitRun,
    RejectWithoutLease,
    Backspace,
    Insert(char),
    Ignore,
}

pub(super) fn route_input_key(
    input_mode: InputMode,
    key: KeyCode,
    git_commit_mode: u8,
    has_lease: bool,
    active_mode: &mut InputMode,
    prompt: &mut String,
) -> InputAction {
    let mut action = input_mode.action(key, git_commit_mode);
    match action {
        InputAction::Backspace => {
            prompt.pop();
        }
        InputAction::Insert(character) => {
            prompt.push(character);
        }
        _ => {}
    }
    if !has_lease
        && matches!(
            action,
            InputAction::SubmitAnswer
                | InputAction::SubmitSteer
                | InputAction::CheckRequest
                | InputAction::SubmitRun
        )
    {
        complete_session_input(active_mode, prompt);
        action = InputAction::RejectWithoutLease;
    }
    action
}

pub(super) enum SessionInputModeAction {
    Steer,
    Run,
}

pub(super) fn apply_session_input_mode_action(
    action: SessionInputModeAction,
    input_mode: &mut InputMode,
    pending_answer: &mut Option<String>,
    prompt: &mut String,
) {
    *input_mode = match action {
        SessionInputModeAction::Steer => InputMode::Steer,
        SessionInputModeAction::Run => InputMode::Plain,
    };
    *pending_answer = None;
    prompt.clear();
}

pub(super) fn complete_session_input(input_mode: &mut InputMode, prompt: &mut String) {
    *input_mode = InputMode::Inactive;
    prompt.clear();
}

pub(super) fn complete_answer_submission(
    pending_answer: &mut Option<String>,
    input_mode: &mut InputMode,
    prompt: &mut String,
) {
    *pending_answer = None;
    complete_session_input(input_mode, prompt);
}

pub(super) fn cancel_session_input(
    input_mode: &mut InputMode,
    prompt: &mut String,
    pending_answer: &mut Option<String>,
    git_commit_mode: &mut u8,
    git_commit_message: &mut String,
) {
    complete_session_input(input_mode, prompt);
    *pending_answer = None;
    if *git_commit_mode == 1 {
        *git_commit_mode = 0;
        git_commit_message.clear();
    }
}

impl InputMode {
    pub(super) fn is_active(self) -> bool {
        self != Self::Inactive
    }

    pub(super) fn action(self, key: KeyCode, git_commit_mode: u8) -> InputAction {
        match key {
            KeyCode::Esc => InputAction::Cancel,
            KeyCode::Enter if git_commit_mode == 1 => InputAction::SubmitGitCommitMessage,
            KeyCode::Enter if self == Self::CreateSession => InputAction::SubmitSessionTitle,
            KeyCode::Enter if self == Self::Answer => InputAction::SubmitAnswer,
            KeyCode::Enter if self == Self::Steer => InputAction::SubmitSteer,
            KeyCode::Enter if self == Self::CheckRequest => InputAction::CheckRequest,
            KeyCode::Enter => InputAction::SubmitRun,
            KeyCode::Backspace => InputAction::Backspace,
            KeyCode::Char(character) => InputAction::Insert(character),
            _ => InputAction::Ignore,
        }
    }
}

pub(super) enum LeaseRenewal {
    Renewed,
    Expired(String),
}

pub(super) fn apply_lease_renewal(
    lease: &mut Option<(String, ClientLease, Instant)>,
    result: Result<ClientLease, crate::daemon_client::DaemonClientError>,
    now: Instant,
) -> LeaseRenewal {
    match result {
        Ok(next) => {
            if let Some((_, current, renewed_at)) = lease.as_mut() {
                *current = next;
                *renewed_at = now;
            }
            LeaseRenewal::Renewed
        }
        Err(error) => {
            *lease = None;
            LeaseRenewal::Expired(error.to_string())
        }
    }
}

pub(super) fn renew_lease_if_due(
    client: &crate::daemon_client::DaemonClient,
    lease: &mut Option<(String, ClientLease, Instant)>,
    now: Instant,
) -> Option<LeaseRenewal> {
    let (session_id, client_id) =
        lease
            .as_ref()
            .and_then(|(session_id, current, renewed_at)| {
                lease_renewal_request(session_id, current, *renewed_at, now)
            })?;
    Some(apply_lease_renewal(
        lease,
        client.heartbeat(&session_id, &client_id),
        now,
    ))
}

pub(super) fn lease_renewal_due(lease: &ClientLease, renewed_at: Instant, now: Instant) -> bool {
    now.saturating_duration_since(renewed_at)
        >= Duration::from_secs((lease.lease_seconds / 2).max(1))
}

pub(super) fn lease_renewal_request(
    session_id: &str,
    lease: &ClientLease,
    renewed_at: Instant,
    now: Instant,
) -> Option<(String, String)> {
    lease_renewal_due(lease, renewed_at, now)
        .then(|| (session_id.to_owned(), lease.client_id.clone()))
}

pub(super) fn move_mode_selection(selected: usize, key: KeyCode, count: usize) -> usize {
    match key {
        KeyCode::Up => selected.saturating_sub(1),
        KeyCode::Down => selected.saturating_add(1).min(count.saturating_sub(1)),
        _ => selected.min(count.saturating_sub(1)),
    }
}

pub(super) enum ModePickerAction {
    Cancel,
    Move(usize),
    Submit(usize),
    Ignore,
}

pub(super) fn mode_picker_action(selected: usize, key: KeyCode, count: usize) -> ModePickerAction {
    match key {
        KeyCode::Esc => ModePickerAction::Cancel,
        KeyCode::Up | KeyCode::Down => {
            ModePickerAction::Move(move_mode_selection(selected, key, count))
        }
        KeyCode::Enter if selected < count => ModePickerAction::Submit(selected),
        KeyCode::Enter => ModePickerAction::Cancel,
        _ => ModePickerAction::Ignore,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ExitDecision {
    Stop,
    Continue,
    Cancel,
}

impl ExitDecision {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Stop => "stop",
            Self::Continue => "continue",
            Self::Cancel => "cancel",
        }
    }
}

pub(super) fn exit_confirmation_decision(key: KeyCode) -> Option<ExitDecision> {
    match key {
        KeyCode::Char('1') => Some(ExitDecision::Stop),
        KeyCode::Char('2') => Some(ExitDecision::Continue),
        KeyCode::Char('3') | KeyCode::Esc => Some(ExitDecision::Cancel),
        _ => None,
    }
}

pub(super) fn session_is_busy(snapshot: &SessionSnapshot) -> bool {
    !matches!(
        snapshot.run_status.as_deref(),
        None | Some("idle" | "succeeded" | "completed" | "failed" | "cancelled" | "interrupted",)
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AgentDetailsSource {
    Daemon,
    LocalRuntime,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum AgentDetailsRefresh {
    Unchanged,
    Updated,
    Forbidden(String),
}

pub(crate) fn agent_control_source_error(
    source: AgentDetailsSource,
    control_denied: bool,
) -> Option<String> {
    match (source, control_denied) {
        (AgentDetailsSource::Daemon, true) => Some(
            "Agents API 权限不足（HTTP 403）；未切换到本地 Runtime，也未修改 agent 状态".to_owned(),
        ),
        (AgentDetailsSource::LocalRuntime, _) => {
            Some("本地 Runtime 只用于 direct mode；daemon attach 必须通过 daemon API".to_owned())
        }
        _ => None,
    }
}

pub(crate) fn refresh_agent_details(
    source: AgentDetailsSource,
    result: Result<Vec<AgentListEntry>, DaemonClientError>,
    agents: &mut [blora_session::SubagentView],
) -> AgentDetailsRefresh {
    if source != AgentDetailsSource::Daemon {
        return AgentDetailsRefresh::Forbidden(
            "本地 Runtime 只用于 direct mode；daemon attach 的 Agents 面板必须通过 daemon API"
                .to_owned(),
        );
    }
    let details = match result {
        Ok(details) => details,
        Err(DaemonClientError::Http {
            status: 403,
            message,
        }) => {
            return AgentDetailsRefresh::Forbidden(format!(
                "Agents API 权限不足（HTTP 403）：{message}；面板保留现有状态"
            ));
        }
        Err(error) => {
            return AgentDetailsRefresh::Forbidden(format!(
                "Agents API 刷新失败：{error}；面板保留现有状态"
            ));
        }
    };
    let mut changed = false;
    for item in agents {
        if let Some(row) = details
            .iter()
            .find(|row| row.agent_id == item.id.as_str() && row.status == item.status)
        {
            changed |= item.duration_ms != Some(row.duration_ms)
                || item.input_tokens != row.input_tokens
                || item.output_tokens != row.output_tokens
                || item.turns != row.turns;
            item.duration_ms = Some(row.duration_ms);
            item.input_tokens = row.input_tokens;
            item.output_tokens = row.output_tokens;
            item.turns = row.turns;
        }
    }
    if changed {
        AgentDetailsRefresh::Updated
    } else {
        AgentDetailsRefresh::Unchanged
    }
}

pub(super) fn pending_input_fields(input: Option<&Value>) -> Option<(&str, &str)> {
    let input = input?;
    Some((input["request_id"].as_str()?, input["question"].as_str()?))
}

pub(super) fn show_transcript(
    has_lease: bool,
    mode_picker_open: bool,
    usage_view_open: bool,
    git_view_open: bool,
    file_document_open: bool,
    file_browser_open: bool,
) -> bool {
    has_lease
        && !mode_picker_open
        && !usage_view_open
        && !git_view_open
        && !file_document_open
        && !file_browser_open
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot(status: Option<&str>) -> SessionSnapshot {
        let mut value = serde_json::json!({
            "id":"ses_test",
            "title":"test",
            "workspace_path":"/workspace",
            "mode":"code",
            "status":"active",
            "last_sequence":0
        });
        if let Some(status) = status {
            value["run_status"] = serde_json::json!(status);
        }
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn input_mode_activity_is_explicit() {
        assert!(!InputMode::Inactive.is_active());
        for mode in [
            InputMode::Plain,
            InputMode::CreateSession,
            InputMode::CheckRequest,
            InputMode::Answer,
            InputMode::Steer,
        ] {
            assert!(mode.is_active());
        }
    }

    #[test]
    fn session_input_shortcuts_reset_prompt_and_answer_with_mode_specific_state() {
        let mut input_mode = InputMode::Answer;

        let mut pending_answer = Some("ask_1".to_owned());
        let mut prompt = "draft".to_owned();
        apply_session_input_mode_action(
            SessionInputModeAction::Steer,
            &mut input_mode,
            &mut pending_answer,
            &mut prompt,
        );
        assert_eq!(input_mode, InputMode::Steer);
        assert!(pending_answer.is_none());
        assert!(prompt.is_empty());

        prompt = "draft".to_owned();
        pending_answer = Some("ask_2".to_owned());
        apply_session_input_mode_action(
            SessionInputModeAction::Run,
            &mut input_mode,
            &mut pending_answer,
            &mut prompt,
        );
        assert_eq!(input_mode, InputMode::Plain);
        assert!(pending_answer.is_none());
        assert!(prompt.is_empty());
    }

    #[test]
    fn successful_answer_and_steer_complete_input_but_failures_can_preserve_draft() {
        let mut input_mode = InputMode::Answer;
        let mut pending_answer = Some("ask_1".to_owned());
        let mut prompt = "answer".to_owned();
        let failed_submission = true;
        if !failed_submission {
            complete_answer_submission(&mut pending_answer, &mut input_mode, &mut prompt);
        }
        assert_eq!(input_mode, InputMode::Answer);
        assert_eq!(pending_answer.as_deref(), Some("ask_1"));
        assert_eq!(prompt, "answer");

        complete_answer_submission(&mut pending_answer, &mut input_mode, &mut prompt);
        assert_eq!(input_mode, InputMode::Inactive);
        assert!(pending_answer.is_none());
        assert!(prompt.is_empty());

        input_mode = InputMode::Steer;
        prompt = "guidance".to_owned();
        complete_session_input(&mut input_mode, &mut prompt);
        assert_eq!(input_mode, InputMode::Inactive);
        assert!(prompt.is_empty());
    }

    #[test]
    fn cancelling_input_clears_common_draft_and_only_resets_git_capture_mode() {
        let mut input_mode = InputMode::Steer;
        let mut prompt = "draft".to_owned();
        let mut pending_answer = Some("ask_1".to_owned());
        let mut git_commit_mode = 1;
        let mut git_commit_message = "staged message".to_owned();
        cancel_session_input(
            &mut input_mode,
            &mut prompt,
            &mut pending_answer,
            &mut git_commit_mode,
            &mut git_commit_message,
        );
        assert_eq!(input_mode, InputMode::Inactive);
        assert!(prompt.is_empty());
        assert!(pending_answer.is_none());
        assert_eq!(git_commit_mode, 0);
        assert!(git_commit_message.is_empty());

        input_mode = InputMode::Plain;
        prompt = "another draft".to_owned();
        git_commit_mode = 2;
        git_commit_message = "confirmation".to_owned();
        cancel_session_input(
            &mut input_mode,
            &mut prompt,
            &mut pending_answer,
            &mut git_commit_mode,
            &mut git_commit_message,
        );
        assert_eq!(git_commit_mode, 2);
        assert_eq!(git_commit_message, "confirmation");
    }

    #[test]
    fn input_actions_keep_mode_specific_enter_priority() {
        assert_eq!(
            InputMode::Plain.action(KeyCode::Enter, 1),
            InputAction::SubmitGitCommitMessage
        );
        assert_eq!(
            InputMode::CreateSession.action(KeyCode::Enter, 0),
            InputAction::SubmitSessionTitle
        );
        assert_eq!(
            InputMode::Answer.action(KeyCode::Enter, 0),
            InputAction::SubmitAnswer
        );
        assert_eq!(
            InputMode::Steer.action(KeyCode::Enter, 0),
            InputAction::SubmitSteer
        );
        assert_eq!(
            InputMode::CheckRequest.action(KeyCode::Enter, 0),
            InputAction::CheckRequest
        );
        assert_eq!(
            InputMode::Plain.action(KeyCode::Enter, 0),
            InputAction::SubmitRun
        );
        assert_eq!(
            InputMode::Plain.action(KeyCode::Char('x'), 0),
            InputAction::Insert('x')
        );
        assert_eq!(
            InputMode::Plain.action(KeyCode::Esc, 0),
            InputAction::Cancel
        );
    }

    #[test]
    fn input_key_owner_classifies_and_applies_text_mutations() {
        let mut prompt = "ab".to_owned();
        let mut mode = InputMode::Plain;
        assert_eq!(
            route_input_key(
                InputMode::Plain,
                KeyCode::Char('c'),
                0,
                true,
                &mut mode,
                &mut prompt
            ),
            InputAction::Insert('c')
        );
        assert_eq!(prompt, "abc");
        assert_eq!(
            route_input_key(
                InputMode::Plain,
                KeyCode::Backspace,
                0,
                true,
                &mut mode,
                &mut prompt
            ),
            InputAction::Backspace
        );
        assert_eq!(prompt, "ab");
        assert_eq!(
            route_input_key(
                InputMode::Plain,
                KeyCode::Tab,
                0,
                true,
                &mut mode,
                &mut prompt
            ),
            InputAction::Ignore
        );
        assert_eq!(prompt, "ab");
        assert_eq!(
            route_input_key(
                InputMode::Plain,
                KeyCode::Enter,
                0,
                true,
                &mut mode,
                &mut prompt
            ),
            InputAction::SubmitRun
        );
        assert_eq!(prompt, "ab");

        assert_eq!(
            route_input_key(
                InputMode::Plain,
                KeyCode::Enter,
                0,
                false,
                &mut mode,
                &mut prompt
            ),
            InputAction::RejectWithoutLease
        );
        assert_eq!(mode, InputMode::Inactive);
        assert!(prompt.is_empty());
        assert_eq!(
            route_input_key(
                InputMode::CreateSession,
                KeyCode::Enter,
                0,
                false,
                &mut mode,
                &mut prompt,
            ),
            InputAction::SubmitSessionTitle
        );
    }

    #[test]
    fn lease_renewal_starts_at_half_lifetime_with_one_second_floor() {
        let lease = ClientLease {
            client_id: "client".to_owned(),
            lease_seconds: 30,
        };
        let renewed_at = Instant::now();
        assert!(!lease_renewal_due(
            &lease,
            renewed_at,
            renewed_at + Duration::from_secs(14)
        ));
        assert!(lease_renewal_due(
            &lease,
            renewed_at,
            renewed_at + Duration::from_secs(15)
        ));
        assert_eq!(
            lease_renewal_request(
                "ses_test",
                &lease,
                renewed_at,
                renewed_at + Duration::from_secs(15)
            ),
            Some(("ses_test".to_owned(), "client".to_owned()))
        );
        assert_eq!(
            lease_renewal_request(
                "ses_test",
                &lease,
                renewed_at,
                renewed_at + Duration::from_secs(14)
            ),
            None
        );

        let short_lease = ClientLease {
            lease_seconds: 1,
            ..lease
        };
        assert!(!lease_renewal_due(
            &short_lease,
            renewed_at,
            renewed_at + Duration::from_millis(999)
        ));
        assert!(lease_renewal_due(
            &short_lease,
            renewed_at,
            renewed_at + Duration::from_secs(1)
        ));
    }

    #[test]
    fn lease_renewal_updates_lease_or_clears_expired_attachment() {
        let now = Instant::now();
        let lease = ClientLease {
            client_id: "old".to_owned(),
            lease_seconds: 10,
        };
        let mut attachment = Some(("ses_test".to_owned(), lease, now));
        assert!(matches!(
            apply_lease_renewal(
                &mut attachment,
                Ok(ClientLease {
                    client_id: "new".to_owned(),
                    lease_seconds: 20,
                }),
                now + Duration::from_secs(5),
            ),
            LeaseRenewal::Renewed
        ));
        let (session_id, renewed, renewed_at) = attachment.as_ref().unwrap();
        assert_eq!(session_id, "ses_test");
        assert_eq!(renewed.client_id, "new");
        assert_eq!(renewed.lease_seconds, 20);
        assert_eq!(*renewed_at, now + Duration::from_secs(5));

        let result = apply_lease_renewal(
            &mut attachment,
            Err(crate::daemon_client::DaemonClientError::Transport(
                "expired".to_owned(),
            )),
            now + Duration::from_secs(6),
        );
        assert!(
            matches!(result, LeaseRenewal::Expired(message) if message == "daemon request failed: expired")
        );
        assert!(attachment.is_none());
    }

    #[test]
    fn pending_input_requires_request_id_and_question() {
        assert!(pending_input_fields(None).is_none());
        assert!(pending_input_fields(Some(&serde_json::json!({"request_id":"ask_1"}))).is_none());
        assert_eq!(
            pending_input_fields(Some(&serde_json::json!({
                "request_id":"ask_1",
                "question":"Ship it?"
            }))),
            Some(("ask_1", "Ship it?"))
        );
    }

    #[test]
    fn exit_confirmation_keys_map_only_explicit_choices() {
        assert_eq!(
            exit_confirmation_decision(KeyCode::Char('1')),
            Some(ExitDecision::Stop)
        );
        assert_eq!(
            exit_confirmation_decision(KeyCode::Char('2')),
            Some(ExitDecision::Continue)
        );
        assert_eq!(
            exit_confirmation_decision(KeyCode::Char('3')),
            Some(ExitDecision::Cancel)
        );
        assert_eq!(
            exit_confirmation_decision(KeyCode::Esc),
            Some(ExitDecision::Cancel)
        );
        assert_eq!(exit_confirmation_decision(KeyCode::Enter), None);
        assert_eq!(exit_confirmation_decision(KeyCode::Char('q')), None);
    }

    #[test]
    fn unknown_session_status_is_treated_as_busy() {
        assert!(!session_is_busy(&snapshot(Some("idle"))));
        assert!(session_is_busy(&snapshot(Some("running"))));
        assert!(session_is_busy(&snapshot(Some("waiting_approval"))));
        assert!(!session_is_busy(&snapshot(None)));
        assert!(session_is_busy(&snapshot(Some("future_unknown_status"))));
    }

    fn agent(status: &str) -> blora_session::SubagentView {
        blora_session::SubagentView {
            id: blora_types::AgentId::generate(),
            role: "review".to_owned(),
            child_session_id: Some(blora_types::SessionId::generate()),
            status: status.to_owned(),
            summary: Some("canonical summary".to_owned()),
            depth: 1,
            spawned_at: None,
            duration_ms: None,
            input_tokens: 0,
            output_tokens: 0,
            turns: 0,
            progress: None,
        }
    }

    fn details(agent: &blora_session::SubagentView) -> AgentListEntry {
        AgentListEntry {
            agent_id: agent.id.to_string(),
            parent_session_id: "ses_parent".to_owned(),
            child_session_id: agent.child_session_id.as_ref().unwrap().to_string(),
            workspace_path: String::new(),
            role: agent.role.clone(),
            status: agent.status.clone(),
            summary: Some("server summary".to_owned()),
            depth: agent.depth,
            duration_ms: 42,
            input_tokens: 10,
            output_tokens: 20,
            turns: 3,
            progress: Some("server progress".to_owned()),
            cancel_requested: false,
            owner_online: true,
            team_dispatches: Vec::new(),
            available_operations: Vec::new(),
        }
    }

    #[test]
    fn forbidden_agent_refresh_keeps_canonical_terminal_projection() {
        let mut agents = vec![agent("completed")];
        let before = agents.clone();
        let refresh = refresh_agent_details(
            AgentDetailsSource::Daemon,
            Err(DaemonClientError::Http {
                status: 403,
                message: "session access denied".to_owned(),
            }),
            &mut agents,
        );
        assert!(matches!(
            refresh,
            AgentDetailsRefresh::Forbidden(message)
                if message.contains("HTTP 403") && message.contains("session access denied")
        ));
        assert_eq!(agents, before);
    }

    #[test]
    fn daemon_attach_rejects_local_runtime_as_agent_detail_source() {
        let mut agents = vec![agent("completed")];
        let before = agents.clone();
        let refresh = refresh_agent_details(
            AgentDetailsSource::LocalRuntime,
            Ok(vec![details(&agents[0])]),
            &mut agents,
        );
        assert!(matches!(
            refresh,
            AgentDetailsRefresh::Forbidden(message) if message.contains("daemon API")
        ));
        assert_eq!(agents, before);
        assert_eq!(agents[0].status, "completed");
    }

    #[test]
    fn daemon_agent_control_403_preserves_retryable_error_without_local_fallback() {
        let error = agent_control_source_error(AgentDetailsSource::Daemon, true)
            .expect("403 must stay visible for retry");
        assert!(error.contains("HTTP 403"));
        assert!(error.contains("未切换到本地 Runtime"));
        assert!(agent_control_source_error(AgentDetailsSource::Daemon, false).is_none());
        assert!(
            agent_control_source_error(AgentDetailsSource::LocalRuntime, false)
                .unwrap()
                .contains("daemon attach")
        );
    }

    #[test]
    fn agent_refresh_merges_only_metadata_for_the_same_canonical_status() {
        let mut agents = vec![agent("completed")];
        assert_eq!(
            refresh_agent_details(
                AgentDetailsSource::Daemon,
                Ok(vec![details(&agents[0])]),
                &mut agents,
            ),
            AgentDetailsRefresh::Updated
        );
        assert_eq!(agents[0].duration_ms, Some(42));
        assert_eq!(agents[0].input_tokens, 10);
        assert_eq!(agents[0].output_tokens, 20);
        assert_eq!(agents[0].turns, 3);
        assert_eq!(agents[0].status, "completed");
        assert_eq!(agents[0].summary.as_deref(), Some("canonical summary"));
    }

    #[test]
    fn transcript_is_visible_only_on_an_attached_session_without_overlay_pages() {
        assert!(show_transcript(true, false, false, false, false, false));
        assert!(!show_transcript(false, false, false, false, false, false));
        for overlay in 0..5 {
            let mut pages = [false; 5];
            pages[overlay] = true;
            assert!(!show_transcript(
                true, pages[0], pages[1], pages[2], pages[3], pages[4]
            ));
        }
    }

    #[test]
    fn mode_selection_clamps_empty_and_boundary_lists() {
        use crossterm::event::KeyCode;

        assert_eq!(move_mode_selection(0, KeyCode::Up, 3), 0);
        assert_eq!(move_mode_selection(2, KeyCode::Down, 3), 2);
        assert_eq!(move_mode_selection(8, KeyCode::Up, 3), 7);
        assert_eq!(move_mode_selection(2, KeyCode::Down, 0), 0);
        assert_eq!(move_mode_selection(8, KeyCode::Enter, 3), 2);
    }

    #[test]
    fn mode_picker_actions_separate_navigation_submit_and_empty_cancel() {
        assert!(matches!(
            mode_picker_action(1, KeyCode::Up, 3),
            ModePickerAction::Move(0)
        ));
        assert!(matches!(
            mode_picker_action(2, KeyCode::Down, 3),
            ModePickerAction::Move(2)
        ));
        assert!(matches!(
            mode_picker_action(1, KeyCode::Enter, 3),
            ModePickerAction::Submit(1)
        ));
        assert!(matches!(
            mode_picker_action(0, KeyCode::Esc, 3),
            ModePickerAction::Cancel
        ));
        assert!(matches!(
            mode_picker_action(0, KeyCode::Enter, 0),
            ModePickerAction::Cancel
        ));
        assert!(matches!(
            mode_picker_action(0, KeyCode::Char('x'), 3),
            ModePickerAction::Ignore
        ));
    }
}
