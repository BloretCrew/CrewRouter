// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_types::{BloraError, Result};
use rusqlite::OptionalExtension;

use crate::SqliteStore;

pub(crate) fn migrate_shadow_evaluation_labels(conn: &rusqlite::Connection) -> Result<()> {
    let has_table: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='permission_shadow_evaluations')",
            [],
            |row| row.get(0),
        )
        .map_err(BloraError::storage)?;
    if !has_table {
        return Ok(());
    }
    let has_column: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('permission_shadow_evaluations') WHERE name='human_verdict')",
            [],
            |row| row.get(0),
        )
        .map_err(BloraError::storage)?;
    if !has_column {
        conn.execute(
            "ALTER TABLE permission_shadow_evaluations ADD COLUMN human_verdict TEXT",
            [],
        )
        .map_err(BloraError::storage)?;
    }
    Ok(())
}

/// Provider/model a workspace remembers for its next new session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkspaceDefault {
    pub provider: String,
    pub model: String,
}

/// Sanitized, non-authoritative record from an opt-in permission shadow review.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShadowEvaluationRecord {
    pub candidate_id: String,
    pub capability: String,
    pub policy_decision: String,
    pub shadow_verdict: String,
    pub provider: String,
    pub model: String,
    pub elapsed_ms: u64,
    pub policy_version: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct ShadowEvaluationSummary {
    pub candidate_id: String,
    pub capability: String,
    pub shadow_verdict: String,
    pub human_verdict: Option<String>,
    pub provider: String,
    pub model: String,
    pub elapsed_ms: u64,
    pub policy_version: u32,
    pub created_at: String,
}

