// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Git status, history, and worktree tool execution.

use blora_exec::LocalBackend;
use blora_types::{BloraError, Result};
use serde_json::Value;

use crate::arguments::{optional_bool, optional_str};

pub(super) fn execute(backend: &LocalBackend, name: &str, arguments: &Value) -> Result<String> {
    match name {
        "git_status" => backend.git_status(),
        "git_diff" => backend.git_diff_with(
            optional_bool(arguments, "staged"),
            optional_bool(arguments, "stat"),
            optional_str(arguments, "path"),
        ),
        "git_log" => backend.git_log_with(
            arguments
                .get("limit")
                .and_then(Value::as_u64)
                .map_or(20, |limit| limit as usize),
            optional_str(arguments, "path"),
        ),
        "git_branch" => backend.git_branch(),
        "git_worktree" => backend.git_worktree(
            optional_str(arguments, "action").unwrap_or("list"),
            optional_str(arguments, "path"),
        ),
        other => Err(BloraError::Other(format!("unknown git tool: {other}"))),
    }
}
