// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use crate::{AgentRecord, CreateTask, TaskRecord};
use blora_content::AttachmentRef;
use blora_events::{EventEnvelope, KnownPayload, NewEvent, SessionCreated};
use blora_session::{SessionProjection, rebuild};
use blora_types::{
    Actor, AgentId, ArtifactId, BloraError, Clock, EventId, Mode, Result, RunId, SCHEMA_VERSION,
    SessionId, SessionStatus, SystemClock, TaskId, TaskStatus, TurnId, Visibility,
};
use chrono::{DateTime, Utc};
use rusqlite::{Connection, OptionalExtension, params};
mod agent_messages;
mod agents;
mod artifacts;
mod attachments;
mod connection;
mod event_store;
mod goals;
mod inbox;
mod memories;
mod record_rows;
mod records;
mod run_requests;
mod schema;
mod session_tools;
mod sessions;
mod tasks;
mod team_records;
mod teams;
mod value;

pub use inbox::InboxItem;
pub use records::{
    AgentMessageMetrics, AgentRunDurationMetrics, ArtifactRecord, CreateSession, GoalRecord,
    MemoryRecord, RunRequestRecord, SessionSpan, SessionSummary, TeamAttachmentRecord,
    TeamColumnRecord, TeamLinkRecord, TeamRecord, TeamTaskRecord, UsageActivity, UsageSample,
    UsageTotals, WorkflowRecord, WorkflowRunRecord,
};

pub struct SqliteStore {
    conn: Mutex<Connection>,
    clock: SystemClock,
    _owner_lock: Option<std::fs::File>,
}

impl SqliteStore {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        connection::open(path)
    }

    pub fn open_shared(path: impl AsRef<Path>, owner_lock_path: impl AsRef<Path>) -> Result<Self> {
        connection::open_shared(path, owner_lock_path)
    }

    pub fn open_in_memory() -> Result<Self> {
        connection::open_in_memory()
    }

    /// Current storage schema version written by this build.
    pub const STORE_VERSION: u32 = 31;

    pub(crate) fn lock(&self) -> MutexGuard<'_, Connection> {
        self.conn
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

