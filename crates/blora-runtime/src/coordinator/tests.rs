// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;
use crate::coordinator_helpers::clean_generated_title;
use blora_events::{NewEvent, UserInput};
use blora_model_test::ScriptedProvider;
use blora_session::TranscriptItem;
use blora_storage::{CreateTask, SqliteStore};
use std::sync::atomic::{AtomicU32, Ordering};

#[test]
fn cleans_model_generated_title() {
    assert_eq!(
        clean_generated_title("  \"修复登录问题\"  \n不要输出这行"),
        "修复登录问题"
    );
    assert!(clean_generated_title(&"a".repeat(60)).len() <= 50);
}

#[test]
fn generates_title_with_provider() {
    let provider = ScriptedProvider::new();
    provider.push(Completion {
        text: "修复登录问题：刷新令牌失败".to_owned(),
        ..Completion::default()
    });
    let title = generate_session_title(
        &provider,
        "scripted",
        "登录后刷新令牌失败，请修复",
        &CancelToken::new(),
    )
    .unwrap();
    assert_eq!(title, "修复登录问题：刷新令牌失败");
}

#[test]
fn derives_title_from_first_prompt_line() {
    assert_eq!(
        derive_session_title("# 修复登录问题\n请检查令牌"),
        "修复登录问题"
    );
    assert_eq!(derive_session_title("   "), "");
}

#[test]
fn real_write_file_execution_records_output_and_completion() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let database = dir.path().join("state.sqlite");
    let runtime = Runtime::new(SqliteStore::open(&database).unwrap());
    let session_id = session(&runtime, Mode::Code, workspace.to_str().unwrap());
    runtime
        .reserve_run_request(&session_id, "real-tool-complete", "prompt-hash")
        .unwrap();
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply(
                "write-call-real",
                "write_file",
                r#"{"path":"created.txt","contents":"written by runtime"}"#,
            ),
            text_reply("File written.", "stop"),
        ],
        None,
    );
    let run_id = runtime
        .run_foreground(
            &session_id,
            "write created.txt",
            &CancelToken::new(),
            &yolo(),
        )
        .unwrap();
    runtime
        .finish_run_request(
            &session_id,
            "real-tool-complete",
            Some(run_id.as_str()),
            "succeeded",
        )
        .unwrap();

    assert_eq!(
        std::fs::read_to_string(workspace.join("created.txt")).unwrap(),
        "written by runtime"
    );
    let projection = runtime.show_session(&session_id).unwrap();
    assert!(projection.transcript.iter().any(|item| matches!(
        item,
        TranscriptItem::Tool { name, status, output, .. }
            if name == "write_file" && status == "completed" && output.is_some()
    )));
    let record = runtime
        .get_run_request(&session_id, "real-tool-complete")
        .unwrap()
        .unwrap();
    assert_eq!(record.status, "succeeded");
    assert_eq!(record.run_id.as_deref(), Some(run_id.as_str()));
}

#[test]
fn model_agent_message_call_persists_a_durable_message_and_event() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let parent = session(&runtime, Mode::Agent, workspace.to_str().unwrap());
    let child = session(&runtime, Mode::Agent, workspace.to_str().unwrap());
    let agent = blora_storage::AgentRecord {
        id: AgentId::generate(),
        parent_session_id: parent.clone(),
        child_session_id: child.clone(),
        role: "worker".to_owned(),
        depth: 1,
        status: "running".to_owned(),
        budget_turns: 4,
        workspace_read_only: true,
        summary: None,
        summary_delivered: false,
        owner_pid: Some(std::process::id()),
        cancel_requested: false,
        created_at: chrono::Utc::now(),
        updated_at: chrono::Utc::now(),
    };
    runtime.store.insert_agent(&agent).unwrap();
    let message_key = "model-call-message-1";
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply(
                "send-message",
                "agent_message",
                &json!({
                    "action": "send",
                    "target_agent_id": agent.id,
                    "message_id": message_key,
                    "message": "check the failing test",
                    "kind": "task",
                    "correlation_id": "task-42",
                    "delivery": "queue"
                })
                .to_string(),
            ),
            tool_reply(
                "send-message-retry",
                "agent_message",
                &json!({
                    "action": "send",
                    "target_agent_id": agent.id,
                    "message_id": message_key,
                    "message": "check the failing test",
                    "kind": "task",
                    "correlation_id": "task-42",
                    "delivery": "queue"
                })
                .to_string(),
            ),
            text_reply("Message queued.", "stop"),
        ],
        None,
    );
    runtime
        .run(
            &parent,
            "ask child to check tests",
            &CancelToken::new(),
            &yolo(),
        )
        .unwrap();

    let messages = runtime
        .store
        .list_agent_messages(&agent.id, None, 0, 10)
        .unwrap();
    assert_eq!(messages.len(), 1);
    assert!(messages[0].client_message_id.ends_with(message_key));
    assert_eq!(messages[0].status, "pending");
    assert_eq!(messages[0].message_kind.as_deref(), Some("task"));
    assert_eq!(messages[0].correlation_id.as_deref(), Some("task-42"));
    assert!(runtime.events(&child).unwrap().iter().any(|event| {
        event.event_type == "agent.message.queued"
            && event.payload["message_id"] == messages[0].id
            && event.payload["correlation_id"] == "task-42"
    }));
    let queued_events_before_retry = runtime
        .events(&child)
        .unwrap()
        .iter()
        .filter(|event| event.event_type == "agent.message.queued")
        .count();
    let retry = runtime
        .send_structured_agent_message(
            &parent,
            &agent.id,
            message_key,
            "task",
            Some("task-42"),
            "check the failing test",
            "queue",
            &RunOptions::default(),
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(retry.id, messages[0].id);
    assert_eq!(
        runtime
            .events(&child)
            .unwrap()
            .iter()
            .filter(|event| event.event_type == "agent.message.queued")
            .count(),
        queued_events_before_retry
    );
    assert!(
        runtime
            .send_structured_agent_message(
                &parent,
                &agent.id,
                message_key,
                "task",
                Some("task-42"),
                "different message body",
                "queue",
                &RunOptions::default(),
                &CancelToken::new(),
            )
            .is_err()
    );
    assert!(
        recorder.requests.lock().unwrap()[0]
            .tools
            .iter()
            .any(|tool| tool.name == "agent_message")
    );
    let repeated_calls = runtime
        .show_session(&parent)
        .unwrap()
        .transcript
        .iter()
        .filter(|item| {
            matches!(
                item,
                TranscriptItem::Tool {
                    name,
                    call_id: Some(call_id),
                    ..
                } if name == "agent_message"
                    && matches!(call_id.as_str(), "send-message" | "send-message-retry")
            )
        })
        .count();
    assert_eq!(repeated_calls, 2, "the model repeats the same message key");
}

#[test]
fn restart_marks_requested_tool_interrupted_without_replaying_side_effect() {
    let dir = tempfile::tempdir().unwrap();
    let database = dir.path().join("state.sqlite");
    let workspace = dir.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let target = workspace.join("must-not-exist.txt");
    let session_id;
    let run_id = RunId::generate();
    {
        let runtime = Runtime::new(SqliteStore::open(&database).unwrap());
        session_id = runtime
            .create_session(CreateSession {
                title: Some("crash-after-tool-request".to_owned()),
                workspace_path: workspace.display().to_string(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        runtime
            .reserve_run_request(&session_id, "tool-crash-request", "prompt-hash")
            .unwrap();
        runtime
            .append_event(
                &session_id,
                Some(&run_id),
                KnownPayload::RunCreated(RunCreated {
                    mode: Mode::Code,
                    model: None,
                    permission_mode: None,
                }),
            )
            .unwrap();
        runtime
            .append_event(
                &session_id,
                Some(&run_id),
                KnownPayload::ToolRequested(ToolRequested {
                    tool: "write_file".to_owned(),
                    arguments: json!({"path":target,"content":"side effect"}),
                    call_id: Some("write-call-1".to_owned()),
                }),
            )
            .unwrap();
        assert!(!target.exists());
    }

    let recovered = Runtime::new(SqliteStore::open(&database).unwrap());
    assert_eq!(recovered.recover_interrupted_run_requests().unwrap(), 1);
    let request = recovered
        .get_run_request(&session_id, "tool-crash-request")
        .unwrap()
        .unwrap();
    assert_eq!(request.status, "interrupted");
    assert_eq!(request.run_id, None);
    let projection = recovered.show_session(&session_id).unwrap();
    assert!(projection.runs.iter().any(|run| run.id == run_id));
    assert!(projection.transcript.iter().any(|item| matches!(
        item,
        TranscriptItem::Tool { name, status, .. }
            if name == "write_file" && status == "requested"
    )));
    assert!(!target.exists(), "restart must not replay write_file");
}

#[test]
fn restart_after_tool_side_effect_before_completion_keeps_effect_and_never_replays() {
    let dir = tempfile::tempdir().unwrap();
    let database = dir.path().join("state.sqlite");
    let workspace = dir.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let target = workspace.join("effect-already-applied.txt");
    let session_id;
    let run_id = RunId::generate();
    let sequence_before_restart;
    {
        let runtime = Runtime::new(SqliteStore::open(&database).unwrap());
        session_id = runtime
            .create_session(CreateSession {
                title: Some("crash-after-tool-effect".to_owned()),
                workspace_path: workspace.display().to_string(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        runtime
            .reserve_run_request(&session_id, "effect-before-complete", "prompt-hash")
            .unwrap();
        runtime
            .append_event(
                &session_id,
                Some(&run_id),
                KnownPayload::RunCreated(RunCreated {
                    mode: Mode::Code,
                    model: None,
                    permission_mode: None,
                }),
            )
            .unwrap();
        runtime
            .append_event(
                &session_id,
                Some(&run_id),
                KnownPayload::ToolRequested(ToolRequested {
                    tool: "write_file".to_owned(),
                    arguments: json!({"path":target,"content":"side effect"}),
                    call_id: Some("write-call-2".to_owned()),
                }),
            )
            .unwrap();
        std::fs::write(&target, "side effect").unwrap();
        sequence_before_restart = runtime.last_sequence(&session_id).unwrap();
    }

    let recovered = Runtime::new(SqliteStore::open(&database).unwrap());
    assert_eq!(recovered.recover_interrupted_run_requests().unwrap(), 1);
    let record = recovered
        .get_run_request(&session_id, "effect-before-complete")
        .unwrap()
        .unwrap();
    assert_eq!(record.status, "interrupted");
    assert_eq!(record.run_id, None);
    let projection = recovered.show_session(&session_id).unwrap();
    assert!(projection.transcript.iter().any(|item| matches!(
        item,
        TranscriptItem::Tool { name, status, .. }
            if name == "write_file" && status == "requested"
    )));
    assert_eq!(
        recovered.last_sequence(&session_id).unwrap(),
        sequence_before_restart
    );
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "side effect");
}

#[cfg(unix)]
#[test]
fn process_crash_at_each_run_and_tool_event_is_interrupted_without_replay() {
    if std::env::var_os("BLORA_TEST_KILL_AFTER_EVENT").is_some() {
        let database = std::path::PathBuf::from(
            std::env::var_os("BLORA_TEST_CRASH_DATABASE").expect("child test database"),
        );
        let session_value = std::env::var("BLORA_TEST_CRASH_SESSION").expect("child test session");
        let session_id = SessionId::parse(session_value.as_str()).unwrap();
        let runtime = Runtime::new(SqliteStore::open(database).unwrap());
        Recorder::install(
            &runtime,
            vec![
                tool_reply(
                    "process-crash-write-call",
                    "write_file",
                    r#"{"path":"process-crash.txt","contents":"written before crash"}"#,
                ),
                text_reply("done", "stop"),
            ],
            None,
        );
        let _ = runtime.run_foreground(
            &session_id,
            "write process-crash.txt",
            &CancelToken::new(),
            &yolo(),
        );
        panic!("test crash failpoint was not reached");
    }

    for (crash_after, expected_tool_status, side_effect_exists) in [
        ("run.created", None, false),
        ("tool.requested", Some("requested"), false),
        ("tool.started", Some("running"), false),
        ("tool.output", Some("running"), true),
        ("tool.completed", Some("completed"), true),
        ("run.completed", Some("completed"), true),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let database = dir.path().join("state.sqlite");
        let workspace = dir.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let target = workspace.join("process-crash.txt");
        let runtime = Runtime::new(SqliteStore::open(&database).unwrap());
        let session_id = session(&runtime, Mode::Code, workspace.to_str().unwrap());
        runtime
            .reserve_run_request(&session_id, "process-crash-request", "prompt-hash")
            .unwrap();
        drop(runtime);

        let ready = dir.path().join("kill-ready");
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
                .arg("--exact")
                .arg("coordinator::tests::process_crash_at_each_run_and_tool_event_is_interrupted_without_replay")
                .arg("--nocapture")
                .env("BLORA_TEST_KILL_AFTER_EVENT", crash_after)
                .env("BLORA_TEST_KILL_READY_FILE", &ready)
                .env("BLORA_TEST_CRASH_DATABASE", &database)
                .env("BLORA_TEST_CRASH_SESSION", session_id.as_str())
                .spawn()
                .unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !ready.exists() {
            assert!(
                std::time::Instant::now() < deadline,
                "child did not reach {crash_after} before timeout"
            );
            if let Some(status) = child.try_wait().unwrap() {
                panic!("child exited before failpoint {crash_after}: {status}");
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        child.kill().unwrap();
        let status = child.wait().unwrap();
        use std::os::unix::process::ExitStatusExt;
        assert_eq!(
            status.signal(),
            Some(9),
            "child must receive SIGKILL at {crash_after}"
        );
        assert_eq!(
            target.exists(),
            side_effect_exists,
            "failpoint {crash_after}"
        );

        let recovered = Runtime::new(SqliteStore::open(&database).unwrap());
        assert_eq!(recovered.recover_interrupted_run_requests().unwrap(), 1);
        let request = recovered
            .get_run_request(&session_id, "process-crash-request")
            .unwrap()
            .unwrap();
        assert_eq!(request.status, "interrupted");
        assert_eq!(request.run_id, None);
        let projection = recovered.show_session(&session_id).unwrap();
        let tools = projection
            .transcript
            .iter()
            .filter_map(|item| match item {
                TranscriptItem::Tool { name, status, .. } => Some((name.as_str(), status.as_str())),
                _ => None,
            })
            .collect::<Vec<_>>();
        match expected_tool_status {
            Some(expected) => assert!(tools.contains(&("write_file", expected)), "{tools:?}"),
            None => assert!(tools.is_empty(), "{tools:?}"),
        }
        assert_eq!(
            std::fs::read_to_string(&target).ok().as_deref(),
            side_effect_exists.then_some("written before crash")
        );
    }
}

#[test]
fn restart_after_tool_output_or_completion_never_replays_the_tool() {
    for crash_after_completion in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let database = dir.path().join("state.sqlite");
        let workspace = dir.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let target = workspace.join("side-effect.txt");
        let session_id;
        let run_id = RunId::generate();
        let request_id = if crash_after_completion {
            "after-tool-completed"
        } else {
            "after-tool-output"
        };
        let sequence_before_restart;
        {
            let runtime = Runtime::new(SqliteStore::open(&database).unwrap());
            session_id = runtime
                .create_session(CreateSession {
                    title: Some("crash-after-tool-output".to_owned()),
                    workspace_path: workspace.display().to_string(),
                    mode: Mode::Code,
                    parent_session_id: None,
                })
                .unwrap();
            runtime
                .reserve_run_request(&session_id, request_id, "prompt-hash")
                .unwrap();
            runtime
                .append_event(
                    &session_id,
                    Some(&run_id),
                    KnownPayload::RunCreated(RunCreated {
                        mode: Mode::Code,
                        model: None,
                        permission_mode: None,
                    }),
                )
                .unwrap();
            runtime
                .append_event(
                    &session_id,
                    Some(&run_id),
                    KnownPayload::ToolRequested(ToolRequested {
                        tool: "write_file".to_owned(),
                        arguments: json!({"path":target,"content":"already written"}),
                        call_id: Some("write-call-output".to_owned()),
                    }),
                )
                .unwrap();
            std::fs::write(&target, "already written").unwrap();
            runtime
                .append_event(
                    &session_id,
                    Some(&run_id),
                    KnownPayload::ToolOutput(ToolOutput {
                        text: "write complete".to_owned(),
                        call_id: Some("write-call-output".to_owned()),
                        truncated: false,
                        attachments: Vec::new(),
                        metadata: Value::Null,
                    }),
                )
                .unwrap();
            if crash_after_completion {
                let mut event = NewEvent::new(
                    session_id.clone(),
                    KnownPayload::ToolCompleted(ToolCompleted {
                        tool: "write_file".to_owned(),
                        ok: true,
                        call_id: None,
                    }),
                )
                .with_run(run_id.clone());
                event
                    .metadata
                    .insert("external_call_id".to_owned(), json!("write-call-output"));
                SqliteStore::open(&database).unwrap().append(event).unwrap();
            }
            sequence_before_restart = runtime.last_sequence(&session_id).unwrap();
        }

        let recovered = Runtime::new(SqliteStore::open(&database).unwrap());
        assert_eq!(recovered.recover_interrupted_run_requests().unwrap(), 1);
        let record = recovered
            .get_run_request(&session_id, request_id)
            .unwrap()
            .unwrap();
        assert_eq!(record.status, "interrupted");
        assert_eq!(record.run_id, None);
        assert_eq!(
            recovered.last_sequence(&session_id).unwrap(),
            sequence_before_restart
        );
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "already written");
        let projection = recovered.show_session(&session_id).unwrap();
        assert!(projection.transcript.iter().any(|item| matches!(
            item,
            TranscriptItem::Tool { name, status, .. }
                if name == "write_file"
                    && status == if crash_after_completion { "completed" } else { "running" }
        )));
    }
}

#[test]
fn run_generates_title_for_untitled_root_session() {
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    crate::test_support::install(
        &runtime,
        std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
    );
    let id = runtime
        .create_session(CreateSession {
            title: None,
            workspace_path: ".".to_owned(),
            mode: Mode::Code,
            parent_session_id: None,
        })
        .unwrap();
    runtime
        .run(
            &id,
            "整理 README",
            &CancelToken::new(),
            &RunOptions {
                auto_approve: true,
                ..RunOptions::default()
            },
        )
        .unwrap();
    let projection = runtime.show_session(&id).unwrap();
    assert_eq!(
        projection.session.unwrap().title.as_deref(),
        Some("整理 README")
    );
}

#[test]
fn run_titles_sessions_with_existing_transcript_and_legacy_names() {
    for initial_title in [
        None,
        Some(""),
        Some("tui"),
        Some("web"),
        Some("侧边对话"),
        Some("Side conversation"),
    ] {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        crate::test_support::install(
            &runtime,
            std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
        );
        let id = runtime
            .create_session(CreateSession {
                title: initial_title.map(str::to_owned),
                workspace_path: ".".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        runtime
            .emit(
                &id,
                None,
                None,
                KnownPayload::AssistantMessageCompleted(AssistantMessageCompleted {
                    text: "欢迎使用 Blora".to_owned(),
                    ..Default::default()
                }),
            )
            .unwrap();
        runtime
            .checkpoint(&id, None, Some("before first prompt"))
            .unwrap();
        runtime
            .emit(
                &id,
                None,
                None,
                KnownPayload::UserInput(UserInput {
                    text: "整理 README".to_owned(),
                    ..Default::default()
                }),
            )
            .unwrap();
        for prompt in ["继续整理", "再检查一下"] {
            runtime
                .run(
                    &id,
                    prompt,
                    &CancelToken::new(),
                    &RunOptions {
                        auto_approve: true,
                        ..RunOptions::default()
                    },
                )
                .unwrap();
        }
        assert_eq!(
            runtime
                .show_session(&id)
                .unwrap()
                .session
                .unwrap()
                .title
                .as_deref(),
            Some("整理 README")
        );
        assert_eq!(
            runtime.list_sessions().unwrap()[0].title.as_deref(),
            Some("整理 README")
        );
        assert_eq!(
            runtime
                .events(&id)
                .unwrap()
                .iter()
                .filter(|event| event.event_type == "session.title.changed")
                .count(),
            1
        );
    }
}

#[test]
fn generated_titles_preserve_explicit_names_and_child_sessions() {
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    crate::test_support::install(
        &runtime,
        std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
    );
    let parent = session(&runtime, Mode::Code, ".");
    for (initial_title, explicit_title, child) in [
        (Some("自定义标题"), None, false),
        (None, Some("tui"), false),
        (Some("web"), Some("web"), false),
        (None, None, true),
    ] {
        let id = runtime
            .create_session(CreateSession {
                title: initial_title.map(str::to_owned),
                workspace_path: ".".to_owned(),
                mode: Mode::Code,
                parent_session_id: child.then(|| parent.clone()),
            })
            .unwrap();
        if let Some(title) = explicit_title {
            runtime.set_session_title(&id, title, false).unwrap();
        }
        runtime
            .run(
                &id,
                "整理 README",
                &CancelToken::new(),
                &RunOptions {
                    auto_approve: true,
                    ..RunOptions::default()
                },
            )
            .unwrap();
        runtime.set_session_title(&id, "自动标题", true).unwrap();
        assert_eq!(
            runtime
                .show_session(&id)
                .unwrap()
                .session
                .unwrap()
                .title
                .as_deref(),
            explicit_title.or(initial_title)
        );
    }
}

fn session(runtime: &Runtime, mode: Mode, workspace: &str) -> SessionId {
    runtime
        .create_session(CreateSession {
            title: Some("t".to_owned()),
            workspace_path: workspace.to_owned(),
            mode,
            parent_session_id: None,
        })
        .unwrap()
}

#[test]
fn mock_run_persists_transcript() {
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, "/tmp");
    crate::test_support::run_text(&runtime, &session, "hello", &["Hello, world."]).unwrap();
    let projection = runtime.show_session(&session).unwrap();
    assert!(
        projection
            .runs
            .iter()
            .any(|run| run.status.as_str() == "completed")
    );
    assert!(projection.transcript.iter().any(
        |item| matches!(item, TranscriptItem::Assistant { text, .. } if text == "Hello, world.")
    ));
}

#[test]
fn imagine_run_with_disabled_tool_records_failure_then_completes() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let mut config = RuntimeConfig::sdk_default();
    config.tool_services.image = None;
    let runtime = Runtime::with_config(SqliteStore::open_in_memory().unwrap(), config);
    let session = session(&runtime, Mode::Imagine, workspace.to_str().unwrap());
    Recorder::install(&runtime, Vec::new(), None);

    runtime
        .run(
            &session,
            "a quiet mountain lake",
            &CancelToken::new(),
            &RunOptions::default(),
        )
        .unwrap();
    let events = runtime.events(&session).unwrap();
    assert!(events.iter().any(|event| event.event_type == "run.created"));
    assert!(events.iter().any(|event| event.event_type == "run.started"));
    assert!(events.iter().any(|event| {
        event.event_type == "tool.failed"
            && event.payload["tool"] == "generate_image"
            && event.payload["error"]
                .as_str()
                .is_some_and(|error| error.contains("not enabled for this agent"))
    }));
    assert!(
        events
            .iter()
            .any(|event| event.event_type == "run.completed")
    );
    assert!(!events.iter().any(|event| event.event_type == "run.failed"));
}

#[test]
fn cancel_before_stream_is_idempotent() {
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, "/tmp");
    let cancel = CancelToken::new();
    cancel.cancel();
    let err = crate::test_support::run_text_cancelled(
        &runtime,
        &session,
        "hello",
        &["Hello, world."],
        &cancel,
    )
    .unwrap_err();
    assert!(matches!(err, BloraError::Cancelled));
    let projection = runtime.show_session(&session).unwrap();
    assert!(
        projection
            .runs
            .iter()
            .any(|run| run.status.as_str() == "cancelled")
    );
    assert!(projection.runs.iter().all(|run| run.cancel_requested));
}

#[test]
fn pumps_due_background_task() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("hello.txt"), "hi").unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    crate::test_support::install(
        &runtime,
        std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
    );
    let session = session(&runtime, Mode::Work, dir.path().to_str().unwrap());
    let task_id = runtime
        .create_task(CreateTask {
            session_id: session.clone(),
            title: "scan".to_owned(),
            prompt: "list files".to_owned(),
            delay_until: None,
            max_attempts: 1,
            auto_approve: true,
            cron: None,
        })
        .unwrap();
    let finished = runtime.pump().unwrap();
    assert!(finished.contains(&task_id));
    assert_eq!(
        runtime.get_task(&task_id).unwrap().status.as_str(),
        "completed"
    );
}

#[test]
fn cron_task_advances_and_never_double_fires() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Work, dir.path().to_str().unwrap());
    let task_id = runtime
        .create_task(CreateTask {
            session_id: session.clone(),
            title: "tick".to_owned(),
            prompt: "list files".to_owned(),
            delay_until: None,
            max_attempts: 1,
            auto_approve: true,
            cron: Some("* * * * *".to_owned()),
        })
        .unwrap();
    assert!(runtime.pump().unwrap().contains(&task_id));
    let after = runtime.get_task(&task_id).unwrap();
    assert_eq!(after.status.as_str(), "scheduled");
    assert!(after.delay_until.unwrap() > chrono::Utc::now());
    assert_eq!(after.attempt, 0);
    // Not due again yet: a second pump must not run it.
    assert!(runtime.pump().unwrap().is_empty());
    assert!(
        runtime
            .create_task(CreateTask {
                session_id: session,
                title: "bad".to_owned(),
                prompt: "x".to_owned(),
                delay_until: None,
                max_attempts: 1,
                auto_approve: true,
                cron: Some("not a cron".to_owned()),
            })
            .is_err()
    );
}

