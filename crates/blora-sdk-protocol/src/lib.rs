// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::collections::HashMap;
use std::io::BufWriter;
use std::sync::{Arc, Condvar, Mutex};

use blora_sdk::{Agent, CancelToken, Profile, Session, SessionId};
use serde_json::{Value, json};

/// Protocol version advertised by this implementation.
pub const PROTOCOL_VERSION: &str = "1.0";

struct Server {
    agent: Option<Agent>,
    runs: run_api::RunRegistry,
    subscriptions: Arc<Mutex<HashMap<String, subscriptions::Subscription>>>,
    rpc: RpcHost,
    allow_test_provider: bool,
    manual_approval: bool,
    manual_input: bool,
}

mod completion_api;
mod decision_api;
mod host_rpc;
mod host_tools;
mod initialize;
mod protocol_router;
mod remote_tool;
mod request_options;
mod rpc_mapping;
mod run_api;
mod session_api;
mod stdio;
mod subscriptions;
mod validation;
use rpc_mapping::{outcome_json, sdk_error, session_id};
pub use stdio::serve_stdio;
mod config;
mod lifecycle;
use validation::{id_key, rpc_error, valid_tool_name};

use host_rpc::RpcHost;

impl Server {
    fn new(stdout: BufWriter<std::io::Stdout>, allow_test_provider: bool) -> Self {
        let writer = Arc::new(Mutex::new(stdout));
        Self {
            agent: None,
            runs: run_api::RunRegistry::default(),
            subscriptions: Arc::new(Mutex::new(HashMap::new())),
            rpc: RpcHost::new(writer),
            allow_test_provider,
            manual_approval: false,
            manual_input: false,
        }
    }

    fn handle_line(&mut self, value: Value) -> Result<bool, String> {
        protocol_router::handle_line(self, value)
    }

    fn write(&self, value: Value) {
        self.rpc.write(value);
    }

    fn route_method(&mut self, method: &str, params: Value) -> std::result::Result<Value, Value> {
        protocol_router::dispatch(self, method, params)
    }

    fn run_cancel(&mut self, params: Value) -> std::result::Result<Value, Value> {
        let run = params
            .get("runId")
            .and_then(Value::as_str)
            .ok_or_else(|| rpc_error(-32001, "invalid_config", "runId is required"))?;
        self.cancel_run(run)
    }
    fn session_from(&self, params: &Value) -> std::result::Result<Session, Value> {
        let id = session_id(params)?;
        self.agent()?.open_session(&id).map_err(sdk_error)
    }
    fn agent(&self) -> std::result::Result<&Agent, Value> {
        self.agent
            .as_ref()
            .ok_or_else(|| rpc_error(-32014, "invalid_state", "initialize first"))
    }
}
