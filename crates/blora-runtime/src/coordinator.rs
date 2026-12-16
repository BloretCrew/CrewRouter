// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_context::{
    CompileOptions, EnvSnapshot, compile_messages_with_options, compile_messages_with_tools,
    estimate_messages,
};
use blora_events::{
    AssistantDelta, AssistantMessageCompleted, AssistantReasoning, ContextSnapshotCreated,
    EventEnvelope, HookCompleted, KnownPayload, ModeChanged, ModelRequested,
    ModelResponseCompleted, NewEvent, PermissionChanged, PlanModeChanged, PlanStep, PlanUpdated,
    ProviderChanged, RetryStarted, RoutingChanged, RunCompleted, RunCreated, RunFailed, RunStarted,
    SessionArchived, SessionCwdChanged, SessionResumed, SessionTitleChanged, StructuredOutput,
    TaskCompleted, TaskFailed, TaskPaused, TaskStarted, ToolCompleted, ToolDiscovered, ToolFailed,
    ToolOutput, ToolRequested, ToolStarted, UiPresented, UsageRecorded,
};
use blora_exec::{LocalBackend, WorktreeHandle};
use blora_model::retry::{self, RetryClass};
use blora_model::{
    ChatMessage, Completion, CompletionRequest, Provider, StreamEvent, ToolCall, ToolDeclaration,
    resolve_provider_chain,
};
use blora_policy::{PermissionMode, Policy};
use blora_session::SessionProjection;
use blora_storage::{CreateSession, RuntimeStore, SessionSummary, SqliteStore};
use blora_tools::ToolRegistry;
use blora_types::{
    AgentId, BloraError, CancelToken, Mode, Result, RunId, SessionId, TaskId, TaskStatus, TurnId,
};
use blora_ui_protocol::UiRequest;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Mutex;
use std::sync::mpsc::{Receiver, SyncSender, TrySendError, sync_channel};

use crate::recap::RecapGate;

#[path = "coordinator_artifacts.rs"]
mod artifacts;
#[path = "coordinator/auto_review.rs"]
mod auto_review;
#[path = "coordinator_batch.rs"]
mod batch;
#[path = "coordinator_code_execution.rs"]
mod code_execution;
#[path = "coordinator_config.rs"]
mod config;
#[path = "coordinator_context.rs"]
mod context;
#[path = "coordinator_context_budget.rs"]
mod context_budget;
#[path = "coordinator_events.rs"]
mod events;
#[path = "coordinator_facade.rs"]
mod facade;
#[path = "coordinator_lifecycle.rs"]
mod lifecycle;
#[path = "coordinator_mcp.rs"]
mod mcp_tools;
#[path = "coordinator_model_call.rs"]
mod model_call;
#[path = "coordinator/permission.rs"]
mod permission;
#[path = "coordinator_plan.rs"]
mod plan;
#[path = "coordinator_prompt.rs"]
mod prompt;
#[path = "coordinator_run_context.rs"]
mod run_context;
#[path = "coordinator_run_setup.rs"]
mod run_setup;
#[path = "coordinator_session.rs"]
mod session_api;
#[path = "coordinator_shell.rs"]
mod shell;
#[path = "coordinator_structured_output.rs"]
mod structured_output;
#[path = "coordinator_tool_catalog.rs"]
mod tool_catalog;
#[path = "coordinator_tool_dispatch.rs"]
mod tool_dispatch;
#[path = "coordinator_tool_lifecycle.rs"]
mod tool_lifecycle;
#[path = "coordinator_tool_output.rs"]
mod tool_output;
#[path = "coordinator_tool_policy.rs"]
mod tool_policy;
#[path = "coordinator_turn_inputs.rs"]
mod turn_inputs;
#[path = "coordinator_turn_policy.rs"]
mod turn_policy;
#[path = "coordinator_ui.rs"]
mod ui;
#[path = "coordinator_usage.rs"]
mod usage;
#[path = "web_access.rs"]
mod web_access;
#[path = "coordinator_workspace.rs"]
mod workspace;
#[path = "coordinator_worktree.rs"]
mod worktree;