#[test]
fn forks_session() {
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, "/tmp");
    let fork = runtime.fork_session(&session).unwrap();
    assert_ne!(fork, session);
    let projection = runtime.show_session(&fork).unwrap();
    assert_eq!(
        projection.session.unwrap().parent_session_id.as_ref(),
        Some(&session)
    );
}

#[test]
fn agent_mode_spawns_code_child_with_usage_rollup() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("hello.txt"), "hi").unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    crate::test_support::install(
        &runtime,
        std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
    );
    let session = session(&runtime, Mode::Agent, dir.path().to_str().unwrap());
    runtime
        .run(
            &session,
            "delegate a workspace listing",
            &CancelToken::new(),
            &RunOptions {
                auto_approve: true,
                ..RunOptions::default()
            },
        )
        .unwrap();
    let projection = runtime.show_session(&session).unwrap();
    assert!(!projection.subagents.is_empty());
    assert_eq!(projection.subagents[0].status, "completed");
    let events = runtime.events(&session).unwrap();
    let spawned = events
        .iter()
        .find(|e| e.event_type == "subagent.spawned")
        .unwrap();
    assert_eq!(spawned.payload["depth"], 1);
    let done = events
        .iter()
        .find(|e| e.event_type == "subagent.completed")
        .unwrap();
    assert!(done.payload["turns"].as_u64().unwrap() >= 1);
    assert!(
        projection
            .transcript
            .iter()
            .any(|item| matches!(item, TranscriptItem::Tool { name, .. } if name == "delegate"))
    );
}

#[test]
fn compact_uses_model_and_keeps_tail() {
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, "/tmp");
    for i in 0..4 {
        crate::test_support::run_text(
            &runtime,
            &session,
            &format!("question {i} {}", "detail ".repeat(200)),
            &["acknowledged"],
        )
        .unwrap();
    }
    let scripted = ScriptedProvider::new();
    let provider: &dyn Provider = &scripted;
    let report = runtime
        .compact_with(
            &session,
            Some((provider, "scripted")),
            &CancelToken::new(),
            "auto",
        )
        .unwrap();
    assert!(report.summary.contains("## Goal"));
    assert!(report.tokens_after < report.tokens_before);
    assert!(report.preserve_from_sequence.is_some());
    let events = runtime.events(&session).unwrap();
    assert!(
        events
            .iter()
            .any(|event| event.event_type == "context.compaction.completed")
    );
    // Manual compaction without a provider still succeeds via the fallback.
    assert!(
        runtime
            .compact(&session)
            .unwrap()
            .contains("All user messages")
    );
}

#[test]
fn interactive_write_waits_for_approval() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    crate::test_support::install(
        &runtime,
        std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
    );
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    runtime
        .set_permission_mode(&session, PermissionMode::Ask, "test")
        .unwrap();
    std::thread::scope(|scope| {
        let session_for_run = session.clone();
        scope.spawn(|| {
            std::thread::sleep(std::time::Duration::from_millis(120));
            let pending = runtime.pending_approvals(&session).unwrap();
            assert!(!pending.is_empty());
            runtime.resolve_approval(&pending[0].id, true).unwrap();
        });
        runtime
            .run(
                &session_for_run,
                "WRITE_FILE please",
                &CancelToken::new(),
                &RunOptions {
                    interactive: true,
                    auto_approve: false,
                    ..RunOptions::default()
                },
            )
            .unwrap();
    });
    let written = std::fs::read_to_string(dir.path().join("ok.txt")).unwrap();
    assert_eq!(written, "ok");
}

#[test]
fn tool_loop_lists_workspace_and_records_cached_usage() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("hello.txt"), "hi").unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    crate::test_support::install(
        &runtime,
        std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
    );
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    runtime
        .run(
            &session,
            "list files",
            &CancelToken::new(),
            &RunOptions {
                auto_approve: true,
                ..RunOptions::default()
            },
        )
        .unwrap();
    let projection = runtime.show_session(&session).unwrap();
    assert!(
        projection
            .transcript
            .iter()
            .any(|item| matches!(item, TranscriptItem::Tool { name, .. } if name == "list_dir"))
    );
    assert!(
        projection
            .runs
            .iter()
            .any(|run| run.status.as_str() == "completed")
    );
    let events = runtime.events(&session).unwrap();
    assert!(events.iter().any(|e| e.event_type == "usage.recorded"));
    let messages = blora_context::compile_transcript(&events).unwrap();
    let ids: Vec<String> = messages
        .iter()
        .flat_map(|m| m.tool_calls.clone().unwrap_or_default())
        .map(|call| call.id)
        .collect();
    assert_eq!(ids, vec!["call_mock_list"], "tool calls are not duplicated");
}

#[test]
fn foreground_runs_record_canonical_permission_names() {
    for mode in PermissionMode::ALL {
        let dir = tempfile::tempdir().unwrap();
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        crate::test_support::install(
            &runtime,
            std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
        );
        let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
        runtime
            .run(
                &session,
                "hello",
                &CancelToken::new(),
                &RunOptions {
                    permission: Some(mode),
                    ..RunOptions::default()
                },
            )
            .unwrap();
        let projection = runtime.show_session(&session).unwrap();
        assert_eq!(projection.permission_mode.as_deref(), Some(mode.as_str()));
        let events = runtime.events(&session).unwrap();
        let created = events
            .iter()
            .find(|event| event.event_type == "run.created")
            .unwrap();
        assert_eq!(created.payload["permission_mode"], mode.as_str());
    }
}

#[test]
fn plan_mode_blocks_workspace_writes_but_records_the_mode() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    crate::test_support::install(
        &runtime,
        std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
    );
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    runtime
        .run(
            &session,
            "WRITE_FILE please",
            &CancelToken::new(),
            &RunOptions {
                permission: Some(PermissionMode::Plan),
                ..RunOptions::default()
            },
        )
        .unwrap();
    assert!(
        !dir.path().join("ok.txt").exists(),
        "plan mode must not write"
    );
    let projection = runtime.show_session(&session).unwrap();
    assert_eq!(projection.permission_mode.as_deref(), Some("plan"));
    assert!(projection.transcript.iter().any(|item| matches!(
        item,
        TranscriptItem::Tool { name, status, output, .. }
            if name == "write_file"
                && status == "failed"
                && output.as_deref().is_some_and(|text| text.contains("plan mode"))
    )));
    let events = runtime.events(&session).unwrap();
    let created = events
        .iter()
        .find(|e| e.event_type == "run.created")
        .unwrap();
    assert_eq!(created.payload["permission_mode"], "plan");
}

#[test]
fn auto_mode_allows_ordinary_file_edits_without_creating_an_approval() {
    let directory = tempfile::tempdir().unwrap();
    let mut config = RuntimeConfig::legacy();
    config.web_profile_lock = false;
    config.callbacks.approval = crate::ApprovalPolicy::DenyAll;
    let runtime = Runtime::with_config(SqliteStore::open_in_memory().unwrap(), config);
    let provider = Recorder::install(
        &runtime,
        vec![
            tool_reply(
                "auto-write",
                "write_file",
                r#"{"path":"src/created.rs","contents":"ok"}"#,
            ),
            text_reply("written", "stop"),
        ],
        None,
    );
    let session = session(&runtime, Mode::Code, directory.path().to_str().unwrap());
    runtime
        .run(
            &session,
            "write the requested source file",
            &CancelToken::new(),
            &RunOptions::default(),
        )
        .unwrap();

    assert_eq!(
        std::fs::read_to_string(directory.path().join("src/created.rs")).unwrap(),
        "ok"
    );
    assert!(runtime.pending_approvals(&session).unwrap().is_empty());
    assert_eq!(provider.requests.lock().unwrap().len(), 2);
}

/// Scripted provider that records every request it receives.
struct Recorder {
    runtime: Mutex<Option<Runtime>>,
    script: Mutex<std::collections::VecDeque<Completion>>,
    reasoning: Option<String>,
    requests: Mutex<Vec<CompletionRequest>>,
    limit_review: Mutex<Option<Completion>>,
}

impl Recorder {
    fn new(script: Vec<Completion>) -> Self {
        Self {
            runtime: Mutex::new(None),
            script: Mutex::new(script.into()),
            reasoning: None,
            requests: Mutex::new(Vec::new()),
            limit_review: Mutex::new(None),
        }
    }

    fn install(
        runtime: &Runtime,
        script: Vec<Completion>,
        reasoning: Option<&str>,
    ) -> std::sync::Arc<Self> {
        let recorder = std::sync::Arc::new(Self {
            runtime: Mutex::new(Some(runtime.clone())),
            script: Mutex::new(script.into()),
            reasoning: reasoning.map(str::to_owned),
            requests: Mutex::new(Vec::new()),
            limit_review: Mutex::new(None),
        });
        *runtime.test_provider.lock().unwrap() = Some(recorder.clone());
        recorder
    }
}

impl Provider for Recorder {
    fn name(&self) -> &str {
        "scripted"
    }

    fn complete(
        &self,
        request: &CompletionRequest,
        _cancel: &CancelToken,
        on_event: &mut dyn FnMut(StreamEvent) -> Result<()>,
    ) -> Result<Completion> {
        self.requests.lock().unwrap().push(request.clone());
        if let Some(text) = &self.reasoning {
            on_event(StreamEvent::ReasoningDelta(text.clone()))?;
            on_event(StreamEvent::ReasoningComplete)?;
        }
        let is_limit_review = self
            .runtime
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|runtime| {
                runtime.list_sessions().is_ok_and(|sessions| {
                    sessions.iter().any(|parent| {
                        runtime.list_subagents(&parent.id).is_ok_and(|agents| {
                            agents.iter().any(|agent| {
                                agent.role == "limit_review"
                                    && request.cache_key.as_deref()
                                        == Some(agent.child_session_id.as_str())
                            })
                        })
                    })
                })
            });
        let limit_review = self
            .limit_review
            .lock()
            .unwrap()
            .clone()
            .filter(|_| is_limit_review);
        let completion = limit_review
            .or_else(|| {
                is_limit_review.then(|| {
                    text_reply(
                        r#"{"status":"normal","diagnosis":"making progress","suggested_turns":2}"#,
                        "stop",
                    )
                })
            })
            .or_else(|| {
                (!is_limit_review)
                    .then(|| self.script.lock().unwrap().pop_front())
                    .flatten()
            })
            .unwrap_or(Completion {
                text: "done".to_owned(),
                finish_reason: "stop".to_owned(),
                ..Completion::default()
            });
        if !completion.text.is_empty() {
            on_event(StreamEvent::TextDelta(completion.text.clone()))?;
        }
        for call in &completion.tool_calls {
            on_event(StreamEvent::ToolCall(call.clone()))?;
        }
        Ok(completion)
    }
}

#[test]
fn session_mention_reaches_provider_and_canonical_snapshot_once() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let source = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let target = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    runtime
        .emit(
            &source,
            None,
            None,
            KnownPayload::UserInput(UserInput {
                text: "recorded-source-content".to_owned(),
                ..Default::default()
            }),
        )
        .unwrap();
    let recorder = Recorder::install(&runtime, vec![text_reply("done", "stop")], None);
    let prompt = format!("compare @{{{source}}}");
    runtime
        .run_foreground(&target, &prompt, &CancelToken::new(), &yolo())
        .unwrap();
    let requests = recorder.requests.lock().unwrap();
    let received = requests
        .iter()
        .flat_map(|request| &request.messages)
        .filter(|message| message.role == "user")
        .filter_map(|message| message.content.as_deref())
        .find(|content| content.contains("recorded-source-content"))
        .unwrap();
    assert!(received.starts_with(&prompt));
    assert_eq!(received.matches("[Session references:").count(), 1);
    let events = runtime.events(&target).unwrap();
    let stored = events
        .iter()
        .find(|event| event.event_type == "user.input")
        .unwrap();
    assert_eq!(stored.payload["text"], prompt);
    assert!(
        stored.metadata["session_reference_context"]
            .to_string()
            .contains("recorded-source-content")
    );
    let visible = runtime.replay_session(&target).unwrap();
    assert!(visible.transcript.iter().any(|item| matches!(item,
        blora_session::TranscriptItem::User { text, .. } if text == &prompt
    )));
    runtime
        .emit(
            &source,
            None,
            None,
            KnownPayload::UserInput(UserInput {
                text: "later-source-change".to_owned(),
                ..Default::default()
            }),
        )
        .unwrap();
    let replay = blora_context::compile_transcript(&runtime.events(&target).unwrap()).unwrap();
    assert!(
        replay
            .iter()
            .any(|message| message.content.as_deref() == Some(received))
    );
    assert!(!received.contains("later-source-change"));
}

#[test]
fn queued_session_reference_keeps_visible_prompt_and_provider_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let source = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let target = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    runtime
        .emit(
            &source,
            None,
            None,
            KnownPayload::UserInput(UserInput {
                text: "queued-reference-content".to_owned(),
                ..Default::default()
            }),
        )
        .unwrap();
    let prompt = format!("also compare @{{{source}}}");
    runtime.queue_steer(&target, &prompt).unwrap();
    let recorder = Recorder::install(&runtime, vec![text_reply("done", "stop")], None);
    runtime
        .run_foreground(&target, "start", &CancelToken::new(), &yolo())
        .unwrap();
    let events = runtime.events(&target).unwrap();
    let queued = events
        .iter()
        .find(|event| event.payload["text"] == prompt)
        .unwrap();
    assert!(
        queued.metadata["session_reference_context"]
            .to_string()
            .contains("queued-reference-content")
    );
    assert!(
        runtime
            .replay_session(&target)
            .unwrap()
            .transcript
            .iter()
            .any(|item| matches!(item,
                blora_session::TranscriptItem::User { text, .. } if text == &prompt
            ))
    );
    assert!(
        recorder
            .requests
            .lock()
            .unwrap()
            .iter()
            .flat_map(|request| &request.messages)
            .any(|message| message.content.as_deref().is_some_and(|text| text
                .starts_with(&prompt)
                && text.contains("queued-reference-content")))
    );
}

fn text_reply(text: &str, finish: &str) -> Completion {
    Completion {
        text: text.to_owned(),
        finish_reason: finish.to_owned(),
        ..Completion::default()
    }
}

fn tool_reply(id: &str, name: &str, arguments: &str) -> Completion {
    Completion {
        tool_calls: vec![ToolCall {
            id: id.to_owned(),
            name: name.to_owned(),
            arguments: arguments.to_owned(),
        }],
        finish_reason: "tool_calls".to_owned(),
        ..Completion::default()
    }
}

fn yolo() -> RunOptions {
    RunOptions {
        auto_approve: true,
        ..RunOptions::default()
    }
}

