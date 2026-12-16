// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

impl Runtime {
    pub(super) fn execute_code_tool(
        &self,
        session_id: &SessionId,
        _run_id: &RunId,
        _turn_id: &TurnId,
        arguments: &Value,
        backend: &LocalBackend,
        options: &RunOptions,
        cancel: &CancelToken,
    ) -> Result<String> {
        if !backend.isolation().supports_host_code() {
            return Err(BloraError::Policy(
                "execute_code cannot guarantee the configured isolation".into(),
            ));
        }
        backend
            .policy()
            .require(backend.policy().code_exec(), "execute_code")?;
        let language = arguments
            .get("language")
            .and_then(Value::as_str)
            .ok_or_else(|| BloraError::Other("execute_code needs language".to_owned()))?;
        let code = arguments
            .get("code")
            .and_then(Value::as_str)
            .filter(|code| !code.trim().is_empty())
            .ok_or_else(|| BloraError::Other("execute_code needs code".to_owned()))?;
        let timeout = arguments
            .get("timeout_seconds")
            .and_then(Value::as_u64)
            .map_or(60, |value| value.clamp(1, 600));
        let request = blora_ptc::PtcRequest {
            language: language.to_owned(),
            code: code.to_owned(),
            timeout: std::time::Duration::from_secs(timeout),
            max_tool_calls: arguments
                .get("max_tool_calls")
                .and_then(Value::as_u64)
                .map_or(50, |value| value.clamp(1, 200) as usize),
        };
        let output = blora_ptc::run(&request, backend.policy().workspace(), |tool, args| {
            if !self.tool_enabled_for_run(tool, options)
                || self.session_permission_mode(session_id, backend.policy().mode())?
                    != backend.policy().mode()
                || cancel.is_cancelled()
            {
                return Err(BloraError::Policy(
                    "nested tool blocked by current policy".into(),
                ));
            }
            if matches!(tool, "web_search" | "web_fetch") {
                return self.execute_web(session_id, backend, options, tool, args, cancel, None);
            }
            ToolRegistry::execute_outcome_with_services(
                backend,
                session_id.as_str(),
                tool,
                args,
                &self.config.tool_services,
            )
            .map(|outcome| outcome.as_text())
        })?;
        let mut out = String::new();
        if !output.stdout.is_empty() {
            out.push_str("stdout:\n");
            out.push_str(&output.stdout);
            out.push('\n');
        }
        if !output.stderr.is_empty() {
            out.push_str("stderr:\n");
            out.push_str(&output.stderr);
            out.push('\n');
        }
        if !output.logs.is_empty() {
            out.push_str("logs:\n");
            out.push_str(&output.logs.join("\n"));
            out.push('\n');
        }
        if let Some(value) = output.value {
            out.push_str("result: ");
            out.push_str(
                &serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string()),
            );
            out.push('\n');
        }
        if out.is_empty() {
            out.push_str("execute_code finished without output");
        }
        Ok(out)
    }
}
