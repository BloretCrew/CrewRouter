// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Built-in tools. Schemas are provider-facing; execution stays in-process.

use blora_content::ToolOutcome;
use blora_exec::LocalBackend;
use blora_types::{Mode, Result};
use serde_json::Value;

mod agent_schemas;
mod arguments;
mod artifact_schemas;
mod automation_schemas;
mod automation_tools;
mod catalog;
mod discovery_schemas;
mod document_tools;
mod execution_schemas;
mod external_schemas;
mod git_schemas;
mod git_tools;
mod image_detail;
mod interaction_schemas;
mod lsp_tools;
mod mcp_schemas;
mod media_schemas;
mod media_tools;
mod mode_policy;
mod notebook;
mod orchestration_schemas;
mod outcome_dispatch;
mod process_schemas;
mod process_tools;
mod registry;
mod search_schemas;
mod search_tools;
mod services;
mod shell_tools;
mod text_dispatch;
mod text_output;
mod ui_schemas;
mod web_tools;
pub use web_tools::format_page;
mod workspace_schemas;
pub use services::ToolServices;

#[derive(Clone, Debug)]
pub struct ToolSpec {
    pub name: &'static str,
    pub description: &'static str,
    pub parameters: Value,
    /// Read-only tools can run concurrently and are allowed in read-only roles.
    pub read_only: bool,
}

#[derive(Clone, Debug)]
pub struct ToolRegistry;

impl ToolRegistry {
    #[must_use]
    pub fn specs() -> Vec<ToolSpec> {
        catalog::specs()
    }

    /// Tools offered to the model for this session strategy.
    ///
    /// - Code: repository work (files, shell, git, plan, delegation).
    /// - Work: Code plus web research, office documents, and scheduling.
    /// - Agent: everything, including the self-improvement loop
    ///   (`skill_manage`, `session_search`).
    #[must_use]
    pub fn specs_for(mode: Mode) -> Vec<ToolSpec> {
        registry::specs_for(mode)
    }

    /// Whether `name` belongs to the tool set of `mode`.
    #[must_use]
    pub fn offered_in(mode: Mode, name: &str) -> bool {
        registry::offered_in(mode, name)
    }

    /// True for tools that never mutate workspace, processes, or memory.
    #[must_use]
    pub fn is_read_only(name: &str) -> bool {
        registry::is_read_only(name)
    }

    pub fn execute(backend: &LocalBackend, name: &str, arguments: &Value) -> Result<String> {
        Self::execute_for(backend, "", name, arguments)
    }

    /// Execute a tool and keep rich attachments.
    ///
    /// `execute_for` is the text-only compatibility surface; new tools that
    /// return images or files should add a branch here.
    pub fn execute_outcome_for(
        backend: &LocalBackend,
        session_id: &str,
        name: &str,
        arguments: &Value,
    ) -> Result<ToolOutcome> {
        Self::execute_outcome_with_services(
            backend,
            session_id,
            name,
            arguments,
            &ToolServices::legacy(),
        )
    }

    pub fn execute_outcome_with_services(
        backend: &LocalBackend,
        session_id: &str,
        name: &str,
        arguments: &Value,
        services: &ToolServices,
    ) -> Result<ToolOutcome> {
        outcome_dispatch::execute(backend, session_id, name, arguments, services)
    }

    pub fn execute_for(
        backend: &LocalBackend,
        session_id: &str,
        name: &str,
        arguments: &Value,
    ) -> Result<String> {
        Self::execute_with_services(
            backend,
            session_id,
            name,
            arguments,
            &ToolServices::legacy(),
        )
    }

