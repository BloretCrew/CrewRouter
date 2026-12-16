// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Provider-facing schemas for content search and file discovery tools.

use crate::ToolSpec;
use serde_json::json;

pub(super) fn grep() -> ToolSpec {
    ToolSpec {
        name: "grep",
        description: "Search file contents with regex or fixed strings. Supports context lines, smart case, multiline, file type filters, gitignore-aware walking, and content/files_with_matches/count output modes.",
        parameters: json!({
            "type": "object",
            "properties": {
                "pattern": {"type": "string"},
                "path": {"type": "string", "default": "."},
                "include": {"type": "string", "description": "Glob of files to include"},
                "exclude": {"type": "string", "description": "Glob of files to exclude"},
                "case_sensitive": {"type": "boolean"},
                "smart_case": {"type": "boolean", "default": true},
                "fixed_strings": {"type": "boolean"},
                "multiline": {"type": "boolean"},
                "context": {"type": "integer", "minimum": 0, "maximum": 20},
                "before": {"type": "integer", "minimum": 0, "maximum": 20},
                "after": {"type": "integer", "minimum": 0, "maximum": 20},
                "output_mode": {"type": "string", "enum": ["content", "files_with_matches", "count"]},
                "type": {"type": "string", "description": "rust, ts, js, py, go, java, json, md, yaml, toml, sh, html, css"},
                "max_results": {"type": "integer", "minimum": 1, "maximum": 2000},
                "hidden": {"type": "boolean"},
                "no_ignore": {"type": "boolean"}
            },
            "required": ["pattern"]
        }),
        read_only: true,
    }
}

pub(super) fn glob() -> ToolSpec {
    ToolSpec {
        name: "glob",
        description: "Find files by name pattern, newest first. Bare patterns like *.rs match anywhere; patterns with / such as src/**/*.ts match relative to path. target/, node_modules/, .git/ are skipped.",
        parameters: json!({
            "type": "object",
            "properties": {
                "pattern": {"type": "string"},
                "path": {"type": "string", "default": "."}
            },
            "required": ["pattern"]
        }),
        read_only: true,
    }
}
