// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::io::{BufRead, BufReader};

use blora_types::{BloraError, CancelToken, Result};
use serde_json::{Value, json};

use crate::{
    ChatMessage, Completion, CompletionRequest, Provider, StreamEvent, ToolCall, data_url, http,
    part_fallback_text,
};

fn openai_content(parts: &[blora_content::ContentPart]) -> Value {
    Value::Array(
        parts
            .iter()
            .map(|part| match part {
                blora_content::ContentPart::Text { text } => {
                    json!({"type": "text", "text": text})
                }
                blora_content::ContentPart::Image {
                    media_type,
                    data,
                    detail,
                    alt: _,
                } => match data_url(media_type, data) {
                    Some(url) => json!({
                        "type": "image_url",
                        "image_url": {
                            "url": url,
                            "detail": detail.map(blora_content::ImageDetail::as_str).unwrap_or("auto"),
                        }
                    }),
                    None => json!({
                        "type": "text",
                        "text": part_fallback_text(part).unwrap_or_default(),
                    }),
                },
                _ => json!({
                    "type": "text",
                    "text": part_fallback_text(part).unwrap_or_default(),
                }),
            })
            .collect(),
    )
}

fn openai_messages(messages: &[ChatMessage]) -> Vec<Value> {
    let mut out = Vec::new();
    for message in messages {
        let mut value = json!({ "role": message.role });
        if message.role == "tool" {
            if let Some(content) = &message.content {
                value["content"] = json!(content);
            }
            if let Some(tool_call_id) = &message.tool_call_id {
                value["tool_call_id"] = json!(tool_call_id);
            }
            out.push(value);
            let attachments = message
                .parts
                .iter()
                .filter(|part| part.is_attachment())
                .cloned()
                .collect::<Vec<_>>();
            if !attachments.is_empty() {
                let mut content = vec![json!({
                    "type": "text",
                    "text": format!(
                        "Attachments from tool call {}",
                        message.tool_call_id.as_deref().unwrap_or("")
                    ),
                })];
                if let Value::Array(items) = openai_content(&attachments) {
                    content.extend(items);
                }
                out.push(json!({"role": "user", "content": content}));
            }
            continue;
        }
        if message.has_parts() {
            value["content"] = openai_content(&message.parts);
        } else if let Some(content) = &message.content {
            value["content"] = json!(content);
        } else if message.role == "assistant" {
            value["content"] = Value::Null;
        }
        if let Some(tool_call_id) = &message.tool_call_id {
            value["tool_call_id"] = json!(tool_call_id);
        }
        if let Some(calls) = &message.tool_calls {
            value["tool_calls"] = Value::Array(
                calls
                    .iter()
                    .map(|call| {
                        json!({
                            "id": call.id,
                            "type": "function",
                            "function": {
                                "name": call.name,
                                "arguments": call.arguments,
                            }
                        })
                    })
                    .collect(),
            );
        }
        out.push(value);
    }
    out
}

pub struct OpenAiProvider {
    pub name: String,
    pub base_url: String,
    pub api_key: String,
    pub model: String,
}

impl OpenAiProvider {
    pub fn from_env() -> Result<Self> {
        let api_key = std::env::var("BLORA_API_KEY")
            .or_else(|_| std::env::var("OPENAI_API_KEY"))
            .map_err(|_| BloraError::provider("set BLORA_API_KEY or OPENAI_API_KEY"))?;
        let base_url = std::env::var("BLORA_API_BASE")
            .or_else(|_| std::env::var("OPENAI_BASE_URL"))
            .unwrap_or_else(|_| "https://api.openai.com/v1".to_owned());
        let model = std::env::var("BLORA_MODEL").unwrap_or_default();
        Ok(Self {
            name: "openai".to_owned(),
            base_url: base_url.trim_end_matches('/').to_owned(),
            api_key,
            model,
        })
    }

    #[must_use]
    pub fn with_identity(
        name: impl Into<String>,
        base_url: impl Into<String>,
        api_key: impl Into<String>,
        model: impl Into<String>,
    ) -> Self {
        Self {
            name: name.into(),
            base_url: base_url.into().trim_end_matches('/').to_owned(),
            api_key: api_key.into(),
            model: model.into(),
        }
    }
}

/// Build the Chat Completions request body for `model`.
pub(crate) fn chat_completions_body(request: &CompletionRequest, model: &str) -> Value {
    let mut body = json!({
        "model": model,
        "stream": true,
        "stream_options": {"include_usage": true},
        "messages": openai_messages(&request.messages),
        "max_completion_tokens": request.max_output_tokens.unwrap_or_else(http::max_output_tokens),
    });
    if let Some(key) = &request.cache_key {
        body["prompt_cache_key"] = json!(key);
    }
    if let Some(format) = &request.response_format {
        body["response_format"] = json!({
            "type": "json_schema",
            "json_schema": {
                "name": format.name,
                "schema": format.schema,
                "strict": format.strict,
            }
        });
    }
    body
}