impl SqliteStore {
    pub fn tui_shadow_evaluation(&self) -> Result<bool> {
        self.lock()
            .query_row(
                "SELECT value FROM tui_preferences WHERE key = 'permission-shadow-evaluation'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map(|value| value.unwrap_or(false))
            .map_err(BloraError::storage)
    }

    pub fn set_tui_shadow_evaluation(&self, enabled: bool) -> Result<()> {
        self.lock()
            .execute(
                "INSERT INTO tui_preferences (key, value) VALUES ('permission-shadow-evaluation', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [enabled],
            )
            .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn record_shadow_evaluation(&self, record: &ShadowEvaluationRecord) -> Result<()> {
        if record.candidate_id.len() != 16
            || !record
                .candidate_id
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
            || !matches!(record.capability.as_str(), "shell" | "web" | "mcp")
            || !matches!(record.policy_decision.as_str(), "ask")
            || !matches!(
                record.shadow_verdict.as_str(),
                "allow" | "deny" | "ask" | "error"
            )
            || record.provider.len() > 80
            || record.model.len() > 120
        {
            return Err(BloraError::storage("invalid shadow evaluation record"));
        }
        self.lock()
            .execute(
                "INSERT INTO permission_shadow_evaluations
                 (candidate_id, capability, policy_decision, shadow_verdict, provider, model, elapsed_ms, policy_version, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                rusqlite::params![
                    record.candidate_id,
                    record.capability,
                    record.policy_decision,
                    record.shadow_verdict,
                    record.provider,
                    record.model,
                    record.elapsed_ms.min(i64::MAX as u64) as i64,
                    record.policy_version,
                    chrono::Utc::now().to_rfc3339(),
                ],
            )
            .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn clear_shadow_evaluations_before(&self, before: &str) -> Result<usize> {
        self.lock()
            .execute(
                "DELETE FROM permission_shadow_evaluations WHERE created_at < ?1",
                [before],
            )
            .map_err(BloraError::storage)
    }

    pub fn list_shadow_evaluations(&self, limit: usize) -> Result<Vec<ShadowEvaluationSummary>> {
        let conn = self.lock();
        let mut statement = conn.prepare(
            "SELECT candidate_id, capability, shadow_verdict, human_verdict, provider, model, elapsed_ms, policy_version, created_at
             FROM permission_shadow_evaluations ORDER BY id DESC LIMIT ?1",
        ).map_err(BloraError::storage)?;
        let rows = statement
            .query_map([limit.clamp(1, 500) as i64], |row| {
                Ok(ShadowEvaluationSummary {
                    candidate_id: row.get(0)?,
                    capability: row.get(1)?,
                    shadow_verdict: row.get(2)?,
                    human_verdict: row.get(3)?,
                    provider: row.get(4)?,
                    model: row.get(5)?,
                    elapsed_ms: row.get::<_, i64>(6)?.max(0) as u64,
                    policy_version: row.get::<_, i64>(7)?.max(0) as u32,
                    created_at: row.get(8)?,
                })
            })
            .map_err(BloraError::storage)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(BloraError::storage)
    }

    pub fn label_shadow_evaluation(&self, candidate_id: &str, verdict: &str) -> Result<()> {
        if !matches!(verdict, "allow" | "deny" | "ask") || candidate_id.len() != 16 {
            return Err(BloraError::storage("invalid shadow evaluation label"));
        }
        let changed = self.lock().execute(
            "UPDATE permission_shadow_evaluations SET human_verdict = ?2 WHERE candidate_id = ?1",
            rusqlite::params![candidate_id, verdict],
        ).map_err(BloraError::storage)?;
        if changed == 0 {
            return Err(BloraError::storage("shadow evaluation not found"));
        }
        Ok(())
    }

    pub fn web_access(&self, owner: &str, workspace: &str) -> Result<Option<(u64, String)>> {
        self.lock()
            .query_row(
                "SELECT version, settings FROM web_access_settings WHERE owner = ?1 AND workspace = ?2",
                [owner, workspace],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(BloraError::storage)
    }

    pub fn set_web_access(
        &self,
        owner: &str,
        workspace: &str,
        expected: u64,
        settings: &str,
    ) -> Result<u64> {
        // Keep the comparison and write in one statement even across independent connections.
        let conn = self.lock();
        let changed = if expected == 0 {
            conn.execute(
                "INSERT INTO web_access_settings (owner, workspace, version, settings)
                 VALUES (?1, ?2, 1, ?3) ON CONFLICT(owner, workspace) DO NOTHING",
                [owner, workspace, settings],
            )
        } else {
            // Bound the increment to SQLite's signed INTEGER range.
            let next = i64::try_from(expected)
                .ok()
                .and_then(|v| v.checked_add(1))
                .ok_or_else(|| BloraError::storage("web access version out of range"))?;
            conn.execute(
                "UPDATE web_access_settings SET settings = ?3, version = ?4
                 WHERE owner = ?1 AND workspace = ?2 AND version = ?5",
                rusqlite::params![owner, workspace, settings, next, expected],
            )
        }
        .map_err(BloraError::storage)?;
        if changed == 0 {
            return Err(BloraError::storage("web access version conflict"));
        }
        Ok(expected + 1)
    }

    pub fn tui_editor_workspace(&self, workspace: &str) -> Result<Option<String>> {
        self.lock()
            .query_row(
                "SELECT state FROM tui_editor_workspaces WHERE workspace = ?1",
                [workspace],
                |row| row.get(0),
            )
            .optional()
            .map_err(BloraError::storage)
    }
    pub fn set_tui_editor_workspace(&self, workspace: &str, state: &str) -> Result<()> {
        self.lock().execute(
            "INSERT INTO tui_editor_workspaces (workspace, state) VALUES (?1, ?2) ON CONFLICT(workspace) DO UPDATE SET state = excluded.state",
            [workspace, state],
        ).map_err(BloraError::storage)?;
        Ok(())
    }
    pub fn tui_reduce_motion(&self) -> Result<bool> {
        self.lock()
            .query_row(
                "SELECT value FROM tui_preferences WHERE key = 'reduce-motion'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map(|value| value.unwrap_or(false))
            .map_err(BloraError::storage)
    }
    pub fn set_tui_reduce_motion(&self, enabled: bool) -> Result<()> {
        self.lock().execute("INSERT INTO tui_preferences (key, value) VALUES ('reduce-motion', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [enabled]).map_err(BloraError::storage)?;
        Ok(())
    }
    pub fn tui_message_roles(&self) -> Result<bool> {
        self.lock()
            .query_row(
                "SELECT value FROM tui_preferences WHERE key = 'message-roles'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map(|value| value.unwrap_or(true))
            .map_err(BloraError::storage)
    }

    pub fn set_tui_message_roles(&self, enabled: bool) -> Result<()> {
        self.lock()
            .execute(
                "INSERT INTO tui_preferences (key, value) VALUES ('message-roles', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [enabled],
            )
            .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn tui_permission_mode(&self) -> Result<Option<String>> {
        self.lock()
            .query_row(
                "SELECT value FROM tui_text_preferences WHERE key = 'permission-mode'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(BloraError::storage)
    }

    pub fn set_tui_permission_mode(&self, mode: &str) -> Result<()> {
        self.lock()
            .execute(
                "INSERT INTO tui_text_preferences (key, value) VALUES ('permission-mode', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [mode],
            )
            .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn tui_workspace_default(&self, workspace: &str) -> Result<Option<WorkspaceDefault>> {
        self.lock()
            .query_row(
                "SELECT provider, model FROM tui_workspace_defaults WHERE workspace = ?1",
                [workspace],
                |row| {
                    Ok(WorkspaceDefault {
                        provider: row.get(0)?,
                        model: row.get(1)?,
                    })
                },
            )
            .optional()
            .map_err(BloraError::storage)
    }
    pub fn set_tui_workspace_default(
        &self,
        workspace: &str,
        provider: &str,
        model: &str,
    ) -> Result<()> {
        self.lock().execute(
            "INSERT INTO tui_workspace_defaults (workspace, provider, model) VALUES (?1, ?2, ?3)
             ON CONFLICT(workspace) DO UPDATE SET provider = excluded.provider, model = excluded.model",
            [workspace, provider, model],
        ).map_err(BloraError::storage)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    use crate::{InMemoryStore, RuntimeStore};

    fn check_web_access(store: &dyn RuntimeStore) {
        let allow = r#"{"search":true}"#;
        let deny = r#"{"search":false}"#;
        assert_eq!(store.web_access("alice", "/a").unwrap(), None);
        assert!(store.set_web_access("alice", "/a", 1, allow).is_err());
        assert_eq!(store.set_web_access("alice", "/a", 0, allow).unwrap(), 1);
        assert!(store.set_web_access("alice", "/a", 0, deny).is_err());
        for (owner, workspace) in [("bob", "/a"), ("alice", "/b")] {
            assert_eq!(store.web_access(owner, workspace).unwrap(), None);
            assert_eq!(store.set_web_access(owner, workspace, 0, deny).unwrap(), 1);
        }
        assert_eq!(
            store.web_access("alice", "/a").unwrap(),
            Some((1, allow.into()))
        );
        assert_eq!(store.set_web_access("alice", "/a", 1, deny).unwrap(), 2);
        assert!(store.set_web_access("alice", "/a", 1, allow).is_err());
        assert!(
            store
                .set_web_access("alice", "/a", u64::MAX, allow)
                .is_err()
        );
        assert_eq!(
            store.web_access("alice", "/a").unwrap(),
            Some((2, deny.into()))
        );
    }

    #[test]
    fn web_access_is_scoped_and_versioned_in_memory() {
        check_web_access(&InMemoryStore::new().unwrap());
    }

    #[test]
    fn web_access_rejects_stale_connections_and_survives_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("access.sqlite");
        {
            let store = SqliteStore::open(&path).unwrap();
            let other = SqliteStore::open(&path).unwrap();
            check_web_access(&store);
            let (version, _) = other.web_access("alice", "/a").unwrap().unwrap();
            assert_eq!(
                store.set_web_access("alice", "/a", version, "{}").unwrap(),
                3
            );
            assert!(
                other
                    .set_web_access("alice", "/a", version, r#"{"search":true}"#)
                    .is_err()
            );
        }
        let store = SqliteStore::open(&path).unwrap();
        assert_eq!(
            store.web_access("alice", "/a").unwrap(),
            Some((3, "{}".into()))
        );
    }

    #[test]
    fn editor_workspaces_are_independent_and_survive_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("editor.sqlite");
        let store = SqliteStore::open(&path).unwrap();
        assert_eq!(store.tui_editor_workspace("a").unwrap(), None);
        store.set_tui_editor_workspace("a", "first").unwrap();
        store.set_tui_editor_workspace("b", "second").unwrap();
        store.set_tui_editor_workspace("a", "updated").unwrap();
        drop(store);
        let store = SqliteStore::open(&path).unwrap();
        assert_eq!(
            store.tui_editor_workspace("a").unwrap().as_deref(),
            Some("updated")
        );
        assert_eq!(
            store.tui_editor_workspace("b").unwrap().as_deref(),
            Some("second")
        );
    }
    #[test]
    fn permission_mode_preference_round_trips_and_survives_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("permission.sqlite");
        let store = SqliteStore::open(&path).unwrap();
        assert_eq!(store.tui_permission_mode().unwrap(), None);
        store.set_tui_permission_mode("auto").unwrap();
        drop(store);
        let store = SqliteStore::open(&path).unwrap();
        assert_eq!(
            store.tui_permission_mode().unwrap().as_deref(),
            Some("auto")
        );
        store.set_tui_permission_mode("acceptEdits").unwrap();
        assert_eq!(
            store.tui_permission_mode().unwrap().as_deref(),
            Some("acceptEdits")
        );
    }

    #[test]
    fn shadow_evaluation_is_opt_in_validated_and_clearable() {
        let store = SqliteStore::open_in_memory().unwrap();
        assert!(!store.tui_shadow_evaluation().unwrap());
        store.set_tui_shadow_evaluation(true).unwrap();
        assert!(store.tui_shadow_evaluation().unwrap());
        let record = ShadowEvaluationRecord {
            candidate_id: "0123456789abcdef".to_owned(),
            capability: "shell".to_owned(),
            policy_decision: "ask".to_owned(),
            shadow_verdict: "allow".to_owned(),
            provider: "test-provider".to_owned(),
            model: "test-model".to_owned(),
            elapsed_ms: 12,
            policy_version: 1,
        };
        store.record_shadow_evaluation(&record).unwrap();
        assert!(store.record_shadow_evaluation(&record).is_err());
        let bad = ShadowEvaluationRecord {
            candidate_id: "not-a-digest".to_owned(),
            ..record
        };
        assert!(store.record_shadow_evaluation(&bad).is_err());
        assert_eq!(
            store.list_shadow_evaluations(10).unwrap()[0].human_verdict,
            None
        );
        store
            .label_shadow_evaluation(&record.candidate_id, "deny")
            .unwrap();
        assert_eq!(
            store.list_shadow_evaluations(10).unwrap()[0]
                .human_verdict
                .as_deref(),
            Some("deny")
        );
        assert!(
            store
                .label_shadow_evaluation(&record.candidate_id, "invalid")
                .is_err()
        );
        assert_eq!(
            store
                .clear_shadow_evaluations_before("9999-01-01T00:00:00Z")
                .unwrap(),
            1
        );
    }

    #[test]
    fn shadow_label_column_migration_is_idempotent_for_legacy_table() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE permission_shadow_evaluations (
                id INTEGER PRIMARY KEY, candidate_id TEXT NOT NULL UNIQUE,
                capability TEXT NOT NULL, policy_decision TEXT NOT NULL,
                shadow_verdict TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
                elapsed_ms INTEGER NOT NULL, policy_version INTEGER NOT NULL, created_at TEXT NOT NULL
            );",
        )
        .unwrap();
        migrate_shadow_evaluation_labels(&conn).unwrap();
        migrate_shadow_evaluation_labels(&conn).unwrap();
        let has_column: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('permission_shadow_evaluations') WHERE name='human_verdict')",
            [],
            |row| row.get(0),
        ).unwrap();
        assert!(has_column);
    }

    #[test]
    fn opening_store_migrates_legacy_shadow_table_before_it_is_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy-shadow.sqlite");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE permission_shadow_evaluations (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, candidate_id TEXT NOT NULL UNIQUE,
                    capability TEXT NOT NULL, policy_decision TEXT NOT NULL,
                    shadow_verdict TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
                    elapsed_ms INTEGER NOT NULL, policy_version INTEGER NOT NULL, created_at TEXT NOT NULL
                );",
            )
            .unwrap();
        }

        let store = SqliteStore::open(&path).unwrap();
        assert!(store.list_shadow_evaluations(10).unwrap().is_empty());
        drop(store);
        let reopened = SqliteStore::open(&path).unwrap();
        assert!(reopened.list_shadow_evaluations(10).unwrap().is_empty());
    }

    #[test]
    fn message_roles_default_to_visible_and_survive_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.sqlite");
        let store = SqliteStore::open(&path).unwrap();
        assert!(store.tui_message_roles().unwrap());
        store.set_tui_message_roles(false).unwrap();
        drop(store);
        let store = SqliteStore::open(&path).unwrap();
        assert!(!store.tui_message_roles().unwrap());
        store.set_tui_message_roles(true).unwrap();
        assert!(store.tui_message_roles().unwrap());
    }
    #[test]
    fn workspace_defaults_are_independent_and_survive_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("workspace-defaults.sqlite");
        let store = SqliteStore::open(&path).unwrap();
        assert_eq!(store.tui_workspace_default("a").unwrap(), None);
        store
            .set_tui_workspace_default("/work/a", "crewrouter", "model-one")
            .unwrap();
        store
            .set_tui_workspace_default("/work/b", "blora", "blora")
            .unwrap();
        store
            .set_tui_workspace_default("/work/a", "openai", "gpt-x")
            .unwrap();
        drop(store);
        let store = SqliteStore::open(&path).unwrap();
        assert_eq!(
            store.tui_workspace_default("/work/a").unwrap(),
            Some(WorkspaceDefault {
                provider: "openai".to_owned(),
                model: "gpt-x".to_owned(),
            })
        );
        assert_eq!(
            store.tui_workspace_default("/work/b").unwrap(),
            Some(WorkspaceDefault {
                provider: "blora".to_owned(),
                model: "blora".to_owned(),
            })
        );
        assert_eq!(store.tui_workspace_default("/work/c").unwrap(), None);
    }
    #[test]
    fn reduced_editor_motion_survives_restart() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("motion.sqlite");
        let store = SqliteStore::open(&path).unwrap();
        assert!(!store.tui_reduce_motion().unwrap());
        store.set_tui_reduce_motion(true).unwrap();
        drop(store);
        assert!(
            SqliteStore::open(&path)
                .unwrap()
                .tui_reduce_motion()
                .unwrap()
        );
    }
}
