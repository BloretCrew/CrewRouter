// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_events::{KnownPayload, SubagentCompleted, SubagentFailed};
use blora_storage::AgentRecord;
use blora_types::{AgentId, BloraError, CancelToken, Result, RunId};
use chrono::Utc;

use crate::agents::PreparedSubagent;
use crate::coordinator::RunOptions;
use crate::coordinator::Runtime;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

struct CompletionGuard {
    runtime: Runtime,
    prepared: Option<PreparedSubagent>,
    completed: Arc<AtomicBool>,
}

impl CompletionGuard {
    fn complete(mut self, result: Result<RunId>) {
        if let Some(prepared) = self.prepared.take() {
            let panic = result.as_ref().err().is_some_and(|error| {
                matches!(error, blora_types::BloraError::Other(message) if message == "subagent worker panicked")
            });
            let _ = self.runtime.finish_subagent(prepared, result);
            self.completed.store(true, Ordering::SeqCst);
            if panic {
                drop(self);
            }
        }
    }
}

impl Drop for CompletionGuard {
    fn drop(&mut self) {
        if self.completed.load(Ordering::SeqCst) {
            return;
        }
        let Some(prepared) = self.prepared.take() else {
            return;
        };
        let _ = self.runtime.finish_subagent(
            prepared,
            Err(blora_types::BloraError::Other(
                "subagent worker panicked".to_owned(),
            )),
        );
    }
}

pub(super) fn run_child_cancellable(
    runtime: &Runtime,
    prepared: &PreparedSubagent,
) -> Result<RunId> {
    let (stop_tx, stop_rx) = std::sync::mpsc::channel::<()>();
    let store = runtime.store.clone();
    let id = prepared.agent_id.clone();
    let token = prepared.cancel.clone();
    let shutdown = prepared.shutdown.clone();
    let watcher = std::thread::spawn(move || {
        loop {
            match stop_rx.recv_timeout(std::time::Duration::from_millis(250)) {
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    if shutdown.is_cancelled() || store.agent_cancel_requested(&id).unwrap_or(false)
                    {
                        token.cancel();
                        return;
                    }
                }
                _ => return,
            }
        }
    });
    let result = runtime.run_with_id(
        &prepared.child_session,
        prepared.child_run.clone(),
        &prepared.child_prompt,
        &prepared.cancel,
        &prepared.child_options,
    );
    drop(stop_tx);
    let _ = watcher.join();
    result
}

pub(super) fn launch_prepared(runtime: &Runtime, prepared: PreparedSubagent) -> Result<RunId> {
    let mut workers = runtime
        .subagent_workers
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if runtime.subagent_shutdown.is_cancelled() {
        return Err(blora_types::BloraError::Cancelled);
    }
    let agent_id = prepared.agent_id.clone();
    let child_run = prepared.child_run.clone();
    let worker_runtime = runtime.for_background();
    let registration =
        std::sync::Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));
    let launch = || {
        std::thread::Builder::new()
            .name(format!("blora-subagent-{agent_id}"))
            .spawn({
                let registration = registration.clone();
                move || {
                    let (registered, wake) = &*registration;
                    let mut registered = registered
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    while !*registered {
                        registered = wake
                            .wait(registered)
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                    }
                    drop(registered);
                    let completed = Arc::new(AtomicBool::new(false));
                    let guard = CompletionGuard {
                        runtime: worker_runtime.clone(),
                        prepared: Some(prepared),
                        completed: completed.clone(),
                    };
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        #[cfg(test)]
                        if *worker_runtime
                            .subagent_spawn_fault
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            == crate::coordinator::SubagentSpawnFault::WorkerPanic
                        {
                            panic!("injected subagent worker panic");
                        }
                        let prepared = guard.prepared.as_ref().expect("worker guard prepared");
                        run_child_cancellable(&worker_runtime, prepared)
                    }));
                    match result {
                        Ok(result) => guard.complete(result),
                        Err(_) => guard.complete(Err(blora_types::BloraError::Other(
                            "subagent worker panicked".to_owned(),
                        ))),
                    }
                }
            })
    };
    #[cfg(test)]
    let worker = {
        let mut fault = runtime.subagent_spawn_fault.lock().unwrap();
        if *fault == crate::coordinator::SubagentSpawnFault::WorkerLaunch {
            *fault = crate::coordinator::SubagentSpawnFault::None;
            Err(std::io::Error::other(
                "injected subagent thread launch failure",
            ))
        } else {
            launch()
        }
    };
    #[cfg(not(test))]
    let worker = launch();
    let worker = worker.map_err(|error| blora_types::BloraError::Other(error.to_string()))?;
    if let Some(previous) = workers.insert(agent_id.clone(), worker) {
        runtime
            .subagent_retiring
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(previous);
    }
    {
        let (registered, wake) = &*registration;
        *registered
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = true;
        wake.notify_one();
    }
    Ok(child_run)
}

