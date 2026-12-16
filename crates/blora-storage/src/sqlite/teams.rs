use super::*;

impl SqliteStore {
    pub fn get_team_task_for_agent(&self, agent: &AgentId) -> Result<Option<TeamTaskRecord>> {
        let conn = self.lock();
        conn.query_row(
            "SELECT id, team_id, column_id, title, description, status, priority,
                    assignee_agent_id, depends_on_json, blocked_reason, review_state,
                    heartbeat_at, created_at, updated_at, completed_at,
                    dispatch_agent_id, attempt, max_attempts
             FROM team_tasks WHERE dispatch_agent_id=?1 ORDER BY updated_at DESC LIMIT 1",
            [agent.as_str()],
            team_records::team_task_row,
        )
        .optional()
        .map_err(BloraError::storage)?
        .map(team_records::row_to_team_task)
        .transpose()
    }

    pub fn claim_team_task(
        &self,
        id: &blora_types::TeamTaskId,
        assignee: Option<&str>,
        column_id: Option<&str>,
    ) -> Result<bool> {
        let conn = self.lock();
        let now = Utc::now().to_rfc3339();
        let changed = conn
            .execute(
                "UPDATE team_tasks SET status='in_progress',
                    attempt=attempt+1,
                    column_id=COALESCE(?2,column_id),
                    assignee_agent_id=COALESCE(?3,assignee_agent_id),
                    completed_at=NULL, updated_at=?4
                 WHERE id=?1 AND status IN ('ready','backlog') AND dispatch_agent_id IS NULL
                   AND attempt < max_attempts",
                params![id.as_str(), column_id, assignee, now],
            )
            .map_err(BloraError::storage)?;
        Ok(changed == 1)
    }

