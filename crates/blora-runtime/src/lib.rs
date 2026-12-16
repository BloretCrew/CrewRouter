// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! In-process runtime shared by CLI, TUI, and Web.

mod agents;
mod approvals;
mod catalog;
mod compact;
mod config;
mod coordinator;
mod coordinator_helpers;
mod cron;
mod external;
mod goals;
pub mod hooks;
pub mod host_tools;
mod inbox;
mod input;
mod market;
mod mcp;
mod run_options;
pub use mcp::McpManager;
mod memory;
mod onboarding;
mod plugins;
mod preferences;
mod recap;
mod session_mentions;
mod skills;
mod team;
mod work;
mod workflow;

#[cfg(test)]
mod test_support;

pub use agents::{
    AgentActivityItem, MAX_RUNNING_CHILDREN, MAX_SUBAGENT_DEPTH, SUBAGENT_TURNS, SubagentCancel,
    SubagentDetails, SubagentMetricsSnapshot,
};
pub use blora_exec::{GitIndicator, command, open_url};
pub use blora_policy::PermissionMode;
pub use blora_tools::ToolServices;
pub use blora_types::CancelToken;
pub use compact::{COMPACTION_BREAKER, CompactionReport};
pub use config::{
    ApprovalDecision, ApprovalHandler, ApprovalPolicy, ApprovalRequest, CallbackConfig,
    ContextConfig, Features, HomeMode, Limits, PromptConfig, ProviderSource, QuestionAnswer,
    QuestionHandler, QuestionPolicy, QuestionRequest, RecapMode, RuntimeConfig, ToolPolicy,
};
pub use coordinator::Runtime;
pub use cron::next_cron;
pub use host_tools::{HostToolRegistry, KernelTool, KernelToolContext, KernelToolError};
pub use input::{NO_USER, format_question_answers};
pub use market::{
    Marketplace, install as install_plugin, load_index, uninstall as uninstall_plugin,
};
pub use plugins::PluginSpec;
pub use run_options::{DEFAULT_MAX_TURNS, ModelTokenLimits, RunOptions, WorkspaceInfo};
pub use skills::MAX_SKILL_BYTES;
