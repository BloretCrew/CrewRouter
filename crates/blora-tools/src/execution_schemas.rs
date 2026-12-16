// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Provider-facing schemas for code execution and notebook editing.

use crate::ToolSpec;
use serde_json::json;

pub(super) fn execute_code() -> ToolSpec {
    ToolSpec {
        name: "execute_code",
        description: "Run Python or JavaScript with a bridge to Blora tools. Scripts call call_tool(name, arguments), log(text), and finish(value). Allowed tools are read/write/edit/search/git/web/process/doc tools; recursive execute_code, subagents, user questions, and team/goal tools are blocked.",
        parameters: json!({
            "type": "object",
            "properties": {
                "language": {"type": "string", "enum": ["python", "javascript"]},
                "code": {"type": "string"},
                "description": {"type": "string"},
                "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": 600},
                "max_tool_calls": {"type": "integer", "minimum": 1, "maximum": 200}
            },
            "required": ["language", "code"]
        }),
        read_only: false,
    }
}

pub(super) fn notebook_edit() -> ToolSpec {
    ToolSpec {
        name: "notebook_edit",
        description: "Read or edit Jupyter notebooks (.ipynb) without executing them. Actions: read, insert, replace, delete, move, edit. Edits clear code cell outputs and execution_count.",
        parameters: json!({
            "type": "object",
            "properties": {
                "path": {"type": "string"},
                "action": {"type": "string", "enum": ["read", "insert", "replace", "delete", "move", "edit"]},
                "cell_id": {"type": "string"},
                "index": {"type": "integer", "minimum": 0},
                "cell_type": {"type": "string", "enum": ["code", "markdown", "raw"]},
                "source": {"type": "string"},
                "old_string": {"type": "string"},
                "new_string": {"type": "string"},
                "to": {"type": "integer", "minimum": 0}
            },
            "required": ["path", "action"]
        }),
        read_only: false,
    }
}
