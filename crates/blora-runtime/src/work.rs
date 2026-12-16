// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_events::{
    KnownPayload, TaskCompleted, TaskCreated, TaskDeleted, TaskFailed, TaskPaused, TaskStarted,
    TaskUpdated, TaskWakeup,
};
use blora_storage::{CreateTask, TaskRecord};
use blora_types::{BloraError, CancelToken, Result, RunId, SessionId, TaskId, TaskStatus, TurnId};
use chrono::{Duration, Utc};
use serde_json::Value;

fn require_task_id(id: Option<TaskId>) -> Result<TaskId> {
    id.ok_or_else(|| BloraError::Other("schedule action needs task_id".to_owned()))
}

fn format_task(task: &TaskRecord) -> String {
    format!(
        "{}  {}  {}  attempts {}/{}  {}{}",
        task.id,
        task.status.as_str(),
        task.title,
        task.attempt,
        task.max_attempts,
        task.cron
            .as_deref()
            .map(|cron| format!("cron {cron}  "))
            .unwrap_or_default(),
        task.delay_until
            .map(|time| format!("next {}", time.to_rfc3339()))
            .unwrap_or_else(|| "no delay".to_owned())
    )
}

use crate::coordinator::{RunOptions, Runtime};

/// Hard wall-clock cap for a single scheduled task run (seconds).
const TASK_WALL_SECS: u64 = 180;
/// Retry backoff: 10s, 20s, 40s ... capped at 15 minutes.
const RETRY_BASE_SECS: i64 = 10;
const RETRY_CAP_SECS: i64 = 900;

impl Runtime {
    pub(crate) fn schedule_task_tool(
        &self,
        session_id: &SessionId,
        arguments: &Value,
        options: &RunOptions,
    ) -> Result<String> {
        let title = arguments
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("scheduled")
            .to_owned();
        let prompt = arguments
            .get("prompt")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let delay = arguments
            .get("delay_seconds")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let delay_until = (delay > 0).then(|| Utc::now() + Duration::seconds(delay as i64));
        self.create_task(CreateTask {
            session_id: session_id.clone(),
            title,
            prompt,
            delay_until,
            max_attempts: 3,
            auto_approve: options.auto_approve,
            cron: arguments
                .get("cron")
                .and_then(Value::as_str)
                .map(str::to_owned),
        })
        .map(|id| format!("queued {id}"))
    }

    pub fn create_task(&self, spec: CreateTask) -> Result<TaskId> {
        if spec.prompt.trim().is_empty() {
            return Err(BloraError::Other(
                "task prompt must not be empty".to_owned(),
            ));
        }
        if let Some(cron) = &spec.cron {
            crate::next_cron(cron, Utc::now())?;
        }
        let task_id = TaskId::generate();
        let now = Utc::now();
        self.store.insert_task(&task_id, &spec, now)?;
        self.emit(
            &spec.session_id,
            None,
            None,
            KnownPayload::TaskCreated(TaskCreated {
                task_id: task_id.clone(),
                title: spec.title,
                prompt: Some(spec.prompt),
                delay_until: spec.delay_until.map(|time| time.to_rfc3339()),
            }),
        )?;
        Ok(task_id)
    }

    pub fn list_tasks(&self, session_id: Option<&SessionId>) -> Result<Vec<TaskRecord>> {
        self.store.list_tasks(session_id)
    }

    pub fn get_task(&self, task_id: &TaskId) -> Result<TaskRecord> {
        self.store.get_task(task_id)
    }

