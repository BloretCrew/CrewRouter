// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Built-in and workspace-defined subagent roles.

use super::SUBAGENT_TURNS;
use crate::config::HomeMode;
use crate::coordinator::RunOptions;
use crate::run_options::ModelTokenLimits;
use blora_storage::AgentRecord;
use blora_types::{BloraError, Result};
use std::collections::BTreeSet;

pub(super) fn format_agent(agent: &AgentRecord) -> String {
    format!(
        "{}  {}  {}  shared workspace  turns {}/{}  {}",
        agent.id,
        agent.role,
        agent.status,
        agent.budget_turns,
        agent.depth,
        agent.summary.as_deref().unwrap_or("")
    )
}

pub(super) fn subagent_brief(role: &str, duty: &str, prompt: &str, can_spawn: bool) -> String {
    let mut out = format!("[subagent:{role}] {duty}\n");
    out.push_str("This session shares the parent session's workspace.\n");
    out.push_str(
        "Your turn budget is small: work efficiently, use parallel read-only calls, and stop when the task is done.\n",
    );
    if !can_spawn {
        out.push_str("Do not spawn another subagent.\n");
    }
    out.push_str(
        "Finish with a final message for the parent agent: the result first, then key evidence (paths, commands, outputs), files changed if any, and open questions. The parent only sees that final message.\n\n<task>\n",
    );
    out.push_str(prompt.trim());
    out.push_str("\n</task>");
    out
}

#[derive(Default)]
pub(super) struct RoleSpec {
    pub(super) duty: String,
    pub(super) budget: u32,
    pub(super) read_only: bool,
    pub(super) tool_allowlist: Option<BTreeSet<String>>,
    pub(super) tool_denylist: BTreeSet<String>,
    pub(super) deny_delegation: bool,
    token_limits: ModelTokenLimits,
}

fn child_tool_denylist(depth: u32, role_spec: &RoleSpec) -> BTreeSet<String> {
    let mut denied = role_spec.tool_denylist.clone();
    if depth >= super::MAX_SUBAGENT_DEPTH || role_spec.deny_delegation {
        denied.extend(
            ["subagent", "delegate", "team", "team_task", "workflow"]
                .into_iter()
                .map(str::to_owned),
        );
    }
    denied
}

pub(super) fn child_run_options(
    parent: &RunOptions,
    role_spec: &RoleSpec,
    depth: u32,
) -> RunOptions {
    let read_only = role_spec.read_only
        || parent.read_only
        || parent.permission_mode() == blora_policy::PermissionMode::Plan;
    let tool_allowlist = match (&parent.tool_allowlist, &role_spec.tool_allowlist) {
        (Some(parent), Some(role)) => Some(parent.intersection(role).cloned().collect()),
        (parent, role) => parent.as_ref().or(role.as_ref()).cloned(),
    };
    let mut tool_denylist = child_tool_denylist(depth, role_spec);
    tool_denylist.extend(parent.tool_denylist.iter().cloned());
    RunOptions {
        model: parent.model.clone(),
        auto_approve: parent.auto_approve && !read_only,
        interactive: parent.interactive,
        can_ask: false,
        max_turns: role_spec.budget,
        provider: parent.provider.clone(),
        read_only,
        worktree: false,
        passport_user_token: parent.passport_user_token.clone(),
        permission: if read_only {
            Some(blora_policy::PermissionMode::Plan)
        } else {
            parent.permission
        },
        attachments: Vec::new(),
        output_schema: None,
        tool_allowlist,
        tool_denylist,
        model_token_limits: ModelTokenLimits {
            input: narrower_limit(
                parent.model_token_limits.input,
                role_spec.token_limits.input,
            ),
            output: narrower_limit(
                parent.model_token_limits.output,
                role_spec.token_limits.output,
            ),
        },
        recap: None,
        internal: false,
    }
}

fn narrower_limit(parent: Option<u32>, role: Option<u32>) -> Option<u32> {
    match (parent, role) {
        (Some(parent), Some(role)) => Some(parent.min(role)),
        (parent, role) => parent.or(role),
    }
}