    pub fn insert_team(&self, team: &TeamRecord) -> Result<()> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO teams (id, owner_session_id, workspace_path, name, description, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                team.id.as_str(),
                team.owner_session_id.as_ref().map(SessionId::as_str),
                team.workspace_path,
                team.name,
                team.description,
                team.created_at.to_rfc3339(),
                team.updated_at.to_rfc3339()
            ],
        )
        .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn list_teams(&self, workspace_path: &str) -> Result<Vec<TeamRecord>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT id, owner_session_id, workspace_path, name, description, created_at, updated_at
                 FROM teams WHERE workspace_path = ?1 ORDER BY name ASC",
            )
            .map_err(BloraError::storage)?;
        let rows = stmt
            .query_map(params![workspace_path], team_records::team_row)
            .map_err(BloraError::storage)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(team_records::row_to_team(
                row.map_err(BloraError::storage)?,
            )?);
        }
        Ok(out)
    }

    pub fn get_team(&self, id: &blora_types::TeamId) -> Result<Option<TeamRecord>> {
        let conn = self.lock();
        conn.query_row(
            "SELECT id, owner_session_id, workspace_path, name, description, created_at, updated_at
             FROM teams WHERE id = ?1",
            params![id.as_str()],
            team_records::team_row,
        )
        .optional()
        .map_err(BloraError::storage)?
        .map(team_records::row_to_team)
        .transpose()
    }

    pub fn delete_team(&self, id: &blora_types::TeamId) -> Result<bool> {
        let conn = self.lock();
        let changed = conn
            .execute("DELETE FROM teams WHERE id = ?1", params![id.as_str()])
            .map_err(BloraError::storage)?;
        Ok(changed > 0)
    }

    pub fn insert_team_task(&self, task: &TeamTaskRecord) -> Result<()> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO team_tasks
             (id, team_id, column_id, title, description, status, priority, assignee_agent_id,
              depends_on_json, blocked_reason, review_state, heartbeat_at, created_at, updated_at, completed_at, dispatch_agent_id, attempt, max_attempts)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
            params![
                task.id.as_str(),
                task.team_id.as_str(),
                task.column_id,
                task.title,
                task.description,
                task.status,
                task.priority,
                task.assignee_agent_id.as_ref().map(AgentId::as_str),
                task.depends_on_json,
                task.blocked_reason,
                task.review_state,
                task.heartbeat_at.map(|time| time.to_rfc3339()),
                task.created_at.to_rfc3339(),
                task.updated_at.to_rfc3339(),
                task.completed_at.map(|time| time.to_rfc3339()),
                task.dispatch_agent_id.as_ref().map(AgentId::as_str),
                task.attempt,
                task.max_attempts
            ],
        )
        .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn record_team_task_dispatch(
        &self,
        id: &blora_types::TeamTaskId,
        agent: &AgentId,
    ) -> Result<()> {
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let team: Option<String> = tx
            .query_row(
                "SELECT team_id FROM team_tasks WHERE id=?1",
                [id.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(BloraError::storage)?;
        let Some(team) = team else {
            return Err(BloraError::storage("team task not found"));
        };
        let workspace: String = tx
            .query_row(
                "SELECT workspace_path FROM teams WHERE id=?1",
                [&team],
                |row| row.get(0),
            )
            .map_err(BloraError::storage)?;
        let agent_workspace: Option<String> = tx
            .query_row(
                "SELECT sessions.workspace_path FROM agents JOIN sessions ON sessions.id=agents.parent_session_id WHERE agents.id=?1",
                [agent.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(BloraError::storage)?;
        if agent_workspace.as_deref().is_none_or(|agent_workspace| {
            canonical_workspace_path(agent_workspace) != canonical_workspace_path(&workspace)
        }) {
            return Err(BloraError::storage(
                "dispatched agent is not in the team's workspace",
            ));
        }
        let changed = tx
            .execute(
                "UPDATE team_tasks SET dispatch_agent_id=?2, updated_at=?3
             WHERE id=?1 AND status='in_progress' AND dispatch_agent_id IS NULL",
                params![id.as_str(), agent.as_str(), Utc::now().to_rfc3339()],
            )
            .map_err(BloraError::storage)?;
        if changed != 1 {
            return Err(BloraError::IllegalTransition {
                from: "task dispatch reservation changed".to_owned(),
                to: "agent dispatched".to_owned(),
            });
        }
        tx.commit().map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn record_team_task_dispatch_with_event(
        &self,
        id: &blora_types::TeamTaskId,
        agent: &AgentId,
        event: NewEvent,
    ) -> Result<EventEnvelope> {
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let team: Option<String> = tx
            .query_row(
                "SELECT team_id FROM team_tasks WHERE id=?1 AND status='in_progress' AND dispatch_agent_id IS NULL",
                [id.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(BloraError::storage)?;
        let Some(team) = team else {
            return Err(BloraError::IllegalTransition {
                from: "task dispatch reservation changed".to_owned(),
                to: "agent dispatched".to_owned(),
            });
        };
        let workspace: String = tx
            .query_row(
                "SELECT workspace_path FROM teams WHERE id=?1",
                [&team],
                |row| row.get(0),
            )
            .map_err(BloraError::storage)?;
        let agent_workspace: Option<String> = tx
            .query_row(
                "SELECT sessions.workspace_path FROM agents JOIN sessions ON sessions.id=agents.parent_session_id WHERE agents.id=?1",
                [agent.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(BloraError::storage)?;
        if agent_workspace.as_deref().is_none_or(|agent_workspace| {
            canonical_workspace_path(agent_workspace) != canonical_workspace_path(&workspace)
        }) {
            return Err(BloraError::storage(
                "dispatched agent is not in the team's workspace",
            ));
        }
        let changed = tx
            .execute(
                "UPDATE team_tasks SET dispatch_agent_id=?2, updated_at=?3
                 WHERE id=?1 AND status='in_progress' AND dispatch_agent_id IS NULL",
                params![id.as_str(), agent.as_str(), Utc::now().to_rfc3339()],
            )
            .map_err(BloraError::storage)?;
        if changed != 1 {
            return Err(BloraError::IllegalTransition {
                from: "task dispatch reservation changed".to_owned(),
                to: "agent dispatched".to_owned(),
            });
        }
        let envelope = self.append_in_transaction(&tx, event)?;
        tx.commit().map_err(BloraError::storage)?;
        Ok(envelope)
    }

    pub fn finish_team_task_dispatch_with_event(
        &self,
        agent: &AgentId,
        status: &str,
        event: NewEvent,
    ) -> Result<Option<EventEnvelope>> {
        if !matches!(status, "review" | "failed" | "cancelled") {
            return Err(BloraError::storage("invalid team dispatch terminal status"));
        }
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let task_id: Option<String> = tx
            .query_row(
                "SELECT id FROM team_tasks WHERE dispatch_agent_id=?1 AND status='in_progress'",
                [agent.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(BloraError::storage)?;
        let Some(task_id) = task_id else {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(None);
        };
        let changed = tx
            .execute(
                "UPDATE team_tasks SET status=?2, updated_at=?3, completed_at=CASE WHEN ?2='review' THEN NULL ELSE ?3 END,
                     dispatch_agent_id=CASE WHEN ?2='review' THEN dispatch_agent_id ELSE NULL END
                 WHERE id=?1 AND status='in_progress' AND dispatch_agent_id=?4",
                params![task_id, status, Utc::now().to_rfc3339(), agent.as_str()],
            )
            .map_err(BloraError::storage)?;
        if changed != 1 {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(None);
        }
        let envelope = self.append_in_transaction(&tx, event)?;
        tx.commit().map_err(BloraError::storage)?;
        Ok(Some(envelope))
    }

    pub fn team_agent_ids(&self, workspace: &str) -> Result<Vec<(blora_types::TeamId, AgentId)>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
            "SELECT DISTINCT team_tasks.team_id, team_tasks.dispatch_agent_id, sessions.workspace_path
             FROM team_tasks JOIN teams ON teams.id=team_tasks.team_id
             JOIN agents ON agents.id=team_tasks.dispatch_agent_id
             JOIN sessions ON sessions.id=agents.parent_session_id
             WHERE teams.workspace_path=?1 AND sessions.workspace_path=teams.workspace_path
               AND team_tasks.dispatch_agent_id IS NOT NULL AND team_tasks.status IN ('in_progress','review')",
            )
            .map_err(BloraError::storage)?;
        let rows = stmt
            .query_map([workspace], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(BloraError::storage)?;
        rows.map(|row| {
            let (team, agent, agent_workspace) = row.map_err(BloraError::storage)?;
            if canonical_workspace_path(&agent_workspace) != canonical_workspace_path(workspace) {
                return Ok(None);
            }
            Ok(Some((
                blora_types::TeamId::parse(&team)?,
                AgentId::parse(&agent)?,
            )))
        })
        .filter_map(|row| row.transpose())
        .collect()
    }

    pub fn agent_is_active_in_team(
        &self,
        team: &blora_types::TeamId,
        agent: &AgentId,
    ) -> Result<bool> {
        let conn = self.lock();
        conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM team_tasks
                WHERE team_id=?1 AND dispatch_agent_id=?2 AND status IN ('in_progress','review')
             )",
            params![team.as_str(), agent.as_str()],
            |row| row.get(0),
        )
        .map_err(BloraError::storage)
    }

    pub fn list_team_tasks(&self, team_id: &blora_types::TeamId) -> Result<Vec<TeamTaskRecord>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT id, team_id, column_id, title, description, status, priority, assignee_agent_id,
                        depends_on_json, blocked_reason, review_state, heartbeat_at, created_at,
                        updated_at, completed_at, dispatch_agent_id, attempt, max_attempts
                 FROM team_tasks WHERE team_id = ?1 ORDER BY priority DESC, created_at ASC",
            )
            .map_err(BloraError::storage)?;
        let rows = stmt
            .query_map(params![team_id.as_str()], team_records::team_task_row)
            .map_err(BloraError::storage)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(team_records::row_to_team_task(
                row.map_err(BloraError::storage)?,
            )?);
        }
        Ok(out)
    }

    pub fn get_team_task(&self, id: &blora_types::TeamTaskId) -> Result<Option<TeamTaskRecord>> {
        let conn = self.lock();
        conn.query_row(
            "SELECT id, team_id, column_id, title, description, status, priority, assignee_agent_id,
                    depends_on_json, blocked_reason, review_state, heartbeat_at, created_at,
                    updated_at, completed_at, dispatch_agent_id, attempt, max_attempts
             FROM team_tasks WHERE id = ?1",
            params![id.as_str()],
            team_records::team_task_row,
        )
        .optional()
        .map_err(BloraError::storage)?
        .map(team_records::row_to_team_task)
        .transpose()
    }

    pub fn set_team_task_status(
        &self,
        id: &blora_types::TeamTaskId,
        status: &str,
        column_id: Option<&str>,
        assignee: Option<&str>,
        blocked_reason: Option<&str>,
        review_state: Option<&str>,
    ) -> Result<bool> {
        if !matches!(
            status,
            "backlog"
                | "ready"
                | "in_progress"
                | "review"
                | "blocked"
                | "done"
                | "failed"
                | "cancelled"
                | "interrupted"
        ) {
            return Err(BloraError::storage("invalid team task status"));
        }
        let mut conn = self.lock();
        let now = Utc::now().to_rfc3339();
        let completed_at = matches!(status, "done" | "cancelled").then(|| now.clone());
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let changed = tx
            .execute(
                "UPDATE team_tasks SET
                    status = ?2,
                    column_id = COALESCE(?3, column_id),
                    assignee_agent_id = COALESCE(?4, assignee_agent_id),
                    blocked_reason = ?5,
                    review_state = COALESCE(?6, review_state),
                    completed_at = ?7,
                    updated_at = ?8,
                    dispatch_agent_id = CASE WHEN ?2 IN ('in_progress', 'review') THEN dispatch_agent_id ELSE NULL END
                 WHERE id = ?1",
                params![
                    id.as_str(),
                    status,
                    column_id,
                    assignee,
                    blocked_reason,
                    review_state,
                    completed_at,
                    now
                ],
            )
            .map_err(BloraError::storage)?;
        tx.commit().map_err(BloraError::storage)?;
        Ok(changed > 0)
    }

    pub fn set_team_task_status_with_event(
        &self,
        id: &blora_types::TeamTaskId,
        status: &str,
        column_id: Option<&str>,
        assignee: Option<&str>,
        blocked_reason: Option<&str>,
        review_state: Option<&str>,
        event: NewEvent,
    ) -> Result<Option<EventEnvelope>> {
        if !matches!(
            status,
            "backlog"
                | "ready"
                | "in_progress"
                | "review"
                | "blocked"
                | "done"
                | "failed"
                | "cancelled"
                | "interrupted"
        ) {
            return Err(BloraError::storage("invalid team task status"));
        }
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let now = Utc::now().to_rfc3339();
        let completed_at = matches!(status, "done" | "cancelled").then(|| now.clone());
        let changed = tx
            .execute(
                "UPDATE team_tasks SET status=?2, column_id=COALESCE(?3,column_id),
                    assignee_agent_id=COALESCE(?4,assignee_agent_id), blocked_reason=?5,
                    review_state=COALESCE(?6,review_state), completed_at=?7, updated_at=?8,
                    dispatch_agent_id=CASE WHEN ?2 IN ('in_progress','review') THEN dispatch_agent_id ELSE NULL END
                 WHERE id=?1",
                params![id.as_str(), status, column_id, assignee, blocked_reason, review_state, completed_at, now],
            )
            .map_err(BloraError::storage)?;
        if changed == 0 {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(None);
        }
        let envelope = self.append_in_transaction(&tx, event)?;
        tx.commit().map_err(BloraError::storage)?;
        Ok(Some(envelope))
    }

    pub fn retry_team_task(
        &self,
        id: &blora_types::TeamTaskId,
        column_id: Option<&str>,
    ) -> Result<bool> {
        let conn = self.lock();
        let changed = conn
            .execute(
                "UPDATE team_tasks SET status='ready', column_id=COALESCE(?2,column_id),
                    blocked_reason=NULL, completed_at=NULL, dispatch_agent_id=NULL,
                    updated_at=?3 WHERE id=?1 AND status IN ('failed','interrupted','cancelled')
                      AND attempt < max_attempts",
                params![id.as_str(), column_id, Utc::now().to_rfc3339()],
            )
            .map_err(BloraError::storage)?;
        Ok(changed == 1)
    }

    pub fn retry_team_task_with_event(
        &self,
        id: &blora_types::TeamTaskId,
        column_id: Option<&str>,
        event: NewEvent,
    ) -> Result<Option<EventEnvelope>> {
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let changed = tx
            .execute(
                "UPDATE team_tasks SET status='ready', column_id=COALESCE(?2,column_id),
                    blocked_reason=NULL, completed_at=NULL, dispatch_agent_id=NULL, updated_at=?3
                 WHERE id=?1 AND status IN ('failed','interrupted','cancelled') AND attempt < max_attempts",
                params![id.as_str(), column_id, Utc::now().to_rfc3339()],
            )
            .map_err(BloraError::storage)?;
        if changed != 1 {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(None);
        }
        let envelope = self.append_in_transaction(&tx, event)?;
        tx.commit().map_err(BloraError::storage)?;
        Ok(Some(envelope))
    }

    pub fn cancel_team_task(&self, id: &blora_types::TeamTaskId) -> Result<bool> {
        let conn = self.lock();
        let changed = conn
            .execute(
                "UPDATE team_tasks SET status='cancelled', completed_at=?2, dispatch_agent_id=NULL,
                    updated_at=?2 WHERE id=?1 AND status IN ('backlog','ready','in_progress','review','blocked','interrupted')",
                params![id.as_str(), Utc::now().to_rfc3339()],
            )
            .map_err(BloraError::storage)?;
        Ok(changed == 1)
    }

    pub fn cancel_team_task_with_event(
        &self,
        id: &blora_types::TeamTaskId,
        event: NewEvent,
    ) -> Result<Option<EventEnvelope>> {
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let changed = tx
            .execute(
                "UPDATE team_tasks SET status='cancelled', completed_at=?2, dispatch_agent_id=NULL, updated_at=?2
                 WHERE id=?1 AND status IN ('backlog','ready','in_progress','review','blocked','interrupted')",
                params![id.as_str(), Utc::now().to_rfc3339()],
            )
            .map_err(BloraError::storage)?;
        if changed != 1 {
            tx.commit().map_err(BloraError::storage)?;
            return Ok(None);
        }
        let envelope = self.append_in_transaction(&tx, event)?;
        tx.commit().map_err(BloraError::storage)?;
        Ok(Some(envelope))
    }

    pub fn reconcile_stale_team_dispatches(
        &self,
        stale_before: chrono::DateTime<Utc>,
    ) -> Result<Vec<(blora_types::TeamTaskId, AgentId, SessionId, SessionId, u32)>> {
        let mut conn = self.lock();
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(BloraError::storage)?;
        let mut statement = tx
            .prepare(
                "SELECT team_tasks.id, team_tasks.dispatch_agent_id, agents.parent_session_id,
                        agents.child_session_id, team_tasks.attempt
                 FROM team_tasks
                 JOIN agents ON agents.id = team_tasks.dispatch_agent_id
                 WHERE team_tasks.status IN ('in_progress', 'review')
                   AND team_tasks.dispatch_agent_id IS NOT NULL
                   AND team_tasks.updated_at < ?1",
            )
            .map_err(BloraError::storage)?;
        let rows = statement
            .query_map([stale_before.to_rfc3339()], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, u32>(4)?,
                ))
            })
            .map_err(BloraError::storage)?;
        let records = rows
            .map(|row| {
                let (task, agent, parent, child, attempt) = row.map_err(BloraError::storage)?;
                Ok((
                    blora_types::TeamTaskId::parse(task)?,
                    AgentId::parse(agent)?,
                    SessionId::parse(parent)?,
                    SessionId::parse(child)?,
                    attempt,
                ))
            })
            .collect::<Result<Vec<_>>>()?;
        drop(statement);
        let now = Utc::now();
        for (task, agent, parent_session, child_session, attempt) in &records {
            let event = NewEvent::new(
                parent_session.clone(),
                KnownPayload::TeamTaskUpdated(blora_events::TeamTaskUpdated {
                    task_id: task.clone(),
                    status: "interrupted".to_owned(),
                    action: "stale_dispatch_recovered".to_owned(),
                    agent_id: Some(agent.clone()),
                    agent_session_id: Some(child_session.clone()),
                    attempt: Some(*attempt),
                    occurred_at: Some(now.to_rfc3339()),
                    result_summary: None,
                }),
            );
            tx.execute(
                "UPDATE team_tasks SET status='interrupted', dispatch_agent_id=NULL,
                    blocked_reason='dispatch became stale', updated_at=?2
                 WHERE id=?1 AND status IN ('in_progress','review')",
                params![task.as_str(), now.to_rfc3339()],
            )
            .map_err(BloraError::storage)?;
            self.append_in_transaction(&tx, event)?;
        }
        tx.commit().map_err(BloraError::storage)?;
        Ok(records)
    }

    pub fn heartbeat_team_task(&self, id: &blora_types::TeamTaskId) -> Result<bool> {
        let conn = self.lock();
        let changed = conn
            .execute(
                "UPDATE team_tasks SET heartbeat_at = ?2, updated_at = ?2 WHERE id = ?1",
                params![id.as_str(), Utc::now().to_rfc3339()],
            )
            .map_err(BloraError::storage)?;
        Ok(changed > 0)
    }

    pub fn delete_team_task(&self, id: &blora_types::TeamTaskId) -> Result<bool> {
        let conn = self.lock();
        let changed = conn
            .execute("DELETE FROM team_tasks WHERE id = ?1", params![id.as_str()])
            .map_err(BloraError::storage)?;
        Ok(changed > 0)
    }

    pub fn add_team_comment(
        &self,
        task_id: &blora_types::TeamTaskId,
        author: &str,
        body: &str,
    ) -> Result<()> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO team_task_comments (id, task_id, author, body, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                format!(
                    "cmt_{}",
                    Utc::now().timestamp_nanos_opt().unwrap_or_default()
                ),
                task_id.as_str(),
                author,
                body,
                Utc::now().to_rfc3339()
            ],
        )
        .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn insert_team_column(&self, column: &TeamColumnRecord) -> Result<()> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO team_columns (id, team_id, name, position, wip_limit, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                column.id,
                column.team_id.as_str(),
                column.name,
                column.position,
                column.wip_limit,
                Utc::now().to_rfc3339()
            ],
        )
        .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn list_team_columns(
        &self,
        team_id: &blora_types::TeamId,
    ) -> Result<Vec<TeamColumnRecord>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT id, team_id, name, position, wip_limit FROM team_columns
                 WHERE team_id = ?1 ORDER BY position ASC",
            )
            .map_err(BloraError::storage)?;
        let rows = stmt
            .query_map(params![team_id.as_str()], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, Option<i64>>(4)?,
                ))
            })
            .map_err(BloraError::storage)?;
        let mut out = Vec::new();
        for row in rows {
            let (id, team_id, name, position, wip_limit) = row.map_err(BloraError::storage)?;
            out.push(TeamColumnRecord {
                id,
                team_id: blora_types::TeamId::parse(&team_id)?,
                name,
                position,
                wip_limit,
            });
        }
        Ok(out)
    }

    pub fn add_team_attachment(
        &self,
        task_id: &blora_types::TeamTaskId,
        name: &str,
        mime: &str,
        size: i64,
        sha256: &str,
        path: &str,
    ) -> Result<()> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO team_task_attachments
             (id, task_id, name, mime, size, sha256, path, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                format!(
                    "att_{}",
                    Utc::now().timestamp_nanos_opt().unwrap_or_default()
                ),
                task_id.as_str(),
                name,
                mime,
                size,
                sha256,
                path,
                Utc::now().to_rfc3339()
            ],
        )
        .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn list_team_attachments(
        &self,
        task_id: &blora_types::TeamTaskId,
    ) -> Result<Vec<TeamAttachmentRecord>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT id, name, mime, size, sha256, path, created_at
                 FROM team_task_attachments WHERE task_id = ?1 ORDER BY created_at ASC",
            )
            .map_err(BloraError::storage)?;
        let rows = stmt
            .query_map(params![task_id.as_str()], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                ))
            })
            .map_err(BloraError::storage)?;
        let mut out = Vec::new();
        for row in rows {
            let (id, name, mime, size, sha256, path, created) = row.map_err(BloraError::storage)?;
            out.push(TeamAttachmentRecord {
                id,
                name,
                mime,
                size,
                sha256,
                path,
                created_at: parse_time(&created)?,
            });
        }
        Ok(out)
    }

    pub fn add_team_link(
        &self,
        task_id: &blora_types::TeamTaskId,
        kind: &str,
        target: &str,
    ) -> Result<()> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO team_task_links (id, task_id, kind, target, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                format!(
                    "lnk_{}",
                    Utc::now().timestamp_nanos_opt().unwrap_or_default()
                ),
                task_id.as_str(),
                kind,
                target,
                Utc::now().to_rfc3339()
            ],
        )
        .map_err(BloraError::storage)?;
        Ok(())
    }

    pub fn list_team_links(
        &self,
        task_id: &blora_types::TeamTaskId,
    ) -> Result<Vec<TeamLinkRecord>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT id, kind, target, created_at FROM team_task_links
                 WHERE task_id = ?1 ORDER BY created_at ASC",
            )
            .map_err(BloraError::storage)?;
        let rows = stmt
            .query_map(params![task_id.as_str()], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(BloraError::storage)?;
        let mut out = Vec::new();
        for row in rows {
            let (id, kind, target, created) = row.map_err(BloraError::storage)?;
            out.push(TeamLinkRecord {
                id,
                kind,
                target,
                created_at: parse_time(&created)?,
            });
        }
        Ok(out)
    }

    pub fn list_team_comments(
        &self,
        task_id: &blora_types::TeamTaskId,
    ) -> Result<Vec<(String, String, DateTime<Utc>)>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT author, body, created_at FROM team_task_comments
                 WHERE task_id = ?1 ORDER BY created_at ASC",
            )
            .map_err(BloraError::storage)?;
        let rows = stmt
            .query_map(params![task_id.as_str()], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(BloraError::storage)?;
        let mut out = Vec::new();
        for row in rows {
            let (author, body, created) = row.map_err(BloraError::storage)?;
            out.push((author, body, parse_time(&created)?));
        }
        Ok(out)
    }
}

