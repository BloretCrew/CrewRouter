// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session summary queries and row decoding.

use super::*;
use crate::WorkspaceRecord;
use rusqlite::OptionalExtension;

impl SqliteStore {
    pub fn queue_steer(&self, session_id: &SessionId, message: &str) -> Result<()> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO steers (session_id, message, created_at) VALUES (?1, ?2, ?3)",
            params![session_id.as_str(), message, Utc::now().to_rfc3339()],
        )
        .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn take_steers(&self, session_id: &SessionId) -> Result<Vec<String>> {
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let pending: Vec<(i64, String)> = {
            let mut stmt = tx
                .prepare(
                    "SELECT id, message FROM steers WHERE session_id = ?1 AND consumed_at IS NULL
                     AND mode = 'steer' AND status = 'pending'
                     AND NOT EXISTS (SELECT 1 FROM session_settings WHERE session_id = ?1
                                     AND key = 'inbox.paused' AND value = 'true') ORDER BY id ASC",
                )
                .map_err(BloraError::storage)?;
            let rows = stmt
                .query_map(params![session_id.as_str()], |row| {
                    Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(BloraError::storage)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(BloraError::storage)?);
            }
            out
        };
        let now = Utc::now().to_rfc3339();
        for (id, _) in &pending {
            tx.execute(
                "UPDATE steers SET consumed_at = ?1, status = 'delivered' WHERE id = ?2",
                params![now, id],
            )
            .map_err(BloraError::storage)?;
        }
        tx.commit().map_err(BloraError::storage)?;
        Ok(pending.into_iter().map(|(_, message)| message).collect())
    }

    pub fn create_session(&self, spec: CreateSession) -> Result<SessionId> {
        let session_id = SessionId::generate();
        let now = self.clock.now();
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(BloraError::storage)?;
        tx.execute(
            "INSERT INTO sessions (id, title, workspace_path, mode, status, parent_session_id, created_at, updated_at, user_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
                     (SELECT user_id FROM sessions WHERE id = ?6))",
            params![
                session_id.as_str(),
                spec.title,
                spec.workspace_path,
                spec.mode.as_str(),
                SessionStatus::Active.as_str(),
                spec.parent_session_id.as_ref().map(SessionId::as_str),
                now.to_rfc3339(),
                now.to_rfc3339(),
            ],
        )
        .map_err(BloraError::storage)?;
        let envelope = EventEnvelope::from_new(
            NewEvent::new(
                session_id.clone(),
                KnownPayload::SessionCreated(SessionCreated {
                    title: spec.title.clone(),
                    workspace_path: spec.workspace_path.clone(),
                    mode: spec.mode,
                    parent_session_id: spec.parent_session_id.clone(),
                }),
            ),
            1,
            &self.clock,
        )?;
        event_store::insert_event(&tx, &envelope)?;
        tx.execute(
            "INSERT INTO workspaces (path, last_session_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?3)
             ON CONFLICT(path) DO UPDATE SET last_session_id = excluded.last_session_id, updated_at = excluded.updated_at",
            params![spec.workspace_path, session_id.as_str(), now.to_rfc3339()],
        )
        .map_err(BloraError::storage)?;
        tx.commit().map_err(BloraError::storage)?;
        Ok(session_id)
    }
}

