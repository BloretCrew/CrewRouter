// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::path::Path;

use blora_events::{
    AssistantMessageCompleted, ExternalSessionBound, KnownPayload, RunCompleted, RunCreated,
    RunFailed, RunStarted, ToolCompleted,
};
use blora_harness::{HarnessError, RunRequest};
use blora_types::{BloraError, CancelToken, HarnessKind, Mode, Result, RunId, SessionId, TurnId};

use super::context::context_prompt;
use super::event_stream::EventStream;
use crate::RunOptions;
use crate::Runtime;

impl Runtime {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn run_external(
        &self,
        session_id: &SessionId,
        run_id: RunId,
        prompt: &str,
        cancel: &CancelToken,
        options: &RunOptions,
        harness: HarnessKind,
        inbox_id: Option<i64>,
    ) -> Result<RunId> {
        if prompt.len() > 32 * 1024 {
            return Err(BloraError::Other(
                "外部 CLI 单次输入超过 32 KiB；请缩短输入".to_owned(),
            ));
        }
        if prompt.trim().is_empty() {
            return Err(BloraError::Other("prompt must not be empty".to_owned()));
        }
        let references = self.session_reference_context(session_id, prompt)?;
        let mut provider_prompt = prompt.to_owned();
        if let Some(references) = &references {
            provider_prompt.push_str(blora_context::SESSION_REFERENCE_HEADER);
            provider_prompt.push_str(&references.to_string());
        }
        let projection = self.show_session(session_id)?;
        let session = projection
            .session
            .as_ref()
            .ok_or_else(|| BloraError::SessionNotFound(session_id.to_string()))?;
        if projection.runs.iter().any(|run| !run.status.is_terminal()) {
            return Err(BloraError::Other("当前会话已有运行中的请求".to_owned()));
        }
        if session.mode == Mode::Imagine {
            return Err(BloraError::Other(
                "Imagine 仅支持 Blora 原生内核；请先切回 Blora".to_owned(),
            ));
        }
        if options.worktree
            || std::env::var("BLORA_WORKTREE")
                .is_ok_and(|value| matches!(value.as_str(), "1" | "true" | "yes"))
        {
            return Err(BloraError::Policy(
                "外部内核暂不支持 Blora worktree 隔离".to_owned(),
            ));
        }
        let root = std::fs::canonicalize(&session.workspace_path)
            .map_err(|error| BloraError::Other(error.to_string()))?;
        let cwd = std::fs::canonicalize(root.join(projection.shell_cwd.as_deref().unwrap_or(".")))
            .map_err(|error| BloraError::Other(error.to_string()))?;
        if !cwd.starts_with(&root) {
            return Err(BloraError::Policy(
                "外部工作目录超出会话项目边界".to_owned(),
            ));
        }
        let binding = projection.external_sessions.iter().find(|binding| {
            binding.harness == harness
                && cwd.as_path() == Path::new(&binding.cwd)
                && binding.synced_sequence <= projection.last_sequence
        });
        let request = RunRequest {
            kind: harness,
            cwd: cwd.clone(),
            prompt: context_prompt(
                &self.events(session_id)?,
                binding.map_or(0, |binding| binding.synced_sequence),
                &provider_prompt,
            ),
            resume_session_id: binding.map(|binding| binding.external_session_id.clone()),
            permission: options.permission_mode(),
        };
        if self.session_needs_title(session_id, &projection)? {
            let title_prompt = projection
                .transcript
                .iter()
                .find_map(|item| match item {
                    blora_session::TranscriptItem::User { text, .. } => Some(text.as_str()),
                    _ => None,
                })
                .unwrap_or(prompt);
            let title = crate::coordinator::derive_session_title(title_prompt);
            self.set_session_title(
                session_id,
                if title.is_empty() {
                    harness.display_name().to_owned()
                } else {
                    title
                },
                true,
            )?;
        }
        let turn_id = TurnId::generate();
        let emit = |payload| self.emit(session_id, Some(&run_id), Some(&turn_id), payload);
        emit(KnownPayload::RunCreated(RunCreated {
            mode: session.mode,
            model: None,
            permission_mode: Some(options.permission_mode().as_str().to_owned()),
        }))?;
        if cancel.is_cancelled() {
            return self.cancel_run(session_id, &run_id, &turn_id);
        }
        emit(KnownPayload::RunStarted(RunStarted { model: None }))?;
        self.emit_referenced_input(
            session_id,
            &run_id,
            &turn_id,
            prompt.to_owned(),
            references,
            options.attachments.clone(),
            inbox_id,
        )?;
        let mut stream = EventStream::new(self, session_id, &run_id, &turn_id, harness);
        let mut callback_error = None;
        let process_cancel = cancel.clone();
        let outcome = blora_harness::run(&request, &process_cancel, |event| {
            if callback_error.is_some() {
                return;
            }
            if let Err(error) = stream.process(event) {
                callback_error = Some(error);
                process_cancel.cancel();
            }
        });
        for (call_id, name) in stream.finish_tools() {
            self.emit_external_tool(
                session_id,
                &run_id,
                &turn_id,
                &call_id,
                KnownPayload::ToolCompleted(ToolCompleted {
                    tool: name,
                    ok: false,
                    call_id: Some(call_id.clone()),
                }),
            )?;
        }
        let (text, warnings) = stream.into_result();
        if !text.is_empty() {
            emit(KnownPayload::AssistantMessageCompleted(
                AssistantMessageCompleted {
                    text,
                    ..Default::default()
                },
            ))?;
        }
        for message in warnings {
            self.emit_external_warning(session_id, &run_id, &turn_id, harness, &message)?;
        }
        if let Some(error) = callback_error {
            self.invalidate_external(session_id, harness, &cwd)?;
            emit(KnownPayload::RunFailed(RunFailed {
                error: error.to_string(),
            }))?;
            return Err(error);
        }
        match outcome {
            Ok(outcome) => {
                emit(KnownPayload::RunCompleted(RunCompleted {
                    summary: Some(format!("{} completed", harness.display_name())),
                }))?;
                if let Some(external_session_id) = outcome.session_id {
                    let synced_sequence = self.show_session(session_id)?.last_sequence;
                    self.emit(
                        session_id,
                        None,
                        None,
                        KnownPayload::ExternalSessionBound(ExternalSessionBound {
                            harness,
                            external_session_id,
                            cwd: cwd.to_string_lossy().into_owned(),
                            synced_sequence,
                        }),
                    )?;
                } else {
                    self.invalidate_external(session_id, harness, &cwd)?;
                }
                Ok(run_id)
            }
            Err(error) => {
                self.invalidate_external(session_id, harness, &cwd)?;
                if matches!(error, HarnessError::Cancelled) {
                    self.cancel_run(session_id, &run_id, &turn_id)
                } else {
                    emit(KnownPayload::RunFailed(RunFailed {
                        error: error.to_string(),
                    }))?;
                    Err(BloraError::Other(error.to_string()))
                }
            }
        }
    }
}