pub(super) fn normalize_role(role: &str) -> String {
    let role = role.trim();
    if !role.is_empty()
        && role.len() <= 64
        && role
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        role.to_owned()
    } else {
        "worker".to_owned()
    }
}

pub(super) fn resolve_role(
    workspace: &str,
    role: &str,
    home: &HomeMode,
    inherit_env: bool,
) -> Result<RoleSpec> {
    let builtin = match role {
        "research" => Some((
            "You are a read-only research subagent. Investigate with read_file, list_dir, glob, search, and git tools. Do not edit files. Back every finding with a path:line reference or the command output it came from.",
            6,
            true,
        )),
        "review" => Some((
            "You are a read-only review subagent. Inspect the code or change described below. Report concrete problems ordered by severity (bug, risk, style), each with a path:line reference and a suggested fix. Say so if you find nothing significant.",
            6,
            true,
        )),
        "limit_review" => Some((
            r#"You are a read-only run-health reviewer. Inspect the parent run transcript and workspace evidence. Determine whether the agent is making legitimate progress or is stuck, repeating itself, or blocked. Return exactly one JSON object with keys status ("normal" or "abnormal"), diagnosis (string), and suggested_turns (positive integer when normal, otherwise 0). Do not edit files or delegate."#,
            6,
            true,
        )),
        "plan" => Some((
            "You are a read-only planning subagent. Study the relevant code, then produce an ordered implementation plan: steps, files to touch, risks, and how to verify each step. Do not edit files.",
            4,
            true,
        )),
        "code" => Some((
            "You are an implementation subagent. Make the change described below, following the existing conventions. Run the most relevant build or test command to verify it.",
            8,
            false,
        )),
        _ => None,
    };
    if let Some((duty, budget, read_only)) = builtin {
        let deny_delegation = role == "limit_review";
        return Ok(RoleSpec {
            duty: duty.to_owned(),
            budget,
            read_only,
            deny_delegation,
            ..RoleSpec::default()
        });
    }
    let home = match home {
        HomeMode::Explicit(path) => Some(path.clone()),
        HomeMode::EnvironmentDefault if inherit_env => std::env::var_os("BLORA_HOME")
            .map(std::path::PathBuf::from)
            .or_else(|| dirs::home_dir().map(|path| path.join(".blora"))),
        _ => None,
    };
    let workspace_roles = std::path::Path::new(workspace).join(".blora/agents");
    for dir in std::iter::once(workspace_roles).chain(home.map(|path| path.join("agents"))) {
        for path in [
            dir.join(format!("{role}.md")),
            dir.join(role).join("AGENT.md"),
        ] {
            if let Ok(text) = std::fs::read_to_string(&path) {
                return parse_role_text(&text).map_err(|error| {
                    BloraError::Policy(format!("invalid subagent role {}: {error}", path.display()))
                });
            }
        }
    }
    Ok(RoleSpec {
        duty: "You are a subagent working on one self-contained task for a parent agent."
            .to_owned(),
        budget: SUBAGENT_TURNS,
        read_only: false,
        ..RoleSpec::default()
    })
}

fn parse_role_text(text: &str) -> Result<RoleSpec> {
    let mut spec = RoleSpec {
        budget: SUBAGENT_TURNS,
        ..RoleSpec::default()
    };
    let mut body = text.trim();
    if let Some((opening, rest)) = body.split_once('\n')
        && opening.trim_end() == "---"
    {
        let (front, tail) = rest
            .split_inclusive('\n')
            .scan(0, |offset, line| {
                let start = *offset;
                *offset += line.len();
                Some((start, *offset, line))
            })
            .find(|(_, _, line)| line.trim_end() == "---")
            .map(|(start, end, _)| (&rest[..start], &rest[end..]))
            .ok_or_else(|| {
                BloraError::Policy("role frontmatter is missing its closing delimiter".to_owned())
            })?;
        for line in front.lines() {
            if let Some((key, value)) = line.split_once(':') {
                match key.trim() {
                    "budget" | "turns" | "max_turns" => spec.budget = role_limit(key, value, 40)?,
                    "readonly" | "read_only" => {
                        spec.read_only = role_bool(key, value)?;
                    }
                    "tools" | "tool_allowlist" => {
                        spec.tool_allowlist = Some(parse_tool_list(value)?);
                    }
                    "deny_tools" | "tool_denylist" => {
                        spec.tool_denylist = parse_tool_list(value)?;
                    }
                    "nested_delegation" => spec.deny_delegation = !role_bool(key, value)?,
                    "max_input_tokens" => {
                        spec.token_limits.input = Some(role_limit(key, value, u32::MAX)?)
                    }
                    "max_output_tokens" => {
                        spec.token_limits.output = Some(role_limit(key, value, u32::MAX)?)
                    }
                    _ => {}
                }
            }
        }
        body = tail.trim();
    }
    spec.duty = body.to_owned();
    Ok(spec)
}

