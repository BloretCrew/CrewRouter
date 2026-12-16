// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Tool batch admission, parallel precomputation, and ordered result dispatch.

use super::*;
use blora_content::ToolOutcome;

trait ClonedResult {
    fn cloned_result(self) -> Option<Result<ToolOutcome>>;
}

impl ClonedResult for Option<&Result<ToolOutcome>> {
    fn cloned_result(self) -> Option<Result<ToolOutcome>> {
        self.map(|result| match result {
            Ok(outcome) => Ok(outcome.clone()),
            Err(error) => Err(BloraError::Other(error.to_string())),
        })
    }
}

impl Runtime {
    /// Execute a batch concurrently where safe, then record results in call order.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn dispatch_batch(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        backend: &LocalBackend,
        calls: &[ToolCall],
        options: &RunOptions,
        cancel: &CancelToken,
        mode: Mode,
        mcp: Option<&crate::mcp::McpManager>,
        plugins: &[crate::plugins::PluginSpec],
        workspace: &str,
        nudge: bool,
    ) -> Result<()> {
        let current_backend = self.backend_for_permission(session_id, backend)?;
        let backend = &current_backend;
        let mut effective = options.clone();
        effective.permission = Some(backend.policy().mode());
        effective.auto_approve = backend.policy().mode().auto_approve();
        let options = &effective;
        let all_read_only = calls.len() > 1
            && self.config.context.git_snapshot
            && self.config.hooks_dir().is_none()
            && calls.iter().all(|call| {
                self.host_tool(&call.name).is_none()
                    && self.tool_enabled_for_run(&call.name, options)
                    && ToolRegistry::is_read_only(&call.name)
            });
        let child_batch = calls.len() > 1
            && backend.policy().mode() != PermissionMode::Plan
            && !cancel.is_cancelled()
            && !options.read_only
            && mode != Mode::Imagine
            && self.config.hooks_dir().is_none()
            && calls.iter().all(|call| {
                self.host_tool(&call.name).is_none()
                    && self.tool_enabled_for_run(&call.name, options)
            });
        let parallel_delegates = child_batch && calls.iter().all(|call| call.name == "delegate");
        let parallel_subagents = child_batch
            && mode == Mode::Agent
            && calls.iter().all(|call| {
                call.name == "subagent"
                    && parse_tool_arguments(&call.arguments)
                        .is_ok_and(|args| args["action"] == "spawn" && args["background"] == false)
            });
        let precomputed: Vec<Option<Result<ToolOutcome>>> = if all_read_only {
            std::thread::scope(|scope| {
                let handles: Vec<_> = calls
                    .iter()
                    .map(|call| {
                        if runtime_handled_tool(&call.name) {
                            return None;
                        }
                        Some(scope.spawn(move || {
                            let arguments: Value = serde_json::from_str(&call.arguments)
                                .unwrap_or_else(|_| json!({ "raw": call.arguments }));
                            if mode == Mode::Imagine && call.name != "generate_image" {
                                Err(BloraError::Other(
                                    "Imagine mode only runs generate_image".to_owned(),
                                ))
                            } else {
                                ToolRegistry::execute_outcome_with_services(
                                    backend,
                                    session_id.as_str(),
                                    &call.name,
                                    &arguments,
                                    &self.config.tool_services,
                                )
                            }
                        }))
                    })
                    .collect();
                handles
                    .into_iter()
                    .map(|handle| {
                        handle.map(|handle| {
                            handle.join().unwrap_or_else(|_| {
                                Err(BloraError::Other("tool thread panicked".to_owned()))
                            })
                        })
                    })
                    .collect()
            })
        } else if parallel_delegates || parallel_subagents {
            std::thread::scope(|scope| {
                let handles: Vec<_> = calls
                    .iter()
                    .map(|call| {
                        Some(scope.spawn(move || {
                            let arguments =
                                parse_tool_arguments(&call.arguments).map_err(BloraError::Other)?;
                            if parallel_subagents {
                                return self
                                    .subagent_tool(
                                        session_id, run_id, turn_id, &arguments, options, cancel,
                                    )
                                    .map(ToolOutcome::text);
                            }
                            let role = arguments
                                .get("role")
                                .and_then(Value::as_str)
                                .unwrap_or("worker");
                            let prompt = arguments
                                .get("prompt")
                                .and_then(Value::as_str)
                                .unwrap_or_default();
                            self.spawn_subagent(session_id, role, prompt, options, cancel)
                                .map(ToolOutcome::text)
                        }))
                    })
                    .collect();
                handles
                    .into_iter()
                    .map(|handle| {
                        handle.map(|handle| {
                            handle.join().unwrap_or_else(|_| {
                                Err(BloraError::Other("subagent thread panicked".to_owned()))
                            })
                        })
                    })
                    .collect()
            })
        } else {
            calls.iter().map(|_| None).collect()
        };
        let mut approval_failure = None;
        for (index, call) in calls.iter().enumerate() {
            if cancel.is_cancelled() {
                return self.cancel_run(session_id, run_id, turn_id).map(|_| ());
            }
            let ready = precomputed[index]
                .as_ref()
                .filter(|result| !matches!(result, Err(BloraError::ApprovalRequired(_))))
                .cloned_result();
            // A single tool's approval failure must not discard the remaining
            // independent calls in this model response. Keep non-interactive
            // approval-required errors visible to the caller after the batch
            // has recorded every call result.
            if let Err(error) = self.dispatch_tool_with_policy(
                session_id,
                run_id,
                turn_id,
                backend,
                call,
                options,
                cancel,
                mode,
                mcp,
                plugins,
                workspace,
                ready,
                nudge && index == calls.len() - 1,
            ) {
                match error {
                    BloraError::ApprovalRequired(summary) => {
                        approval_failure.get_or_insert(summary);
                    }
                    BloraError::Policy(message)
                        if message.contains("do not retry the same action") => {}
                    error => return Err(error),
                }
            }
        }
        if let Some(summary) = approval_failure {
            Err(BloraError::ApprovalRequired(summary))
        } else {
            Ok(())
        }
    }
}
