// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Provider-independent completion types plus protocol adapters.

mod anthropic;
mod crewrouter;
#[cfg(test)]
mod crewrouter_tests;
mod factory;
mod gemini;
pub mod http;
mod openai;
mod passport;
mod responses;
pub mod retry;

use blora_content::{ContentPart, ImageData, ModelCapabilities};
use blora_types::{CancelToken, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use anthropic::AnthropicProvider;
pub use crewrouter::CrewRouterProvider;
pub use factory::{
    default_model_for_provider, is_passport_provider, make_provider, make_providers,
    resolve_provider_chain,
};
pub use gemini::GeminiProvider;
pub use openai::OpenAiProvider;
pub use passport::{
    PASSPORT_API_BASE_URL, PASSPORT_MODEL_NAME, PASSPORT_PROVIDER_DISPLAY_NAME, PassportProvider,
};
pub use responses::ResponsesProvider;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    /// Rich content (images/files/JSON) sent alongside `content`.
    ///
    /// Empty for plain text, so existing provider request bodies stay
    /// byte-identical.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<ContentPart>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
    /// Providers with explicit prompt caching may place a cache breakpoint here.
    /// The compiler sets this on byte-stable prefixes and on the latest user turns.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub cache_breakpoint: bool,
}

impl ChatMessage {
    #[must_use]
    pub fn text(role: &str, content: impl Into<String>) -> Self {
        Self {
            role: role.to_owned(),
            content: Some(content.into()),
            parts: Vec::new(),
            tool_call_id: None,
            tool_calls: None,
            cache_breakpoint: false,
        }
    }

    #[must_use]
    pub fn with_parts(role: &str, parts: Vec<ContentPart>) -> Self {
        let text = parts
            .iter()
            .filter_map(ContentPart::as_text)
            .collect::<Vec<_>>()
            .join("\n");
        Self {
            role: role.to_owned(),
            content: if text.is_empty() { None } else { Some(text) },
            parts,
            tool_call_id: None,
            tool_calls: None,
            cache_breakpoint: false,
        }
    }

    #[must_use]
    pub fn tool_result(call_id: impl Into<String>, content: impl Into<String>) -> Self {
        Self {
            role: "tool".to_owned(),
            content: Some(content.into()),
            parts: Vec::new(),
            tool_call_id: Some(call_id.into()),
            tool_calls: None,
            cache_breakpoint: false,
        }
    }

    #[must_use]
    pub fn tool_result_parts(call_id: impl Into<String>, parts: Vec<ContentPart>) -> Self {
        let text = parts
            .iter()
            .filter_map(ContentPart::as_text)
            .collect::<Vec<_>>()
            .join("\n");
        Self {
            role: "tool".to_owned(),
            content: if text.is_empty() { None } else { Some(text) },
            parts,
            tool_call_id: Some(call_id.into()),
            tool_calls: None,
            cache_breakpoint: false,
        }
    }

    #[must_use]
    pub fn assistant(content: Option<String>, tool_calls: Vec<ToolCall>) -> Self {
        Self {
            role: "assistant".to_owned(),
            content,
            parts: Vec::new(),
            tool_call_id: None,
            tool_calls: if tool_calls.is_empty() {
                None
            } else {
                Some(tool_calls)
            },
            cache_breakpoint: false,
        }
    }

    #[must_use]
    pub fn with_breakpoint(mut self) -> Self {
        self.cache_breakpoint = true;
        self
    }

    #[must_use]
    pub fn has_parts(&self) -> bool {
        !self.parts.is_empty()
    }

