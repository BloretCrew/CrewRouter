use super::state::LeaseRenewal;
use crate::approval_backend::ApprovalBackend;
use crate::daemon_client::DaemonClient;
use crate::daemon_client::RunRequestStatus;

pub(super) struct InputSubmission<'a> {
    pub(super) session_id: &'a str,
    pub(super) pending_answer: Option<&'a str>,
    pub(super) input_mode: super::state::InputMode,
    pub(super) prompt: &'a str,
    pub(super) can_submit_run: bool,
    pub(super) request_id: &'a str,
}

pub(super) enum InputSubmissionResult {
    Answered,
    Steered,
    RequestStatus(RunRequestStatus),
    RunSubmitted(crate::daemon_client::RunReceipt),
    Notice(String),
}

pub(super) fn apply_input_submission(
    result: InputSubmissionResult,
    pending_answer: &mut Option<String>,
    input_mode: &mut super::state::InputMode,
    prompt: &mut String,
    recovery: &mut super::recovery::RecoveryState,
    run_monitor: &mut super::run_monitor::RunMonitor,
    now: std::time::Instant,
) -> String {
    match result {
        InputSubmissionResult::Answered => {
            super::state::complete_answer_submission(pending_answer, input_mode, prompt);
            "已提交用户回答。".to_owned()
        }
        InputSubmissionResult::Steered => {
            super::state::complete_session_input(input_mode, prompt);
            "已将指导排入共享 session。".to_owned()
        }
        InputSubmissionResult::RequestStatus(status) => {
            super::run_monitor::apply_manual_status(recovery, input_mode, prompt, &status);
            super::view::run_request_notice(&status)
        }
        InputSubmissionResult::RunSubmitted(receipt) => {
            run_monitor.apply_submission(recovery, receipt, input_mode, prompt, now)
        }
        InputSubmissionResult::Notice(notice) => notice,
    }
}

fn validate_input(input: &InputSubmission<'_>) -> Option<String> {
    if input.pending_answer.is_some() {
        return None;
    }
    if input.input_mode == super::state::InputMode::Steer && input.prompt.trim().is_empty() {
        return Some("指导内容不能为空。".to_owned());
    }
    if input.input_mode == super::state::InputMode::CheckRequest && input.prompt.trim().is_empty() {
        return Some("request ID 不能为空。".to_owned());
    }
    if input.input_mode == super::state::InputMode::CheckRequest {
        return None;
    }
    if !input.can_submit_run && input.input_mode != super::state::InputMode::Steer {
        return Some("此 session 有 interrupted run；先按 h 检查历史并确认工作区/外部副作用，再退出输入并按 ! 明确确认；目前不会提交新 run。".to_owned());
    }
    if input.input_mode != super::state::InputMode::Steer && input.prompt.trim().is_empty() {
        return Some("prompt 不能为空。".to_owned());
    }
    None
}

pub(super) fn submit_input(
    client: &DaemonClient,
    input: InputSubmission<'_>,
) -> InputSubmissionResult {
    if let Some(notice) = validate_input(&input) {
        return InputSubmissionResult::Notice(notice);
    }
    if let Some(request_id) = input.pending_answer {
        let answer = (!input.prompt.trim().is_empty()).then_some(input.prompt);
        return match crate::session_actions::SessionInputBackend::submit_answer(
            client,
            input.session_id,
            request_id,
            answer,
        ) {
            Ok(()) => InputSubmissionResult::Answered,
            Err(error) => InputSubmissionResult::Notice(format!("回答失败：{error}")),
        };
    }
    if input.input_mode == super::state::InputMode::Steer {
        return match client.steer(input.session_id, input.prompt) {
            Ok(_) => InputSubmissionResult::Steered,
            Err(error) => InputSubmissionResult::Notice(format!("追加指导失败：{error}")),
        };
    }
    if input.input_mode == super::state::InputMode::CheckRequest {
        let request_id = input.prompt.trim();
        return match super::run_monitor::query_status(client, input.session_id, request_id) {
            Ok(status) => InputSubmissionResult::RequestStatus(status),
            Err(error) => InputSubmissionResult::Notice(format!("查询 run request 失败：{error}")),
        };
    }
    match client.submit_run(input.session_id, input.request_id, input.prompt) {
        Ok(receipt) => InputSubmissionResult::RunSubmitted(receipt),
        Err(error) => InputSubmissionResult::Notice(format!("提交失败：{error}")),
    }
}