pub(crate) fn chat_completions_body_with_tools(request: &CompletionRequest, model: &str) -> Value {
    let mut body = chat_completions_body(request, model);
    let tools = request.tools.iter().map(|tool| json!({
        "type": "function",
        "function": { "name": tool.name, "description": tool.description, "parameters": tool.parameters }
    })).collect::<Vec<_>>();
    if !tools.is_empty() {
        body["tools"] = Value::Array(tools);
    }
    body
}

/// POST a Chat Completions body and return the SSE reader.
pub(crate) fn post_chat_completions(
    base_url: &str,
    api_key: &str,
    body: Value,
) -> Result<impl BufRead> {
    let url = format!("{base_url}/chat/completions");
    let response = http::agent()
        .post(&url)
        .set("Authorization", &format!("Bearer {api_key}"))
        .set("Content-Type", "application/json")
        .set("Accept", "text/event-stream")
        .send_json(body)
        .map_err(http::map_error)?;
    Ok(BufReader::new(response.into_reader()))
}

impl Provider for OpenAiProvider {
    fn name(&self) -> &str {
        &self.name
    }

    fn default_model(&self) -> Option<&str> {
        (!self.model.trim().is_empty()).then_some(self.model.as_str())
    }

    fn complete(
        &self,
        request: &CompletionRequest,
        cancel: &CancelToken,
        on_event: &mut dyn FnMut(StreamEvent) -> Result<()>,
    ) -> Result<Completion> {
        if cancel.is_cancelled() {
            return Err(BloraError::Cancelled);
        }
        let model = if request.model.is_empty() {
            self.model.clone()
        } else {
            request.model.clone()
        };
        if model.trim().is_empty() {
            return Err(BloraError::provider(
                "未设置模型，请用 /model 或设置 BLORA_MODEL",
            ));
        }
        let body = chat_completions_body_with_tools(request, &model);
        let reader = post_chat_completions(&self.base_url, &self.api_key, body)?;
        parse_sse(reader, cancel, on_event)
    }
}

pub fn parse_sse(
    reader: impl BufRead,
    cancel: &CancelToken,
    on_event: &mut dyn FnMut(StreamEvent) -> Result<()>,
) -> Result<Completion> {
    let mut completion = Completion::default();
    let mut pending: Vec<PartialCall> = Vec::new();
    let mut snapshot = Value::Null;
    let mut refused = false;
    let mut terminated = false;
    let mut saw_chunk = false;
    for line in reader.lines() {
        if cancel.is_cancelled() {
            return Err(BloraError::Cancelled);
        }
        let line = line.map_err(http::stream_read_error)?;
        let Some(data) = line.strip_prefix("data:") else {
            continue;
        };
        let data = data.trim();
        if data.is_empty() {
            continue;
        }
        if data == "[DONE]" {
            terminated = true;
            break;
        }
        let value: Value =
            serde_json::from_str(data).map_err(|err| BloraError::provider(err.to_string()))?;
        if let Some(error) = value.get("error") {
            return Err(BloraError::provider(format!(
                "HTTP 500: in-stream error {error}"
            )));
        }
        saw_chunk = true;
        if let Some(usage) = value.get("usage").filter(|usage| !usage.is_null()) {
            completion.input_tokens = usage
                .get("prompt_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(completion.input_tokens);
            completion.output_tokens = usage
                .get("completion_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(completion.output_tokens);
            completion.cached_tokens = usage
                .pointer("/prompt_tokens_details/cached_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(completion.cached_tokens);
        }
        let Some(choice) = value
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|c| c.first())
        else {
            continue;
        };
        if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
            if !reason.is_empty() && reason != "null" {
                completion.finish_reason = reason.to_owned();
                terminated = true;
            }
        }
        if let Some(message) = choice.get("message").filter(|m| m.is_object()) {
            snapshot = message.clone();
        }
        for part in [choice.get("delta"), choice.get("message")]
            .into_iter()
            .flatten()
        {
            refused |= part
                .get("refusal")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty());
        }
        let Some(delta) = choice.get("delta") else {
            continue;
        };
        if let Some(text) = delta.get("content").and_then(Value::as_str) {
            if !text.is_empty() {
                completion.text.push_str(text);
                on_event(StreamEvent::TextDelta(text.to_owned()))?;
            }
        }
        if let Some(reasoning) = delta
            .get("reasoning_content")
            .or_else(|| delta.get("reasoning"))
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
        {
            on_event(StreamEvent::ReasoningDelta(reasoning.to_owned()))?;
        }
        if delta
            .get("reasoning_content")
            .or_else(|| delta.get("reasoning"))
            .is_some_and(Value::is_null)
        {
            on_event(StreamEvent::ReasoningComplete)?;
        }
        collect_calls(delta, &mut pending);
    }
    if !terminated && !saw_chunk {
        return Err(http::incomplete_stream("any chat completion chunk"));
    }
    // Some gateways send a full message after deltas, others send only the snapshot.
    if completion.text.trim().is_empty() {
        if let Some(text) = snapshot
            .get("content")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            completion.text = text.to_owned();
            on_event(StreamEvent::TextDelta(text.to_owned()))?;
        }
    }
    if refused && completion.text.trim().is_empty() {
        return Err(BloraError::provider("模型明确拒绝了请求 (refusal)"));
    }
    if pending.is_empty() {
        collect_calls(&snapshot, &mut pending);
    }
    for (index, partial) in pending.into_iter().enumerate() {
        if partial.name.is_empty() {
            continue;
        }
        let call = ToolCall {
            id: if partial.id.is_empty() {
                format!("call_{}_{index}", partial.name)
            } else {
                partial.id
            },
            name: partial.name,
            arguments: if partial.arguments.trim().is_empty() {
                "{}".to_owned()
            } else {
                partial.arguments
            },
        };
        on_event(StreamEvent::ToolCall(call.clone()))?;
        completion.tool_calls.push(call);
    }
    if !completion.tool_calls.is_empty() {
        completion.finish_reason = "tool_calls".to_owned();
    } else if completion.finish_reason.is_empty() {
        completion.finish_reason = "stop".to_owned();
    }
    completion.validate_output("")?;
    Ok(completion)
}

