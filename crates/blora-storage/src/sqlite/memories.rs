use super::*;

impl SqliteStore {
    pub fn upsert_memory(
        &self,
        workspace_path: &str,
        key: &str,
        value: &str,
        now: DateTime<Utc>,
    ) -> Result<()> {
        self.lock()
            .execute(
                "INSERT INTO memories (workspace_path, key, value, updated_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(workspace_path, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                params![workspace_path, key, value, now.to_rfc3339()],
            )
            .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn list_memories(&self, workspace_path: &str) -> Result<Vec<MemoryRecord>> {
        let connection = self.lock();
        let mut statement = connection
            .prepare(
                "SELECT workspace_path, key, value, updated_at FROM memories
                 WHERE workspace_path = ?1 ORDER BY key ASC",
            )
            .map_err(BloraError::storage)?;
        let rows = statement
            .query_map(params![workspace_path], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(BloraError::storage)?;
        let mut memories = Vec::new();
        for row in rows {
            let (workspace_path, key, value, updated_at) = row.map_err(BloraError::storage)?;
            memories.push(MemoryRecord {
                workspace_path,
                key,
                value,
                updated_at: parse_time(&updated_at)?,
            });
        }
        Ok(memories)
    }

    pub fn get_memory(&self, workspace_path: &str, key: &str) -> Result<Option<MemoryRecord>> {
        Ok(self
            .list_memories(workspace_path)?
            .into_iter()
            .find(|memory| memory.key == key))
    }

    pub fn delete_memory(&self, workspace_path: &str, key: &str) -> Result<bool> {
        let changed = self
            .lock()
            .execute(
                "DELETE FROM memories WHERE workspace_path = ?1 AND key = ?2",
                params![workspace_path, key],
            )
            .map_err(BloraError::storage)?;
        Ok(changed > 0)
    }

    pub fn set_session_setting(
        &self,
        session_id: &SessionId,
        key: &str,
        value: &str,
    ) -> Result<()> {
        self.lock()
            .execute(
                "INSERT INTO session_settings (session_id, key, value, updated_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(session_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                params![session_id.as_str(), key, value, Utc::now().to_rfc3339()],
            )
            .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn get_session_setting(&self, session_id: &SessionId, key: &str) -> Result<Option<String>> {
        self.lock()
            .query_row(
                "SELECT value FROM session_settings WHERE session_id = ?1 AND key = ?2",
                params![session_id.as_str(), key],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(BloraError::storage)
    }
}