#[cfg(test)]
mod submission_tests {
    use super::*;

    fn input<'a>(
        mode: super::super::state::InputMode,
        prompt: &'a str,
        can_submit_run: bool,
    ) -> InputSubmission<'a> {
        InputSubmission {
            session_id: "session",
            pending_answer: None,
            input_mode: mode,
            prompt,
            can_submit_run,
            request_id: "request",
        }
    }

    #[test]
    fn submission_validates_steer_request_and_run_inputs_before_io() {
        assert_eq!(
            validate_input(&input(super::super::state::InputMode::Steer, "  ", true)),
            Some("指导内容不能为空。".to_owned())
        );
        assert_eq!(
            validate_input(&input(
                super::super::state::InputMode::CheckRequest,
                "  ",
                true
            )),
            Some("request ID 不能为空。".to_owned())
        );
        assert!(
            validate_input(&input(
                super::super::state::InputMode::Plain,
                "prompt",
                false
            ))
            .unwrap()
            .contains("interrupted run")
        );
        assert_eq!(
            validate_input(&input(super::super::state::InputMode::Plain, "  ", true)),
            Some("prompt 不能为空。".to_owned())
        );
    }

    #[test]
    fn input_submission_result_commits_answer_cleanup_and_preserves_notice_state() {
        let mut pending_answer = Some("question".to_owned());
        let mut input_mode = super::super::state::InputMode::Answer;
        let mut prompt = "answer".to_owned();
        let mut recovery = super::super::recovery::RecoveryState::default();
        let mut monitor = super::super::run_monitor::RunMonitor::default();
        assert_eq!(
            apply_input_submission(
                InputSubmissionResult::Answered,
                &mut pending_answer,
                &mut input_mode,
                &mut prompt,
                &mut recovery,
                &mut monitor,
                std::time::Instant::now(),
            ),
            "已提交用户回答。"
        );
        assert!(pending_answer.is_none());
        assert_eq!(input_mode, super::super::state::InputMode::Inactive);
        assert!(prompt.is_empty());

        input_mode = super::super::state::InputMode::Steer;
        prompt = "keep draft".to_owned();
        assert_eq!(
            apply_input_submission(
                InputSubmissionResult::Notice("failed".to_owned()),
                &mut pending_answer,
                &mut input_mode,
                &mut prompt,
                &mut recovery,
                &mut monitor,
                std::time::Instant::now(),
            ),
            "failed"
        );
        assert_eq!(input_mode, super::super::state::InputMode::Steer);
        assert_eq!(prompt, "keep draft");
    }

    #[test]
    fn pending_question_result_commits_answer_mode_only_when_question_exists() {
        let mut pending_answer = None;
        let mut input_mode = super::super::state::InputMode::Inactive;
        let mut prompt = "draft".to_owned();
        assert_eq!(
            apply_pending_question(
                PendingQuestionResult::Pending {
                    id: "question-1".to_owned(),
                    question: "Continue?".to_owned(),
                },
                &mut pending_answer,
                &mut input_mode,
                &mut prompt,
            ),
            "用户问题：Continue?；输入回答后按 Enter（空回答关闭）。"
        );
        assert_eq!(pending_answer.as_deref(), Some("question-1"));
        assert_eq!(input_mode, super::super::state::InputMode::Answer);
        assert!(prompt.is_empty());

        input_mode = super::super::state::InputMode::Inactive;
        prompt = "keep".to_owned();
        assert_eq!(
            apply_pending_question(
                PendingQuestionResult::None,
                &mut pending_answer,
                &mut input_mode,
                &mut prompt,
            ),
            "当前 session 没有等待用户回答的问题。"
        );
        assert_eq!(input_mode, super::super::state::InputMode::Inactive);
        assert_eq!(prompt, "keep");
        assert_eq!(
            apply_pending_question(
                PendingQuestionResult::Failed("offline".to_owned()),
                &mut pending_answer,
                &mut input_mode,
                &mut prompt,
            ),
            "读取用户问题失败：offline"
        );
        assert_eq!(prompt, "keep");
    }
}

