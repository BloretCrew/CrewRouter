// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! JSON-RPC host-tool adapter exposed to SDK-managed agent runs.

use super::{RpcHost, rpc_error, valid_tool_name};
use blora_sdk::{Tool, ToolCallContext, ToolDefinition, ToolError, ToolOutcome};
use serde_json::{Value, json};
use std::sync::mpsc::sync_channel;
use std::time::{Duration, Instant};

pub(super) struct RemoteTool {
    definition: ToolDefinition,
    rpc: RpcHost,
}

impl RemoteTool {
    pub(super) fn from_json(value: &Value, rpc: RpcHost) -> std::result::Result<Self, Value> {
        let name = value
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| rpc_error(-32001, "invalid_config", "tool name is required"))?;
        if name.starts_with("mcp__") || name.starts_with("plugin__") {
            return Err(rpc_error(-32001, "invalid_config", "reserved tool name"));
        }
        if !valid_tool_name(name) {
            return Err(rpc_error(-32001, "invalid_config", "invalid tool name"));
        }
        let description = value
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let parameters = value
            .get("parameters")
            .cloned()
            .unwrap_or_else(|| json!({"type":"object","properties":{}}));
        let read_only = value
            .get("readOnly")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let requires_approval = value
            .get("requiresApproval")
            .and_then(Value::as_bool)
            .unwrap_or(!read_only);
        Ok(Self {
            definition: ToolDefinition {
                name: name.to_owned(),
                description: description.to_owned(),
                parameters,
                read_only,
                requires_approval,
            },
            rpc,
        })
    }

    pub(super) fn name(&self) -> &str {
        &self.definition.name
    }
}

impl Tool for RemoteTool {
    fn definition(&self) -> ToolDefinition {
        self.definition.clone()
    }

    fn call(
        &self,
        ctx: &ToolCallContext,
        arguments: Value,
    ) -> std::result::Result<ToolOutcome, ToolError> {
        let request_id = ctx.call_id.clone();
        let (sender, receiver) = sync_channel(1);
        self.rpc.register_host_call(request_id.clone(), sender);
        let _guard = PendingCallGuard {
            rpc: self.rpc.clone(),
            request_id: request_id.clone(),
        };
        self.rpc.write(json!({"jsonrpc":"2.0","id":request_id,"method":"host_tool.invoke","params":{"callId":ctx.call_id,"tool":self.definition.name,"arguments":arguments,"sessionId":ctx.session_id.to_string(),"runId":ctx.run_id.to_string(),"timeoutMs":30000}}));
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            if ctx.cancel.is_cancelled() {
                self.rpc.cancel_host_tool(&request_id, "cancelled");
                return Err(ToolError::new("host tool cancelled"));
            }
            if Instant::now() >= deadline {
                self.rpc.cancel_host_tool(&request_id, "timeout");
                return Err(ToolError::new("host tool timed out"));
            }
            match receiver.recv_timeout(Duration::from_millis(50)) {
                Ok(Ok(value)) => {
                    return serde_json::from_value::<ToolOutcome>(value).map_err(|error| {
                        ToolError::new(format!("invalid host tool result: {error}"))
                    });
                }
                Ok(Err(error)) => {
                    return Err(ToolError::new(
                        error
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("host tool failed"),
                    ));
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(ToolError::new("host tool connection closed"));
                }
            }
        }
    }
}

struct PendingCallGuard {
    rpc: RpcHost,
    request_id: String,
}

impl Drop for PendingCallGuard {
    fn drop(&mut self) {
        self.rpc.unregister_host_call(&self.request_id);
    }
}
