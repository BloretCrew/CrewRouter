use super::*;

impl SqliteStore {
    pub fn recover_interrupted_run_requests(&self) -> Result<usize> {
        let connection = self.lock();
        connection
            .execute(
                "UPDATE run_requests AS request
                 SET status = COALESCE((
                     SELECT CASE event_type
                         WHEN 'run.completed' THEN 'succeeded'
                         WHEN 'run.failed' THEN 'failed'
                         WHEN 'run.cancelled' THEN 'cancelled'
                     END FROM events
                     WHERE session_id = request.session_id AND run_id = request.run_id
                       AND event_type IN ('run.completed', 'run.failed', 'run.cancelled')
                     ORDER BY sequence DESC LIMIT 1
                 ), 'interrupted'), updated_at = ?1
                 WHERE status = 'running'",
                params![Utc::now().to_rfc3339()],
            )
            .map_err(BloraError::storage)
    }

    pub fn reserve_run_request(
        &self,
        session_id: &SessionId,
        request_id: &str,
        prompt_hash: &str,
    ) -> Result<bool> {
        let connection = self.lock();
        let now = Utc::now();
        let cutoff = (now - chrono::Duration::hours(24)).to_rfc3339();
        connection
            .execute(
                "DELETE FROM run_requests WHERE status IN ('succeeded','failed','cancelled') AND updated_at < ?1",
                params![cutoff],
            )
            .map_err(BloraError::storage)?;
        let timestamp = now.to_rfc3339();
        let inserted = connection
            .execute(
                "INSERT OR IGNORE INTO run_requests (session_id, request_id, prompt_hash, status, accepted_at, updated_at) VALUES (?1, ?2, ?3, 'running', ?4, ?4)",
                params![session_id.as_str(), request_id, prompt_hash, timestamp],
            )
            .map_err(BloraError::storage)?;
        Ok(inserted == 1)
    }

    pub fn list_run_requests(&self, session_id: &SessionId) -> Result<Vec<RunRequestRecord>> {
        let connection = self.lock();
        let mut statement = connection
            .prepare("SELECT request_id, prompt_hash, run_id, status, accepted_at, updated_at FROM run_requests WHERE session_id = ?1 ORDER BY accepted_at")
            .map_err(BloraError::storage)?;
        let rows = statement
            .query_map(params![session_id.as_str()], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                ))
            })
            .map_err(BloraError::storage)?;
        let mut records = Vec::new();
        for row in rows {
            let (request_id, prompt_hash, run_id, status, accepted_at, updated_at) =
                row.map_err(BloraError::storage)?;
            records.push(RunRequestRecord {
                session_id: session_id.clone(),
                request_id,
                prompt_hash,
                run_id,
                status,
                accepted_at: DateTime::parse_from_rfc3339(&accepted_at)
                    .map_err(BloraError::storage)?
                    .with_timezone(&Utc),
                updated_at: DateTime::parse_from_rfc3339(&updated_at)
                    .map_err(BloraError::storage)?
                    .with_timezone(&Utc),
            });
        }
        Ok(records)
    }

    pub fn get_run_request(
        &self,
        session_id: &SessionId,
        request_id: &str,
    ) -> Result<Option<RunRequestRecord>> {
        let connection = self.lock();
        let row = connection
            .query_row(
                "SELECT prompt_hash, run_id, status, accepted_at, updated_at FROM run_requests WHERE session_id = ?1 AND request_id = ?2",
                params![session_id.as_str(), request_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, String>(4)?)),
            )
            .optional()
            .map_err(BloraError::storage)?;
        row.map(|(prompt_hash, run_id, status, accepted_at, updated_at)| {
            Ok(RunRequestRecord {
                session_id: session_id.clone(),
                request_id: request_id.to_owned(),
                prompt_hash,
                run_id,
                status,
                accepted_at: DateTime::parse_from_rfc3339(&accepted_at)
                    .map_err(BloraError::storage)?
                    .with_timezone(&Utc),
                updated_at: DateTime::parse_from_rfc3339(&updated_at)
                    .map_err(BloraError::storage)?
                    .with_timezone(&Utc),
            })
        })
        .transpose()
    }

    pub fn finish_run_request(
        &self,
        session_id: &SessionId,
        request_id: &str,
        run_id: Option<&str>,
        status: &str,
    ) -> Result<()> {
        self.lock()
            .execute(
                "UPDATE run_requests SET run_id = COALESCE(?3, run_id), status = ?4, updated_at = ?5 WHERE session_id = ?1 AND request_id = ?2",
                params![session_id.as_str(), request_id, run_id, status, Utc::now().to_rfc3339()],
            )
            .map_err(BloraError::storage)?;
        Ok(())
    }
}
