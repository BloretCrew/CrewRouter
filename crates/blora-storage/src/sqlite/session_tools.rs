use super::*;

impl SqliteStore {
    pub fn enable_session_tool(
        &self,
        session_id: &SessionId,
        tool_name: &str,
        source: &str,
    ) -> Result<()> {
        self.lock()
            .execute(
                "INSERT INTO session_tools (session_id, tool_name, source, discovered_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(session_id, tool_name) DO UPDATE SET
                     source = excluded.source,
                     discovered_at = excluded.discovered_at",
                params![
                    session_id.as_str(),
                    tool_name,
                    source,
                    Utc::now().to_rfc3339()
                ],
            )
            .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn list_session_tools(&self, session_id: &SessionId) -> Result<Vec<String>> {
        let connection = self.lock();
        let mut statement = connection
            .prepare(
                "SELECT tool_name FROM session_tools WHERE session_id = ?1 ORDER BY discovered_at ASC",
            )
            .map_err(BloraError::storage)?;
        let rows = statement
            .query_map(params![session_id.as_str()], |row| row.get::<_, String>(0))
            .map_err(BloraError::storage)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(BloraError::storage)
    }
}
