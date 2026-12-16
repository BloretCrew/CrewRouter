use super::*;

impl SqliteStore {
    pub fn insert_task(&self, id: &TaskId, spec: &CreateTask, now: DateTime<Utc>) -> Result<()> {
        let status = if spec.delay_until.is_some() {
            TaskStatus::Scheduled
        } else {
            TaskStatus::Queued
        };
        let conn = self.lock();
        conn.execute(
            "INSERT INTO tasks (
                id, session_id, title, prompt, status, run_id, delay_until,
                attempt, max_attempts, auto_approve, cron, error, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6, 0, ?7, ?8, ?9, NULL, ?10, ?11)",
            params![
                id.as_str(),
                spec.session_id.as_str(),
                spec.title,
                spec.prompt,
                status.as_str(),
                spec.delay_until.map(|t| t.to_rfc3339()),
                spec.max_attempts as i64,
                i64::from(spec.auto_approve),
                spec.cron,
                now.to_rfc3339(),
                now.to_rfc3339(),
            ],
        )
        .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn get_task(&self, task_id: &TaskId) -> Result<TaskRecord> {
        let conn = self.lock();
        let row = conn
            .query_row(
                "SELECT id, session_id, title, prompt, status, run_id, delay_until,
                        attempt, max_attempts, auto_approve, error, created_at, updated_at, cron
                 FROM tasks WHERE id = ?1",
                params![task_id.as_str()],
                task_row,
            )
            .map_err(|err| match err {
                rusqlite::Error::QueryReturnedNoRows => {
                    BloraError::Other(format!("task not found: {task_id}"))
                }
                other => BloraError::storage(other),
            })?;
        row_to_task(row)
    }

