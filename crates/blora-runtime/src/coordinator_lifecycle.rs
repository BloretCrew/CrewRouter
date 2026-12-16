// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;
use crate::coordinator_helpers::{generate_session_title, wall_clock_exceeded};

pub(super) enum TurnLimitReview {
    Continue(u32),
    Pause(String),
    Cancelled,
    NestedRunLimit,
}

pub(super) struct RunStart {
    pub(super) turn_id: TurnId,
    pub(super) wall_started: std::time::Instant,
    pub(super) environment: EnvSnapshot,
}

pub(super) struct RunLifecycleRequest<'a> {
    pub(super) session_id: &'a SessionId,
    pub(super) run_id: &'a RunId,
    pub(super) prompt: &'a str,
    pub(super) references: Option<Value>,
    pub(super) inbox_id: Option<i64>,
    pub(super) attachments: Vec<blora_content::AttachmentRef>,
    pub(super) cancel: &'a CancelToken,
    pub(super) mode: Mode,
    pub(super) permission_mode: PermissionMode,
    pub(super) model: &'a str,
    pub(super) projection: &'a SessionProjection,
    pub(super) auto_title_enabled: bool,
    pub(super) provider: &'a dyn Provider,
    pub(super) title_prompt: &'a str,
    pub(super) exec_root: &'a str,
    /// True when reusing a paused run: skip `run.created` and title generation.
    pub(super) resume: bool,
}

pub(super) enum RunGate {
    Continue,
    Cancelled(RunId),
    Failed(BloraError),
}

impl Runtime {
    pub(super) fn check_run_gate(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        wall_started: std::time::Instant,
        cancel: &CancelToken,
    ) -> Result<RunGate> {
        if cancel.is_cancelled() {
            return self
                .cancel_run(session_id, run_id, turn_id)
                .map(RunGate::Cancelled);
        }
        if wall_clock_exceeded(wall_started, self.config.max_wall_secs()) {
            self.record_run_failure(session_id, run_id, turn_id, "wall-clock budget exceeded")?;
            return Ok(RunGate::Failed(BloraError::Other(
                "wall-clock budget exceeded".to_owned(),
            )));
        }
        Ok(RunGate::Continue)
    }

