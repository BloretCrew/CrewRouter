// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_policy::PermissionMode;
use serde_json::Value;
use std::collections::BTreeSet;

/// Default model turns per run. Each turn is one model call plus its tool batch.
pub const DEFAULT_MAX_TURNS: u32 = 40;

#[derive(Clone, Debug, Default)]
pub struct WorkspaceInfo {
    pub path: String,
    pub files: String,
    pub entries: Vec<String>,
    pub git_status: String,
    pub git_branch_counts: String,
    pub git_diff: String,
    pub git_numstat: String,
    pub git_log: String,
    pub git_branch: String,
    pub git_stashes: String,
}

#[derive(Clone, Debug)]
pub struct RunOptions {
    pub model: String,
    /// Legacy switch: `true` means [`PermissionMode::Yolo`] unless `permission`
    /// is set explicitly. `false` falls through to [`PermissionMode::Auto`].
    pub auto_approve: bool,
    pub interactive: bool,
    pub max_turns: u32,
    pub provider: String,
    pub read_only: bool,
    pub worktree: bool,
    /// PassPort user token of the owner of this run; logged-in users default
    /// to the PassPort provider (`blora`) when no provider is requested.
    pub passport_user_token: Option<String>,
    /// Explicit permission mode. `None` derives from `read_only` / `auto_approve`.
    pub permission: Option<PermissionMode>,
    /// A person is watching and can answer `ask_user` questions. Independent
    /// of `interactive` (approvals): bypass-permission runs can still ask.
    pub can_ask: bool,
    /// Files or images attached to the user's prompt.
    pub attachments: Vec<blora_content::AttachmentRef>,
    /// Optional JSON schema for structured output.
    pub output_schema: Option<Value>,
    /// Hard subagent role boundary. `None` means no subagent-specific restriction.
    pub tool_allowlist: Option<BTreeSet<String>>,
    pub tool_denylist: BTreeSet<String>,
    /// Input token estimate and provider output cap for each primary model request.
    pub model_token_limits: ModelTokenLimits,
    /// Override the runtime completion-review setting for this run.
    pub recap: Option<bool>,
    /// Internal runtime work (for example a completion review). Internal runs
    /// skip memory distillation and stop hooks and never trigger another review.
    pub internal: bool,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct ModelTokenLimits {
    pub input: Option<u32>,
    pub output: Option<u32>,
}

impl RunOptions {
    #[must_use]
    pub fn role_tool_allowed(&self, name: &str) -> bool {
        if self.tool_denylist.contains(name) {
            return false;
        }
        self.tool_allowlist
            .as_ref()
            .is_none_or(|allowed| allowed.contains(name))
    }

    /// Effective permission mode: explicit `permission` wins, then `read_only`
    /// forces plan mode, then the legacy `auto_approve` flag, otherwise auto.
    #[must_use]
    pub fn permission_mode(&self) -> PermissionMode {
        if let Some(mode) = self.permission {
            return mode;
        }
        if self.read_only {
            return PermissionMode::Plan;
        }
        if self.auto_approve {
            PermissionMode::Yolo
        } else {
            PermissionMode::default()
        }
    }
}

impl Default for RunOptions {
    fn default() -> Self {
        Self {
            model: String::new(),
            auto_approve: false,
            interactive: false,
            max_turns: DEFAULT_MAX_TURNS,
            provider: String::new(),
            read_only: false,
            worktree: false,
            passport_user_token: None,
            permission: None,
            can_ask: false,
            attachments: Vec::new(),
            output_schema: None,
            tool_allowlist: None,
            tool_denylist: BTreeSet::new(),
            model_token_limits: ModelTokenLimits::default(),
            recap: None,
            internal: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_permission_precedes_read_only_and_legacy_approval() {
        let options = RunOptions {
            permission: Some(PermissionMode::Ask),
            read_only: true,
            auto_approve: true,
            ..RunOptions::default()
        };
        assert_eq!(options.permission_mode(), PermissionMode::Ask);
    }

    #[test]
    fn permission_defaults_follow_read_only_then_legacy_approval() {
        assert_eq!(
            RunOptions {
                read_only: true,
                auto_approve: true,
                ..RunOptions::default()
            }
            .permission_mode(),
            PermissionMode::Plan
        );
        assert_eq!(
            RunOptions {
                auto_approve: true,
                ..RunOptions::default()
            }
            .permission_mode(),
            PermissionMode::Yolo
        );
        assert_eq!(
            RunOptions::default().permission_mode(),
            PermissionMode::Auto
        );
        assert_eq!(
            RunOptions {
                auto_approve: false,
                permission: None,
                ..RunOptions::default()
            }
            .permission_mode(),
            PermissionMode::Auto
        );
    }
}