use crate::catalog;
use crate::config::{HomeMode, ProviderSource, RuntimeConfig};
#[cfg(test)]
use crate::coordinator_helpers::CONTINUE_PROMPT;
pub(crate) use crate::coordinator_helpers::derive_session_title;
#[cfg(test)]
use crate::coordinator_helpers::generate_session_title;
use crate::coordinator_helpers::{
    MAX_REASONING_CHARS, SharedProvider, TRUNCATED_TOOL_ARGUMENTS_PROMPT, declared_tools,
    parse_tool_arguments, render_plan, runtime_handled_tool, sleep_cancellable, validate_json,
};
use crate::hooks::{self, HookDecision};
use crate::host_tools::{HostToolRegistry, KernelTool, KernelToolContext};
use context_budget::ContextBudget;
use turn_policy::{ToolBatchPolicy, TurnPolicy};

#[cfg(test)]
pub(crate) use crate::run_options::DEFAULT_MAX_TURNS;
pub(crate) use crate::run_options::{RunOptions, WorkspaceInfo};

#[cfg(test)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum SubagentSpawnFault {
    #[default]
    None,
    SpawnEvent,
    WorkerLaunch,
    WorkerPanic,
}

#[derive(Clone)]
pub struct Runtime {
    pub(crate) background_web: bool,
    pub(crate) multi_user_web: bool,
    pub(crate) store: std::sync::Arc<dyn RuntimeStore>,
    pub(crate) config: std::sync::Arc<RuntimeConfig>,
    pub(crate) permission_rules: std::sync::Arc<blora_policy::RuleSet>,
    pub(crate) permission_shadow_env_enabled: bool,
    pub(crate) mcp_managers:
        std::sync::Arc<Mutex<std::collections::HashMap<String, (String, crate::mcp::McpManager)>>>,
    review_counts:
        std::sync::Arc<Mutex<std::collections::HashMap<SessionId, auto_review::ReviewCounts>>>,
    pub(crate) sampling: std::sync::Arc<Mutex<std::collections::HashMap<SessionId, CancelToken>>>,
    /// Let a steering message interrupt an in-flight model response.
    pub(crate) instant_steer: bool,
    custom_tools: std::sync::Arc<Mutex<HostToolRegistry>>,
    pub(crate) foreground_sessions: std::sync::Arc<Mutex<std::collections::HashSet<SessionId>>>,
    /// Live event subscribers (SSE, TUI). Lossy: a slow subscriber drops events
    /// and must resynchronise from the store, which it can always do.
    subscribers: std::sync::Arc<Mutex<Vec<SyncSender<EventEnvelope>>>>,
    /// Answers to open `ask_user` questions, keyed by request id. `None` is a dismissal.
    pub(crate) input_answers:
        std::sync::Arc<Mutex<std::collections::HashMap<String, Option<String>>>>,
    /// Scripted provider used by unit tests in place of the resolved chain.
    #[cfg(test)]
    pub(crate) test_provider: std::sync::Arc<Mutex<Option<std::sync::Arc<dyn Provider>>>>,
    /// Cancellation tokens for background subagents.
    pub(crate) subagent_cancels:
        std::sync::Arc<Mutex<std::collections::HashMap<AgentId, CancelToken>>>,
    pub(crate) subagent_shutdown: CancelToken,
    pub(crate) subagent_workers:
        std::sync::Arc<Mutex<std::collections::HashMap<AgentId, std::thread::JoinHandle<()>>>>,
    pub(crate) subagent_retiring: std::sync::Arc<Mutex<Vec<std::thread::JoinHandle<()>>>>,
    pub(crate) subagent_zombie: std::sync::Arc<std::sync::atomic::AtomicBool>,
    #[cfg(test)]
    pub(crate) subagent_spawn_fault: std::sync::Arc<Mutex<SubagentSpawnFault>>,
    pub(crate) subagent_handoffs:
        std::sync::Arc<Mutex<std::collections::HashMap<SessionId, String>>>,
    pub(crate) subagent_owners:
        std::sync::Arc<Mutex<std::collections::HashMap<SessionId, (SessionId, String)>>>,
    pub(crate) subagent_metrics: std::sync::Arc<crate::agents::SubagentMetrics>,
}

