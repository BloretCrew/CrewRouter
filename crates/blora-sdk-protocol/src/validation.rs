// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use serde_json::{Value, json};

pub(super) fn rpc_error(code: i64, kind: &str, message: &str) -> Value {
    json!({"code":code,"message":message,"data":{"kind":kind}})
}

pub(super) fn id_key(id: &Value) -> String {
    id.as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| id.to_string())
}

pub(super) fn valid_tool_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name.chars().all(|character| {
            character.is_ascii_alphanumeric() || character == '_' || character == '-'
        })
}

pub(super) fn validate_line_size(value: &Value) -> std::result::Result<(), String> {
    let size = serde_json::to_vec(value)
        .map_err(|error| error.to_string())?
        .len();
    if size > 8 * 1024 * 1024 {
        Err("JSON-RPC message exceeds 8 MiB".to_owned())
    } else {
        Ok(())
    }
}
