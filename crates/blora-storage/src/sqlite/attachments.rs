use super::*;

impl SqliteStore {
    pub fn insert_attachment(
        &self,
        session_id: &SessionId,
        run_id: Option<&RunId>,
        attachment: &AttachmentRef,
    ) -> Result<()> {
        let conn = self.lock();
        conn.execute(
            "INSERT OR REPLACE INTO attachments
             (id, session_id, run_id, kind, mime, size, sha256, path, name, width, height, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                attachment.id,
                session_id.as_str(),
                run_id.map(RunId::as_str),
                attachment.kind,
                attachment.mime,
                i64::try_from(attachment.bytes).unwrap_or(i64::MAX),
                attachment.sha256,
                attachment.path,
                attachment.name,
                attachment.width.map(i64::from),
                attachment.height.map(i64::from),
                Utc::now().to_rfc3339()
            ],
        )
        .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn get_attachment(&self, id: &str) -> Result<Option<AttachmentRef>> {
        let conn = self.lock();
        conn.query_row(
            "SELECT id, kind, mime, name, path, sha256, size, width, height
             FROM attachments WHERE id = ?1",
            params![id],
            |row| {
                Ok(AttachmentRef {
                    id: row.get(0)?,
                    kind: row.get(1)?,
                    mime: row.get(2)?,
                    name: row.get(3)?,
                    path: row.get(4)?,
                    sha256: row.get(5)?,
                    bytes: row.get::<_, i64>(6)? as u64,
                    width: row.get::<_, Option<i64>>(7)?.map(|value| value as u32),
                    height: row.get::<_, Option<i64>>(8)?.map(|value| value as u32),
                })
            },
        )
        .optional()
        .map_err(BloraError::storage)
    }
}