impl SqliteStore {
    pub fn session_workspace_path(&self, session_id: &SessionId) -> Result<String> {
        self.lock()
            .query_row(
                "SELECT workspace_path FROM sessions WHERE id = ?1",
                params![session_id.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(BloraError::storage)?
            .ok_or_else(|| BloraError::SessionNotFound(session_id.to_string()))
    }

    pub fn session_parent(&self, session_id: &SessionId) -> Result<Option<SessionId>> {
        let conn = self.lock();
        let parent: Option<Option<String>> = conn
            .query_row(
                "SELECT parent_session_id FROM sessions WHERE id = ?1",
                params![session_id.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(BloraError::storage)?;
        match parent.flatten() {
            Some(id) => Ok(Some(SessionId::parse(&id)?)),
            None => Ok(None),
        }
    }

    pub fn archive_session(&self, session_id: &SessionId, now: DateTime<Utc>) -> Result<()> {
        let conn = self.lock();
        let changed = conn
            .execute(
                "UPDATE sessions SET status = 'archived', updated_at = ?1 WHERE id = ?2",
                params![now.to_rfc3339(), session_id.as_str()],
            )
            .map_err(BloraError::storage)?;
        if changed == 0 {
            return Err(BloraError::SessionNotFound(session_id.to_string()));
        }
        Ok(())
    }

    pub fn prune_empty_sessions(&self, keep: Option<&SessionId>) -> Result<usize> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(BloraError::storage)?;
        let ids: Vec<String> = {
            let mut stmt = tx
                .prepare(
                    "SELECT s.id
                     FROM sessions s
                     WHERE (?1 IS NULL OR s.id != ?1)
                       AND s.parent_session_id IS NULL
                       AND s.title IS NULL
                       AND NOT EXISTS (
                           SELECT 1 FROM events e
                           WHERE e.session_id = s.id
                             AND (e.sequence > 1 OR e.event_type != 'session.created')
                       )
                       AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.session_id = s.id)
                       AND NOT EXISTS (SELECT 1 FROM run_requests rr WHERE rr.session_id = s.id)
                       AND NOT EXISTS (SELECT 1 FROM checkpoints cp WHERE cp.session_id = s.id)
                       AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.session_id = s.id)
                       AND NOT EXISTS (SELECT 1 FROM subagents sa WHERE sa.session_id = s.id)
                       AND NOT EXISTS (SELECT 1 FROM approvals ap WHERE ap.session_id = s.id)
                       AND NOT EXISTS (SELECT 1 FROM session_files sf WHERE sf.session_id = s.id)
                       AND NOT EXISTS (SELECT 1 FROM todos td WHERE td.session_id = s.id)
                       AND NOT EXISTS (SELECT 1 FROM workflows wf WHERE wf.session_id = s.id)
                       AND NOT EXISTS (SELECT 1 FROM steers st WHERE st.session_id = s.id)
                       AND NOT EXISTS (SELECT 1 FROM sessions child WHERE child.parent_session_id = s.id)",
                )
                .map_err(BloraError::storage)?;
            let rows = stmt
                .query_map(params![keep.map(SessionId::as_str)], |row| {
                    row.get::<_, String>(0)
                })
                .map_err(BloraError::storage)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(BloraError::storage)?);
            }
            out
        };
        let mut removed = 0usize;
        for id in &ids {
            tx.execute(
                "UPDATE workspaces SET last_session_id = NULL WHERE last_session_id = ?1",
                params![id],
            )
            .map_err(BloraError::storage)?;
            tx.execute("DELETE FROM events WHERE session_id = ?1", params![id])
                .map_err(BloraError::storage)?;
            removed += tx
                .execute("DELETE FROM sessions WHERE id = ?1", params![id])
                .map_err(BloraError::storage)?;
        }
        tx.commit().map_err(BloraError::storage)?;
        Ok(removed)
    }

    pub fn list_sessions(&self) -> Result<Vec<SessionSummary>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT s.id,
                        s.parent_session_id,
                        COALESCE((SELECT json_extract(e.payload, '$.title') FROM events e
                                  WHERE e.session_id = s.id AND e.event_type = 'session.title.changed'
                                  ORDER BY e.sequence DESC LIMIT 1), s.title),
                        s.workspace_path, s.mode, s.status, s.updated_at,
                        COALESCE((SELECT MAX(sequence) FROM events e WHERE e.session_id = s.id), 0),
                        CASE
                            WHEN (SELECT latest.status FROM run_requests latest
                                  WHERE latest.session_id = s.id
                                  ORDER BY latest.accepted_at DESC, latest.request_id DESC LIMIT 1) = 'interrupted'
                              OR EXISTS (
                                  SELECT 1 FROM run_requests rr
                                  WHERE rr.session_id = s.id AND rr.status = 'interrupted'
                                    AND rr.run_id = (SELECT r.id FROM runs r WHERE r.session_id = s.id
                                                     ORDER BY r.created_at DESC, r.id DESC LIMIT 1)
                              ) THEN 'interrupted'
                            WHEN EXISTS (
                                SELECT 1 FROM events approval
                                WHERE approval.session_id = s.id
                                  AND approval.event_type = 'approval.requested'
                                  AND approval.run_id = (SELECT r.id FROM runs r WHERE r.session_id = s.id
                                                         ORDER BY r.created_at DESC, r.id DESC LIMIT 1)
                                  AND NOT EXISTS (
                                      SELECT 1 FROM events resolved
                                      WHERE resolved.session_id = s.id
                                        AND resolved.run_id = approval.run_id
                                        AND resolved.event_type = 'approval.resolved'
                                        AND resolved.sequence > approval.sequence
                                  )
                            ) THEN 'waiting_approval'
                            WHEN EXISTS (
                                SELECT 1 FROM events requested
                                WHERE requested.session_id = s.id
                                  AND requested.event_type = 'input.requested'
                                  AND requested.run_id = (SELECT r.id FROM runs r WHERE r.session_id = s.id
                                                          ORDER BY r.created_at DESC, r.id DESC LIMIT 1)
                                  AND NOT EXISTS (
                                      SELECT 1 FROM events provided
                                      WHERE provided.session_id = s.id
                                        AND provided.run_id = requested.run_id
                                        AND provided.event_type = 'input.provided'
                                        AND json_extract(provided.payload, '$.request_id') =
                                            json_extract(requested.payload, '$.request_id')
                                        AND provided.sequence > requested.sequence
                                  )
                            ) THEN 'waiting_input'
                            ELSE (SELECT r.status FROM runs r WHERE r.session_id = s.id
                                  ORDER BY r.created_at DESC, r.id DESC LIMIT 1)
                        END
                 FROM sessions s
                 ORDER BY s.updated_at DESC",
            )
            .map_err(BloraError::storage)?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, i64>(7)?,
                    row.get::<_, Option<String>>(8)?,
                ))
            })
            .map_err(BloraError::storage)?;
        let mut out = Vec::new();
        for row in rows {
            let (
                id,
                parent_session_id,
                title,
                workspace_path,
                mode,
                status,
                updated_at,
                last_sequence,
                latest_run_status,
            ) = row.map_err(BloraError::storage)?;
            out.push(SessionSummary {
                id: SessionId::parse(&id)?,
                parent_session_id: parent_session_id
                    .as_deref()
                    .map(SessionId::parse)
                    .transpose()?,
                title,
                workspace_path,
                mode: Mode::parse(&mode)?,
                status: SessionStatus::parse(&status)?,
                updated_at: parse_time(&updated_at)?,
                last_sequence: u64::try_from(last_sequence).unwrap_or(0),
                latest_run_status,
            });
        }
        Ok(out)
    }
}