#[test]
fn parallel_history_survives_empty_retry_and_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("state.sqlite");
    let runtime = Runtime::new(SqliteStore::open(&db).unwrap());
    let id = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let batch = Completion {
        tool_calls: ["a", "b", "c"]
            .map(|id| ToolCall {
                id: id.into(),
                name: "list_dir".into(),
                arguments: r#"{"path":"."}"#.into(),
            })
            .to_vec(),
        finish_reason: "tool_calls".into(),
        ..Default::default()
    };
    let recorder = Recorder::install(
        &runtime,
        vec![batch, text_reply("", "stop"), text_reply("done", "stop")],
        None,
    );
    runtime
        .run_foreground(&id, "list", &CancelToken::new(), &yolo())
        .unwrap();
    let check = |request: &CompletionRequest| {
        let calls: Vec<_> = request
            .messages
            .iter()
            .filter_map(|m| m.tool_calls.as_ref())
            .filter(|v| !v.is_empty())
            .collect();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].len(), 3);
        assert_eq!(
            request
                .messages
                .iter()
                .filter_map(|m| m.tool_call_id.as_deref())
                .collect::<Vec<_>>(),
            ["a", "b", "c"]
        );
    };
    {
        let requests = recorder.requests.lock().unwrap();
        assert_eq!(requests.len(), 3);
        check(&requests[1]);
        check(&requests[2]);
    }
    let events = runtime.events(&id).unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|e| e.event_type == "tool.completed")
            .count(),
        3
    );
    assert_eq!(
        events
            .iter()
            .filter(|e| e.event_type == "retry.started")
            .count(),
        1
    );
    drop(runtime);
    let reopened = Runtime::new(SqliteStore::open(&db).unwrap());
    let recorder = Recorder::install(&reopened, vec![text_reply("follow-up", "stop")], None);
    reopened
        .run_foreground(&id, "continue", &CancelToken::new(), &yolo())
        .unwrap();
    check(&recorder.requests.lock().unwrap()[0]);
}

#[test]
fn approval_required_call_does_not_discard_other_calls_in_the_batch() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = RuntimeConfig::legacy();
    config.web_profile_lock = false;
    let runtime = Runtime::with_config(SqliteStore::open_in_memory().unwrap(), config);
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let run_id = RunId::generate();
    let turn_id = TurnId::generate();
    runtime
        .emit(
            &session,
            Some(&run_id),
            Some(&turn_id),
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: Some("auto".to_owned()),
            }),
        )
        .unwrap();
    let backend = LocalBackend::new(Policy::with_mode(dir.path(), PermissionMode::Auto).unwrap());
    runtime
        .set_permission_mode(&session, PermissionMode::Auto, "test")
        .unwrap();
    let calls = vec![
        ToolCall {
            id: "push-call".to_owned(),
            name: "shell".to_owned(),
            arguments: json!({"command":"cargo test --help"}).to_string(),
        },
        ToolCall {
            id: "write-call".to_owned(),
            name: "write_file".to_owned(),
            arguments: json!({"path":"result.txt","contents":"local work completed"}).to_string(),
        },
    ];

    *runtime.test_provider.lock().unwrap() =
        Some(std::sync::Arc::new(Recorder::new(vec![text_reply(
            "ASK", "stop",
        )])));
    let result = runtime.dispatch_batch(
        &session,
        &run_id,
        &turn_id,
        &backend,
        &calls,
        &RunOptions {
            permission: Some(PermissionMode::Auto),
            interactive: false,
            ..RunOptions::default()
        },
        &CancelToken::new(),
        Mode::Code,
        None,
        &[],
        dir.path().to_str().unwrap(),
        false,
    );
    assert!(result.is_ok());
    assert_eq!(
        std::fs::read_to_string(dir.path().join("result.txt")).unwrap(),
        "local work completed"
    );
    let events = runtime.events(&session).unwrap();
    assert!(events.iter().any(|event| {
        event.event_type == "permission.reviewed"
            && event.payload["capability"] == "shell"
            && event.payload["decision"] == "ask"
    }));
    assert!(events.iter().any(|event| {
        event.event_type == "tool.failed" && event.payload["call_id"] == "push-call"
    }));
    assert!(events.iter().any(|event| {
        event.event_type == "tool.completed" && event.payload["call_id"] == "write-call"
    }));
}

#[test]
fn cancel_empty_response_backoff() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let id = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(&runtime, vec![text_reply("", "stop")], None);
    let cancel = CancelToken::new();
    let token = cancel.clone();
    let rx = runtime.subscribe();
    let watcher = std::thread::spawn(move || {
        while let Ok(event) = rx.recv_timeout(std::time::Duration::from_secs(3)) {
            if event.event_type == "retry.started" {
                token.cancel();
                return;
            }
        }
        panic!("missing retry");
    });
    let _ = runtime.run_foreground(&id, "hello", &cancel, &yolo());
    watcher.join().unwrap();
    assert_eq!(recorder.requests.lock().unwrap().len(), 1);
    assert!(
        runtime
            .events(&id)
            .unwrap()
            .iter()
            .any(|e| e.event_type == "run.cancelled")
    );
}

#[test]
fn empty_response_exhaustion_fails_run() {
    // Keep the retry budget local to this test without mutating the shared environment.
    if retry::max_retries() != 1 {
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "coordinator::tests::empty_response_exhaustion_fails_run",
            ])
            .env("BLORA_MAX_RETRIES", "1")
            .status()
            .unwrap();
        assert!(status.success());
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let id = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let attempts = retry::max_retries() as usize + 1;
    let recorder = Recorder::install(&runtime, vec![text_reply("", "stop"); attempts], None);
    assert!(
        runtime
            .run_foreground(&id, "hello", &CancelToken::new(), &yolo())
            .is_err()
    );
    assert_eq!(recorder.requests.lock().unwrap().len(), attempts);
    let events = runtime.events(&id).unwrap();
    assert!(events.iter().any(|e| e.event_type == "run.failed"));
    assert!(!events.iter().any(|e| e.event_type == "run.completed"));
    let replay = runtime.replay_session(&id).unwrap();
    assert!(replay.transcript.iter().any(|item| matches!(item,
        TranscriptItem::System { summary, .. } if summary.starts_with("run failed:") && summary.contains("模型未返回正文或工具调用")
    )));
}

#[test]
fn synchronous_subagent_spawns_overlap_and_record_results_in_call_order() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, Instant};

    #[derive(Default)]
    struct ConcurrentChildren {
        parent_turns: AtomicUsize,
        children_started: AtomicUsize,
    }
    impl Provider for ConcurrentChildren {
        fn name(&self) -> &str {
            "scripted"
        }

        fn complete(
            &self,
            request: &CompletionRequest,
            _cancel: &CancelToken,
            _on_event: &mut dyn FnMut(StreamEvent) -> Result<()>,
        ) -> Result<Completion> {
            let child = request.messages.iter().any(|message| {
                message.role == "user"
                    && message
                        .content
                        .as_deref()
                        .is_some_and(|content| content.contains("child-batch-marker"))
            });
            if child {
                self.children_started.fetch_add(1, Ordering::SeqCst);
                let deadline = Instant::now() + Duration::from_secs(3);
                while self.children_started.load(Ordering::SeqCst) < 2 {
                    if Instant::now() >= deadline {
                        return Err(BloraError::Other("children ran sequentially".to_owned()));
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                return Ok(text_reply("child done", "stop"));
            }
            if self.parent_turns.fetch_add(1, Ordering::SeqCst) != 0 {
                return Ok(text_reply("parent done", "stop"));
            }
            Ok(Completion {
                    tool_calls: ["first", "second"].map(|id| ToolCall {
                        id: id.to_owned(),
                        name: "subagent".to_owned(),
                        arguments: json!({"action":"spawn", "role":"research", "prompt":"child-batch-marker", "background":false}).to_string(),
                    }).into(),
                    finish_reason: "tool_calls".to_owned(),
                    ..Completion::default()
                })
        }
    }

    let workspace = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let parent = session(&runtime, Mode::Agent, workspace.path().to_str().unwrap());
    *runtime.test_provider.lock().unwrap() =
        Some(std::sync::Arc::new(ConcurrentChildren::default()));
    runtime
        .run_foreground(
            &parent,
            "run two independent tasks",
            &CancelToken::new(),
            &yolo(),
        )
        .unwrap();
    let agents = runtime.list_subagents(&parent).unwrap();
    assert_eq!(agents.len(), 2);
    assert!(
        agents.iter().all(|agent| agent.status == "completed"),
        "{agents:?}"
    );
    let events = runtime.events(&parent).unwrap();
    let results = events
        .iter()
        .filter(|event| {
            event.event_type == "tool.output"
                && matches!(event.payload["call_id"].as_str(), Some("first" | "second"))
        })
        .map(|event| event.payload["call_id"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(results, ["first", "second"]);
}

#[test]
fn cancelling_subagent_does_not_cancel_parent_run_token() {
    struct WaitCancel;
    impl Provider for WaitCancel {
        fn name(&self) -> &str {
            "scripted"
        }
        fn complete(
            &self,
            _request: &CompletionRequest,
            cancel: &CancelToken,
            _on_event: &mut dyn FnMut(StreamEvent) -> Result<()>,
        ) -> Result<Completion> {
            while !cancel.is_cancelled() {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            Err(BloraError::Cancelled)
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let parent = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    *runtime.test_provider.lock().unwrap() = Some(std::sync::Arc::new(WaitCancel));
    let parent_cancel = CancelToken::new();
    let child_parent = parent_cancel.clone();
    let child_session = parent.clone();
    std::thread::scope(|scope| {
        let running = scope.spawn(|| {
            runtime.spawn_subagent(&child_session, "code", "wait", &yolo(), &child_parent)
        });
        let agent = loop {
            let rows = runtime.list_subagents(&parent).unwrap();
            if let Some(agent) = rows.into_iter().find(|a| a.status == "running") {
                break agent;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        };
        runtime.cancel_subagent(&agent.id).unwrap();
        let report = running.join().unwrap().unwrap();
        assert!(report.contains("status=\"cancelled\""), "{report}");
    });
    assert!(!parent_cancel.is_cancelled());
    assert_eq!(
        runtime
            .get_subagent(&runtime.list_subagents(&parent).unwrap()[0].id)
            .unwrap()
            .status,
        "cancelled"
    );
}

#[test]
fn cross_process_agent_cancel_is_polled_by_owner() {
    struct WaitCancel;
    impl Provider for WaitCancel {
        fn name(&self) -> &str {
            "scripted"
        }
        fn complete(
            &self,
            _request: &CompletionRequest,
            cancel: &CancelToken,
            _on_event: &mut dyn FnMut(StreamEvent) -> Result<()>,
        ) -> Result<Completion> {
            while !cancel.is_cancelled() {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            Err(BloraError::Cancelled)
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("state.sqlite");
    let owner = Runtime::new(SqliteStore::open(&path).unwrap());
    let controller = Runtime::new(SqliteStore::open(&path).unwrap());
    let parent = session(&owner, Mode::Code, dir.path().to_str().unwrap());
    *owner.test_provider.lock().unwrap() = Some(std::sync::Arc::new(WaitCancel));
    std::thread::scope(|scope| {
        let handle = scope
            .spawn(|| owner.spawn_subagent(&parent, "code", "wait", &yolo(), &CancelToken::new()));
        let agent = loop {
            let rows = controller.list_subagents(&parent).unwrap();
            if let Some(agent) = rows.into_iter().find(|a| a.status == "running") {
                break agent;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        };
        controller.cancel_subagent(&agent.id).unwrap();
        let output = handle.join().unwrap().unwrap();
        assert!(output.contains("status=\"cancelled\""), "{output}");
        assert_eq!(
            controller.get_subagent(&agent.id).unwrap().status,
            "cancelled"
        );
    });
}

#[test]
fn length_stop_is_continued_without_logging_the_nudge() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            text_reply("part one ", "length"),
            text_reply("part two", "stop"),
        ],
        None,
    );
    runtime
        .run(
            &session,
            "write a long answer",
            &CancelToken::new(),
            &yolo(),
        )
        .unwrap();
    let requests = recorder.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    let last = requests[1].messages.last().unwrap();
    assert_eq!(last.content.as_deref(), Some(CONTINUE_PROMPT));
    let events = runtime.events(&session).unwrap();
    let logged = blora_context::compile_transcript(&events).unwrap();
    assert!(
        !logged
            .iter()
            .any(|m| m.content.as_deref() == Some(CONTINUE_PROMPT)),
        "continuation nudge stays out of the event log"
    );
    assert!(
        runtime
            .show_session(&session)
            .unwrap()
            .runs
            .iter()
            .any(|run| run.status.as_str() == "completed")
    );
}

#[test]
fn turn_limit_review_can_extend_the_same_run() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply("c1", "list_dir", "{}"),
            tool_reply("c2", "glob", r#"{"pattern":"*.rs"}"#),
            text_reply(
                r#"{"action":"continue","additional_turns":2,"summary":"Continuing valid progress."}"#,
                "stop",
            ),
            text_reply("Progress continues.", "stop"),
        ],
        None,
    );
    *recorder.limit_review.lock().unwrap() = Some(text_reply(
        r#"{"status":"normal","diagnosis":"making progress","suggested_turns":2}"#,
        "stop",
    ));
    let options = RunOptions {
        max_turns: 2,
        ..yolo()
    };
    let run_id = runtime
        .run(&session, "do a big job", &CancelToken::new(), &options)
        .unwrap();
    let events = runtime.events(&session).unwrap();
    let run = runtime
        .show_session(&session)
        .unwrap()
        .runs
        .into_iter()
        .find(|run| run.id == run_id)
        .unwrap();
    assert_eq!(run.status.as_str(), "completed", "events: {events:?}");
    let parent_run_turns = events
        .iter()
        .filter(|event| event.run_id.as_ref() == Some(&run_id))
        .filter(|event| event.event_type == "model.response.completed")
        .count();
    assert_eq!(parent_run_turns, 3, "events: {events:?}");
    assert!(events.iter().any(|event| {
        event.event_type == "subagent.spawned"
            && event
                .payload
                .get("role")
                .and_then(serde_json::Value::as_str)
                == Some("limit_review")
    }));
    let requests = recorder.requests.lock().unwrap();
    assert_eq!(requests.len(), 4);
}

#[test]
fn cancellation_during_last_completion_cancels_run_without_limit_review() {
    struct BlockingCancelProvider {
        started: std::sync::mpsc::Sender<()>,
        release: Mutex<std::sync::mpsc::Receiver<()>>,
    }

    impl Provider for BlockingCancelProvider {
        fn name(&self) -> &str {
            "scripted"
        }

        fn complete(
            &self,
            _request: &CompletionRequest,
            cancel: &CancelToken,
            _on_event: &mut dyn FnMut(StreamEvent) -> Result<()>,
        ) -> Result<Completion> {
            self.started.send(()).unwrap();
            self.release.lock().unwrap().recv().unwrap();
            assert!(cancel.is_cancelled());
            Err(BloraError::Cancelled)
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let cancel = CancelToken::new();
    let (started_tx, started_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    *runtime.test_provider.lock().unwrap() = Some(std::sync::Arc::new(BlockingCancelProvider {
        started: started_tx,
        release: Mutex::new(release_rx),
    }));

    std::thread::scope(|scope| {
        let worker = scope.spawn(|| {
            runtime.run(
                &session,
                "cancel at the turn boundary",
                &cancel,
                &RunOptions {
                    max_turns: 1,
                    ..yolo()
                },
            )
        });
        started_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        cancel.cancel();
        release_tx.send(()).unwrap();
        assert!(matches!(worker.join().unwrap(), Err(BloraError::Cancelled)));
    });

    let projection = runtime.show_session(&session).unwrap();
    assert_eq!(projection.runs.last().unwrap().status.as_str(), "cancelled");
    assert!(!runtime.events(&session).unwrap().iter().any(|event| {
        event.event_type == "subagent.spawned"
            && event
                .payload
                .get("role")
                .and_then(serde_json::Value::as_str)
                == Some("limit_review")
    }));
}

#[test]
fn nested_run_turn_limit_does_not_spawn_limit_reviewer() {
    struct NestedTurnProvider {
        runtime: Runtime,
        calls: AtomicU32,
        parent_calls: AtomicU32,
    }

    impl Provider for NestedTurnProvider {
        fn name(&self) -> &str {
            "scripted"
        }

        fn complete(
            &self,
            request: &CompletionRequest,
            _cancel: &CancelToken,
            _on_event: &mut dyn FnMut(StreamEvent) -> Result<()>,
        ) -> Result<Completion> {
            let session_id = SessionId::parse(request.cache_key.as_deref().unwrap()).unwrap();
            let is_child = self.runtime.session_depth(&session_id).unwrap() > 0;
            if !is_child && self.parent_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                return Ok(Completion {
                    tool_calls: vec![ToolCall {
                        id: "spawn-child".to_owned(),
                        name: "subagent".to_owned(),
                        arguments: json!({
                            "action": "spawn",
                            "role": "research",
                            "prompt": "inspect the task",
                            "background": false
                        })
                        .to_string(),
                    }],
                    finish_reason: "tool_calls".to_owned(),
                    ..Completion::default()
                });
            }
            if !is_child {
                return Ok(text_reply("Parent completed.", "stop"));
            }
            let turn = self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(Completion {
                tool_calls: vec![ToolCall {
                    id: format!("child-work-{turn}"),
                    name: "list_dir".to_owned(),
                    arguments: "{}".to_owned(),
                }],
                finish_reason: "tool_calls".to_owned(),
                ..Completion::default()
            })
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let parent = session(&runtime, Mode::Agent, dir.path().to_str().unwrap());
    *runtime.test_provider.lock().unwrap() = Some(std::sync::Arc::new(NestedTurnProvider {
        runtime: runtime.clone(),
        calls: AtomicU32::new(0),
        parent_calls: AtomicU32::new(0),
    }));
    runtime
        .run(
            &parent,
            "delegate a limited child task",
            &CancelToken::new(),
            &RunOptions {
                max_turns: 2,
                ..yolo()
            },
        )
        .unwrap();

    let children = runtime.list_subagents(&parent).unwrap();
    assert_eq!(children.len(), 1);
    let child_events = runtime.events(&children[0].child_session_id).unwrap();
    assert!(
        child_events
            .iter()
            .any(|event| event.event_type == "run.paused")
    );
    assert!(!child_events.iter().any(|event| {
        event.event_type == "subagent.spawned"
            && event
                .payload
                .get("role")
                .and_then(serde_json::Value::as_str)
                == Some("limit_review")
    }));
}

#[test]
fn turn_limit_is_reviewed_again_after_each_extension() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply("first-work", "list_dir", "{}"),
            tool_reply("second-work", "list_dir", "{}"),
            text_reply(
                r#"{"action":"continue","additional_turns":1,"summary":"The work is still making progress."}"#,
                "stop",
            ),
        ],
        None,
    );
    *recorder.limit_review.lock().unwrap() = Some(text_reply(
        r#"{"status":"normal","diagnosis":"making progress","suggested_turns":1}"#,
        "stop",
    ));
    let run_id = runtime
        .run(
            &session,
            "keep working",
            &CancelToken::new(),
            &RunOptions {
                max_turns: 1,
                ..yolo()
            },
        )
        .unwrap();
    let events = runtime.events(&session).unwrap();
    let reviewers = events
        .iter()
        .filter(|event| event.event_type == "subagent.spawned")
        .filter(|event| {
            event
                .payload
                .get("role")
                .and_then(serde_json::Value::as_str)
                == Some("limit_review")
        })
        .count();
    assert_eq!(reviewers, 2, "events: {events:?}");
    let parent_turns = events
        .iter()
        .filter(|event| event.run_id.as_ref() == Some(&run_id))
        .filter(|event| event.event_type == "model.response.completed")
        .count();
    assert_eq!(parent_turns, 3, "events: {events:?}");
    let run = runtime
        .show_session(&session)
        .unwrap()
        .runs
        .into_iter()
        .find(|run| run.id == run_id)
        .unwrap();
    assert_eq!(run.status.as_str(), "completed");
}

#[test]
fn abnormal_limit_review_lets_main_model_continue_from_existing_transcript() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply("initial-work", "list_dir", "{}"),
            text_reply(
                r#"{"action":"continue","additional_turns":2,"summary":"Continue from the existing work."}"#,
                "stop",
            ),
            text_reply("Finished from the existing context.", "stop"),
        ],
        None,
    );
    *recorder.limit_review.lock().unwrap() = Some(text_reply(
        r#"<subagent role="limit_review" status="completed">
{"status":"abnormal","diagnosis":"review could not establish progress","suggested_turns":0}
</subagent>"#,
        "stop",
    ));
    let run_id = runtime
        .run(
            &session,
            "continue the task",
            &CancelToken::new(),
            &RunOptions {
                max_turns: 1,
                ..yolo()
            },
        )
        .unwrap();
    let projection = runtime.show_session(&session).unwrap();
    let run = projection.runs.iter().find(|run| run.id == run_id).unwrap();
    assert_eq!(
        run.status.as_str(),
        "completed",
        "transcript: {:?}",
        projection.transcript
    );
    assert!(recorder.requests.lock().unwrap().iter().any(|request| {
        request.tools.is_empty()
            && request.messages.iter().any(|message| {
                message.content.as_deref().is_some_and(|text| {
                    text.contains("Subagent report:") && text.contains("status\":\"abnormal")
                })
            })
    }));
}

#[test]
fn invalid_limit_review_pauses_without_calling_main_model() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![tool_reply("initial-work", "list_dir", "{}")],
        None,
    );
    *recorder.limit_review.lock().unwrap() = Some(text_reply(
        "the reviewer did not return a wrapped report",
        "stop",
    ));

    let run_id = runtime
        .run(
            &session,
            "continue the task",
            &CancelToken::new(),
            &RunOptions {
                max_turns: 1,
                ..yolo()
            },
        )
        .unwrap();

    let projection = runtime.show_session(&session).unwrap();
    let run = projection.runs.iter().find(|run| run.id == run_id).unwrap();
    assert_eq!(run.status.as_str(), "paused");
    assert_eq!(
        runtime
            .events(&session)
            .unwrap()
            .iter()
            .filter(|event| {
                event.run_id.as_ref() == Some(&run_id) && event.event_type == "model.requested"
            })
            .count(),
        1,
        "only the original parent model turn should be requested"
    );
    assert!(!recorder.requests.lock().unwrap().iter().any(|request| {
        request.messages.iter().any(|message| {
            message
                .content
                .as_deref()
                .is_some_and(|text| text.contains("Subagent report:"))
        })
    }));
}

#[test]
fn turn_limit_review_parses_subagent_wrapper_and_rejects_unhealthy_reports() {
    assert_eq!(
        Runtime::parse_healthy_review_for_test(
            "<subagent role=\"limit_review\" status=\"completed\">\n{\"status\":\"normal\",\"diagnosis\":\"progress\",\"suggested_turns\":7}\n</subagent>"
        ),
        Some(7)
    );
    assert_eq!(
        Runtime::parse_healthy_review_for_test(
            "<subagent role=\"limit_review\" status=\"completed\">\n{\"status\":\"normal\",\"diagnosis\":\"progress\",\"suggested_turns\":3}\n\n[full transcript: child session ses_test]"
        ),
        Some(3)
    );
    assert_eq!(
        Runtime::parse_healthy_review_for_test(
            "<subagent role=\"limit_review\" status=\"completed\" workspace=\"shared\" turns=\"1\" tokens=\"0\">\n{\"status\":\"normal\",\"diagnosis\":\"progress\",\"suggested_turns\":3}\n\n[full transcript: child session ses_test]\n</subagent>"
        ),
        Some(3)
    );
    assert_eq!(
        Runtime::parse_healthy_review_for_test(
            "<subagent role=\"limit_review\" status=\"failed\">\n{\"status\":\"normal\",\"suggested_turns\":7}\n</subagent>"
        ),
        None
    );
    assert_eq!(
        Runtime::parse_healthy_review_for_test(
            "<subagent>\n{\"status\":\"abnormal\",\"suggested_turns\":5}\n</subagent>"
        ),
        None
    );
    assert_eq!(
        Runtime::parse_healthy_review_for_test(
            "<subagent role=\"limit_review\" status=\"completed\">\n{\"status\":\"normal\",\"diagnosis\":\"progress\",\"suggested_turns\":0}\n</subagent>"
        ),
        None
    );
}

#[test]
fn turn_limit_review_pauses_with_main_model_summary_when_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply("initial-work", "list_dir", r#"{"path":"."}"#),
            text_reply(
                r#"{"action":"stop","additional_turns":0,"summary":"Blocked on missing input."}"#,
                "stop",
            ),
        ],
        None,
    );
    *recorder.limit_review.lock().unwrap() = Some(text_reply(
        r#"<subagent role="limit_review" status="completed">
{"status":"abnormal","diagnosis":"blocked","suggested_turns":0}
</subagent>"#,
        "stop",
    ));
    let run_id = runtime
        .run(
            &session,
            "do a big job",
            &CancelToken::new(),
            &RunOptions {
                max_turns: 1,
                ..yolo()
            },
        )
        .unwrap();
    let run = runtime
        .show_session(&session)
        .unwrap()
        .runs
        .into_iter()
        .find(|run| run.id == run_id)
        .unwrap();
    assert_eq!(run.status.as_str(), "paused");
    assert!(recorder.requests.lock().unwrap().iter().any(|request| {
        request.tools.is_empty()
            && request.messages.iter().any(|message| {
                message
                    .content
                    .as_deref()
                    .is_some_and(|text| text.contains("Subagent report:"))
            })
    }));
    let transcript = runtime.show_session(&session).unwrap().transcript;
    assert!(transcript.iter().any(|item| {
        matches!(
            item,
            TranscriptItem::Assistant { text, .. }
                if text == "Blocked on missing input."
        )
    }));
}

