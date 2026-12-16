// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

pub(super) struct CompletionCall<'a> {
    pub(super) session_id: &'a SessionId,
    pub(super) run_id: &'a RunId,
    pub(super) turn_id: &'a TurnId,
    pub(super) providers: &'a [Box<dyn Provider>],
    pub(super) provider_index: &'a mut usize,
    pub(super) model: String,
    pub(super) messages: Vec<ChatMessage>,
    pub(super) tools: Vec<ToolDeclaration>,
    pub(super) options: &'a RunOptions,
    pub(super) cancel: &'a CancelToken,
}

impl Runtime {
    pub(super) fn request_completion(
        &self,
        call: CompletionCall<'_>,
    ) -> Result<(Completion, String)> {
        let CompletionCall {
            session_id,
            run_id,
            turn_id,
            providers,
            provider_index,
            model,
            messages,
            tools,
            options,
            cancel,
        } = call;
        let request =
            self.completion_request(session_id, model.clone(), messages, tools, options)?;
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::ModelRequested(ModelRequested {
                provider: providers[*provider_index].name().to_owned(),
                model: model.clone(),
            }),
        )?;
        self.call_with_retry(
            session_id,
            run_id,
            turn_id,
            providers,
            provider_index,
            &model,
            &request,
            cancel,
        )
    }

    pub(super) fn completion_request(
        &self,
        session_id: &SessionId,
        model: String,
        messages: Vec<ChatMessage>,
        tools: Vec<ToolDeclaration>,
        options: &RunOptions,
    ) -> Result<CompletionRequest> {
        if let Some(limit) = options.model_token_limits.input {
            let tools_tokens = tools
                .iter()
                .map(|tool| {
                    blora_context::estimate_tokens(&tool.name)
                        + blora_context::estimate_tokens(&tool.description)
                        + blora_context::estimate_tokens(&tool.parameters.to_string())
                })
                .sum::<u64>();
            let estimated = estimate_messages(&messages).saturating_add(tools_tokens);
            if estimated > u64::from(limit) {
                return Err(BloraError::Policy(format!(
                    "model request input exceeds role budget ({estimated} estimated tokens, limit {limit})"
                )));
            }
        }
        Ok(CompletionRequest {
            capabilities: blora_content::ModelCapabilities::heuristic(&model),
            model,
            messages,
            tools,
            max_output_tokens: options.model_token_limits.output,
            cache_key: Some(session_id.to_string()),
            response_format: options.output_schema.clone().map(|schema| {
                blora_model::ResponseFormat {
                    name: "output".to_owned(),
                    schema,
                    strict: true,
                }
            }),
            tool_choice: None,
        })
    }

    /// Stream one completion with per-provider retry and fallback across the
    /// provider chain. Returns the completion and the text streamed so far.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn call_with_retry(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        providers: &[Box<dyn Provider>],
        provider_index: &mut usize,
        model: &str,
        request: &CompletionRequest,
        cancel: &CancelToken,
    ) -> Result<(Completion, String)> {
        let max_retries = retry::max_retries();
        loop {
            let provider = providers[*provider_index].as_ref();
            let mut attempt = 0u32;
            let outcome = loop {
                let mut streamed = String::new();
                let mut reasoning = String::new();
                let result = provider
                    .complete(request, cancel, &mut |event| match event {
                        StreamEvent::TextDelta(text) => {
                            streamed.push_str(&text);
                            self.emit(
                                session_id,
                                Some(run_id),
                                Some(turn_id),
                                KnownPayload::AssistantDelta(AssistantDelta { text }),
                            )
                        }
                        StreamEvent::ReasoningDelta(text) => {
                            if reasoning.len() < MAX_REASONING_CHARS {
                                reasoning.push_str(&text);
                            }
                            Ok(())
                        }
                        StreamEvent::ReasoningComplete => Ok(()),
                        StreamEvent::ToolCall(_) => Ok(()),
                    })
                    .and_then(|completion| {
                        completion.validate_output(&streamed)?;
                        Ok(completion)
                    });
                match result {
                    Ok(completion) => {
                        // Failed attempts must not leave tool declarations in the transcript.
                        for call in &completion.tool_calls {
                            let arguments = serde_json::from_str(&call.arguments)
                                .unwrap_or_else(|_| json!({ "raw": call.arguments }));
                            self.emit(
                                session_id,
                                Some(run_id),
                                Some(turn_id),
                                KnownPayload::ToolRequested(ToolRequested {
                                    tool: call.name.clone(),
                                    arguments,
                                    call_id: Some(call.id.clone()),
                                }),
                            )?;
                        }
                        if !reasoning.trim().is_empty() {
                            self.emit(
                                session_id,
                                Some(run_id),
                                Some(turn_id),
                                KnownPayload::AssistantReasoning(AssistantReasoning {
                                    text: reasoning,
                                }),
                            )?;
                        }
                        break Ok((completion, streamed));
                    }
                    Err(BloraError::Cancelled) => {
                        if !streamed.trim().is_empty() {
                            self.emit(
                                session_id,
                                Some(run_id),
                                Some(turn_id),
                                KnownPayload::AssistantMessageCompleted(
                                    AssistantMessageCompleted {
                                        text: format!("{streamed}\n[stream interrupted]"),
                                        ..Default::default()
                                    },
                                ),
                            )?;
                        }
                        return Err(BloraError::Cancelled);
                    }
                    Err(err) => {
                        if !streamed.trim().is_empty() {
                            self.emit(
                                session_id,
                                Some(run_id),
                                Some(turn_id),
                                KnownPayload::AssistantMessageCompleted(
                                    AssistantMessageCompleted {
                                        text: format!("{streamed}\n[stream interrupted]"),
                                        ..Default::default()
                                    },
                                ),
                            )?;
                        }
                        let class = retry::classify(&err);
                        if class == RetryClass::Fatal || attempt >= max_retries {
                            break Err((err, class));
                        }
                        let delay = retry::backoff_delay(attempt, retry::retry_after_secs(&err));
                        attempt += 1;
                        self.emit(
                            session_id,
                            Some(run_id),
                            Some(turn_id),
                            KnownPayload::RetryStarted(RetryStarted {
                                attempt,
                                reason: format!("{err} (waiting {}ms)", delay.as_millis()),
                            }),
                        )?;
                        if sleep_cancellable(delay, cancel) {
                            return Err(BloraError::Cancelled);
                        }
                    }
                }
            };
            match outcome {
                Ok(pair) => return Ok(pair),
                Err((err, _)) => {
                    let auth_failure = matches!(retry::http_status(&err), Some(401 | 403));
                    if auth_failure || *provider_index + 1 >= providers.len() {
                        return Err(err);
                    }
                    *provider_index += 1;
                    self.emit(
                        session_id,
                        Some(run_id),
                        Some(turn_id),
                        KnownPayload::ProviderChanged(ProviderChanged {
                            provider: providers[*provider_index].name().to_owned(),
                            model: model.to_owned(),
                        }),
                    )?;
                }
            }
        }
    }
}
