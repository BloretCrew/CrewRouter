// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Shell execution and persistent working-directory updates for run tools.

use super::{KnownPayload, Runtime};
use blora_events::SessionCwdChanged;
use blora_exec::{LocalBackend, ShellKind, shell_cwd_after};
use blora_types::{BloraError, CancelToken, Result, RunId, SessionId, TurnId};
use serde_json::Value;

impl Runtime {
    pub(super) fn execute_shell(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        backend: &LocalBackend,
        arguments: &Value,
        cancel: &CancelToken,
    ) -> Result<String> {
        let command = arguments
            .get("command")
            .and_then(Value::as_str)
            .unwrap_or("");
        if command.is_empty() {
            return Err(BloraError::Other("missing string field command".to_owned()));
        }
        let previous = self
            .show_session(session_id)?
            .shell_cwd
            .filter(|cwd| !cwd.is_empty())
            .unwrap_or_else(|| ".".to_owned());
        let requested = arguments
            .get("cwd")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|cwd| !cwd.is_empty())
            .unwrap_or(previous.as_str());
        let effective = backend.normalize_cwd(requested)?;
        let kind = if arguments
            .get("background")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            ShellKind::Background
        } else if arguments
            .get("pty")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || std::env::var("BLORA_PTY").ok().as_deref() == Some("1")
        {
            ShellKind::Pty
        } else {
            let timeout = arguments
                .get("timeout_seconds")
                .and_then(Value::as_u64)
                .map(|secs| std::time::Duration::from_secs(secs.clamp(1, 600)));
            ShellKind::Foreground(timeout)
        };
        let output = backend.shell_prepared_cancellable(command, &effective, kind, cancel)?;
        let next = backend.normalize_cwd(&shell_cwd_after(&effective, command, output.success))?;
        if next != previous {
            self.emit(
                session_id,
                Some(run_id),
                Some(turn_id),
                KnownPayload::SessionCwdChanged(SessionCwdChanged { cwd: next.clone() }),
            )?;
        }
        let mut text = output.text;
        text.push_str(&format!("\n[cwd {next}]"));
        Ok(text)
    }
}
