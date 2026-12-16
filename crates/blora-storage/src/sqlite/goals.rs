use super::*;

impl SqliteStore {
    pub fn insert_goal(&self, goal: &GoalRecord) -> Result<()> {
        let conn = self.lock();
        conn.execute(
            "INSERT OR REPLACE INTO goals
             (id, session_id, parent_goal_id, title, description, status, priority, progress,
              due_at, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                goal.id.as_str(),
                goal.session_id.as_str(),
                goal.parent_goal_id
                    .as_ref()
                    .map(blora_types::GoalId::as_str),
                goal.title,
                goal.description,
                goal.status,
                goal.priority,
                goal.progress,
                goal.due_at.map(|time| time.to_rfc3339()),
                goal.created_at.to_rfc3339(),
                goal.updated_at.to_rfc3339()
            ],
        )
        .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn get_goal(&self, id: &blora_types::GoalId) -> Result<Option<GoalRecord>> {
        let conn = self.lock();
        conn.query_row(
            "SELECT id, session_id, parent_goal_id, title, description, status, priority,
                    progress, due_at, created_at, updated_at FROM goals WHERE id = ?1",
            params![id.as_str()],
            record_rows::goal_row,
        )
        .optional()
        .map_err(BloraError::storage)?
        .map(record_rows::row_to_goal)
        .transpose()
    }

    pub fn list_goals(&self, session_id: &SessionId) -> Result<Vec<GoalRecord>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT id, session_id, parent_goal_id, title, description, status, priority,
                        progress, due_at, created_at, updated_at
                 FROM goals WHERE session_id = ?1 ORDER BY priority DESC, created_at ASC",
            )
            .map_err(BloraError::storage)?;
        let rows = stmt
            .query_map(params![session_id.as_str()], record_rows::goal_row)
            .map_err(BloraError::storage)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(record_rows::row_to_goal(row.map_err(BloraError::storage)?)?);
        }
        Ok(out)
    }

    pub fn update_goal(
        &self,
        id: &blora_types::GoalId,
        title: Option<&str>,
        description: Option<&str>,
        status: Option<&str>,
        priority: Option<i64>,
        progress: Option<i64>,
        due_at: Option<DateTime<Utc>>,
    ) -> Result<bool> {
        let conn = self.lock();
        let changed = conn
            .execute(
                "UPDATE goals SET
                    title = COALESCE(?2, title),
                    description = COALESCE(?3, description),
                    status = COALESCE(?4, status),
                    priority = COALESCE(?5, priority),
                    progress = COALESCE(?6, progress),
                    due_at = COALESCE(?7, due_at),
                    updated_at = ?8
                 WHERE id = ?1",
                params![
                    id.as_str(),
                    title,
                    description,
                    status,
                    priority,
                    progress,
                    due_at.map(|time| time.to_rfc3339()),
                    Utc::now().to_rfc3339()
                ],
            )
            .map_err(BloraError::storage)?;
        Ok(changed > 0)
    }

    pub fn delete_goal(&self, id: &blora_types::GoalId) -> Result<bool> {
        let conn = self.lock();
        let changed = conn
            .execute("DELETE FROM goals WHERE id = ?1", params![id.as_str()])
            .map_err(BloraError::storage)?;
        Ok(changed > 0)
    }
}
