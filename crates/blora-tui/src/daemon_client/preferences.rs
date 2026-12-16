use super::{DaemonClient, DaemonClientError, TuiPreferences};

use serde_json::Value;

impl DaemonClient {
    pub fn session_editor_workspace(
        &self,
        session_id: &str,
    ) -> Result<Option<String>, DaemonClientError> {
        let response: Value =
            self.get_json(&format!("/api/sessions/{session_id}/tui/editor-workspace"))?;
        match response.get("state") {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(state)) => Ok(Some(state.clone())),
            Some(_) => Err(DaemonClientError::Decode(
                "session editor workspace state must be a string or null".to_owned(),
            )),
        }
    }

    pub fn update_session_editor_workspace(
        &self,
        session_id: &str,
        state: &str,
    ) -> Result<Value, DaemonClientError> {
        self.put_json(
            &format!("/api/sessions/{session_id}/tui/editor-workspace"),
            &serde_json::json!({"state":state}),
        )
    }

    pub fn update_tui_preferences(
        &self,
        reduce_motion: Option<bool>,
        message_roles: Option<bool>,
        onboarding_version: Option<u32>,
        permission_mode: Option<&str>,
    ) -> Result<TuiPreferences, DaemonClientError> {
        self.update_tui_preferences_with_shadow(
            reduce_motion,
            message_roles,
            onboarding_version,
            permission_mode,
            None,
        )
    }

    pub fn update_tui_preferences_with_shadow(
        &self,
        reduce_motion: Option<bool>,
        message_roles: Option<bool>,
        onboarding_version: Option<u32>,
        permission_mode: Option<&str>,
        permission_shadow_evaluation: Option<bool>,
    ) -> Result<TuiPreferences, DaemonClientError> {
        self.post_json(
            "/api/tui/preferences",
            &serde_json::json!({
                "reduce_motion": reduce_motion,
                "message_roles": message_roles,
                "onboarding_version": onboarding_version,
                "permission_mode": permission_mode,
                "permission_shadow_evaluation": permission_shadow_evaluation,
            }),
        )
    }

    pub fn set_permission_shadow_evaluation(
        &self,
        enabled: bool,
    ) -> Result<TuiPreferences, DaemonClientError> {
        self.update_tui_preferences_with_shadow(None, None, None, None, Some(enabled))
    }

    pub fn label_permission_shadow_evaluation(
        &self,
        candidate_id: &str,
        verdict: &str,
    ) -> Result<(), DaemonClientError> {
        let _: Value = self.post_json(
            &format!("/api/tui/permission-shadow/{candidate_id}"),
            &serde_json::json!({"verdict": verdict}),
        )?;
        Ok(())
    }

    /// Persist the provider/model a workspace should reuse for new sessions.
    pub fn update_tui_workspace_default(
        &self,
        workspace: &str,
        provider: &str,
        model: &str,
    ) -> Result<TuiPreferences, DaemonClientError> {
        if !self.supports("tui.workspace_routing") {
            return Err(DaemonClientError::UnsupportedCapability {
                capability: "tui.workspace_routing",
            });
        }
        self.post_json(
            "/api/tui/preferences",
            &serde_json::json!({
                "workspace": workspace,
                "provider": provider,
                "model": model,
            }),
        )
    }
}
