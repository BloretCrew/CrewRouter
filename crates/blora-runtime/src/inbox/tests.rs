// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;
use blora_model::{Completion, CompletionRequest, Provider, StreamEvent};
use blora_storage::{CreateSession, SqliteStore};
use blora_types::Mode;
use std::sync::{Arc, Mutex};

fn session() -> (Runtime, SessionId, tempfile::TempDir) {
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let workspace = tempfile::tempdir().unwrap();
    let id = runtime
        .create_session(CreateSession {
            title: Some("inbox".into()),
            workspace_path: workspace.path().display().to_string(),
            mode: Mode::Code,
            parent_session_id: None,
        })
        .unwrap();
    (runtime, id, workspace)
}

struct DuringCompletion(Mutex<Option<Box<dyn FnOnce() + Send>>>);
impl Provider for DuringCompletion {
    fn name(&self) -> &str {
        "inbox-test"
    }
    fn complete(
        &self,
        request: &CompletionRequest,
        cancel: &CancelToken,
        on_event: &mut dyn FnMut(StreamEvent) -> Result<()>,
    ) -> Result<Completion> {
        if let Some(submit) = self.0.lock().unwrap().take() {
            on_event(StreamEvent::TextDelta("done".into()))?;
            submit();
            if cancel.is_cancelled() {
                return Err(BloraError::Cancelled);
            }
        } else {
            assert!(
                request.messages.iter().any(|m| m.role == "user"
                    && m.content.as_deref().is_some_and(|s| s.contains("late")))
            );
        }
        Ok(Completion {
            text: "done".into(),
            finish_reason: "stop".into(),
            ..Default::default()
        })
    }
}

fn inject(rt: &Runtime, id: &SessionId, f: impl FnOnce(Runtime, SessionId) + Send + 'static) {
    let runtime = rt.clone();
    let session = id.clone();
    crate::test_support::install(
        rt,
        Arc::new(DuringCompletion(Mutex::new(Some(Box::new(move || {
            f(runtime, session)
        }))))),
    );
}

fn inputs(rt: &Runtime, id: &SessionId) -> Vec<(String, RunId)> {
    rt.events(id)
        .unwrap()
        .into_iter()
        .filter(|e| e.event_type == "user.input")
        .map(|e| {
            (
                e.payload["text"].as_str().unwrap().into(),
                e.run_id.unwrap(),
            )
        })
        .collect()
}

#[test]
fn final_response_consumes_steer_before_next_run() {
    let (rt, id, _dir) = session();
    inject(&rt, &id, |rt, id| rt.queue_steer(&id, "late").unwrap());
    let first = rt
        .run_foreground(&id, "first", &CancelToken::new(), &RunOptions::default())
        .unwrap();
    assert_eq!(
        inputs(&rt, &id),
        [
            ("first".into(), first.clone()),
            ("late".into(), first.clone())
        ]
    );
    let second = crate::test_support::run_text(&rt, &id, "second", &["OK"]).unwrap();
    assert_eq!(
        inputs(&rt, &id),
        [
            ("first".into(), first.clone()),
            ("late".into(), first),
            ("second".into(), second)
        ]
    );
    assert!(rt.pending_inputs(&id).unwrap().is_empty());
}

#[test]
fn follow_ups_are_separate_fifo_runs_after_all_steers() {
    let (rt, id, _dir) = session();
    inject(&rt, &id, |rt, id| {
        for n in 1..=3 {
            let text = format!("task {n}");
            for _ in 0..2 {
                rt.submit_input(&id, "follow_up", &text, vec![], &text)
                    .unwrap();
            }
        }
        for n in 1..=5 {
            rt.queue_steer(&id, &format!("late {n}")).unwrap();
        }
    });
    let first = rt
        .run_foreground(&id, "first", &CancelToken::new(), &RunOptions::default())
        .unwrap();
    let history = inputs(&rt, &id);
    assert_eq!(
        history.iter().map(|(s, _)| s.as_str()).collect::<Vec<_>>(),
        [
            "first", "late 1", "late 2", "late 3", "late 4", "late 5", "task 1", "task 2", "task 3"
        ]
    );
    assert!(history[..6].iter().all(|(_, run)| *run == first));
    assert_eq!(
        history
            .iter()
            .map(|(_, r)| r)
            .collect::<std::collections::HashSet<_>>()
            .len(),
        4
    );
}

