use std::time::Instant;

use crossterm::event::KeyCode;

use super::git::GitWorkspace;
use super::recovery::RecoveryState;
use super::requests::{self, InputSubmission};
use super::run_monitor::RunMonitor;
use super::sessions::SessionList;
use super::state::{
    InputAction, InputMode, SessionInputModeAction, apply_session_input_mode_action,
    route_input_key,
};
use crate::daemon_client::DaemonClient;

pub(super) struct Composer {
    mode: InputMode,
    prompt: String,
    pending_answer: Option<String>,
}

pub(super) enum ComposerOutcome {
    Unchanged,
    Notice(String),
    CreateSession,
}

impl Default for Composer {
    fn default() -> Self {
        Self {
            mode: InputMode::Inactive,
            prompt: String::new(),
            pending_answer: None,
        }
    }
}

impl Composer {
    pub(super) fn mode(&self) -> InputMode {
        self.mode
    }
    pub(super) fn prompt(&self) -> &str {
        &self.prompt
    }
    pub(super) fn has_pending_answer(&self) -> bool {
        self.pending_answer.is_some()
    }

    pub(super) fn clear_pending_answer(&mut self) {
        self.pending_answer = None;
    }

    pub(super) fn begin(&mut self, mode: InputMode) {
        self.mode = mode;
        self.prompt.clear();
    }

    pub(super) fn begin_run_input(&mut self, action: SessionInputModeAction) {
        apply_session_input_mode_action(
            action,
            &mut self.mode,
            &mut self.pending_answer,
            &mut self.prompt,
        );
    }

    pub(super) fn answer(&mut self, client: &DaemonClient, session_id: &str) -> String {
        self.apply_question(requests::pending_question(client, session_id))
    }

    pub(super) fn apply_question(&mut self, result: requests::PendingQuestionResult) -> String {
        requests::apply_pending_question(
            result,
            &mut self.pending_answer,
            &mut self.mode,
            &mut self.prompt,
        )
    }

    pub(super) fn git_key(
        &mut self,
        git: &mut GitWorkspace,
        client: &DaemonClient,
        session_id: Option<&str>,
        key: KeyCode,
    ) -> Option<String> {
        git.handle_key(client, session_id, key, &mut self.mode, &mut self.prompt)
    }

    pub(super) fn create_session(
        &mut self,
        client: &DaemonClient,
        sessions: &mut SessionList,
    ) -> String {
        sessions.create_from_input(client, &mut self.mode, &mut self.prompt)
    }

    pub(super) fn handle_key(
        &mut self,
        client: &DaemonClient,
        session_id: Option<&str>,
        key: KeyCode,
        git: &mut GitWorkspace,
        recovery: &mut RecoveryState,
        run_monitor: &mut RunMonitor,
    ) -> ComposerOutcome {
        let notice = match route_input_key(
            self.mode,
            key,
            git.commit_mode(),
            session_id.is_some(),
            &mut self.mode,
            &mut self.prompt,
        ) {
            InputAction::Cancel => {
                git.cancel_input(&mut self.mode, &mut self.prompt, &mut self.pending_answer);
                "已取消输入。".to_owned()
            }
            InputAction::SubmitGitCommitMessage => {
                git.submit_message(&mut self.mode, &mut self.prompt)
            }
            InputAction::SubmitSessionTitle => return ComposerOutcome::CreateSession,
            InputAction::SubmitAnswer
            | InputAction::SubmitSteer
            | InputAction::CheckRequest
            | InputAction::SubmitRun => {
                let session_id = session_id.expect("lease checked by input owner");
                let request_id = recovery.request_id_for_submission();
                let result = requests::submit_input(
                    client,
                    InputSubmission {
                        session_id,
                        pending_answer: self.pending_answer.as_deref(),
                        input_mode: self.mode,
                        prompt: &self.prompt,
                        can_submit_run: recovery.can_submit_run(),
                        request_id: &request_id,
                    },
                );
                requests::apply_input_submission(
                    result,
                    &mut self.pending_answer,
                    &mut self.mode,
                    &mut self.prompt,
                    recovery,
                    run_monitor,
                    Instant::now(),
                )
            }
            InputAction::RejectWithoutLease => "未附着 session，不能提交操作。".to_owned(),
            InputAction::Backspace | InputAction::Insert(_) | InputAction::Ignore => {
                return ComposerOutcome::Unchanged;
            }
        };
        ComposerOutcome::Notice(notice)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn switching_from_answer_to_run_clears_the_answer_target_and_draft() {
        let mut composer = Composer::default();
        composer.apply_question(requests::PendingQuestionResult::Pending {
            id: "question".to_owned(),
            question: "Continue?".to_owned(),
        });
        composer.prompt.push_str("draft answer");

        composer.begin_run_input(SessionInputModeAction::Run);

        assert!(!composer.has_pending_answer());
        assert!(composer.prompt().is_empty());
        assert_eq!(composer.mode(), InputMode::Plain);
    }
}