    pub(crate) fn schedule_tool(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        arguments: &Value,
        options: &RunOptions,
    ) -> Result<String> {
        let action = arguments
            .get("action")
            .and_then(Value::as_str)
            .ok_or_else(|| BloraError::Other("schedule needs action".to_owned()))?;
        let task_id = arguments
            .get("task_id")
            .and_then(Value::as_str)
            .map(TaskId::parse)
            .transpose()?;
        match action {
            "create" => {
                let prompt = arguments
                    .get("prompt")
                    .and_then(Value::as_str)
                    .filter(|prompt| !prompt.trim().is_empty())
                    .ok_or_else(|| BloraError::Other("schedule create needs prompt".to_owned()))?;
                let delay = arguments
                    .get("delay_seconds")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                let delay_until = (delay > 0).then(|| Utc::now() + Duration::seconds(delay as i64));
                let id = self.create_task(CreateTask {
                    session_id: session_id.clone(),
                    title: arguments
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("scheduled")
                        .to_owned(),
                    prompt: prompt.to_owned(),
                    delay_until,
                    max_attempts: arguments
                        .get("max_attempts")
                        .and_then(Value::as_u64)
                        .map_or(3, |value| u32::try_from(value).unwrap_or(3).clamp(1, 10)),
                    auto_approve: options.auto_approve,
                    cron: arguments
                        .get("cron")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                })?;
                Ok(format!("scheduled task {id}"))
            }
            "list" => {
                let tasks = self.list_tasks(Some(session_id))?;
                if tasks.is_empty() {
                    return Ok("(no scheduled tasks)".to_owned());
                }
                Ok(tasks.iter().map(format_task).collect::<Vec<_>>().join("\n"))
            }
            "get" => {
                let id = require_task_id(task_id)?;
                Ok(format_task(&self.get_task(&id)?))
            }
            "update" => {
                let id = require_task_id(task_id)?;
                let max_attempts = arguments
                    .get("max_attempts")
                    .and_then(Value::as_u64)
                    .map(|value| u32::try_from(value).unwrap_or(3).clamp(1, 10));
                if !self.store.update_task_fields(
                    &id,
                    arguments.get("title").and_then(Value::as_str),
                    arguments.get("prompt").and_then(Value::as_str),
                    arguments.get("cron").and_then(Value::as_str),
                    max_attempts,
                    Utc::now(),
                )? {
                    return Err(BloraError::Other(format!("task {id} cannot be updated")));
                }
                self.emit(
                    session_id,
                    Some(run_id),
                    Some(turn_id),
                    KnownPayload::TaskUpdated(TaskUpdated {
                        task_id: id.clone(),
                    }),
                )?;
                Ok(format!("updated task {id}"))
            }
            "pause" => {
                let id = require_task_id(task_id)?;
                self.pause_task(&id)?;
                self.emit(
                    session_id,
                    Some(run_id),
                    Some(turn_id),
                    KnownPayload::TaskUpdated(TaskUpdated {
                        task_id: id.clone(),
                    }),
                )?;
                Ok(format!("paused task {id}"))
            }
            "resume" => {
                let id = require_task_id(task_id)?;
                self.resume_task(&id)?;
                self.emit(
                    session_id,
                    Some(run_id),
                    Some(turn_id),
                    KnownPayload::TaskUpdated(TaskUpdated {
                        task_id: id.clone(),
                    }),
                )?;
                Ok(format!("resumed task {id}"))
            }
            "delete" => {
                let id = require_task_id(task_id)?;
                if !self.store.delete_task(&id)? {
                    return Err(BloraError::Other(format!(
                        "task {id} cannot be deleted while running"
                    )));
                }
                self.emit(
                    session_id,
                    Some(run_id),
                    Some(turn_id),
                    KnownPayload::TaskDeleted(TaskDeleted {
                        task_id: id.clone(),
                    }),
                )?;
                Ok(format!("deleted task {id}"))
            }
            "run_now" => {
                let id = require_task_id(task_id)?;
                if !self.store.run_task_now(&id, Utc::now())? {
                    return Err(BloraError::Other(format!("task {id} cannot run now")));
                }
                self.emit(
                    session_id,
                    Some(run_id),
                    Some(turn_id),
                    KnownPayload::TaskUpdated(TaskUpdated {
                        task_id: id.clone(),
                    }),
                )?;
                Ok(format!("queued task {id} to run now"))
            }
            other => Err(BloraError::Other(format!(
                "unknown schedule action: {other}"
            ))),
        }
    }

    pub fn pause_task(&self, task_id: &TaskId) -> Result<()> {
        let now = Utc::now();
        if !self.store.cas_task_status(
            task_id,
            &[TaskStatus::Queued, TaskStatus::Scheduled],
            TaskStatus::Paused,
            now,
            Some("paused"),
            None,
        )? {
            return Err(BloraError::Other(format!(
                "task {task_id} cannot be paused"
            )));
        }
        Ok(())
    }

    pub fn resume_task(&self, task_id: &TaskId) -> Result<()> {
        let now = Utc::now();
        if !self.store.cas_task_status(
            task_id,
            &[TaskStatus::Paused],
            TaskStatus::Queued,
            now,
            None,
            None,
        )? {
            return Err(BloraError::Other(format!(
                "task {task_id} cannot be resumed"
            )));
        }
        Ok(())
    }

