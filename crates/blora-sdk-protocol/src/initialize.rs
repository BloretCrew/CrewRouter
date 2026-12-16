// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Agent bootstrap and initialization policy for the stdio protocol.

use super::*;
use crate::config::{
    parse_approval, parse_fetch_options, parse_profile, parse_provider, parse_question,
    parse_search_config, parse_storage, parse_workspace,
};

pub(super) fn build_agent(
    params: &Value,
    allow_test_provider: bool,
    rpc: &RpcHost,
    manual_approval: &mut bool,
    manual_input: &mut bool,
) -> std::result::Result<Agent, Value> {
    if params
        .get("protocolVersion")
        .is_some_and(|version| version.as_str() != Some(PROTOCOL_VERSION))
    {
        return Err(rpc_error(
            -32013,
            "protocol_version_unsupported",
            "unsupported stdio protocol version",
        ));
    }
    let profile = params
        .get("profile")
        .and_then(Value::as_str)
        .map(parse_profile)
        .transpose()?
        .unwrap_or(Profile::full());
    let mut builder = Agent::builder().profile(profile);
    if parse_workspace(params.get("workspace")) {
        builder = builder.ephemeral_workspace();
    } else if let Some(path) = params.get("workspace").and_then(Value::as_str) {
        builder = builder.workspace(path);
    }
    builder = builder.storage(parse_storage(params.get("persistence"))?);
    let provider = params
        .get("provider")
        .ok_or_else(|| rpc_error(-32001, "invalid_config", "provider is required"))?;
    if provider.get("kind").and_then(Value::as_str).is_none() {
        return Err(rpc_error(
            -32001,
            "invalid_config",
            "provider.kind must be explicitly set",
        ));
    }
    if provider.get("kind").and_then(Value::as_str) == Some("env") {
        builder = builder.inherit_env(true);
    }
    if provider.get("kind").and_then(Value::as_str) == Some("scripted") && !allow_test_provider {
        return Err(rpc_error(
            -32001,
            "invalid_config",
            "scripted provider requires --allow-test-provider",
        ));
    }
    builder = builder.provider(parse_provider(provider)?);
    if let Some(search) = params.get("search").filter(|value| !value.is_null()) {
        builder = builder.search_config(parse_search_config(search)?);
    }
    if let Some(fetch) = params.get("fetch").filter(|value| !value.is_null()) {
        builder = builder.fetch_options(parse_fetch_options(fetch)?);
    }
    if let Some(callbacks) = params.get("callbacks") {
        if let Some(approval) = callbacks.get("approval").and_then(Value::as_str) {
            builder = builder.approval_policy(parse_approval(approval)?);
            *manual_approval = approval == "manual";
        }
        if let Some(question) = callbacks.get("question").and_then(Value::as_str) {
            builder = builder.question_policy(parse_question(question)?);
            *manual_input = question == "manual";
        }
    }
    if let Some(tools) = params.get("hostTools").and_then(Value::as_array) {
        for remote in host_tools::parse_tools(tools, rpc.clone())? {
            builder = builder.tool(remote);
        }
    }
    builder.build().map_err(sdk_error)
}

impl Server {
    pub(super) fn initialize(&mut self, params: Value) -> std::result::Result<Value, Value> {
        if self.agent.is_some() {
            return Err(rpc_error(-32014, "invalid_state", "already initialized"));
        }
        self.agent = Some(build_agent(
            &params,
            self.allow_test_provider,
            &self.rpc,
            &mut self.manual_approval,
            &mut self.manual_input,
        )?);
        Ok(json!({
            "serverInfo":{"name":"blora-agent","version":env!("CARGO_PKG_VERSION")},
            "protocolVersion":PROTOCOL_VERSION,
            "eventSchemaVersion":blora_types::SCHEMA_VERSION,
            "capabilities":{"singleTurnCompletion":true,"hostToolCallbacks":true,"manualApproval":true,"hostOwnedSessionStore":false}
        }))
    }
}