    pub(super) fn review_turn_limit(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        providers: &[Box<dyn Provider>],
        provider_index: &mut usize,
        model: &str,
        options: &RunOptions,
        cancel: &CancelToken,
    ) -> Result<TurnLimitReview> {
        if cancel.is_cancelled() {
            return Ok(TurnLimitReview::Cancelled);
        }
        if self.session_depth(session_id)? > 0 {
            return Ok(TurnLimitReview::NestedRunLimit);
        }
        let projection = self.show_session(session_id)?;
        let events = self.store.load_events(session_id)?;
        let mut transcript = projection
            .transcript
            .iter()
            .rev()
            .take(12)
            .rev()
            .map(|item| match item {
                blora_session::TranscriptItem::User { text, .. } => format!("user: {text}"),
                blora_session::TranscriptItem::Assistant { text, .. } => {
                    format!("assistant: {text}")
                }
                blora_session::TranscriptItem::Tool {
                    name,
                    status,
                    output,
                    ..
                } => format!(
                    "tool {name} ({status}): {}",
                    output.as_deref().unwrap_or("")
                ),
                _ => String::new(),
            })
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        if let Some(event) = events
            .iter()
            .rev()
            .find(|event| event.run_id.as_ref() == Some(run_id) && event.event_type == "user.input")
            && let Some(text) = event
                .payload
                .get("text")
                .and_then(serde_json::Value::as_str)
        {
            transcript = format!("Original task:\n{text}\n\nRecent activity:\n{transcript}");
        }
        let prompt = format!(
            "Review the parent run for legitimate progress versus being stuck, repeating work, or blocked. Consider the original task as well as the transcript. Return exactly one JSON object with status (normal/abnormal), diagnosis, and suggested_turns (positive integer when normal, otherwise 0).\n\n{transcript}"
        );
        let review = self.spawn_subagent(session_id, "limit_review", &prompt, options, cancel);
        if cancel.is_cancelled() {
            return Ok(TurnLimitReview::Cancelled);
        }
        let report = match review {
            Ok(report) => report,
            Err(error) => {
                return Err(BloraError::Other(format!(
                    "turn-limit subagent review failed: {error}"
                )));
            }
        };
        if !Self::is_valid_review(&report) {
            return Err(BloraError::Other(
                "turn-limit subagent returned an invalid report".to_owned(),
            ));
        }
        let review = format!("subagent report: {report}");
        if let Some(turns) = Self::parse_healthy_review(&report) {
            return Ok(TurnLimitReview::Continue(turns));
        }
        let system = "Decide how to proceed after the model-turn budget. If the subagent reports normal progress and a valid positive suggested_turns, continue with a positive additional_turns. If abnormal, missing, invalid, or failed, decide whether to stop and summarize or continue. Reply with exactly one JSON object containing action (continue or stop), additional_turns (integer), and summary (string).";
        let messages = vec![
            ChatMessage::text("system", system),
            ChatMessage::text("user", format!("Subagent report:\n{review}")),
        ];
        let request = match self.completion_request(
            session_id,
            model.to_owned(),
            messages,
            Vec::new(),
            options,
        ) {
            Ok(request) => request,
            Err(BloraError::Cancelled) if cancel.is_cancelled() => {
                return Ok(TurnLimitReview::Cancelled);
            }
            Err(error) => return Err(error),
        };
        let response = self.call_with_retry(
            session_id,
            run_id,
            turn_id,
            providers,
            provider_index,
            model,
            &request,
            cancel,
        );
        let (completion, streamed) = match response {
            Ok(response) => response,
            Err(BloraError::Cancelled) if cancel.is_cancelled() => {
                return Ok(TurnLimitReview::Cancelled);
            }
            Err(error) => return Err(error),
        };
        self.record_turn_limit_response(session_id, run_id, turn_id, &completion, &streamed)?;
        let text = if completion.text.is_empty() {
            streamed
        } else {
            completion.text
        };
        let parsed: serde_json::Value = match serde_json::from_str(&text) {
            Ok(value) => value,
            Err(error) => {
                return Err(BloraError::Other(format!(
                    "turn-limit decision returned invalid JSON: {error}"
                )));
            }
        };
        match parsed.get("action").and_then(serde_json::Value::as_str) {
            Some("stop") => {
                let Some(summary) = parsed.get("summary").and_then(serde_json::Value::as_str)
                else {
                    return Ok(TurnLimitReview::Pause(
                        "The turn-limit decision stopped without a summary.".to_owned(),
                    ));
                };
                if summary.trim().is_empty() {
                    return Ok(TurnLimitReview::Pause(
                        "The turn-limit decision stopped without a summary.".to_owned(),
                    ));
                }
                self.emit(
                    session_id,
                    Some(run_id),
                    Some(turn_id),
                    KnownPayload::AssistantMessageCompleted(AssistantMessageCompleted {
                        text: summary.to_owned(),
                        ..Default::default()
                    }),
                )?;
                return Ok(TurnLimitReview::Pause(summary.to_owned()));
            }
            Some("continue") => {}
            _ => {
                return Err(BloraError::Other(
                    "turn-limit decision action was invalid".to_owned(),
                ));
            }
        }
        let Some(summary) = parsed.get("summary").and_then(serde_json::Value::as_str) else {
            return Ok(TurnLimitReview::Pause(
                "The turn-limit decision did not provide a summary.".to_owned(),
            ));
        };
        if summary.trim().is_empty() {
            return Ok(TurnLimitReview::Pause(
                "The turn-limit decision did not provide a summary.".to_owned(),
            ));
        }
        {
            self.emit(
                session_id,
                Some(run_id),
                Some(turn_id),
                KnownPayload::AssistantMessageCompleted(AssistantMessageCompleted {
                    text: summary.to_owned(),
                    ..Default::default()
                }),
            )?;
        }
        let Some(turns) = parsed
            .get("additional_turns")
            .and_then(serde_json::Value::as_u64)
        else {
            return Ok(TurnLimitReview::Pause(
                "The turn-limit decision did not provide a usable continuation budget.".to_owned(),
            ));
        };
        if turns == 0 {
            return Ok(TurnLimitReview::Pause(summary.to_owned()));
        }
        Ok(TurnLimitReview::Continue(
            u32::try_from(turns).unwrap_or(u32::MAX),
        ))
    }

    fn parse_healthy_review(report: &str) -> Option<u32> {
        let value = Self::review_value(report)?;
        if value.get("status")?.as_str()? != "normal" {
            return None;
        }
        let turns = value.get("suggested_turns")?.as_u64()?;
        if turns == 0 {
            return None;
        }
        Some(u32::try_from(turns).unwrap_or(u32::MAX))
    }

    fn is_valid_review(report: &str) -> bool {
        let Some(value) = Self::review_value(report) else {
            return false;
        };
        let Some(status) = value.get("status").and_then(serde_json::Value::as_str) else {
            return false;
        };
        if !matches!(status, "normal" | "abnormal")
            || value
                .get("diagnosis")
                .and_then(serde_json::Value::as_str)
                .is_none()
        {
            return false;
        }
        let Some(_turns) = value
            .get("suggested_turns")
            .and_then(serde_json::Value::as_u64)
        else {
            return false;
        };
        true
    }

