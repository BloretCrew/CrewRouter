use super::{
    ClientLease, DaemonClient, DaemonClientError, DaemonSessionSummary, SessionPreview,
    SessionSearchPage, SessionSnapshot, encode_query_component,
};

use serde_json::Value;

impl DaemonClient {
    pub fn pending_approvals(&self, session_id: &str) -> Result<Vec<Value>, DaemonClientError> {
        self.get_json(&format!(
            "/api/approvals?session={}",
            encode_query_component(session_id)
        ))
    }

    pub fn resolve_approval(
        &self,
        approval_id: &str,
        allow: bool,
    ) -> Result<Value, DaemonClientError> {
        self.post_json(
            &format!(
                "/api/approvals/{}/resolve",
                encode_query_component(approval_id)
            ),
            &serde_json::json!({"allow":allow}),
        )
    }

    pub fn connect_session(&self, session_id: &str) -> Result<ClientLease, DaemonClientError> {
        self.post_empty_json(&format!("/api/sessions/{session_id}/clients"))
    }

    pub fn heartbeat(
        &self,
        session_id: &str,
        client_id: &str,
    ) -> Result<ClientLease, DaemonClientError> {
        self.post_empty_json(&format!("/api/sessions/{session_id}/clients/{client_id}"))
    }

    pub fn exit_session(
        &self,
        session_id: &str,
        client_id: &str,
        decision: &str,
    ) -> Result<Value, DaemonClientError> {
        self.post_json(
            &format!("/api/sessions/{session_id}/clients/{client_id}/exit"),
            &serde_json::json!({"decision":decision}),
        )
    }

    pub fn leave(&self, session_id: &str, client_id: &str) -> Result<Value, DaemonClientError> {
        self.delete_json(&format!(
            "/api/sessions/{session_id}/clients/{client_id}/leave"
        ))
    }

    pub fn list_sessions(&self) -> Result<Vec<Value>, DaemonClientError> {
        self.get_json("/api/sessions")
    }

    pub fn list_session_summaries(&self) -> Result<Vec<DaemonSessionSummary>, DaemonClientError> {
        self.get_json("/api/sessions?include_children=true")
    }

    pub fn create_session(&self, title: Option<&str>) -> Result<Value, DaemonClientError> {
        self.create_session_with_options(title, None, None)
    }

    pub fn create_session_with_options(
        &self,
        title: Option<&str>,
        workspace: Option<&str>,
        mode: Option<&str>,
    ) -> Result<Value, DaemonClientError> {
        self.post_json(
            "/api/sessions",
            &serde_json::json!({"title":title,"workspace":workspace,"mode":mode}),
        )
    }

    pub fn set_session_harness(
        &self,
        session_id: &str,
        harness: &str,
    ) -> Result<Value, DaemonClientError> {
        self.set_session_harness_at(session_id, harness, None)
    }

    pub(crate) fn set_session_harness_at(
        &self,
        session_id: &str,
        harness: &str,
        expected_sequence: Option<u64>,
    ) -> Result<Value, DaemonClientError> {
        self.post_json(
            &format!("/api/sessions/{session_id}/harness"),
            &serde_json::json!({"harness":harness,"expected_sequence":expected_sequence}),
        )
    }

    pub fn set_session_routing(
        &self,
        session_id: &str,
        provider: &str,
        model: &str,
    ) -> Result<Value, DaemonClientError> {
        self.set_session_routing_at(session_id, provider, model, None)
    }

    pub(crate) fn set_session_routing_at(
        &self,
        session_id: &str,
        provider: &str,
        model: &str,
        expected_sequence: Option<u64>,
    ) -> Result<Value, DaemonClientError> {
        self.post_json(
            &format!("/api/sessions/{session_id}/routing"),
            &serde_json::json!({"provider":provider,"model":model,"expected_sequence":expected_sequence}),
        )
    }

    pub fn set_session_mode(
        &self,
        session_id: &str,
        mode: &str,
    ) -> Result<Value, DaemonClientError> {
        self.set_session_mode_at(session_id, mode, None)
    }

    pub(crate) fn set_session_mode_at(
        &self,
        session_id: &str,
        mode: &str,
        expected_sequence: Option<u64>,
    ) -> Result<Value, DaemonClientError> {
        self.post_json(
            &format!("/api/sessions/{session_id}/mode"),
            &serde_json::json!({"mode":mode,"expected_sequence":expected_sequence}),
        )
    }

    pub fn fork_session(&self, session_id: &str) -> Result<Value, DaemonClientError> {
        self.post_json(
            &format!("/api/sessions/{session_id}/fork"),
            &serde_json::json!({}),
        )
    }

    pub fn archive_session(&self, session_id: &str) -> Result<Value, DaemonClientError> {
        self.post_json(
            &format!("/api/sessions/{session_id}/archive"),
            &serde_json::json!({}),
        )
    }

    pub fn resume_session(&self, session_id: &str) -> Result<Value, DaemonClientError> {
        self.post_json(
            &format!("/api/sessions/{session_id}/resume"),
            &serde_json::json!({}),
        )
    }

    pub fn search_sessions_page(
        &self,
        query: &str,
        limit: usize,
        cursor: Option<&str>,
    ) -> Result<SessionSearchPage, DaemonClientError> {
        let limit = limit.clamp(1, 50);
        let mut path = format!(
            "/api/sessions/search?q={}&limit={limit}",
            encode_query_component(query)
        );
        if let Some(cursor) = cursor {
            path.push_str("&cursor=");
            path.push_str(cursor);
        }
        self.get_json(&path)
    }

    pub fn session_previews(
        &self,
        session_ids: &[String],
    ) -> Result<Vec<SessionPreview>, DaemonClientError> {
        if session_ids.len() > 50 {
            return Err(DaemonClientError::Decode(
                "at most 50 session previews may be requested".to_owned(),
            ));
        }
        let response: Value = self.post_json(
            "/api/sessions/previews",
            &serde_json::json!({"ids":session_ids}),
        )?;
        serde_json::from_value(response["previews"].clone())
            .map_err(|error| DaemonClientError::Decode(error.to_string()))
    }

    pub fn show_session(&self, session_id: &str) -> Result<SessionSnapshot, DaemonClientError> {
        self.get_json(&format!("/api/sessions/{session_id}"))
    }
}
