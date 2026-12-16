// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Decode provider and policy configuration for protocol initialization.

use std::sync::Arc;
use std::time::Duration;

use blora_model::{Completion, CompletionRequest, Provider, StreamEvent, ToolCall};
use blora_sdk::{
    ApprovalPolicy, FetchOptions, Profile, ProviderConfig, QuestionPolicy, SearchBackend,
    SearchConfig, Storage,
};
use blora_types::{CancelToken, Result as BloraResult};
use serde::Deserialize;
use serde_json::Value;

use crate::rpc_error;

pub(super) fn parse_profile(value: &str) -> std::result::Result<Profile, Value> {
    match value {
        "full" => Ok(Profile::full()),
        "web" | "chat" => Ok(Profile::web()),
        "read-only" | "read_only" => Ok(Profile::read_only_workspace()),
        other => Err(invalid_config(&format!("unknown profile {other}"))),
    }
}

pub(super) fn parse_provider(value: &Value) -> std::result::Result<ProviderConfig, Value> {
    let kind = value
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_config("provider.kind is required"))?;
    match kind {
        "scripted" => {
            let list = value
                .get("completions")
                .and_then(Value::as_array)
                .ok_or_else(|| invalid_config("completions is required"))?;
            let provider = Arc::new(ScriptedProvider::default());
            for item in list {
                let scripted: ScriptedCompletion = serde_json::from_value(item.clone())
                    .map_err(|error| invalid_config(&error.to_string()))?;
                provider.push(scripted.into());
            }
            Ok(ProviderConfig::custom(provider))
        }
        "openai-compatible" | "openai" => {
            let base = value.get("baseUrl").and_then(Value::as_str);
            let key = value
                .get("apiKey")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let model = value
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or_default();
            Ok(match base {
                Some(base) => ProviderConfig::openai_compatible(base, key, model),
                None => ProviderConfig::openai(key, model),
            })
        }
        "anthropic" => Ok(ProviderConfig::anthropic(
            value
                .get("apiKey")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            value
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )),
        "responses" => Ok(ProviderConfig::responses(
            value
                .get("apiKey")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            value
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )),
        "gemini" => Ok(ProviderConfig::gemini(
            value
                .get("apiKey")
                .and_then(Value::as_str)
                .unwrap_or_default(),
            value
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )),
        "env" => Ok(ProviderConfig::from_env()),
        other => Err(invalid_config(&format!("unknown provider {other}"))),
    }
}

pub(super) fn parse_search_config(value: &Value) -> std::result::Result<SearchConfig, Value> {
    let backend = value
        .get("backend")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_config("search.backend is required"))?;
    let credential = value
        .get("credential")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid_config("search.credential is required"))?;
    let backend =
        SearchBackend::parse(backend).ok_or_else(|| invalid_config("unknown search.backend"))?;
    Ok(SearchConfig {
        backend,
        credential: credential.to_owned(),
        endpoint: value
            .get("endpoint")
            .and_then(Value::as_str)
            .map(str::to_owned),
    })
}

pub(super) fn parse_fetch_options(value: &Value) -> std::result::Result<FetchOptions, Value> {
    if value.get("allowPrivate").and_then(Value::as_bool) == Some(true) {
        return Err(invalid_config(
            "SDK transports do not permit private web_fetch targets",
        ));
    }
    Ok(FetchOptions {
        max_bytes: value
            .get("maxBytes")
            .and_then(Value::as_u64)
            .map_or(2_000_000, |bytes| bytes as usize),
        timeout: Duration::from_millis(
            value
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(20_000),
        ),
        allow_private: false,
    })
}

pub(super) fn parse_workspace(value: Option<&Value>) -> bool {
    value
        .is_some_and(|workspace| workspace.get("kind").and_then(Value::as_str) == Some("ephemeral"))
}

pub(super) fn parse_storage(value: Option<&Value>) -> std::result::Result<Storage, Value> {
    match value {
        Some(value) if value.get("kind").and_then(Value::as_str) == Some("file") => {
            let path = value
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| invalid_config("persistence.path"))?;
            Ok(Storage::file(path))
        }
        _ => Ok(Storage::memory()),
    }
}

pub(super) fn parse_approval(value: &str) -> std::result::Result<ApprovalPolicy, Value> {
    match value {
        "deny" => Ok(ApprovalPolicy::DenyAll),
        "allow" => Ok(ApprovalPolicy::AllowAll),
        "read-only" | "read_only" => Ok(ApprovalPolicy::AllowReadOnly),
        "manual" => Ok(ApprovalPolicy::Manual {
            timeout: Some(Duration::from_secs(300)),
        }),
        other => Err(invalid_config(&format!("unknown approval {other}"))),
    }
}

pub(super) fn parse_question(value: &str) -> std::result::Result<QuestionPolicy, Value> {
    match value {
        "dismiss" => Ok(QuestionPolicy::Dismiss),
        "manual" => Ok(QuestionPolicy::Manual {
            timeout: Some(Duration::from_secs(300)),
        }),
        other => Err(invalid_config(&format!("unknown question {other}"))),
    }
}

fn invalid_config(message: &str) -> Value {
    rpc_error(-32001, "invalid_config", message)
}