impl Runtime {
    /// Historical constructor: environment-driven configuration.
    #[must_use]
    pub fn new(store: SqliteStore) -> Self {
        Self::with_config(store, RuntimeConfig::legacy())
    }

    /// Construct a runtime with explicit configuration.
    #[must_use]
    pub fn with_config(store: SqliteStore, config: RuntimeConfig) -> Self {
        Self::from_store(std::sync::Arc::new(store), config)
    }

    /// Construct a runtime over a custom object-safe store implementation.
    #[must_use]
    pub fn from_store(store: std::sync::Arc<dyn RuntimeStore>, config: RuntimeConfig) -> Self {
        let instant_steer = config.inherit_env
            && std::env::var("BLORA_INSTANT_STEER").is_ok_and(|value| {
                matches!(
                    value.trim().to_ascii_lowercase().as_str(),
                    "1" | "on" | "true" | "yes"
                )
            });
        let permission_shadow_env_enabled = config.inherit_env
            && std::env::var("BLORA_PERMISSION_SHADOW_EVALUATION")
                .is_ok_and(|value| matches!(value.trim(), "1" | "true" | "on" | "yes"));
        Self {
            store,
            background_web: false,
            multi_user_web: false,
            config: std::sync::Arc::new(config),
            permission_rules: std::sync::Arc::new(blora_policy::RuleSet::default()),
            permission_shadow_env_enabled,
            mcp_managers: std::sync::Arc::new(Mutex::new(std::collections::HashMap::new())),
            review_counts: Default::default(),
            sampling: Default::default(),
            instant_steer,
            custom_tools: std::sync::Arc::new(Mutex::new(HostToolRegistry::new())),
            foreground_sessions: std::sync::Arc::new(Mutex::new(std::collections::HashSet::new())),
            subscribers: std::sync::Arc::new(Mutex::new(Vec::new())),
            input_answers: std::sync::Arc::new(Mutex::new(std::collections::HashMap::new())),
            #[cfg(test)]
            test_provider: std::sync::Arc::new(Mutex::new(None)),
            subagent_cancels: std::sync::Arc::new(Mutex::new(std::collections::HashMap::new())),
            subagent_shutdown: CancelToken::new(),
            subagent_workers: std::sync::Arc::new(Mutex::new(std::collections::HashMap::new())),
            subagent_retiring: std::sync::Arc::new(Mutex::new(Vec::new())),
            subagent_zombie: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            #[cfg(test)]
            subagent_spawn_fault: std::sync::Arc::new(Mutex::new(SubagentSpawnFault::None)),
            subagent_handoffs: std::sync::Arc::new(Mutex::new(std::collections::HashMap::new())),
            subagent_owners: std::sync::Arc::new(Mutex::new(std::collections::HashMap::new())),
            subagent_metrics: std::sync::Arc::new(crate::agents::SubagentMetrics::default()),
        }
    }

    /// The configuration this runtime was built with.
    #[must_use]
    pub fn config(&self) -> &RuntimeConfig {
        &self.config
    }

    /// Register a host-provided tool. Names must not collide with built-ins.
    pub fn register_tool(&self, tool: std::sync::Arc<dyn KernelTool>) -> Result<()> {
        let name = tool.declaration().name;
        if ToolRegistry::specs().iter().any(|spec| spec.name == name) {
            return Err(BloraError::Other(format!(
                "host tool `{name}` collides with a built-in tool"
            )));
        }
        self.custom_tools
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .register(tool)
    }

    fn host_tool(&self, name: &str) -> Option<std::sync::Arc<dyn KernelTool>> {
        self.custom_tools
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(name)
    }

    pub fn run(
        &self,
        session_id: &SessionId,
        prompt: &str,
        cancel: &CancelToken,
        options: &RunOptions,
    ) -> Result<RunId> {
        if let Some(run_id) = self.last_paused_run(session_id)? {
            return self.run_native_queue(session_id, run_id, prompt, cancel, options, true);
        }
        self.run_with_id(session_id, RunId::generate(), prompt, cancel, options)
    }