pub(super) fn spawn_background_cancellable(
    runtime: &Runtime,
    parent_session: &blora_types::SessionId,
    role: &str,
    prompt: &str,
    options: &RunOptions,
    cancel: &CancelToken,
) -> Result<String> {
    let prepared = runtime.prepare_subagent(parent_session, role, prompt, options, cancel)?;
    let agent_id = prepared.agent_id.clone();
    runtime.launch_background_subagent(prepared)?;
    Ok(agent_id.to_string())
}

impl Runtime {
    pub fn list_running_agents(&self) -> Result<Vec<AgentRecord>> {
        self.store.list_running_agents()
    }

    /// Close subagent admission and request cancellation without waiting for workers.
    pub fn request_subagent_shutdown(&self) -> usize {
        self.subagent_shutdown.cancel();
        let tokens = self
            .subagent_cancels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .cloned()
            .collect::<Vec<_>>();
        for token in &tokens {
            token.cancel();
        }
        tokens.len()
    }

    /// Reap exited workers and report whether locally owned subagents are still stopping.
    pub fn subagent_shutdown_pending(&self) -> Result<bool> {
        self.join_finished_subagents();
        let workers_active = {
            let workers = self
                .subagent_workers
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let retiring = self
                .subagent_retiring
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            !workers.is_empty() || !retiring.is_empty()
        };
        if workers_active
            || !self
                .subagent_cancels
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .is_empty()
        {
            return Ok(true);
        }
        Ok(self
            .store
            .list_running_agents()?
            .iter()
            .any(|agent| agent.owner_pid == Some(std::process::id())))
    }