fn collect_calls(part: &Value, pending: &mut Vec<PartialCall>) {
    if let Some(calls) = part.get("tool_calls").and_then(Value::as_array) {
        for (position, call) in calls.iter().enumerate() {
            let index = call
                .get("index")
                .and_then(Value::as_u64)
                .unwrap_or(position as u64) as usize;
            while pending.len() <= index {
                pending.push(PartialCall::default());
            }
            let slot = &mut pending[index];
            if let Some(id) = call.get("id").and_then(Value::as_str) {
                // Some gateways resend the id on every chunk; assignment, never append.
                slot.id = id.to_owned();
            }
            if let Some(name) = call.pointer("/function/name").and_then(Value::as_str) {
                slot.name = name.to_owned();
            }
            if let Some(arguments) = call.pointer("/function/arguments").and_then(Value::as_str) {
                slot.arguments.push_str(arguments);
            }
        }
    }
}

#[derive(Default)]
struct PartialCall {
    id: String,
    name: String,
    arguments: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use blora_content::{ContentPart, ImageData};
    use std::io::Cursor;

    #[test]
    fn empty_model_fails_with_an_explicit_configuration_error() {
        let provider =
            OpenAiProvider::with_identity("openai", "https://example.invalid", "key", "");
        assert_eq!(provider.default_model(), None);
        let request = CompletionRequest {
            model: String::new(),
            messages: Vec::new(),
            tools: Vec::new(),
            max_output_tokens: None,
            cache_key: None,
            response_format: None,
            tool_choice: None,
            capabilities: Default::default(),
        };
        let error = provider
            .complete(&request, &CancelToken::new(), &mut |_| Ok(()))
            .unwrap_err();
        assert!(error.to_string().contains("未设置模型"), "{error}");
    }

    #[test]
    fn image_parts_use_data_urls() {
        let message = ChatMessage::with_parts(
            "user",
            vec![
                ContentPart::text("look"),
                ContentPart::Image {
                    media_type: "image/png".to_owned(),
                    data: ImageData::Base64 {
                        data: "abc".to_owned(),
                    },
                    detail: None,
                    alt: None,
                },
            ],
        );
        let value = openai_messages(&[message]);
        assert_eq!(value[0]["content"][0]["text"], "look");
        assert_eq!(
            value[0]["content"][1]["image_url"]["url"],
            "data:image/png;base64,abc"
        );
    }

