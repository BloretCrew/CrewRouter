use blora_types::{BloraError, Result};
use serde_json::Value;

pub(super) fn required_str<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| BloraError::Other(format!("missing string field {key}")))
}

pub(super) fn optional_bool(value: &Value, key: &str) -> bool {
    value.get(key).and_then(Value::as_bool).unwrap_or(false)
}

pub(super) fn process_key(arguments: &Value) -> Result<String> {
    if let Some(id) = optional_str(arguments, "process_id") {
        return Ok(id.to_owned());
    }
    if let Some(pid) = arguments.get("pid").and_then(Value::as_u64) {
        return Ok(pid.to_string());
    }
    Err(BloraError::Other(
        "process action needs process_id or pid".to_owned(),
    ))
}

pub(super) fn optional_str<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}
