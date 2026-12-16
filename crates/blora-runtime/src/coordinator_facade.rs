// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

impl Runtime {
    pub fn export_session(&self, session_id: &SessionId) -> Result<serde_json::Value> {
        let events = self.events(session_id)?;
        serde_json::to_value(events).map_err(|err| BloraError::event(err.to_string()))
    }

    pub fn list_plugins(&self, workspace: &std::path::Path) -> Vec<crate::plugins::PluginSpec> {
        crate::plugins::load(workspace)
    }

    pub fn queue_steer(&self, session_id: &SessionId, message: &str) -> Result<()> {
        if message.trim().is_empty() {
            return Err(BloraError::Other("steer message is empty".to_owned()));
        }
        self.submit_input(session_id, "steer", message, Vec::new(), "")
            .map(|_| ())
    }

    pub fn list_sessions(&self) -> Result<Vec<SessionSummary>> {
        self.store.list_sessions()
    }

    pub fn prune_empty_sessions(&self, keep: Option<&SessionId>) -> Result<usize> {
        self.store.prune_empty_sessions(keep)
    }

    pub fn list_sessions_for_user(&self, user_id: Option<&str>) -> Result<Vec<SessionSummary>> {
        self.store.list_sessions_for_user(user_id)
    }

    pub fn create_user(&self, name: &str) -> Result<(blora_storage::UserRecord, String)> {
        self.store.create_user(name)
    }

    pub fn user_by_token(&self, token: &str) -> Result<Option<blora_storage::UserRecord>> {
        self.store.user_by_token(token)
    }

    pub fn refresh_passport_token(
        &self,
        username: &str,
        app_token: &str,
        refresh_token: Option<&str>,
        token_expires_at: Option<chrono::DateTime<chrono::Utc>>,
    ) -> Result<Option<blora_storage::UserRecord>> {
        self.store
            .update_passport_tokens(username, app_token, refresh_token, token_expires_at)
    }

    pub fn upsert_passport_user(
        &self,
        username: &str,
        nickname: Option<&str>,
        avatar: Option<&str>,
        email: Option<&str>,
        app_token: Option<&str>,
        refresh_token: Option<&str>,
        token_expires_at: Option<chrono::DateTime<chrono::Utc>>,
    ) -> Result<blora_storage::UserRecord> {
        self.store.upsert_passport_user(
            username,
            nickname,
            avatar,
            email,
            app_token,
            refresh_token,
            token_expires_at,
        )
    }

    pub fn user_by_passport_username(
        &self,
        username: &str,
    ) -> Result<Option<blora_storage::UserRecord>> {
        self.store.user_by_passport_username(username)
    }

    pub fn clear_passport_users(&self) -> Result<usize> {
        self.store.clear_passport_users()
    }

    pub fn list_users(&self) -> Result<Vec<blora_storage::UserRecord>> {
        self.store.list_users()
    }

    pub fn set_session_user(&self, session_id: &SessionId, user_id: &str) -> Result<()> {
        self.store.set_session_user(session_id, user_id)
    }

    pub fn session_user_id(&self, session_id: &SessionId) -> Result<Option<String>> {
        self.store.session_user_id(session_id)
    }

    pub fn search_sessions(&self, query: &str) -> Result<Vec<SessionSummary>> {
        self.search_sessions_for_user(query, None)
    }

    pub fn search_sessions_for_user(
        &self,
        query: &str,
        user_id: Option<&str>,
    ) -> Result<Vec<SessionSummary>> {
        let needle = query.trim().to_lowercase();
        let sessions = self.store.list_sessions_for_user(user_id)?;
        if needle.is_empty() {
            return Ok(sessions);
        }
        let matched: std::collections::HashSet<String> = self
            .store
            .search_transcripts(query, 200, None, user_id)?
            .into_iter()
            .map(|hit| hit.session_id)
            .collect();
        Ok(sessions
            .into_iter()
            .filter(|summary| {
                let hay = format!("{} {}", summary.id, summary.title.as_deref().unwrap_or(""))
                    .to_lowercase();
                hay.contains(&needle) || matched.contains(summary.id.as_str())
            })
            .collect())
    }

    pub fn list_artifacts(
        &self,
        session_id: Option<&SessionId>,
    ) -> Result<Vec<blora_storage::ArtifactRecord>> {
        self.store.list_artifacts(session_id)
    }

    pub fn read_workspace_file(&self, workspace: &std::path::Path, path: &str) -> Result<String> {
        let policy = Policy::new(workspace, true)?;
        LocalBackend::new(policy).read_file(path)
    }

    pub fn session_workspace_path(&self, session_id: &SessionId) -> Result<String> {
        self.store.session_workspace_path(session_id)
    }

    pub fn session_parent(&self, session_id: &SessionId) -> Result<Option<SessionId>> {
        self.store.session_parent(session_id)
    }

    pub fn show_session(&self, session_id: &SessionId) -> Result<SessionProjection> {
        self.store.load_projection(session_id)
    }

    pub fn replay_session(&self, session_id: &SessionId) -> Result<SessionProjection> {
        self.store.load_projection(session_id)
    }

    pub fn recover_interrupted_run_requests(&self) -> Result<usize> {
        self.store.recover_interrupted_run_requests()
    }

    pub fn recover_agent_follow_up_tasks(&self) -> Result<usize> {
        self.store.recover_agent_follow_up_tasks(chrono::Utc::now())
    }

    pub fn reserve_run_request(
        &self,
        session_id: &SessionId,
        request_id: &str,
        prompt_hash: &str,
    ) -> Result<bool> {
        self.store
            .reserve_run_request(session_id, request_id, prompt_hash)
    }

    pub fn list_run_requests(
        &self,
        session_id: &SessionId,
    ) -> Result<Vec<blora_storage::RunRequestRecord>> {
        self.store.list_run_requests(session_id)
    }

    pub fn get_run_request(
        &self,
        session_id: &SessionId,
        request_id: &str,
    ) -> Result<Option<blora_storage::RunRequestRecord>> {
        self.store.get_run_request(session_id, request_id)
    }

    pub fn finish_run_request(
        &self,
        session_id: &SessionId,
        request_id: &str,
        run_id: Option<&str>,
        status: &str,
    ) -> Result<()> {
        self.store
            .finish_run_request(session_id, request_id, run_id, status)
    }

    pub fn events(&self, session_id: &SessionId) -> Result<Vec<EventEnvelope>> {
        self.store.load_events(session_id)
    }

    pub fn events_after_limit(
        &self,
        session_id: &SessionId,
        after: u64,
        limit: usize,
    ) -> Result<Vec<EventEnvelope>> {
        self.store.load_events_after_limit(session_id, after, limit)
    }
}
