use super::*;
use crate::{AgentAdmission, AgentCancelRequest, AgentFollowUpTask, FollowUpReservation};
use std::path::Path;

fn workspace_has_writer(conn: &Connection, parent: &str) -> Result<bool> {
    let workspace: String = conn
        .query_row(
            "SELECT workspace_path FROM sessions WHERE id = ?1",
            [parent],
            |row| row.get(0),
        )
        .map_err(BloraError::storage)?;
    let canonical = Path::new(&workspace).canonicalize().ok();
    let mut stmt = conn
        .prepare(
            "SELECT DISTINCT sessions.workspace_path FROM agents
             JOIN sessions ON sessions.id = agents.parent_session_id
             WHERE agents.status = 'running' AND agents.workspace_read_only = 0",
        )
        .map_err(BloraError::storage)?;
    let paths = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(BloraError::storage)?;
    for path in paths {
        let path = path.map_err(BloraError::storage)?;
        if path == workspace
            || canonical.as_ref().is_some_and(|workspace| {
                Path::new(&path)
                    .canonicalize()
                    .is_ok_and(|path| path == *workspace)
            })
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn read_follow_up(
    conn: &Connection,
    owner: &SessionId,
    key: &str,
) -> Result<Option<AgentFollowUpTask>> {
    let row = conn.query_row(
        "SELECT id,agent_id,child_session_id,run_id,input_hash,status,error,created_at,updated_at FROM agent_follow_up_tasks WHERE owner_session_id=?1 AND request_key=?2",
        params![owner.as_str(), key],
        |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,String>(4)?,r.get::<_,String>(5)?,r.get::<_,Option<String>>(6)?,r.get::<_,String>(7)?,r.get::<_,String>(8)?)),
    ).optional().map_err(BloraError::storage)?;
    row.map(
        |(id, agent, child, run, input_hash, status, error, created, updated)| {
            Ok(AgentFollowUpTask {
                id: TaskId::parse(id)?,
                owner_session_id: owner.clone(),
                agent_id: AgentId::parse(agent)?,
                child_session_id: SessionId::parse(child)?,
                run_id: RunId::parse(run)?,
                request_key: key.to_owned(),
                input_hash,
                status,
                error,
                created_at: DateTime::parse_from_rfc3339(&created)
                    .map_err(BloraError::storage)?
                    .with_timezone(&Utc),
                updated_at: DateTime::parse_from_rfc3339(&updated)
                    .map_err(BloraError::storage)?
                    .with_timezone(&Utc),
            })
        },
    )
    .transpose()
}