#[test]
fn invalid_turn_limit_decision_pauses_without_an_extra_model_turn() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply("initial-work", "list_dir", "{}"),
            text_reply("not valid decision json", "stop"),
        ],
        None,
    );
    *recorder.limit_review.lock().unwrap() = Some(text_reply(
        r#"<subagent role="limit_review" status="completed">
{"status":"abnormal","diagnosis":"uncertain","suggested_turns":0}
</subagent>"#,
        "stop",
    ));
    let run_id = runtime
        .run(
            &session,
            "continue this task",
            &CancelToken::new(),
            &RunOptions {
                max_turns: 1,
                ..yolo()
            },
        )
        .unwrap();
    let projection = runtime.show_session(&session).unwrap();
    assert_eq!(
        projection
            .runs
            .iter()
            .find(|run| run.id == run_id)
            .unwrap()
            .status
            .as_str(),
        "paused"
    );
    let requests = recorder.requests.lock().unwrap();
    assert!(requests.iter().any(|request| {
        request.tools.is_empty()
            && request.messages.iter().any(|message| {
                message
                    .content
                    .as_deref()
                    .is_some_and(|text| text.contains("Subagent report:"))
            })
    }));
    let events = runtime.events(&session).unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|event| {
                event.run_id.as_ref() == Some(&run_id) && event.event_type == "model.requested"
            })
            .count(),
        1
    );
}

#[test]
fn continuation_decision_without_summary_pauses_run() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply("initial-work", "list_dir", "{}"),
            text_reply(r#"{"action":"continue","additional_turns":2}"#, "stop"),
        ],
        None,
    );
    *recorder.limit_review.lock().unwrap() = Some(text_reply(
        r#"<subagent role="limit_review" status="completed">
{"status":"abnormal","diagnosis":"uncertain","suggested_turns":0}
</subagent>"#,
        "stop",
    ));

    let run_id = runtime
        .run(
            &session,
            "continue the task",
            &CancelToken::new(),
            &RunOptions {
                max_turns: 1,
                ..yolo()
            },
        )
        .unwrap();

    let projection = runtime.show_session(&session).unwrap();
    assert_eq!(
        projection
            .runs
            .iter()
            .find(|run| run.id == run_id)
            .unwrap()
            .status
            .as_str(),
        "paused"
    );
    assert!(!projection.transcript.iter().any(|item| {
        matches!(item, TranscriptItem::Assistant { text, .. } if text.contains("summary"))
    }));
}

#[test]
fn zero_turn_review_suggestion_is_delegated_to_main_model() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply("zero-budget-work", "list_dir", r#"{"path":"."}"#),
            text_reply(
                r#"{"action":"stop","additional_turns":0,"summary":"The work is complete."}"#,
                "stop",
            ),
        ],
        None,
    );
    *recorder.limit_review.lock().unwrap() = Some(text_reply(
        r#"{"status":"normal","diagnosis":"work is done","suggested_turns":0}"#,
        "stop",
    ));
    runtime
        .run(
            &session,
            "do a big job",
            &CancelToken::new(),
            &RunOptions {
                max_turns: 1,
                ..yolo()
            },
        )
        .unwrap();
    assert!(
        runtime
            .show_session(&session)
            .unwrap()
            .runs
            .iter()
            .any(|run| run.status.as_str() == "paused"),
        "events: {:?}",
        runtime
            .events(&session)
            .unwrap()
            .iter()
            .map(|event| event.event_type.as_str())
            .collect::<Vec<_>>()
    );
    let events = runtime.events(&session).unwrap();
    assert!(events.iter().any(|event| {
        event.event_type == "subagent.spawned"
            && event
                .payload
                .get("role")
                .and_then(serde_json::Value::as_str)
                == Some("limit_review")
    }));
    assert!(
        events.iter().any(|event| {
            event.event_type == "run.paused" && event.payload["reason"] == "The work is complete."
        }),
        "events: {events:?}"
    );
}

#[test]
fn malformed_tool_arguments_return_a_correctable_error() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.txt"), "hello").unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply("bad", "read_file", r#"{"path": "a.txt""#),
            text_reply("fixed", "stop"),
        ],
        None,
    );
    runtime
        .run(&session, "read it", &CancelToken::new(), &yolo())
        .unwrap();
    let requests = recorder.requests.lock().unwrap();
    let tool = requests[1]
        .messages
        .iter()
        .rev()
        .find(|m| m.role == "tool")
        .unwrap();
    let text = tool.content.as_deref().unwrap();
    assert!(text.contains("invalid tool arguments"), "{text}");
    assert!(text.contains(r#""path": "a.txt""#));
}

#[test]
fn length_truncated_tool_arguments_fail_closed_and_continue() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.txt"), "hello").unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let truncated = Completion {
        tool_calls: vec![ToolCall {
            id: "t1".into(),
            name: "read_file".into(),
            arguments: r#"{"path": "a.txt""#.into(),
        }],
        finish_reason: "length".into(),
        ..Default::default()
    };
    let recorder = Recorder::install(
        &runtime,
        vec![
            truncated.clone(),
            truncated,
            tool_reply("ok", "read_file", r#"{"path": "a.txt"}"#),
            text_reply("done", "stop"),
        ],
        None,
    );
    runtime
        .run(&session, "read it", &CancelToken::new(), &yolo())
        .unwrap();
    let requests = recorder.requests.lock().unwrap();
    assert_eq!(requests.len(), 4);
    // The truncated batch was never executed: no read_file output for its id,
    // only the truncation guidance.
    let tool = requests[1]
        .messages
        .iter()
        .rev()
        .find(|m| m.role == "tool")
        .unwrap();
    let text = tool.content.as_deref().unwrap();
    assert!(text.contains("[truncated]"), "{text}");
    assert!(text.contains("apply_patch"), "{text}");
    assert!(
        requests[1]
            .messages
            .iter()
            .rev()
            .find(|m| m.role == "tool")
            .map(|m| m.tool_call_id.as_deref() == Some("t1"))
            .unwrap_or(false),
        "failure output references the truncated call id"
    );
}

#[test]
fn malformed_tool_arguments_still_dispatch_when_finish_reason_is_tool_calls() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.txt"), "hello").unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            Completion {
                tool_calls: vec![ToolCall {
                    id: "bad".into(),
                    name: "read_file".into(),
                    arguments: r#"{"path": "a.txt""#.into(),
                }],
                finish_reason: "tool_calls".into(),
                ..Default::default()
            },
            text_reply("fixed", "stop"),
        ],
        None,
    );
    runtime
        .run(&session, "read it", &CancelToken::new(), &yolo())
        .unwrap();
    let requests = recorder.requests.lock().unwrap();
    let tool = requests[1]
        .messages
        .iter()
        .rev()
        .find(|m| m.role == "tool")
        .unwrap();
    let text = tool.content.as_deref().unwrap();
    assert!(text.contains("invalid tool arguments"), "{text}");
}

#[test]
fn custom_role_applies_input_and_output_limits_to_child_requests() {
    let workspace = tempfile::tempdir().unwrap();
    let roles = workspace.path().join(".blora/agents");
    std::fs::create_dir_all(&roles).unwrap();
    std::fs::write(
        roles.join("limited.md"),
        "---\nmax_input_tokens: 1\nmax_output_tokens: 70\n---\nTest role.",
    )
    .unwrap();
    std::fs::write(
        roles.join("cap.md"),
        "---\nmax_output_tokens: 70\n---\nTest role.",
    )
    .unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let parent = session(&runtime, Mode::Code, workspace.path().to_str().unwrap());
    let recorder = Recorder::install(&runtime, vec![text_reply("complete", "stop")], None);
    let limited = runtime
        .spawn_subagent(
            &parent,
            "limited",
            "reject input",
            &yolo(),
            &CancelToken::new(),
        )
        .unwrap();
    assert!(limited.contains("input exceeds role budget"), "{limited}");
    assert!(recorder.requests.lock().unwrap().is_empty());
    runtime
        .spawn_subagent(
            &parent,
            "cap",
            "send capped request",
            &yolo(),
            &CancelToken::new(),
        )
        .unwrap();
    let requests = recorder.requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].max_output_tokens, Some(70));
}

#[test]
fn role_tool_policy_rejects_calls_before_execution_and_filters_declarations() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("secret.txt"), "must not be read").unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply("forbidden", "read_file", r#"{"path":"secret.txt"}"#),
            tool_reply("unknown", "not_a_registered_tool", r#"{}"#),
            text_reply("policy observed", "stop"),
        ],
        None,
    );
    let options = RunOptions {
        tool_allowlist: Some(["read_file".to_owned()].into_iter().collect()),
        tool_denylist: ["read_file".to_owned()].into_iter().collect(),
        ..yolo()
    };
    runtime
        .run(
            &session,
            "attempt denied tools",
            &CancelToken::new(),
            &options,
        )
        .unwrap();

    let events = runtime.events(&session).unwrap();
    let failures = events
        .iter()
        .filter(|event| event.event_type == "tool.failed")
        .map(|event| event.payload["error"].as_str().unwrap().to_owned())
        .collect::<Vec<_>>();
    assert_eq!(failures.len(), 2);
    assert!(
        failures
            .iter()
            .all(|error| error.contains("not enabled for this agent"))
    );
    assert!(events.iter().all(|event| {
        !matches!(event.event_type.as_str(), "tool.started" | "tool.completed")
            || !matches!(
                event.payload["tool"].as_str(),
                Some("read_file" | "not_a_registered_tool")
            )
    }));
    let requests = recorder.requests.lock().unwrap();
    assert!(
        requests[0]
            .tools
            .iter()
            .all(|tool| tool.name != "read_file")
    );
}

#[test]
fn role_tool_policy_is_identical_on_resumed_runs() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply("denied", "shell", r#"{"command":"echo escaped"}"#),
            text_reply("denied as configured", "stop"),
        ],
        None,
    );
    runtime
        .run(
            &session,
            "resume with policy",
            &CancelToken::new(),
            &RunOptions {
                tool_denylist: ["shell".to_owned()].into_iter().collect(),
                ..yolo()
            },
        )
        .unwrap();
    assert!(runtime.events(&session).unwrap().iter().any(|event| {
        event.event_type == "tool.failed"
            && event.payload["tool"] == "shell"
            && event.payload["error"]
                .as_str()
                .is_some_and(|error| error.contains("not enabled for this agent"))
    }));
    assert!(
        recorder.requests.lock().unwrap()[0]
            .tools
            .iter()
            .all(|tool| tool.name != "shell")
    );
}

#[test]
fn reasoning_is_recorded_but_not_replayed() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![text_reply("answer", "stop"), text_reply("again", "stop")],
        Some("SECRET-THOUGHTS"),
    );
    runtime
        .run(&session, "think", &CancelToken::new(), &yolo())
        .unwrap();
    let events = runtime.events(&session).unwrap();
    assert!(events.iter().any(|e| e.event_type == "assistant.reasoning"));
    runtime
        .run(&session, "next", &CancelToken::new(), &yolo())
        .unwrap();
    let requests = recorder.requests.lock().unwrap();
    assert!(!requests[1].messages.iter().any(|m| {
        m.content
            .as_deref()
            .is_some_and(|c| c.contains("SECRET-THOUGHTS"))
    }));
}

#[test]
fn open_plan_and_declared_tools_reach_the_prompt() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply(
                "p",
                "update_plan",
                &json!({"steps": [
                    {"title": "inspect", "status": "done"},
                    {"title": "patch parser", "status": "in_progress"}
                ]})
                .to_string(),
            ),
            text_reply("ok", "stop"),
        ],
        None,
    );
    let options = RunOptions {
        read_only: true,
        ..RunOptions::default()
    };
    runtime
        .run(&session, "plan it", &CancelToken::new(), &options)
        .unwrap();
    let requests = recorder.requests.lock().unwrap();
    let env = requests[1]
        .messages
        .iter()
        .filter_map(|m| m.content.as_deref())
        .find(|c| c.starts_with("<environment_context>"))
        .unwrap();
    assert!(env.contains("[>] patch parser"), "{env}");
    let context = requests[0].messages[1].content.as_deref().unwrap();
    assert!(context.contains("read_file"));
    assert!(
        !context.contains("write_file"),
        "read-only runs list only read-only tools"
    );
}

#[test]
fn ask_user_waits_for_an_answer_in_interactive_runs() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = std::sync::Arc::new(Runtime::new(SqliteStore::open_in_memory().unwrap()));
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply(
                "q1",
                "ask_user",
                r#"{"question":"Which database?","options":["SQLite","Postgres"]}"#,
            ),
            text_reply("Using Postgres.", "stop"),
        ],
        None,
    );
    let worker = {
        let runtime = runtime.clone();
        let session = session.clone();
        std::thread::spawn(move || {
            runtime.run(
                &session,
                "set up storage",
                &CancelToken::new(),
                &RunOptions {
                    interactive: true,
                    ..yolo()
                },
            )
        })
    };
    let pending = loop {
        if let Some(pending) = runtime.show_session(&session).unwrap().pending_input {
            break pending;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    };
    assert_eq!(
        pending.options,
        vec![
            "SQLite".to_owned(),
            "Postgres".to_owned(),
            "其他".to_owned()
        ]
    );
    assert_eq!(pending.questions[0].kind, "single");
    assert!(pending.questions[0].options.last().unwrap().other);
    let projection = runtime.show_session(&session).unwrap();
    assert_eq!(
        projection.runs.last().unwrap().status,
        blora_types::RunStatus::WaitingInput
    );
    assert!(
        runtime
            .answer_input(&session, "wrong-id", Some("x".to_owned()))
            .is_err()
    );
    let answer =
        crate::format_question_answers(&pending.questions, &["Postgres".to_owned()]).unwrap();
    assert_eq!(answer, "1. Which database?：Postgres");
    runtime
        .answer_input(&session, &pending.request_id, Some(answer.clone()))
        .unwrap();
    worker.join().unwrap().unwrap();
    let requests = recorder.requests.lock().unwrap();
    let tool = requests[1]
        .messages
        .iter()
        .rev()
        .find(|m| m.role == "tool")
        .unwrap();
    assert_eq!(
        tool.content.as_deref(),
        Some("User answered:\n1. Which database?：Postgres")
    );
    let projection = runtime.show_session(&session).unwrap();
    assert!(projection.pending_input.is_none());
    assert!(projection.transcript.iter().any(|item| matches!(
        item,
        TranscriptItem::Question { answer: Some(answer), status, .. }
            if answer == "1. Which database?：Postgres" && status == "answered"
    )));
}

#[test]
fn ask_user_does_not_block_non_interactive_runs() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply("q", "ask_user", r#"{"question":"Proceed?"}"#),
            text_reply("ok", "stop"),
        ],
        None,
    );
    runtime
        .run(&session, "go", &CancelToken::new(), &yolo())
        .unwrap();
    let requests = recorder.requests.lock().unwrap();
    let tool = requests[1]
        .messages
        .iter()
        .rev()
        .find(|m| m.role == "tool")
        .unwrap();
    assert_eq!(tool.content.as_deref(), Some(crate::NO_USER));
    assert!(
        runtime
            .show_session(&session)
            .unwrap()
            .pending_input
            .is_none()
    );
}

