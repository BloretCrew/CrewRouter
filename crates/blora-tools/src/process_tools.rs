// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_exec::LocalBackend;
use blora_types::{BloraError, Result};
use serde_json::Value;

use crate::arguments::{optional_bool, optional_str, process_key};

pub(super) fn execute(backend: &LocalBackend, arguments: &Value) -> Result<String> {
    let action = optional_str(arguments, "action").unwrap_or("list");
    if action == "list" {
        return backend.process_list();
    }
    let key = process_key(arguments)?;
    match action {
        "kill" => backend.process_kill(&key),
        "output" => {
            let cursor = arguments
                .get("cursor")
                .and_then(Value::as_u64)
                .map_or(0, |value| value as usize);
            let max_bytes = arguments
                .get("max_bytes")
                .and_then(Value::as_u64)
                .map_or(64 * 1024, |value| value as usize);
            let (text, next, _) = backend.process_output(&key, cursor, max_bytes)?;
            Ok(format!("{text}\n[next cursor {next}]"))
        }
        "wait" => {
            let timeout = arguments
                .get("timeout_seconds")
                .and_then(Value::as_u64)
                .map_or(60, |value| value.clamp(1, 600));
            backend.process_wait(&key, std::time::Duration::from_secs(timeout))
        }
        "stdin" => {
            let data = optional_str(arguments, "data").unwrap_or_default();
            let close = optional_bool(arguments, "close_stdin");
            backend.process_stdin(&key, data, close)
        }
        other => Err(BloraError::Other(format!(
            "unknown process action: {other}"
        ))),
    }
}
