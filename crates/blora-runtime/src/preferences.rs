// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use crate::Runtime;
use blora_types::Result;

impl Runtime {
    pub fn tui_shadow_evaluation(&self) -> Result<bool> {
        self.store.tui_shadow_evaluation()
    }

    pub fn set_tui_shadow_evaluation(&self, enabled: bool) -> Result<()> {
        self.store.set_tui_shadow_evaluation(enabled)
    }

    pub fn clear_shadow_evaluations_older_than(&self, days: u32) -> Result<usize> {
        if days == 0 || days > 3650 {
            return Err(blora_types::BloraError::storage(
                "shadow retention must be between 1 and 3650 days",
            ));
        }
        let cutoff = chrono::Utc::now() - chrono::Duration::days(i64::from(days));
        self.store
            .clear_shadow_evaluations_before(&cutoff.to_rfc3339())
    }

    pub fn list_shadow_evaluations(
        &self,
        limit: usize,
    ) -> Result<Vec<blora_storage::ShadowEvaluationSummary>> {
        self.store.list_shadow_evaluations(limit)
    }

    pub fn label_shadow_evaluation(&self, candidate_id: &str, verdict: &str) -> Result<()> {
        self.store.label_shadow_evaluation(candidate_id, verdict)
    }

    pub fn tui_editor_workspace(&self, workspace: &str) -> Result<Option<String>> {
        self.store.tui_editor_workspace(workspace)
    }
    pub fn set_tui_editor_workspace(&self, workspace: &str, state: &str) -> Result<()> {
        self.store.set_tui_editor_workspace(workspace, state)
    }
    pub fn tui_reduce_motion(&self) -> Result<bool> {
        self.store.tui_reduce_motion()
    }
    pub fn set_tui_reduce_motion(&self, enabled: bool) -> Result<()> {
        self.store.set_tui_reduce_motion(enabled)
    }
    pub fn tui_message_roles(&self) -> Result<bool> {
        self.store.tui_message_roles()
    }

    pub fn set_tui_message_roles(&self, enabled: bool) -> Result<()> {
        self.store.set_tui_message_roles(enabled)
    }

    pub fn tui_permission_mode(&self) -> Result<Option<String>> {
        self.store.tui_permission_mode()
    }

    pub fn set_tui_permission_mode(&self, mode: &str) -> Result<()> {
        self.store.set_tui_permission_mode(mode)
    }

    pub fn tui_workspace_default(
        &self,
        workspace: &str,
    ) -> Result<Option<blora_storage::WorkspaceDefault>> {
        self.store.tui_workspace_default(workspace)
    }

    pub fn set_tui_workspace_default(
        &self,
        workspace: &str,
        provider: &str,
        model: &str,
    ) -> Result<()> {
        self.store
            .set_tui_workspace_default(workspace, provider, model)
    }
}