impl SqliteStore {
    pub fn reserve_agent_follow_up(
        &self,
        owner_session: &SessionId,
        agent_id: &AgentId,
        task_id: &TaskId,
        run_id: &RunId,
        request_key: &str,
        input_hash: &str,
        now: DateTime<Utc>,
        parent_max: u32,
        global_max: u32,
        owner_pid: u32,
        workspace_read_only: bool,
    ) -> Result<FollowUpReservation> {
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        if let Some(existing) = read_follow_up(&tx, owner_session, request_key)? {
            let result = if existing.input_hash == input_hash {
                FollowUpReservation::Existing(existing)
            } else {
                FollowUpReservation::InputConflict
            };
            tx.commit().map_err(BloraError::storage)?;
            return Ok(result);
        }
        let agent: Option<(String, String, String, bool, String)> = tx.query_row(
            "SELECT parent_session_id, child_session_id, status, workspace_read_only, updated_at FROM agents WHERE id=?1",
            [agent_id.as_str()], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)),
        ).optional().map_err(BloraError::storage)?;
        let Some((parent, child, status, previous_read_only, updated_at)) = agent else {
            return Err(BloraError::AgentNotFound(agent_id.to_string()));
        };
        if parent != owner_session.as_str()
            || status == "running"
            || (previous_read_only && !workspace_read_only)
        {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(FollowUpReservation::AgentNotTerminal);
        }
        let running: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM agents WHERE parent_session_id=?1 AND status='running'",
                [parent.as_str()],
                |r| r.get(0),
            )
            .map_err(BloraError::storage)?;
        if running >= i64::from(parent_max) {
            return Err(BloraError::AgentCapacity(
                "parent agent capacity exhausted".into(),
            ));
        }
        let running: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM agents WHERE status='running'",
                [],
                |r| r.get(0),
            )
            .map_err(BloraError::storage)?;
        if running >= i64::from(global_max) {
            return Err(BloraError::AgentCapacity(
                "global agent capacity exhausted".into(),
            ));
        }
        if !workspace_read_only && workspace_has_writer(&tx, &parent)? {
            return Err(BloraError::AgentCapacity(
                "workspace already has a running writer".into(),
            ));
        }
        let stamp = now.to_rfc3339();
        let changed = tx.execute("UPDATE agents SET status='running',summary=NULL,owner_pid=?1,cancel_requested=0,summary_delivered=0,updated_at=?2,workspace_read_only=?3 WHERE id=?4 AND status!='running' AND updated_at=?5", params![i64::from(owner_pid), stamp, workspace_read_only, agent_id.as_str(), updated_at]).map_err(BloraError::storage)?;
        if changed == 0 {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(FollowUpReservation::AgentNotTerminal);
        }
        discard_agent_steers(&tx, agent_id)?;
        let task = AgentFollowUpTask {
            id: task_id.clone(),
            owner_session_id: owner_session.clone(),
            agent_id: agent_id.clone(),
            child_session_id: SessionId::parse(child.clone())?,
            run_id: run_id.clone(),
            request_key: request_key.to_owned(),
            input_hash: input_hash.to_owned(),
            status: "running".into(),
            error: None,
            created_at: now,
            updated_at: now,
        };
        tx.execute("INSERT INTO agent_follow_up_tasks (id,owner_session_id,agent_id,child_session_id,run_id,request_key,input_hash,status,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,'running',?8,?8)", params![task.id.as_str(), owner_session.as_str(), agent_id.as_str(), task.child_session_id.as_str(), run_id.as_str(), request_key, input_hash, stamp]).map_err(BloraError::storage)?;
        self.append_agent_event(
            &tx,
            owner_session.as_str(),
            KnownPayload::AgentFollowUpTaskCreated(blora_events::AgentFollowUpTaskCreated {
                task_id: task_id.clone(),
                agent_id: agent_id.clone(),
                child_session_id: task.child_session_id.clone(),
                child_run_id: run_id.clone(),
                request_key: request_key.to_owned(),
                input_hash: input_hash.to_owned(),
            }),
        )?;
        self.append_agent_event(
            &tx,
            owner_session.as_str(),
            KnownPayload::SubagentResumed(blora_events::SubagentResumed {
                agent_id: agent_id.clone(),
                child_run_id: Some(run_id.clone()),
            }),
        )?;
        tx.commit().map_err(BloraError::storage)?;
        Ok(FollowUpReservation::Created(task))
    }

    pub fn get_agent_follow_up(
        &self,
        owner_session: &SessionId,
        request_key: &str,
    ) -> Result<Option<AgentFollowUpTask>> {
        read_follow_up(&*self.lock(), owner_session, request_key)
    }

    pub fn update_agent_follow_up(
        &self,
        task_id: &TaskId,
        status: &str,
        error: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<()> {
        if !matches!(status, "completed" | "failed" | "cancelled" | "interrupted") {
            return Err(BloraError::storage(
                "invalid follow-up task terminal status",
            ));
        }
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let task: Option<(String, String, String, String, String)> = tx
            .query_row(
                "SELECT owner_session_id,agent_id,child_session_id,run_id,status FROM agent_follow_up_tasks WHERE id=?1",
                [task_id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
            )
            .optional()
            .map_err(BloraError::storage)?;
        let Some((owner, agent, child, run, previous_status)) = task else {
            return Err(BloraError::storage("follow-up task not found"));
        };
        if previous_status != "running" {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(());
        }
        tx.execute(
            "UPDATE agent_follow_up_tasks SET status=?1,error=?2,updated_at=?3 WHERE id=?4 AND status='running'",
            params![status, error, now.to_rfc3339(), task_id.as_str()],
        )
        .map_err(BloraError::storage)?;
        self.append_agent_event(
            &tx,
            &owner,
            KnownPayload::AgentFollowUpTaskCompleted(blora_events::AgentFollowUpTaskCompleted {
                task_id: task_id.clone(),
                agent_id: AgentId::parse(&agent)?,
                child_session_id: SessionId::parse(&child)?,
                child_run_id: RunId::parse(&run)?,
                status: status.to_owned(),
                error: error.map(str::to_owned),
            }),
        )?;
        tx.commit().map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn recover_agent_follow_up_tasks(&self, now: DateTime<Utc>) -> Result<usize> {
        let tasks: Vec<(TaskId, Option<String>)> = {
            let conn = self.lock();
            let mut statement = conn
                .prepare(
                    "SELECT task.id,(SELECT CASE event_type WHEN 'run.completed' THEN 'completed' WHEN 'run.failed' THEN 'failed' WHEN 'run.cancelled' THEN 'cancelled' END FROM events WHERE session_id=task.child_session_id AND run_id=task.run_id AND event_type IN ('run.completed','run.failed','run.cancelled') ORDER BY sequence DESC LIMIT 1) FROM agent_follow_up_tasks task WHERE task.status='running'",
                )
                .map_err(BloraError::storage)?;
            statement
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
                })
                .map_err(BloraError::storage)?
                .map(|row| {
                    let (task, status) = row.map_err(BloraError::storage)?;
                    Ok((TaskId::parse(&task)?, status))
                })
                .collect::<Result<Vec<_>>>()?
        };
        let mut recovered = 0;
        for (task_id, status) in tasks {
            let status = status.as_deref().unwrap_or("interrupted");
            self.update_agent_follow_up(&task_id, status, None, now)?;
            recovered += 1;
        }
        Ok(recovered)
    }

    pub fn queue_agent_steer(&self, id: &AgentId, message: &str) -> Result<Option<i64>> {
        let conn = self.lock();
        conn.query_row(
            "INSERT INTO steers (session_id, message, created_at, agent_id)
             SELECT child_session_id, ?2, ?3, id FROM agents
             WHERE id = ?1 AND status = 'running' AND cancel_requested = 0
             RETURNING id",
            params![id.as_str(), message, Utc::now().to_rfc3339()],
            |row| row.get(0),
        )
        .optional()
        .map_err(BloraError::storage)
    }

    pub fn insert_agent(&self, record: &AgentRecord) -> Result<()> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO agents (
                id, parent_session_id, child_session_id, role, depth, status,
                budget_turns, summary, summary_delivered, owner_pid, cancel_requested, created_at, updated_at, workspace_read_only
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                record.id.as_str(),
                record.parent_session_id.as_str(),
                record.child_session_id.as_str(),
                record.role,
                record.depth as i64,
                record.status,
                record.budget_turns as i64,
                record.summary,
                i64::from(record.summary_delivered),
                record.owner_pid.map(i64::from),
                i64::from(record.cancel_requested),
                record.created_at.to_rfc3339(),
                record.updated_at.to_rfc3339(),
                record.workspace_read_only,
            ],
        )
        .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn try_insert_running_agent(&self, record: &AgentRecord, max: u32) -> Result<bool> {
        Ok(self
            .admit_running_agent(record, max, u32::MAX)?
            .is_admitted())
    }

    /// Atomically enforce both the parent-local and store-global running caps.
    pub fn admit_running_agent(
        &self,
        record: &AgentRecord,
        parent_max: u32,
        global_max: u32,
    ) -> Result<AgentAdmission> {
        self.admit_agent(record, parent_max, global_max, None)
            .map(|(admission, _)| admission)
    }

    pub fn admit_spawned_agent(
        &self,
        record: &AgentRecord,
        parent_max: u32,
        global_max: u32,
        prompt: &str,
    ) -> Result<(AgentAdmission, Option<EventEnvelope>)> {
        self.admit_agent(record, parent_max, global_max, Some(prompt))
    }

    fn admit_agent(
        &self,
        record: &AgentRecord,
        parent_max: u32,
        global_max: u32,
        prompt: Option<&str>,
    ) -> Result<(AgentAdmission, Option<EventEnvelope>)> {
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let parent_count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM agents WHERE parent_session_id = ?1 AND status = 'running'",
                params![record.parent_session_id.as_str()],
                |row| row.get(0),
            )
            .map_err(BloraError::storage)?;
        if parent_count >= i64::from(parent_max) {
            tx.commit().map_err(BloraError::storage)?;
            return Ok((AgentAdmission::ParentCapacity, None));
        }
        let global_count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM agents WHERE status = 'running'",
                [],
                |row| row.get(0),
            )
            .map_err(BloraError::storage)?;
        if global_count >= i64::from(global_max) {
            tx.commit().map_err(BloraError::storage)?;
            return Ok((AgentAdmission::GlobalCapacity, None));
        }
        if !record.workspace_read_only
            && workspace_has_writer(&tx, record.parent_session_id.as_str())?
        {
            return Ok((AgentAdmission::WorkspaceBusy, None));
        }
        tx.execute(
            "INSERT INTO agents (id,parent_session_id,child_session_id,role,depth,status,budget_turns,summary,summary_delivered,owner_pid,cancel_requested,created_at,updated_at,workspace_read_only)
             VALUES (?1,?2,?3,?4,?5,'running',?6,?7,?8,?9,?10,?11,?12,?13)",
            params![record.id.as_str(), record.parent_session_id.as_str(), record.child_session_id.as_str(), record.role,
                i64::from(record.depth), i64::from(record.budget_turns), record.summary, i64::from(record.summary_delivered),
                record.owner_pid.map(i64::from), i64::from(record.cancel_requested), record.created_at.to_rfc3339(), record.updated_at.to_rfc3339(), record.workspace_read_only],
        ).map_err(BloraError::storage)?;
        let event = prompt
            .map(|prompt| {
                self.append_agent_event(
                    &tx,
                    record.parent_session_id.as_str(),
                    KnownPayload::SubagentSpawned(blora_events::SubagentSpawned {
                        agent_id: record.id.clone(),
                        role: record.role.clone(),
                        child_session_id: Some(record.child_session_id.clone()),
                        prompt: Some(prompt.to_owned()),
                        depth: record.depth,
                    }),
                )
            })
            .transpose()?;
        tx.commit().map_err(BloraError::storage)?;
        Ok((AgentAdmission::Admitted, event))
    }

    /// Undo a reservation whose canonical spawned event could not be stored.
    pub fn rollback_running_agent(&self, agent_id: &AgentId) -> Result<bool> {
        let conn = self.lock();
        let changed = conn
            .execute(
                "DELETE FROM agents WHERE id = ?1 AND status = 'running'",
                params![agent_id.as_str()],
            )
            .map_err(BloraError::storage)?;
        Ok(changed > 0)
    }

    /// Atomically reclaim a terminal agent for one new background run.
    /// Returns false if another caller already resumed or finished it.
    pub fn resume_agent_if_terminal(
        &self,
        agent_id: &AgentId,
        owner_pid: u32,
        now: DateTime<Utc>,
    ) -> Result<bool> {
        let read_only = self
            .list_agents_filtered(Some(agent_id), None)?
            .first()
            .is_some_and(|agent| agent.workspace_read_only);
        Ok(self
            .admit_resumed_agent_if_terminal(
                agent_id,
                u32::MAX,
                u32::MAX,
                owner_pid,
                now,
                read_only,
                None,
            )?
            .is_admitted())
    }

    /// Reclaim a terminal agent only when both running caps still have room.
    pub fn admit_resumed_agent_if_terminal(
        &self,
        agent_id: &AgentId,
        parent_max: u32,
        global_max: u32,
        owner_pid: u32,
        now: DateTime<Utc>,
        workspace_read_only: bool,
        resume: Option<(DateTime<Utc>, &RunId)>,
    ) -> Result<AgentAdmission> {
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let previous: Option<(String, bool)> = tx
            .query_row(
                "SELECT parent_session_id, workspace_read_only FROM agents
                 WHERE id = ?1 AND status != 'running' AND (?2 IS NULL OR updated_at = ?2)",
                params![agent_id.as_str(), resume.map(|(at, _)| at.to_rfc3339())],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(BloraError::storage)?;
        let Some((parent, previous_read_only)) = previous else {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(AgentAdmission::NotTerminal);
        };
        let parent_count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM agents WHERE parent_session_id = ?1 AND status = 'running'",
                params![parent],
                |row| row.get(0),
            )
            .map_err(BloraError::storage)?;
        if parent_count >= i64::from(parent_max) {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(AgentAdmission::ParentCapacity);
        }
        let global_count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM agents WHERE status = 'running'",
                [],
                |row| row.get(0),
            )
            .map_err(BloraError::storage)?;
        if global_count >= i64::from(global_max) {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(AgentAdmission::GlobalCapacity);
        }
        if previous_read_only && !workspace_read_only {
            return Ok(AgentAdmission::NotTerminal);
        }
        if !workspace_read_only && workspace_has_writer(&tx, &parent)? {
            return Ok(AgentAdmission::WorkspaceBusy);
        }
        let reservation_updated_at = now.to_rfc3339();
        let changed = tx
            .execute(
                "UPDATE agents SET status = 'running', summary = NULL, owner_pid = ?1,
                    cancel_requested = 0, summary_delivered = 0, updated_at = ?2, workspace_read_only = ?4
                 WHERE id = ?3 AND status != 'running' AND (?5 IS NULL OR updated_at = ?5)",
                params![
                    i64::from(owner_pid),
                    reservation_updated_at,
                    agent_id.as_str(),
                    workspace_read_only,
                    resume.map(|(at, _)| at.to_rfc3339()),
                ],
            )
            .map_err(BloraError::storage)?;
        if changed == 0 {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(AgentAdmission::NotTerminal);
        }
        discard_agent_steers(&tx, agent_id)?;
        self.append_agent_event(
            &tx,
            &parent,
            KnownPayload::SubagentResumed(blora_events::SubagentResumed {
                agent_id: agent_id.clone(),
                child_run_id: resume.map(|(_, run)| run.clone()),
            }),
        )?;
        tx.commit().map_err(BloraError::storage)?;
        Ok(AgentAdmission::Admitted)
    }

    pub fn update_agent(
        &self,
        agent_id: &AgentId,
        status: &str,
        summary: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<()> {
        let conn = self.lock();
        conn.execute(
            "UPDATE agents SET status = ?1, summary = ?2,
                summary_delivered = CASE WHEN ?2 IS NULL THEN summary_delivered ELSE 0 END,
                updated_at = ?3 WHERE id = ?4",
            params![status, summary, now.to_rfc3339(), agent_id.as_str()],
        )
        .map_err(BloraError::storage)?;
        Ok(())
    }

    /// Restore a terminal agent snapshot if a resumed worker could not launch.
    /// The transition does not touch queued messages or append a terminal event.
    pub fn restore_agent_after_resume_launch_failure(
        &self,
        id: &AgentId,
        status: &str,
        summary: Option<&str>,
        expected_updated_at: DateTime<Utc>,
        now: DateTime<Utc>,
        error: &str,
        message_id: Option<i64>,
    ) -> Result<bool> {
        if !matches!(status, "completed" | "failed" | "interrupted" | "cancelled") {
            return Err(BloraError::storage(
                "resume rollback needs a terminal status",
            ));
        }
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let changed = tx.execute(
            "UPDATE agents SET status=?2, summary=?3, owner_pid=NULL, cancel_requested=0, updated_at=?4
             WHERE id=?1 AND status='running' AND updated_at=?5",
            params![id.as_str(), status, summary, now.to_rfc3339(), expected_updated_at.to_rfc3339()],
        ).map_err(BloraError::storage)?;
        if changed > 0 {
            let parent: String = tx
                .query_row(
                    "SELECT parent_session_id FROM agents WHERE id=?1",
                    [id.as_str()],
                    |row| row.get(0),
                )
                .map_err(BloraError::storage)?;
            self.append_agent_event(
                &tx,
                &parent,
                KnownPayload::SubagentResumeFailed(blora_events::SubagentResumeFailed {
                    agent_id: id.clone(),
                    restored_status: status.to_owned(),
                    error: error.to_owned(),
                    message_id,
                }),
            )?;
        }
        tx.commit().map_err(BloraError::storage)?;
        Ok(changed > 0)
    }

    pub fn deliver_agent_summary(
        &self,
        agent: &AgentRecord,
        event: NewEvent,
    ) -> Result<Option<EventEnvelope>> {
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let changed = tx
            .execute(
                "UPDATE agents SET summary_delivered = 1
             WHERE id = ?1 AND parent_session_id = ?2 AND status = 'completed'
               AND summary_delivered = 0 AND summary = ?3 AND updated_at = ?4",
                params![
                    agent.id.as_str(),
                    event.session_id.as_str(),
                    agent.summary,
                    agent.updated_at.to_rfc3339()
                ],
            )
            .map_err(BloraError::storage)?;
        if changed == 0 {
            return Ok(None);
        }
        let envelope = self.append_in_transaction(&tx, event)?;
        tx.commit().map_err(BloraError::storage)?;
        Ok(Some(envelope))
    }

    pub fn request_agent_cancel(&self, agent_id: &AgentId) -> Result<bool> {
        let conn = self.lock();
        let changed = conn
            .execute(
                "UPDATE agents SET cancel_requested=1 WHERE id=?1 AND status='running'",
                params![agent_id.as_str()],
            )
            .map_err(BloraError::storage)?;
        Ok(changed > 0)
    }

    /// Record a cancellation request if the row is still running. A missing
    /// or terminal row is distinguishable from an already-set request.
    pub fn request_agent_cancel_status(
        &self,
        agent_id: &AgentId,
    ) -> Result<(AgentCancelRequest, Option<u32>)> {
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let status: Option<(String, bool, Option<u32>)> = tx
            .query_row(
                "SELECT status, cancel_requested, owner_pid FROM agents WHERE id=?1",
                params![agent_id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(BloraError::storage)?;
        let Some((status, cancel_requested, owner_pid)) = status else {
            return Ok((AgentCancelRequest::NotFound, None));
        };
        if status != "running" {
            return Ok((AgentCancelRequest::AlreadyTerminal, None));
        }
        if cancel_requested {
            return Ok((AgentCancelRequest::AlreadyRequested, owner_pid));
        }
        tx.execute(
            "UPDATE agents SET cancel_requested=1 WHERE id=?1 AND status='running'",
            params![agent_id.as_str()],
        )
        .map_err(BloraError::storage)?;
        tx.commit().map_err(BloraError::storage)?;
        Ok((AgentCancelRequest::Requested, owner_pid))
    }

    pub fn agent_cancel_requested(&self, agent_id: &AgentId) -> Result<bool> {
        let conn = self.lock();
        Ok(conn
            .query_row(
                "SELECT cancel_requested FROM agents WHERE id=?1",
                params![agent_id.as_str()],
                |r| Ok(r.get::<_, i64>(0)? != 0),
            )
            .optional()
            .map_err(BloraError::storage)?
            .unwrap_or(false))
    }

    pub fn list_cancel_requested_agents(&self) -> Result<Vec<AgentRecord>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT id FROM agents WHERE cancel_requested=1 AND status='running' ORDER BY created_at").map_err(BloraError::storage)?;
        let ids = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(BloraError::storage)?;
        let ids = ids
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(BloraError::storage)?;
        drop(stmt);
        drop(conn);
        ids.into_iter()
            .map(|id| self.get_agent(&AgentId::parse(&id)?))
            .collect()
    }

    pub fn list_running_agents(&self) -> Result<Vec<AgentRecord>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare("SELECT id FROM agents WHERE status='running' ORDER BY created_at")
            .map_err(BloraError::storage)?;
        let ids = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(BloraError::storage)?;
        let ids = ids
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(BloraError::storage)?;
        drop(stmt);
        drop(conn);
        ids.into_iter()
            .map(|id| self.get_agent(&AgentId::parse(&id)?))
            .collect()
    }

    pub fn agent_for_child_session(&self, child: &SessionId) -> Result<Option<AgentRecord>> {
        let conn = self.lock();
        let id = conn
            .query_row(
                "SELECT id FROM agents WHERE child_session_id=?1",
                params![child.as_str()],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(BloraError::storage)?;
        drop(conn);
        id.map(|id| self.get_agent(&AgentId::parse(&id)?))
            .transpose()
    }

    pub fn finish_agent_if_running(
        &self,
        id: &AgentId,
        status: &str,
        summary: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<bool> {
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let changed = tx.execute("UPDATE agents SET status=?2, summary=?3, summary_delivered=CASE WHEN ?3 IS NULL THEN summary_delivered ELSE 0 END, cancel_requested=0, updated_at=?4 WHERE id=?1 AND status='running'", params![id.as_str(), status, summary, now.to_rfc3339()]).map_err(BloraError::storage)?;
        if changed > 0 {
            reject_pending_agent_messages(&tx, id, status, &now.to_rfc3339())?;
            discard_agent_steers(&tx, id)?;
        }
        tx.commit().map_err(BloraError::storage)?;
        Ok(changed > 0)
    }

    pub fn finish_agent_with_event(
        &self,
        id: &AgentId,
        status: &str,
        summary: Option<&str>,
        payload: KnownPayload,
        now: DateTime<Utc>,
        expected_updated_at: Option<DateTime<Utc>>,
    ) -> Result<bool> {
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let row: Option<String> = tx
            .query_row(
                "SELECT parent_session_id FROM agents WHERE id=?1 AND status='running'
                 AND (?2 IS NULL OR updated_at=?2)",
                params![id.as_str(), expected_updated_at.map(|at| at.to_rfc3339())],
                |r| r.get(0),
            )
            .optional()
            .map_err(BloraError::storage)?;
        let Some(parent) = row else {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(false);
        };
        tx.execute("UPDATE agents SET status=?2, summary=?3, summary_delivered=CASE WHEN ?3 IS NULL THEN summary_delivered ELSE 0 END, cancel_requested=0, updated_at=?4 WHERE id=?1", params![id.as_str(),status,summary,now.to_rfc3339()]).map_err(BloraError::storage)?;
        reject_pending_agent_messages(&tx, id, status, &now.to_rfc3339())?;
        discard_agent_steers(&tx, id)?;
        self.append_agent_event(&tx, &parent, payload)?;
        tx.commit().map_err(BloraError::storage)?;
        Ok(true)
    }

    pub fn finish_agent_and_team_task_with_events(
        &self,
        id: &AgentId,
        agent_status: &str,
        summary: Option<&str>,
        agent_event: NewEvent,
        team_status: Option<&str>,
        team_event: Option<NewEvent>,
        follow_up_run: Option<&RunId>,
        now: DateTime<Utc>,
        expected_updated_at: Option<DateTime<Utc>>,
    ) -> Result<(Option<EventEnvelope>, Option<EventEnvelope>)> {
        if !matches!(
            agent_status,
            "completed" | "failed" | "cancelled" | "interrupted"
        ) {
            return Err(BloraError::storage("invalid terminal agent status"));
        }
        if team_event.is_some() != team_status.is_some() {
            return Err(BloraError::storage(
                "team status and event must be supplied together",
            ));
        }
        if team_status.is_some_and(|status| !matches!(status, "review" | "failed" | "cancelled")) {
            return Err(BloraError::storage("invalid team dispatch terminal status"));
        }
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let parent: Option<String> = tx
            .query_row(
                "SELECT parent_session_id FROM agents WHERE id=?1 AND status='running'",
                [id.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(BloraError::storage)?;
        let Some(parent) = parent else {
            tx.commit().map_err(BloraError::storage)?;
            return Ok((None, None));
        };
        if agent_event.session_id.as_str() != parent {
            return Err(BloraError::storage(
                "agent completion event must use its parent session",
            ));
        }
        let changed = tx
            .execute(
                "UPDATE agents SET status=?2, summary=?3,
                    summary_delivered=CASE WHEN ?3 IS NULL THEN summary_delivered ELSE 0 END,
                    cancel_requested=0, updated_at=?4
                 WHERE id=?1 AND status='running' AND (?5 IS NULL OR updated_at=?5)",
                params![
                    id.as_str(),
                    agent_status,
                    summary,
                    now.to_rfc3339(),
                    expected_updated_at.map(|at| at.to_rfc3339()),
                ],
            )
            .map_err(BloraError::storage)?;
        if changed == 0 {
            tx.commit().map_err(BloraError::storage)?;
            return Ok((None, None));
        }
        reject_pending_agent_messages(&tx, id, agent_status, &now.to_rfc3339())?;
        discard_agent_steers(&tx, id)?;
        if let Some(run_id) = follow_up_run {
            let follow_up: Option<(String, String)> = tx
                .query_row(
                    "SELECT id,child_session_id FROM agent_follow_up_tasks WHERE agent_id=?1 AND run_id=?2 AND status='running'",
                    params![id.as_str(), run_id.as_str()],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(BloraError::storage)?;
            tx.execute("UPDATE agent_follow_up_tasks SET status=?1,error=?2,updated_at=?3 WHERE agent_id=?4 AND run_id=?5 AND status='running'", params![agent_status, (agent_status == "failed").then_some(summary).flatten(), now.to_rfc3339(), id.as_str(), run_id.as_str()]).map_err(BloraError::storage)?;
            if let Some((task_id, child_session_id)) = follow_up {
                self.append_agent_event(
                    &tx,
                    &parent,
                    KnownPayload::AgentFollowUpTaskCompleted(
                        blora_events::AgentFollowUpTaskCompleted {
                            task_id: blora_types::TaskId::parse(&task_id)?,
                            agent_id: id.clone(),
                            child_session_id: SessionId::parse(&child_session_id)?,
                            child_run_id: run_id.clone(),
                            status: agent_status.to_owned(),
                            error: (agent_status == "failed")
                                .then(|| summary.map(str::to_owned))
                                .flatten(),
                        },
                    ),
                )?;
            }
        }
        let agent_envelope = self.append_in_transaction(&tx, agent_event)?;

        let team_envelope = if let (Some(status), Some(event)) = (team_status, team_event) {
            let task_id: Option<String> = tx
                .query_row(
                    "SELECT id FROM team_tasks WHERE dispatch_agent_id=?1 AND status='in_progress'",
                    [id.as_str()],
                    |row| row.get(0),
                )
                .optional()
                .map_err(BloraError::storage)?;
            if let Some(task_id) = task_id {
                let updated = tx
                    .execute(
                        "UPDATE team_tasks SET status=?2, updated_at=?3,
                            completed_at=CASE WHEN ?2='review' THEN NULL ELSE ?3 END,
                            dispatch_agent_id=CASE WHEN ?2='review' THEN dispatch_agent_id ELSE NULL END
                         WHERE id=?1 AND status='in_progress' AND dispatch_agent_id=?4",
                        params![task_id, status, now.to_rfc3339(), id.as_str()],
                    )
                    .map_err(BloraError::storage)?;
                if updated == 1 {
                    Some(self.append_in_transaction(&tx, event)?)
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        };
        tx.commit().map_err(BloraError::storage)?;
        Ok((Some(agent_envelope), team_envelope))
    }

    pub(super) fn append_agent_event(
        &self,
        tx: &rusqlite::Transaction<'_>,
        parent: &str,
        payload: KnownPayload,
    ) -> Result<EventEnvelope> {
        let session = SessionId::parse(parent)?;
        let seq = crate::sqlite::event_store::next_sequence(tx, &session)?;
        let envelope = EventEnvelope::from_new(NewEvent::new(session, payload), seq, &self.clock)?;
        envelope.validate()?;
        crate::sqlite::event_store::insert_event(tx, &envelope)?;
        crate::sqlite::event_store::apply_denormalized(tx, &envelope)?;
        crate::search::index_event(tx, &envelope)?;
        Ok(envelope)
    }

    pub fn running_child_count(&self, parent: &SessionId) -> Result<u32> {
        let conn = self.lock();
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM agents WHERE parent_session_id = ?1 AND status = 'running'",
                params![parent.as_str()],
                |row| row.get(0),
            )
            .map_err(BloraError::storage)?;
        Ok(u32::try_from(count).unwrap_or(0))
    }

    pub fn get_agent(&self, agent_id: &AgentId) -> Result<AgentRecord> {
        let agents = self.list_agents_filtered(Some(agent_id), None)?;
        agents
            .into_iter()
            .next()
            .ok_or_else(|| BloraError::AgentNotFound(agent_id.to_string()))
    }

    fn list_agents_filtered(
        &self,
        agent_id: Option<&AgentId>,
        parent: Option<&SessionId>,
    ) -> Result<Vec<AgentRecord>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT id, parent_session_id, child_session_id, role, depth, status,
                        budget_turns, summary, summary_delivered, owner_pid, cancel_requested, created_at, updated_at, workspace_read_only
                 FROM agents
                 WHERE (?1 IS NULL OR id = ?1) AND (?2 IS NULL OR parent_session_id = ?2)
                 ORDER BY created_at ASC",
            )
            .map_err(BloraError::storage)?;
        let rows = stmt
            .query_map(
                params![agent_id.map(AgentId::as_str), parent.map(SessionId::as_str)],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, i64>(6)?,
                        row.get::<_, Option<String>>(7)?,
                        row.get::<_, i64>(8)? != 0,
                        row.get::<_, Option<i64>>(9)?,
                        row.get::<_, i64>(10)? != 0,
                        row.get::<_, String>(11)?,
                        row.get::<_, String>(12)?,
                        row.get::<_, bool>(13)?,
                    ))
                },
            )
            .map_err(BloraError::storage)?;
        let mut out = Vec::new();
        for row in rows {
            let (
                id,
                parent_id,
                child,
                role,
                depth,
                status,
                budget,
                summary,
                delivered,
                owner_pid,
                cancel_requested,
                created,
                updated,
                workspace_read_only,
            ) = row.map_err(BloraError::storage)?;
            out.push(AgentRecord {
                id: AgentId::parse(&id)?,
                parent_session_id: SessionId::parse(&parent_id)?,
                child_session_id: SessionId::parse(&child)?,
                role,
                depth: u32::try_from(depth).unwrap_or(0),
                status,
                budget_turns: u32::try_from(budget).unwrap_or(0),
                workspace_read_only,
                summary,
                summary_delivered: delivered,
                owner_pid: owner_pid.and_then(|pid| u32::try_from(pid).ok()),
                cancel_requested,
                created_at: parse_time(&created)?,
                updated_at: parse_time(&updated)?,
            });
        }
        Ok(out)
    }

    pub fn list_agents(&self, parent: &SessionId) -> Result<Vec<AgentRecord>> {
        self.list_agents_filtered(None, Some(parent))
    }
}

fn discard_agent_steers(conn: &Connection, id: &AgentId) -> Result<()> {
    conn.execute(
        "DELETE FROM steers WHERE agent_id = ?1 AND consumed_at IS NULL",
        [id.as_str()],
    )
    .map_err(BloraError::storage)?;
    Ok(())
}

fn reject_pending_agent_messages(
    tx: &rusqlite::Transaction<'_>,
    id: &AgentId,
    status: &str,
    now: &str,
) -> Result<()> {
    let mut statement = tx
        .prepare(
            "SELECT id, session_id, sender_session_id, sender_agent_id, target_agent_id,
                    message_team_id, message, message_kind, correlation_id
             FROM steers WHERE target_agent_id=?1 AND mode='agent_message' AND status='pending'",
        )
        .map_err(BloraError::storage)?;
    let rows = statement
        .query_map([id.as_str()], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, Option<String>>(7)?,
                row.get::<_, Option<String>>(8)?,
            ))
        })
        .map_err(BloraError::storage)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(BloraError::storage)?;
    drop(statement);
    let reason = format!("target agent finished with status {status}");
    for (
        message_id,
        session,
        sender_session,
        sender_agent,
        target_agent,
        team,
        text,
        kind,
        correlation_id,
    ) in rows
    {
        tx.execute(
            "UPDATE steers SET status='rejected', rejection_reason=?2, consumed_at=?3
             WHERE id=?1 AND status='pending'",
            params![message_id, reason, now],
        )
        .map_err(BloraError::storage)?;
        let target_session_id = SessionId::parse(&session)?;
        let payload = blora_events::AgentMessage {
            message_id,
            schema_version: 1,
            correlation_id,
            kind: kind.unwrap_or_else(|| "text".to_owned()),
            sender_session_id: SessionId::parse(&sender_session)?,
            sender_agent_id: sender_agent.as_deref().map(AgentId::parse).transpose()?,
            target_session_id: target_session_id.clone(),
            target_agent_id: AgentId::parse(&target_agent)?,
            team_id: team
                .as_deref()
                .map(blora_types::TeamId::parse)
                .transpose()?,
            summary: text.chars().take(160).collect(),
            text: Some(text),
            reason: Some(reason.clone()),
        };
        let envelope = EventEnvelope::from_new(
            NewEvent::new(
                target_session_id,
                KnownPayload::AgentMessageRejected(payload),
            ),
            crate::sqlite::event_store::next_sequence(tx, &SessionId::parse(&session)?)?,
            &SystemClock,
        )?;
        envelope.validate()?;
        crate::sqlite::event_store::insert_event(tx, &envelope)?;
        crate::sqlite::event_store::apply_denormalized(tx, &envelope)?;
        crate::search::index_event(tx, &envelope)?;
    }
    Ok(())
}
