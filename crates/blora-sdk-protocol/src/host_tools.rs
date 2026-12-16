// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Host-owned tool descriptor parsing and registration.

use super::*;
use remote_tool::RemoteTool;
use std::collections::HashSet;

pub(super) fn parse_tools(
    descriptors: &[Value],
    rpc: RpcHost,
) -> std::result::Result<Vec<Arc<RemoteTool>>, Value> {
    let mut names = HashSet::new();
    let mut tools = Vec::with_capacity(descriptors.len());
    for descriptor in descriptors {
        let remote = RemoteTool::from_json(descriptor, rpc.clone())?;
        if !names.insert(remote.name().to_owned()) {
            return Err(rpc_error(
                -32001,
                "invalid_config",
                "duplicate host tool name",
            ));
        }
        tools.push(Arc::new(remote));
    }
    Ok(tools)
}

impl Server {
    pub(super) fn host_tools_register(
        &mut self,
        params: Value,
    ) -> std::result::Result<Value, Value> {
        let agent = self.agent()?;
        let descriptors = params
            .get("tools")
            .and_then(Value::as_array)
            .ok_or_else(|| rpc_error(-32001, "invalid_config", "tools is required"))?;
        let tools = parse_tools(descriptors, self.rpc.clone())?;
        let mut registered = Vec::with_capacity(tools.len());
        for tool in tools {
            registered.push(tool.name().to_owned());
            agent.register_tool(tool).map_err(sdk_error)?;
        }
        Ok(json!({"registered":registered}))
    }
}
