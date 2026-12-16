use std::time::{Duration, Instant};

use crossterm::event::{Event, KeyCode};

use super::composer::{Composer, ComposerOutcome};
use super::editor::Workspace;
use super::git::GitWorkspace;
use super::input_event::{self, KeyLayers, KeyOwner};
use super::recovery::{EventFeed, RecoveryState};
use super::requests::{query_approval_notice, resolve_pending_approval};
use super::run_monitor::RunMonitor;
use super::sessions::{
    AttachmentState, ListKeyOutcome, SessionList, SessionListAction, SessionMode,
    SessionSelectionOutcome, select_session,
};
use super::state::{InputMode, SessionInputModeAction};
use super::view::DaemonViewState;
use crate::daemon_client::{ClientLease, DaemonClient};

#[derive(Debug, PartialEq, Eq)]
pub(super) enum EventOutcome {
    Continue,
    ExitRequested(KeyCode),
}

pub(super) struct Coordinator {
    message: String,
    sessions: SessionList,
    lease: Option<(String, ClientLease, Instant)>,
    pending_attach: Option<String>,
    reattach_after: Instant,
    composer: Composer,
    run_monitor: RunMonitor,
    recovery: RecoveryState,
    pending_approval: Option<String>,
    event_feed: EventFeed,
    workspace: Workspace,
    git: GitWorkspace,
    usage: super::usage_view::UsagePage,
    mode: SessionMode,
    redraw: bool,
}

impl Coordinator {
    pub(super) fn load(client: &DaemonClient) -> Result<Self, String> {
        Ok(Self::new(SessionList::load(client)?))
    }

    fn new(sessions: SessionList) -> Self {
        Self {
            sessions,
            message:
                "连接到本机 daemon。当前为精简附着界面；可浏览会话 workspace 文件和 Git 状态。"
                    .to_owned(),
            lease: None,
            pending_attach: None,
            reattach_after: Instant::now(),
            composer: Composer::default(),
            run_monitor: RunMonitor::default(),
            recovery: RecoveryState::default(),
            pending_approval: None,
            event_feed: EventFeed {
                cursor: None,
                stream: None,
                lines: Vec::new(),
            },
            workspace: Workspace::default(),
            git: GitWorkspace::default(),
            usage: Default::default(),
            mode: SessionMode::default(),
            redraw: true,
        }
    }