fn canonical_workspace_path(workspace: &str) -> String {
    std::path::Path::new(workspace)
        .canonicalize()
        .unwrap_or_else(|_| std::path::Path::new(workspace).to_path_buf())
        .to_string_lossy()
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CreateSession, TeamColumnRecord, TeamRecord, TeamTaskRecord};
    use blora_events::{KnownPayload, NewEvent, TeamTaskUpdated};
    use blora_types::Mode;

    #[test]
    fn task_claim_is_compare_and_set() {
        let store = SqliteStore::open_in_memory().unwrap();
        let team = blora_types::TeamId::generate();
        let now = Utc::now();
        store
            .insert_team(&TeamRecord {
                owner_session_id: None,
                id: team.clone(),
                workspace_path: "/tmp".to_owned(),
                name: "team".to_owned(),
                description: None,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let task = blora_types::TeamTaskId::generate();
        let first_agent = AgentId::generate();
        let second_agent = AgentId::generate();
        store
            .insert_team_task(&TeamTaskRecord {
                attempt: 0,
                max_attempts: 3,
                dispatch_agent_id: None,
                id: task.clone(),
                team_id: team,
                column_id: None,
                title: "claim me".to_owned(),
                description: None,
                status: "ready".to_owned(),
                priority: 0,
                assignee_agent_id: None,
                depends_on_json: None,
                blocked_reason: None,
                review_state: None,
                heartbeat_at: None,
                created_at: now,
                updated_at: now,
                completed_at: None,
            })
            .unwrap();
        assert!(
            store
                .claim_team_task(&task, Some(first_agent.as_str()), None)
                .unwrap()
        );
        assert!(
            !store
                .claim_team_task(&task, Some(second_agent.as_str()), None)
                .unwrap()
        );
        assert_eq!(
            store
                .get_team_task(&task)
                .unwrap()
                .unwrap()
                .assignee_agent_id,
            Some(first_agent)
        );
    }

    #[test]
    fn task_dispatch_reservation_is_compare_and_set() {
        let store = SqliteStore::open_in_memory().unwrap();
        let now = Utc::now();
        let team = blora_types::TeamId::generate();
        store
            .insert_team(&TeamRecord {
                owner_session_id: None,
                id: team.clone(),
                workspace_path: "/tmp".to_owned(),
                name: "dispatch reservation".to_owned(),
                description: None,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let task = blora_types::TeamTaskId::generate();
        store
            .insert_team_task(&TeamTaskRecord {
                attempt: 0,
                max_attempts: 3,
                dispatch_agent_id: None,
                id: task.clone(),
                team_id: team,
                column_id: None,
                title: "reserved".to_owned(),
                description: None,
                status: "ready".to_owned(),
                priority: 0,
                assignee_agent_id: None,
                depends_on_json: None,
                blocked_reason: None,
                review_state: None,
                heartbeat_at: None,
                created_at: now,
                updated_at: now,
                completed_at: None,
            })
            .unwrap();
        assert!(store.claim_team_task(&task, None, None).unwrap());
        assert!(!store.claim_team_task(&task, None, None).unwrap());
        let parent = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let child = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let agent = AgentId::generate();
        store
            .insert_agent(&crate::AgentRecord {
                id: agent.clone(),
                parent_session_id: parent.clone(),
                child_session_id: child.clone(),
                role: "worker".to_owned(),
                depth: 1,
                status: "running".to_owned(),
                budget_turns: 1,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: None,
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        store.record_team_task_dispatch(&task, &agent).unwrap();
        assert!(
            store
                .record_team_task_dispatch(&task, &AgentId::generate())
                .is_err()
        );
    }

    #[test]
    fn task_dispatch_projection_and_event_commit_atomically() {
        let store = SqliteStore::open_in_memory().unwrap();
        let now = Utc::now();
        let team = blora_types::TeamId::generate();
        store
            .insert_team(&TeamRecord {
                owner_session_id: None,
                id: team.clone(),
                workspace_path: "/tmp".to_owned(),
                name: "atomic dispatch".to_owned(),
                description: None,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let task = blora_types::TeamTaskId::generate();
        store
            .insert_team_task(&TeamTaskRecord {
                attempt: 0,
                max_attempts: 3,
                dispatch_agent_id: None,
                id: task.clone(),
                team_id: team.clone(),
                column_id: None,
                title: "dispatch atomically".to_owned(),
                description: None,
                status: "ready".to_owned(),
                priority: 0,
                assignee_agent_id: None,
                depends_on_json: None,
                blocked_reason: None,
                review_state: None,
                heartbeat_at: None,
                created_at: now,
                updated_at: now,
                completed_at: None,
            })
            .unwrap();
        assert!(store.claim_team_task(&task, None, None).unwrap());
        let parent = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let child = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let agent = AgentId::generate();
        store
            .insert_agent(&crate::AgentRecord {
                id: agent.clone(),
                parent_session_id: parent.clone(),
                child_session_id: child,
                role: "worker".to_owned(),
                depth: 1,
                status: "running".to_owned(),
                budget_turns: 1,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: None,
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let payload = KnownPayload::TeamTaskUpdated(TeamTaskUpdated {
            task_id: task.clone(),
            status: "in_progress".to_owned(),
            action: "dispatch".to_owned(),
            agent_id: Some(agent.clone()),
            agent_session_id: None,
            attempt: Some(1),
            occurred_at: Some(now.to_rfc3339()),
            result_summary: None,
        });
        assert!(
            store
                .record_team_task_dispatch_with_event(
                    &task,
                    &agent,
                    NewEvent::new(SessionId::generate(), payload.clone()),
                )
                .is_err()
        );
        assert_eq!(
            store
                .get_team_task(&task)
                .unwrap()
                .unwrap()
                .dispatch_agent_id,
            None
        );
        let envelope = store
            .record_team_task_dispatch_with_event(
                &task,
                &agent,
                NewEvent::new(parent.clone(), payload),
            )
            .unwrap();
        assert_eq!(
            store
                .get_team_task(&task)
                .unwrap()
                .unwrap()
                .dispatch_agent_id,
            Some(agent.clone())
        );
        let events = store.load_events(&parent).unwrap();
        assert_eq!(events.last(), Some(&envelope));
        assert_eq!(events.last().unwrap().event_type, "team.task.updated");
        let completion = KnownPayload::TeamTaskUpdated(TeamTaskUpdated {
            task_id: task.clone(),
            status: "review".to_owned(),
            action: "worker_finished".to_owned(),
            agent_id: Some(agent.clone()),
            agent_session_id: None,
            attempt: Some(1),
            occurred_at: Some(Utc::now().to_rfc3339()),
            result_summary: Some("implementation complete".to_owned()),
        });
        let invalid_completion = NewEvent::new(
            SessionId::generate(),
            KnownPayload::TeamTaskUpdated(TeamTaskUpdated {
                task_id: task.clone(),
                status: "review".to_owned(),
                action: "worker_finished".to_owned(),
                agent_id: Some(agent.clone()),
                agent_session_id: None,
                attempt: Some(1),
                occurred_at: None,
                result_summary: None,
            }),
        );
        assert!(
            store
                .finish_agent_and_team_task_with_events(
                    &agent,
                    "completed",
                    Some("implementation complete"),
                    NewEvent::new(
                        parent.clone(),
                        KnownPayload::SubagentCompleted(blora_events::SubagentCompleted {
                            agent_id: agent.clone(),
                            summary: None,
                            input_tokens: 0,
                            output_tokens: 0,
                            turns: 0,
                        }),
                    ),
                    Some("review"),
                    Some(invalid_completion),
                    None,
                    Utc::now(),
                    Some(now),
                )
                .is_err()
        );
        assert_eq!(store.get_agent(&agent).unwrap().status, "running");
        assert_eq!(
            store.get_team_task(&task).unwrap().unwrap().status,
            "in_progress"
        );
        let agent_completion = KnownPayload::SubagentCompleted(blora_events::SubagentCompleted {
            agent_id: agent.clone(),
            summary: Some("implementation complete".to_owned()),
            input_tokens: 1,
            output_tokens: 2,
            turns: 1,
        });
        let (agent_event, completion_event) = store
            .finish_agent_and_team_task_with_events(
                &agent,
                "completed",
                Some("implementation complete"),
                NewEvent::new(parent.clone(), agent_completion),
                Some("review"),
                Some(NewEvent::new(parent.clone(), completion)),
                None,
                Utc::now(),
                Some(now),
            )
            .unwrap();
        let agent_event = agent_event.unwrap();
        let completion_event = completion_event.unwrap();
        assert_eq!(store.get_agent(&agent).unwrap().status, "completed");
        let updated = store.get_team_task(&task).unwrap().unwrap();
        assert_eq!(updated.status, "review");
        assert_eq!(updated.dispatch_agent_id, None);
        let events = store.load_events(&parent).unwrap();
        assert_eq!(events.last(), Some(&completion_event));
        assert_eq!(events[events.len() - 2], agent_event);
        assert_eq!(
            events.last().unwrap().payload["result_summary"],
            "implementation complete"
        );
        assert!(
            store
                .finish_agent_and_team_task_with_events(
                    &agent,
                    "completed",
                    Some("implementation complete"),
                    NewEvent::new(
                        parent.clone(),
                        KnownPayload::SubagentCompleted(blora_events::SubagentCompleted {
                            agent_id: agent.clone(),
                            summary: None,
                            input_tokens: 0,
                            output_tokens: 0,
                            turns: 0,
                        })
                    ),
                    Some("review"),
                    Some(NewEvent::new(
                        parent,
                        KnownPayload::TeamTaskUpdated(TeamTaskUpdated {
                            task_id: task.clone(),
                            status: "review".to_owned(),
                            action: "worker_finished".to_owned(),
                            agent_id: Some(agent.clone()),
                            agent_session_id: None,
                            attempt: Some(1),
                            occurred_at: Some(Utc::now().to_rfc3339()),
                            result_summary: None,
                        })
                    )),
                    None,
                    Utc::now(),
                    None,
                )
                .unwrap()
                .0
                .is_none()
        );
    }

    #[test]
    fn task_status_retry_and_cancel_projection_commit_with_events() {
        let store = SqliteStore::open_in_memory().unwrap();
        let session = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let team = blora_types::TeamId::generate();
        let now = Utc::now();
        store
            .insert_team(&TeamRecord {
                owner_session_id: Some(session.clone()),
                id: team.clone(),
                workspace_path: "/tmp".to_owned(),
                name: "atomic mutations".to_owned(),
                description: None,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let task = blora_types::TeamTaskId::generate();
        store
            .insert_team_task(&TeamTaskRecord {
                attempt: 0,
                max_attempts: 3,
                dispatch_agent_id: None,
                id: task.clone(),
                team_id: team,
                column_id: None,
                title: "mutate atomically".to_owned(),
                description: None,
                status: "ready".to_owned(),
                priority: 0,
                assignee_agent_id: None,
                depends_on_json: None,
                blocked_reason: None,
                review_state: None,
                heartbeat_at: None,
                created_at: now,
                updated_at: now,
                completed_at: None,
            })
            .unwrap();

        let event = |status: &str, action: &str| {
            NewEvent::new(
                session.clone(),
                KnownPayload::TeamTaskUpdated(TeamTaskUpdated {
                    task_id: task.clone(),
                    status: status.to_owned(),
                    action: action.to_owned(),
                    agent_id: None,
                    agent_session_id: None,
                    attempt: None,
                    occurred_at: Some(Utc::now().to_rfc3339()),
                    result_summary: None,
                }),
            )
        };
        let invalid_session_event = || {
            NewEvent::new(
                SessionId::generate(),
                KnownPayload::TeamTaskUpdated(TeamTaskUpdated {
                    task_id: task.clone(),
                    status: "blocked".to_owned(),
                    action: "test".to_owned(),
                    agent_id: None,
                    agent_session_id: None,
                    attempt: None,
                    occurred_at: None,
                    result_summary: None,
                }),
            )
        };

        assert!(
            store
                .set_team_task_status_with_event(
                    &task,
                    "blocked",
                    None,
                    None,
                    Some("waiting"),
                    None,
                    invalid_session_event()
                )
                .is_err()
        );
        assert_eq!(store.get_team_task(&task).unwrap().unwrap().status, "ready");
        let moved = store
            .set_team_task_status_with_event(
                &task,
                "failed",
                None,
                None,
                None,
                None,
                event("failed", "move"),
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            store.get_team_task(&task).unwrap().unwrap().status,
            "failed"
        );
        assert_eq!(store.load_events(&session).unwrap().last(), Some(&moved));

        assert!(
            store
                .retry_team_task_with_event(&task, None, invalid_session_event())
                .is_err()
        );
        assert_eq!(
            store.get_team_task(&task).unwrap().unwrap().status,
            "failed"
        );
        let retried = store
            .retry_team_task_with_event(&task, None, event("ready", "retry"))
            .unwrap()
            .unwrap();
        assert_eq!(store.get_team_task(&task).unwrap().unwrap().status, "ready");
        assert_eq!(store.load_events(&session).unwrap().last(), Some(&retried));

        assert!(
            store
                .cancel_team_task_with_event(&task, invalid_session_event())
                .is_err()
        );
        assert_eq!(store.get_team_task(&task).unwrap().unwrap().status, "ready");
        let cancelled = store
            .cancel_team_task_with_event(&task, event("cancelled", "cancel"))
            .unwrap()
            .unwrap();
        assert_eq!(
            store.get_team_task(&task).unwrap().unwrap().status,
            "cancelled"
        );
        assert_eq!(
            store.load_events(&session).unwrap().last(),
            Some(&cancelled)
        );
    }

    #[test]
    fn stale_dispatch_recovery_marks_tasks_interrupted_and_releases_agent() {
        let store = SqliteStore::open_in_memory().unwrap();
        let now = Utc::now();
        let team = blora_types::TeamId::generate();
        store
            .insert_team(&TeamRecord {
                owner_session_id: None,
                id: team.clone(),
                workspace_path: "/tmp".to_owned(),
                name: "stale".to_owned(),
                description: None,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let parent = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let child = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: Mode::Code,
                parent_session_id: Some(parent.clone()),
            })
            .unwrap();
        let agent = AgentId::generate();
        store
            .insert_agent(&crate::AgentRecord {
                id: agent.clone(),
                parent_session_id: parent.clone(),
                child_session_id: child.clone(),
                role: "worker".to_owned(),
                depth: 1,
                status: "running".to_owned(),
                budget_turns: 1,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: None,
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        let task = blora_types::TeamTaskId::generate();
        store
            .insert_team_task(&TeamTaskRecord {
                dispatch_agent_id: None,
                attempt: 0,
                max_attempts: 3,
                id: task.clone(),
                team_id: team,
                column_id: None,
                title: "worker task".to_owned(),
                description: None,
                status: "ready".to_owned(),
                priority: 0,
                assignee_agent_id: None,
                depends_on_json: None,
                blocked_reason: None,
                review_state: None,
                heartbeat_at: None,
                created_at: now,
                updated_at: now,
                completed_at: None,
            })
            .unwrap();
        assert!(store.claim_team_task(&task, None, None).unwrap());
        store.record_team_task_dispatch(&task, &agent).unwrap();
        let recovered = store
            .reconcile_stale_team_dispatches(Utc::now() + chrono::Duration::seconds(1))
            .unwrap();
        assert_eq!(
            recovered,
            vec![(
                task.clone(),
                agent.clone(),
                parent.clone(),
                child.clone(),
                1
            )]
        );
        let record = store.get_team_task(&task).unwrap().unwrap();
        assert_eq!(record.status, "interrupted");
        assert_eq!(record.dispatch_agent_id, None);
        let recovery_events = store
            .load_events(&parent)
            .unwrap()
            .into_iter()
            .filter(|event| {
                event.event_type == "team.task.updated"
                    && event.payload["action"] == "stale_dispatch_recovered"
                    && event.payload["task_id"] == serde_json::json!(task.as_str())
                    && event.payload["agent_id"] == serde_json::json!(agent.as_str())
            })
            .count();
        assert_eq!(recovery_events, 1);
        assert!(
            store
                .reconcile_stale_team_dispatches(Utc::now() + chrono::Duration::seconds(1))
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn dispatch_provenance_is_active_only_during_agent_work_and_review() {
        let store = SqliteStore::open_in_memory().unwrap();
        let session = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let team = blora_types::TeamId::generate();
        let agent = AgentId::generate();
        let task = blora_types::TeamTaskId::generate();
        let now = Utc::now();
        store
            .insert_team(&TeamRecord {
                owner_session_id: None,
                id: team.clone(),
                workspace_path: "/tmp".to_owned(),
                name: "team".to_owned(),
                description: None,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        store
            .insert_team_column(&TeamColumnRecord {
                id: "review".to_owned(),
                team_id: team.clone(),
                name: "Review".to_owned(),
                position: 0,
                wip_limit: None,
            })
            .unwrap();
        let child = store
            .create_session(CreateSession {
                title: None,
                workspace_path: "/tmp".to_owned(),
                mode: Mode::Code,
                parent_session_id: Some(session.clone()),
            })
            .unwrap();
        store
            .insert_agent(&crate::AgentRecord {
                id: agent.clone(),
                parent_session_id: session,
                child_session_id: child,
                role: "worker".to_owned(),
                depth: 1,
                status: "running".to_owned(),
                budget_turns: 1,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: None,
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        store
            .insert_team_task(&TeamTaskRecord {
                dispatch_agent_id: None,
                attempt: 0,
                max_attempts: 3,
                id: task.clone(),
                team_id: team.clone(),
                column_id: None,
                title: "task".to_owned(),
                description: None,
                status: "ready".to_owned(),
                priority: 0,
                assignee_agent_id: None,
                depends_on_json: None,
                blocked_reason: None,
                review_state: None,
                heartbeat_at: None,
                created_at: now,
                updated_at: now,
                completed_at: None,
            })
            .unwrap();
        store
            .set_team_task_status(&task, "in_progress", None, None, None, None)
            .unwrap();
        store.record_team_task_dispatch(&task, &agent).unwrap();
        assert_eq!(
            store.team_agent_ids("/tmp").unwrap(),
            [(team.clone(), agent.clone())]
        );
        store
            .set_team_task_status(&task, "review", Some("review"), None, None, None)
            .unwrap();
        assert_eq!(store.team_agent_ids("/tmp").unwrap(), [(team, agent)]);
        store
            .set_team_task_status(&task, "done", None, None, None, None)
            .unwrap();
        assert!(store.team_agent_ids("/tmp").unwrap().is_empty());
    }
}