pub(super) use value::parse_time;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{AgentAdmission, FollowUpReservation};
    use blora_events::UserInput;
    use blora_session::TranscriptItem;
    use std::sync::Arc;

    #[test]
    fn opening_legacy_store_removes_task_mock_column() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy.sqlite");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE tasks (
                    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, title TEXT NOT NULL,
                    prompt TEXT NOT NULL, status TEXT NOT NULL, run_id TEXT, delay_until TEXT,
                    attempt INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
                    auto_approve INTEGER NOT NULL DEFAULT 0,
                    mock INTEGER NOT NULL DEFAULT 0, cron TEXT, error TEXT,
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                );",
            )
            .unwrap();
        }
        let store = SqliteStore::open(&path).unwrap();
        let conn = store.lock();
        let has_mock: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('tasks') WHERE name = 'mock')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!has_mock);
    }

    #[test]
    fn follow_up_task_reservation_is_idempotent_and_recovery_marks_unknown_work_interrupted() {
        let store = SqliteStore::open_in_memory().unwrap();
        let parent = store
            .create_session(CreateSession {
                title: None,
                workspace_path: ".".to_owned(),
                mode: Mode::Agent,
                parent_session_id: None,
            })
            .unwrap();
        let child = store
            .create_session(CreateSession {
                title: None,
                workspace_path: ".".to_owned(),
                mode: Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let now = Utc::now();
        let agent = AgentRecord {
            id: AgentId::generate(),
            parent_session_id: parent.clone(),
            child_session_id: child,
            role: "worker".to_owned(),
            depth: 1,
            status: "completed".to_owned(),
            budget_turns: 6,
            workspace_read_only: true,
            summary: None,
            summary_delivered: false,
            owner_pid: None,
            cancel_requested: false,
            created_at: now,
            updated_at: now,
        };
        store.insert_agent(&agent).unwrap();
        let task = TaskId::generate();
        let run = RunId::generate();
        assert!(matches!(
            store
                .reserve_agent_follow_up(
                    &parent,
                    &agent.id,
                    &task,
                    &run,
                    "stable-key",
                    "input-hash",
                    now,
                    3,
                    8,
                    std::process::id(),
                    true,
                )
                .unwrap(),
            FollowUpReservation::Created(_)
        ));
        let event_count = store.load_events(&parent).unwrap().len();
        assert!(matches!(
            store
                .reserve_agent_follow_up(
                    &parent,
                    &agent.id,
                    &TaskId::generate(),
                    &RunId::generate(),
                    "stable-key",
                    "input-hash",
                    now,
                    3,
                    8,
                    std::process::id(),
                    true,
                )
                .unwrap(),
            FollowUpReservation::Existing(_)
        ));
        assert_eq!(store.load_events(&parent).unwrap().len(), event_count);
        assert!(matches!(
            store
                .reserve_agent_follow_up(
                    &parent,
                    &agent.id,
                    &TaskId::generate(),
                    &RunId::generate(),
                    "stable-key",
                    "different-hash",
                    now,
                    3,
                    8,
                    std::process::id(),
                    true,
                )
                .unwrap(),
            FollowUpReservation::InputConflict
        ));
        assert_eq!(store.recover_agent_follow_up_tasks(Utc::now()).unwrap(), 1);
        let events = store.load_events(&parent).unwrap();
        assert_eq!(events.len(), event_count + 1);
        assert_eq!(
            events.last().unwrap().event_type,
            "agent.follow_up_task_completed"
        );
        assert_eq!(events.last().unwrap().payload["status"], "interrupted");
        assert_eq!(
            store
                .get_agent_follow_up(&parent, "stable-key")
                .unwrap()
                .unwrap()
                .status,
            "interrupted"
        );
    }

    #[test]
    fn child_session_creation_commits_owner_and_event_together() {
        let store = SqliteStore::open_in_memory().unwrap();
        let (user, _) = store.create_user("child-session-owner").unwrap();
        let spec = |parent_session_id| CreateSession {
            title: None,
            workspace_path: ".".to_owned(),
            mode: Mode::Code,
            parent_session_id,
        };
        let parent = store.create_session(spec(None)).unwrap();
        store.set_session_user(&parent, &user.id).unwrap();
        store
            .lock()
            .execute_batch(
                "CREATE TEMP TRIGGER reject_child_event BEFORE INSERT ON events
             WHEN NEW.event_type = 'session.created'
             BEGIN SELECT RAISE(ABORT, 'child event rejected'); END;",
            )
            .unwrap();
        assert!(store.create_session(spec(Some(parent.clone()))).is_err());
        assert_eq!(store.list_sessions().unwrap().len(), 1);
        store
            .lock()
            .execute_batch("DROP TRIGGER reject_child_event")
            .unwrap();
        let child = store.create_session(spec(Some(parent.clone()))).unwrap();
        assert_eq!(
            store.session_user_id(&child).unwrap().as_deref(),
            Some(user.id.as_str())
        );
        assert_eq!(store.session_parent(&child).unwrap(), Some(parent));
        assert_eq!(
            store.load_events(&child).unwrap()[0].event_type,
            "session.created"
        );
    }

    #[test]
    fn file_store_uses_wal_and_full_synchronous_durability() {
        let dir = tempfile::tempdir().unwrap();
        let store = SqliteStore::open(dir.path().join("state.sqlite")).unwrap();
        let connection = store.conn.lock().unwrap();
        let journal_mode: String = connection
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        let synchronous: i64 = connection
            .query_row("PRAGMA synchronous", [], |row| row.get(0))
            .unwrap();
        assert_eq!(journal_mode.to_ascii_lowercase(), "wal");
        assert_eq!(synchronous, 2, "FULL synchronous mode is required");
    }

    #[cfg(unix)]
    #[test]
    fn shared_runtime_store_rejects_symlinked_owner_lock() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("target.lock");
        std::fs::write(&target, "do not lock target").unwrap();
        let lock_path = dir.path().join("daemon.lock");
        symlink(&target, &lock_path).unwrap();
        let result = SqliteStore::open_shared(dir.path().join("state.sqlite"), &lock_path);
        assert!(result.is_err());
        assert_eq!(
            std::fs::read_to_string(target).unwrap(),
            "do not lock target"
        );
    }

    #[cfg(unix)]
    #[test]
    fn shared_runtime_store_blocks_exclusive_daemon_lock_until_drop() {
        use fs4::FileExt;
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("state.sqlite");
        let lock_path = dir.path().join("daemon.lock");
        let store = SqliteStore::open_shared(&db, &lock_path).unwrap();
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&lock_path)
            .unwrap();
        assert!(matches!(
            FileExt::try_lock(&file),
            Err(fs4::TryLockError::WouldBlock)
        ));
        drop(store);
        assert!(FileExt::try_lock(&file).is_ok());
    }

    #[test]
    fn agent_cancel_request_is_persisted_and_terminal_update_is_atomic() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("agents.sqlite");
        let parent_store = SqliteStore::open(&db).unwrap();
        let parent = parent_store
            .create_session(CreateSession {
                title: Some("parent".to_owned()),
                workspace_path: dir.path().display().to_string(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let child = parent_store
            .create_session(CreateSession {
                title: Some("child".to_owned()),
                workspace_path: dir.path().display().to_string(),
                mode: Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let now = Utc::now();
        let record = AgentRecord {
            id: AgentId::generate(),
            parent_session_id: parent.clone(),
            child_session_id: child,
            role: "worker".to_owned(),
            depth: 1,
            status: "running".to_owned(),
            budget_turns: 6,
            workspace_read_only: true,
            summary: None,
            summary_delivered: false,
            owner_pid: Some(std::process::id()),
            cancel_requested: false,
            created_at: now,
            updated_at: now,
        };
        assert!(parent_store.try_insert_running_agent(&record, 1).unwrap());
        let other = SqliteStore::open(&db).unwrap();
        parent_store
            .queue_steer(&record.child_session_id, "session input")
            .unwrap();
        let message_id = other
            .queue_agent_steer(&record.id, "attempt input")
            .unwrap()
            .unwrap();
        assert!(message_id > 0);
        assert!(other.request_agent_cancel(&record.id).unwrap());
        assert_eq!(
            other.queue_agent_steer(&record.id, "too late").unwrap(),
            None
        );
        assert!(parent_store.agent_cancel_requested(&record.id).unwrap());
        assert_eq!(other.list_cancel_requested_agents().unwrap().len(), 1);
        assert!(
            parent_store
                .finish_agent_if_running(&record.id, "cancelled", Some("cancelled"), Utc::now())
                .unwrap()
        );
        assert!(!other.request_agent_cancel(&record.id).unwrap());
        assert!(!parent_store.agent_cancel_requested(&record.id).unwrap());
        assert_eq!(
            other.queue_agent_steer(&record.id, "terminal").unwrap(),
            None
        );
        assert!(
            other
                .resume_agent_if_terminal(&record.id, std::process::id(), Utc::now())
                .unwrap()
        );
        assert_eq!(
            parent_store.take_steers(&record.child_session_id).unwrap(),
            ["session input"]
        );
        assert!(
            other
                .queue_agent_steer(&record.id, "new attempt input")
                .unwrap()
                .unwrap()
                > message_id
        );
        assert_eq!(
            parent_store.take_steers(&record.child_session_id).unwrap(),
            ["new attempt input"]
        );
        assert!(
            !parent_store
                .try_insert_running_agent(
                    &AgentRecord {
                        id: AgentId::generate(),
                        child_session_id: record.child_session_id.clone(),
                        ..record.clone()
                    },
                    0
                )
                .unwrap()
        );
    }

    #[test]
    fn summary_delivery_is_atomic_and_claimed_once_across_connections() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("agents.sqlite");
        let first = SqliteStore::open(&db).unwrap();
        let second = SqliteStore::open(&db).unwrap();
        let create = |parent_session_id| {
            first
                .create_session(CreateSession {
                    title: None,
                    workspace_path: ".".to_owned(),
                    mode: Mode::Code,
                    parent_session_id,
                })
                .unwrap()
        };
        let parent = create(None);
        let now = Utc::now();
        let agent = AgentRecord {
            id: AgentId::generate(),
            parent_session_id: parent.clone(),
            child_session_id: create(Some(parent.clone())),
            role: "research".to_owned(),
            depth: 1,
            status: "completed".to_owned(),
            budget_turns: 6,
            workspace_read_only: true,
            summary: Some("result".to_owned()),
            summary_delivered: false,
            owner_pid: None,
            cancel_requested: false,
            created_at: now,
            updated_at: now,
        };
        first.insert_agent(&agent).unwrap();
        let input = || {
            NewEvent::new(
                parent.clone(),
                KnownPayload::UserInput(UserInput {
                    text: "subagent result".to_owned(),
                    attachments: Vec::new(),
                }),
            )
        };
        first
            .lock()
            .execute_batch(
                "CREATE TEMP TRIGGER reject_input BEFORE INSERT ON events
             WHEN NEW.event_type = 'user.input'
             BEGIN SELECT RAISE(ABORT, 'input rejected'); END;",
            )
            .unwrap();
        assert!(first.deliver_agent_summary(&agent, input()).is_err());
        assert!(!second.get_agent(&agent.id).unwrap().summary_delivered);
        first
            .lock()
            .execute_batch("DROP TRIGGER reject_input")
            .unwrap();

        let replacement_time = now + chrono::Duration::seconds(1);
        first
            .update_agent(&agent.id, "completed", Some("result"), replacement_time)
            .unwrap();
        assert!(
            second
                .deliver_agent_summary(&agent, input())
                .unwrap()
                .is_none()
        );
        let agent = first.get_agent(&agent.id).unwrap();
        let (left, right) = std::thread::scope(|scope| {
            let left = scope.spawn(|| first.deliver_agent_summary(&agent, input()).unwrap());
            let right = second.deliver_agent_summary(&agent, input()).unwrap();
            (left.join().unwrap(), right)
        });
        assert_ne!(left.is_some(), right.is_some());
        assert!(second.get_agent(&agent.id).unwrap().summary_delivered);
        assert_eq!(
            second
                .load_events(&parent)
                .unwrap()
                .into_iter()
                .filter(|event| event.event_type == "user.input")
                .count(),
            1
        );
    }

    #[test]
    fn resume_agent_if_terminal_updates_owner_atomically_and_only_once() {
        let store = SqliteStore::open_in_memory().unwrap();
        let parent = store
            .create_session(CreateSession {
                title: Some("parent".to_owned()),
                workspace_path: ".".to_owned(),
                mode: Mode::Agent,
                parent_session_id: None,
            })
            .unwrap();
        let child = store
            .create_session(CreateSession {
                title: Some("child".to_owned()),
                workspace_path: ".".to_owned(),
                mode: Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let now = Utc::now();
        let id = AgentId::generate();
        store
            .insert_agent(&AgentRecord {
                id: id.clone(),
                parent_session_id: parent,
                child_session_id: child,
                role: "worker".to_owned(),
                depth: 1,
                status: "completed".to_owned(),
                budget_turns: 6,
                workspace_read_only: true,
                summary: Some("old summary".to_owned()),
                summary_delivered: true,
                owner_pid: None,
                cancel_requested: true,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        assert!(
            store
                .resume_agent_if_terminal(&id, 4242, Utc::now())
                .unwrap()
        );
        let running = store.get_agent(&id).unwrap();
        assert_eq!(running.status, "running");
        assert_eq!(running.summary, None);
        assert_eq!(running.owner_pid, Some(4242));
        assert!(!running.cancel_requested);
        assert!(
            !store
                .resume_agent_if_terminal(&id, 4343, Utc::now())
                .unwrap()
        );
        assert_eq!(store.get_agent(&id).unwrap().owner_pid, Some(4242));
    }

    #[test]
    fn concurrent_resume_across_connections_claims_only_once() {
        let dir = tempfile::tempdir().unwrap();
        let database = dir.path().join("state.sqlite");
        let first = Arc::new(SqliteStore::open(&database).unwrap());
        let parent = first
            .create_session(CreateSession {
                title: Some("parent".to_owned()),
                workspace_path: dir.path().display().to_string(),
                mode: Mode::Agent,
                parent_session_id: None,
            })
            .unwrap();
        let child = first
            .create_session(CreateSession {
                title: Some("child".to_owned()),
                workspace_path: dir.path().display().to_string(),
                mode: Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let now = Utc::now();
        let id = AgentId::generate();
        first
            .insert_agent(&AgentRecord {
                id: id.clone(),
                parent_session_id: parent.clone(),
                child_session_id: child,
                role: "worker".to_owned(),
                depth: 1,
                status: "completed".to_owned(),
                budget_turns: 6,
                workspace_read_only: true,
                summary: Some("old summary".to_owned()),
                summary_delivered: true,
                owner_pid: None,
                cancel_requested: true,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let second = Arc::new(SqliteStore::open(&database).unwrap());
        let barrier = Arc::new(std::sync::Barrier::new(3));
        let worker = |store: Arc<SqliteStore>, owner_pid: u32| {
            let barrier = barrier.clone();
            let id = id.clone();
            std::thread::spawn(move || {
                barrier.wait();
                store
                    .resume_agent_if_terminal(&id, owner_pid, Utc::now())
                    .unwrap()
            })
        };
        let left = worker(first.clone(), 4101);
        let right = worker(second.clone(), 4102);
        barrier.wait();
        let outcomes = [left.join().unwrap(), right.join().unwrap()];
        assert_eq!(outcomes.iter().filter(|admitted| **admitted).count(), 1);

        let resumed = first.get_agent(&id).unwrap();
        let winner = match resumed.owner_pid {
            Some(4101) => 4101,
            Some(4102) => 4102,
            owner => panic!("unexpected owner after concurrent resume: {owner:?}"),
        };
        assert_eq!(resumed.status, "running");
        assert_eq!(resumed.owner_pid, Some(winner));
        assert!(!resumed.cancel_requested);
        assert_eq!(
            second
                .load_events(&parent)
                .unwrap()
                .into_iter()
                .filter(|event| event.event_type == "subagent.resumed")
                .count(),
            1
        );
    }

    #[test]
    fn concurrent_cancel_and_completion_commit_one_terminal_result() {
        let dir = tempfile::tempdir().unwrap();
        let database = dir.path().join("state.sqlite");
        let first = Arc::new(SqliteStore::open(&database).unwrap());
        let parent = first
            .create_session(CreateSession {
                title: Some("parent".to_owned()),
                workspace_path: dir.path().display().to_string(),
                mode: Mode::Agent,
                parent_session_id: None,
            })
            .unwrap();
        let child = first
            .create_session(CreateSession {
                title: Some("child".to_owned()),
                workspace_path: dir.path().display().to_string(),
                mode: Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let now = Utc::now();
        let id = AgentId::generate();
        assert!(
            first
                .try_insert_running_agent(
                    &AgentRecord {
                        id: id.clone(),
                        parent_session_id: parent.clone(),
                        child_session_id: child,
                        role: "worker".to_owned(),
                        depth: 1,
                        status: "running".to_owned(),
                        budget_turns: 6,
                        workspace_read_only: true,
                        summary: None,
                        summary_delivered: false,
                        owner_pid: Some(std::process::id()),
                        cancel_requested: false,
                        created_at: now,
                        updated_at: now,
                    },
                    1,
                )
                .unwrap()
        );
        let second = Arc::new(SqliteStore::open(&database).unwrap());
        let barrier = Arc::new(std::sync::Barrier::new(3));
        let cancel = {
            let barrier = barrier.clone();
            let id = id.clone();
            let first = first.clone();
            std::thread::spawn(move || {
                barrier.wait();
                first.request_agent_cancel(&id).unwrap()
            })
        };
        let complete = {
            let barrier = barrier.clone();
            let id = id.clone();
            std::thread::spawn(move || {
                barrier.wait();
                second
                    .finish_agent_with_event(
                        &id,
                        "completed",
                        Some("finished"),
                        KnownPayload::SubagentCompleted(blora_events::SubagentCompleted {
                            agent_id: id.clone(),
                            summary: Some("finished".to_owned()),
                            input_tokens: 0,
                            output_tokens: 0,
                            turns: 0,
                        }),
                        Utc::now(),
                        None,
                    )
                    .unwrap()
            })
        };
        barrier.wait();
        let cancel_recorded = cancel.join().unwrap();
        let completion_recorded = complete.join().unwrap();

        let terminal = first.get_agent(&id).unwrap();
        assert_eq!(terminal.status, "completed");
        assert!(!terminal.cancel_requested);
        assert!(completion_recorded);
        assert!(!first.request_agent_cancel(&id).unwrap());
        assert_eq!(
            first
                .load_events(&parent)
                .unwrap()
                .into_iter()
                .filter(|event| matches!(
                    event.event_type.as_str(),
                    "subagent.completed" | "subagent.failed"
                ))
                .count(),
            1
        );
        let _ = cancel_recorded;
    }

    #[test]
    fn running_agent_admission_enforces_parent_and_global_caps_atomically() {
        let store = SqliteStore::open_in_memory().unwrap();
        let first_parent = store
            .create_session(CreateSession {
                title: Some("first".to_owned()),
                workspace_path: ".".to_owned(),
                mode: Mode::Agent,
                parent_session_id: None,
            })
            .unwrap();
        let second_parent = store
            .create_session(CreateSession {
                title: Some("second".to_owned()),
                workspace_path: ".".to_owned(),
                mode: Mode::Agent,
                parent_session_id: None,
            })
            .unwrap();
        let record = |parent: &SessionId| AgentRecord {
            id: AgentId::generate(),
            parent_session_id: parent.clone(),
            child_session_id: store
                .create_session(CreateSession {
                    title: Some("child".to_owned()),
                    workspace_path: ".".to_owned(),
                    mode: Mode::Code,
                    parent_session_id: Some(parent.clone()),
                })
                .unwrap(),
            role: "worker".to_owned(),
            depth: 1,
            status: "running".to_owned(),
            budget_turns: 6,
            workspace_read_only: true,
            summary: None,
            summary_delivered: false,
            owner_pid: Some(std::process::id()),
            cancel_requested: false,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        };
        assert_eq!(
            store
                .admit_running_agent(&record(&first_parent), 3, 2)
                .unwrap(),
            AgentAdmission::Admitted
        );
        assert_eq!(
            store
                .admit_running_agent(&record(&second_parent), 3, 2)
                .unwrap(),
            AgentAdmission::Admitted
        );
        assert_eq!(
            store
                .admit_running_agent(&record(&second_parent), 3, 2)
                .unwrap(),
            AgentAdmission::GlobalCapacity
        );
        assert_eq!(store.list_running_agents().unwrap().len(), 2);

        let failing = record(&first_parent);
        store
            .lock()
            .execute_batch(
                "CREATE TEMP TRIGGER reject_spawn BEFORE INSERT ON events
             WHEN NEW.event_type = 'subagent.spawned'
             BEGIN SELECT RAISE(ABORT, 'spawn event rejected'); END;",
            )
            .unwrap();
        assert!(store.admit_spawned_agent(&failing, 3, 3, "prompt").is_err());
        assert!(store.get_agent(&failing.id).is_err());
        assert_eq!(store.list_running_agents().unwrap().len(), 2);
        store
            .lock()
            .execute_batch("DROP TRIGGER reject_spawn")
            .unwrap();
        let (admission, event) = store.admit_spawned_agent(&failing, 3, 3, "prompt").unwrap();
        assert_eq!(admission, AgentAdmission::Admitted);
        assert_eq!(event.unwrap().event_type, "subagent.spawned");
    }

    #[test]
    fn writable_agents_share_a_workspace_slot_across_sqlite_connections() {
        let root = tempfile::tempdir().unwrap();
        let db = root.path().join("state.sqlite");
        let first = SqliteStore::open(&db).unwrap();
        let second = SqliteStore::open(&db).unwrap();
        let other = tempfile::tempdir().unwrap();
        let record = |workspace: &std::path::Path, parent: Option<SessionId>| {
            let create = |parent_session_id| {
                first
                    .create_session(CreateSession {
                        title: None,
                        workspace_path: workspace.display().to_string(),
                        mode: Mode::Code,
                        parent_session_id,
                    })
                    .unwrap()
            };
            let parent = parent.unwrap_or_else(|| create(None));
            AgentRecord {
                id: AgentId::generate(),
                parent_session_id: parent.clone(),
                child_session_id: create(Some(parent)),
                role: "code".to_owned(),
                depth: 1,
                status: "running".to_owned(),
                budget_turns: 6,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: Some(std::process::id()),
                cancel_requested: false,
                created_at: Utc::now(),
                updated_at: Utc::now(),
            }
        };
        let a = record(root.path(), None);
        let b = record(&root.path().join("."), None);
        let start = std::sync::Barrier::new(2);
        let (admission_a, admission_b) = std::thread::scope(|scope| {
            let thread = scope.spawn(|| {
                start.wait();
                first.admit_spawned_agent(&a, 3, 10, "a").unwrap().0
            });
            start.wait();
            let admission_b = second.admit_spawned_agent(&b, 3, 10, "b").unwrap().0;
            (thread.join().unwrap(), admission_b)
        });
        let (winner, denied) = if admission_a == AgentAdmission::Admitted {
            assert_eq!(admission_b, AgentAdmission::WorkspaceBusy);
            (&a, &b)
        } else {
            assert_eq!(admission_a, AgentAdmission::WorkspaceBusy);
            assert_eq!(admission_b, AgentAdmission::Admitted);
            (&b, &a)
        };
        assert!(second.get_agent(&denied.id).is_err());
        let mut nested = record(root.path(), Some(winner.child_session_id.clone()));
        nested.depth = 2;
        assert_eq!(
            second.admit_running_agent(&nested, 3, 10).unwrap(),
            AgentAdmission::WorkspaceBusy
        );
        nested.workspace_read_only = true;
        assert_eq!(
            second.admit_running_agent(&nested, 3, 10).unwrap(),
            AgentAdmission::Admitted
        );
        assert_eq!(
            second
                .admit_running_agent(&record(other.path(), None), 3, 10)
                .unwrap(),
            AgentAdmission::Admitted
        );

        let mut terminal = denied.clone();
        terminal.status = "completed".to_owned();
        first.insert_agent(&terminal).unwrap();
        let resume = || {
            second
                .admit_resumed_agent_if_terminal(
                    &terminal.id,
                    3,
                    10,
                    std::process::id(),
                    Utc::now(),
                    false,
                    None,
                )
                .unwrap()
        };
        assert_eq!(resume(), AgentAdmission::WorkspaceBusy);
        assert_eq!(second.get_agent(&terminal.id).unwrap().status, "completed");
        first
            .update_agent(&winner.id, "completed", None, Utc::now())
            .unwrap();
        second
            .lock()
            .execute_batch(
                "CREATE TEMP TRIGGER reject_resume BEFORE INSERT ON events
             WHEN NEW.event_type = 'subagent.resumed'
             BEGIN SELECT RAISE(ABORT, 'resume event rejected'); END;",
            )
            .unwrap();
        assert!(
            second
                .admit_resumed_agent_if_terminal(
                    &terminal.id,
                    3,
                    10,
                    std::process::id(),
                    Utc::now(),
                    false,
                    None,
                )
                .is_err()
        );
        assert_eq!(second.get_agent(&terminal.id).unwrap().status, "completed");
        second
            .lock()
            .execute_batch("DROP TRIGGER reject_resume")
            .unwrap();
        assert_eq!(resume(), AgentAdmission::Admitted);

        let finish = || {
            second.finish_agent_with_event(
                &terminal.id,
                "failed",
                Some("failure"),
                KnownPayload::SubagentFailed(blora_events::SubagentFailed {
                    agent_id: terminal.id.clone(),
                    error: "failure".to_owned(),
                    status: Some("failed".to_owned()),
                }),
                Utc::now(),
                None,
            )
        };
        second
            .lock()
            .execute_batch(
                "CREATE TEMP TRIGGER reject_finish BEFORE INSERT ON events
             WHEN NEW.event_type = 'subagent.failed'
             BEGIN SELECT RAISE(ABORT, 'finish event rejected'); END;",
            )
            .unwrap();
        assert!(finish().is_err());
        assert_eq!(first.get_agent(&terminal.id).unwrap().status, "running");
        second
            .lock()
            .execute_batch("DROP TRIGGER reject_finish")
            .unwrap();
        assert!(finish().unwrap());
        assert!(!finish().unwrap());
        let events = first.load_events(&terminal.parent_session_id).unwrap();
        assert_eq!(
            events
                .iter()
                .filter(|event| event.event_type == "subagent.resumed")
                .count(),
            1
        );
        assert_eq!(
            events
                .iter()
                .filter(|event| event.event_type == "subagent.failed")
                .count(),
            1
        );
    }

    #[test]
    fn migrates_v21_running_agents_as_writable() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.sqlite");
        let parent = SessionId::generate();
        let agent = AgentId::generate();
        let child = SessionId::generate();
        {
            let conn = Connection::open(&path).unwrap();
            let schema = include_str!("schema.sql")
                .replace("    workspace_read_only INTEGER NOT NULL DEFAULT 0,\n", "");
            conn.execute_batch(&schema).unwrap();
            let stamp = Utc::now().to_rfc3339();
            conn.execute("INSERT INTO schema_migrations VALUES (21, ?1)", [&stamp])
                .unwrap();
            conn.execute(
                "INSERT INTO sessions (id, workspace_path, mode, status, created_at, updated_at)
                 VALUES (?1, '.', 'code', 'active', ?2, ?2)",
                params![parent.as_str(), stamp],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO agents (id, parent_session_id, child_session_id, role, depth, status,
                    budget_turns, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'code', 1, 'running', 8, ?4, ?4)",
                params![agent.as_str(), parent.as_str(), child.as_str(), stamp],
            )
            .unwrap();
        }
        let store = SqliteStore::open(&path).unwrap();
        let mut writer = store.get_agent(&agent).unwrap();
        assert!(!writer.workspace_read_only);
        writer.id = AgentId::generate();
        assert_eq!(
            store.admit_running_agent(&writer, 3, 8).unwrap(),
            AgentAdmission::WorkspaceBusy
        );
    }

    #[test]
    fn resumed_agent_admission_cannot_bypass_capacity() {
        let store = SqliteStore::open_in_memory().unwrap();
        let parent = store
            .create_session(CreateSession {
                title: Some("parent".to_owned()),
                workspace_path: ".".to_owned(),
                mode: Mode::Agent,
                parent_session_id: None,
            })
            .unwrap();
        let terminal = AgentRecord {
            id: AgentId::generate(),
            parent_session_id: parent.clone(),
            child_session_id: store
                .create_session(CreateSession {
                    title: Some("terminal child".to_owned()),
                    workspace_path: ".".to_owned(),
                    mode: Mode::Code,
                    parent_session_id: Some(parent.clone()),
                })
                .unwrap(),
            role: "worker".to_owned(),
            depth: 1,
            status: "completed".to_owned(),
            budget_turns: 6,
            workspace_read_only: true,
            summary: Some("done".to_owned()),
            summary_delivered: true,
            owner_pid: None,
            cancel_requested: false,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        };
        store.insert_agent(&terminal).unwrap();
        let running = AgentRecord {
            id: AgentId::generate(),
            child_session_id: store
                .create_session(CreateSession {
                    title: Some("running child".to_owned()),
                    workspace_path: ".".to_owned(),
                    mode: Mode::Code,
                    parent_session_id: Some(parent.clone()),
                })
                .unwrap(),
            ..terminal.clone()
        };
        assert_eq!(
            store.admit_running_agent(&running, 3, 1).unwrap(),
            AgentAdmission::Admitted
        );
        assert_eq!(
            store
                .admit_resumed_agent_if_terminal(
                    &terminal.id,
                    3,
                    1,
                    std::process::id(),
                    Utc::now(),
                    true,
                    None,
                )
                .unwrap(),
            AgentAdmission::GlobalCapacity
        );
        assert_eq!(store.get_agent(&terminal.id).unwrap().status, "completed");
    }

    #[test]
    fn session_list_uses_latest_title_event_even_with_stale_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.sqlite");
        let id = {
            let store = SqliteStore::open(&path).unwrap();
            let id = store
                .create_session(CreateSession {
                    title: Some("tui".to_owned()),
                    workspace_path: "/tmp/ws".to_owned(),
                    mode: Mode::Code,
                    parent_session_id: None,
                })
                .unwrap();
            for title in ["自动标题", "手动标题"] {
                store
                    .append(NewEvent::new(
                        id.clone(),
                        KnownPayload::SessionTitleChanged(blora_events::SessionTitleChanged {
                            title: title.to_owned(),
                            generated: title == "自动标题",
                        }),
                    ))
                    .unwrap();
            }
            let saved: String = store
                .lock()
                .query_row(
                    "SELECT title FROM sessions WHERE id = ?1",
                    params![id.as_str()],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(saved, "手动标题");
            // Simulate metadata left stale by an older build.
            store
                .lock()
                .execute(
                    "UPDATE sessions SET title = 'tui' WHERE id = ?1",
                    params![id.as_str()],
                )
                .unwrap();
            id
        };
        let store = SqliteStore::open(&path).unwrap();
        let summary = store.list_sessions().unwrap().remove(0);
        assert_eq!(summary.title.as_deref(), Some("手动标题"));
        assert_eq!(summary.latest_run_status, None);
        assert_eq!(
            store
                .load_projection(&id)
                .unwrap()
                .session
                .unwrap()
                .title
                .as_deref(),
            Some("手动标题")
        );
    }

    #[test]
    fn session_summaries_include_latest_run_and_interrupted_ledger_status() {
        use blora_events::{RunCreated, RunStarted};
        use blora_types::{RunId, TurnId, Visibility};

        let store = SqliteStore::open_in_memory().unwrap();
        let session_id = store
            .create_session(CreateSession {
                title: Some("run-status".to_owned()),
                workspace_path: "/tmp/run-status".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let run_id = RunId::generate();
        store
            .append(
                NewEvent::new(
                    session_id.clone(),
                    KnownPayload::RunCreated(RunCreated {
                        mode: Mode::Code,
                        model: None,
                        permission_mode: None,
                    }),
                )
                .with_run(run_id.clone())
                .with_turn(TurnId::generate()),
            )
            .unwrap();
        let last_sequence = store.last_sequence(&session_id).unwrap();
        store
            .append(
                NewEvent::new(
                    session_id.clone(),
                    KnownPayload::RunStarted(RunStarted { model: None }),
                )
                .with_run(run_id.clone())
                .with_turn(TurnId::generate())
                .with_visibility(Visibility::User),
            )
            .unwrap();
        assert_eq!(last_sequence + 1, store.last_sequence(&session_id).unwrap());
        assert_eq!(
            store.list_sessions().unwrap()[0]
                .latest_run_status
                .as_deref(),
            Some("running")
        );
        store
            .append(
                NewEvent::new(
                    session_id.clone(),
                    KnownPayload::InputRequested(blora_events::InputRequested {
                        request_id: "ask-run-status".to_owned(),
                        question: "Continue?".to_owned(),
                        options: Vec::new(),
                        call_id: None,
                        questions: Vec::new(),
                    }),
                )
                .with_run(run_id.clone())
                .with_turn(TurnId::generate()),
            )
            .unwrap();
        assert_eq!(
            store.list_sessions().unwrap()[0]
                .latest_run_status
                .as_deref(),
            Some("waiting_input")
        );
        let approval_id = blora_types::ApprovalId::generate();
        store
            .append(
                NewEvent::new(
                    session_id.clone(),
                    KnownPayload::ApprovalRequested(blora_events::ApprovalRequested {
                        approval_id: approval_id.clone(),
                        capability: "file.write".to_owned(),
                        summary: "write a file".to_owned(),
                        policy_version: 1,
                    }),
                )
                .with_run(run_id.clone())
                .with_turn(TurnId::generate()),
            )
            .unwrap();
        assert_eq!(
            store.list_sessions().unwrap()[0]
                .latest_run_status
                .as_deref(),
            Some("waiting_approval")
        );
        store
            .append(
                NewEvent::new(
                    session_id.clone(),
                    KnownPayload::ApprovalResolved(blora_events::ApprovalResolved {
                        approval_id,
                        decision: "allow".to_owned(),
                    }),
                )
                .with_run(run_id.clone())
                .with_turn(TurnId::generate()),
            )
            .unwrap();
        assert_eq!(
            store.list_sessions().unwrap()[0]
                .latest_run_status
                .as_deref(),
            Some("waiting_input")
        );
        store
            .append(
                NewEvent::new(
                    session_id.clone(),
                    KnownPayload::InputProvided(blora_events::InputProvided {
                        request_id: "ask-run-status".to_owned(),
                        answer: Some("yes".to_owned()),
                    }),
                )
                .with_run(run_id.clone())
                .with_turn(TurnId::generate()),
            )
            .unwrap();
        assert_eq!(
            store.list_sessions().unwrap()[0]
                .latest_run_status
                .as_deref(),
            Some("running")
        );
        store
            .reserve_run_request(&session_id, "unassociated-interrupted", "hash")
            .unwrap();
        store
            .finish_run_request(&session_id, "unassociated-interrupted", None, "interrupted")
            .unwrap();
        assert_eq!(
            store.list_sessions().unwrap()[0]
                .latest_run_status
                .as_deref(),
            Some("interrupted")
        );
    }

    #[test]
    fn opens_local_v14_database_without_losing_run_requests() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.sqlite");
        let id = SessionId::generate();
        {
            let conn = Connection::open(&path).unwrap();
            // Local v14 had the ledger, but not the remote permission column.
            conn.execute_batch(
                "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
                 INSERT INTO schema_migrations VALUES (14, '2026-01-01T00:00:00+00:00');
                 CREATE TABLE sessions (
                    id TEXT PRIMARY KEY, title TEXT, workspace_path TEXT NOT NULL,
                    mode TEXT NOT NULL, status TEXT NOT NULL, parent_session_id TEXT,
                    user_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                 );
                 CREATE TABLE run_requests (
                    session_id TEXT NOT NULL REFERENCES sessions(id), request_id TEXT NOT NULL,
                    prompt_hash TEXT NOT NULL, run_id TEXT, status TEXT NOT NULL,
                    accepted_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                    PRIMARY KEY (session_id, request_id)
                 );",
            )
            .unwrap();
            let stamp = "2026-01-01T00:00:00+00:00";
            conn.execute(
                "INSERT INTO sessions VALUES (?1, NULL, '/v14/workspace', 'code', 'active', NULL, NULL, ?2, ?2)",
                params![id.as_str(), stamp],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO run_requests VALUES (?1, 'old-request', 'hash', NULL, 'running', ?2, ?2)",
                params![id.as_str(), stamp],
            )
            .unwrap();
        }

        let store = SqliteStore::open(&path).unwrap();
        let conn = store.lock();
        let (v14_stamp, latest_version) = conn
            .query_row(
                "SELECT applied_at, (SELECT MAX(version) FROM schema_migrations)
                 FROM schema_migrations WHERE version = 14",
                [],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, u32>(1)?)),
            )
            .unwrap();
        assert_eq!(v14_stamp, "2026-01-01T00:00:00+00:00");
        assert_eq!(latest_version, SqliteStore::STORE_VERSION);
        let permission: Option<String> = conn
            .query_row("SELECT permission_mode FROM sessions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(permission, None);
        drop(conn);

        assert_eq!(store.session_workspace_path(&id).unwrap(), "/v14/workspace");
        assert!(
            !store
                .reserve_run_request(&id, "old-request", "hash")
                .unwrap()
        );
        assert_eq!(store.recover_interrupted_run_requests().unwrap(), 1);
        assert_eq!(
            store.list_run_requests(&id).unwrap()[0].status,
            "interrupted"
        );
    }

    #[test]
    fn creates_tui_text_preferences_for_legacy_database_and_reopens_idempotently() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy-preferences.sqlite");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
                 CREATE TABLE sessions (
                    id TEXT PRIMARY KEY, title TEXT, workspace_path TEXT NOT NULL,
                    mode TEXT NOT NULL, status TEXT NOT NULL, parent_session_id TEXT,
                    user_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                 );",
            )
            .unwrap();
        }
        for _ in 0..2 {
            let store = SqliteStore::open(&path).unwrap();
            store.set_tui_permission_mode("auto").unwrap();
            assert_eq!(
                store.tui_permission_mode().unwrap().as_deref(),
                Some("auto")
            );
        }
    }

    #[test]
    fn migrates_legacy_auto_session_permissions_to_bypass() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy.sqlite");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
                 INSERT INTO schema_migrations VALUES (25, 'legacy');
                 CREATE TABLE sessions (
                    id TEXT PRIMARY KEY, title TEXT, workspace_path TEXT NOT NULL,
                    mode TEXT NOT NULL, status TEXT NOT NULL, parent_session_id TEXT,
                    user_id TEXT, permission_mode TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                 );
                 CREATE TABLE session_settings (
                    session_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at TEXT NOT NULL,
                    PRIMARY KEY (session_id, key)
                 );
                 INSERT INTO sessions VALUES ('legacy-session', NULL, '/legacy', 'code', 'active', NULL, NULL, 'auto', 'now', 'now');
                 INSERT INTO session_settings VALUES ('legacy-session', 'permission_mode', 'auto', 'now');
                 INSERT INTO session_settings VALUES ('legacy-session', 'permission.before_plan', 'auto', 'now');",
            )
            .unwrap();
        }

        let migrated = SqliteStore::open(&path).unwrap();
        let conn = migrated.lock();
        let session_mode: String = conn
            .query_row(
                "SELECT permission_mode FROM sessions WHERE id='legacy-session'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(session_mode, "bypassPermissions");
        for key in ["permission_mode", "permission.before_plan"] {
            let value: String = conn
                .query_row(
                    "SELECT value FROM session_settings WHERE session_id='legacy-session' AND key=?1",
                    [key],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(
                value,
                if key == "permission_mode" {
                    "bypassPermissions"
                } else {
                    "default"
                }
            );
        }
        drop(conn);
        drop(migrated);

        let reopened = SqliteStore::open(&path).unwrap();
        let conn = reopened.lock();
        let session_mode: String = conn
            .query_row(
                "SELECT permission_mode FROM sessions WHERE id='legacy-session'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(session_mode, "bypassPermissions");
    }

    #[test]
    fn recovery_reconciles_only_terminal_events_linked_to_the_request() {
        let dir = tempfile::tempdir().unwrap();
        let database = dir.path().join("state.sqlite");
        let store = SqliteStore::open(&database).unwrap();
        let session = store
            .create_session(CreateSession {
                title: None,
                workspace_path: dir.path().display().to_string(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        for (key, payload) in [
            ("succeeded", KnownPayload::RunCompleted(Default::default())),
            (
                "failed",
                KnownPayload::RunFailed(blora_events::RunFailed {
                    error: "test".into(),
                }),
            ),
            ("cancelled", KnownPayload::RunCancelled(Default::default())),
        ] {
            let run = RunId::generate();
            store.reserve_run_request(&session, key, "hash").unwrap();
            store
                .finish_run_request(&session, key, Some(run.as_str()), "running")
                .unwrap();
            store
                .append(NewEvent::new(session.clone(), payload).with_run(run))
                .unwrap();
        }
        store
            .reserve_run_request(&session, "unlinked", "hash")
            .unwrap();
        drop(store);

        let reopened = SqliteStore::open(&database).unwrap();
        assert_eq!(reopened.recover_interrupted_run_requests().unwrap(), 4);
        for request in reopened.list_run_requests(&session).unwrap() {
            if request.request_id == "unlinked" {
                assert_eq!(request.status, "interrupted");
                assert!(request.run_id.is_none());
            } else {
                assert_eq!(request.status, request.request_id);
                assert!(request.run_id.is_some());
            }
        }
        assert_eq!(reopened.recover_interrupted_run_requests().unwrap(), 0);
    }

    #[test]
    fn run_request_ledger_survives_restart_and_marks_running_interrupted() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.sqlite");
        let session_id = {
            let store = SqliteStore::open(&path).unwrap();
            let session_id = store
                .create_session(CreateSession {
                    title: Some("ledger".to_owned()),
                    workspace_path: dir.path().display().to_string(),
                    mode: Mode::Code,
                    parent_session_id: None,
                })
                .unwrap();
            assert!(
                store
                    .reserve_run_request(&session_id, "request-a", "hash-a")
                    .unwrap()
            );
            assert!(
                !store
                    .reserve_run_request(&session_id, "request-a", "hash-a")
                    .unwrap()
            );
            store
                .finish_run_request(&session_id, "request-a", Some("run_test"), "succeeded")
                .unwrap();
            assert!(
                store
                    .reserve_run_request(&session_id, "request-b", "hash-b")
                    .unwrap()
            );
            session_id
        };
        let reopened = SqliteStore::open(&path).unwrap();
        assert_eq!(reopened.recover_interrupted_run_requests().unwrap(), 1);
        let completed = reopened
            .get_run_request(&session_id, "request-a")
            .unwrap()
            .unwrap();
        assert_eq!(completed.status, "succeeded");
        assert_eq!(completed.run_id.as_deref(), Some("run_test"));
        reopened
            .lock()
            .execute(
                "UPDATE run_requests SET updated_at = ?1 WHERE session_id = ?2 AND request_id = ?3",
                params![
                    (Utc::now() - chrono::Duration::hours(25)).to_rfc3339(),
                    session_id.as_str(),
                    "request-a"
                ],
            )
            .unwrap();
        assert!(
            reopened
                .reserve_run_request(&session_id, "request-a", "hash-a")
                .unwrap()
        );
        assert_eq!(
            reopened
                .get_run_request(&session_id, "request-b")
                .unwrap()
                .unwrap()
                .status,
            "interrupted"
        );
    }

    #[test]
    fn persist_reopen_and_rebuild() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.sqlite");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = SqliteStore::open(&path).unwrap();
            let mode = std::fs::metadata(dir.path()).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700);
        }
        let session_id = {
            let store = SqliteStore::open(&path).unwrap();
            let session_id = store
                .create_session(CreateSession {
                    title: Some("one".to_owned()),
                    workspace_path: "/tmp/ws".to_owned(),
                    mode: Mode::Code,
                    parent_session_id: None,
                })
                .unwrap();
            store
                .append(NewEvent::new(
                    session_id.clone(),
                    KnownPayload::UserInput(UserInput {
                        text: "hello".to_owned(),
                        ..Default::default()
                    }),
                ))
                .unwrap();
            session_id
        };

        let reopened = SqliteStore::open(&path).unwrap();
        let projection = reopened.load_projection(&session_id).unwrap();
        assert_eq!(projection.last_sequence, 2);
        assert!(matches!(
            projection.transcript[0],
            TranscriptItem::User { .. }
        ));
    }

    #[test]
    fn events_are_append_only() {
        let store = SqliteStore::open_in_memory().unwrap();
        store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp/ws".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let conn = store.lock();
        let err = conn
            .execute("UPDATE events SET event_type = 'x' WHERE sequence = 1", [])
            .unwrap_err();
        assert!(err.to_string().contains("append-only"));
    }

    #[test]
    fn artifact_crud_and_soft_delete() {
        let store = SqliteStore::open_in_memory().unwrap();
        let session = store
            .create_session(CreateSession {
                title: Some("artifacts".to_owned()),
                workspace_path: "/tmp/ws".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let id = ArtifactId::generate();
        let now = Utc::now();
        store
            .insert_artifact_record(&ArtifactRecord {
                id: id.clone(),
                session_id: session.clone(),
                kind: "markdown".to_owned(),
                path: Some(".blora/artifacts/s/a.md".to_owned()),
                content: Some("# A".to_owned()),
                title: Some("A".to_owned()),
                mime: Some("text/markdown".to_owned()),
                size: Some(3),
                sha256: None,
                updated_at: now,
                deleted_at: None,
                version: 1,
                metadata: None,
                created_at: now,
            })
            .unwrap();
        let record = store.get_artifact(&id).unwrap().unwrap();
        assert_eq!(record.title.as_deref(), Some("A"));
        assert!(
            store
                .update_artifact(&id, Some("B"), Some("# B"), None, None, Some(3), None, None)
                .unwrap()
        );
        let record = store.get_artifact(&id).unwrap().unwrap();
        assert_eq!(record.version, 2);
        assert_eq!(record.content.as_deref(), Some("# B"));
        assert!(store.delete_artifact(&id).unwrap());
        assert!(
            store
                .get_artifact(&id)
                .unwrap()
                .unwrap()
                .deleted_at
                .is_some()
        );
        assert!(store.list_artifacts(Some(&session)).unwrap().is_empty());
    }
}
