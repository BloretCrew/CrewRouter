// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

const SCHEMA_SQL: &str = include_str!("../schema.sql");

pub(super) fn initialize(conn: &Connection) -> Result<()> {
    // Run the idempotent schema even when a migration version is already
    // recorded: local v14 introduced the request ledger, while the remote
    // schema used v14 for column additions and advanced through v19.
    conn.execute_batch(SCHEMA_SQL)
        .map_err(BloraError::storage)?;
    let now = Utc::now().to_rfc3339();
    for version in [1, 2, 3] {
        record_migration(conn, version, &now)?;
    }
    let _ = conn.execute("ALTER TABLE tasks ADD COLUMN cron TEXT", []);
    for version in [4, 5, 6, 7] {
        record_migration(conn, version, &now)?;
    }
    let _ = conn.execute("ALTER TABLE sessions ADD COLUMN user_id TEXT", []);
    record_migration(conn, 8, &now)?;
    for statement in [
        "ALTER TABLE users ADD COLUMN passport_username TEXT",
        "ALTER TABLE users ADD COLUMN passport_nickname TEXT",
        "ALTER TABLE users ADD COLUMN passport_avatar TEXT",
        "ALTER TABLE users ADD COLUMN passport_email TEXT",
        "ALTER TABLE users ADD COLUMN passport_app_token TEXT",
        "ALTER TABLE users ADD COLUMN passport_refresh_token TEXT",
        "ALTER TABLE users ADD COLUMN passport_token_expires_at TEXT",
    ] {
        let _ = conn.execute(statement, []);
    }
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_passport_username ON users(passport_username)",
        [],
    )
    .map_err(BloraError::storage)?;
    for version in [9, 10, 11, 12] {
        record_migration(conn, version, &now)?;
    }
    crate::search::ensure_index(conn)?;
    record_migration(conn, 13, &now)?;
    let _ = conn.execute("ALTER TABLE sessions ADD COLUMN permission_mode TEXT", []);
    for statement in [
        "ALTER TABLE artifacts ADD COLUMN title TEXT",
        "ALTER TABLE artifacts ADD COLUMN mime TEXT",
        "ALTER TABLE artifacts ADD COLUMN size INTEGER",
        "ALTER TABLE artifacts ADD COLUMN sha256 TEXT",
        "ALTER TABLE artifacts ADD COLUMN updated_at TEXT",
        "ALTER TABLE artifacts ADD COLUMN deleted_at TEXT",
        "ALTER TABLE artifacts ADD COLUMN version INTEGER NOT NULL DEFAULT 1",
        "ALTER TABLE artifacts ADD COLUMN metadata TEXT",
    ] {
        let _ = conn.execute(statement, []);
    }
    for version in [14, 15, 16, 17] {
        record_migration(conn, version, &now)?;
    }
    let _ = conn.execute(
        "ALTER TABLE agents ADD COLUMN summary_delivered INTEGER NOT NULL DEFAULT 0",
        [],
    );
    record_migration(conn, 18, &now)?;
    let _ = conn.execute("ALTER TABLE team_tasks ADD COLUMN column_id TEXT", []);
    record_migration(conn, 19, &now)?;
    let _ = conn.execute("ALTER TABLE agents ADD COLUMN owner_pid INTEGER", []);
    record_migration(conn, 20, &now)?;
    let _ = conn.execute(
        "ALTER TABLE agents ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0",
        [],
    );
    record_migration(conn, 21, &now)?;
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(BloraError::storage)?;
    let has_workspace_read_only = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('agents') WHERE name = 'workspace_read_only')",
            [],
            |row| row.get::<_, bool>(0),
        )
        .map_err(BloraError::storage)?;
    if !has_workspace_read_only {
        tx.execute(
            "ALTER TABLE agents ADD COLUMN workspace_read_only INTEGER NOT NULL DEFAULT 0",
            [],
        )
        .map_err(BloraError::storage)?;
    }
    record_migration(&tx, 22, &now)?;
    let has_steer_agent = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('steers') WHERE name = 'agent_id')",
            [],
            |row| row.get::<_, bool>(0),
        )
        .map_err(BloraError::storage)?;
    if !has_steer_agent {
        tx.execute("ALTER TABLE steers ADD COLUMN agent_id TEXT", [])
            .map_err(BloraError::storage)?;
    }
    record_migration(&tx, 23, &now)?;
    let has_task_mock = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('tasks') WHERE name = 'mock')",
            [],
            |row| row.get::<_, bool>(0),
        )
        .map_err(BloraError::storage)?;
    if has_task_mock {
        tx.execute("ALTER TABLE tasks DROP COLUMN mock", [])
            .map_err(BloraError::storage)?;
    }
    record_migration(&tx, 24, &now)?;
    // The idempotent schema above creates web_access_settings for existing homes.
    record_migration(&tx, 25, &now)?;
    // Legacy raw `auto` was a bypass alias. Preserve the old session permission.
    for statement in [
        "UPDATE session_settings SET value='bypassPermissions' WHERE key='permission_mode' AND lower(trim(value))='auto'",
        "UPDATE session_settings SET value='default' WHERE key='permission.before_plan' AND lower(trim(value))='auto'",
        "UPDATE sessions SET permission_mode='bypassPermissions' WHERE lower(trim(permission_mode))='auto'",
    ] {
        tx.execute(
            &format!(
                "{statement} AND NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version=26)"
            ),
            [],
        )
        .map_err(BloraError::storage)?;
    }
    record_migration(&tx, 26, &now)?;
    // Extend steers in place so legacy writers (including agent steers) keep working.
    if !tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('steers') WHERE name = 'status')",
            [],
            |row| row.get::<_, bool>(0),
        )
        .map_err(BloraError::storage)?
    {
        tx.execute_batch(
            "ALTER TABLE steers ADD COLUMN mode TEXT NOT NULL DEFAULT 'steer';
             ALTER TABLE steers ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]';
             ALTER TABLE steers ADD COLUMN client_message_id TEXT NOT NULL DEFAULT '';
             ALTER TABLE steers ADD COLUMN owner_pid INTEGER;
             ALTER TABLE steers ADD COLUMN submission_hash TEXT;
             ALTER TABLE steers ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';
             UPDATE steers SET status='delivered' WHERE consumed_at IS NOT NULL;",
        )
        .map_err(BloraError::storage)?;
    }
    tx.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_steers_client_message
         ON steers(session_id, client_message_id) WHERE client_message_id <> '';
         CREATE INDEX IF NOT EXISTS idx_steers_claimed_owner ON steers(owner_pid) WHERE status='claimed';",
    )
    .map_err(BloraError::storage)?;
    record_migration(&tx, 27, &now)?;

    // Migration 28: team ownership and retry metadata used by the task board.
    ensure_column(&tx, "teams", "owner_session_id", "TEXT")?;
    ensure_column(&tx, "team_tasks", "dispatch_agent_id", "TEXT")?;
    ensure_column(&tx, "team_tasks", "attempt", "INTEGER NOT NULL DEFAULT 0")?;
    ensure_column(
        &tx,
        "team_tasks",
        "max_attempts",
        "INTEGER NOT NULL DEFAULT 3",
    )?;
    record_migration(&tx, 28, &now)?;

    // Migration 29: complete the Agent message columns on legacy inbox rows.
    for (column, definition) in [
        ("mode", "TEXT NOT NULL DEFAULT 'steer'"),
        ("attachments", "TEXT NOT NULL DEFAULT '[]'"),
        ("client_message_id", "TEXT NOT NULL DEFAULT ''"),
        ("owner_pid", "INTEGER"),
        ("submission_hash", "TEXT"),
        ("status", "TEXT NOT NULL DEFAULT 'pending'"),
        ("agent_id", "TEXT"),
        ("sender_session_id", "TEXT"),
        ("sender_agent_id", "TEXT"),
        ("target_agent_id", "TEXT"),
        ("message_team_id", "TEXT"),
        ("agent_message_key", "TEXT"),
        ("wake_requested", "INTEGER NOT NULL DEFAULT 0"),
        ("message_kind", "TEXT"),
        ("correlation_id", "TEXT"),
        ("rejection_reason", "TEXT"),
    ] {
        ensure_column(&tx, "steers", column, definition)?;
    }
    tx.execute(
        "UPDATE steers SET status='delivered'
         WHERE consumed_at IS NOT NULL AND status='pending'",
        [],
    )
    .map_err(BloraError::storage)?;
    record_migration(&tx, 29, &now)?;

    // Migration 30: indexes for Agent message delivery, pagination and dedupe.
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_steers_agent_target_status
         ON steers(target_agent_id, status, id) WHERE mode='agent_message';
         CREATE INDEX IF NOT EXISTS idx_steers_agent_session_status
         ON steers(session_id, mode, status, id);
         CREATE INDEX IF NOT EXISTS idx_steers_agent_sender_key
         ON steers(sender_session_id, target_agent_id, agent_message_key)
         WHERE mode='agent_message';
         CREATE INDEX IF NOT EXISTS idx_steers_agent_team
         ON steers(message_team_id) WHERE mode='agent_message';
         CREATE INDEX IF NOT EXISTS idx_steers_agent_pending_wake
         ON steers(status, wake_requested) WHERE mode='agent_message';
         CREATE INDEX IF NOT EXISTS idx_steers_agent_id ON steers(agent_id);",
    )
    .map_err(BloraError::storage)?;
    record_migration(&tx, 30, &now)?;

    // Migration 31: durable follow-up admission/terminal ledger.
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS agent_follow_up_tasks (
            id TEXT PRIMARY KEY,
            owner_session_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            child_session_id TEXT NOT NULL,
            run_id TEXT NOT NULL,
            request_key TEXT NOT NULL,
            input_hash TEXT NOT NULL,
            status TEXT NOT NULL,
            error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(owner_session_id, request_key)
         );
         CREATE INDEX IF NOT EXISTS idx_agent_follow_up_tasks_agent_run
         ON agent_follow_up_tasks(agent_id, run_id, status);",
    )
    .map_err(BloraError::storage)?;
    record_migration(&tx, 31, &now)?;
    inbox::recover_abandoned(&tx)?;
    tx.commit().map_err(BloraError::storage)
}

fn ensure_column(conn: &Connection, table: &str, column: &str, definition: &str) -> Result<()> {
    let exists = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
            params![table, column],
            |row| row.get::<_, bool>(0),
        )
        .map_err(BloraError::storage)?;
    if !exists {
        conn.execute(
            &format!("ALTER TABLE {table} ADD COLUMN {column} {definition}"),
            [],
        )
        .map_err(BloraError::storage)?;
    }
    Ok(())
}

fn record_migration(conn: &Connection, version: u32, now: &str) -> Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?1, ?2)",
        params![version, now],
    )
    .map_err(BloraError::storage)?;
    Ok(())
}
