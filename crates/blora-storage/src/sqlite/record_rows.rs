use super::*;

type GoalRow = (
    String,
    String,
    Option<String>,
    String,
    Option<String>,
    String,
    i64,
    i64,
    Option<String>,
    String,
    String,
);

pub(super) fn goal_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<GoalRow> {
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
    ))
}

pub(super) fn row_to_goal(row: GoalRow) -> Result<GoalRecord> {
    let (
        id,
        session_id,
        parent_goal_id,
        title,
        description,
        status,
        priority,
        progress,
        due_at,
        created_at,
        updated_at,
    ) = row;
    Ok(GoalRecord {
        id: blora_types::GoalId::parse(&id)?,
        session_id: SessionId::parse(&session_id)?,
        parent_goal_id: parent_goal_id
            .map(|value| blora_types::GoalId::parse(&value))
            .transpose()?,
        title,
        description,
        status,
        priority,
        progress,
        due_at: due_at.map(|value| parse_time(&value)).transpose()?,
        created_at: parse_time(&created_at)?,
        updated_at: parse_time(&updated_at)?,
    })
}

type ArtifactRow = (
    String,
    String,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<i64>,
    Option<String>,
    String,
    Option<String>,
    i64,
    Option<String>,
    String,
);

pub(super) fn artifact_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ArtifactRow> {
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

pub(super) fn row_to_artifact(row: ArtifactRow) -> Result<ArtifactRecord> {
    let (
        id,
        session_id,
        kind,
        path,
        content,
        title,
        mime,
        size,
        sha256,
        updated_at,
        deleted_at,
        version,
        metadata,
        created_at,
    ) = row;
    Ok(ArtifactRecord {
        id: ArtifactId::parse(&id)?,
        session_id: SessionId::parse(&session_id)?,
        kind,
        path,
        content,
        title,
        mime,
        size: size.and_then(|value| u64::try_from(value).ok()),
        sha256,
        updated_at: parse_time(&updated_at)?,
        deleted_at: deleted_at.map(|value| parse_time(&value)).transpose()?,
        version: u32::try_from(version).unwrap_or(1),
        metadata,
        created_at: parse_time(&created_at)?,
    })
}