    /// The most recent run of `session_id` that is waiting to be resumed.
    pub fn last_paused_run(&self, session_id: &SessionId) -> Result<Option<RunId>> {
        let projection = self.store.load_projection(session_id)?;
        Ok(projection
            .runs
            .last()
            .filter(|run| run.status == blora_types::RunStatus::Paused)
            .map(|run| run.id.clone()))
    }

    /// Close the task attached to a resumed run when that run ends. Runs
    /// started by the scheduler are finalized by `execute_task` instead.
    fn finish_resumed_task(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        task_id: &TaskId,
    ) -> Result<()> {
        let projection = self.show_session(session_id)?;
        let task = self.store.get_task(task_id)?;
        if !matches!(task.status, TaskStatus::Running | TaskStatus::Paused) {
            return Ok(());
        }
        let run_status = projection
            .runs
            .iter()
            .find(|run| run.id == *run_id)
            .map(|run| run.status);
        let recap = projection
            .recap
            .as_ref()
            .filter(|recap| recap.run_id.as_ref() == Some(run_id));
        let (status, error) = match run_status {
            Some(blora_types::RunStatus::Completed)
                if recap.map(|recap| recap.status.as_str()) == Some("impossible") =>
            {
                (
                    TaskStatus::Cancelled,
                    Some("completion review: impossible".to_owned()),
                )
            }
            Some(blora_types::RunStatus::Completed) => (TaskStatus::Completed, None),
            Some(blora_types::RunStatus::Paused) => (
                TaskStatus::Paused,
                Some("completion review: paused".to_owned()),
            ),
            Some(blora_types::RunStatus::Failed) => {
                (TaskStatus::Failed, Some("run failed".to_owned()))
            }
            Some(blora_types::RunStatus::Cancelled) => {
                (TaskStatus::Cancelled, Some("run cancelled".to_owned()))
            }
            _ => return Ok(()),
        };
        let now = chrono::Utc::now();
        self.store.cas_task_status(
            task_id,
            &[TaskStatus::Running, TaskStatus::Paused],
            status,
            now,
            error.as_deref(),
            Some(run_id),
        )?;
        let payload = match status {
            TaskStatus::Completed => {
                let summary = recap.map(|recap| recap.summary.clone()).or_else(|| {
                    projection
                        .transcript
                        .iter()
                        .rev()
                        .find_map(|item| match item {
                            blora_session::TranscriptItem::Assistant { text, .. } => {
                                Some(text.clone())
                            }
                            _ => None,
                        })
                });
                KnownPayload::TaskCompleted(TaskCompleted {
                    task_id: task_id.clone(),
                    summary,
                })
            }
            TaskStatus::Paused => KnownPayload::TaskPaused(TaskPaused {
                task_id: task_id.clone(),
            }),
            TaskStatus::Failed | TaskStatus::Cancelled => KnownPayload::TaskFailed(TaskFailed {
                task_id: task_id.clone(),
                error: error.unwrap_or_else(|| "task ended".to_owned()),
            }),
            _ => return Ok(()),
        };
        self.emit(session_id, None, None, payload)
    }

    /// Resume the most recent paused run with a new user message. The run keeps
    /// its id, so its transcript, cancellation and status remain one run.
    pub fn resume_paused_run(
        &self,
        session_id: &SessionId,
        prompt: &str,
        cancel: &CancelToken,
        options: &RunOptions,
    ) -> Result<RunId> {
        let run_id = self.last_paused_run(session_id)?.ok_or_else(|| {
            BloraError::Other("no paused run is waiting to be resumed".to_owned())
        })?;
        self.run_native_queue(session_id, run_id, prompt, cancel, options, true)
    }

    /// Resume a specific paused run. Used by callers that pinned the run id
    /// before the run thread starts.
    pub fn resume_paused_run_with_id(
        &self,
        session_id: &SessionId,
        run_id: RunId,
        prompt: &str,
        cancel: &CancelToken,
        options: &RunOptions,
    ) -> Result<RunId> {
        self.run_native_queue(session_id, run_id, prompt, cancel, options, true)
    }

