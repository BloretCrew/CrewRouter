// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Provider-facing schemas for git inspection and worktree tools.

use crate::ToolSpec;
use serde_json::json;

pub(super) fn status() -> ToolSpec {
    ToolSpec {
        name: "git_status",
        description: "Show git status for the workspace.",
        parameters: json!({"type": "object", "properties": {}}),
        read_only: true,
    }
}

pub(super) fn diff() -> ToolSpec {
    ToolSpec {
        name: "git_diff",
        description: "Show uncommitted changes as a unified diff against HEAD. staged=true shows only the index; stat=true returns just the per-file summary; path limits the diff to one file or directory. Use it to review your own edits before finishing.",
        parameters: json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Workspace-relative file or directory"},
                "staged": {"type": "boolean", "description": "Diff the index against HEAD"},
                "stat": {"type": "boolean", "description": "Only the summary of changed files"}
            }
        }),
        read_only: true,
    }
}

pub(super) fn log() -> ToolSpec {
    ToolSpec {
        name: "git_log",
        description: "Show recent commits, newest first, one per line (hash, date, author, subject). limit defaults to 20 (max 200); path restricts history to one file or directory.",
        parameters: json!({
            "type": "object",
            "properties": {
                "limit": {"type": "integer", "minimum": 1, "maximum": 200},
                "path": {"type": "string", "description": "Workspace-relative file or directory"}
            }
        }),
        read_only: true,
    }
}

pub(super) fn branch() -> ToolSpec {
    ToolSpec {
        name: "git_branch",
        description: "Show git branches for the workspace.",
        parameters: json!({"type": "object", "properties": {}}),
        read_only: true,
    }
}

pub(super) fn worktree() -> ToolSpec {
    ToolSpec {
        name: "git_worktree",
        description: "List, add, enter, exit, or remove a git worktree inside the workspace. enter/exit change the session shell cwd.",
        parameters: json!({
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["list", "add", "enter", "exit", "remove"]},
                "path": {"type": "string"}
            }
        }),
        read_only: false,
    }
}