    fn review_value(report: &str) -> Option<serde_json::Value> {
        let report = report.trim();
        let Some((header, body)) = report.split_once('\n') else {
            return None;
        };
        if !header.starts_with("<subagent ")
            || !header.contains("role=\"limit_review\"")
            || !header.contains("status=\"completed\"")
        {
            return None;
        }
        let body = body
            .split("\n\n[full transcript:")
            .next()?
            .split("</subagent>")
            .next()?
            .trim();
        let Some(start) = body.find('{') else {
            return None;
        };
        let Some(end) = body.rfind('}') else {
            return None;
        };
        serde_json::from_str::<serde_json::Value>(&body[start..=end]).ok()
    }

    #[cfg(test)]
    pub(super) fn parse_healthy_review_for_test(report: &str) -> Option<u32> {
        Self::parse_healthy_review(report)
    }

    pub(super) fn start_run_lifecycle(&self, request: RunLifecycleRequest<'_>) -> Result<RunStart> {
        let RunLifecycleRequest {
            session_id,
            run_id,
            prompt,
            references,
            attachments,
            inbox_id,
            cancel,
            mode,
            permission_mode,
            model,
            projection,
            auto_title_enabled,
            provider,
            title_prompt,
            exec_root,
            resume,
        } = request;
        let turn_id = TurnId::generate();
        let wall_started = std::time::Instant::now();
        if !resume {
            self.emit(
                session_id,
                Some(run_id),
                Some(&turn_id),
                KnownPayload::RunCreated(RunCreated {
                    mode,
                    model: Some(model.to_owned()),
                    permission_mode: Some(permission_mode.as_str().to_owned()),
                }),
            )?;
        }
        if cancel.is_cancelled() {
            return match self.cancel_run(session_id, run_id, &turn_id) {
                Err(error) => Err(error),
                Ok(_) => unreachable!(),
            };
        }
        self.emit(
            session_id,
            Some(run_id),
            Some(&turn_id),
            KnownPayload::RunStarted(RunStarted {
                model: Some(model.to_owned()),
            }),
        )?;
        self.emit_referenced_input(
            session_id,
            run_id,
            &turn_id,
            prompt.to_owned(),
            references,
            attachments,
            inbox_id,
        )?;
        self.maybe_generate_run_title(
            session_id,
            projection,
            auto_title_enabled,
            provider,
            model,
            title_prompt,
            cancel,
        )?;
        let environment = EnvSnapshot::capture_with_options(
            exec_root,
            permission_mode.as_str(),
            self.config.context.git_snapshot,
        );
        self.emit(
            session_id,
            Some(run_id),
            Some(&turn_id),
            KnownPayload::ContextSnapshotCreated(ContextSnapshotCreated {
                snapshot_id: exec_root.to_owned(),
            }),
        )?;
        Ok(RunStart {
            turn_id,
            wall_started,
            environment,
        })
    }

    pub(super) fn abort_repeated_tool_batch(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
    ) -> Result<RunId> {
        self.record_run_failure(session_id, run_id, turn_id, turn_policy::DOOM_LOOP_ERROR)?;
        Err(BloraError::Other(turn_policy::DOOM_LOOP_ERROR.to_owned()))
    }

    pub(super) fn maybe_generate_run_title(
        &self,
        session_id: &SessionId,
        projection: &SessionProjection,
        enabled: bool,
        provider: &dyn Provider,
        model: &str,
        prompt: &str,
        cancel: &CancelToken,
    ) -> Result<()> {
        if !enabled || !self.session_needs_title(session_id, projection)? {
            return Ok(());
        }
        let title = generate_session_title(provider, model, prompt, cancel)
            .ok()
            .filter(|title| !title.is_empty())
            .unwrap_or_else(|| derive_session_title(prompt));
        if !title.is_empty() {
            self.set_session_title(session_id, title, true)?;
        }
        Ok(())
    }
}
use blora_events::{RunCancelRequested, RunCancelled};

