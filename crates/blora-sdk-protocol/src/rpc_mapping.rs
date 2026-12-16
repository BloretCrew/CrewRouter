// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_sdk::{RunOutcome, SdkError, SessionId};
use serde_json::{Value, json};

use crate::validation::rpc_error;

pub(super) fn session_id(params: &Value) -> std::result::Result<SessionId, Value> {
    params
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| rpc_error(-32001, "invalid_config", "sessionId is required"))?
        .parse()
        .map_err(|error| rpc_error(-32001, "invalid_config", &format!("{error}")))
}

pub(super) fn outcome_json(outcome: &RunOutcome) -> Value {
    json!({"runId":outcome.run_id.to_string(),"status":outcome.status.as_str(),"finalText":outcome.final_text,"usage":{"inputTokens":outcome.usage.input_tokens,"outputTokens":outcome.usage.output_tokens,"cachedTokens":outcome.usage.cached_tokens},"lastSequence":outcome.last_sequence})
}

pub(super) fn sdk_error(error: SdkError) -> Value {
    let kind = match &error {
        SdkError::Kernel(blora_types::BloraError::Policy(_)) => "policy_denied",
        SdkError::Kernel(blora_types::BloraError::ApprovalRequired(_)) => "approval_required",
        SdkError::Kernel(blora_types::BloraError::Cancelled) => "cancelled",
        SdkError::Kernel(blora_types::BloraError::Provider(_)) => "provider_error",
        SdkError::Kernel(blora_types::BloraError::Storage(_)) => "storage_error",
        SdkError::Kernel(blora_types::BloraError::SessionNotFound(_)) => "session_not_found",
        SdkError::ProviderRequired => "provider_required",
        SdkError::Unsupported(_) => "unsupported",
        SdkError::Config(_) => "invalid_config",
        SdkError::Closed => "invalid_state",
        SdkError::RunActive(_) => "session_busy",
        _ => "internal",
    };
    rpc_error(-32000, kind, &error.to_string())
}