    #[test]
    fn parses_parallel_tool_calls_and_cached_usage() {
        let body = "\
data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\
data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"a\",\"function\":{\"name\":\"read_file\",\"arguments\":\"{\\\"path\\\":\"}}]}}]}\n\
data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":1,\"id\":\"b\",\"function\":{\"name\":\"list_dir\",\"arguments\":\"{}\"}}]}}]}\n\
data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"x\\\"}\"}}]}}]}\n\
data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":2,\"prompt_tokens_details\":{\"cached_tokens\":6}}}\n\
data: [DONE]\n";
        let completion =
            parse_sse(Cursor::new(body), &CancelToken::new(), &mut |_| Ok(())).unwrap();
        assert_eq!(completion.tool_calls.len(), 2);
        assert_eq!(completion.tool_calls[0].arguments, "{\"path\":\"x\"}");
        assert_eq!(completion.tool_calls[1].name, "list_dir");
        assert_eq!(completion.cached_tokens, 6);
        assert_eq!(completion.finish_reason, "tool_calls");
    }

    #[test]
    fn regression_empty_success_is_retryable() {
        for data in [
            "[DONE]",
            r#"{"usage":{"prompt_tokens":20}}"#,
            r#"{"choices":[{"delta":{"content":" ","reasoning_content":"thinking"},"finish_reason":"stop"}]}"#,
        ] {
            let err = parse_sse(
                Cursor::new(format!("data: {data}\n")),
                &CancelToken::new(),
                &mut |_| Ok(()),
            )
            .unwrap_err();
            assert_eq!(
                crate::retry::classify(&err),
                crate::retry::RetryClass::Retry
            );
        }
    }

    #[test]
    fn regression_snapshot_fills_missing_fields_once() {
        let snapshot = r#"data: {"choices":[{"message":{"content":"ok","tool_calls":[{"id":"a","function":{"name":"one","arguments":"{}"}},{"id":"b","function":{"name":"two","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}"#;
        for prefix in [
            "",
            r#"data: {"choices":[{"delta":{"content":"ok"}}]}"#,
            r#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"one","arguments":"{}"}},{"index":1,"id":"b","function":{"name":"two","arguments":"{}"}}]}}]}"#,
        ] {
            let mut events = Vec::new();
            let result = parse_sse(
                Cursor::new(format!("{prefix}\n{snapshot}\ndata: [DONE]\n")),
                &CancelToken::new(),
                &mut |e| {
                    events.push(e);
                    Ok(())
                },
            )
            .unwrap();
            assert_eq!(result.text, "ok");
            assert_eq!(result.tool_calls.len(), 2);
            assert_eq!(result.tool_calls[1].arguments, "{}");
            assert_eq!(events.len(), 3);
        }
    }

    #[test]
    fn refusal_and_filter_are_not_empty_stream_retries() {
        for choice in [
            json!({"delta":{"refusal":"no"},"finish_reason":"stop"}),
            json!({"finish_reason":"content_filter"}),
        ] {
            let data = format!("data: {}\n", json!({"choices":[choice]}));
            let err =
                parse_sse(Cursor::new(data), &CancelToken::new(), &mut |_| Ok(())).unwrap_err();
            assert_eq!(
                crate::retry::classify(&err),
                crate::retry::RetryClass::Fatal
            );
        }
    }

    #[test]
    fn tool_only_snapshot_is_valid_even_without_usage() {
        let data = r#"data: {"choices":[{"message":{"content":null,"tool_calls":[{"id":"a","function":{"name":"one","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}"#;
        let result = parse_sse(Cursor::new(data), &CancelToken::new(), &mut |_| Ok(())).unwrap();
        assert_eq!(result.tool_calls.len(), 1);
        assert_eq!(result.finish_reason, "tool_calls");
    }

    #[test]
    fn empty_stream_is_an_error() {
        let err = parse_sse(Cursor::new(""), &CancelToken::new(), &mut |_| Ok(())).unwrap_err();
        assert!(err.to_string().contains("stream ended before"));
    }

    #[test]
    fn stream_read_errors_are_retryable_transport_errors() {
        struct FailingReader {
            body: Cursor<&'static [u8]>,
            failed: bool,
        }

        impl std::io::Read for FailingReader {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let read = self.body.read(buf)?;
                if read == 0 && !self.failed {
                    self.failed = true;
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        "Error while decoding chunks",
                    ));
                }
                Ok(read)
            }
        }

        let reader = std::io::BufReader::new(FailingReader {
            body: Cursor::new(b"data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n"),
            failed: false,
        });
        let err = parse_sse(reader, &CancelToken::new(), &mut |_| Ok(())).unwrap_err();
        assert!(
            err.to_string()
                .contains("transport: Error while decoding chunks")
        );
        assert_eq!(
            crate::retry::classify(&err),
            crate::retry::RetryClass::Retry
        );
    }
}
