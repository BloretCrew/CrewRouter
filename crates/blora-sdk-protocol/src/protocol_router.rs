// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! JSON-RPC request routing and response framing.

use super::*;

pub(super) fn handle_line(server: &mut Server, value: Value) -> Result<bool, String> {
    if value.get("method").is_none()
        && let Some(id) = value.get("id")
    {
        let key = id_key(id);
        if let Some(sender) = server.rpc.take_host_call(&key) {
            let result = match value.get("error") {
                Some(error) if !error.is_null() => Err(error.clone()),
                _ => Ok(value.get("result").cloned().unwrap_or(Value::Null)),
            };
            let _ = sender.send(result);
        }
        return Ok(false);
    }

    let id = value.get("id").cloned().unwrap_or(Value::Null);
    let method = value
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let params = value.get("params").cloned().unwrap_or(Value::Null);
    let notify = id.is_null();

    if method == "run.wait" && !notify {
        server.run_api_wait_async(id, params);
        return Ok(false);
    }
    if method == "agent.shutdown" && !notify {
        let cancel_running = params
            .get("cancelRunning")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        if !cancel_running && server.runs.has_active() {
            server.write(json!({"jsonrpc":"2.0","id":id,"error":rpc_error(-32014,"invalid_state","active runs require cancelRunning=true")}));
            return Ok(false);
        }
        server.cancel_all();
        server.stop_subscriptions();
        server.write(json!({"jsonrpc":"2.0","id":id,"result":{}}));
        return Ok(true);
    }

    let result = server.route_method(&method, params);
    if !notify {
        let response = match result {
            Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
            Err(error) => json!({"jsonrpc": "2.0", "id": id, "error": error}),
        };
        server.write(response);
    }
    Ok(false)
}

pub(super) fn dispatch(
    server: &mut Server,
    method: &str,
    params: Value,
) -> std::result::Result<Value, Value> {
    match method {
        "initialize" => server.initialize(params),
        "agent.shutdown" => {
            if let Some(agent) = &server.agent {
                agent.shutdown().map_err(sdk_error)?;
            }
            server.cancel_all();
            server.stop_subscriptions();
            Ok(json!({}))
        }
        "session.create" => server.session_create(params),
        "session.resume" => server.session_resume(params),
        "session.fork" => server.session_fork(params),
        "session.list" => server.session_list(),
        "session.project" => server.session_project(params),
        "session.events" => server.session_events(params),
        "session.archive" => server.session_archive(params),
        "session.subscribe" => server.session_subscribe(params),
        "session.unsubscribe" => server.session_unsubscribe(params),
        "completion.create" => server.completion_create(params),
        "run.start" => server.run_start(params),
        "run.cancel" => server.run_cancel(params),
        "run.steer" => server.run_steer_request(params),
        "approval.resolve" => server.approval_resolve(params),
        "input.answer" => server.input_answer(params),
        "host_tools.register" => server.host_tools_register(params),
        other => Err(rpc_error(-32601, "method_not_found", other)),
    }
}
