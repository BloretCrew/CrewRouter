// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use crate::{CompileOptions, project_rules, prompt_policy::DEFAULT_TOOL_NAMES, skills};

pub(super) fn compile(
    workspace: &str,
    mode: &str,
    tool_names: &[String],
    options: &CompileOptions,
) -> String {
    let tools = if mode == "imagine" {
        "generate_image".to_owned()
    } else if tool_names.is_empty() {
        DEFAULT_TOOL_NAMES.to_owned()
    } else {
        tool_names.join(", ")
    };
    let label = options.mode_label.as_deref().unwrap_or(mode);
    let mut out = format!("Mode: {label}\nTools: {tools}");
    if mode == "imagine" {
        return out;
    }
    if options.include_rules
        && let Some(rules) = project_rules::project_rules_with(
            workspace,
            options.home.as_deref(),
            options.use_env_home,
        )
    {
        out.push_str("\n\nProject rules:\n");
        out.push_str(&rules);
    }
    if options.include_skills
        && let Some(skills) =
            skills::summaries_with(workspace, options.home.as_deref(), options.use_env_home)
    {
        out.push_str("\n\nSkills:\n");
        out.push_str(&skills);
    }
    if options.include_memory
        && let Some(memory) = project_rules::read_capped(
            &std::path::Path::new(workspace).join(".blora/memory.md"),
            3000,
        )
    {
        out.push_str("\n\nMemories:\n");
        out.push_str(&memory);
    }
    out
}

pub(super) fn compile_default(workspace: &str, mode: &str, tool_names: &[String]) -> String {
    compile(
        workspace,
        mode,
        tool_names,
        &crate::CompileOptions::default(),
    )
}
