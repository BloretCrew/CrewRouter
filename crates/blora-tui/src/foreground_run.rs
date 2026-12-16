use crate::{conversation, provider_dialog, run_policy, run_result, slash_outcome};
use blora_policy::PermissionMode;
use blora_runtime::{CancelToken, Runtime};
use blora_types::{HarnessKind, Result, RunId, SessionId};
use std::thread;

#[derive(Default)]
pub(super) struct ForegroundRun<'scope> {
    retry: Option<(SessionId, blora_runtime::RunOptions)>,
    job: Option<thread::ScopedJoinHandle<'scope, Result<RunId>>>,
}

pub(super) enum SubmitSource {
    Keyboard,
    FollowUp,
    Mouse,
}

pub(super) enum PendingSubmit {
    Input(SubmitSource),
    SlashCommand(String),
}

impl PendingSubmit {
    pub(super) fn into_parts(self) -> (SubmitSource, Option<String>) {
        match self {
            Self::Input(source) => (source, None),
            Self::SlashCommand(command) => (SubmitSource::Mouse, Some(command)),
        }
    }
}

pub(super) struct RunTarget<'a> {
    pub session: Option<&'a SessionId>,
    pub harness: HarnessKind,
    pub permission: PermissionMode,
    pub model: &'a str,
    pub provider: &'a str,
    pub passport_token: Option<&'a str>,
}

pub(super) struct Draft<'a> {
    pub input: &'a mut String,
    pub history: &'a mut conversation::InputHistory,
    pub paste_preview: &'a mut Option<String>,
}

pub(super) enum SubmitOutcome {
    Started,
    Status(String),
    Ignored,
}

pub(super) enum SubmitCommit {
    ContinueEvent,
    ResumeLoop,
}

pub(super) fn commit_submit_outcome(
    outcome: SubmitOutcome,
    status: &mut String,
    notice: &mut Option<String>,
) -> SubmitCommit {
    match outcome {
        SubmitOutcome::Started => {
            *notice = None;
            *status = "running…".to_owned();
            SubmitCommit::ContinueEvent
        }
        SubmitOutcome::Status(message) => {
            *status = message;
            SubmitCommit::ResumeLoop
        }
        SubmitOutcome::Ignored => SubmitCommit::ResumeLoop,
    }
}

impl<'scope> ForegroundRun<'scope> {
    pub(super) fn running(&self) -> bool {
        self.job.is_some()
    }

    pub(super) fn finish(&mut self, cancel: &mut CancelToken, status: &mut String) -> bool {
        let stopped = cancel.is_cancelled();
        let finished = run_result::finish_into(&mut self.job, cancel, status);
        if finished && (stopped || status != "done") {
            self.retry = None;
        }
        finished
    }

    pub(super) fn recheck(
        &mut self,
        scope: &'scope thread::Scope<'scope, '_>,
        runtime: &'scope Runtime,
        cancel: &CancelToken,
        status: &mut String,
    ) {
        if self.running() {
            return;
        }
        let Some((session, options)) = self.retry.take() else {
            return;
        };
        if runtime
            .last_paused_run(&session)
            .is_ok_and(|run| run.is_some())
            || runtime.inbox_paused(&session).unwrap_or(true)
            || !runtime
                .pending_inputs(&session)
                .is_ok_and(|items| items.iter().any(|i| i.status == "pending"))
        {
            return;
        }
        self.retry = Some((session.clone(), options.clone()));
        let cancel = cancel.clone();
        self.job = Some(scope.spawn(move || {
            runtime.run_pending_inputs(&session, &cancel, &options)?;
            runtime
                .show_session(&session)?
                .runs
                .last()
                .map(|run| run.id.clone())
                .ok_or_else(|| blora_types::BloraError::Other("队列为空".into()))
        }));
        *status = "正在处理排队消息".into();
    }

    pub(super) fn wake(&mut self, session: &SessionId, options: blora_runtime::RunOptions) {
        self.retry = Some((session.clone(), options));
    }

