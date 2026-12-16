// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::{
    recovery::RecoveryState,
    sessions::{ViewerSessionRow, list_sessions_with_previews},
    view::{interrupted_run_notice, session_projection_lines},
};
use crate::daemon_client::{DaemonClient, RunReceipt, RunRequestStatus};
use ratatui::prelude::Line;

pub(super) fn query_status(
    client: &DaemonClient,
    session_id: &str,
    request_id: &str,
) -> Result<RunRequestStatus, String> {
    client
        .run_status(session_id, request_id)
        .map_err(|error| error.to_string())
}

pub(super) fn is_terminal_status(status: &str) -> bool {
    matches!(status, "succeeded" | "failed" | "cancelled" | "interrupted")
}

pub(super) fn apply_status_to_recovery(recovery: &mut RecoveryState, status: &RunRequestStatus) {
    if status.status == "interrupted" {
        recovery.restore_interrupted(
            &status.request_id,
            status.recovery_replacement_request_id.as_deref(),
        );
    }
}

pub(super) fn apply_manual_status(
    recovery: &mut RecoveryState,
    input_mode: &mut super::state::InputMode,
    prompt: &mut String,
    status: &RunRequestStatus,
) {
    apply_status_to_recovery(recovery, status);
    super::state::complete_session_input(input_mode, prompt);
}

pub(super) struct FinishedRunUpdate {
    pub(super) message: String,
    pub(super) sessions: Option<Vec<ViewerSessionRow>>,
    pub(super) transcript: Option<Vec<Line<'static>>>,
    pub(super) redraw: bool,
}

pub(super) fn apply_finished_run(
    update: FinishedRunUpdate,
    sessions: &mut Vec<ViewerSessionRow>,
    transcript: &mut Vec<Line<'static>>,
) -> String {
    if let Some(next_sessions) = update.sessions {
        *sessions = next_sessions;
    }
    if let Some(next_transcript) = update.transcript {
        *transcript = next_transcript;
    }
    update.message
}

pub(super) fn finish_run(
    client: &DaemonClient,
    recovery: &mut RecoveryState,
    request_id: String,
    status: RunRequestStatus,
    session_id: Option<&str>,
    width: usize,
) -> FinishedRunUpdate {
    let interrupted = status.status == "interrupted";
    let mut message = format!("Run {request_id}: {}", status.status);
    if interrupted {
        apply_status_to_recovery(recovery, &status);
        if let Some(notice) = session_id
            .and_then(|id| client.show_session(id).ok())
            .and_then(|snapshot| interrupted_run_notice(&snapshot).map(str::to_owned))
        {
            message = notice;
        }
    }
    let sessions = list_sessions_with_previews(client).ok();
    let transcript = session_id
        .and_then(|id| client.show_session(id).ok())
        .map(|snapshot| session_projection_lines(&snapshot, width));
    FinishedRunUpdate {
        message,
        sessions,
        transcript,
        redraw: true,
    }
}

pub(super) enum MonitorUpdate {
    None,
    Pending,
    Changed(FinishedRunUpdate),
    Failed(String),
}

pub(super) fn apply_monitor_update(
    update: MonitorUpdate,
    sessions: &mut Vec<ViewerSessionRow>,
    transcript: &mut Vec<Line<'static>>,
) -> (Option<String>, bool) {
    match update {
        MonitorUpdate::None | MonitorUpdate::Pending => (None, false),
        MonitorUpdate::Failed(error) => (Some(format!("读取 run 状态失败：{error}")), false),
        MonitorUpdate::Changed(update) => {
            let redraw = update.redraw;
            (
                Some(apply_finished_run(update, sessions, transcript)),
                redraw,
            )
        }
    }
}

pub(super) fn apply_monitor_transition(
    update: MonitorUpdate,
    sessions: &mut Vec<ViewerSessionRow>,
    transcript: &mut Vec<Line<'static>>,
    message: &mut String,
    redraw: &mut bool,
) {
    if let (Some(next_message), needs_redraw) = apply_monitor_update(update, sessions, transcript) {
        *redraw |= needs_redraw || *message != next_message;
        *message = next_message;
    }
}
use std::time::{Duration, Instant};

pub(super) struct PendingRun {
    pub(super) session_id: String,
    pub(super) request_id: String,
    checked_at: Instant,
}

#[derive(Default)]
pub(super) struct RunMonitor {
    pending: Option<PendingRun>,
}

