// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use blora_model::{Completion, StreamEvent, ToolCall};
use blora_model_test::ScriptedProvider;
use blora_sdk::{
    Agent, ApprovalPolicy, ChatMessage, CompletionRequestSpec, KnownPayload, ModelClient, Profile,
    ProviderConfig, RunStatus, SdkError, Storage, ToolDeclaration, ToolOutcome, tool,
};
use blora_storage::SqliteStore;
use serde_json::json;

fn walk(root: &std::path::Path) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            out.push(
                path.strip_prefix(root)
                    .unwrap_or(&path)
                    .display()
                    .to_string(),
            );
            if path.is_dir() {
                stack.push(path);
            }
        }
    }
    out
}

fn mock_with(completions: Vec<Completion>) -> Arc<ScriptedProvider> {
    let provider = Arc::new(ScriptedProvider::new());
    for completion in completions {
        provider.push(completion);
    }
    provider
}

fn text_completion(text: &str) -> Completion {
    Completion {
        text: text.to_owned(),
        finish_reason: "stop".to_owned(),
        ..Completion::default()
    }
}

fn tool_completion(name: &str, arguments: serde_json::Value) -> Completion {
    Completion {
        tool_calls: vec![ToolCall {
            id: format!("call_{name}"),
            name: name.to_owned(),
            arguments: arguments.to_string(),
        }],
        finish_reason: "tool_calls".to_owned(),
        ..Completion::default()
    }
}

#[test]
fn basic_chat_completes() {
    let dir = tempfile::tempdir().unwrap();
    let provider = mock_with(vec![text_completion("Hello from SDK")]);
    let agent = Agent::builder()
        .profile(Profile::full())
        .workspace(dir.path())
        .storage(Storage::memory())
        .provider(ProviderConfig::custom(provider))
        .auto_title(false)
        .build()
        .unwrap();
    let session = agent.create_session().unwrap();
    let outcome = session.run_blocking("hello").unwrap();
    assert_eq!(outcome.status, RunStatus::Completed);
    assert_eq!(outcome.final_text, "Hello from SDK");
}

#[test]
fn model_client_returns_tool_calls_without_dispatching_them() {
    let provider = mock_with(vec![Completion {
        text: "checking models".to_owned(),
        tool_calls: vec![ToolCall {
            id: "call_list".to_owned(),
            name: "list_models".to_owned(),
            arguments: "{}".to_owned(),
        }],
        input_tokens: 11,
        output_tokens: 4,
        cached_tokens: 2,
        finish_reason: "tool_calls".to_owned(),
    }]);
    let client = ModelClient::new(provider);
    let mut streamed = Vec::new();
    let completion = client
        .complete(
            CompletionRequestSpec::new(
                "crewrouter-model",
                vec![ChatMessage::text("user", "list models")],
            )
            .tools(vec![ToolDeclaration {
                name: "list_models".to_owned(),
                description: "List available models".to_owned(),
                parameters: json!({"type":"object"}),
            }]),
            &blora_sdk::CancelToken::new(),
            &mut |event| {
                streamed.push(event);
                Ok(())
            },
        )
        .unwrap();

    assert_eq!(completion.text, "checking models");
    assert_eq!(completion.tool_calls.len(), 1);
    assert_eq!(completion.tool_calls[0].name, "list_models");
    assert_eq!(completion.input_tokens, 11);
    assert_eq!(completion.output_tokens, 4);
    assert_eq!(completion.cached_tokens, 2);
    assert_eq!(completion.finish_reason, "tool_calls");
    assert!(
        streamed.iter().any(
            |event| matches!(event, StreamEvent::ToolCall(call) if call.name == "list_models")
        )
    );
}

