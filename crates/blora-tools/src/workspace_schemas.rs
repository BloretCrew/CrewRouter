// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Provider-facing schemas for workspace file and search tools.

use crate::ToolSpec;
use serde_json::json;

pub(super) fn read_file() -> ToolSpec {
    ToolSpec {
        name: "read_file",
        description: "Read a UTF-8 text file inside the workspace. Without offset/limit, files up to 2000 lines are returned whole; longer files return the first 2000 numbered lines. offset/limit select a numbered line range. Images and other non-UTF-8 files return a short description (type, byte size, dimensions) instead of raw bytes.",
        parameters: json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Path relative to the workspace"},
                "offset": {"type": "integer", "minimum": 1, "description": "First line to return (1-based)"},
                "limit": {"type": "integer", "minimum": 1, "description": "Maximum number of lines"}
            },
            "required": ["path"]
        }),
        read_only: true,
    }
}

pub(super) fn view_image() -> ToolSpec {
    ToolSpec {
        name: "view_image",
        description: "View an image file inside the workspace. The image is returned to models that support vision; other models receive a text description. detail is auto, low, or high.",
        parameters: json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Path relative to the workspace"},
                "detail": {"type": "string", "enum": ["auto", "low", "high"], "description": "Provider fidelity hint"}
            },
            "required": ["path"]
        }),
        read_only: true,
    }
}

pub(super) fn write_file() -> ToolSpec {
    ToolSpec {
        name: "write_file",
        description: "Create or fully replace a UTF-8 text file inside the workspace. Prefer apply_patch for edits to existing files.",
        parameters: json!({
            "type": "object",
            "properties": {"path": {"type": "string"}, "contents": {"type": "string"}},
            "required": ["path", "contents"]
        }),
        read_only: false,
    }
}

pub(super) fn list_dir() -> ToolSpec {
    ToolSpec {
        name: "list_dir",
        description: "List files and directories inside the workspace.",
        parameters: json!({"type": "object", "properties": {"path": {"type": "string", "default": "."}}}),
        read_only: true,
    }
}

pub(super) fn search() -> ToolSpec {
    ToolSpec {
        name: "search",
        description: "Search workspace files with a regular expression (one line per match: path:line:text). include narrows files with a glob such as *.rs or src/**/*.ts; max_results caps matches (default 80).",
        parameters: json!({
            "type": "object",
            "properties": {
                "pattern": {"type": "string"},
                "path": {"type": "string"},
                "include": {"type": "string", "description": "Glob filter on file paths, e.g. *.rs"},
                "max_results": {"type": "integer", "minimum": 1, "maximum": 1000}
            },
            "required": ["pattern"]
        }),
        read_only: true,
    }
}