    /// Recover children whose owner process died; terminal transition and parent event are atomic.
    pub fn reconcile_stale_agents(&self) -> Result<usize> {
        let mut count = 0;
        for agent in self.store.list_running_agents()? {
            if self
                .subagent_cancels
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .contains_key(&agent.id)
                || agent.owner_pid.is_some_and(process_is_alive)
            {
                continue;
            }
            let projection = self.show_session(&agent.child_session_id).ok();
            let mut resumed_run = None;
            for event in self.events(&agent.parent_session_id)?.into_iter().rev() {
                if event.event_type != "subagent.resumed" {
                    continue;
                }
                if let Some(KnownPayload::SubagentResumed(resumed)) = event.decode_payload()?
                    && resumed.agent_id == agent.id
                {
                    resumed_run = resumed.child_run_id;
                    break;
                }
            }
            let state = projection
                .as_ref()
                .and_then(|projection| match &resumed_run {
                    Some(id) => projection.runs.iter().find(|run| &run.id == id),
                    None => projection
                        .runs
                        .last()
                        .filter(|run| run.created_at >= agent.updated_at),
                })
                .map(|run| run.status);
            let (status, fallback) = match state {
                Some(blora_types::RunStatus::Completed) => ("completed", "completed"),
                Some(blora_types::RunStatus::Cancelled) => ("cancelled", "cancelled"),
                Some(blora_types::RunStatus::Failed) => ("failed", "failed"),
                _ => ("interrupted", "interrupted"),
            };
            let summary = if matches!(fallback, "interrupted" | "cancelled") {
                fallback.to_owned()
            } else {
                agent
                    .summary
                    .clone()
                    .or_else(|| {
                        projection.as_ref().and_then(|projection| {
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
                        })
                    })
                    .unwrap_or_else(|| fallback.to_owned())
            };
            let summary = self.summarize_parent_summary(
                &summary,
                self.config.limits.max_subagent_summary_chars,
                &agent.child_session_id,
                None,
            );
            let (input_tokens, output_tokens, turns) = projection
                .as_ref()
                .map(|projection| {
                    (
                        projection.input_tokens,
                        projection.output_tokens,
                        projection
                            .transcript
                            .iter()
                            .filter(|item| {
                                matches!(item, blora_session::TranscriptItem::Assistant { .. })
                            })
                            .count() as u32,
                    )
                })
                .unwrap_or_default();
            let payload = if status == "completed" {
                KnownPayload::SubagentCompleted(SubagentCompleted {
                    agent_id: agent.id.clone(),
                    summary: Some(summary.clone()),
                    input_tokens,
                    output_tokens,
                    turns,
                })
            } else {
                KnownPayload::SubagentFailed(SubagentFailed {
                    agent_id: agent.id.clone(),
                    error: summary.clone(),
                    status: Some(status.to_owned()),
                })
            };
            if self.store.finish_agent_with_event(
                &agent.id,
                status,
                Some(&summary),
                payload,
                Utc::now(),
                Some(agent.updated_at),
            )? {
                count += 1;
            }
        }
        Ok(count)
    }

    pub fn drain_cancel_requests(&self) -> Result<usize> {
        let mut count = 0;
        for agent in self.store.list_cancel_requested_agents()? {
            if let Some(token) = self
                .subagent_cancels
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(&agent.id)
                .cloned()
            {
                if token.is_cancelled() {
                    continue;
                }
                token.cancel();
                count += 1;
            }
        }
        Ok(count)
    }

    pub fn get_subagent(&self, agent_id: &AgentId) -> Result<AgentRecord> {
        self.store.get_agent(agent_id)
    }

    pub fn session_id_as_agent(
        &self,
        session_id: &blora_types::SessionId,
    ) -> Result<Option<AgentRecord>> {
        self.store.agent_for_child_session(session_id)
    }

    pub fn team_agent_ids(&self, workspace: &str) -> Result<Vec<(blora_types::TeamId, AgentId)>> {
        self.store
            .team_agent_ids(&super::canonical_workspace(workspace))
    }

    pub fn agent_is_active_in_team(
        &self,
        team: &blora_types::TeamId,
        agent: &AgentId,
    ) -> Result<bool> {
        self.store.agent_is_active_in_team(team, agent)
    }

    pub fn visible_agent_messages(
        &self,
        agent_id: &AgentId,
        visible_sessions: &[blora_types::SessionId],
        team_ids: &[blora_types::TeamId],
        status: Option<&str>,
        after: i64,
        limit: usize,
    ) -> Result<Vec<blora_storage::InboxItem>> {
        if status.is_some_and(|status| {
            !matches!(
                status,
                "pending" | "delivered" | "read" | "responded" | "rejected" | "failed"
            )
        }) {
            return Err(BloraError::Other(
                "unsupported agent message status".to_owned(),
            ));
        }
        self.store.list_visible_agent_messages(
            agent_id,
            visible_sessions,
            team_ids,
            status,
            after.max(0),
            limit.clamp(1, 101),
        )
    }
}

pub(super) fn process_is_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .is_ok_and(|status| status.success())
    }
    #[cfg(windows)]
    {
        std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .output()
            .is_ok_and(|output| String::from_utf8_lossy(&output.stdout).contains(&pid.to_string()))
    }
}
