use super::{DaemonClient, DaemonClientError, DirectoryListing, encode_query_component};

use serde_json::Value;

impl DaemonClient {
    pub fn workspace_snapshot(&self, session_id: &str) -> Result<Value, DaemonClientError> {
        self.get_json(&format!(
            "/api/workspace?session={}",
            encode_query_component(session_id)
        ))
    }

    pub(crate) fn workspace_directory(
        &self,
        session_id: &str,
        path: &str,
    ) -> Result<DirectoryListing, DaemonClientError> {
        self.get_json(&format!(
            "/api/sessions/{session_id}/workspace/directory?path={}",
            encode_query_component(path)
        ))
    }

    pub fn workspace_list(&self, session_id: &str, path: &str) -> Result<Value, DaemonClientError> {
        self.get_json(&format!(
            "/api/workspace/list?session={}&path={}",
            encode_query_component(session_id),
            encode_query_component(path)
        ))
    }

    pub fn workspace_file(&self, session_id: &str, path: &str) -> Result<Value, DaemonClientError> {
        self.get_json(&format!(
            "/api/workspace/file?session={}&path={}",
            encode_query_component(session_id),
            encode_query_component(path)
        ))
    }

    pub(crate) fn editable_workspace_file(
        &self,
        session_id: &str,
        path: &str,
    ) -> Result<Value, DaemonClientError> {
        self.get_json(&format!(
            "/api/workspace/file?session={}&path={}&editable=true",
            encode_query_component(session_id),
            encode_query_component(path)
        ))
    }

    pub fn write_workspace_file(
        &self,
        session_id: &str,
        path: &str,
        contents: &str,
        expected_revision: &str,
    ) -> Result<Value, DaemonClientError> {
        self.put_json(
            "/api/workspace/file",
            &serde_json::json!({
                "session": session_id,
                "path": path,
                "contents": contents,
                "expected_revision": expected_revision,
            }),
        )
    }

    pub fn git_sync(&self, session_id: &str, direction: &str) -> Result<Value, DaemonClientError> {
        if !matches!(direction, "pull" | "push") {
            return Err(DaemonClientError::Decode(
                "Git direction must be pull or push".to_owned(),
            ));
        }
        self.post_json(
            &format!("/api/sessions/{session_id}/git/sync"),
            &serde_json::json!({"confirmed":true,"direction":direction}),
        )
    }

    pub fn git_commit(
        &self,
        session_id: &str,
        message: &str,
        files: &[String],
    ) -> Result<Value, DaemonClientError> {
        self.post_json(
            &format!("/api/sessions/{session_id}/git/commit"),
            &serde_json::json!({"confirmed":true,"message":message,"files":files}),
        )
    }

    pub(crate) fn git_message(
        &self,
        session_id: &str,
        files: &[String],
    ) -> Result<Value, DaemonClientError> {
        self.post_json(
            &format!("/api/sessions/{session_id}/git/message"),
            &serde_json::json!({"files":files}),
        )
    }

    pub fn git_read(
        &self,
        session_id: &str,
        action: &str,
        file: Option<&str>,
    ) -> Result<Value, DaemonClientError> {
        let mut path = format!("/api/sessions/{session_id}/git/{action}");
        if let Some(file) = file {
            path.push_str("?file=");
            path.push_str(&encode_query_component(file));
        }
        self.get_json(&path)
    }
}