pub(super) fn apply_lease_renewal_ui(
    renewal: LeaseRenewal,
    event_feed: &mut super::recovery::EventFeed,
) -> Option<String> {
    match renewal {
        LeaseRenewal::Renewed => None,
        LeaseRenewal::Expired(error) => {
            event_feed.clear_stream();
            Some(lease_renewal_failure_message(&error))
        }
    }
}

pub(super) fn apply_lease_renewal_transition(
    renewal: LeaseRenewal,
    event_feed: &mut super::recovery::EventFeed,
    message: &mut String,
    redraw: &mut bool,
) {
    if let Some(next_message) = apply_lease_renewal_ui(renewal, event_feed) {
        *message = next_message;
        *redraw = true;
    }
}

pub(super) fn lease_renewal_failure_message(error: &str) -> String {
    format!("lease 已失效：{error}。请选择会话重新附着。")
}

pub(super) enum PendingQuestionResult {
    Pending { id: String, question: String },
    None,
    Failed(String),
}

pub(super) fn apply_pending_question(
    result: PendingQuestionResult,
    pending_answer: &mut Option<String>,
    input_mode: &mut super::state::InputMode,
    prompt: &mut String,
) -> String {
    match result {
        PendingQuestionResult::Pending { id, question } => {
            *pending_answer = Some(id);
            prompt.clear();
            *input_mode = super::state::InputMode::Answer;
            format!("用户问题：{question}；输入回答后按 Enter（空回答关闭）。")
        }
        PendingQuestionResult::None => "当前 session 没有等待用户回答的问题。".to_owned(),
        PendingQuestionResult::Failed(error) => format!("读取用户问题失败：{error}"),
    }
}

pub(super) fn pending_question(client: &DaemonClient, session_id: &str) -> PendingQuestionResult {
    match client.show_session(session_id) {
        Ok(snapshot) => match super::state::pending_input_fields(snapshot.pending_input.as_ref()) {
            Some((id, question)) => PendingQuestionResult::Pending {
                id: id.to_owned(),
                question: question.to_owned(),
            },
            None => PendingQuestionResult::None,
        },
        Err(error) => PendingQuestionResult::Failed(error.to_string()),
    }
}

pub(super) enum PendingApprovalResult {
    None,
    Pending { id: String, summary: String },
    Failed(String),
}

pub(super) fn pending_approval<B: ApprovalBackend + ?Sized>(
    backend: &B,
    session_id: &str,
) -> PendingApprovalResult {
    match backend.pending_approvals(session_id) {
        Ok(approvals) => match approvals.into_iter().next() {
            Some(approval) => PendingApprovalResult::Pending {
                id: approval.id.to_string(),
                summary: approval.summary,
            },
            None => PendingApprovalResult::None,
        },
        Err(error) => PendingApprovalResult::Failed(error),
    }
}

pub(super) fn query_approval_notice<B: ApprovalBackend + ?Sized>(
    backend: &B,
    session_id: &str,
    pending_id: &mut Option<String>,
) -> String {
    match pending_approval(backend, session_id) {
        PendingApprovalResult::None => {
            *pending_id = None;
            "当前 session 没有待处理的审批。".to_owned()
        }
        PendingApprovalResult::Pending { id, summary } => {
            *pending_id = Some(id);
            format!("审批请求：{summary}；按 y 批准，n 拒绝。")
        }
        PendingApprovalResult::Failed(error) => format!("读取审批失败：{error}"),
    }
}

pub(super) enum ResolveApprovalResult {
    Resolved { allowed: bool },
    Failed(String),
}