    pub(super) fn next_frame(&mut self) -> Option<DaemonViewState<'_>> {
        self.sessions.clamp_selection();
        if !std::mem::take(&mut self.redraw) {
            return None;
        }
        let (rows, selected) = self.sessions.visible();
        let (workspace_entries, workspace_selection) = self.workspace.listing();
        Some(DaemonViewState {
            selected,
            sessions: rows,
            lease_open: self.lease.is_some(),
            mode_picker: self.mode.picker(),
            session_mode: self.mode.current(),
            usage_view: self.usage.view(),
            git_view: self.git.view(),
            git_sync_mode: self.git.sync_mode(),
            git_commit_mode: self.git.commit_mode(),
            file_document: self.workspace.document(),
            file_browser: self.workspace.browser_open(),
            file_preview: self.workspace.preview(),
            workspace_entries,
            workspace_selection,
            transcript_lines: &self.event_feed.lines,
            search_mode: self.sessions.search_active(),
            input_mode: self.composer.mode().is_active(),
            creating_session: self.composer.mode() == InputMode::CreateSession,
            checking_request: self.composer.mode() == InputMode::CheckRequest,
            pending_answer: self.composer.has_pending_answer(),
            steer_mode: self.composer.mode() == InputMode::Steer,
            search_query: self.sessions.search_query(),
            prompt: self.composer.prompt(),
            message: &self.message,
        })
    }

    pub(super) fn tick(&mut self, client: &DaemonClient, now: Instant, width: usize) {
        super::runtime::tick(
            client,
            &mut self.lease,
            &mut self.pending_attach,
            &mut self.reattach_after,
            &mut self.event_feed,
            &mut self.run_monitor,
            &mut self.recovery,
            &mut self.sessions,
            &mut self.message,
            &mut self.redraw,
            now,
            width,
        );
    }

    pub(super) fn poll_delay(&self) -> Duration {
        if self.redraw {
            Duration::ZERO
        } else {
            Duration::from_millis(100)
        }
    }

    pub(super) fn exit_context(
        &mut self,
    ) -> (&mut Option<(String, ClientLease, Instant)>, &mut String) {
        (&mut self.lease, &mut self.message)
    }

    pub(super) fn leave(self, client: &DaemonClient) {
        if let Some((session_id, active, _)) = self.lease {
            let _ = client.leave(&session_id, &active.client_id);
        }
    }

    pub(super) fn handle_event(
        &mut self,
        client: &DaemonClient,
        event: Event,
        width: impl FnOnce() -> usize,
    ) -> EventOutcome {
        self.redraw = true;
        let Self {
            message,
            sessions,
            lease,
            composer,
            run_monitor,
            recovery,
            pending_approval,
            event_feed,
            workspace,
            git,
            usage,
            mode,
            ..
        } = self;
        let key = match input_event::route(event, workspace.document().is_some()) {
            input_event::InputEvent::Paste(text) => {
                if let Some(notice) = workspace.paste(&text) {
                    *message = notice.to_owned();
                }
                return EventOutcome::Continue;
            }
            input_event::InputEvent::Key(key) => key,
            input_event::InputEvent::Ignore => return EventOutcome::Continue,
        };
        let layers = KeyLayers {
            mode_picker: mode.picker().is_some(),
            usage: usage.view().is_some(),
            recovery_checklist: recovery.checklist_is_pending(),
            editor: workspace.document().is_some(),
            git: git.view().is_some(),
            workspace: workspace.browser_open(),
            session_search: sessions.search_active(),
            composer: composer.mode().is_active(),
        };
        let leased_session = lease.as_ref().map(|(session_id, _, _)| session_id.as_str());
        match layers.owner() {
            KeyOwner::ModePicker => {
                if let Some(notice) =
                    mode.handle_key(client, leased_session, key.code, width, event_feed)
                {
                    *message = notice;
                }
            }
            KeyOwner::Usage => {
                if let Some(notice) = usage.handle_key(client, key.code, Instant::now()) {
                    *message = notice;
                }
            }
            KeyOwner::RecoveryChecklist => {
                let lease_credentials = lease.as_ref().map(|(session_id, active, _)| {
                    (session_id.as_str(), active.client_id.as_str())
                });
                *message = recovery.handle_checklist_key(key.code, client, lease_credentials);
                return EventOutcome::Continue;
            }
            KeyOwner::Editor => {
                if let Some(notice) = workspace.editor_key(client, leased_session, key) {
                    *message = notice;
                }
            }
            KeyOwner::Git => {
                if let Some(notice) = composer.git_key(git, client, leased_session, key.code) {
                    *message = notice;
                }
            }
            KeyOwner::Workspace => {
                workspace.browser_key(client, leased_session, key.code, message);
            }
            KeyOwner::SessionSearch => {
                if let Some(next_message) = sessions.search_key(client, key.code) {
                    *message = next_message;
                }
                return EventOutcome::Continue;
            }
            KeyOwner::Composer => match composer.handle_key(
                client,
                leased_session,
                key.code,
                git,
                recovery,
                run_monitor,
            ) {
                ComposerOutcome::Unchanged => {}
                ComposerOutcome::Notice(notice) => *message = notice,
                ComposerOutcome::CreateSession => {
                    *message = composer.create_session(client, sessions);
                }
            },
            KeyOwner::SessionList => {
                let action = match sessions.handle_key(
                    client,
                    key.code,
                    lease.is_some(),
                    recovery.is_required(),
                    pending_approval.is_some(),
                    run_monitor.is_pending(),
                ) {
                    ListKeyOutcome::Handled(notice) => {
                        if let Some(notice) = notice {
                            *message = notice;
                        }
                        return EventOutcome::Continue;
                    }
                    ListKeyOutcome::Dispatch(action) => action,
                };
                match action {
                    SessionListAction::Exit(key) => return EventOutcome::ExitRequested(key),
                    SessionListAction::Create => {
                        composer.begin(InputMode::CreateSession);
                    }
                    SessionListAction::Refresh => {
                        usage.expire_cache(Instant::now());
                        *message = sessions.refresh(client);
                    }
                    SessionListAction::Attach(session_id) => {
                        let mut attachment = AttachmentState {
                            mode,
                            workspace,
                            git,
                            event_feed,
                            composer,
                            pending_approval,
                            pending_request: run_monitor,
                        };
                        let width = width();
                        match select_session(
                            client,
                            &session_id,
                            lease,
                            width,
                            &mut attachment,
                            recovery,
                        ) {
                            SessionSelectionOutcome::Refreshed(notice)
                            | SessionSelectionOutcome::RefreshFailed(notice)
                            | SessionSelectionOutcome::SwitchRejected(notice)
                            | SessionSelectionOutcome::Attached(notice) => *message = notice,
                        }
                    }
                    SessionListAction::ModePicker => {
                        *message = mode.open(client, leased_session);
                    }
                    SessionListAction::Usage => {
                        *message = usage.open(client, Instant::now());
                    }
                    SessionListAction::Git => {
                        if let Some(session_id) = leased_session {
                            *message = git.open(client, session_id);
                        }
                    }
                    SessionListAction::Workspace => {
                        if let Some(session_id) = leased_session {
                            *message = workspace.open(client, session_id);
                        }
                    }
                    SessionListAction::CheckRequest => {
                        composer.begin(InputMode::CheckRequest);
                    }
                    SessionListAction::RecoveryChecklist => {
                        *message = recovery.begin_checklist_notice();
                    }
                    SessionListAction::ReviewHistory => {
                        if let Some((session_id, _, _)) = lease.as_ref() {
                            *message =
                                event_feed.review_history_action(client, session_id, recovery);
                        }
                    }
                    SessionListAction::QueryApproval => {
                        if let Some((session_id, _, _)) = lease.as_ref() {
                            *message = query_approval_notice(client, session_id, pending_approval);
                        }
                    }
                    SessionListAction::ResolveApproval(approved) => {
                        if let Some(notice) =
                            resolve_pending_approval(client, pending_approval, approved)
                        {
                            *message = notice;
                        }
                    }
                    SessionListAction::AnswerQuestion => {
                        if let Some(session_id) = leased_session {
                            *message = composer.answer(client, session_id);
                        }
                    }
                    SessionListAction::Steer => {
                        composer.begin_run_input(SessionInputModeAction::Steer);
                    }
                    SessionListAction::Run => {
                        composer.begin_run_input(SessionInputModeAction::Run);
                    }
                    SessionListAction::Select(_)
                    | SessionListAction::Consume
                    | SessionListAction::Fork(_)
                    | SessionListAction::Resume(_)
                    | SessionListAction::Search
                    | SessionListAction::NextSearchPage
                    | SessionListAction::Ignore => {
                        unreachable!("list actions are handled by SessionList")
                    }
                }
            }
        }

        EventOutcome::Continue
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_requests_are_consumed_and_project_the_current_composer() {
        let mut coordinator = Coordinator::new(SessionList::new(Vec::new()));
        assert_eq!(coordinator.poll_delay(), Duration::ZERO);
        let first = coordinator.next_frame().unwrap();
        assert!(!first.input_mode);
        assert!(coordinator.next_frame().is_none());
        assert_eq!(coordinator.poll_delay(), Duration::from_millis(100));

        coordinator.composer.begin(InputMode::CreateSession);
        coordinator.redraw = true;
        let updated = coordinator.next_frame().unwrap();
        assert!(updated.input_mode);
        assert!(updated.creating_session);
        assert!(coordinator.next_frame().is_none());
    }
}