impl SqliteStore {
    pub fn list_workspaces(&self) -> Result<Vec<WorkspaceRecord>> {
        let conn = self.lock();
        let mut statement = conn
            .prepare(
                "SELECT path, last_session_id, created_at, updated_at
                 FROM workspaces ORDER BY updated_at DESC",
            )
            .map_err(BloraError::storage)?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(BloraError::storage)?;
        let mut out = Vec::new();
        for row in rows {
            let (path, last_session_id, created_at, updated_at) =
                row.map_err(BloraError::storage)?;
            out.push(WorkspaceRecord {
                path,
                last_session_id: last_session_id
                    .map(|id| SessionId::parse(&id))
                    .transpose()?,
                created_at: DateTime::parse_from_rfc3339(&created_at)
                    .map_err(BloraError::storage)?
                    .with_timezone(&Utc),
                updated_at: DateTime::parse_from_rfc3339(&updated_at)
                    .map_err(BloraError::storage)?
                    .with_timezone(&Utc),
            });
        }
        Ok(out)
    }

    pub fn add_workspace(&self, path: &str, now: DateTime<Utc>) -> Result<()> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO workspaces (path, last_session_id, created_at, updated_at)
             VALUES (?1, NULL, ?2, ?2)
             ON CONFLICT(path) DO UPDATE SET updated_at = excluded.updated_at",
            params![path, now.to_rfc3339()],
        )
        .map_err(BloraError::storage)?;
        Ok(())
    }
}
