// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Provider-facing schemas for shell, background process, and patch tools.

use crate::ToolSpec;
use serde_json::json;

pub(super) fn shell() -> ToolSpec {
    ToolSpec {
        name: "shell",
        description: "Run a shell command. The session remembers a working directory inside the workspace: pass cwd to set it, or use a bare cd. timeout_seconds caps foreground commands (default 30, max 600).",
        parameters: json!({
            "type": "object",
            "properties": {
                "command": {"type": "string"},
                "cwd": {"type": "string", "description": "Workspace-relative directory. Becomes the session working directory."},
                "background": {"type": "boolean"},
                "pty": {"type": "boolean"},
                "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": 600}
            },
            "required": ["command"]
        }),
        read_only: false,
    }
}

pub(super) fn process() -> ToolSpec {
    ToolSpec {
        name: "process",
        description: "Manage background processes started by Blora. action=list shows tracked processes; output returns new output after cursor; wait blocks until exit or timeout; stdin writes to the process; kill terminates it. process_id is the proc_* id returned by a background shell, or pass pid.",
        parameters: json!({
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["list", "output", "wait", "stdin", "kill"]},
                "process_id": {"type": "string"},
                "pid": {"type": "integer"},
                "cursor": {"type": "integer", "minimum": 0, "description": "Byte offset returned by the previous output call"},
                "max_bytes": {"type": "integer", "minimum": 1, "maximum": 262144},
                "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": 600},
                "data": {"type": "string"},
                "close_stdin": {"type": "boolean"}
            },
            "required": ["action"]
        }),
        read_only: false,
    }
}

pub(super) fn apply_patch() -> ToolSpec {
    ToolSpec {
        name: "apply_patch",
        description: "Edit a workspace file by replacing old_string with new_string. Read the file first. old_string must match the file text exactly, including indentation, and exactly once; include enough surrounding lines to make it unique. Set replace_all to change every occurrence. Make several small edits rather than one huge one.",
        parameters: json!({
            "type": "object",
            "properties": {
                "path": {"type": "string"},
                "old_string": {"type": "string"},
                "new_string": {"type": "string"},
                "replace_all": {"type": "boolean"}
            },
            "required": ["path", "old_string", "new_string"]
        }),
        read_only: false,
    }
}