#[derive(Deserialize)]
struct ScriptedCompletion {
    #[serde(default)]
    text: String,
    #[serde(default)]
    tool_calls: Vec<ToolCall>,
    #[serde(default)]
    finish_reason: String,
    #[serde(default)]
    input_tokens: u64,
    #[serde(default)]
    output_tokens: u64,
    #[serde(default)]
    cached_tokens: u64,
}

impl From<ScriptedCompletion> for Completion {
    fn from(value: ScriptedCompletion) -> Self {
        Self {
            text: value.text,
            tool_calls: value.tool_calls,
            input_tokens: value.input_tokens,
            output_tokens: value.output_tokens,
            cached_tokens: value.cached_tokens,
            finish_reason: if value.finish_reason.is_empty() {
                "stop".to_owned()
            } else {
                value.finish_reason
            },
        }
    }
}

/// Offline provider used by the cross-language SDK test transport. It is only
/// reachable when the caller passes `--allow-test-provider`.
#[derive(Default)]
struct ScriptedProvider {
    scripted: std::sync::Mutex<std::collections::VecDeque<Completion>>,
}

impl ScriptedProvider {
    fn push(&self, completion: Completion) {
        self.scripted.lock().unwrap().push_back(completion);
    }
}

impl Provider for ScriptedProvider {
    fn name(&self) -> &str {
        "scripted"
    }

    fn complete(
        &self,
        _: &CompletionRequest,
        cancel: &CancelToken,
        on_event: &mut dyn FnMut(StreamEvent) -> BloraResult<()>,
    ) -> BloraResult<Completion> {
        if cancel.is_cancelled() {
            return Err(blora_types::BloraError::Cancelled);
        }
        let completion = self
            .scripted
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Completion {
                text: "scripted provider finished".to_owned(),
                finish_reason: "stop".to_owned(),
                ..Completion::default()
            });
        if !completion.text.is_empty() {
            on_event(StreamEvent::TextDelta(completion.text.clone()))?;
        }
        for call in &completion.tool_calls {
            on_event(StreamEvent::ToolCall(call.clone()))?;
        }
        Ok(completion)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn profile_aliases_and_invalid_values_keep_protocol_errors() {
        assert!(parse_profile("web").is_ok());
        assert!(parse_profile("chat").is_ok());
        assert!(parse_profile("read_only").is_ok());
        let error = parse_profile("unknown").unwrap_err();
        assert_eq!(error["code"], -32001);
        assert_eq!(error["data"]["kind"], "invalid_config");
    }

    #[test]
    fn scripted_provider_requires_a_completion_list_and_keeps_defaults() {
        let error = match parse_provider(&json!({"kind":"scripted"})) {
            Ok(_) => panic!("missing completions should be rejected"),
            Err(error) => error,
        };
        assert_eq!(error["message"], "completions is required");
        assert!(parse_provider(&json!({"kind":"scripted", "completions":[{"text":"ok"}]})).is_ok());
    }

    #[test]
    fn fetch_options_reject_private_targets_and_preserve_defaults() {
        let error = parse_fetch_options(&json!({"allowPrivate":true})).unwrap_err();
        assert_eq!(error["code"], -32001);
        assert_eq!(error["data"]["kind"], "invalid_config");

        let defaults = parse_fetch_options(&json!({})).unwrap();
        assert_eq!(defaults.max_bytes, 2_000_000);
        assert_eq!(defaults.timeout, Duration::from_millis(20_000));
        assert!(!defaults.allow_private);

        let configured = parse_fetch_options(&json!({"maxBytes":512,"timeoutMs":750})).unwrap();
        assert_eq!(configured.max_bytes, 512);
        assert_eq!(configured.timeout, Duration::from_millis(750));
    }

    #[test]
    fn workspace_and_storage_modes_preserve_protocol_defaults() {
        assert!(!parse_workspace(None));
        assert!(!parse_workspace(Some(&json!({"kind":"shared"}))));
        assert!(parse_workspace(Some(&json!({"kind":"ephemeral"}))));

        assert!(matches!(parse_storage(None).unwrap(), Storage::Memory));
        assert!(matches!(
            parse_storage(Some(&json!({"kind":"memory"}))).unwrap(),
            Storage::Memory
        ));
        assert!(matches!(
            parse_storage(Some(&json!({"kind":"file","path":"state.sqlite"}))).unwrap(),
            Storage::File(path) if path == std::path::Path::new("state.sqlite")
        ));
        let error = parse_storage(Some(&json!({"kind":"file"}))).unwrap_err();
        assert_eq!(error["code"], -32001);
        assert_eq!(error["message"], "persistence.path");
    }

    #[test]
    fn search_and_policy_configurations_validate_and_accept_aliases() {
        assert!(parse_search_config(&json!({"backend":"tavily", "credential":"key"})).is_ok());
        assert!(parse_search_config(&json!({"backend":"tavily", "credential":""})).is_err());
        assert!(matches!(
            parse_approval("read_only"),
            Ok(ApprovalPolicy::AllowReadOnly)
        ));
        assert!(matches!(
            parse_question("dismiss"),
            Ok(QuestionPolicy::Dismiss)
        ));
    }
}