    /// Run with a caller-supplied id so an SDK can subscribe to this run's
    /// events before the blocking loop returns.
    pub fn run_with_id(
        &self,
        session_id: &SessionId,
        run_id: RunId,
        prompt: &str,
        cancel: &CancelToken,
        options: &RunOptions,
    ) -> Result<RunId> {
        self.run_native_queue(session_id, run_id, prompt, cancel, options, false)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn run_inner(
        &self,
        session_id: &SessionId,
        run_id: RunId,
        prompt: &str,
        cancel: &CancelToken,
        options: &RunOptions,
        resume: bool,
        inbox_id: Option<i64>,
    ) -> Result<RunId> {
        if prompt.trim().is_empty() {
            return Err(BloraError::Other("prompt must not be empty".to_owned()));
        }
        if resume {
            let projection = self.store.load_projection(session_id)?;
            let paused = projection
                .runs
                .iter()
                .any(|run| run.id == run_id && run.status == blora_types::RunStatus::Paused);
            if !paused {
                return Err(BloraError::IllegalTransition {
                    from: projection
                        .runs
                        .iter()
                        .rev()
                        .find(|run| run.id == run_id)
                        .map_or("missing", |run| run.status.as_str())
                        .to_owned(),
                    to: "running".to_owned(),
                });
            }
        }
        let resumed_task = if resume {
            self.store
                .list_tasks(Some(session_id))?
                .into_iter()
                .find(|task| {
                    task.run_id.as_ref() == Some(&run_id) && task.status == TaskStatus::Paused
                })
                .map(|task| task.id)
        } else {
            None
        };
        if resumed_task.is_some() && !self.background_web {
            return self.for_background().run_inner(
                session_id, run_id, prompt, cancel, options, resume, inbox_id,
            );
        }
        let setup = self.prepare_run(session_id, options)?;
        let projection = setup.projection;
        let auto_title_enabled = self.config.auto_title
            && self.config.features.auto_title
            && !options.internal
            && !resume;
        let mode = setup.mode;
        let _keep_worktree = setup.worktree;
        let exec_root = setup.exec_root;
        let permission_mode = setup.permission_mode;
        let mut permission_mode = permission_mode;
        let mut effective_options = options.clone();
        effective_options.permission = Some(permission_mode);
        let options = &effective_options;
        let backend = setup.backend;
        let providers = setup.providers;
        let mut provider_index = 0;
        let model = setup.model;

        // Prompt-submit hook may block or enrich the prompt before anything is logged.
        let title_prompt = prompt::title_prompt(&projection, prompt);
        let references = if options.internal {
            None
        } else {
            self.session_reference_context(session_id, prompt)?
        };
        let mut prompt = prompt.to_owned();
        if !options.internal {
            self.apply_user_prompt_submit_hook(session_id, &mut prompt)?;
        }

        let start = self.start_run_lifecycle(lifecycle::RunLifecycleRequest {
            session_id,
            run_id: &run_id,
            prompt: &prompt,
            references,
            attachments: options.attachments.clone(),
            inbox_id,
            cancel,
            mode,
            permission_mode,
            model: &model,
            projection: &projection,
            auto_title_enabled,
            provider: providers[provider_index].as_ref(),
            title_prompt: &title_prompt,
            exec_root: &exec_root,
            resume,
        })?;
        let turn_id = start.turn_id;
        let wall_started = start.wall_started;
        let mut env = start.environment;

        let _resumed_task_guard = if let Some(task_id) = resumed_task {
            let now = chrono::Utc::now();
            self.store.cas_task_status(
                &task_id,
                &[TaskStatus::Paused],
                TaskStatus::Running,
                now,
                None,
                Some(&run_id),
            )?;
            self.emit(
                session_id,
                None,
                None,
                KnownPayload::TaskStarted(TaskStarted {
                    task_id: task_id.clone(),
                }),
            )?;
            Some(ResumedTaskGuard {
                runtime: self.clone(),
                session_id: session_id.clone(),
                run_id: run_id.clone(),
                task_id,
            })
        } else {
            None
        };

        let imagine = mode == Mode::Imagine;
        let resources = self.prepare_run_resources(
            mode,
            &exec_root,
            backend.policy().workspace(),
            &model,
            options,
            permission_mode,
        );
        let mcp = resources.mcp.as_ref();
        let plugins = &resources.plugins;
        let mut tool_catalog = resources.tool_catalog;
        let mut tools = resources.tools;
        let attachments = resources.attachments;
        let attachments: &dyn blora_content::AttachmentResolver = &attachments;
        let context_budget = resources.context_budget;
        let mut turn_policy = TurnPolicy::default();
        let mut recap_cycles: u32 = 0;
        let mut recap_fingerprints: Vec<String> = Vec::new();

        if imagine {
            return self.run_imagine(
                session_id, &run_id, &turn_id, &prompt, &backend, options, cancel, mode, mcp,
                plugins, &exec_root,
            );
        }

        let mut turn_limit = options.max_turns;
        let mut turn = 0u32;
        loop {
            match self.check_run_gate(session_id, &run_id, &turn_id, wall_started, cancel)? {
                lifecycle::RunGate::Continue => {}
                lifecycle::RunGate::Cancelled(run_id) => return Ok(run_id),
                lifecycle::RunGate::Failed(error) => return Err(error),
            }
            if turn >= turn_limit {
                match self.review_turn_limit(
                    session_id,
                    &run_id,
                    &turn_id,
                    &providers,
                    &mut provider_index,
                    &model,
                    options,
                    cancel,
                )? {
                    lifecycle::TurnLimitReview::Continue(additional) => {
                        turn_limit = turn_limit.saturating_add(additional);
                    }
                    lifecycle::TurnLimitReview::Pause(reason) => {
                        return self.pause_run(session_id, &run_id, &turn_id, &reason);
                    }
                    lifecycle::TurnLimitReview::Cancelled => {
                        return self.cancel_run(session_id, &run_id, &turn_id);
                    }
                    lifecycle::TurnLimitReview::NestedRunLimit => {
                        return self.pause_run(
                            session_id,
                            &run_id,
                            &turn_id,
                            "maximum model turns reached",
                        );
                    }
                }
            }
            turn += 1;
            let turn_inputs = match self.prepare_turn_inputs(
                session_id,
                &run_id,
                &turn_id,
                mode,
                options,
                &mut permission_mode,
                &mut env,
                &mut tool_catalog,
            ) {
                Ok(inputs) => inputs,
                Err(error) => {
                    self.record_run_failure(session_id, &run_id, &turn_id, error.to_string())?;
                    return Err(error);
                }
            };
            tools = turn_inputs.tools;
            let tool_names = turn_inputs.tool_names;
            let mut messages = match context::prepare_turn_messages(context::TurnMessageContext {
                runtime: self,
                session_id,
                model: &model,
                provider: providers[provider_index].as_ref(),
                cancel,
                budget: &context_budget,
                exec_root: &exec_root,
                mode,
                environment: &env,
                tool_names: &tool_names,
                attachments,
            })? {
                context::CompactionResult::NotNeeded(messages)
                | context::CompactionResult::Compacted(messages) => messages,
                context::CompactionResult::Cancelled => {
                    return self.cancel_run(session_id, &run_id, &turn_id);
                }
            };
            turn_policy.append_continuation_prompt(&mut messages);
            let sampling = cancel.child();
            let interruptible = !options.internal && turn < turn_limit;
            if interruptible {
                self.sampling
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .insert(session_id.clone(), sampling.clone());
            }
            let response = self.request_completion(model_call::CompletionCall {
                session_id,
                run_id: &run_id,
                turn_id: &turn_id,
                providers: &providers,
                provider_index: &mut provider_index,
                model: model.clone(),
                messages,
                tools: tools.clone(),
                options,
                cancel: &sampling,
            });
            if interruptible {
                self.sampling
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .remove(session_id);
            }
            let (completion, streamed) = match response {
                Err(BloraError::Cancelled) if sampling.is_cancelled() && !cancel.is_cancelled() => {
                    self.emit(
                        session_id,
                        Some(&run_id),
                        Some(&turn_id),
                        KnownPayload::ModelResponseCompleted(ModelResponseCompleted {
                            finish_reason: Some("steer".into()),
                        }),
                    )?;
                    continue;
                }
                Ok(pair) => pair,
                Err(BloraError::Cancelled) => {
                    return self.cancel_run(session_id, &run_id, &turn_id);
                }
                Err(err) => {
                    self.record_run_failure(session_id, &run_id, &turn_id, err.to_string())?;
                    return Err(err);
                }
            };

            self.record_model_response(session_id, &run_id, &turn_id, &completion, &streamed)?;

            if completion.tool_calls.is_empty() {
                if turn_policy.should_continue_after_length_limit(
                    &completion.finish_reason,
                    turn,
                    turn_limit,
                ) {
                    continue;
                }
                if completion.text.trim().is_empty() && streamed.trim().is_empty() {
                    let error = BloraError::provider("模型达到输出限制，未返回正文或工具调用");
                    self.record_run_failure(session_id, &run_id, &turn_id, error.to_string())?;
                    return Err(error);
                }
                if !options.internal && turn < turn_limit && self.has_steer(session_id)? {
                    continue;
                }
                match self.recap_gate(
                    session_id,
                    &run_id,
                    &turn_id,
                    options,
                    cancel,
                    &mut recap_cycles,
                    &mut recap_fingerprints,
                )? {
                    RecapGate::Skipped
                    | RecapGate::Completed
                    | RecapGate::Impossible
                    | RecapGate::Failed => {
                        return self.complete_run(
                            session_id,
                            &run_id,
                            &turn_id,
                            turn,
                            options.internal,
                        );
                    }
                    RecapGate::Incomplete => continue,
                    RecapGate::Paused(reason) => {
                        return self.pause_run(session_id, &run_id, &turn_id, &reason);
                    }
                }
            } else if completion
                .tool_calls
                .iter()
                .any(|call| parse_tool_arguments(&call.arguments).is_err())
            {
                // The output limit cut the stream mid tool-call arguments, so
                // the JSON can never parse. Dispatching would only produce a
                // parse error the model repeats verbatim; fail the batch with
                // guidance and spend a length continuation instead. Once the
                // continuation budget is spent, fall through to the normal
                // parse-error path so the doom-loop guard still bounds it.
                if turn_policy.should_continue_after_length_limit(
                    &completion.finish_reason,
                    turn,
                    turn_limit,
                ) {
                    for call in &completion.tool_calls {
                        self.record_tool_failure_output(
                            session_id,
                            &run_id,
                            &turn_id,
                            call,
                            TRUNCATED_TOOL_ARGUMENTS_PROMPT.to_owned(),
                        )?;
                    }
                    continue;
                }
            }

            if !options.internal && turn < turn_limit && self.has_steer(session_id)? {
                for call in &completion.tool_calls {
                    self.record_tool_failure_output(session_id,&run_id,&turn_id,call,"Skipped before execution: new user guidance arrived. Re-evaluate this call.".into())?;
                }
                continue;
            }
            // Doom-loop guard across turns: identical batch repeated.
            let batch_policy = turn_policy.observe_tool_batch(&completion.tool_calls);
            if matches!(batch_policy, ToolBatchPolicy::Abort) {
                return self.abort_repeated_tool_batch(session_id, &run_id, &turn_id);
            }
            let ToolBatchPolicy::Dispatch { nudge } = batch_policy else {
                unreachable!()
            };

            self.dispatch_batch(
                session_id,
                &run_id,
                &turn_id,
                &backend,
                &completion.tool_calls,
                options,
                cancel,
                mode,
                mcp,
                plugins,
                &exec_root,
                nudge,
            )?;
        }
    }
}

/// Finalizes the task attached to a resumed run when the run function returns,
/// including early returns and cancellations.
struct ResumedTaskGuard {
    runtime: Runtime,
    session_id: SessionId,
    run_id: RunId,
    task_id: TaskId,
}

impl Drop for ResumedTaskGuard {
    fn drop(&mut self) {
        let _ = self
            .runtime
            .finish_resumed_task(&self.session_id, &self.run_id, &self.task_id);
    }
}

#[cfg(test)]
#[path = "coordinator/tests.rs"]
mod tests;