    pub fn cancel_task(&self, task_id: &TaskId) -> Result<()> {
        let task = self.store.get_task(task_id)?;
        if task.status.is_terminal() {
            return Ok(());
        }
        let now = Utc::now();
        self.store.cas_task_status(
            task_id,
            &[
                TaskStatus::Queued,
                TaskStatus::Scheduled,
                TaskStatus::Running,
                TaskStatus::Paused,
            ],
            TaskStatus::Cancelled,
            now,
            Some("cancelled"),
            None,
        )?;
        Ok(())
    }

    /// Run every due task once. Claiming is compare-and-swap so two pumps never
    /// execute the same occurrence; a crash mid-run leaves the task `running`,
    /// which `recover_stale_tasks` turns into a retry on the next pump.
    pub fn pump(&self) -> Result<Vec<TaskId>> {
        self.reconcile_stale_agents()?;
        self.reconcile_stale_team_dispatches(Duration::seconds(300))?;
        self.recover_agent_message_wakeups()?;
        self.drain_cancel_requests()?;
        self.recover_stale_tasks()?;
        let claimed = self.store.claim_due_tasks(Utc::now())?;
        let mut finished = Vec::new();
        for task in claimed {
            match self.execute_task(&task) {
                Ok(()) => finished.push(task.id),
                Err(err) => {
                    tracing::warn!("task {} failed: {err}", task.id);
                    finished.push(task.id);
                }
            }
        }
        Ok(finished)
    }

    /// Tasks left `running` for longer than the wall-clock cap are assumed to have
    /// died with their process. They are rescheduled (or failed) exactly once.
    fn recover_stale_tasks(&self) -> Result<()> {
        let cutoff = Utc::now() - Duration::seconds(TASK_WALL_SECS as i64 * 2);
        for task in self.store.list_tasks(None)? {
            if task.status != TaskStatus::Running || task.updated_at > cutoff {
                continue;
            }
            if task.attempt < task.max_attempts {
                self.store.reschedule_task(
                    &task.id,
                    Utc::now(),
                    Utc::now(),
                    "recovered stale running task",
                )?;
            } else {
                self.finish_task(&task, TaskStatus::Failed, Some("stale run abandoned"), None)?;
            }
        }
        Ok(())
    }

