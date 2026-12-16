// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use crate::{
    ToolServices,
    arguments::{optional_str, required_str},
    document_tools, git_tools, lsp_tools, media_tools, notebook, process_tools, search_tools,
    shell_tools, text_output, web_tools,
};
use blora_context::read_skill;
use blora_exec::LocalBackend;
use blora_types::{BloraError, Result};
use serde_json::Value;

pub(super) fn execute(
    backend: &LocalBackend,
    session_id: &str,
    name: &str,
    arguments: &Value,
    services: &ToolServices,
) -> Result<String> {
    match name {
        "read_file" => {
            let text = backend.read_file(required_str(arguments, "path")?)?;
            let offset = arguments.get("offset").and_then(Value::as_u64);
            let limit = arguments.get("limit").and_then(Value::as_u64);
            Ok(text_output::slice_lines(&text, offset, limit))
        }
        "write_file" => {
            backend.write_file(
                required_str(arguments, "path")?,
                required_str(arguments, "contents")?,
            )?;
            Ok("wrote file".to_owned())
        }
        "list_dir" => backend.list_dir(optional_str(arguments, "path").unwrap_or(".")),
        "search" | "grep" | "glob" => search_tools::execute(backend, name, arguments),
        "lsp" => lsp_tools::execute(backend, arguments),
        "notebook_edit" => notebook::execute(backend, arguments),
        "shell" => shell_tools::execute(backend, arguments, services),
        "skill" => read_skill(
            backend.policy().workspace().to_str().unwrap_or("."),
            required_str(arguments, "name")?,
        ),
        "git_status" | "git_diff" | "git_log" | "git_branch" | "git_worktree" => {
            git_tools::execute(backend, name, arguments)
        }
        "process" => process_tools::execute(backend, arguments),
        "handoff" => {
            let summary = required_str(arguments, "summary")?;
            let files = optional_str(arguments, "files").unwrap_or("");
            Ok(format!("HANDOFF\n{summary}\n{files}"))
        }
        "generate_image" => media_tools::generate_image(backend, session_id, arguments, services),
        "web_search" | "web_fetch" => web_tools::execute(backend, name, arguments, services),
        "read_document" => document_tools::read_document(backend, arguments),
        "apply_patch" => {
            let replace_all = arguments
                .get("replace_all")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let replaced = backend.apply_patch(
                required_str(arguments, "path")?,
                required_str(arguments, "old_string")?,
                required_str(arguments, "new_string")?,
                replace_all,
            )?;
            Ok(format!("patched file ({replaced} replacement(s))"))
        }
        other => Err(BloraError::Other(format!("unknown tool: {other}"))),
    }
}
