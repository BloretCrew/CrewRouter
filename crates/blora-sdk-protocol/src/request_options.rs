// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use serde_json::Value;

pub(super) fn tool_choice_from_json(
    value: &Value,
) -> std::result::Result<Option<blora_model::ToolChoice>, String> {
    let Some(value) = value.as_object() else {
        return Ok(None);
    };
    match value
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or_default()
    {
        "auto" => Ok(Some(blora_model::ToolChoice::Auto)),
        "required" => Ok(Some(blora_model::ToolChoice::Required)),
        "none" => Ok(Some(blora_model::ToolChoice::None)),
        "tool" => value
            .get("name")
            .and_then(Value::as_str)
            .map(|name| Some(blora_model::ToolChoice::Tool(name.to_owned())))
            .ok_or_else(|| "tool choice name is required".to_owned()),
        other => Err(format!("unknown tool choice {other}")),
    }
}
