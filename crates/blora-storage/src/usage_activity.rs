// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Read-only usage aggregation queries over canonical usage records.

use super::{SessionSpan, SqliteStore, UsageActivity, UsageSample, UsageTotals};
use crate::sqlite::parse_time;
use blora_types::BloraError;
use blora_types::Result;
use chrono::NaiveDate;
use rusqlite::params;

impl SqliteStore {
    pub fn usage_totals(&self, session_id: Option<&blora_types::SessionId>) -> Result<UsageTotals> {
        let conn = self.lock();
        let (input, output, cached): (i64, i64, i64) = if let Some(session_id) = session_id {
            conn.query_row(
                "SELECT COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0), COALESCE(SUM(cached_tokens),0)
                 FROM provider_usage WHERE session_id = ?1",
                params![session_id.as_str()],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(BloraError::storage)?
        } else {
            conn.query_row(
                "SELECT COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0), COALESCE(SUM(cached_tokens),0)
                 FROM provider_usage",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(BloraError::storage)?
        };
        Ok(UsageTotals {
            input_tokens: u64::try_from(input).unwrap_or(0),
            output_tokens: u64::try_from(output).unwrap_or(0),
            cached_tokens: u64::try_from(cached).unwrap_or(0),
        })
    }

    /// Daily usage joined to run models, plus every session’s lifetime.
    pub fn usage_activity(&self) -> Result<UsageActivity> {
        self.usage_activity_for_user(None, 100_000)
    }

    pub fn usage_activity_for_user(
        &self,
        user_id: Option<&str>,
        limit: usize,
    ) -> Result<UsageActivity> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT substr(u.created_at, 1, 10),
                        COALESCE(r.model, ''),
                        u.session_id,
                        SUM(u.input_tokens),
                        SUM(u.output_tokens),
                        SUM(u.cached_tokens)
                 FROM provider_usage u
                 JOIN sessions s ON s.id = u.session_id
                 LEFT JOIN runs r ON r.id = u.run_id
                 WHERE (?1 IS NULL OR s.user_id = ?1)
                 GROUP BY 1, 2, 3
                 ORDER BY 1, 2, 3
                 LIMIT ?2",
            )
            .map_err(BloraError::storage)?;
        let rows = stmt
            .query_map(
                params![user_id, i64::try_from(limit).unwrap_or(i64::MAX)],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, i64>(5)?,
                    ))
                },
            )
            .map_err(BloraError::storage)?;
        let mut samples = Vec::new();
        for row in rows {
            let (day, model, session_id, input, output, cached) =
                row.map_err(BloraError::storage)?;
            let Some(day) = NaiveDate::parse_from_str(&day, "%Y-%m-%d").ok() else {
                continue;
            };
            samples.push(UsageSample {
                day,
                model,
                session_id,
                input_tokens: u64::try_from(input).unwrap_or(0),
                output_tokens: u64::try_from(output).unwrap_or(0),
                cached_tokens: u64::try_from(cached).unwrap_or(0),
            });
        }
        drop(stmt);
        let mut stmt = conn
            .prepare(
                "SELECT id, created_at, updated_at FROM sessions
                 WHERE (?1 IS NULL OR user_id = ?1)
                 ORDER BY created_at LIMIT ?2",
            )
            .map_err(BloraError::storage)?;
        let rows = stmt
            .query_map(
                params![user_id, i64::try_from(limit).unwrap_or(i64::MAX)],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .map_err(BloraError::storage)?;
        let mut sessions = Vec::new();
        for row in rows {
            let (id, created_at, updated_at) = row.map_err(BloraError::storage)?;
            sessions.push(SessionSpan {
                id,
                created_at: parse_time(&created_at)?,
                updated_at: parse_time(&updated_at)?,
            });
        }
        Ok(UsageActivity { samples, sessions })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CreateSession, SqliteStore};
    use blora_events::{KnownPayload, NewEvent};
    use blora_types::Mode;

    #[test]
    fn usage_activity_filters_owner_and_enforces_query_limit_in_sql() {
        use blora_events::{RunCreated, UsageRecorded};
        use blora_types::RunId;

        let store = SqliteStore::open_in_memory().unwrap();
        let owner = store.create_user("usage owner").unwrap().0;
        let other = store.create_user("usage other").unwrap().0;
        let make_session = |title: &str, owner_id: &str| {
            let session = store
                .create_session(CreateSession {
                    title: Some(title.to_owned()),
                    workspace_path: format!("/tmp/{title}"),
                    mode: Mode::Code,
                    parent_session_id: None,
                })
                .unwrap();
            store.set_session_user(&session, owner_id).unwrap();
            let run = RunId::generate();
            store
                .append(
                    NewEvent::new(
                        session.clone(),
                        KnownPayload::RunCreated(RunCreated {
                            mode: Mode::Code,
                            model: Some(title.to_owned()),
                            permission_mode: None,
                        }),
                    )
                    .with_run(run.clone()),
                )
                .unwrap();
            store
                .append(
                    NewEvent::new(
                        session.clone(),
                        KnownPayload::UsageRecorded(UsageRecorded {
                            input_tokens: 3,
                            output_tokens: 2,
                            cached_tokens: 1,
                        }),
                    )
                    .with_run(run),
                )
                .unwrap();
            session
        };
        let visible = make_session("visible-usage", &owner.id);
        let _hidden = make_session("hidden-usage", &other.id);
        let activity = store.usage_activity_for_user(Some(&owner.id), 10).unwrap();
        assert_eq!(activity.samples.len(), 1);
        assert_eq!(activity.samples[0].session_id, visible.to_string());
        assert_eq!(activity.sessions.len(), 1);
        assert_eq!(activity.sessions[0].id, visible.to_string());
        let limited = store.usage_activity_for_user(Some(&owner.id), 0).unwrap();
        assert!(limited.samples.is_empty());
        assert!(limited.sessions.is_empty());
    }

    #[test]
    fn usage_activity_groups_days_and_models() {
        use blora_events::{RunCreated, UsageRecorded};
        use blora_types::RunId;

        let store = SqliteStore::open_in_memory().unwrap();
        let session = store
            .create_session(CreateSession {
                title: Some("stats".to_owned()),
                workspace_path: "/tmp/ws".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let fable = RunId::generate();
        let opus = RunId::generate();
        store
            .append(
                NewEvent::new(
                    session.clone(),
                    KnownPayload::RunCreated(RunCreated {
                        mode: Mode::Code,
                        model: Some("Fable 5.1".to_owned()),
                        permission_mode: None,
                    }),
                )
                .with_run(fable.clone()),
            )
            .unwrap();
        store
            .append(
                NewEvent::new(
                    session.clone(),
                    KnownPayload::UsageRecorded(UsageRecorded {
                        input_tokens: 100,
                        output_tokens: 40,
                        cached_tokens: 7,
                    }),
                )
                .with_run(fable),
            )
            .unwrap();
        store
            .append(
                NewEvent::new(
                    session.clone(),
                    KnownPayload::RunCreated(RunCreated {
                        mode: Mode::Code,
                        model: Some("Opus 5.5".to_owned()),
                        permission_mode: None,
                    }),
                )
                .with_run(opus.clone()),
            )
            .unwrap();
        store
            .append(
                NewEvent::new(
                    session.clone(),
                    KnownPayload::UsageRecorded(UsageRecorded {
                        input_tokens: 5,
                        output_tokens: 2,
                        cached_tokens: 0,
                    }),
                )
                .with_run(opus),
            )
            .unwrap();
        store
            .lock()
            .execute(
                "UPDATE provider_usage SET created_at = '2026-09-14T01:00:00+00:00' WHERE input_tokens = 100",
                [],
            )
            .unwrap();
        store
            .lock()
            .execute(
                "UPDATE provider_usage SET created_at = '2026-09-16T01:00:00+00:00' WHERE input_tokens = 5",
                [],
            )
            .unwrap();
        store
            .lock()
            .execute(
                "UPDATE sessions SET created_at = '2026-09-14T00:00:00+00:00', updated_at = '2026-09-16T00:00:00+00:00' WHERE id = ?1",
                params![session.as_str()],
            )
            .unwrap();

        let activity = store.usage_activity().unwrap();
        assert_eq!(activity.samples.len(), 2);
        assert_eq!(activity.samples[0].model, "Fable 5.1");
        assert_eq!(activity.samples[0].day.to_string(), "2026-09-14");
        assert_eq!(activity.samples[0].cached_tokens, 7);
        assert_eq!(activity.samples[1].model, "Opus 5.5");
        assert_eq!(activity.samples[1].output_tokens, 2);
        assert_eq!(activity.sessions.len(), 1);
        assert_eq!(
            activity.sessions[0].created_at.date_naive().to_string(),
            "2026-09-14"
        );
    }
}