    pub(super) fn submit(
        &mut self,
        scope: &'scope thread::Scope<'scope, '_>,
        runtime: &'scope Runtime,
        cancel: &CancelToken,
        target: RunTarget<'_>,
        draft: Draft<'_>,
        source: SubmitSource,
    ) -> SubmitOutcome {
        use conversation::MainInputSubmitAction;

        let Some(session) = target.session else {
            return SubmitOutcome::Ignored;
        };
        match conversation::main_input_submit_action(
            draft.input,
            true,
            self.running(),
            target.harness == HarnessKind::Blora
                && provider_dialog::passport_login_required(target.provider, target.passport_token),
        ) {
            MainInputSubmitAction::QueueSteer => {
                if cancel.is_cancelled()
                    || self
                        .retry
                        .as_ref()
                        .is_some_and(|(owner, _)| owner != session)
                {
                    return SubmitOutcome::Status("运行正在停止或属于其他会话，已保留草稿".into());
                }
                let follow = matches!(source, SubmitSource::FollowUp);
                let mode = if follow { "follow_up" } else { "steer" };
                SubmitOutcome::Status(
                    match runtime.submit_input(session, mode, draft.input, vec![], "") {
                        Ok(item) => {
                            draft.input.clear();
                            *draft.paste_preview = None;
                            if follow {
                                format!("已排队 #{} · /queue 查看", item.id)
                            } else {
                                slash_outcome::steer_queued(target.harness)
                            }
                        }
                        Err(error) => error.to_string(),
                    },
                )
            }
            MainInputSubmitAction::RequireLogin => {
                SubmitOutcome::Status("PassPort 未登录或令牌已过期，请执行 /login".to_owned())
            }
            MainInputSubmitAction::StartRun => {
                let prompt = conversation::prepare_main_input_run(
                    draft.input,
                    draft.history,
                    draft.paste_preview,
                    !matches!(source, SubmitSource::Mouse),
                );
                let options = run_policy::tui_run_options(
                    target.permission,
                    target.model,
                    target.provider,
                    target.passport_token.map(str::to_owned),
                );
                self.wake(session, options.clone());
                let cancel = cancel.clone();
                let session = session.clone();
                self.job =
                    Some(scope.spawn(move || {
                        runtime.run_foreground(&session, &prompt, &cancel, &options)
                    }));
                SubmitOutcome::Started
            }
            MainInputSubmitAction::Ignore | MainInputSubmitAction::MissingSession => {
                SubmitOutcome::Ignored
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_submit_normalizes_input_and_selected_command_sources() {
        assert!(matches!(
            PendingSubmit::Input(SubmitSource::Keyboard).into_parts(),
            (SubmitSource::Keyboard, None)
        ));
        assert!(matches!(
            PendingSubmit::Input(SubmitSource::Mouse).into_parts(),
            (SubmitSource::Mouse, None)
        ));
        assert!(matches!(
            PendingSubmit::SlashCommand("/quit".to_owned()).into_parts(),
            (SubmitSource::Mouse, Some(command)) if command == "/quit"
        ));
    }

    #[test]
    fn submit_result_commit_owns_status_notice_and_loop_transition() {
        let mut status = String::new();
        let mut notice = Some("old".to_owned());
        assert!(matches!(
            commit_submit_outcome(SubmitOutcome::Started, &mut status, &mut notice),
            SubmitCommit::ContinueEvent
        ));
        assert_eq!(status, "running…");
        assert_eq!(notice, None);
        assert!(matches!(
            commit_submit_outcome(
                SubmitOutcome::Status("blocked".to_owned()),
                &mut status,
                &mut notice
            ),
            SubmitCommit::ResumeLoop
        ));
        assert_eq!(status, "blocked");
        assert!(matches!(
            commit_submit_outcome(SubmitOutcome::Ignored, &mut status, &mut notice),
            SubmitCommit::ResumeLoop
        ));
    }

    #[test]
    fn submit_preserves_a_login_blocked_draft() {
        let runtime = Runtime::new(blora_storage::SqliteStore::open_in_memory().unwrap());
        let session = SessionId::generate();
        let mut input = "draft".to_owned();
        let mut history = conversation::InputHistory::default();
        let mut preview = Some("pasted".to_owned());
        thread::scope(|scope| {
            let mut run = ForegroundRun::default();
            let outcome = run.submit(
                scope,
                &runtime,
                &CancelToken::new(),
                RunTarget {
                    session: Some(&session),
                    harness: HarnessKind::Blora,
                    permission: PermissionMode::Ask,
                    model: "",
                    provider: "",
                    passport_token: None,
                },
                Draft {
                    input: &mut input,
                    history: &mut history,
                    paste_preview: &mut preview,
                },
                SubmitSource::Keyboard,
            );
            assert!(matches!(outcome, SubmitOutcome::Status(_)));
            assert!(!run.running());
        });
        assert_eq!(input, "draft");
        assert!(history.is_empty());
        assert_eq!(preview.as_deref(), Some("pasted"));
    }

    #[test]
    fn finish_reports_foreground_completion_for_redraws() {
        thread::scope(|scope| {
            let (sender, receiver) = std::sync::mpsc::channel();
            let mut run = ForegroundRun {
                retry: None,
                job: Some(scope.spawn(move || {
                    let _ = receiver.recv();
                    Ok(RunId::generate())
                })),
            };
            let mut cancel = CancelToken::new();
            let mut status = "running…".to_owned();
            assert!(!run.finish(&mut cancel, &mut status));
            assert!(run.running());
            sender.send(()).unwrap();
            while run.job.as_ref().is_some_and(|job| !job.is_finished()) {
                thread::yield_now();
            }
            assert!(run.finish(&mut cancel, &mut status));
            assert_eq!(status, "done");
            assert!(!run.running());
            assert!(!run.finish(&mut cancel, &mut status));
        });
    }

    #[test]
    fn keyboard_submission_remembers_history_but_mouse_submission_does_not() {
        let config = blora_runtime::RuntimeConfig {
            provider: blora_runtime::ProviderSource::Explicit(std::sync::Arc::new(
                blora_model_test::ScriptedProvider::new(),
            )),
            ..blora_runtime::RuntimeConfig::legacy()
        };
        let runtime = Runtime::with_config(
            blora_storage::SqliteStore::open_in_memory().unwrap(),
            config,
        );
        let workspace = tempfile::tempdir().unwrap();
        for source in [SubmitSource::Keyboard, SubmitSource::Mouse] {
            let remembers = matches!(source, SubmitSource::Keyboard);
            let session =
                crate::create_session(&runtime, workspace.path(), blora_types::Mode::Code, None)
                    .unwrap();
            let mut input = "draft".to_owned();
            let mut history = conversation::InputHistory::default();
            let mut preview = Some("pasted".to_owned());
            let mut cancel = CancelToken::new();
            thread::scope(|scope| {
                let mut run = ForegroundRun::default();
                assert!(matches!(
                    run.submit(
                        scope,
                        &runtime,
                        &cancel,
                        RunTarget {
                            session: Some(&session),
                            harness: HarnessKind::Blora,
                            permission: PermissionMode::Ask,
                            model: "",
                            provider: "scripted",
                            passport_token: None,
                        },
                        Draft {
                            input: &mut input,
                            history: &mut history,
                            paste_preview: &mut preview,
                        },
                        source,
                    ),
                    SubmitOutcome::Started
                ));
                assert!(run.running());
                let mut status = String::new();
                while run.running() {
                    run.finish(&mut cancel, &mut status);
                    thread::yield_now();
                }
                assert_eq!(status, "done");
            });
            assert!(input.is_empty());
            assert!(preview.is_none());
            assert_eq!(!history.is_empty(), remembers);
        }
    }
}