#[test]
fn cancellation_suspends_pending_work_until_explicit_resume() {
    let (rt, id, _dir) = session();
    let cancel = CancelToken::new();
    let stop = cancel.clone();
    inject(&rt, &id, move |rt, id| {
        rt.submit_input(&id, "follow_up", "pending", vec![], "one")
            .unwrap();
        stop.cancel();
    });
    assert!(
        rt.run_foreground(&id, "first", &cancel, &RunOptions::default())
            .is_err()
    );
    assert!(rt.inbox_paused(&id).unwrap());
    let item = rt.pending_inputs(&id).unwrap().remove(0);
    rt.update_input(&id, item.id, "edit", Some("new text"))
        .unwrap();
    rt.run_pending_inputs(&id, &CancelToken::new(), &RunOptions::default())
        .unwrap();
    assert_eq!(inputs(&rt, &id).len(), 1);
    rt.update_input(&id, 0, "resume", None).unwrap();
    crate::test_support::install(&rt, crate::test_support::scripted(&["ok"]));
    rt.run_pending_inputs(&id, &CancelToken::new(), &RunOptions::default())
        .unwrap();
    assert_eq!(inputs(&rt, &id)[1].0, "new text");
}

#[test]
fn malformed_reference_is_not_acknowledged_or_lost() {
    let (rt, id, _dir) = session();
    let item = rt
        .submit_input(&id, "steer", "bad @{ses_broken}", vec![], "key")
        .unwrap();
    assert!(crate::test_support::run_text(&rt, &id, "first", &["OK"]).is_err());
    assert_eq!(rt.pending_inputs(&id).unwrap()[0].id, item.id);
    assert!(rt.update_input(&id, item.id, "cancel", None).unwrap());
    assert!(rt.pending_inputs(&id).unwrap().is_empty());
}

#[test]
fn tool_request_superseded_before_dispatch_has_a_result_without_side_effects() {
    struct ToolThenSteer(Runtime, SessionId, std::sync::atomic::AtomicBool);
    impl Provider for ToolThenSteer {
        fn name(&self) -> &str {
            "superseded-tool"
        }
        fn complete(
            &self,
            _: &CompletionRequest,
            _: &CancelToken,
            _: &mut dyn FnMut(StreamEvent) -> Result<()>,
        ) -> Result<Completion> {
            if self.2.swap(false, std::sync::atomic::Ordering::SeqCst) {
                self.0.queue_steer(&self.1, "do not write")?;
                Ok(Completion {
                    tool_calls: vec![blora_model::ToolCall {
                        id: "skipped".into(),
                        name: "write_file".into(),
                        arguments: r#"{"path":"out.txt","content":"no"}"#.into(),
                    }],
                    finish_reason: "tool_calls".into(),
                    ..Default::default()
                })
            } else {
                Ok(Completion {
                    text: "ok".into(),
                    finish_reason: "stop".into(),
                    ..Default::default()
                })
            }
        }
    }
    let (rt, id, dir) = session();
    crate::test_support::install(
        &rt,
        Arc::new(ToolThenSteer(rt.clone(), id.clone(), true.into())),
    );
    rt.run(
        &id,
        "write",
        &CancelToken::new(),
        &RunOptions {
            auto_approve: true,
            recap: Some(false),
            ..Default::default()
        },
    )
    .unwrap();
    crate::test_support::install(&rt, crate::test_support::scripted(&[]));
    assert!(!dir.path().join("out.txt").exists());
    let events = rt.events(&id).unwrap();
    assert!(
        events
            .iter()
            .any(|e| e.event_type == "tool.output" && e.payload["call_id"] == "skipped")
    );
    assert_eq!(inputs(&rt, &id)[1].0, "do not write");
}