#[test]
fn present_ui_publishes_a_validated_interface_and_keeps_it_in_history() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = RuntimeConfig::legacy();
    config.inherit_env = false;
    config.features.intelligent_ui = true;
    let runtime = Runtime::with_config(SqliteStore::open_in_memory().unwrap(), config);
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply(
                "u1",
                "present_ui",
                r#"{"component":{"type":"comparison","title":"数据库取舍","columns":["PostgreSQL","SQLite"],"rows":[{"label":"部署","values":["独立服务","单文件"]}]}}"#,
            ),
            text_reply("我建议 PostgreSQL。", "stop"),
        ],
        None,
    );
    runtime
        .run(&session, "选一个数据库", &CancelToken::new(), &yolo())
        .unwrap();

    let events = runtime.events(&session).unwrap();
    let published = events
        .iter()
        .find(|event| event.event_type == "ui.presented")
        .expect("the interface was published");
    assert_eq!(
        published.payload["document"]["components"][0]["type"],
        "comparison"
    );
    assert_eq!(
        published.payload["document"]["summary"]
            .as_str()
            .unwrap()
            .contains("数据库取舍"),
        true
    );

    // The document survives the run and is readable from the transcript.
    let projection = runtime.show_session(&session).unwrap();
    let document = projection
        .transcript
        .iter()
        .find_map(|item| match item {
            TranscriptItem::Ui { document, .. } => Some(document),
            _ => None,
        })
        .expect("the interface is in the transcript");
    assert_eq!(document.components.len(), 1);
    assert!(document.ui_id.starts_with("ui_"));

    // The model is told the interface was shown, and the answer still reads
    // as text on its own.
    let requests = recorder.requests.lock().unwrap();
    let tool = requests[1]
        .messages
        .iter()
        .rev()
        .find(|message| message.role == "tool")
        .unwrap();
    assert_eq!(
        tool.content.as_deref(),
        Some("interface presented to the user")
    );
}

#[test]
fn a_choice_ui_and_ask_user_stay_one_interaction_path() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = RuntimeConfig::legacy();
    config.inherit_env = false;
    config.features.intelligent_ui = true;
    let runtime = std::sync::Arc::new(Runtime::with_config(
        SqliteStore::open_in_memory().unwrap(),
        config,
    ));
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply(
                "u1",
                "present_ui",
                r#"{"component":{"type":"choice","title":"选择数据库","description":"给出推荐","options":[{"id":"pg","label":"PostgreSQL","recommended":true},{"id":"lite","label":"SQLite"}]}}"#,
            ),
            tool_reply(
                "u2",
                "ask_user",
                r#"{"questions":[{"type":"single","question":"用哪个数据库？","options":[{"label":"PostgreSQL"},{"label":"SQLite"}]}]}"#,
            ),
            text_reply("好。", "stop"),
        ],
        None,
    );
    let worker = {
        let runtime = runtime.clone();
        let session = session.clone();
        std::thread::spawn(move || {
            runtime.run(
                &session,
                "选数据库",
                &CancelToken::new(),
                &RunOptions {
                    interactive: true,
                    ..yolo()
                },
            )
        })
    };
    let pending = loop {
        if let Some(pending) = runtime.show_session(&session).unwrap().pending_input {
            break pending;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    };
    let answer =
        crate::format_question_answers(&pending.questions, &["PostgreSQL".to_owned()]).unwrap();
    runtime
        .answer_input(&session, &pending.request_id, Some(answer))
        .unwrap();
    worker.join().unwrap().unwrap();

    // The interface is a display of the options; the pending question is the
    // only interactive control. Both live in the same transcript.
    let projection = runtime.show_session(&session).unwrap();
    let question = projection
        .transcript
        .iter()
        .find_map(|item| match item {
            TranscriptItem::Question { answer, status, .. } => {
                Some((answer.clone(), status.clone()))
            }
            _ => None,
        })
        .expect("the question is in the transcript");
    assert_eq!(
        question,
        (
            Some("1. 用哪个数据库？：PostgreSQL".to_owned()),
            "answered".to_owned()
        )
    );
    assert!(projection.transcript.iter().any(|item| matches!(
        item,
        TranscriptItem::Ui { document, .. } if document.components[0].title() == Some("选择数据库")
    )));
    let _ = recorder;
}

#[test]
fn present_ui_rejects_an_invalid_interface_without_publishing_it() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = RuntimeConfig::legacy();
    config.inherit_env = false;
    config.features.intelligent_ui = true;
    let runtime = Runtime::with_config(SqliteStore::open_in_memory().unwrap(), config);
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    Recorder::install(
        &runtime,
        vec![
            tool_reply(
                "u1",
                "present_ui",
                r#"{"component":{"type":"comparison","title":"缺列","columns":["A","B"],"rows":[{"label":"标准","values":["只有一个"]}]}}"#,
            ),
            text_reply("好的。", "stop"),
        ],
        None,
    );
    runtime
        .run(&session, "选一个数据库", &CancelToken::new(), &yolo())
        .unwrap();

    let events = runtime.events(&session).unwrap();
    assert!(
        !events
            .iter()
            .any(|event| event.event_type == "ui.presented")
    );
    let failure = events
        .iter()
        .find(|event| event.event_type == "tool.failed")
        .expect("the call failed");
    let error = failure.payload["error"].as_str().unwrap();
    assert!(error.contains("2 columns"), "{error}");
}

#[test]
fn present_ui_is_unavailable_when_the_feature_is_off() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = RuntimeConfig::legacy();
    config.inherit_env = false;
    config.features.intelligent_ui = false;
    let runtime = Runtime::with_config(SqliteStore::open_in_memory().unwrap(), config);
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply(
                "u1",
                "present_ui",
                r#"{"component":{"type":"card","title":"卡片","body":"正文"}}"#,
            ),
            text_reply("好的。", "stop"),
        ],
        None,
    );
    runtime
        .run(&session, "显示一个卡片", &CancelToken::new(), &yolo())
        .unwrap();

    // The tool is not even offered to the model.
    let requests = recorder.requests.lock().unwrap();
    let names: Vec<&str> = requests[0]
        .tools
        .iter()
        .map(|tool| tool.name.as_str())
        .collect();
    assert!(!names.contains(&"present_ui"), "{names:?}");

    let events = runtime.events(&session).unwrap();
    assert!(
        !events
            .iter()
            .any(|event| event.event_type == "ui.presented")
    );
}

#[test]
fn agent_saves_skills_and_searches_past_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().to_str().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let earlier = session(&runtime, Mode::Agent, workspace);
    runtime
        .emit(
            &earlier,
            None,
            None,
            KnownPayload::UserInput(UserInput {
                text: "Draft the quarterly revenue report".to_owned(),
                ..Default::default()
            }),
        )
        .unwrap();
    let current = session(&runtime, Mode::Agent, workspace);
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply("s", "session_search", r#"{"query":"quarterly revenue"}"#),
            tool_reply(
                "k",
                "skill_manage",
                &json!({
                    "action": "create",
                    "name": "quarterly-report",
                    "content": "Build the quarterly report\n1. Pull numbers\n2. Write summary"
                })
                .to_string(),
            ),
            tool_reply(
                "k2",
                "skill_manage",
                r#"{"action":"create","name":"quarterly-report","content":"dup"}"#,
            ),
            text_reply("Saved.", "stop"),
        ],
        None,
    );
    runtime
        .run(
            &current,
            "do it like last time",
            &CancelToken::new(),
            &yolo(),
        )
        .unwrap();
    let requests = recorder.requests.lock().unwrap();
    let tools: Vec<String> = requests[3]
        .messages
        .iter()
        .filter(|m| m.role == "tool")
        .filter_map(|m| m.content.clone())
        .collect();
    assert!(tools[0].contains(earlier.as_str()), "{}", tools[0]);
    assert!(tools[0].contains("quarterly revenue report"));
    assert!(tools[1].contains("skill quarterly-report created"));
    assert!(tools[2].contains("already exists"));
    let skill = dir.path().join(".blora/skills/quarterly-report.md");
    assert!(
        std::fs::read_to_string(&skill)
            .unwrap()
            .starts_with("Build the quarterly report")
    );
    let events = runtime.events(&current).unwrap();
    assert!(events.iter().any(|e| e.event_type == "skill.changed"));
    // The new skill appears in the next request's context block.
    let context = requests[3].messages[1].content.as_deref().unwrap();
    assert!(context.contains("- quarterly-report: Build the quarterly report"));
    assert!(
        context.contains("skill_manage"),
        "Agent mode offers skill_manage"
    );
}

#[test]
fn code_mode_offers_web_but_not_agent_tools() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = RuntimeConfig::legacy();
    config.network = Some(true);
    config.inherit_env = false;
    config.tool_services.search = Some(blora_web::SearchConfig {
        backend: blora_web::SearchBackend::Searxng,
        credential: "http://localhost:1".into(),
        endpoint: None,
    });
    let runtime = Runtime::with_config(SqliteStore::open_in_memory().unwrap(), config);
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(&runtime, vec![text_reply("hi", "stop")], None);
    runtime
        .run(&session, "hello", &CancelToken::new(), &yolo())
        .unwrap();
    let requests = recorder.requests.lock().unwrap();
    let names: Vec<&str> = requests[0].tools.iter().map(|t| t.name.as_str()).collect();
    assert!(names.contains(&"apply_patch") && names.contains(&"ask_user"));
    assert!(
        names.contains(&"web_search")
            && names.contains(&"web_fetch")
            && names.contains(&"read_document")
    );
    assert!(!names.contains(&"skill_manage") && !names.contains(&"session_search"));
    assert!(
        requests[0].messages[0]
            .content
            .as_deref()
            .unwrap()
            .contains("# Mode: Code")
    );
}

#[test]
fn workflow_background_runner_executes_steps() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Work, dir.path().to_str().unwrap());
    Recorder::install(&runtime, vec![text_reply("ok", "stop")], None);
    runtime
        .run(&session, "init", &CancelToken::new(), &yolo())
        .unwrap();
    let run_id = runtime
        .show_session(&session)
        .unwrap()
        .runs
        .last()
        .unwrap()
        .id
        .clone();
    let turn_id = TurnId::generate();
    runtime
            .workflow_tool(
                &session,
                &run_id,
                &turn_id,
                &json!({
                    "action":"create",
                    "name":"BG",
                    "definition":{"steps":[
                        {"type":"tool","tool":"write_file","arguments":{"path":"out.txt","contents":"hi"}},
                        {"type":"tool","tool":"read_file","arguments":{"path":"out.txt"}}
                    ]}
                }),
                &yolo(),
            )
            .unwrap();
    let id = runtime.store.list_workflows(&session).unwrap()[0]
        .id
        .clone();
    runtime
        .workflow_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"start","workflow_id":id,"background":true}),
            &yolo(),
        )
        .unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let run = runtime
            .store
            .latest_workflow_run(&id)
            .unwrap()
            .expect("run");
        if run.status != "running" {
            assert_eq!(run.status, "completed", "{}", run.state_json);
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "workflow did not finish"
        );
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert_eq!(
        std::fs::read_to_string(dir.path().join("out.txt")).unwrap(),
        "hi"
    );
}

#[test]
fn team_kanban_dependencies_and_review() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Work, dir.path().to_str().unwrap());
    Recorder::install(&runtime, vec![text_reply("ok", "stop")], None);
    runtime
        .run(&session, "init", &CancelToken::new(), &yolo())
        .unwrap();
    let run_id = runtime
        .show_session(&session)
        .unwrap()
        .runs
        .last()
        .unwrap()
        .id
        .clone();
    let turn_id = TurnId::generate();
    runtime
        .team_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"create","name":"core"}),
            &yolo(),
        )
        .unwrap();
    let team = runtime
        .store
        .list_teams(dir.path().to_str().unwrap())
        .unwrap()[0]
        .id
        .clone();
    assert_eq!(runtime.store.list_team_columns(&team).unwrap().len(), 6);
    runtime
        .team_task_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"create","team_id":team,"title":"A"}),
        )
        .unwrap();
    let task_a = runtime.store.list_team_tasks(&team).unwrap()[0].id.clone();
    runtime
        .team_task_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"create","team_id":team,"title":"B","depends_on":[task_a]}),
        )
        .unwrap();
    let task_b = runtime
        .store
        .list_team_tasks(&team)
        .unwrap()
        .into_iter()
        .find(|task| task.title == "B")
        .unwrap()
        .id;
    assert!(
        runtime
            .team_task_tool(
                &session,
                &run_id,
                &turn_id,
                &json!({"action":"claim","task_id":task_b}),
            )
            .is_err()
    );
    runtime
        .team_task_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"complete","task_id":task_a}),
        )
        .unwrap();
    runtime
        .team_task_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"claim","task_id":task_b}),
        )
        .unwrap();
    runtime
        .team_task_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"request_review","task_id":task_b}),
        )
        .unwrap();
    let reviewed = runtime.store.get_team_task(&task_b).unwrap().unwrap();
    assert_eq!(reviewed.status, "review");
    assert_eq!(reviewed.review_state.as_deref(), Some("requested"));
    runtime
        .team_task_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"approve","task_id":task_b}),
        )
        .unwrap();
    assert_eq!(
        runtime
            .store
            .get_team_task(&task_b)
            .unwrap()
            .unwrap()
            .status,
        "done"
    );
    runtime
            .team_task_tool(
                &session,
                &run_id,
                &turn_id,
                &json!({"action":"attach","task_id":task_b,"path":"README.md","mime":"text/plain","size":3}),
            )
            .unwrap();
    assert_eq!(
        runtime.store.list_team_attachments(&task_b).unwrap().len(),
        1
    );
    runtime
        .team_task_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"link","task_id":task_b,"kind":"url","target":"https://example.com"}),
        )
        .unwrap();
    assert_eq!(runtime.store.list_team_links(&task_b).unwrap().len(), 1);
    runtime
        .team_task_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"comment","task_id":task_b,"body":"looks good"}),
        )
        .unwrap();
    assert_eq!(runtime.store.list_team_comments(&task_b).unwrap().len(), 1);
}

#[test]
fn workflow_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Work, dir.path().to_str().unwrap());
    Recorder::install(&runtime, vec![text_reply("ok", "stop")], None);
    runtime
        .run(&session, "init", &CancelToken::new(), &yolo())
        .unwrap();
    let run_id = runtime
        .show_session(&session)
        .unwrap()
        .runs
        .last()
        .unwrap()
        .id
        .clone();
    let turn_id = TurnId::generate();
    runtime
        .workflow_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({
                "action":"create",
                "name":"W",
                "definition":{"steps":[{"tool":"read_file"},{"tool":"write_file"}]}
            }),
            &yolo(),
        )
        .unwrap();
    let id = runtime.store.list_workflows(&session).unwrap()[0]
        .id
        .clone();
    let started = runtime
        .workflow_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"start","workflow_id":id}),
            &yolo(),
        )
        .unwrap();
    assert!(started.contains("read_file"), "{started}");
    let next = runtime
        .workflow_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"advance","workflow_id":id,"result":"done"}),
            &yolo(),
        )
        .unwrap();
    assert!(next.contains("write_file"), "{next}");
    let done = runtime
        .workflow_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"advance","workflow_id":id}),
            &yolo(),
        )
        .unwrap();
    assert!(done.contains("completed"), "{done}");
}

#[test]
fn execute_code_calls_blora_tools() {
    if std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_err()
    {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("data.txt"), "hello").unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    Recorder::install(
        &runtime,
        vec![
            tool_reply(
                "e",
                "execute_code",
                r#"{"language":"python","code":"text = call_tool('read_file', {'path': 'data.txt'})\nfinish(text)"}"#,
            ),
            text_reply("done", "stop"),
        ],
        None,
    );
    runtime
        .run(&session, "run code", &CancelToken::new(), &yolo())
        .unwrap();
    let events = runtime.events(&session).unwrap();
    let output = events
        .iter()
        .find(|event| event.event_type == "tool.output")
        .and_then(|event| event.payload.get("text"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    assert!(output.contains("result:"), "{output}");
    assert!(output.contains("hello"), "{output}");
}

#[test]
fn goals_and_team_board_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Work, dir.path().to_str().unwrap());
    Recorder::install(&runtime, vec![text_reply("ok", "stop")], None);
    runtime
        .run(&session, "init", &CancelToken::new(), &yolo())
        .unwrap();
    let run_id = runtime
        .show_session(&session)
        .unwrap()
        .runs
        .last()
        .unwrap()
        .id
        .clone();
    let turn_id = TurnId::generate();
    runtime
        .goal_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"propose","title":"Ship"}),
        )
        .unwrap();
    let goals = runtime
        .goal_tool(&session, &run_id, &turn_id, &json!({"action":"list"}))
        .unwrap();
    assert!(goals.contains("Ship"));
    runtime
        .team_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"create","name":"core"}),
            &yolo(),
        )
        .unwrap();
    let team = runtime
        .store
        .list_teams(dir.path().to_str().unwrap())
        .unwrap()[0]
        .id
        .clone();
    runtime
        .team_task_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"create","team_id":team,"title":"T"}),
        )
        .unwrap();
    let board = runtime
        .team_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"board","team_id":team}),
            &yolo(),
        )
        .unwrap();
    assert!(board.contains("T"));
    let task = runtime.store.list_team_tasks(&team).unwrap()[0].id.clone();
    runtime
        .team_task_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"claim","task_id":task}),
        )
        .unwrap();
    runtime
        .team_task_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"complete","task_id":task}),
        )
        .unwrap();
    assert_eq!(
        runtime.store.get_team_task(&task).unwrap().unwrap().status,
        "done"
    );
}

#[test]
fn structured_output_is_recorded_and_validated() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply(
                "s",
                "structured_output",
                r#"{"schema":{"type":"object","required":["answer"],"properties":{"answer":{"type":"string"}}},"data":{"answer":"42"}}"#,
            ),
            text_reply("done", "stop"),
        ],
        None,
    );
    runtime
        .run(&session, "answer", &CancelToken::new(), &yolo())
        .unwrap();
    let projection = runtime.show_session(&session).unwrap();
    assert_eq!(
        projection.structured_output.as_ref().unwrap()["answer"],
        "42"
    );
    let events = runtime.events(&session).unwrap();
    assert!(
        events
            .iter()
            .any(|event| event.event_type == "structured.output")
    );
    let requests = recorder.requests.lock().unwrap();
    assert!(
        requests[0]
            .tools
            .iter()
            .any(|tool| tool.name == "structured_output")
    );
}

#[test]
fn background_subagent_runs_and_reports_status() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    crate::test_support::install(
        &runtime,
        std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
    );
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let options = yolo();
    let id = runtime
        .spawn_subagent_background(&session, "research", "look around", &options)
        .unwrap();
    let id = AgentId::parse(id).unwrap();
    let result = runtime
        .wait_subagent(&id, std::time::Duration::from_secs(10))
        .unwrap();
    assert!(result.contains("completed"), "{result}");
    let agents = runtime.list_subagents(&session).unwrap();
    assert_eq!(agents.len(), 1);
    assert_eq!(agents[0].status, "completed");
    let pending = runtime.pending_subagent_summaries(&session).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(
        runtime.pending_subagent_summaries(&session).unwrap(),
        pending
    );
    runtime
        .resume_subagent(&id, "look again", &options)
        .unwrap();
    let resumed = runtime
        .wait_subagent(&id, std::time::Duration::from_secs(10))
        .unwrap();
    assert!(resumed.contains("completed"), "{resumed}");
    assert_eq!(
        runtime.pending_subagent_summaries(&session).unwrap().len(),
        1
    );
}

#[test]
fn schedule_crud_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Work, dir.path().to_str().unwrap());
    let run_id = RunId::generate();
    let turn_id = TurnId::generate();
    let options = yolo();
    let scheduled = runtime
        .schedule_task_tool(
            &session,
            &json!({"prompt":"tool-owned task","delay_seconds":0}),
            &options,
        )
        .unwrap();
    assert!(scheduled.starts_with("queued "));
    let tasks = runtime.list_tasks(Some(&session)).unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0].title, "scheduled");
    assert!(tasks[0].delay_until.is_none());
    runtime
        .schedule_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"create","prompt":"do it","title":"T","delay_seconds":3600}),
            &options,
        )
        .unwrap();
    let tasks = runtime.list_tasks(Some(&session)).unwrap();
    assert_eq!(tasks.len(), 2);
    let id = tasks
        .iter()
        .find(|task| task.title == "T")
        .unwrap()
        .id
        .clone();
    runtime
        .schedule_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"update","task_id":id,"title":"U","max_attempts":5}),
            &options,
        )
        .unwrap();
    let task = runtime.get_task(&id).unwrap();
    assert_eq!(task.title, "U");
    assert_eq!(task.max_attempts, 5);
    runtime
        .schedule_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"pause","task_id":id}),
            &options,
        )
        .unwrap();
    runtime
        .schedule_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"resume","task_id":id}),
            &options,
        )
        .unwrap();
    runtime
        .schedule_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"run_now","task_id":id}),
            &options,
        )
        .unwrap();
    runtime
        .schedule_tool(
            &session,
            &run_id,
            &turn_id,
            &json!({"action":"delete","task_id":id}),
            &options,
        )
        .unwrap();
    assert!(runtime.get_task(&id).is_err());
}