pub(super) fn resolve_approval_notice(result: ResolveApprovalResult) -> String {
    match result {
        ResolveApprovalResult::Resolved { allowed: true } => "审批已批准。".to_owned(),
        ResolveApprovalResult::Resolved { allowed: false } => "审批已拒绝。".to_owned(),
        ResolveApprovalResult::Failed(error) => format!("审批处理失败：{error}"),
    }
}

pub(super) fn resolve_approval<B: ApprovalBackend + ?Sized>(
    backend: &B,
    approval_id: &str,
    allowed: bool,
) -> ResolveApprovalResult {
    match backend.resolve_approval(approval_id, allowed) {
        Ok(()) => ResolveApprovalResult::Resolved { allowed },
        Err(error) => ResolveApprovalResult::Failed(error),
    }
}

pub(super) fn resolve_pending_approval<B: ApprovalBackend + ?Sized>(
    backend: &B,
    pending_id: &mut Option<String>,
    allowed: bool,
) -> Option<String> {
    let approval_id = pending_id.take()?;
    Some(resolve_approval_notice(resolve_approval(
        backend,
        &approval_id,
        allowed,
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::approval_backend::ApprovalSummary;
    use crate::daemon_ui::recovery::EventFeed;
    use std::cell::RefCell;
    use std::time::Instant;

    struct Backend {
        approvals: Vec<ApprovalSummary>,
        failure: bool,
        resolutions: RefCell<Vec<(String, bool)>>,
    }

    impl ApprovalBackend for Backend {
        fn pending_approvals(&self, _session_id: &str) -> Result<Vec<ApprovalSummary>, String> {
            if self.failure {
                Err("lookup failed".to_owned())
            } else {
                Ok(self.approvals.clone())
            }
        }

        fn resolve_approval(&self, approval_id: &str, allowed: bool) -> Result<(), String> {
            if self.failure {
                return Err("resolve failed".to_owned());
            }
            self.resolutions
                .borrow_mut()
                .push((approval_id.to_owned(), allowed));
            Ok(())
        }
    }

    #[test]
    fn pending_approval_maps_empty_first_and_failed_lookup() {
        let backend = Backend {
            approvals: Vec::new(),
            failure: false,
            resolutions: RefCell::new(Vec::new()),
        };
        assert!(matches!(
            pending_approval(&backend, "session"),
            PendingApprovalResult::None
        ));

        let backend = Backend {
            approvals: vec![ApprovalSummary {
                id: blora_types::ApprovalId::parse("apr_one").unwrap(),
                session_id: blora_types::SessionId::parse("ses_one").unwrap(),
                summary: "first".to_owned(),
                status: "pending".to_owned(),
            }],
            failure: false,
            resolutions: RefCell::new(Vec::new()),
        };
        assert!(matches!(
            pending_approval(&backend, "session"),
            PendingApprovalResult::Pending { id, summary }
                if id == "apr_one" && summary == "first"
        ));

        let backend = Backend {
            approvals: Vec::new(),
            failure: true,
            resolutions: RefCell::new(Vec::new()),
        };
        assert!(matches!(
            pending_approval(&backend, "session"),
            PendingApprovalResult::Failed(error) if error == "lookup failed"
        ));
    }

    #[test]
    fn approval_resolution_preserves_decision_and_errors() {
        let backend = Backend {
            approvals: Vec::new(),
            failure: false,
            resolutions: RefCell::new(Vec::new()),
        };
        assert!(matches!(
            resolve_approval(&backend, "apr_one", false),
            ResolveApprovalResult::Resolved { allowed: false }
        ));
        assert_eq!(
            *backend.resolutions.borrow(),
            vec![("apr_one".to_owned(), false)]
        );

        let failing = Backend {
            approvals: Vec::new(),
            failure: true,
            resolutions: RefCell::new(Vec::new()),
        };
        assert!(matches!(
            resolve_approval(&failing, "apr_one", true),
            ResolveApprovalResult::Failed(error) if error == "resolve failed"
        ));
        assert_eq!(
            resolve_approval_notice(ResolveApprovalResult::Resolved { allowed: true }),
            "审批已批准。"
        );
        assert_eq!(
            resolve_approval_notice(ResolveApprovalResult::Resolved { allowed: false }),
            "审批已拒绝。"
        );
        assert_eq!(
            resolve_approval_notice(ResolveApprovalResult::Failed("denied".to_owned())),
            "审批处理失败：denied"
        );
    }

    #[test]
    fn approval_notices_commit_pending_id_and_resolution_consumes_it() {
        let backend = Backend {
            approvals: vec![ApprovalSummary {
                id: blora_types::ApprovalId::parse("apr_one").unwrap(),
                session_id: blora_types::SessionId::parse("ses_one").unwrap(),
                summary: "write file".to_owned(),
                status: "pending".to_owned(),
            }],
            failure: false,
            resolutions: RefCell::new(Vec::new()),
        };
        let mut pending_id = Some("apr_old".to_owned());
        assert_eq!(
            query_approval_notice(&backend, "ses_one", &mut pending_id),
            "审批请求：write file；按 y 批准，n 拒绝。"
        );
        assert_eq!(pending_id.as_deref(), Some("apr_one"));
        assert_eq!(
            resolve_pending_approval(&backend, &mut pending_id, true).as_deref(),
            Some("审批已批准。")
        );
        assert!(pending_id.is_none());
        assert_eq!(
            *backend.resolutions.borrow(),
            vec![("apr_one".to_owned(), true)]
        );

        let empty = Backend {
            approvals: Vec::new(),
            failure: false,
            resolutions: RefCell::new(Vec::new()),
        };
        pending_id = Some("apr_old".to_owned());
        assert_eq!(
            query_approval_notice(&empty, "ses_one", &mut pending_id),
            "当前 session 没有待处理的审批。"
        );
        assert!(pending_id.is_none());

        let failed = Backend {
            approvals: Vec::new(),
            failure: true,
            resolutions: RefCell::new(Vec::new()),
        };
        pending_id = Some("apr_old".to_owned());
        assert_eq!(
            query_approval_notice(&failed, "ses_one", &mut pending_id),
            "读取审批失败：lookup failed"
        );
        assert_eq!(pending_id.as_deref(), Some("apr_old"));
    }

    #[test]
    fn lease_renewal_ui_clears_stream_only_when_expired() {
        let mut feed = EventFeed {
            cursor: Some(("ses_one".to_owned(), 4, Instant::now())),
            stream: None,
            lines: Vec::new(),
        };
        assert!(apply_lease_renewal_ui(LeaseRenewal::Renewed, &mut feed).is_none());
        assert!(feed.cursor.is_some());

        assert_eq!(
            apply_lease_renewal_ui(LeaseRenewal::Expired("expired".to_owned()), &mut feed)
                .as_deref(),
            Some("lease 已失效：expired。请选择会话重新附着。")
        );
        assert!(feed.cursor.is_none());
        assert!(feed.stream.is_none());
        assert_eq!(
            lease_renewal_failure_message("expired"),
            "lease 已失效：expired。请选择会话重新附着。"
        );
    }

    #[test]
    fn lease_renewal_transition_updates_notice_and_redraw_only_on_expiry() {
        let mut feed = EventFeed {
            cursor: Some(("ses_one".to_owned(), 4, Instant::now())),
            stream: None,
            lines: Vec::new(),
        };
        let mut message = "unchanged".to_owned();
        let mut redraw = false;
        apply_lease_renewal_transition(LeaseRenewal::Renewed, &mut feed, &mut message, &mut redraw);
        assert_eq!(message, "unchanged");
        assert!(!redraw);
        assert!(feed.cursor.is_some());

        apply_lease_renewal_transition(
            LeaseRenewal::Expired("expired".to_owned()),
            &mut feed,
            &mut message,
            &mut redraw,
        );
        assert_eq!(message, "lease 已失效：expired。请选择会话重新附着。");
        assert!(redraw);
        assert!(feed.cursor.is_none());
    }
}
