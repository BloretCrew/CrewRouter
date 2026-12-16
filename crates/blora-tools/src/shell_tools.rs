// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Shell tool argument policy and execution.

use crate::{
    ToolServices,
    arguments::{optional_bool, optional_str, required_str},
};
use blora_exec::{LocalBackend, ShellKind};
use blora_types::Result;
use serde_json::Value;

pub(super) fn execute(
    backend: &LocalBackend,
    arguments: &Value,
    services: &ToolServices,
) -> Result<String> {
    let command = required_str(arguments, "command")?;
    let cwd = optional_str(arguments, "cwd").unwrap_or(".");
    let kind = if arguments
        .get("background")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        ShellKind::Background
    } else if optional_bool(arguments, "pty") || services.pty_enabled {
        ShellKind::Pty
    } else {
        let timeout = arguments
            .get("timeout_seconds")
            .and_then(Value::as_u64)
            .map(|seconds| std::time::Duration::from_secs(seconds.clamp(1, 600)));
        ShellKind::Foreground(timeout)
    };
    Ok(backend.shell_prepared(command, cwd, kind)?.text)
}