impl RunMonitor {
    pub(super) fn update(
        &mut self,
        client: &DaemonClient,
        recovery: &mut RecoveryState,
        now: Instant,
        session_id: Option<&str>,
        width: usize,
    ) -> MonitorUpdate {
        match self.poll(client, now) {
            None => MonitorUpdate::None,
            Some(RunPoll::Pending) => MonitorUpdate::Pending,
            Some(RunPoll::Failed(error)) => MonitorUpdate::Failed(error),
            Some(RunPoll::Finished { request_id, status }) => MonitorUpdate::Changed(finish_run(
                client, recovery, request_id, status, session_id, width,
            )),
        }
    }

    pub(super) fn apply_submission(
        &mut self,
        recovery: &mut RecoveryState,
        receipt: RunReceipt,
        input_mode: &mut super::state::InputMode,
        prompt: &mut String,
        now: Instant,
    ) -> String {
        let request_id = receipt.request_id.clone();
        self.accept_submission(recovery, receipt, now);
        super::state::complete_session_input(input_mode, prompt);
        format!("Run 已受理：{request_id}")
    }

    pub(super) fn accept_submission(
        &mut self,
        recovery: &mut RecoveryState,
        receipt: RunReceipt,
        now: std::time::Instant,
    ) {
        self.start(receipt.session_id, receipt.request_id, now);
        recovery.submission_succeeded();
    }

    pub(super) fn start(&mut self, session_id: String, request_id: String, now: Instant) {
        self.pending = Some(PendingRun {
            session_id,
            request_id,
            checked_at: now,
        });
    }

    #[cfg(test)]
    pub(super) fn pending_mut(&mut self) -> Option<&mut PendingRun> {
        self.pending.as_mut()
    }

    pub(super) fn clear(&mut self) {
        self.pending = None;
    }

    pub(super) fn is_pending(&self) -> bool {
        self.pending.is_some()
    }

    pub(super) fn poll(&mut self, client: &DaemonClient, now: Instant) -> Option<RunPoll> {
        let pending = self.pending.as_mut()?;
        if !pending.poll_due(now) {
            return None;
        }
        match query_status(client, &pending.session_id, &pending.request_id) {
            Ok(status) if is_terminal_status(&status.status) => {
                let request_id = pending.request_id.clone();
                self.pending = None;
                Some(RunPoll::Finished { request_id, status })
            }
            Ok(_) => Some(RunPoll::Pending),
            Err(error) => Some(RunPoll::Failed(error.to_string())),
        }
    }
}

pub(super) enum RunPoll {
    Pending,
    Finished {
        request_id: String,
        status: RunRequestStatus,
    },
    Failed(String),
}