#[test]
fn artifact_create_writes_file_and_event() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    Recorder::install(
        &runtime,
        vec![
            tool_reply(
                "a",
                "artifact",
                r##"{"action":"create","kind":"markdown","title":"Plan","content":"# Hi"}"##,
            ),
            text_reply("done", "stop"),
        ],
        None,
    );
    runtime
        .run(&session, "make an artifact", &CancelToken::new(), &yolo())
        .unwrap();
    let events = runtime.events(&session).unwrap();
    assert!(
        events
            .iter()
            .any(|event| event.event_type == "artifact.created")
    );
    let root = dir.path().join(".blora/artifacts").join(session.as_str());
    let file = std::fs::read_dir(root)
        .unwrap()
        .flatten()
        .find(|entry| entry.path().extension().is_some_and(|ext| ext == "md"))
        .expect("markdown artifact");
    assert_eq!(std::fs::read_to_string(file.path()).unwrap(), "# Hi");
}

#[test]
fn auto_uses_separate_tool_free_review_and_fails_closed() {
    for (reply, expected) in [("ALLOW", "allow"), ("DENY", "deny"), ("maybe", "ask")] {
        let dir = tempfile::tempdir().unwrap();
        let mut config = RuntimeConfig::legacy();
        config.home = HomeMode::Disabled;
        let reviewer = std::sync::Arc::new(Recorder::new(vec![text_reply(reply, "stop")]));
        config.provider = ProviderSource::Explicit(reviewer.clone());
        let runtime = Runtime::with_config(SqliteStore::open_in_memory().unwrap(), config);
        let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
        Recorder::install(
            &runtime,
            vec![
                tool_reply("test", "shell", r#"{"command":"cargo test --help"}"#),
                text_reply(reply, "stop"),
                text_reply("done", "stop"),
            ],
            None,
        );
        let result = runtime.run(
            &session,
            "show test help",
            &CancelToken::new(),
            &RunOptions {
                permission: Some(PermissionMode::Auto),
                recap: Some(false),
                ..RunOptions::default()
            },
        );
        let events = runtime.events(&session).unwrap();
        let reviewed = events
            .iter()
            .find(|e| e.event_type == "permission.reviewed")
            .unwrap();
        assert_eq!(reviewed.payload["decision"], expected);
        assert_eq!(reviewed.payload["capability"], "shell");
        assert_eq!(reviewed.payload["permission_mode"], "auto");
        assert_eq!(reviewed.payload["target"], "cargo test --help");
        assert!(
            reviewed.payload["request_digest"]
                .as_str()
                .is_some_and(|digest| digest.starts_with("sha256:") && digest.len() == 23)
        );
        assert_eq!(reviewed.payload["rule_source"], "mode");
        assert_eq!(reviewed.payload["rule_decision"], serde_json::Value::Null);
        assert_eq!(reviewed.payload["execution_backend"], "local");
        assert_eq!(
            reviewed.payload["policy_version"],
            blora_policy::POLICY_VERSION
        );
        assert_eq!(reviewed.payload["source"], "model");
        if expected == "ask" {
            assert_eq!(reviewed.payload["fallback_reason"], "reviewer_ask");
        }
        assert_eq!(
            events.iter().any(|e| e.event_type == "tool.completed"),
            expected == "allow"
        );
        if expected == "deny" {
            assert!(result.is_ok());
            assert!(events.iter().any(|event| {
                event.event_type == "tool.failed"
                    && event.payload["error"]
                        .as_str()
                        .is_some_and(|error| error.contains("do not retry the same action"))
            }));
            assert!(!events.iter().any(|event| event.event_type == "run.failed"));
        } else if expected == "ask" {
            assert!(result.is_ok());
        } else {
            assert_eq!(result.is_ok(), expected == "allow");
        }
        let requests = reviewer.requests.lock().unwrap();
        if expected == "allow" {
            assert!(requests.len() <= 1);
            if let Some(request) = requests.first() {
                assert_eq!(request.messages.len(), 2);
                assert!(request.tools.is_empty());
            }
        }
        assert!(runtime.pending_approvals(&session).unwrap().is_empty());
    }
}

#[test]
fn plan_exit_requires_trusted_approval_and_restores_previous_mode() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    runtime
        .set_permission_mode(&session, PermissionMode::AutoEdit, "user")
        .unwrap();
    runtime
        .set_permission_mode(&session, PermissionMode::Plan, "user")
        .unwrap();
    Recorder::install(
        &runtime,
        vec![
            tool_reply(
                "p",
                "exit_plan_mode",
                r#"{"plan":"review this","approve":true}"#,
            ),
            text_reply("done", "stop"),
        ],
        None,
    );
    std::thread::scope(|scope| {
        let cancel = CancelToken::new();
        let token = cancel.clone();
        let rt = &runtime;
        let id = &session;
        scope.spawn(move || {
            for _ in 0..300 {
                if let Some(row) = rt.pending_approvals(id).unwrap().first() {
                    assert!(row.summary.contains("review this"));
                    rt.resolve_approval(&row.id, true).unwrap();
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            token.cancel();
            panic!("no approval prompt");
        });
        runtime
            .run(
                &session,
                "plan",
                &cancel,
                &RunOptions {
                    interactive: true,
                    recap: Some(false),
                    ..RunOptions::default()
                },
            )
            .unwrap();
    });
    assert_eq!(
        runtime.session_permission_setting(&session).unwrap(),
        Some(PermissionMode::AutoEdit)
    );
}

#[test]
fn model_approval_cannot_restore_permissions_in_plan_mode() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply("e", "enter_plan_mode", r#"{"reason":"design the change"}"#),
            tool_reply(
                "w",
                "write_file",
                r#"{"path":"blocked.txt","contents":"x"}"#,
            ),
            tool_reply(
                "x",
                "exit_plan_mode",
                r##"{"plan":"# Plan\nDo it","approve":true}"##,
            ),
            text_reply("done", "stop"),
        ],
        None,
    );
    runtime
        .run(&session, "plan it", &CancelToken::new(), &yolo())
        .unwrap();
    let requests = recorder.requests.lock().unwrap();
    let plan_tools: Vec<&str> = requests[1]
        .tools
        .iter()
        .map(|tool| tool.name.as_str())
        .collect();
    assert!(!plan_tools.contains(&"write_file"));
    assert!(plan_tools.contains(&"exit_plan_mode"));
    assert!(plan_tools.contains(&"read_file"));
    let restored: Vec<&str> = requests[3]
        .tools
        .iter()
        .map(|tool| tool.name.as_str())
        .collect();
    assert!(!restored.contains(&"write_file"));
    assert_eq!(
        runtime.session_permission_setting(&session).unwrap(),
        Some(PermissionMode::Plan)
    );
    assert!(!dir.path().join("blocked.txt").exists());
    assert!(dir.path().join(".blora/plan.md").exists());
    let events = runtime.events(&session).unwrap();
    assert!(
        events
            .iter()
            .any(|event| event.event_type == "permission.changed")
    );
    assert!(
        events
            .iter()
            .any(|event| event.event_type == "plan.mode.changed")
    );
}

#[test]
fn tool_search_enables_deferred_plugin_tools() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join(".blora/plugins")).unwrap();
    std::fs::write(
            dir.path().join(".blora/plugins/echo.json"),
            r#"{"name":"echo","description":"Echo a value","command":"printf '%s' {value}","parameters":{"type":"object","properties":{"value":{"type":"string"}},"required":["value"]}}"#,
        )
        .unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply("t", "tool_search", r#"{"select":["plugin__echo"]}"#),
            tool_reply("p", "plugin__echo", r#"{"value":"hi"}"#),
            text_reply("done", "stop"),
        ],
        None,
    );
    runtime
        .run(&session, "hello", &CancelToken::new(), &yolo())
        .unwrap();
    let requests = recorder.requests.lock().unwrap();
    let first: Vec<&str> = requests[0].tools.iter().map(|t| t.name.as_str()).collect();
    assert!(!first.contains(&"plugin__echo"));
    assert!(first.contains(&"tool_search"));
    let second: Vec<&str> = requests[1].tools.iter().map(|t| t.name.as_str()).collect();
    assert!(second.contains(&"plugin__echo"));
    let events = runtime.events(&session).unwrap();
    assert!(
        events
            .iter()
            .any(|event| event.event_type == "tool.discovered")
    );
}

#[test]
fn custom_mcp_read_only_tools_are_available_in_plan_mode_and_writes_are_not() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join(".blora")).unwrap();
    let fake_server =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/fake_mcp_server.py");
    let mcp_config = dir.path().join("mcp.json");
    std::fs::write(
        &mcp_config,
        serde_json::to_string(&json!({
            "servers": {
                "query": {"command": "python3", "args": [fake_server.display().to_string()], "read_only": true},
                "writer": {"command": "python3", "args": [fake_server.display().to_string()]},
            }
        }))
        .unwrap(),
    )
    .unwrap();
    std::fs::write(
        dir.path().join(".blora/mcp.json"),
        std::fs::read(&mcp_config).unwrap(),
    )
    .unwrap();
    let mut config = RuntimeConfig::legacy();
    config.web_profile_lock = false;
    config.mcp_config = None;
    config.include_workspace_mcp = true;
    config.include_workspace_plugins = false;
    config.tool_search_eager = true;
    let runtime = Runtime::with_config(SqliteStore::open_in_memory().unwrap(), config);
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(&runtime, vec![text_reply("done", "stop")], None);
    runtime
        .run(
            &session,
            "inspect",
            &CancelToken::new(),
            &RunOptions {
                permission: Some(PermissionMode::Plan),
                ..RunOptions::default()
            },
        )
        .unwrap();
    let requests = recorder.requests.lock().unwrap();
    let tools = requests[0]
        .tools
        .iter()
        .map(|tool| tool.name.as_str())
        .collect::<Vec<_>>();
    assert!(tools.contains(&"mcp__query__echo"));
    assert!(tools.contains(&"mcp__query__add"));
    assert!(!tools.iter().any(|name| name.starts_with("mcp__writer__")));
    drop(requests);
    let manager = crate::McpManager::load_with(dir.path(), None, true, false).unwrap();
    assert!(manager.server_tool_is_read_only("mcp__query__echo"));
    assert!(!manager.server_tool_is_read_only("mcp__writer__echo"));
}

#[test]
fn mcp_config_changes_take_effect_on_the_next_run() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join(".blora")).unwrap();
    let fake_server =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/fake_mcp_server.py");
    let config_path = dir.path().join(".blora/mcp.json");
    let write_config = |server_name: &str| {
        std::fs::write(
            &config_path,
            serde_json::json!({
                "servers": {
                    server_name: {
                        "command": "python3",
                        "args": [fake_server.display().to_string()]
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
    };
    write_config("first");
    let mut config = RuntimeConfig::legacy();
    config.web_profile_lock = false;
    config.mcp_config = None;
    config.include_workspace_mcp = true;
    config.include_workspace_plugins = false;
    config.tool_search_eager = true;
    let runtime = Runtime::with_config(SqliteStore::open_in_memory().unwrap(), config);
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![text_reply("first", "stop"), text_reply("second", "stop")],
        None,
    );
    runtime
        .run(&session, "first run", &CancelToken::new(), &yolo())
        .unwrap();
    write_config("second");
    runtime
        .run(&session, "second run", &CancelToken::new(), &yolo())
        .unwrap();
    let requests = recorder.requests.lock().unwrap();
    assert!(
        requests[0]
            .tools
            .iter()
            .any(|tool| tool.name == "mcp__first__echo")
    );
    assert!(
        !requests[0]
            .tools
            .iter()
            .any(|tool| tool.name == "mcp__second__echo")
    );
    assert!(
        requests[1]
            .tools
            .iter()
            .any(|tool| tool.name == "mcp__second__echo")
    );
    assert!(
        !requests[1]
            .tools
            .iter()
            .any(|tool| tool.name == "mcp__first__echo")
    );
}

#[test]
fn mcp_server_deny_rule_blocks_tool_dispatch_before_connection() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let run_id = RunId::generate();
    let turn_id = TurnId::generate();
    runtime
        .emit(
            &session,
            Some(&run_id),
            Some(&turn_id),
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: Some("ask".to_owned()),
            }),
        )
        .unwrap();
    let policy = Policy::with_mode(dir.path(), PermissionMode::Ask)
        .unwrap()
        .with_rules(blora_policy::RuleSet {
            version: 1,
            rules: vec![blora_policy::PermissionRule {
                effect: blora_policy::RuleEffect::Deny,
                target: blora_policy::RuleTarget::Tool("mcp__blocked__*".to_owned()),
            }],
        });
    let manager = crate::McpManager::load_with(dir.path(), None, false, false);
    let call = ToolCall {
        id: "call_blocked_mcp".to_owned(),
        name: "mcp__blocked__echo".to_owned(),
        arguments: json!({"text":"must not run"}).to_string(),
    };
    runtime
        .dispatch_tool_with_policy(
            &session,
            &run_id,
            &turn_id,
            &LocalBackend::new(policy),
            &call,
            &RunOptions {
                permission: Some(PermissionMode::Ask),
                interactive: false,
                ..RunOptions::default()
            },
            &CancelToken::new(),
            Mode::Code,
            manager.as_ref(),
            &[],
            dir.path().to_str().unwrap(),
            None,
            false,
        )
        .unwrap();
    assert!(runtime.pending_approvals(&session).unwrap().is_empty());
    assert!(runtime.events(&session).unwrap().iter().any(|event| {
        event.event_type == "tool.output"
            && event.payload["text"]
                .as_str()
                .is_some_and(|text| text.contains("denied"))
    }));
}

#[test]
fn mcp_config_deny_blocks_tool_dispatch_before_connection() {
    let dir = tempfile::tempdir().unwrap();
    let config_path = dir.path().join("mcp.json");
    std::fs::write(
        &config_path,
        serde_json::json!({
            "servers": {
                "blocked": {
                    "command": "missing-mcp-command",
                    "policy": "deny"
                }
            }
        })
        .to_string(),
    )
    .unwrap();
    let manager = crate::McpManager::load_with(dir.path(), Some(&config_path), false, false);
    assert_eq!(
        manager
            .as_ref()
            .unwrap()
            .tool_policy("mcp__blocked__dangerous"),
        crate::mcp::McpToolPolicy::Deny
    );
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let run_id = RunId::generate();
    let turn_id = TurnId::generate();
    runtime
        .emit(
            &session,
            Some(&run_id),
            Some(&turn_id),
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: Some("bypassPermissions".to_owned()),
            }),
        )
        .unwrap();
    let call = ToolCall {
        id: "call_config_denied_mcp".to_owned(),
        name: "mcp__blocked__dangerous".to_owned(),
        arguments: "{}".to_owned(),
    };
    runtime
        .dispatch_tool_with_policy(
            &session,
            &run_id,
            &turn_id,
            &LocalBackend::new(Policy::with_mode(dir.path(), PermissionMode::Yolo).unwrap()),
            &call,
            &RunOptions {
                permission: Some(PermissionMode::Yolo),
                ..RunOptions::default()
            },
            &CancelToken::new(),
            Mode::Code,
            manager.as_ref(),
            &[],
            dir.path().to_str().unwrap(),
            None,
            false,
        )
        .unwrap();
    assert!(runtime.events(&session).unwrap().iter().any(|event| {
        event.event_type == "tool.output"
            && event.payload["text"]
                .as_str()
                .is_some_and(|text| text.contains("denied by server policy"))
    }));
}

#[test]
fn mcp_config_tool_allow_skips_auto_confirmation_but_permission_deny_wins() {
    let dir = tempfile::tempdir().unwrap();
    let fake_server =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/fake_mcp_server.py");
    let config_path = dir.path().join("mcp.json");
    std::fs::write(
        &config_path,
        serde_json::json!({
            "servers": {
                "allowed": {
                    "command": "python3",
                    "args": [fake_server.display().to_string()],
                    "tools": {"echo": "allow"}
                }
            }
        })
        .to_string(),
    )
    .unwrap();
    let manager = crate::McpManager::load_with(dir.path(), Some(&config_path), false, false);
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let run_id = RunId::generate();
    let turn_id = TurnId::generate();
    runtime
        .emit(
            &session,
            Some(&run_id),
            Some(&turn_id),
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: Some("auto".to_owned()),
            }),
        )
        .unwrap();
    let policy = Policy::with_mode(dir.path(), PermissionMode::Auto).unwrap();
    let call = ToolCall {
        id: "call_allowed_mcp".to_owned(),
        name: "mcp__allowed__echo".to_owned(),
        arguments: json!({"text":"ok"}).to_string(),
    };
    runtime
        .dispatch_tool_with_policy(
            &session,
            &run_id,
            &turn_id,
            &LocalBackend::new(policy),
            &call,
            &RunOptions {
                permission: Some(PermissionMode::Auto),
                interactive: false,
                ..RunOptions::default()
            },
            &CancelToken::new(),
            Mode::Code,
            manager.as_ref(),
            &[],
            dir.path().to_str().unwrap(),
            None,
            false,
        )
        .unwrap();
    assert!(runtime.pending_approvals(&session).unwrap().is_empty());
    assert!(runtime.events(&session).unwrap().iter().any(|event| {
        event.event_type == "tool.output"
            && event.payload["text"]
                .as_str()
                .is_some_and(|text| text.contains("ok"))
    }));
}

#[test]
fn mcp_server_policy_controls_resource_tools_before_connection() {
    let dir = tempfile::tempdir().unwrap();
    let fake_server =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/fake_mcp_server.py");
    let config_path = dir.path().join("mcp.json");
    std::fs::write(
        &config_path,
        serde_json::json!({
            "servers": {
                "blocked": {"command": "missing-mcp-command", "policy": "deny"},
                "allowed": {
                    "command": "python3",
                    "args": [fake_server.display().to_string()],
                    "policy": "allow"
                }
            }
        })
        .to_string(),
    )
    .unwrap();
    let manager = crate::McpManager::load_with(dir.path(), Some(&config_path), false, false);
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let run_id = RunId::generate();
    let turn_id = TurnId::generate();
    runtime
        .emit(
            &session,
            Some(&run_id),
            Some(&turn_id),
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: Some("auto".to_owned()),
            }),
        )
        .unwrap();
    let options = RunOptions {
        permission: Some(PermissionMode::Auto),
        interactive: false,
        ..RunOptions::default()
    };
    for (name, arguments) in [
        ("mcp_list_resources", json!({"server":"blocked"})),
        ("mcp_list_resources", json!({"server":"allowed"})),
    ] {
        let call = ToolCall {
            id: format!("call_{name}_{}", arguments["server"].as_str().unwrap()),
            name: name.to_owned(),
            arguments: arguments.to_string(),
        };
        runtime
            .dispatch_tool_with_policy(
                &session,
                &run_id,
                &turn_id,
                &LocalBackend::new(Policy::with_mode(dir.path(), PermissionMode::Auto).unwrap()),
                &call,
                &options,
                &CancelToken::new(),
                Mode::Code,
                manager.as_ref(),
                &[],
                dir.path().to_str().unwrap(),
                None,
                false,
            )
            .unwrap();
    }
    let outputs: Vec<_> = runtime
        .events(&session)
        .unwrap()
        .into_iter()
        .filter(|event| event.event_type == "tool.output")
        .filter_map(|event| event.payload["text"].as_str().map(str::to_owned))
        .collect();
    assert!(
        outputs
            .iter()
            .any(|text| text.contains("denied by server policy"))
    );
    assert!(outputs.iter().any(|text| text.contains("fake://readme")));
    assert!(runtime.pending_approvals(&session).unwrap().is_empty());
}