    fn execute_task(&self, task: &TaskRecord) -> Result<()> {
        self.emit(
            &task.session_id,
            None,
            None,
            KnownPayload::TaskStarted(TaskStarted {
                task_id: task.id.clone(),
            }),
        )?;
        // Advance the cron schedule *before* dispatch so a crash mid-run cannot
        // re-fire the same occurrence (at-most-once), then run.
        let next_fire = task
            .cron
            .as_deref()
            .and_then(|cron| crate::next_cron(cron, Utc::now()).ok());
        let prompt = format!("[background-task] {}\n\n{}", task.title, task.prompt);
        let options = RunOptions {
            auto_approve: task.auto_approve,
            max_turns: 8,
            ..RunOptions::default()
        };
        let cancel = CancelToken::new();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(TASK_WALL_SECS);
        let watchdog_cancel = cancel.clone();
        let (stop_tx, stop_rx) = std::sync::mpsc::channel::<()>();
        let watchdog = std::thread::spawn(move || {
            while std::time::Instant::now() < deadline {
                if stop_rx
                    .recv_timeout(std::time::Duration::from_millis(250))
                    .is_ok()
                {
                    return;
                }
            }
            watchdog_cancel.cancel();
        });
        let outcome = self
            .for_background()
            .run(&task.session_id, &prompt, &cancel, &options);
        let _ = stop_tx.send(());
        let _ = watchdog.join();
        match outcome {
            Ok(run_id) => {
                let projection = self.show_session(&task.session_id)?;
                let run_status = projection
                    .runs
                    .iter()
                    .find(|run| run.id == run_id)
                    .map(|run| run.status);
                let recap_status = projection
                    .recap
                    .as_ref()
                    .filter(|recap| recap.run_id.as_ref() == Some(&run_id))
                    .map(|recap| recap.status.as_str());
                if recap_status == Some("impossible") {
                    self.finish_task(
                        task,
                        TaskStatus::Cancelled,
                        Some("completion review: impossible"),
                        Some(&run_id),
                    )?;
                    return Ok(());
                }
                if run_status == Some(blora_types::RunStatus::Paused) {
                    // Keep the task paused. The next user message resumes the
                    // same run, so recurring work must not fire again first.
                    self.finish_task(
                        task,
                        TaskStatus::Paused,
                        Some("completion review: paused"),
                        Some(&run_id),
                    )?;
                    return Ok(());
                }
                self.finish_task(task, TaskStatus::Completed, None, Some(&run_id))?;
                if let Some(next) = next_fire {
                    let _ =
                        self.store
                            .reschedule_task(&task.id, next, Utc::now(), "cron next fire");
                    let _ = self.store.set_task_attempt(&task.id, 0, Utc::now());
                }
                Ok(())
            }
            Err(BloraError::Cancelled) => {
                let reason = if cancel.is_cancelled() {
                    "wall-clock limit reached"
                } else {
                    "cancelled"
                };
                if let Some(next) = next_fire {
                    self.finish_task(task, TaskStatus::Failed, Some(reason), None)?;
                    let _ = self
                        .store
                        .reschedule_task(&task.id, next, Utc::now(), reason);
                } else {
                    let _ = self.store.cas_task_status(
                        &task.id,
                        &[TaskStatus::Running],
                        TaskStatus::Cancelled,
                        Utc::now(),
                        Some(reason),
                        None,
                    );
                }
                Ok(())
            }
            Err(err) => {
                let now = Utc::now();
                if task.attempt < task.max_attempts {
                    let exp = RETRY_BASE_SECS
                        .saturating_mul(1i64 << task.attempt.min(10))
                        .min(RETRY_CAP_SECS);
                    self.store.reschedule_task(
                        &task.id,
                        now + Duration::seconds(exp),
                        now,
                        &err.to_string(),
                    )?;
                    self.emit(
                        &task.session_id,
                        None,
                        None,
                        KnownPayload::TaskFailed(TaskFailed {
                            task_id: task.id.clone(),
                            error: format!("retry in {exp}s: {err}"),
                        }),
                    )?;
                } else if let Some(next) = next_fire {
                    self.finish_task(task, TaskStatus::Failed, Some(&err.to_string()), None)?;
                    let _ = self
                        .store
                        .reschedule_task(&task.id, next, now, &err.to_string());
                    let _ = self.store.set_task_attempt(&task.id, 0, now);
                } else {
                    self.finish_task(task, TaskStatus::Failed, Some(&err.to_string()), None)?;
                }
                Ok(())
            }
        }
    }

    fn finish_task(
        &self,
        task: &TaskRecord,
        status: TaskStatus,
        error: Option<&str>,
        run_id: Option<&RunId>,
    ) -> Result<()> {
        let now = Utc::now();
        self.store
            .cas_task_status(&task.id, &[TaskStatus::Running], status, now, error, run_id)?;
        match status {
            TaskStatus::Completed => {
                let summary = self
                    .show_session(&task.session_id)
                    .ok()
                    .and_then(|projection| {
                        projection.transcript.into_iter().rev().find_map(|item| {
                            if let blora_session::TranscriptItem::Assistant { text, .. } = item {
                                Some(text)
                            } else {
                                None
                            }
                        })
                    });
                self.emit(
                    &task.session_id,
                    None,
                    None,
                    KnownPayload::TaskCompleted(TaskCompleted {
                        task_id: task.id.clone(),
                        summary,
                    }),
                )?;
                self.emit(
                    &task.session_id,
                    None,
                    None,
                    KnownPayload::TaskWakeup(TaskWakeup {
                        task_id: task.id.clone(),
                    }),
                )?;
            }
            TaskStatus::Failed => {
                self.emit(
                    &task.session_id,
                    None,
                    None,
                    KnownPayload::TaskFailed(TaskFailed {
                        task_id: task.id.clone(),
                        error: error.unwrap_or("failed").to_owned(),
                    }),
                )?;
            }
            TaskStatus::Paused => {
                self.emit(
                    &task.session_id,
                    None,
                    None,
                    KnownPayload::TaskPaused(TaskPaused {
                        task_id: task.id.clone(),
                    }),
                )?;
            }
            _ => {}
        }
        Ok(())
    }
}
