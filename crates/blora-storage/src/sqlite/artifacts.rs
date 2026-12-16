use super::*;

impl SqliteStore {
    pub fn insert_artifact(
        &self,
        id: &blora_types::ArtifactId,
        session_id: &SessionId,
        kind: &str,
        path: Option<&str>,
        content: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<()> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO artifacts (id, session_id, kind, path, content, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                id.as_str(),
                session_id.as_str(),
                kind,
                path,
                content,
                now.to_rfc3339()
            ],
        )
        .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn list_artifacts(&self, session_id: Option<&SessionId>) -> Result<Vec<ArtifactRecord>> {
        let conn = self.lock();
        let mut out = Vec::new();
        if let Some(session_id) = session_id {
            let mut stmt = conn
                .prepare(
                    "SELECT id, session_id, kind, path, content, title, mime, size, sha256,
                            COALESCE(updated_at, created_at), deleted_at,
                            COALESCE(version, 1), metadata, created_at
                     FROM artifacts
                     WHERE session_id = ?1 AND deleted_at IS NULL ORDER BY created_at DESC",
                )
                .map_err(BloraError::storage)?;
            let rows = stmt
                .query_map(params![session_id.as_str()], record_rows::artifact_row)
                .map_err(BloraError::storage)?;
            for row in rows {
                out.push(record_rows::row_to_artifact(
                    row.map_err(BloraError::storage)?,
                )?);
            }
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT id, session_id, kind, path, content, title, mime, size, sha256,
                            COALESCE(updated_at, created_at), deleted_at,
                            COALESCE(version, 1), metadata, created_at
                     FROM artifacts WHERE deleted_at IS NULL ORDER BY created_at DESC",
                )
                .map_err(BloraError::storage)?;
            let rows = stmt
                .query_map([], record_rows::artifact_row)
                .map_err(BloraError::storage)?;
            for row in rows {
                out.push(record_rows::row_to_artifact(
                    row.map_err(BloraError::storage)?,
                )?);
            }
        }
        Ok(out)
    }

    pub fn get_artifact(&self, id: &ArtifactId) -> Result<Option<ArtifactRecord>> {
        let conn = self.lock();
        conn.query_row(
            "SELECT id, session_id, kind, path, content, title, mime, size, sha256,
                    COALESCE(updated_at, created_at), deleted_at,
                    COALESCE(version, 1), metadata, created_at
             FROM artifacts WHERE id = ?1",
            params![id.as_str()],
            record_rows::artifact_row,
        )
        .optional()
        .map_err(BloraError::storage)?
        .map(record_rows::row_to_artifact)
        .transpose()
    }

    pub fn insert_artifact_record(&self, record: &ArtifactRecord) -> Result<()> {
        let conn = self.lock();
        conn.execute(
            "INSERT OR REPLACE INTO artifacts
             (id, session_id, kind, path, content, title, mime, size, sha256,
              updated_at, deleted_at, version, metadata, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                record.id.as_str(),
                record.session_id.as_str(),
                record.kind,
                record.path,
                record.content,
                record.title,
                record.mime,
                record.size.and_then(|value| i64::try_from(value).ok()),
                record.sha256,
                record.updated_at.to_rfc3339(),
                record.deleted_at.map(|value| value.to_rfc3339()),
                i64::from(record.version),
                record.metadata,
                record.created_at.to_rfc3339()
            ],
        )
        .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn update_artifact(
        &self,
        id: &ArtifactId,
        title: Option<&str>,
        content: Option<&str>,
        path: Option<&str>,
        mime: Option<&str>,
        size: Option<u64>,
        sha256: Option<&str>,
        metadata: Option<&str>,
    ) -> Result<bool> {
        let conn = self.lock();
        let changed = conn
            .execute(
                "UPDATE artifacts SET
                    title = COALESCE(?2, title),
                    content = COALESCE(?3, content),
                    path = COALESCE(?4, path),
                    mime = COALESCE(?5, mime),
                    size = COALESCE(?6, size),
                    sha256 = COALESCE(?7, sha256),
                    metadata = COALESCE(?8, metadata),
                    updated_at = ?9,
                    version = COALESCE(version, 1) + 1
                 WHERE id = ?1 AND deleted_at IS NULL",
                params![
                    id.as_str(),
                    title,
                    content,
                    path,
                    mime,
                    size.and_then(|value| i64::try_from(value).ok()),
                    sha256,
                    metadata,
                    Utc::now().to_rfc3339()
                ],
            )
            .map_err(BloraError::storage)?;
        Ok(changed > 0)
    }

    pub fn delete_artifact(&self, id: &ArtifactId) -> Result<bool> {
        let conn = self.lock();
        let changed = conn
            .execute(
                "UPDATE artifacts SET deleted_at = ?2, updated_at = ?2
                 WHERE id = ?1 AND deleted_at IS NULL",
                params![id.as_str(), Utc::now().to_rfc3339()],
            )
            .map_err(BloraError::storage)?;
        Ok(changed > 0)
    }
}
