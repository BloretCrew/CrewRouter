// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Host responses to approval and user-input requests.

use super::*;

impl Server {
    pub(super) fn approval_resolve(&mut self, params: Value) -> std::result::Result<Value, Value> {
        let session = self.session_from(&params)?;
        let id = params
            .get("approvalId")
            .and_then(Value::as_str)
            .ok_or_else(|| rpc_error(-32001, "invalid_config", "approvalId is required"))?;
        let id = id
            .parse()
            .map_err(|error| rpc_error(-32001, "invalid_config", &format!("{error}")))?;
        let allow = match params.get("decision").and_then(Value::as_str) {
            Some("allow") => true,
            Some("deny") => false,
            _ => {
                return Err(rpc_error(
                    -32001,
                    "invalid_config",
                    "decision must be allow|deny",
                ));
            }
        };
        session.resolve_approval(&id, allow).map_err(sdk_error)?;
        Ok(json!({}))
    }

    pub(super) fn input_answer(&mut self, params: Value) -> std::result::Result<Value, Value> {
        let session = self.session_from(&params)?;
        let id = params
            .get("requestId")
            .and_then(Value::as_str)
            .ok_or_else(|| rpc_error(-32001, "invalid_config", "requestId is required"))?;
        session
            .answer_input(
                id,
                params
                    .get("answer")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            )
            .map_err(sdk_error)?;
        Ok(json!({}))
    }
}