#[test]
fn persistent_store_reopens_session_and_event_history() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("host-owned.sqlite");
    let store = Arc::new(SqliteStore::open(&path).unwrap());
    let agent = Agent::builder()
        .profile(Profile::web())
        .provider(ProviderConfig::custom(mock_with(vec![text_completion(
            "saved history",
        )])))
        .store(store.clone())
        .auto_title(false)
        .build()
        .unwrap();
    let session = agent.create_session().unwrap();
    let session_id = session.id().clone();
    assert_eq!(
        session.run_blocking("persist this").unwrap().final_text,
        "saved history"
    );
    let sequence = session.last_sequence().unwrap();
    agent.shutdown().unwrap();
    drop(session);
    drop(agent);
    drop(store);

    let reopened_store = Arc::new(SqliteStore::open(&path).unwrap());
    let reopened = Agent::builder()
        .profile(Profile::web())
        .provider(ProviderConfig::custom(mock_with(vec![text_completion(
            "reopened",
        )])))
        .store(reopened_store)
        .auto_title(false)
        .build()
        .unwrap();
    let resumed = reopened.resume_session(&session_id).unwrap();
    assert!(resumed.last_sequence().unwrap() >= sequence);
    let mut stream = resumed.events_from(0);
    let mut events = Vec::new();
    while let Some(event) = stream.next_event().unwrap() {
        events.push(event);
    }
    assert!(
        events
            .iter()
            .any(|event| event.event_type == "run.completed")
    );
    assert!(resumed.projection().unwrap().transcript.iter().any(
        |item| matches!(item, blora_sdk::TranscriptItem::Assistant { text, .. } if text == "saved history")
    ));
}

#[test]
fn manual_approval_can_be_observed_and_resolved_by_host() {
    let dir = tempfile::tempdir().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let tool_calls = calls.clone();
    let write_tool = tool(
        "set_value",
        "Set a value",
        json!({"type":"object","properties":{"value":{"type":"string"}},"required":["value"]}),
        false,
        move |_ctx, args| {
            tool_calls.fetch_add(1, Ordering::SeqCst);
            Ok(ToolOutcome::text(
                args["value"].as_str().unwrap_or_default(),
            ))
        },
    );
    let provider = mock_with(vec![
        tool_completion("set_value", json!({"value":"approved"})),
        text_completion("done"),
    ]);
    let agent = Agent::builder()
        .profile(Profile::full())
        .workspace(dir.path())
        .storage(Storage::memory())
        .provider(ProviderConfig::custom(provider))
        .tool(write_tool)
        .approval_policy(ApprovalPolicy::Manual {
            timeout: Some(std::time::Duration::from_secs(2)),
        })
        .auto_title(false)
        .build()
        .unwrap();
    let session = agent.create_session().unwrap();
    let run = session.run("set value").unwrap();
    let session_id = session.id().clone();
    let runtime = agent.runtime().clone();
    let worker = std::thread::spawn(move || run.wait().unwrap());

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    let approval = loop {
        let pending = runtime.pending_approvals(&session_id).unwrap();
        if let Some(approval) = pending.into_iter().next() {
            break approval;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "approval was not recorded"
        );
        std::thread::sleep(std::time::Duration::from_millis(10));
    };
    assert_eq!(approval.capability, "set_value");
    assert_eq!(approval.status, "pending");
    session.resolve_approval(&approval.id, false).unwrap();
    let outcome = worker.join().unwrap();
    assert_eq!(outcome.status, RunStatus::Completed);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert_eq!(runtime.pending_approvals(&session_id).unwrap().len(), 0);
}

#[test]
fn provider_is_required() {
    let result = Agent::builder().profile(Profile::web()).build();
    assert!(matches!(result, Err(SdkError::ProviderRequired)));
}

#[test]
fn web_profile_rejects_write_file() {
    let provider = mock_with(vec![
        tool_completion(
            "write_file",
            json!({"path": "owned.txt", "contents": "should not exist"}),
        ),
        text_completion("done"),
    ]);
    let agent = Agent::builder()
        .profile(Profile::web())
        .provider(ProviderConfig::custom(provider))
        .build()
        .unwrap();
    let session = agent.create_session().unwrap();
    let outcome = session.run_blocking("write a file").unwrap();
    assert_eq!(outcome.status, RunStatus::Completed);

    let mut stream = session.events_from(0);
    let mut failure = None;
    while let Some(event) = stream.next_event().unwrap() {
        if event.event_type == "tool.failed"
            && let Ok(Some(KnownPayload::ToolFailed(payload))) =
                KnownPayload::from_type(&event.event_type, &event.payload)
        {
            failure = Some(payload);
        }
    }
    let failure = failure.expect("write_file should have failed");
    assert_eq!(failure.tool, "write_file");
    assert!(failure.error.contains("not enabled"), "{}", failure.error);
    let entries: Vec<_> = walk(agent.workspace());
    assert!(
        !agent.workspace().join(".blora").exists(),
        "unexpected workspace entries: {entries:?}"
    );
    let projection = session.projection().unwrap();
    assert!(projection.transcript.iter().any(
        |item| matches!(item, blora_sdk::TranscriptItem::Tool { name, status, .. } if name == "write_file" && status == "failed")
    ));
}

