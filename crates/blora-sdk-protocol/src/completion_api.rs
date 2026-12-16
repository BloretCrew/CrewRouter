// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Single-turn completion RPC decoding, model invocation, and response mapping.

use super::*;
use crate::request_options::tool_choice_from_json;
use blora_sdk::{CompletionRequestSpec, ModelClient};

impl Server {
    pub(super) fn completion_create(&mut self, params: Value) -> std::result::Result<Value, Value> {
        create(self.agent()?, params)
    }
}

pub(super) fn create(agent: &Agent, params: Value) -> std::result::Result<Value, Value> {
    let provider = agent.runtime().config().provider.clone();
    let provider: Arc<dyn blora_model::Provider> = match provider {
        blora_sdk::ProviderSource::Explicit(provider) => provider,
        blora_sdk::ProviderSource::Chain(mut providers) if providers.len() == 1 => {
            providers.remove(0)
        }
        _ => {
            return Err(rpc_error(
                -32014,
                "unsupported",
                "completion.create requires one explicit provider",
            ));
        }
    };
    let model = params
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if model.is_empty() {
        return Err(rpc_error(-32001, "invalid_config", "model is required"));
    }
    let messages = params
        .get("messages")
        .and_then(Value::as_array)
        .ok_or_else(|| rpc_error(-32001, "invalid_config", "messages must be an array"))?;
    let messages: Vec<blora_model::ChatMessage> =
        serde_json::from_value(Value::Array(messages.clone()))
            .map_err(|error| rpc_error(-32001, "invalid_config", &error.to_string()))?;
    let tools: Vec<blora_model::ToolDeclaration> = params
        .get("tools")
        .and_then(Value::as_array)
        .map(|tools| serde_json::from_value(Value::Array(tools.clone())))
        .transpose()
        .map_err(|error| rpc_error(-32001, "invalid_config", &error.to_string()))?
        .unwrap_or_default();
    let response_format = params
        .get("responseFormat")
        .cloned()
        .filter(|value| !value.is_null())
        .map(serde_json::from_value)
        .transpose()
        .map_err(|error| rpc_error(-32001, "invalid_config", &error.to_string()))?;
    let tool_choice = params
        .get("toolChoice")
        .filter(|value| !value.is_null())
        .map(tool_choice_from_json)
        .transpose()
        .map_err(|error| rpc_error(-32001, "invalid_config", &error))?
        .flatten();
    let cache_key = params
        .get("cacheKey")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let capabilities = params
        .get("capabilities")
        .cloned()
        .filter(|value| !value.is_null())
        .map(serde_json::from_value)
        .transpose()
        .map_err(|error| rpc_error(-32001, "invalid_config", &error.to_string()))?;
    let max_output_tokens = params
        .get("maxOutputTokens")
        .and_then(Value::as_u64)
        .map(|value| {
            u32::try_from(value)
                .map_err(|_| rpc_error(-32001, "invalid_config", "maxOutputTokens exceeds u32"))
        })
        .transpose()?;
    let request = CompletionRequestSpec {
        model: model.to_owned(),
        messages,
        tools,
        max_output_tokens,
        cache_key,
        response_format,
        tool_choice,
        capabilities,
    };
    let cancel = CancelToken::new();
    let client = ModelClient::new(provider);
    let mut events = Vec::new();
    let completion = client
        .complete(request, &cancel, &mut |event| {
            events.push(match event {
                blora_model::StreamEvent::TextDelta(text) => {
                    json!({"type":"text_delta","text":text})
                }
                blora_model::StreamEvent::ReasoningDelta(text) => {
                    json!({"type":"reasoning_delta","text":text})
                }
                blora_model::StreamEvent::ReasoningComplete => {
                    json!({"type":"reasoning_complete"})
                }
                blora_model::StreamEvent::ToolCall(call) => {
                    json!({"type":"tool_call","toolCall":call})
                }
            });
            Ok(())
        })
        .map_err(|error| rpc_error(-32000, "provider_error", &error.to_string()))?;
    Ok(json!({"completion":completion_json(&completion),"events":events}))
}

fn completion_json(completion: &blora_model::Completion) -> Value {
    json!({"text":completion.text,"tool_calls":completion.tool_calls,"input_tokens":completion.input_tokens,"output_tokens":completion.output_tokens,"cached_tokens":completion.cached_tokens,"finish_reason":completion.finish_reason})
}