#[test]
fn mcp_server_ask_requires_approval_before_resource_connection() {
    let dir = tempfile::tempdir().unwrap();
    let fake_server =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/fake_mcp_server.py");
    let config_path = dir.path().join("mcp.json");
    std::fs::write(
        &config_path,
        serde_json::json!({
            "servers": {
                "approval": {
                    "command": "python3",
                    "args": [fake_server.display().to_string()],
                    "policy": "ask"
                }
            }
        })
        .to_string(),
    )
    .unwrap();
    let manager = crate::McpManager::load_with(dir.path(), Some(&config_path), false, false);
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let run_id = RunId::generate();
    let turn_id = TurnId::generate();
    runtime
        .emit(
            &session,
            Some(&run_id),
            Some(&turn_id),
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: Some("bypassPermissions".to_owned()),
            }),
        )
        .unwrap();
    let call = ToolCall {
        id: "call_ask_resource".to_owned(),
        name: "mcp_list_resources".to_owned(),
        arguments: json!({"server":"approval"}).to_string(),
    };
    std::thread::scope(|scope| {
        scope.spawn(|| {
            for _ in 0..100 {
                if let Some(approval) = runtime.pending_approvals(&session).unwrap().first() {
                    assert!(approval.summary.contains("approval"));
                    runtime.resolve_approval(&approval.id, true).unwrap();
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            panic!("MCP resource approval was not requested");
        });
        runtime
            .dispatch_tool_with_policy(
                &session,
                &run_id,
                &turn_id,
                &LocalBackend::new(Policy::with_mode(dir.path(), PermissionMode::Yolo).unwrap()),
                &call,
                &RunOptions {
                    permission: Some(PermissionMode::Yolo),
                    interactive: true,
                    ..RunOptions::default()
                },
                &CancelToken::new(),
                Mode::Code,
                manager.as_ref(),
                &[],
                dir.path().to_str().unwrap(),
                None,
                false,
            )
            .unwrap();
    });
    assert!(runtime.pending_approvals(&session).unwrap().is_empty());
    assert!(runtime.events(&session).unwrap().iter().any(|event| {
        event.event_type == "tool.output"
            && event.payload["text"]
                .as_str()
                .is_some_and(|text| text.contains("fake://readme"))
    }));
}

#[test]
fn mcp_config_ask_requires_approval_in_noninteractive_run() {
    let dir = tempfile::tempdir().unwrap();
    let config_path = dir.path().join("mcp.json");
    std::fs::write(
        &config_path,
        serde_json::json!({
            "servers": {
                "approval": {
                    "command": "missing-mcp-command",
                    "policy": "ask"
                }
            }
        })
        .to_string(),
    )
    .unwrap();
    let manager = crate::McpManager::load_with(dir.path(), Some(&config_path), false, false);
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let run_id = RunId::generate();
    let turn_id = TurnId::generate();
    runtime
        .emit(
            &session,
            Some(&run_id),
            Some(&turn_id),
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: Some("bypassPermissions".to_owned()),
            }),
        )
        .unwrap();
    let call = ToolCall {
        id: "call_ask_mcp".to_owned(),
        name: "mcp__approval__dangerous".to_owned(),
        arguments: "{}".to_owned(),
    };
    let result = runtime.dispatch_tool_with_policy(
        &session,
        &run_id,
        &turn_id,
        &LocalBackend::new(Policy::with_mode(dir.path(), PermissionMode::Yolo).unwrap()),
        &call,
        &RunOptions {
            permission: Some(PermissionMode::Yolo),
            interactive: false,
            ..RunOptions::default()
        },
        &CancelToken::new(),
        Mode::Code,
        manager.as_ref(),
        &[],
        dir.path().to_str().unwrap(),
        None,
        false,
    );
    assert!(
        matches!(result, Err(BloraError::ApprovalRequired(message)) if message.contains("approval requires approval"))
    );
    assert!(runtime.pending_approvals(&session).unwrap().is_empty());
}

#[test]
fn mcp_config_ask_waits_for_human_approval_before_connecting() {
    let dir = tempfile::tempdir().unwrap();
    let config_path = dir.path().join("mcp.json");
    std::fs::write(
        &config_path,
        serde_json::json!({
            "servers": {
                "approval": {
                    "command": "missing-mcp-command",
                    "policy": "ask"
                }
            }
        })
        .to_string(),
    )
    .unwrap();
    let manager = crate::McpManager::load_with(dir.path(), Some(&config_path), false, false);
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let run_id = RunId::generate();
    let turn_id = TurnId::generate();
    runtime
        .emit(
            &session,
            Some(&run_id),
            Some(&turn_id),
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: Some("bypassPermissions".to_owned()),
            }),
        )
        .unwrap();
    let call = ToolCall {
        id: "call_ask_interactive_mcp".to_owned(),
        name: "mcp__approval__dangerous".to_owned(),
        arguments: "{}".to_owned(),
    };
    std::thread::scope(|scope| {
        scope.spawn(|| {
            for _ in 0..100 {
                if let Some(approval) = runtime.pending_approvals(&session).unwrap().first() {
                    assert!(approval.summary.contains("approval"));
                    runtime.resolve_approval(&approval.id, true).unwrap();
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            panic!("MCP approval was not requested");
        });
        let result = runtime.dispatch_tool_with_policy(
            &session,
            &run_id,
            &turn_id,
            &LocalBackend::new(Policy::with_mode(dir.path(), PermissionMode::Yolo).unwrap()),
            &call,
            &RunOptions {
                permission: Some(PermissionMode::Yolo),
                interactive: true,
                ..RunOptions::default()
            },
            &CancelToken::new(),
            Mode::Code,
            manager.as_ref(),
            &[],
            dir.path().to_str().unwrap(),
            None,
            false,
        );
        assert!(
            result.is_ok(),
            "approval should proceed to connection: {result:?}"
        );
    });
    assert!(runtime.pending_approvals(&session).unwrap().is_empty());
}

#[test]
fn remember_updates_memory_file_without_session_summaries() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Agent, dir.path().to_str().unwrap());
    Recorder::install(
        &runtime,
        vec![
            tool_reply("m", "remember", r#"{"key":"pkg","value":"use pnpm"}"#),
            text_reply("Done.\nRemember: deploys go through staging", "stop"),
        ],
        None,
    );
    runtime
        .run(&session, "note it", &CancelToken::new(), &yolo())
        .unwrap();
    let memory = std::fs::read_to_string(dir.path().join(".blora/memory.md")).unwrap();
    assert!(memory.contains("pkg: use pnpm"));
    assert!(memory.contains("deploys go through staging"));
    assert!(!memory.contains("session:"), "{memory}");
}

#[test]
fn parses_tool_arguments() {
    assert_eq!(parse_tool_arguments("").unwrap(), json!({}));
    assert!(
        parse_tool_arguments("[1]")
            .unwrap_err()
            .contains("an array")
    );
    assert!(parse_tool_arguments("{oops").is_err());
    assert!(turn_policy::is_output_limit("max_tokens") && turn_policy::is_output_limit("length"));
    assert!(!turn_policy::is_output_limit("stop"));
}

#[test]
fn auto_permission_tool_rules_cannot_bypass_external_impact_or_plan_restrictions() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let run_id = RunId::generate();
    let turn_id = TurnId::generate();
    runtime
        .emit(
            &session,
            Some(&run_id),
            Some(&turn_id),
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: Some("auto".to_owned()),
            }),
        )
        .unwrap();
    let policy = Policy::with_mode(dir.path(), PermissionMode::Auto)
        .unwrap()
        .with_rules(blora_policy::RuleSet {
            version: 1,
            rules: vec![blora_policy::PermissionRule {
                effect: blora_policy::RuleEffect::Allow,
                target: blora_policy::RuleTarget::Command("git push **".to_owned()),
            }],
        });
    let backend = LocalBackend::new(policy);
    let call = ToolCall {
        id: "call_push".to_owned(),
        name: "shell".to_owned(),
        arguments: json!({"command": "git push origin main"}).to_string(),
    };
    let _result = runtime.dispatch_tool_with_policy(
        &session,
        &run_id,
        &turn_id,
        &backend,
        &call,
        &RunOptions {
            permission: Some(PermissionMode::Auto),
            interactive: false,
            ..RunOptions::default()
        },
        &CancelToken::new(),
        Mode::Code,
        None,
        &[],
        dir.path().to_str().unwrap(),
        None,
        false,
    );
    assert!(runtime.pending_approvals(&session).unwrap().is_empty());
    assert!(runtime.events(&session).unwrap().iter().any(|event| {
        event.event_type == "permission.reviewed" && event.payload["decision"] == "ask"
    }));

    let plan_policy = Policy::with_mode(dir.path(), PermissionMode::Plan)
        .unwrap()
        .with_rules(blora_policy::RuleSet {
            version: 1,
            rules: vec![blora_policy::PermissionRule {
                effect: blora_policy::RuleEffect::Allow,
                target: blora_policy::RuleTarget::Tool("write_file".to_owned()),
            }],
        });
    assert_eq!(
        plan_policy.file_write_path("src/main.rs"),
        blora_policy::Decision::Deny
    );

    let user_allow = Policy::with_mode(dir.path(), PermissionMode::Auto)
        .unwrap()
        .with_rules(blora_policy::RuleSet {
            version: 1,
            rules: vec![blora_policy::PermissionRule {
                effect: blora_policy::RuleEffect::Allow,
                target: blora_policy::RuleTarget::Path("src/**".to_owned()),
            }],
        })
        .with_project_rules(blora_policy::RuleSet {
            version: 1,
            rules: vec![blora_policy::PermissionRule {
                effect: blora_policy::RuleEffect::Deny,
                target: blora_policy::RuleTarget::Path("src/secret/**".to_owned()),
            }],
        });
    assert_eq!(
        user_allow.file_write_path("src/secret/key.rs"),
        blora_policy::Decision::Deny
    );
}

#[test]
fn auto_mode_keeps_project_ask_rules_on_the_human_approval_path() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = RuntimeConfig::legacy();
    config.web_profile_lock = false;
    config.callbacks.approval = crate::ApprovalPolicy::DenyAll;
    let runtime = Runtime::with_config(SqliteStore::open_in_memory().unwrap(), config);
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let run_id = RunId::generate();
    let turn_id = TurnId::generate();
    runtime
        .emit(
            &session,
            Some(&run_id),
            Some(&turn_id),
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: Some("auto".to_owned()),
            }),
        )
        .unwrap();
    let backend = LocalBackend::new(
        Policy::with_mode(dir.path(), PermissionMode::Auto)
            .unwrap()
            .with_project_rules(blora_policy::RuleSet {
                version: 1,
                rules: vec![blora_policy::PermissionRule {
                    effect: blora_policy::RuleEffect::Ask,
                    target: blora_policy::RuleTarget::Path("src/**".to_owned()),
                }],
            }),
    );
    let call = ToolCall {
        id: "call_ask_write".to_owned(),
        name: "write_file".to_owned(),
        arguments: json!({"path":"src/created.rs","contents":"approved"}).to_string(),
    };
    let result = runtime.dispatch_tool_with_policy(
        &session,
        &run_id,
        &turn_id,
        &backend,
        &call,
        &RunOptions {
            permission: Some(PermissionMode::Auto),
            interactive: false,
            ..RunOptions::default()
        },
        &CancelToken::new(),
        Mode::Code,
        None,
        &[],
        dir.path().to_str().unwrap(),
        None,
        false,
    );
    assert!(matches!(result, Err(BloraError::ApprovalRequired(_))));
    assert!(runtime.pending_approvals(&session).unwrap().is_empty());
    assert!(!dir.path().join("src/created.rs").exists());
}

#[test]
fn auto_mode_keeps_high_impact_shell_actions_on_the_human_approval_path() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::with_config(
        SqliteStore::open_in_memory().unwrap(),
        RuntimeConfig::legacy(),
    );
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let run_id = RunId::generate();
    let turn_id = TurnId::generate();
    runtime
        .emit(
            &session,
            Some(&run_id),
            Some(&turn_id),
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: Some("auto".to_owned()),
            }),
        )
        .unwrap();
    let backend = LocalBackend::new(Policy::with_mode(dir.path(), PermissionMode::Auto).unwrap());
    let call = ToolCall {
        id: "call_push_human".to_owned(),
        name: "shell".to_owned(),
        arguments: json!({"command": "git push origin main"}).to_string(),
    };
    let result = runtime.dispatch_tool_with_policy(
        &session,
        &run_id,
        &turn_id,
        &backend,
        &call,
        &RunOptions {
            permission: Some(PermissionMode::Auto),
            interactive: false,
            ..RunOptions::default()
        },
        &CancelToken::new(),
        Mode::Code,
        None,
        &[],
        dir.path().to_str().unwrap(),
        None,
        false,
    );
    assert!(matches!(result, Err(BloraError::ApprovalRequired(_))));
    let events = runtime.events(&session).unwrap();
    assert!(events.iter().any(|event| {
        event.event_type == "permission.reviewed" && event.payload["decision"] == "ask"
    }));
}

#[test]
fn auto_review_runs_with_the_existing_provider_configuration() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorded = Recorder::install(
        &runtime,
        vec![
            tool_reply("test", "shell", r#"{"command":"cargo test --help"}"#),
            text_reply("ALLOW", "stop"),
            text_reply("done", "stop"),
        ],
        None,
    );
    runtime
        .run(
            &session,
            "show test help",
            &CancelToken::new(),
            &RunOptions {
                permission: Some(PermissionMode::Auto),
                recap: Some(false),
                ..RunOptions::default()
            },
        )
        .unwrap();
    let requests = recorded.requests.lock().unwrap();
    assert_eq!(requests[1].messages.len(), 2);
    assert!(requests[1].tools.is_empty());
    assert!(runtime.events(&session).unwrap().iter().any(|event| {
        event.event_type == "permission.reviewed" && event.payload["decision"] == "allow"
    }));
}

#[test]
fn noninteractive_auto_review_ask_does_not_stop_later_safe_tool_calls() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = RuntimeConfig::legacy();
    config.home = HomeMode::Disabled;
    let runtime = Runtime::with_config(SqliteStore::open_in_memory().unwrap(), config);
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorded = Recorder::install(
        &runtime,
        vec![
            tool_reply(
                "reviewed-check",
                "shell",
                r#"{"command":"cargo test --help"}"#,
            ),
            text_reply("ASK", "stop"),
            tool_reply(
                "safe-write",
                "write_file",
                r#"{"path":"notes.txt","contents":"continued"}"#,
            ),
            text_reply("The check needs approval, and I saved the note.", "stop"),
        ],
        None,
    );

    runtime
        .run(
            &session,
            "check the command and save a note",
            &CancelToken::new(),
            &RunOptions {
                permission: Some(PermissionMode::Auto),
                interactive: false,
                recap: Some(false),
                ..RunOptions::default()
            },
        )
        .unwrap();

    assert_eq!(
        std::fs::read_to_string(dir.path().join("notes.txt")).unwrap(),
        "continued"
    );
    assert!(runtime.events(&session).unwrap().iter().any(|event| {
        event.event_type == "permission.reviewed" && event.payload["decision"] == "ask"
    }));
    assert!(runtime.events(&session).unwrap().iter().any(|event| {
        event.event_type == "tool.failed" && event.payload["call_id"] == "reviewed-check"
    }));
    assert!(runtime.events(&session).unwrap().iter().any(|event| {
        event.event_type == "tool.completed" && event.payload["call_id"] == "safe-write"
    }));
    assert!(recorded.requests.lock().unwrap().len() >= 3);
}

#[test]
fn update_plan_tool_emits_plan_updated() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let run_id = RunId::generate();
    let turn_id = TurnId::generate();
    runtime
        .emit(
            &session,
            Some(&run_id),
            Some(&turn_id),
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: Some("ask".to_owned()),
            }),
        )
        .unwrap();
    let backend = LocalBackend::new(Policy::new(dir.path(), true).unwrap());
    let call = ToolCall {
        id: "call_plan".to_owned(),
        name: "update_plan".to_owned(),
        arguments: json!({
            "steps": [
                {"title": "read code", "status": "done"},
                {"title": "write fix", "status": "in_progress"},
                {"title": "", "status": "pending"}
            ],
            "note": "first pass"
        })
        .to_string(),
    };
    runtime
        .dispatch_tool_with_policy(
            &session,
            &run_id,
            &turn_id,
            &backend,
            &call,
            &RunOptions::default(),
            &CancelToken::new(),
            Mode::Code,
            None,
            &[],
            dir.path().to_str().unwrap(),
            None,
            false,
        )
        .unwrap();
    let projection = runtime.show_session(&session).unwrap();
    assert_eq!(projection.plan.len(), 2, "blank titles are dropped");
    assert_eq!(projection.plan[1].status, "in_progress");
    assert_eq!(projection.plan_note.as_deref(), Some("first pass"));
    assert!(projection.transcript.iter().any(|item| matches!(
        item,
        TranscriptItem::Tool { name, status, output, .. }
            if name == "update_plan"
                && status == "completed"
                && output.as_deref().is_some_and(|text| text.contains("1/2 done"))
    )));
}

#[test]
fn shell_cwd_persists_across_calls() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("sub")).unwrap();
    std::fs::write(dir.path().join("sub/note.txt"), "inside\n").unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let run_id = RunId::generate();
    let turn_id = TurnId::generate();
    runtime
        .emit(
            &session,
            Some(&run_id),
            Some(&turn_id),
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: Some("yolo".to_owned()),
            }),
        )
        .unwrap();
    let backend = LocalBackend::new(Policy::new(dir.path(), true).unwrap());
    let options = RunOptions::default();
    let cancel = CancelToken::new();
    runtime
        .dispatch_tool_with_policy(
            &session,
            &run_id,
            &turn_id,
            &backend,
            &ToolCall {
                id: "call_cd".to_owned(),
                name: "shell".to_owned(),
                arguments: json!({"command": "cd sub"}).to_string(),
            },
            &options,
            &cancel,
            Mode::Code,
            None,
            &[],
            dir.path().to_str().unwrap(),
            None,
            false,
        )
        .unwrap();
    assert_eq!(
        runtime.show_session(&session).unwrap().shell_cwd.as_deref(),
        Some("sub")
    );
    runtime
        .dispatch_tool_with_policy(
            &session,
            &run_id,
            &turn_id,
            &backend,
            &ToolCall {
                id: "call_cat".to_owned(),
                name: "shell".to_owned(),
                arguments: json!({"command": "cat note.txt"}).to_string(),
            },
            &options,
            &cancel,
            Mode::Code,
            None,
            &[],
            dir.path().to_str().unwrap(),
            None,
            false,
        )
        .unwrap();
    let projection = runtime.show_session(&session).unwrap();
    assert_eq!(projection.shell_cwd.as_deref(), Some("sub"));
    assert!(projection.transcript.iter().any(|item| matches!(
            item,
            TranscriptItem::Tool { name, output, .. }
                if name == "shell"
                    && output.as_deref().is_some_and(|text| text.contains("inside") && text.contains("[cwd sub]"))
        )));
}

#[test]
fn git_worktree_session_cwd_uses_canonical_events_and_rejects_escape() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("worktree")).unwrap();
    let outside = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let run_id = RunId::generate();
    let turn_id = TurnId::generate();
    runtime
        .emit(
            &session,
            Some(&run_id),
            Some(&turn_id),
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: Some("yolo".to_owned()),
            }),
        )
        .unwrap();
    let backend = LocalBackend::new(Policy::new(dir.path(), true).unwrap());
    let options = RunOptions::default();
    let cancel = CancelToken::new();
    let dispatch = |action: &str, arguments: serde_json::Value| {
        runtime.dispatch_tool_with_policy(
            &session,
            &run_id,
            &turn_id,
            &backend,
            &ToolCall {
                id: format!("call_{action}"),
                name: "git_worktree".to_owned(),
                arguments: {
                    let mut arguments = arguments;
                    arguments["action"] = json!(action);
                    arguments.to_string()
                },
            },
            &options,
            &cancel,
            Mode::Code,
            None,
            &[],
            dir.path().to_str().unwrap(),
            None,
            false,
        )
    };
    dispatch("enter", json!({"path": "worktree"})).unwrap();
    assert_eq!(
        runtime.show_session(&session).unwrap().shell_cwd.as_deref(),
        Some("worktree")
    );
    dispatch("exit", json!({})).unwrap();
    assert_eq!(
        runtime.show_session(&session).unwrap().shell_cwd.as_deref(),
        Some(".")
    );
    assert!(matches!(
        runtime.worktree_session(
            &session,
            &run_id,
            &turn_id,
            "enter",
            &json!({"path": outside.path()}),
            &backend,
        ),
        Err(BloraError::Policy(_))
    ));
}

