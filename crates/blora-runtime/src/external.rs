// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

mod context;
mod event_stream;
mod events;
mod foreground;
mod runner;

use blora_events::{HarnessChanged, KnownPayload};
use blora_types::{BloraError, HarnessKind, Result, SessionId};

use crate::Runtime;

impl Runtime {
    /// Persist the foreground kernel. Native background and Web runs are unaffected.
    pub fn set_session_harness(&self, session_id: &SessionId, harness: HarnessKind) -> Result<()> {
        let active = self
            .foreground_sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if active.contains(session_id) {
            return Err(BloraError::Other("运行期间不能切换执行内核".to_owned()));
        }
        let projection = self.show_session(session_id)?;
        if projection.runs.iter().any(|run| !run.status.is_terminal()) {
            return Err(BloraError::Other("运行期间不能切换执行内核".to_owned()));
        }
        if projection.harness == harness {
            return Ok(());
        }
        if harness != HarnessKind::Blora && blora_harness::detect(harness).is_none() {
            return Err(BloraError::Other(format!(
                "{} 未安装",
                harness.display_name()
            )));
        }
        self.emit(
            session_id,
            None,
            None,
            KnownPayload::HarnessChanged(HarnessChanged { harness }),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::context::context_prompt;
    use super::events::collect_warning;
    use super::{HarnessChanged, HarnessKind, KnownPayload, Runtime};
    use crate::RunOptions;
    use blora_events::{
        ExternalSessionBound, ModelRequested, RunCreated, RunStarted, ToolCompleted, ToolRequested,
        ToolStarted, UserInput,
    };
    use blora_storage::{CreateSession, SqliteStore};
    use blora_types::{BloraError, CancelToken, Mode, RunId, SessionId, TurnId};
    use std::collections::HashSet;

    fn session(runtime: &Runtime, cwd: &str) -> SessionId {
        runtime
            .create_session(CreateSession {
                title: None,
                workspace_path: cwd.into(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap()
    }

    #[test]
    fn external_history_restores_reference_metadata_without_exposing_it_in_projection() {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        let id = session(&runtime, ".");
        let source = session(&runtime, ".");
        runtime
            .emit(
                &source,
                None,
                None,
                KnownPayload::UserInput(UserInput {
                    text: "external-replay-reference".to_owned(),
                    ..Default::default()
                }),
            )
            .unwrap();
        let prompt = format!("compare @{{{source}}}");
        let references = runtime
            .session_reference_context(&id, &prompt)
            .unwrap()
            .unwrap();
        let mut event = blora_events::NewEvent::new(
            id.clone(),
            KnownPayload::UserInput(UserInput {
                text: prompt.clone(),
                ..Default::default()
            }),
        );
        event
            .metadata
            .insert("session_reference_context".to_owned(), references);
        runtime.store.append(event).unwrap();
        let events = runtime.events(&id).unwrap();
        let received = context_prompt(&events, 0, "next");
        assert!(received.contains("external-replay-reference"));
        assert_eq!(received.matches("[Session references:").count(), 1);
        assert!(
            runtime
                .replay_session(&id)
                .unwrap()
                .transcript
                .iter()
                .any(|item| matches!(item,
                    blora_session::TranscriptItem::User { text, .. } if text == &prompt
                ))
        );
    }

    #[test]
    fn harness_replay_context_and_fork_isolation() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        let id = session(&runtime, dir.path().to_str().unwrap());
        assert_eq!(
            runtime.show_session(&id).unwrap().harness,
            HarnessKind::Blora
        );
        runtime
            .emit(
                &id,
                None,
                None,
                KnownPayload::HarnessChanged(HarnessChanged {
                    harness: HarnessKind::Codex,
                }),
            )
            .unwrap();
        runtime
            .emit(
                &id,
                None,
                None,
                KnownPayload::ExternalSessionBound(ExternalSessionBound {
                    harness: HarnessKind::Codex,
                    external_session_id: "thread-1".into(),
                    cwd: dir.path().to_str().unwrap().into(),
                    synced_sequence: 1,
                }),
            )
            .unwrap();
        let mut future = runtime.events(&id).unwrap().last().unwrap().clone();
        future.sequence += 1;
        future.event_type = "future.unknown".into();
        future.payload = serde_json::json!({});
        let mut projection = runtime.replay_session(&id).unwrap();
        projection.apply(&future).unwrap();
        assert_eq!(projection.harness, HarnessKind::Codex);
        assert_eq!(projection.external_sessions.len(), 1);
        let fork = runtime.fork_session(&id).unwrap();
        assert!(
            runtime
                .show_session(&fork)
                .unwrap()
                .external_sessions
                .is_empty()
        );
        runtime
            .emit(
                &id,
                None,
                None,
                KnownPayload::SessionCwdChanged(blora_events::SessionCwdChanged {
                    cwd: "child".into(),
                }),
            )
            .unwrap();
        assert!(
            runtime
                .show_session(&id)
                .unwrap()
                .external_sessions
                .is_empty()
        );
    }

    #[test]
    fn external_model_does_not_overwrite_native_routing() {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        let id = session(&runtime, "/tmp");
        runtime
            .set_session_routing(&id, "scripted", "native-model")
            .unwrap();
        runtime
            .emit(
                &id,
                None,
                None,
                KnownPayload::ModelRequested(ModelRequested {
                    provider: "codex".into(),
                    model: "external-model".into(),
                }),
            )
            .unwrap();
        let projection = runtime.show_session(&id).unwrap();
        assert_eq!(projection.model.as_deref(), Some("native-model"));
        assert_eq!(projection.provider.as_deref(), Some("scripted"));
        assert_eq!(projection.external_model.as_deref(), Some("external-model"));
    }

    #[test]
    fn context_cursor_only_sends_missing_history() {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        let id = session(&runtime, "/tmp");
        crate::test_support::run_text(&runtime, &id, "old-user", &["old reply"]).unwrap();
        let cursor = runtime.show_session(&id).unwrap().last_sequence;
        let all = context_prompt(&runtime.events(&id).unwrap(), 0, "new-user");
        assert!(all.contains("old-user"));
        assert_eq!(all.matches("new-user").count(), 1);
        assert_eq!(
            context_prompt(&runtime.events(&id).unwrap(), cursor, "new-user"),
            "new-user"
        );
    }

    #[test]
    fn foreground_native_and_external_imagine_boundary() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        crate::test_support::install(
            &runtime,
            std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
        );
        let id = session(&runtime, dir.path().to_str().unwrap());
        runtime
            .run_foreground(
                &id,
                "hello",
                &CancelToken::new(),
                &RunOptions {
                    ..Default::default()
                },
            )
            .unwrap();
        runtime.set_session_mode(&id, Mode::Imagine).unwrap();
        runtime
            .emit(
                &id,
                None,
                None,
                KnownPayload::HarnessChanged(HarnessChanged {
                    harness: HarnessKind::Codex,
                }),
            )
            .unwrap();
        assert!(
            runtime
                .run_foreground(&id, "picture", &CancelToken::new(), &RunOptions::default())
                .unwrap_err()
                .to_string()
                .contains("Imagine")
        );
        assert!(runtime.foreground_sessions.lock().unwrap().is_empty());
    }
    #[cfg(unix)]
    #[test]
    fn fake_cli_lifecycle_resume_queue_failure_and_cancel() {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(root) = std::env::var("BLORA_RUNTIME_FAKE_ROOT") {
            let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
            let id = session(&runtime, &root);
            runtime
                .set_session_harness(&id, HarnessKind::Codex)
                .unwrap();
            let options = RunOptions {
                provider: "invalid-native-provider".into(),
                model: "do-not-send".into(),
                permission: Some(crate::PermissionMode::Ask),
                ..Default::default()
            };
            runtime.queue_steer(&id, "queued-message").unwrap();
            runtime
                .run_foreground(&id, "first-message", &CancelToken::new(), &options)
                .unwrap();
            let projection = runtime.replay_session(&id).unwrap();
            assert_eq!(projection.runs.len(), 2);
            assert_eq!(
                projection.external_sessions[0].external_session_id,
                "thread-1"
            );
            assert_eq!(projection.input_tokens, 20);
            assert_eq!(projection.output_tokens, 8);
            assert!(projection.transcript.iter().any(|item| matches!(item, blora_session::TranscriptItem::Tool { call_id: Some(call), status, .. } if call == "tool-1" && status == "completed")));
            assert_eq!(
                projection.session.unwrap().title.as_deref(),
                Some("first-message")
            );
            let invocations = std::fs::read_to_string(format!("{root}/invocations")).unwrap();
            assert!(invocations.contains("resume"));
            assert!(!invocations.contains("do-not-send"));
            assert_eq!(invocations.matches("first-message").count(), 1);
            let source = session(&runtime, &root);
            runtime
                .emit(
                    &source,
                    None,
                    None,
                    KnownPayload::UserInput(UserInput {
                        text: "external-reference-content".to_owned(),
                        ..Default::default()
                    }),
                )
                .unwrap();
            let mention = format!("compare @{{{source}}}");
            runtime.queue_steer(&id, &mention).unwrap();
            runtime
                .run_foreground(&id, "before-reference", &CancelToken::new(), &options)
                .unwrap();
            let invocations = std::fs::read_to_string(format!("{root}/invocations")).unwrap();
            assert_eq!(invocations.matches("external-reference-content").count(), 1);
            assert_eq!(invocations.matches("[Session references:").count(), 1);
            let stored = runtime
                .events(&id)
                .unwrap()
                .into_iter()
                .rev()
                .find(|event| event.event_type == "user.input")
                .unwrap();
            let text = stored.payload["text"].as_str().unwrap();
            assert_eq!(text, mention);
            assert!(!text.contains("[Session references:"));
            assert!(
                stored.metadata["session_reference_context"]
                    .to_string()
                    .contains("external-reference-content")
            );
            runtime
                .set_session_harness(&id, HarnessKind::Blora)
                .unwrap();
            crate::test_support::run_text(&runtime, &id, "native-extra", &["extra reply"]).unwrap();
            runtime
                .set_session_harness(&id, HarnessKind::Codex)
                .unwrap();
            runtime
                .run_foreground(&id, "back-to-codex", &CancelToken::new(), &options)
                .unwrap();
            let invocations = std::fs::read_to_string(format!("{root}/invocations")).unwrap();
            assert_eq!(invocations.matches("first-message").count(), 1);
            assert_eq!(invocations.matches("native-extra").count(), 1);
            assert!(
                runtime
                    .run_foreground(&id, "trigger-failure", &CancelToken::new(), &options)
                    .is_err()
            );
            let projection = runtime.replay_session(&id).unwrap();
            assert_eq!(
                projection.runs.last().unwrap().status,
                blora_types::RunStatus::Failed
            );
            assert!(projection.external_sessions.is_empty());
            // Failed context is synced into a fresh external session on retry.
            std::fs::write(format!("{root}/recover"), "").unwrap();
            runtime
                .run_foreground(&id, "retry-message", &CancelToken::new(), &options)
                .unwrap();
            let unsupported = RunOptions {
                permission: Some(crate::PermissionMode::AutoEdit),
                ..Default::default()
            };
            let before = std::fs::read_to_string(format!("{root}/invocations")).unwrap();
            assert!(
                runtime
                    .run_foreground(&id, "unsupported", &CancelToken::new(), &unsupported)
                    .unwrap_err()
                    .to_string()
                    .contains("unsupported")
            );
            assert_eq!(
                before,
                std::fs::read_to_string(format!("{root}/invocations")).unwrap()
            );
            let cancel = CancelToken::new();
            let other = cancel.clone();
            let thread = std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(150));
                other.cancel();
            });
            assert!(matches!(
                runtime.run_foreground(&id, "trigger-sleep", &cancel, &options),
                Err(BloraError::Cancelled)
            ));
            thread.join().unwrap();
            assert_eq!(
                runtime
                    .replay_session(&id)
                    .unwrap()
                    .runs
                    .last()
                    .unwrap()
                    .status,
                blora_types::RunStatus::Cancelled
            );
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let fake = dir.path().join("codex");
        std::fs::write(&fake, r#"#!/bin/sh
printf '%s\n' "$@" >> "$BLORA_RUNTIME_FAKE_ROOT/invocations"
case "$*" in *trigger-failure*) if [ ! -f "$BLORA_RUNTIME_FAKE_ROOT/recover" ]; then exit 7; fi ;; esac
case "$*" in *trigger-sleep*) /bin/sleep 10 ;; esac
printf '%s\n' '{"type":"thread.started","thread_id":"thread-1"}' '{"type":"item.completed","item":{"id":"reason-1","type":"reasoning","text":"thinking"}}' '{"type":"item.completed","item":{"id":"tool-1","type":"command_execution","command":"pwd","aggregated_output":"ok","exit_code":0}}' '{"type":"item.updated","item":{"id":"reply-1","type":"agent_message","text":"hello"}}' '{"type":"item.completed","item":{"id":"reply-1","type":"agent_message","text":"hello world"}}' '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":4}}'
"#).unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink("/bin/kill", dir.path().join("kill")).unwrap();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "external::tests::fake_cli_lifecycle_resume_queue_failure_and_cancel",
                "--nocapture",
            ])
            .env("BLORA_RUNTIME_FAKE_ROOT", dir.path())
            .env("PATH", dir.path())
            .status()
            .unwrap();
        assert!(status.success());
    }
    #[test]
    fn harness_binding_survives_store_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.sqlite");
        let runtime = Runtime::new(SqliteStore::open(&path).unwrap());
        let id = session(&runtime, dir.path().to_str().unwrap());
        runtime
            .emit(
                &id,
                None,
                None,
                KnownPayload::HarnessChanged(HarnessChanged {
                    harness: HarnessKind::GrokBuild,
                }),
            )
            .unwrap();
        runtime
            .emit(
                &id,
                None,
                None,
                KnownPayload::ExternalSessionBound(ExternalSessionBound {
                    harness: HarnessKind::GrokBuild,
                    external_session_id: "explicit-id".into(),
                    cwd: dir.path().to_str().unwrap().into(),
                    synced_sequence: 2,
                }),
            )
            .unwrap();
        drop(runtime);
        let runtime = Runtime::new(SqliteStore::open(&path).unwrap());
        let projection = runtime.replay_session(&id).unwrap();
        assert_eq!(projection.harness, HarnessKind::GrokBuild);
        assert_eq!(
            projection.external_sessions[0].external_session_id,
            "explicit-id"
        );
        let other = session(&runtime, dir.path().to_str().unwrap());
        assert!(
            runtime
                .replay_session(&other)
                .unwrap()
                .external_sessions
                .is_empty()
        );
    }
    #[test]
    fn concurrent_same_name_tools_complete_by_call_id() {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        let id = session(&runtime, "/tmp");
        let run = RunId::generate();
        let turn = TurnId::generate();
        runtime
            .emit(
                &id,
                Some(&run),
                Some(&turn),
                KnownPayload::RunCreated(RunCreated {
                    mode: Mode::Code,
                    model: None,
                    permission_mode: None,
                }),
            )
            .unwrap();
        runtime
            .emit(
                &id,
                Some(&run),
                Some(&turn),
                KnownPayload::RunStarted(RunStarted { model: None }),
            )
            .unwrap();
        for call in ["a", "b"] {
            runtime
                .emit(
                    &id,
                    Some(&run),
                    Some(&turn),
                    KnownPayload::ToolRequested(ToolRequested {
                        tool: "shell".into(),
                        arguments: serde_json::json!({}),
                        call_id: Some(call.into()),
                    }),
                )
                .unwrap();
            runtime
                .emit_external_tool(
                    &id,
                    &run,
                    &turn,
                    call,
                    KnownPayload::ToolStarted(ToolStarted {
                        tool: "shell".into(),
                        call_id: None,
                    }),
                )
                .unwrap();
        }
        runtime
            .emit_external_tool(
                &id,
                &run,
                &turn,
                "a",
                KnownPayload::ToolCompleted(ToolCompleted {
                    tool: "shell".into(),
                    ok: true,
                    call_id: None,
                }),
            )
            .unwrap();
        let projection = runtime.show_session(&id).unwrap();
        for item in projection.transcript {
            if let blora_session::TranscriptItem::Tool {
                call_id: Some(call),
                status,
                ..
            } = item
            {
                assert_eq!(status, if call == "a" { "completed" } else { "running" });
            }
        }
    }
    #[test]
    fn queue_cancel_after_success_restores_unsent_messages() {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        let id = session(&runtime, "/tmp");
        for message in ["first", "second", "third"] {
            runtime.queue_steer(&id, message).unwrap();
        }
        let cancel = CancelToken::new();
        let pending = runtime.pending_inputs(&id).unwrap();
        let first = runtime.claim_input(&id, pending[0].id).unwrap().unwrap();
        runtime
            .emit_referenced_input(
                &id,
                &RunId::generate(),
                &TurnId::generate(),
                first.item().text.clone(),
                None,
                vec![],
                Some(first.item().id),
            )
            .unwrap();
        drop(first);
        cancel.cancel();
        assert!(
            runtime
                .drain_inputs(&id, &cancel, &RunOptions::default(), HarnessKind::Codex)
                .is_err()
        );
        assert!(runtime.inbox_paused(&id).unwrap());
        assert_eq!(
            runtime
                .pending_inputs(&id)
                .unwrap()
                .into_iter()
                .map(|item| item.text)
                .collect::<Vec<_>>(),
            ["second", "third"]
        );
    }

    #[test]
    fn queue_cancel_before_input_restores_current_message() {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        let id = session(&runtime, "/tmp");
        runtime.queue_steer(&id, "first").unwrap();
        runtime.queue_steer(&id, "second").unwrap();
        let pending = runtime.pending_inputs(&id).unwrap();
        let first = runtime.claim_input(&id, pending[0].id).unwrap().unwrap();
        drop(first);
        assert_eq!(runtime.store.take_steers(&id).unwrap(), ["first", "second"]);
    }

    #[test]
    fn warning_is_visible_status_not_reasoning_or_context() {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        let id = session(&runtime, "/tmp");
        let run = RunId::generate();
        let turn = TurnId::generate();
        runtime
            .emit(
                &id,
                Some(&run),
                Some(&turn),
                KnownPayload::RunCreated(RunCreated {
                    mode: Mode::Code,
                    model: None,
                    permission_mode: None,
                }),
            )
            .unwrap();
        let mut seen = HashSet::new();
        let mut warnings = Vec::new();
        collect_warning(&mut seen, &mut warnings, "permission denied".into());
        collect_warning(&mut seen, &mut warnings, "permission denied".into());
        assert_eq!(warnings.len(), 1);
        for warning in warnings {
            runtime
                .emit_external_warning(&id, &run, &turn, HarnessKind::Codex, &warning)
                .unwrap();
        }
        let events = runtime.events(&id).unwrap();
        let warning = events.last().unwrap();
        assert_eq!(warning.event_type, "assistant.message.completed");
        assert_eq!(warning.actor, blora_types::Actor::System);
        assert!(
            warning.payload["text"]
                .as_str()
                .unwrap()
                .contains("状态提示")
        );
        assert_eq!(context_prompt(&events, 0, "next"), "next");
    }

    #[test]
    fn context_history_is_bounded_utf8_tail() {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        let id = session(&runtime, "/tmp");
        runtime
            .emit(
                &id,
                None,
                None,
                KnownPayload::UserInput(UserInput {
                    text: "旧".repeat(100_000),
                    ..Default::default()
                }),
            )
            .unwrap();
        runtime
            .emit(
                &id,
                None,
                None,
                KnownPayload::UserInput(UserInput {
                    text: "recent request".into(),
                    ..Default::default()
                }),
            )
            .unwrap();
        let prompt = context_prompt(&runtime.events(&id).unwrap(), 0, "current");
        assert!(prompt.len() < 66 * 1024);
        assert!(prompt.contains("recent request"));
        assert!(prompt.contains("omitted"));
        assert!(prompt.ends_with("current"));
    }
}
