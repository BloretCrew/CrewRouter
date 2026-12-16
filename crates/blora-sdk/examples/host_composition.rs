// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::sync::Arc;
use std::time::Duration;

use blora_model::{Completion, ToolCall};
use blora_model_test::ScriptedProvider;
use blora_sdk::{Agent, ApprovalPolicy, Profile, ProviderConfig, ToolOutcome, tool};
use blora_storage::SqliteStore;
use serde_json::json;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let state_dir = std::env::temp_dir().join("blora-host-composition");
    std::fs::create_dir_all(&state_dir)?;
    let store = Arc::new(SqliteStore::open(state_dir.join("agent.sqlite"))?);

    let provider = Arc::new(ScriptedProvider::new());
    provider.push(Completion {
        tool_calls: vec![ToolCall {
            id: "call_write".to_owned(),
            name: "write_record".to_owned(),
            arguments: json!({"key":"demo"}).to_string(),
        }],
        finish_reason: "tool_calls".to_owned(),
        ..Completion::default()
    });
    provider.push(Completion {
        text: "The host-approved write completed.".to_owned(),
        finish_reason: "stop".to_owned(),
        ..Completion::default()
    });

    let write_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let calls = write_count.clone();
    let write = tool(
        "write_record",
        "Write a record after human approval",
        json!({"type":"object","properties":{"key":{"type":"string"}},"required":["key"]}),
        false,
        move |_ctx, arguments| {
            calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(ToolOutcome::text(format!(
                "written:{}",
                arguments["key"].as_str().unwrap_or_default()
            )))
        },
    );

    let agent = Agent::builder()
        .profile(Profile::web())
        .provider(ProviderConfig::custom(provider))
        .store(store)
        .tool(write)
        .approval_policy(ApprovalPolicy::Manual {
            timeout: Some(Duration::from_secs(300)),
        })
        .auto_title(false)
        .build()?;

    let session = agent.create_session()?;
    let run = session.run("Write the demo record.")?;
    let mut events = run.events();
    let approval_id = loop {
        let Some(event) = events.next_event()? else {
            return Err("run ended before requesting approval".into());
        };
        if event.event_type == "approval.requested"
            && let Ok(Some(blora_sdk::KnownPayload::ApprovalRequested(payload))) =
                blora_sdk::KnownPayload::from_type(&event.event_type, &event.payload)
        {
            break payload.approval_id;
        }
    };

    println!("pending approval: {approval_id}; host decides to deny");
    session.resolve_approval(&approval_id, false)?;
    let outcome = run.wait()?;
    assert_eq!(write_count.load(std::sync::atomic::Ordering::SeqCst), 0);
    println!("{:?}: {}", outcome.status, outcome.final_text);
    agent.shutdown()?;
    Ok(())
}
