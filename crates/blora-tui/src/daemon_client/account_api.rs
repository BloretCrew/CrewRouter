use super::{
    DaemonClient, DaemonClientError, DaemonRuntimeStatus, DaemonTask, DaemonUsage,
    DaemonUsageActivity, TuiPreferences, encode_query_component,
};

use serde::Deserialize;
use serde_json::Value;
use std::time::Duration;

impl DaemonClient {
    fn require_control_token(&self) -> Result<(), DaemonClientError> {
        if self.connection().control_token.is_none() {
            return Err(DaemonClientError::Decode(
                "daemon control token is unavailable".to_owned(),
            ));
        }
        Ok(())
    }

    pub fn daemon_status(&self) -> Result<Value, DaemonClientError> {
        self.require_control_token()?;
        self.execute(true, |connection| {
            self.agent
                .get(&format!("{}/daemon/status", connection.base_url))
                .set(
                    "X-Blora-Daemon-Control",
                    connection.control_token.as_deref().unwrap_or_default(),
                )
                .call()
        })
    }

    /// Typed view of the runtime work reported by `/daemon/status`.
    pub fn runtime_status(&self) -> Result<DaemonRuntimeStatus, DaemonClientError> {
        let value = self.daemon_status()?;
        serde_json::from_value(value).map_err(|error| DaemonClientError::Decode(error.to_string()))
    }

    pub fn stop_daemon(&self, stop_running: bool) -> Result<Value, DaemonClientError> {
        self.require_control_token()?;
        self.execute(false, |connection| {
            self.agent
                .post(&format!("{}/daemon/stop", connection.base_url))
                .timeout(Duration::from_secs(35))
                .set(
                    "X-Blora-Daemon-Control",
                    connection.control_token.as_deref().unwrap_or_default(),
                )
                .send_json(serde_json::json!({"stop_running":stop_running}))
        })
    }

    pub fn usage(&self, session_id: Option<&str>) -> Result<DaemonUsage, DaemonClientError> {
        let path = session_id.map_or_else(
            || "/api/usage".to_owned(),
            |id| format!("/api/usage?session={}", encode_query_component(id)),
        );
        self.get_json(&path)
    }

    pub fn usage_activity(&self, limit: usize) -> Result<DaemonUsageActivity, DaemonClientError> {
        if limit == 0 {
            return Err(DaemonClientError::Decode(
                "usage activity limit must be at least 1".to_owned(),
            ));
        }
        let limit = limit.clamp(1, 100_000);
        let response: Value = self.get_json(&format!("/api/usage/activity?limit={limit}"))?;
        if response["truncated"] == true {
            return Err(DaemonClientError::Decode(format!(
                "usage activity exceeded the requested {limit} row limit"
            )));
        }
        #[derive(Deserialize)]
        struct Response {
            samples: Vec<UsageSample>,
            sessions: Vec<UsageSessionSpan>,
        }
        #[derive(Deserialize)]
        struct UsageSample {
            day: String,
            model: String,
            session_id: String,
            input_tokens: u64,
            output_tokens: u64,
            cached_tokens: u64,
        }
        #[derive(Deserialize)]
        struct UsageSessionSpan {
            id: String,
            created_at: String,
            updated_at: String,
        }
        let response: Response = serde_json::from_value(response)
            .map_err(|error| DaemonClientError::Decode(error.to_string()))?;
        let samples = response
            .samples
            .into_iter()
            .map(|sample| {
                Ok(blora_storage::UsageSample {
                    day: chrono::NaiveDate::parse_from_str(&sample.day, "%Y-%m-%d")
                        .map_err(|error| DaemonClientError::Decode(error.to_string()))?,
                    model: sample.model,
                    session_id: sample.session_id,
                    input_tokens: sample.input_tokens,
                    output_tokens: sample.output_tokens,
                    cached_tokens: sample.cached_tokens,
                })
            })
            .collect::<Result<Vec<_>, DaemonClientError>>()?;
        let sessions = response
            .sessions
            .into_iter()
            .map(|session| {
                Ok(blora_storage::SessionSpan {
                    id: session.id,
                    created_at: chrono::DateTime::parse_from_rfc3339(&session.created_at)
                        .map_err(|error| DaemonClientError::Decode(error.to_string()))?
                        .with_timezone(&chrono::Utc),
                    updated_at: chrono::DateTime::parse_from_rfc3339(&session.updated_at)
                        .map_err(|error| DaemonClientError::Decode(error.to_string()))?
                        .with_timezone(&chrono::Utc),
                })
            })
            .collect::<Result<Vec<_>, DaemonClientError>>()?;
        if samples.len() > limit || sessions.len() > limit {
            return Err(DaemonClientError::Decode(format!(
                "daemon returned more than the requested {limit} usage rows"
            )));
        }
        Ok(DaemonUsageActivity { samples, sessions })
    }