    pub fn list_tasks(&self, session_id: Option<&SessionId>) -> Result<Vec<TaskRecord>> {
        let conn = self.lock();
        let mut out = Vec::new();
        if let Some(session_id) = session_id {
            let mut stmt = conn
                .prepare(
                    "SELECT id, session_id, title, prompt, status, run_id, delay_until,
                            attempt, max_attempts, auto_approve, error, created_at, updated_at, cron
                     FROM tasks WHERE session_id = ?1 ORDER BY created_at DESC",
                )
                .map_err(BloraError::storage)?;
            let rows = stmt
                .query_map(params![session_id.as_str()], task_row)
                .map_err(BloraError::storage)?;
            for row in rows {
                out.push(row_to_task(row.map_err(BloraError::storage)?)?);
            }
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT id, session_id, title, prompt, status, run_id, delay_until,
                            attempt, max_attempts, auto_approve, error, created_at, updated_at, cron
                     FROM tasks ORDER BY created_at DESC",
                )
                .map_err(BloraError::storage)?;
            let rows = stmt.query_map([], task_row).map_err(BloraError::storage)?;
            for row in rows {
                out.push(row_to_task(row.map_err(BloraError::storage)?)?);
            }
        }
        Ok(out)
    }

    pub fn claim_due_tasks(&self, now: DateTime<Utc>) -> Result<Vec<TaskRecord>> {
        let due = self.list_due(now)?;
        let mut claimed = Vec::new();
        for task in due {
            if self.cas_task_status(
                &task.id,
                &[TaskStatus::Queued, TaskStatus::Scheduled],
                TaskStatus::Running,
                now,
                None,
                None,
            )? {
                let mut running = self.get_task(&task.id)?;
                running.attempt += 1;
                self.set_task_attempt(&running.id, running.attempt, now)?;
                claimed.push(self.get_task(&task.id)?);
            }
        }
        Ok(claimed)
    }

    fn list_due(&self, now: DateTime<Utc>) -> Result<Vec<TaskRecord>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT id, session_id, title, prompt, status, run_id, delay_until,
                        attempt, max_attempts, auto_approve, error, created_at, updated_at, cron
                 FROM tasks
                 WHERE status IN ('queued', 'scheduled')
                   AND (delay_until IS NULL OR delay_until <= ?1)
                 ORDER BY created_at ASC",
            )
            .map_err(BloraError::storage)?;
        let rows = stmt
            .query_map(params![now.to_rfc3339()], task_row)
            .map_err(BloraError::storage)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row_to_task(row.map_err(BloraError::storage)?)?);
        }
        Ok(out)
    }

    pub fn cas_task_status(
        &self,
        task_id: &TaskId,
        from: &[TaskStatus],
        to: TaskStatus,
        now: DateTime<Utc>,
        error: Option<&str>,
        run_id: Option<&RunId>,
    ) -> Result<bool> {
        let placeholders = from
            .iter()
            .map(|status| format!("'{}'", status.as_str()))
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "UPDATE tasks SET status = ?1, updated_at = ?2, error = ?3, run_id = COALESCE(?4, run_id)
             WHERE id = ?5 AND status IN ({placeholders})"
        );
        let conn = self.lock();
        let changed = conn
            .execute(
                &sql,
                params![
                    to.as_str(),
                    now.to_rfc3339(),
                    error,
                    run_id.map(RunId::as_str),
                    task_id.as_str(),
                ],
            )
            .map_err(BloraError::storage)?;
        Ok(changed > 0)
    }

    pub fn set_task_attempt(
        &self,
        task_id: &TaskId,
        attempt: u32,
        now: DateTime<Utc>,
    ) -> Result<()> {
        let conn = self.lock();
        conn.execute(
            "UPDATE tasks SET attempt = ?1, updated_at = ?2 WHERE id = ?3",
            params![attempt as i64, now.to_rfc3339(), task_id.as_str()],
        )
        .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn update_task_fields(
        &self,
        task_id: &TaskId,
        title: Option<&str>,
        prompt: Option<&str>,
        cron: Option<&str>,
        max_attempts: Option<u32>,
        now: DateTime<Utc>,
    ) -> Result<bool> {
        let conn = self.lock();
        let changed = conn
            .execute(
                "UPDATE tasks SET
                    title = COALESCE(?2, title),
                    prompt = COALESCE(?3, prompt),
                    cron = COALESCE(?4, cron),
                    max_attempts = COALESCE(?5, max_attempts),
                    updated_at = ?6
                 WHERE id = ?1 AND status NOT IN ('running')",
                params![
                    task_id.as_str(),
                    title,
                    prompt,
                    cron,
                    max_attempts.map(i64::from),
                    now.to_rfc3339()
                ],
            )
            .map_err(BloraError::storage)?;
        Ok(changed > 0)
    }

    pub fn delete_task(&self, task_id: &TaskId) -> Result<bool> {
        let conn = self.lock();
        let changed = conn
            .execute(
                "DELETE FROM tasks WHERE id = ?1 AND status NOT IN ('running')",
                params![task_id.as_str()],
            )
            .map_err(BloraError::storage)?;
        Ok(changed > 0)
    }

    pub fn run_task_now(&self, task_id: &TaskId, now: DateTime<Utc>) -> Result<bool> {
        let conn = self.lock();
        let changed = conn
            .execute(
                "UPDATE tasks SET status = 'queued', delay_until = ?2, attempt = 0, error = NULL,
                    updated_at = ?2
                 WHERE id = ?1 AND status NOT IN ('running')",
                params![task_id.as_str(), now.to_rfc3339()],
            )
            .map_err(BloraError::storage)?;
        Ok(changed > 0)
    }

    pub fn reschedule_task(
        &self,
        task_id: &TaskId,
        delay_until: DateTime<Utc>,
        now: DateTime<Utc>,
        error: &str,
    ) -> Result<()> {
        let conn = self.lock();
        conn.execute(
            "UPDATE tasks SET status = 'scheduled', delay_until = ?1, updated_at = ?2, error = ?3
             WHERE id = ?4",
            params![
                delay_until.to_rfc3339(),
                now.to_rfc3339(),
                error,
                task_id.as_str()
            ],
        )
        .map_err(BloraError::storage)?;
        Ok(())
    }
}

type TaskRow = (
    String,
    String,
    String,
    String,
    String,
    Option<String>,
    Option<String>,
    i64,
    i64,
    i64,
    Option<String>,
    String,
    String,
    Option<String>,
);

pub(super) fn task_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<TaskRow> {
    Ok((
        row.get(0)?,
        row.get(1)?,
        row.get(2)?,
        row.get(3)?,
        row.get(4)?,
        row.get(5)?,
        row.get(6)?,
        row.get(7)?,
        row.get(8)?,
        row.get(9)?,
        row.get(10)?,
        row.get(11)?,
        row.get(12)?,
        row.get(13)?,
    ))
}

pub(super) fn row_to_task(row: TaskRow) -> Result<TaskRecord> {
    let (
        id,
        session_id,
        title,
        prompt,
        status,
        run_id,
        delay_until,
        attempt,
        max_attempts,
        auto_approve,
        error,
        created_at,
        updated_at,
        cron,
    ) = row;
    Ok(TaskRecord {
        id: TaskId::parse(&id)?,
        session_id: SessionId::parse(&session_id)?,
        title,
        prompt,
        status: TaskStatus::parse(&status)?,
        run_id: run_id.as_deref().map(RunId::parse).transpose()?,
        delay_until: delay_until.as_deref().map(parse_time).transpose()?,
        attempt: u32::try_from(attempt).unwrap_or(0),
        max_attempts: u32::try_from(max_attempts).unwrap_or(3),
        auto_approve: auto_approve != 0,
        cron: cron.filter(|value| !value.is_empty()),
        error,
        created_at: parse_time(&created_at)?,
        updated_at: parse_time(&updated_at)?,
    })
}
