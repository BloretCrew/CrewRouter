// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Language-server tool request validation and execution.

use blora_exec::LocalBackend;
use blora_types::Result;
use serde_json::Value;

use crate::arguments::{optional_str, required_str};

pub(super) fn execute(backend: &LocalBackend, arguments: &Value) -> Result<String> {
    let path = required_str(arguments, "path")?;
    let server = blora_lsp::server_for(backend.policy().workspace(), path)?;
    backend.policy().require(
        backend.policy().lsp_server(&server),
        &format!("lsp {server}"),
    )?;
    let request = blora_lsp::LspRequest {
        action: required_str(arguments, "action")?.to_owned(),
        path: path.to_owned(),
        line: arguments
            .get("line")
            .and_then(Value::as_u64)
            .map(|value| value as u32),
        character: arguments
            .get("character")
            .and_then(Value::as_u64)
            .map(|value| value as u32),
        query: optional_str(arguments, "query").map(str::to_owned),
        timeout_secs: arguments.get("timeout_seconds").and_then(Value::as_u64),
    };
    blora_lsp::action(backend.policy().workspace(), &request)
}