fn role_limit(key: &str, value: &str, max: u32) -> Result<u32> {
    value
        .trim()
        .parse::<u32>()
        .ok()
        .filter(|value| (1..=max).contains(value))
        .ok_or_else(|| {
            BloraError::Policy(format!("{} must be an integer in 1..={max}", key.trim()))
        })
}

fn role_bool(key: &str, value: &str) -> Result<bool> {
    match value.trim() {
        "true" | "yes" | "1" => Ok(true),
        "false" | "no" | "0" => Ok(false),
        _ => Err(BloraError::Policy(format!(
            "{} must be a boolean",
            key.trim()
        ))),
    }
}

fn parse_tool_list(value: &str) -> Result<BTreeSet<String>> {
    let value = value.trim();
    let value = value
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(value);
    value
        .split([',', ' '])
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(|name| name.trim_matches(['\'', '"']))
        .map(|name| {
            if !name.is_empty()
                && name.chars().all(|character| {
                    character.is_ascii_alphanumeric()
                        || matches!(character, '-' | '_' | ':' | '/' | '.')
                })
            {
                Ok(name.to_owned())
            } else {
                Err(BloraError::Policy(format!("invalid tool name {name:?}")))
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_role_frontmatter_sets_duty_budget_and_readonly() {
        let role = parse_role_text(
            "---\nreadonly: true\nbudget: 5\n---\nInspect reports without edits.\n",
        )
        .unwrap();
        assert!(role.read_only);
        assert_eq!(role.budget, 5);
        assert_eq!(role.duty, "Inspect reports without edits.");
    }

    #[test]
    fn workspace_roles_override_explicit_home_and_disabled_home_hides_it() {
        let workspace = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let home_file = home.path().join("agents/custom.md");
        std::fs::create_dir_all(home_file.parent().unwrap()).unwrap();
        std::fs::write(&home_file, "home role").unwrap();
        let workspace_str = workspace.path().to_str().unwrap();
        let explicit = HomeMode::Explicit(home.path().to_path_buf());
        assert_eq!(
            resolve_role(workspace_str, "custom", &explicit, false)
                .unwrap()
                .duty,
            "home role"
        );
        assert_ne!(
            resolve_role(workspace_str, "custom", &HomeMode::Disabled, false)
                .unwrap()
                .duty,
            "home role"
        );
        let local_file = workspace.path().join(".blora/agents/custom/AGENT.md");
        std::fs::create_dir_all(local_file.parent().unwrap()).unwrap();
        std::fs::write(local_file, "workspace role").unwrap();
        assert_eq!(
            resolve_role(workspace_str, "custom", &explicit, false)
                .unwrap()
                .duty,
            "workspace role"
        );
    }

    #[test]
    fn invalid_role_names_fall_back_without_path_traversal() {
        assert_eq!(normalize_role("../outside"), "worker");
        assert_eq!(normalize_role("review"), "review");
    }

    #[test]
    fn limit_review_is_builtin_read_only_and_cannot_delegate() {
        let workspace = tempfile::tempdir().unwrap();
        let role = resolve_role(
            workspace.path().to_str().unwrap(),
            "limit_review",
            &HomeMode::Disabled,
            false,
        )
        .unwrap();
        assert!(role.read_only);
        assert!(role.deny_delegation);
        assert!(role.tool_denylist.is_empty());
    }

    #[test]
    fn child_run_options_force_plan_for_readonly_roles() {
        let parent = RunOptions {
            auto_approve: true,
            interactive: true,
            can_ask: true,
            worktree: true,
            attachments: vec![blora_content::AttachmentRef {
                id: "file".to_owned(),
                kind: "file".to_owned(),
                mime: "text/plain".to_owned(),
                name: None,
                path: "path".to_owned(),
                sha256: "hash".to_owned(),
                bytes: 1,
                width: None,
                height: None,
            }],
            output_schema: Some(serde_json::json!({"type": "object"})),
            ..RunOptions::default()
        };
        let role = RoleSpec {
            duty: "test".to_owned(),
            budget: 4,
            read_only: true,
            tool_allowlist: Some(["read_file".to_owned()].into_iter().collect()),
            tool_denylist: ["shell".to_owned()].into_iter().collect(),
            ..RoleSpec::default()
        };
        let child = child_run_options(&parent, &role, 2);
        assert_eq!(child.permission, Some(blora_policy::PermissionMode::Plan));
        assert!(!child.auto_approve);
        assert!(!child.can_ask);
        assert!(!child.worktree);
        assert!(child.attachments.is_empty());
        assert!(child.output_schema.is_none());
        assert_eq!(child.max_turns, 4);
        assert!(child.role_tool_allowed("read_file"));
        assert!(!child.role_tool_allowed("shell"));
        assert!(!child.role_tool_allowed("subagent"));
        let writable_role = RoleSpec {
            duty: "test".to_owned(),
            budget: 6,
            read_only: false,
            ..RoleSpec::default()
        };
        let writable = child_run_options(&parent, &writable_role, 1);
        assert_eq!(writable.permission, parent.permission);
        assert!(writable.auto_approve);
        assert_eq!(writable.passport_user_token, parent.passport_user_token);
        assert!(writable.role_tool_allowed("subagent"));
    }

    #[test]
    fn custom_role_frontmatter_parses_hard_tool_policy() {
        let role = parse_role_text(
            "---\ntools: [read_file, grep]\ndeny_tools: shell, delegate\n---\nInspect only.",
        )
        .unwrap();
        let allowed = role.tool_allowlist.as_ref().unwrap();
        assert!(allowed.contains("read_file"));
        assert!(allowed.contains("grep"));
        assert!(!allowed.contains("write_file"));
        assert!(role.tool_denylist.contains("shell"));
        assert!(role.tool_denylist.contains("delegate"));
    }

    #[test]
    fn custom_role_validates_budgets_and_inherits_parent_restrictions() {
        let role = parse_role_text(
            "---\nmax_turns: 4\nmax_input_tokens: 3000\nmax_output_tokens: 100\nnested_delegation: false\ntools: [read_file, grep, delegate]\nfuture_key: ignored\n---\nInspect only.",
        ).unwrap();
        let parent = RunOptions {
            read_only: true,
            tool_allowlist: Some(
                ["read_file", "delegate"]
                    .map(str::to_owned)
                    .into_iter()
                    .collect(),
            ),
            tool_denylist: ["grep".to_owned()].into_iter().collect(),
            model_token_limits: ModelTokenLimits {
                input: Some(1000),
                output: Some(200),
            },
            ..RunOptions::default()
        };
        let child = child_run_options(&parent, &role, 1);
        assert!(child.read_only);
        assert_eq!(child.max_turns, 4);
        assert_eq!(child.model_token_limits.input, Some(1000));
        assert_eq!(child.model_token_limits.output, Some(100));
        assert!(child.role_tool_allowed("read_file"));
        assert!(!child.role_tool_allowed("grep"));
        assert!(!child.role_tool_allowed("delegate"));
        for invalid in [
            "max_input_tokens: 0",
            "nested_delegation: maybe",
            "tools: [shell",
            "max_turns: 41",
        ] {
            assert!(
                parse_role_text(&format!("---\n{invalid}\n---\nbody")).is_err(),
                "{invalid}"
            );
        }
        assert!(parse_role_text("---\nreadonly: true\n---invalid\nbody").is_err());
    }
}