    pub fn plugins(&self) -> Result<Value, DaemonClientError> {
        self.get_json("/api/plugins")
    }

    pub(crate) fn session_memories(
        &self,
        session_id: &blora_types::SessionId,
    ) -> Result<Value, DaemonClientError> {
        self.get_json(&format!("/api/sessions/{session_id}/memory"))
    }

    pub(crate) fn update_session_memory(
        &self,
        session_id: &blora_types::SessionId,
        action: &str,
        key: &str,
        value: &str,
    ) -> Result<Value, DaemonClientError> {
        self.post_json(
            &format!("/api/sessions/{session_id}/memory"),
            &serde_json::json!({"action":action,"key":key,"value":value}),
        )
    }

    pub fn web_access_status(&self, id: &str) -> Result<Value, DaemonClientError> {
        self.get_json(&format!(
            "/api/web-access?session={}",
            encode_query_component(id)
        ))
    }

    pub fn set_web_access(&self, id: &str, body: &Value) -> Result<Value, DaemonClientError> {
        self.put_json(
            &format!("/api/web-access?session={}", encode_query_component(id)),
            body,
        )
    }

    pub fn settings(&self) -> Result<Value, DaemonClientError> {
        self.get_json("/api/settings")
    }

    pub fn tui_preferences(&self) -> Result<TuiPreferences, DaemonClientError> {
        self.get_json("/api/tui/preferences")
    }

    /// Remembered provider/model for `workspace`. Daemons without the
    /// `tui.workspace_routing` capability return `None` instead of failing.
    pub fn tui_workspace_default(
        &self,
        workspace: &str,
    ) -> Result<Option<(String, String)>, DaemonClientError> {
        if !self.supports("tui.workspace_routing") {
            return Ok(None);
        }
        let path = format!(
            "/api/tui/preferences?workspace={}",
            encode_query_component(workspace)
        );
        let preferences: TuiPreferences = self.get_json(&path)?;
        Ok(preferences.workspace_default())
    }

    pub fn list_tasks(
        &self,
        session_id: Option<&str>,
    ) -> Result<Vec<DaemonTask>, DaemonClientError> {
        let path = session_id.map_or_else(
            || "/api/tasks".to_owned(),
            |id| format!("/api/tasks?session={}", encode_query_component(id)),
        );
        self.get_json(&path)
    }

    pub fn cancel_task(&self, task_id: &str) -> Result<Value, DaemonClientError> {
        self.post_json(
            &format!("/api/tasks/{task_id}/cancel"),
            &serde_json::json!({}),
        )
    }

    pub fn pause_task(&self, task_id: &str) -> Result<Value, DaemonClientError> {
        self.post_json(
            &format!("/api/tasks/{task_id}/pause"),
            &serde_json::json!({}),
        )
    }

    pub fn resume_task(&self, task_id: &str) -> Result<Value, DaemonClientError> {
        self.post_json(
            &format!("/api/tasks/{task_id}/resume"),
            &serde_json::json!({}),
        )
    }
}