impl Runtime {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn run_imagine(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        prompt: &str,
        backend: &LocalBackend,
        options: &RunOptions,
        cancel: &CancelToken,
        mode: Mode,
        mcp: Option<&crate::mcp::McpManager>,
        plugins: &[crate::plugins::PluginSpec],
        exec_root: &str,
    ) -> Result<RunId> {
        let image = blora_imagine::ImageRequest::from_user_text(prompt);
        let call = ToolCall {
            id: "imagine-direct".to_owned(),
            name: "generate_image".to_owned(),
            arguments: serde_json::json!({
                "prompt": image.prompt,
                "aspect_ratio": image.aspect_ratio,
                "n": image.count,
            })
            .to_string(),
        };
        self.dispatch_tool_with_policy(
            session_id, run_id, turn_id, backend, &call, options, cancel, mode, mcp, plugins,
            exec_root, None, false,
        )?;
        let summary = self
            .show_session(session_id)?
            .transcript
            .into_iter()
            .rev()
            .find_map(|item| match item {
                blora_session::TranscriptItem::Tool { output, .. } => output,
                _ => None,
            })
            .unwrap_or_else(|| "generate_image finished".to_owned());
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::AssistantMessageCompleted(AssistantMessageCompleted {
                text: summary.clone(),
                ..Default::default()
            }),
        )?;
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::RunCompleted(RunCompleted {
                summary: Some(summary),
            }),
        )?;
        let _ = self.checkpoint(session_id, Some(run_id), Some("imagine completed"));
        Ok(run_id.clone())
    }

    pub(super) fn record_run_failure(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        error: impl Into<String>,
    ) -> Result<()> {
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::RunFailed(RunFailed {
                error: error.into(),
            }),
        )
    }

    pub(super) fn record_turn_limit_response(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        completion: &Completion,
        streamed: &str,
    ) -> Result<()> {
        let text = if completion.text.is_empty() {
            streamed.to_owned()
        } else {
            completion.text.clone()
        };
        if !text.is_empty() && streamed.is_empty() {
            self.emit(
                session_id,
                Some(run_id),
                Some(turn_id),
                KnownPayload::AssistantDelta(AssistantDelta { text: text.clone() }),
            )?;
        }
        if !text.is_empty() {
            self.emit(
                session_id,
                Some(run_id),
                Some(turn_id),
                KnownPayload::AssistantMessageCompleted(AssistantMessageCompleted {
                    text,
                    ..Default::default()
                }),
            )?;
        }
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::UsageRecorded(UsageRecorded {
                input_tokens: completion.input_tokens,
                output_tokens: completion.output_tokens,
                cached_tokens: completion.cached_tokens,
            }),
        )
    }

    pub(super) fn complete_run(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        model_turn: u32,
        internal: bool,
    ) -> Result<RunId> {
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::RunCompleted(RunCompleted {
                summary: Some(format!("completed in {model_turn} model turns")),
            }),
        )?;
        if internal {
            return Ok(run_id.clone());
        }
        let _ = self.checkpoint(session_id, Some(run_id), Some("run completed"));
        if self.config.features.memory && self.config.context.include_memory {
            let _ = self.distill_memories(session_id);
        }
        hooks::fire_in(
            self.config.hooks_dir().as_deref(),
            hooks::STOP,
            &serde_json::json!({
                "session_id": session_id.to_string(),
                "run_id": run_id.to_string(),
            })
            .to_string(),
        );
        Ok(run_id.clone())
    }

    /// Stop a run without completing it. The run is resumable by the next user
    /// message through [`Runtime::resume_paused_run`].
    pub(super) fn pause_run(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        reason: &str,
    ) -> Result<RunId> {
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::RunPaused(blora_events::RunPaused {
                reason: Some(reason.to_owned()),
            }),
        )?;
        Ok(run_id.clone())
    }

    pub(crate) fn cancel_run(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
    ) -> Result<RunId> {
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::RunCancelRequested(RunCancelRequested {
                reason: Some("user".to_owned()),
            }),
        )?;
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::RunCancelled(RunCancelled {
                reason: Some("user".to_owned()),
            }),
        )?;
        Err(BloraError::Cancelled)
    }

    pub(super) fn record_model_response(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        completion: &Completion,
        streamed: &str,
    ) -> Result<()> {
        let assistant_text = if completion.text.is_empty() {
            streamed.to_owned()
        } else {
            completion.text.clone()
        };
        if !assistant_text.is_empty() && streamed.is_empty() {
            self.emit(
                session_id,
                Some(run_id),
                Some(turn_id),
                KnownPayload::AssistantDelta(AssistantDelta {
                    text: assistant_text.clone(),
                }),
            )?;
        }
        if !assistant_text.is_empty() {
            self.emit(
                session_id,
                Some(run_id),
                Some(turn_id),
                KnownPayload::AssistantMessageCompleted(AssistantMessageCompleted {
                    text: assistant_text.clone(),
                    ..Default::default()
                }),
            )?;
            let _ = self.relay_subagent_progress(session_id, &assistant_text);
        }
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::UsageRecorded(UsageRecorded {
                input_tokens: completion.input_tokens,
                output_tokens: completion.output_tokens,
                cached_tokens: completion.cached_tokens,
            }),
        )?;
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::ModelResponseCompleted(ModelResponseCompleted {
                finish_reason: Some(completion.finish_reason.clone()),
            }),
        )
    }
}