impl PendingRun {
    pub(super) fn poll_due(&mut self, now: Instant) -> bool {
        if now.saturating_duration_since(self.checked_at) < Duration::from_millis(250) {
            return false;
        }
        self.checked_at = now;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::{
        FinishedRunUpdate, MonitorUpdate, RunMonitor, apply_finished_run, apply_manual_status,
        apply_monitor_transition, apply_status_to_recovery, is_terminal_status,
    };
    use crate::daemon_client::RunRequestStatus;
    use crate::daemon_ui::recovery::RecoveryState;
    use ratatui::prelude::Line;
    use std::time::{Duration, Instant};

    #[test]
    fn pending_run_is_rate_limited_and_cleared() {
        let now = Instant::now();
        let mut monitor = RunMonitor::default();
        assert!(!monitor.is_pending());
        monitor.start("session".into(), "request".into(), now);
        let pending = monitor.pending_mut().unwrap();
        assert_eq!(pending.session_id, "session");
        assert_eq!(pending.request_id, "request");
        assert!(!pending.poll_due(now + Duration::from_millis(249)));
        assert!(pending.poll_due(now + Duration::from_millis(250)));
        assert!(!pending.poll_due(now + Duration::from_millis(499)));
        assert!(pending.poll_due(now + Duration::from_millis(500)));
        monitor.clear();
        assert!(!monitor.is_pending());
    }

    #[test]
    fn monitor_transition_commits_message_and_redraw_projection() {
        let mut sessions = Vec::new();
        let mut transcript = Vec::new();
        let mut message = "current".to_owned();
        let mut redraw = false;
        apply_monitor_transition(
            MonitorUpdate::Failed("offline".to_owned()),
            &mut sessions,
            &mut transcript,
            &mut message,
            &mut redraw,
        );
        assert_eq!(message, "读取 run 状态失败：offline");
        assert!(redraw);
        redraw = false;

        message = "unchanged".to_owned();
        apply_monitor_transition(
            MonitorUpdate::Pending,
            &mut sessions,
            &mut transcript,
            &mut message,
            &mut redraw,
        );
        assert_eq!(message, "unchanged");
        assert!(!redraw);
    }

    #[test]
    fn accepting_submission_starts_monitor_and_commits_recovery_success() {
        let now = Instant::now();
        let mut monitor = RunMonitor::default();
        let mut recovery = RecoveryState::default();
        recovery.restore_interrupted("req_old", Some("req_new"));
        assert!(recovery.is_required());
        monitor.accept_submission(
            &mut recovery,
            crate::daemon_client::RunReceipt {
                session_id: "ses_one".to_owned(),
                request_id: "req_new".to_owned(),
                status: "accepted".to_owned(),
                run_id: Some("run_one".to_owned()),
            },
            now,
        );
        assert!(monitor.is_pending());
        assert_eq!(monitor.pending_mut().unwrap().session_id, "ses_one");
        assert_eq!(monitor.pending_mut().unwrap().request_id, "req_new");
        assert!(!recovery.is_required());
    }

    #[test]
    fn applying_submission_commits_monitor_recovery_and_input_state_together() {
        let now = Instant::now();
        let mut monitor = RunMonitor::default();
        let mut recovery = RecoveryState::default();
        recovery.restore_interrupted("req_old", Some("req_new"));
        let mut input_mode = super::super::state::InputMode::Plain;
        let mut prompt = "continue task".to_owned();

        assert_eq!(
            monitor.apply_submission(
                &mut recovery,
                crate::daemon_client::RunReceipt {
                    session_id: "ses_one".to_owned(),
                    request_id: "req_new".to_owned(),
                    status: "accepted".to_owned(),
                    run_id: Some("run_one".to_owned()),
                },
                &mut input_mode,
                &mut prompt,
                now,
            ),
            "Run 已受理：req_new"
        );
        assert!(monitor.is_pending());
        assert!(!recovery.is_required());
        assert_eq!(input_mode, super::super::state::InputMode::Inactive);
        assert!(prompt.is_empty());
    }

    #[test]
    fn only_known_terminal_statuses_finish_a_pending_run() {
        for status in ["succeeded", "failed", "cancelled", "interrupted"] {
            assert!(is_terminal_status(status));
        }
        for status in ["queued", "running", "waiting_approval", "future_status"] {
            assert!(!is_terminal_status(status));
        }
    }

    #[test]
    fn finished_run_apply_commits_available_refreshes_and_preserves_failed_ones() {
        let mut sessions = Vec::new();
        let mut transcript = vec![Line::raw("old")];
        let message = apply_finished_run(
            FinishedRunUpdate {
                message: "Run request: succeeded".to_owned(),
                sessions: None,
                transcript: Some(vec![Line::raw("new")]),
                redraw: true,
            },
            &mut sessions,
            &mut transcript,
        );
        assert_eq!(message, "Run request: succeeded");
        assert!(sessions.is_empty());
        assert_eq!(transcript, vec![Line::raw("new")]);

        let message = apply_finished_run(
            FinishedRunUpdate {
                message: "Run request: failed".to_owned(),
                sessions: None,
                transcript: None,
                redraw: false,
            },
            &mut sessions,
            &mut transcript,
        );
        assert_eq!(message, "Run request: failed");
        assert_eq!(transcript, vec![Line::raw("new")]);
    }

    #[test]
    fn request_status_restores_only_interrupted_recovery_state() {
        let mut recovery = RecoveryState::default();
        apply_status_to_recovery(
            &mut recovery,
            &RunRequestStatus {
                session_id: "ses_one".to_owned(),
                request_id: "req_running".to_owned(),
                run_id: None,
                status: "running".to_owned(),
                recovery_replacement_request_id: None,
                recovery_guidance: None,
            },
        );
        assert!(!recovery.is_required());

        apply_status_to_recovery(
            &mut recovery,
            &RunRequestStatus {
                session_id: "ses_one".to_owned(),
                request_id: "req_interrupted".to_owned(),
                run_id: None,
                status: "interrupted".to_owned(),
                recovery_replacement_request_id: Some("req_replacement".to_owned()),
                recovery_guidance: None,
            },
        );
        assert!(recovery.is_required());
        assert!(recovery.can_submit_run());
        assert_eq!(recovery.request_id_for_submission(), "req_replacement");
    }

    #[test]
    fn manual_status_completion_restores_recovery_and_exits_check_mode() {
        let mut recovery = RecoveryState::default();
        let mut input_mode = super::super::state::InputMode::CheckRequest;
        let mut prompt = "req_interrupted".to_owned();
        apply_manual_status(
            &mut recovery,
            &mut input_mode,
            &mut prompt,
            &RunRequestStatus {
                session_id: "ses_one".to_owned(),
                request_id: "req_interrupted".to_owned(),
                run_id: None,
                status: "interrupted".to_owned(),
                recovery_replacement_request_id: None,
                recovery_guidance: None,
            },
        );
        assert!(recovery.is_required());
        assert_eq!(input_mode, super::super::state::InputMode::Inactive);
        assert!(prompt.is_empty());
    }
}