#[test]
fn oversized_tool_output_is_spilled_to_disk() {
    let dir = tempfile::tempdir().unwrap();
    // Few long lines: large enough to spill, short enough to skip read_file paging.
    let big = format!("{}\n", "x".repeat(400)).repeat(100);
    std::fs::write(dir.path().join("big.txt"), &big).unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let run_id = RunId::generate();
    let turn_id = TurnId::generate();
    runtime
        .emit(
            &session,
            Some(&run_id),
            Some(&turn_id),
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: None,
            }),
        )
        .unwrap();
    let backend = LocalBackend::new(Policy::new(dir.path(), true).unwrap());
    let call = ToolCall {
        id: "call_big".to_owned(),
        name: "read_file".to_owned(),
        arguments: json!({"path": "big.txt"}).to_string(),
    };
    runtime
        .dispatch_tool_with_policy(
            &session,
            &run_id,
            &turn_id,
            &backend,
            &call,
            &RunOptions::default(),
            &CancelToken::new(),
            Mode::Code,
            None,
            &[],
            dir.path().to_str().unwrap(),
            None,
            false,
        )
        .unwrap();
    let spilled = dir.path().join(".blora/tool-output/call_big.txt");
    assert_eq!(std::fs::read_to_string(&spilled).unwrap(), big);
    let projection = runtime.show_session(&session).unwrap();
    assert!(projection.transcript.iter().any(|item| matches!(
        item,
        TranscriptItem::Tool { name, output, .. }
            if name == "read_file"
                && output
                    .as_deref()
                    .is_some_and(|text| text.contains(".blora/tool-output/call_big.txt"))
    )));
}

#[test]
fn steer_is_delivered_between_turns() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    crate::test_support::install(
        &runtime,
        std::sync::Arc::new(blora_model_test::ScriptedProvider::new()),
    );
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    runtime.queue_steer(&session, "also check README").unwrap();
    runtime
        .run(
            &session,
            "list files",
            &CancelToken::new(),
            &RunOptions {
                auto_approve: true,
                ..RunOptions::default()
            },
        )
        .unwrap();
    let projection = runtime.show_session(&session).unwrap();
    assert!(projection.transcript.iter().any(
        |item| matches!(item, TranscriptItem::User { text, .. } if text == "also check README")
    ));
    assert!(runtime.store.take_steers(&session).unwrap().is_empty());
}

struct FlakyProvider {
    failures: AtomicU32,
    inner: ScriptedProvider,
}

impl Provider for FlakyProvider {
    fn name(&self) -> &'static str {
        "flaky"
    }

    fn complete(
        &self,
        request: &CompletionRequest,
        cancel: &CancelToken,
        on_event: &mut dyn FnMut(StreamEvent) -> Result<()>,
    ) -> Result<Completion> {
        if self.failures.fetch_sub(1, Ordering::SeqCst) > 0 {
            return Err(BloraError::provider("HTTP 503 retry-after=0: busy"));
        }
        self.inner.complete(request, cancel, on_event)
    }
}

#[test]
fn retries_transient_provider_errors_then_succeeds() {
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, "/tmp");
    let run_id = RunId::generate();
    let turn_id = TurnId::generate();
    runtime
        .emit(
            &session,
            Some(&run_id),
            Some(&turn_id),
            KnownPayload::RunCreated(RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: None,
            }),
        )
        .unwrap();
    let providers: Vec<Box<dyn Provider>> = vec![Box::new(FlakyProvider {
        failures: AtomicU32::new(1),
        inner: ScriptedProvider::new(),
    })];
    let mut index = 0;
    let request = CompletionRequest {
        model: "scripted".to_owned(),
        messages: vec![blora_model::ChatMessage::text("user", "hi")],
        ..CompletionRequest::default()
    };
    let (completion, _) = runtime
        .call_with_retry(
            &session,
            &run_id,
            &turn_id,
            &providers,
            &mut index,
            "scripted",
            &request,
            &CancelToken::new(),
        )
        .unwrap();
    assert!(!completion.tool_calls.is_empty());
    let events = runtime.events(&session).unwrap();
    assert!(events.iter().any(|e| e.event_type == "retry.started"));

    // Fatal errors do not retry and do not fall through past auth failures.
    let fatal: Vec<Box<dyn Provider>> = vec![
        Box::new(FlakyProvider {
            failures: AtomicU32::new(u32::MAX / 2),
            inner: ScriptedProvider::new(),
        }),
        Box::new(ScriptedProvider::new()),
    ];
    let mut index = 0;
    // Retries are exhausted quickly because retry-after=0.
    let (completion, _) = runtime
        .call_with_retry(
            &session,
            &run_id,
            &turn_id,
            &fatal,
            &mut index,
            "scripted",
            &request,
            &CancelToken::new(),
        )
        .unwrap();
    assert_eq!(index, 1);
    assert!(!completion.tool_calls.is_empty());
}

#[test]
fn exports_and_archives_session() {
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, "/tmp");
    let exported = runtime.export_session(&session).unwrap();
    assert!(exported.as_array().unwrap().iter().any(|event| {
        event.get("type").and_then(|value| value.as_str()) == Some("session.created")
    }));
    runtime.archive_session(&session).unwrap();
    assert_eq!(
        runtime
            .show_session(&session)
            .unwrap()
            .session
            .unwrap()
            .status
            .as_str(),
        "archived"
    );
}

#[test]
fn pause_and_resume_task() {
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Work, "/tmp");
    let task_id = runtime
        .create_task(CreateTask {
            session_id: session,
            title: "later".to_owned(),
            prompt: "wait".to_owned(),
            delay_until: Some(chrono::Utc::now() + chrono::Duration::hours(1)),
            max_attempts: 1,
            auto_approve: true,
            cron: None,
        })
        .unwrap();
    runtime.pause_task(&task_id).unwrap();
    assert_eq!(
        runtime.get_task(&task_id).unwrap().status.as_str(),
        "paused"
    );
    runtime.resume_task(&task_id).unwrap();
    assert_eq!(
        runtime.get_task(&task_id).unwrap().status.as_str(),
        "queued"
    );
    let listed = runtime.list_tasks(None).unwrap();
    assert_eq!(listed[0].id, task_id);
}

#[test]
fn remembers_and_recalls() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    runtime
        .store
        .upsert_memory(dir.path().to_str().unwrap(), "k", "v", chrono::Utc::now())
        .unwrap();
    let row = runtime
        .store
        .get_memory(dir.path().to_str().unwrap(), "k")
        .unwrap()
        .unwrap();
    assert_eq!(row.value, "v");
}

#[test]
fn searches_session_transcript() {
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, "/tmp");
    crate::test_support::run_text(&runtime, &session, "unique-needle-xyz", &["found"]).unwrap();
    let hits = runtime.search_sessions("unique-needle-xyz").unwrap();
    assert_eq!(hits.len(), 1);
    assert!(runtime.search_sessions("no-such-text").unwrap().is_empty());
}

#[test]
fn search_sessions_for_user_scopes_text_and_metadata() {
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let (alice, _) = runtime.create_user("alice").unwrap();
    let (bob, _) = runtime.create_user("bob").unwrap();
    let a = session(&runtime, Mode::Code, "/tmp");
    let b = session(&runtime, Mode::Code, "/tmp");
    runtime.set_session_user(&a, &alice.id).unwrap();
    runtime.set_session_user(&b, &bob.id).unwrap();
    runtime
        .set_session_title(&a, "alice private title", false)
        .unwrap();
    runtime
        .set_session_title(&b, "bob private title", false)
        .unwrap();
    runtime
        .append_event(
            &a,
            None,
            KnownPayload::UserInput(UserInput {
                text: "alice unique transcript needle".to_owned(),
                ..Default::default()
            }),
        )
        .unwrap();
    runtime
        .append_event(
            &b,
            None,
            KnownPayload::UserInput(UserInput {
                text: "bob unique transcript needle".to_owned(),
                ..Default::default()
            }),
        )
        .unwrap();
    assert_eq!(
        runtime
            .search_sessions_for_user("alice unique transcript needle", Some(&alice.id))
            .unwrap()
            .len(),
        1
    );
    assert!(
        runtime
            .search_sessions_for_user("bob unique transcript needle", Some(&alice.id))
            .unwrap()
            .is_empty()
    );
    let metadata = runtime
        .search_sessions_for_user("private title", Some(&alice.id))
        .unwrap();
    assert_eq!(metadata.len(), 1);
    assert_eq!(metadata[0].id, a);
}

fn recap_options() -> RunOptions {
    RunOptions {
        auto_approve: true,
        recap: Some(true),
        ..RunOptions::default()
    }
}

#[test]
fn recap_completed_emits_summary_and_completes_the_run() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply("recap-work", "shell", r#"{"command":"echo recap"}"#),
            text_reply("done", "stop"),
            text_reply(
                r#"{"status":"completed","summary":"已完成修改","evidence":["list_dir"]}"#,
                "stop",
            ),
        ],
        None,
    );
    runtime
        .run(
            &session,
            "do the work",
            &CancelToken::new(),
            &recap_options(),
        )
        .unwrap();
    let recap_request = recorder
        .requests
        .lock()
        .unwrap()
        .iter()
        .filter_map(|request| {
            request
                .messages
                .iter()
                .filter_map(|message| message.content.as_deref())
                .find(|text| text.contains("## 本轮任务"))
        })
        .next()
        .expect("the reviewer receives the current-run packet")
        .to_owned();
    assert!(recap_request.contains("do the work"));
    assert!(recap_request.contains("本轮最终答复"));
    assert!(recap_request.contains("### 本轮改动与验证摘要"));
    assert!(recap_request.contains("命令: echo recap"));
    let events = runtime.events(&session).unwrap();
    let recap = events
        .iter()
        .find(|event| event.event_type == "recap.completed")
        .expect("recap.completed");
    assert_eq!(recap.payload["status"], "completed");
    assert_eq!(recap.payload["summary"], "已完成修改");
    assert!(
        events
            .iter()
            .any(|event| event.event_type == "run.completed")
    );
    let projection = runtime.show_session(&session).unwrap();
    let recap = projection.recap.expect("projected recap");
    assert_eq!(recap.status, "completed");
    assert_eq!(recap.summary, "已完成修改");
}

#[test]
fn recap_incomplete_feeds_remaining_work_back_into_the_same_run() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    let recorder = Recorder::install(
        &runtime,
        vec![
            tool_reply("recap-work", "list_dir", r#"{"path":"."}"#),
            text_reply("first pass", "stop"),
            text_reply(
                r#"{"status":"incomplete","summary":"还差测试","remaining":["运行 cargo test"]}"#,
                "stop",
            ),
            text_reply("second pass", "stop"),
            text_reply(
                r#"{"status":"completed","summary":"测试已通过","evidence":["cargo test"]}"#,
                "stop",
            ),
        ],
        None,
    );
    runtime
        .run(&session, "finish it", &CancelToken::new(), &recap_options())
        .unwrap();
    assert!(
        recorder
            .requests
            .lock()
            .unwrap()
            .iter()
            .flat_map(|request| &request.messages)
            .any(|message| message
                .content
                .as_deref()
                .is_some_and(|text| text.contains("[recap]") && text.contains("运行 cargo test"))),
        "the continuation turn must receive the recap feedback"
    );
    let events = runtime.events(&session).unwrap();
    let feedback = events
        .iter()
        .find(|event| event.event_type == "recap.feedback")
        .expect("recap.feedback");
    assert_eq!(feedback.payload["remaining"][0], "运行 cargo test");
    assert_eq!(
        events
            .iter()
            .filter(|event| event.event_type == "recap.started")
            .count(),
        2
    );
    assert_eq!(
        events
            .iter()
            .filter(|event| event.event_type == "recap.completed")
            .count(),
        1
    );
    assert!(
        events
            .iter()
            .any(|event| event.event_type == "run.completed")
    );
    let projection = runtime.show_session(&session).unwrap();
    assert!(projection.transcript.iter().any(
        |item| matches!(item, TranscriptItem::System { summary, .. } if summary.contains("未完成"))
    ));
    assert_eq!(projection.recap.unwrap().status, "completed");
}

#[test]
fn recap_paused_stops_the_run_and_resumes_under_the_same_id() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    Recorder::install(
        &runtime,
        vec![
            tool_reply("recap-work", "list_dir", r#"{"path":"."}"#),
            text_reply("done for now", "stop"),
            text_reply(
                r#"{"status":"paused","summary":"缺少凭据","needed_from_user":"提供 API key"}"#,
                "stop",
            ),
        ],
        None,
    );
    let run_id = runtime
        .run(
            &session,
            "use the API",
            &CancelToken::new(),
            &recap_options(),
        )
        .unwrap();
    let events = runtime.events(&session).unwrap();
    assert!(events.iter().any(|event| event.event_type == "run.paused"));
    assert!(
        !events
            .iter()
            .any(|event| event.event_type == "run.completed")
    );
    let projection = runtime.show_session(&session).unwrap();
    assert_eq!(
        projection.runs.last().unwrap().status,
        blora_types::RunStatus::Paused
    );
    assert_eq!(projection.recap.as_ref().unwrap().status, "paused");

    let task_id = blora_types::TaskId::generate();
    runtime
        .store
        .insert_task(
            &task_id,
            &CreateTask {
                session_id: session.clone(),
                title: "paused task".to_owned(),
                prompt: "use the API".to_owned(),
                delay_until: None,
                max_attempts: 1,
                auto_approve: true,
                cron: None,
            },
            chrono::Utc::now(),
        )
        .unwrap();
    runtime
        .emit(
            &session,
            None,
            None,
            KnownPayload::TaskCreated(blora_events::TaskCreated {
                task_id: task_id.clone(),
                title: "paused task".to_owned(),
                prompt: Some("use the API".to_owned()),
                delay_until: None,
            }),
        )
        .unwrap();
    runtime
        .store
        .cas_task_status(
            &task_id,
            &[blora_types::TaskStatus::Queued],
            blora_types::TaskStatus::Running,
            chrono::Utc::now(),
            None,
            Some(&run_id),
        )
        .unwrap();
    runtime
        .store
        .cas_task_status(
            &task_id,
            &[blora_types::TaskStatus::Running],
            blora_types::TaskStatus::Paused,
            chrono::Utc::now(),
            Some("recap paused"),
            Some(&run_id),
        )
        .unwrap();
    runtime
        .emit(
            &session,
            None,
            None,
            KnownPayload::TaskPaused(blora_events::TaskPaused {
                task_id: task_id.clone(),
            }),
        )
        .unwrap();

    Recorder::install(
        &runtime,
        vec![
            text_reply("finished after resume", "stop"),
            text_reply(
                r#"{"status":"completed","summary":"凭据已可用，任务完成"}"#,
                "stop",
            ),
        ],
        None,
    );
    let resumed = runtime
        .resume_paused_run(
            &session,
            "here is the key",
            &CancelToken::new(),
            &recap_options(),
        )
        .unwrap();
    assert_eq!(resumed, run_id);
    let events = runtime.events(&session).unwrap();
    assert!(events.iter().any(|event| event.event_type == "run.started"));
    assert!(
        events
            .iter()
            .any(|event| event.event_type == "run.completed")
    );
    let projection = runtime.show_session(&session).unwrap();
    assert_eq!(
        projection.runs.last().unwrap().status,
        blora_types::RunStatus::Completed
    );
    assert_eq!(projection.recap.unwrap().status, "completed");
    assert_eq!(
        runtime.store.get_task(&task_id).unwrap().status,
        blora_types::TaskStatus::Completed
    );
    let events = runtime.events(&session).unwrap();
    assert!(events.iter().any(|event| event.event_type == "task.paused"));
    assert!(
        events
            .iter()
            .any(|event| event.event_type == "task.completed")
    );
    let projection = runtime.show_session(&session).unwrap();
    assert!(
        projection.tasks.iter().any(|task| {
            task.id == task_id && task.status == blora_types::TaskStatus::Completed
        })
    );
}

#[test]
fn recap_impossible_completes_without_a_retry() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    Recorder::install(
        &runtime,
        vec![
            tool_reply("recap-work", "list_dir", r#"{"path":"."}"#),
            text_reply("cannot do that", "stop"),
            text_reply(
                r#"{"status":"impossible","summary":"要求与环境矛盾"}"#,
                "stop",
            ),
        ],
        None,
    );
    runtime
        .run(
            &session,
            "impossible task",
            &CancelToken::new(),
            &recap_options(),
        )
        .unwrap();
    let events = runtime.events(&session).unwrap();
    let recap = events
        .iter()
        .find(|event| event.event_type == "recap.completed")
        .unwrap();
    assert_eq!(recap.payload["status"], "impossible");
    assert!(
        events
            .iter()
            .any(|event| event.event_type == "run.completed")
    );
}

#[test]
fn recap_is_skipped_for_tool_free_runs() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    Recorder::install(&runtime, vec![text_reply("hello", "stop")], None);
    runtime
        .run(
            &session,
            "just answer",
            &CancelToken::new(),
            &recap_options(),
        )
        .unwrap();
    let events = runtime.events(&session).unwrap();
    assert!(
        !events
            .iter()
            .any(|event| event.event_type.starts_with("recap."))
    );
    assert!(
        events
            .iter()
            .any(|event| event.event_type == "run.completed")
    );
}

#[test]
fn recap_failure_is_fail_open() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    Recorder::install(
        &runtime,
        vec![
            tool_reply("recap-work", "list_dir", r#"{"path":"."}"#),
            text_reply("done", "stop"),
            // No fourth response: the recorder falls back to non-JSON "done".
        ],
        None,
    );
    runtime
        .run(&session, "do it", &CancelToken::new(), &recap_options())
        .unwrap();
    let events = runtime.events(&session).unwrap();
    assert!(
        events
            .iter()
            .any(|event| event.event_type == "recap.failed")
    );
    assert!(
        events
            .iter()
            .any(|event| event.event_type == "run.completed")
    );
    assert!(!events.iter().any(|event| event.event_type == "run.failed"));
}

#[test]
fn recap_cycle_cap_pauses_instead_of_looping_forever() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    Recorder::install(
        &runtime,
        vec![
            tool_reply("recap-work", "list_dir", r#"{"path":"."}"#),
            text_reply("first pass", "stop"),
            text_reply(
                r#"{"status":"incomplete","summary":"还差 A","remaining":["完成 A"]}"#,
                "stop",
            ),
            text_reply("second pass", "stop"),
            text_reply(
                r#"{"status":"incomplete","summary":"还差 B","remaining":["完成 B"]}"#,
                "stop",
            ),
        ],
        None,
    );
    runtime
        .run(&session, "finish it", &CancelToken::new(), &recap_options())
        .unwrap();
    let events = runtime.events(&session).unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|event| event.event_type == "recap.started")
            .count(),
        2
    );
    assert_eq!(
        events
            .iter()
            .filter(|event| event.event_type == "recap.feedback")
            .count(),
        1
    );
    let paused = events
        .iter()
        .find(|event| event.event_type == "recap.completed" && event.payload["status"] == "paused")
        .expect("recap paused");
    assert_eq!(paused.payload["cycle"], 2);
    assert!(events.iter().any(|event| event.event_type == "run.paused"));
    assert!(
        !events
            .iter()
            .any(|event| event.event_type == "run.completed")
    );
}

#[test]
fn recap_retries_once_when_the_first_answer_is_not_json() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
    let session = session(&runtime, Mode::Code, dir.path().to_str().unwrap());
    Recorder::install(
        &runtime,
        vec![
            tool_reply("recap-work", "list_dir", r#"{"path":"."}"#),
            text_reply("done", "stop"),
            text_reply("not json at all", "stop"),
            text_reply(
                r#"{"status":"completed","summary":"第二次输出合法","evidence":["list_dir"]}"#,
                "stop",
            ),
        ],
        None,
    );
    runtime
        .run(&session, "do it", &CancelToken::new(), &recap_options())
        .unwrap();
    let events = runtime.events(&session).unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|event| event.event_type == "recap.started")
            .count(),
        1,
        "the repair attempt is part of the same review cycle"
    );
    let recap = events
        .iter()
        .find(|event| event.event_type == "recap.completed")
        .expect("recap.completed");
    assert_eq!(recap.payload["status"], "completed");
    assert_eq!(recap.payload["summary"], "第二次输出合法");
    assert!(
        events
            .iter()
            .any(|event| event.event_type == "run.completed")
    );
}