    pub fn execute_with_services(
        backend: &LocalBackend,
        session_id: &str,
        name: &str,
        arguments: &Value,
        services: &ToolServices,
    ) -> Result<String> {
        text_dispatch::execute(backend, session_id, name, arguments, services)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn read_only_classification() {
        assert!(ToolRegistry::is_read_only("read_file"));
        assert!(ToolRegistry::is_read_only("view_image"));
        assert!(ToolRegistry::is_read_only("search"));
        assert!(ToolRegistry::is_read_only("glob"));
        assert!(ToolRegistry::is_read_only("update_plan"));
        assert!(ToolRegistry::is_read_only("skill"));
        assert!(!ToolRegistry::is_read_only("shell"));
        assert!(!ToolRegistry::is_read_only("apply_patch"));
        assert!(!ToolRegistry::is_read_only("generate_image"));
    }

    #[test]
    fn extracted_schema_groups_keep_catalog_order_and_metadata() {
        let specs = ToolRegistry::specs();
        let names: Vec<_> = specs.iter().map(|spec| spec.name).collect();
        assert_eq!(
            names,
            [
                "read_file",
                "view_image",
                "write_file",
                "list_dir",
                "search",
                "artifact",
                "lsp",
                "computer",
                "browser",
                "edit_image",
                "generate_video",
                "text_to_speech",
                "vision_analyze",
                "execute_code",
                "notebook_edit",
                "grep",
                "glob",
                "structured_output",
                "tool_search",
                "mcp_list_resources",
                "mcp_read_resource",
                "mcp_list_prompts",
                "mcp_get_prompt",
                "shell",
                "workflow",
                "goal",
                "team",
                "team_task",
                "schedule",
                "schedule_task",
                "git_status",
                "git_diff",
                "git_log",
                "git_branch",
                "git_worktree",
                "process",
                "apply_patch",
                "subagent",
                "delegate",
                "remember",
                "recall",
                "forget",
                "handoff",
                "skill",
                "generate_image",
                "update_plan",
                "enter_plan_mode",
                "exit_plan_mode",
                "ask_user",
                "present_ui",
                "web_search",
                "web_fetch",
                "read_document",
                "skill_manage",
                "session_search"
            ]
        );
        let start = names.iter().position(|name| *name == "edit_image").unwrap();
        assert_eq!(
            &names[start..start + 8],
            [
                "edit_image",
                "generate_video",
                "text_to_speech",
                "vision_analyze",
                "execute_code",
                "notebook_edit",
                "grep",
                "glob"
            ]
        );
        let mcp_start = names
            .iter()
            .position(|name| *name == "mcp_list_resources")
            .unwrap();
        assert_eq!(
            &names[mcp_start..mcp_start + 4],
            [
                "mcp_list_resources",
                "mcp_read_resource",
                "mcp_list_prompts",
                "mcp_get_prompt"
            ]
        );
        let workflow_start = names.iter().position(|name| *name == "workflow").unwrap();
        assert_eq!(
            &names[workflow_start..workflow_start + 6],
            [
                "workflow",
                "goal",
                "team",
                "team_task",
                "schedule",
                "schedule_task"
            ]
        );
        let git_start = names.iter().position(|name| *name == "git_status").unwrap();
        assert_eq!(
            &names[git_start..git_start + 5],
            [
                "git_status",
                "git_diff",
                "git_log",
                "git_branch",
                "git_worktree"
            ]
        );
        assert_eq!(
            &names[..5],
            [
                "read_file",
                "view_image",
                "write_file",
                "list_dir",
                "search"
            ]
        );
        let artifact_start = names.iter().position(|name| *name == "artifact").unwrap();
        assert_eq!(
            &names[artifact_start..artifact_start + 2],
            ["artifact", "lsp"]
        );
        let grep_start = names.iter().position(|name| *name == "grep").unwrap();
        assert_eq!(&names[grep_start..grep_start + 2], ["grep", "glob"]);
        let process_start = names.iter().position(|name| *name == "shell").unwrap();
        assert_eq!(
            &names[process_start..process_start + 3],
            ["shell", "workflow", "goal"]
        );
        let process_tools_start = names.iter().position(|name| *name == "process").unwrap();
        assert_eq!(
            &names[process_tools_start..process_tools_start + 3],
            ["process", "apply_patch", "subagent"]
        );
        let agent_start = names.iter().position(|name| *name == "subagent").unwrap();
        assert_eq!(
            &names[agent_start..agent_start + 7],
            [
                "subagent", "delegate", "remember", "recall", "forget", "handoff", "skill"
            ]
        );
        let interaction_start = names
            .iter()
            .position(|name| *name == "generate_image")
            .unwrap();
        assert_eq!(
            &names[interaction_start..interaction_start + 5],
            [
                "generate_image",
                "update_plan",
                "enter_plan_mode",
                "exit_plan_mode",
                "ask_user"
            ]
        );
        let web_start = names.iter().position(|name| *name == "web_search").unwrap();
        assert_eq!(
            &names[web_start..web_start + 3],
            ["web_search", "web_fetch", "read_document"]
        );
        let deferred_start = names
            .iter()
            .position(|name| *name == "skill_manage")
            .unwrap();
        assert_eq!(
            &names[deferred_start..deferred_start + 2],
            ["skill_manage", "session_search"]
        );
        for name in [
            "execute_code",
            "notebook_edit",
            "mcp_list_resources",
            "mcp_read_resource",
            "mcp_list_prompts",
            "mcp_get_prompt",
            "workflow",
            "goal",
            "team",
            "team_task",
            "schedule",
            "schedule_task",
            "git_status",
            "git_diff",
            "git_log",
            "git_branch",
            "git_worktree",
            "read_file",
            "view_image",
            "write_file",
            "list_dir",
            "search",
            "artifact",
            "lsp",
            "grep",
            "glob",
            "shell",
            "process",
            "apply_patch",
            "subagent",
            "delegate",
            "remember",
            "recall",
            "forget",
            "handoff",
            "skill",
            "structured_output",
            "tool_search",
            "generate_image",
            "update_plan",
            "enter_plan_mode",
            "exit_plan_mode",
            "ask_user",
        ] {
            let expected_read_only = !matches!(
                name,
                "execute_code"
                    | "notebook_edit"
                    | "workflow"
                    | "goal"
                    | "team"
                    | "team_task"
                    | "schedule"
                    | "schedule_task"
                    | "git_worktree"
                    | "write_file"
                    | "shell"
                    | "process"
                    | "apply_patch"
                    | "subagent"
                    | "delegate"
                    | "remember"
                    | "forget"
                    | "artifact"
                    | "generate_image"
                    | "enter_plan_mode"
                    | "exit_plan_mode"
            );
            assert_eq!(
                ToolRegistry::is_read_only(name),
                expected_read_only,
                "{name}"
            );
        }
    }

    #[test]
    fn imagine_mode_hides_shell_and_writes() {
        let names: Vec<_> = ToolRegistry::specs_for(Mode::Imagine)
            .into_iter()
            .map(|spec| spec.name)
            .collect();
        assert_eq!(names.len(), 4);
        for name in [
            "generate_image",
            "edit_image",
            "generate_video",
            "text_to_speech",
        ] {
            assert!(names.contains(&name), "{name}");
        }
        assert!(!names.contains(&"shell"));
        let code: Vec<_> = ToolRegistry::specs_for(Mode::Code)
            .into_iter()
            .map(|spec| spec.name)
            .collect();
        assert!(!code.contains(&"generate_image"));
    }

    #[test]
    fn modes_get_their_own_tool_sets() {
        let names = |mode| {
            ToolRegistry::specs_for(mode)
                .into_iter()
                .map(|spec| spec.name)
                .collect::<Vec<_>>()
        };
        let code = names(Mode::Code);
        let work = names(Mode::Work);
        let agent = names(Mode::Agent);
        for name in [
            "read_file",
            "apply_patch",
            "shell",
            "ask_user",
            "delegate",
            "update_plan",
        ] {
            assert!(code.contains(&name) && work.contains(&name) && agent.contains(&name));
        }
        assert!(!code.contains(&"skill_manage"));
        for name in ["web_search", "web_fetch", "read_document"] {
            assert!(
                code.contains(&name) && work.contains(&name) && agent.contains(&name),
                "{name}"
            );
        }
        assert!(work.contains(&"schedule_task") && agent.contains(&"schedule_task"));
        assert!(!work.contains(&"skill_manage"));
        assert!(!work.contains(&"subagent"));
        assert!(agent.contains(&"subagent"));
        assert!(agent.contains(&"skill_manage") && agent.contains(&"session_search"));
    }

    #[test]
    fn web_tools_respect_network_policy() {
        let dir = tempfile::tempdir().unwrap();
        let backend = LocalBackend::new(blora_policy::Policy::new(dir.path(), true).unwrap());
        // BLORA_NETWORK is unset in tests, so the network is denied.
        if std::env::var_os("BLORA_NETWORK").is_none() {
            let err = ToolRegistry::execute(
                &backend,
                "web_fetch",
                &json!({"url": "https://example.com"}),
            )
            .unwrap_err();
            assert!(err.to_string().contains("web_fetch"), "{err}");
        }
        assert!(
            ToolRegistry::execute(&backend, "read_document", &json!({"path": "missing.docx"}))
                .is_err()
        );
    }

    #[test]
    fn view_image_returns_an_attachment() {
        const PNG_1X1: &[u8] = &[
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41, 0x54, 0x78,
            0x9C, 0x62, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
            0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ];
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("dot.png"), PNG_1X1).unwrap();
        let backend = LocalBackend::new(blora_policy::Policy::new(dir.path(), true).unwrap());
        let outcome = ToolRegistry::execute_outcome_for(
            &backend,
            "ses_test",
            "view_image",
            &json!({"path": "dot.png"}),
        )
        .unwrap();
        assert!(outcome.parts.iter().any(|part| part.is_image()));
        let attachments = outcome.attachments();
        assert_eq!(attachments.len(), 1);
        assert_eq!(attachments[0].kind, "image");
        assert_eq!(attachments[0].mime, "image/png");

        let read = ToolRegistry::execute_outcome_for(
            &backend,
            "ses_test",
            "read_file",
            &json!({"path": "dot.png"}),
        )
        .unwrap();
        assert!(read.parts.iter().any(|part| part.is_image()));
    }

    #[test]
    fn git_tools_declare_parameters() {
        let specs = ToolRegistry::specs();
        let diff = specs.iter().find(|s| s.name == "git_diff").unwrap();
        assert!(diff.parameters["properties"]["staged"].is_object());
        let log = specs.iter().find(|s| s.name == "git_log").unwrap();
        assert!(log.parameters["properties"]["limit"].is_object());
    }
}