#[test]
fn custom_tool_runs_and_returns_text() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let echo = tool(
        "echo",
        "Echo the provided text",
        json!({
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"]
        }),
        true,
        move |_ctx, arguments| {
            counter.fetch_add(1, Ordering::SeqCst);
            let text = arguments
                .get("text")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            Ok(ToolOutcome::text(text))
        },
    );
    let provider = mock_with(vec![
        tool_completion("echo", json!({"text": "hi"})),
        text_completion("after tool"),
    ]);
    let dir = tempfile::tempdir().unwrap();
    let agent = Agent::builder()
        .profile(Profile::full())
        .workspace(dir.path())
        .provider(ProviderConfig::custom(provider))
        .tool(echo)
        .auto_title(false)
        .build()
        .unwrap();
    let session = agent.create_session().unwrap();
    let outcome = session.run_blocking("use echo").unwrap();
    assert_eq!(outcome.status, RunStatus::Completed);
    assert_eq!(outcome.final_text, "after tool");
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[test]
fn approval_deny_blocks_custom_tool() {
    let calls = Arc::new(AtomicUsize::new(0));
    let counter = calls.clone();
    let dangerous = tool(
        "dangerous",
        "A tool that needs approval",
        json!({"type": "object", "properties": {}}),
        false,
        move |_ctx, _arguments| {
            counter.fetch_add(1, Ordering::SeqCst);
            Ok(ToolOutcome::text("executed"))
        },
    );
    let provider = mock_with(vec![
        tool_completion("dangerous", json!({})),
        text_completion("denied"),
    ]);
    let dir = tempfile::tempdir().unwrap();
    let agent = Agent::builder()
        .profile(Profile::full())
        .workspace(dir.path())
        .provider(ProviderConfig::custom(provider))
        .tool(dangerous)
        .approval_policy(ApprovalPolicy::DenyAll)
        .auto_title(false)
        .build()
        .unwrap();
    let session = agent.create_session().unwrap();
    let outcome = session.run_blocking("run dangerous").unwrap();
    assert_eq!(outcome.status, RunStatus::Completed);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert_eq!(outcome.final_text, "denied");
}

#[test]
fn live_input_and_follow_up_have_distinct_run_boundaries() {
    struct Gate(std::sync::Barrier, AtomicUsize);
    impl blora_model::Provider for Gate {
        fn name(&self) -> &str {
            "gate"
        }
        fn complete(
            &self,
            _: &blora_model::CompletionRequest,
            _: &blora_types::CancelToken,
            _: &mut dyn FnMut(StreamEvent) -> blora_types::Result<()>,
        ) -> blora_types::Result<Completion> {
            let index = self.1.fetch_add(1, Ordering::SeqCst);
            if index == 0 {
                self.0.wait();
            }
            Ok(text_completion(&format!("reply {index}")))
        }
    }
    let provider = Arc::new(Gate(std::sync::Barrier::new(2), AtomicUsize::new(0)));
    let dir = tempfile::tempdir().unwrap();
    let agent = Agent::builder()
        .profile(Profile::full())
        .workspace(dir.path())
        .storage(Storage::memory())
        .provider(ProviderConfig::custom(provider.clone()))
        .auto_title(false)
        .build()
        .unwrap();
    let session = agent.create_session().unwrap();
    let handle = session.run("start").unwrap();
    let item = handle.follow_up("later").unwrap();
    assert!(
        session
            .update_input(item.id, "edit", Some("edited"))
            .unwrap()
    );
    let extra = session.follow_up("cancel me").unwrap();
    assert!(session.update_input(extra.id, "cancel", None).unwrap());
    provider.0.wait();
    assert_eq!(handle.wait().unwrap().final_text, "reply 0");
    assert_eq!(session.projection().unwrap().runs.len(), 2);
    assert!(session.pending_inputs().unwrap().is_empty());
    assert_eq!(provider.1.load(Ordering::SeqCst), 2);
}
