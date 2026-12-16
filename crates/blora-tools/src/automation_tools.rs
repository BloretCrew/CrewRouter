// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Browser and computer-use tool execution and screenshot attachment handling.

use blora_content::{ContentPart, ImageData, ToolOutcome};
use blora_exec::{AttachmentStore, LocalBackend};
use blora_types::Result;
use serde_json::Value;

use crate::arguments::{optional_bool, optional_str, required_str};

pub(super) fn computer_outcome(
    backend: &LocalBackend,
    session_id: &str,
    arguments: &Value,
) -> Result<ToolOutcome> {
    backend
        .policy()
        .require(backend.policy().computer_use(), "computer")?;
    let output = blora_automation::computer::action(
        backend.policy().workspace(),
        &blora_automation::ComputerRequest {
            action: required_str(arguments, "action")?.to_owned(),
            x: arguments.get("x").and_then(Value::as_i64),
            y: arguments.get("y").and_then(Value::as_i64),
            text: optional_str(arguments, "text").map(str::to_owned),
            key: optional_str(arguments, "key").map(str::to_owned),
            amount: arguments.get("amount").and_then(Value::as_i64),
        },
    )?;
    let Some(bytes) = output.image else {
        return Ok(ToolOutcome::text(output.text));
    };
    let reference = AttachmentStore::new(backend.policy().workspace()).save_bytes(
        session_id,
        "image",
        "image/png",
        Some("computer.png"),
        &bytes,
    )?;
    Ok(ToolOutcome::from_parts(vec![
        ContentPart::text(output.text),
        ContentPart::Image {
            media_type: "image/png".to_owned(),
            data: ImageData::Path {
                path: reference.path,
                sha256: Some(reference.sha256),
                bytes: Some(reference.bytes),
            },
            detail: None,
            alt: Some("computer screenshot".to_owned()),
        },
    ]))
}

pub(super) fn browser_outcome(
    backend: &LocalBackend,
    session_id: &str,
    arguments: &Value,
) -> Result<ToolOutcome> {
    let action = required_str(arguments, "action")?;
    if matches!(action, "open" | "navigate") {
        let url = required_str(arguments, "url")?;
        let parsed = blora_automation::validate_url(url)?;
        backend.policy().require(
            backend.policy().browser_navigate(parsed.as_str()),
            &format!("browser {action} {url}"),
        )?;
    }
    let output = blora_automation::action(
        backend.policy().workspace(),
        &blora_automation::BrowserRequest {
            action: action.to_owned(),
            url: optional_str(arguments, "url").map(str::to_owned),
            selector: optional_str(arguments, "selector").map(str::to_owned),
            reference: optional_str(arguments, "ref").map(str::to_owned),
            text: optional_str(arguments, "text").map(str::to_owned),
            key: optional_str(arguments, "key").map(str::to_owned),
            x: arguments.get("x").and_then(Value::as_i64),
            y: arguments.get("y").and_then(Value::as_i64),
            full_page: optional_bool(arguments, "full_page"),
            expression: optional_str(arguments, "expression").map(str::to_owned),
            timeout_secs: arguments.get("timeout_seconds").and_then(Value::as_u64),
            accept: arguments.get("accept").and_then(Value::as_bool),
            prompt_text: optional_str(arguments, "prompt_text").map(str::to_owned),
            method: optional_str(arguments, "method").map(str::to_owned),
            params: arguments.get("params").cloned(),
        },
    )?;
    let Some(bytes) = output.image else {
        return Ok(ToolOutcome::text(output.text));
    };
    let reference = AttachmentStore::new(backend.policy().workspace()).save_bytes(
        session_id,
        "image",
        "image/png",
        Some("browser.png"),
        &bytes,
    )?;
    Ok(ToolOutcome::from_parts(vec![
        ContentPart::text(output.text),
        ContentPart::Image {
            media_type: "image/png".to_owned(),
            data: ImageData::Path {
                path: reference.path,
                sha256: Some(reference.sha256),
                bytes: Some(reference.bytes),
            },
            detail: None,
            alt: Some("browser screenshot".to_owned()),
        },
    ]))
}