    /// Rich parts, falling back to the plain text body.
    #[must_use]
    pub fn effective_parts(&self) -> Vec<ContentPart> {
        if !self.parts.is_empty() {
            return self.parts.clone();
        }
        self.content
            .as_ref()
            .map(|text| vec![ContentPart::text(text.clone())])
            .unwrap_or_default()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ToolDeclaration {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

/// Caller-supplied JSON schema for structured output.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ResponseFormat {
    pub name: String,
    pub schema: Value,
    #[serde(default)]
    pub strict: bool,
}

/// How the provider should choose a tool, when it supports the option.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ToolChoice {
    Auto,
    Required,
    None,
    Tool(String),
}

#[derive(Clone, Debug, Default)]
pub struct CompletionRequest {
    pub model: String,
    pub messages: Vec<ChatMessage>,
    pub tools: Vec<ToolDeclaration>,
    /// Upper bound on generated tokens; adapters fall back to `http::max_output_tokens()`.
    pub max_output_tokens: Option<u32>,
    /// Session-affinity key for providers with server-side prefix caching.
    pub cache_key: Option<String>,
    /// Structured output schema, when the caller requested one.
    pub response_format: Option<ResponseFormat>,
    /// Optional provider-side tool choice override.
    pub tool_choice: Option<ToolChoice>,
    /// Capabilities of the selected model.
    pub capabilities: ModelCapabilities,
}

#[derive(Clone, Debug, Default)]
pub struct Completion {
    pub text: String,
    pub tool_calls: Vec<ToolCall>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// Prompt tokens served from the provider cache (subset of `input_tokens`).
    pub cached_tokens: u64,
    pub finish_reason: String,
}

impl Completion {
    /// Some providers only deliver text via the stream callback.
    pub fn validate_output(&self, streamed: &str) -> Result<()> {
        if !self.tool_calls.is_empty()
            || !self.text.trim().is_empty()
            || !streamed.trim().is_empty()
        {
            return Ok(());
        }
        match self.finish_reason.to_ascii_lowercase().as_str() {
            "length" | "max_tokens" | "max_output_tokens" => Ok(()),
            "" | "stop" | "end_turn" | "tool_calls" | "tool_use" => Err(http::incomplete_stream(
                "assistant text or tool calls (模型未返回正文或工具调用)",
            )),
            reason => Err(blora_types::BloraError::provider(format!(
                "模型未返回有效内容，终止原因：{reason}"
            ))),
        }
    }
}

#[derive(Clone, Debug)]
pub enum StreamEvent {
    TextDelta(String),
    ReasoningDelta(String),
    ReasoningComplete,
    ToolCall(ToolCall),
}

pub trait Provider: Send + Sync {
    fn name(&self) -> &str;
    fn complete(
        &self,
        request: &CompletionRequest,
        cancel: &CancelToken,
        on_event: &mut dyn FnMut(StreamEvent) -> Result<()>,
    ) -> Result<Completion>;

    /// Model this provider uses when the caller does not choose one.
    ///
    /// Runtime and settings surfaces use this instead of inventing a model
    /// name, so a new session always shows a model the provider can serve.
    fn default_model(&self) -> Option<&str> {
        None
    }

    /// Best-effort capabilities for `model`.
    fn capabilities(&self, model: &str) -> ModelCapabilities {
        ModelCapabilities::heuristic(model)
    }
}

pub(crate) fn data_url(media_type: &str, data: &ImageData) -> Option<String> {
    match data {
        ImageData::Base64 { data } => Some(format!("data:{media_type};base64,{data}")),
        ImageData::Url { url } => Some(url.clone()),
        ImageData::Path { .. } => None,
    }
}

pub(crate) fn part_fallback_text(part: &ContentPart) -> Option<String> {
    match part {
        ContentPart::Text { text } => Some(text.clone()),
        ContentPart::Image {
            media_type, data, ..
        } => Some(match data {
            ImageData::Base64 { data } => {
                format!("[image {media_type}: {} base64 bytes]", data.len())
            }
            ImageData::Path { path, .. } => format!("[image {media_type}: {path}]"),
            ImageData::Url { url } => format!("[image {media_type}: {url}]"),
        }),
        ContentPart::File {
            media_type, name, ..
        } => Some(format!("[file {name} ({media_type})]")),
        ContentPart::Json { value } => Some(value.to_string()),
    }
}

pub fn system_prompt(workspace: &str, mode: &str) -> String {
    format!(
        "You are Blora Agent, a local {mode} harness.\n\
         Workspace: {workspace}\n\
         Stay inside the workspace. Prefer read_file, list_dir, and search before write_file or shell.\n\
         Return a concise final answer when the task is done."
    )
}
