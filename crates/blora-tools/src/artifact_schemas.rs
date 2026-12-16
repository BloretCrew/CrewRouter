// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Provider-facing schemas for artifact and language-server tools.

use crate::ToolSpec;
use serde_json::json;

pub(super) fn artifact() -> ToolSpec {
    ToolSpec {
        name: "artifact",
        description: "Create and manage user-visible artifacts (Markdown, HTML, JSON, CSV, text, images). Actions: create, read, update, delete, list, present. Content is stored under .blora/artifacts/ and the event log keeps a reference.",
        parameters: json!({
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["create", "read", "update", "delete", "list", "present"]},
                "id": {"type": "string"},
                "kind": {"type": "string", "enum": ["text", "markdown", "html", "json", "csv", "image"]},
                "title": {"type": "string"},
                "content": {"type": "string"},
                "path": {"type": "string", "description": "Existing file to copy into the artifact on create"},
                "mime": {"type": "string"},
                "metadata": {"type": "object"}
            },
            "required": ["action"]
        }),
        read_only: false,
    }
}

pub(super) fn lsp() -> ToolSpec {
    ToolSpec {
        name: "lsp",
        description: "Query a language server for code intelligence. Actions: diagnostics, hover, definition, references, symbols (document), workspace_symbols. line and character are 1-based.",
        parameters: json!({
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["diagnostics", "hover", "definition", "references", "symbols", "workspace_symbols"]},
                "path": {"type": "string"},
                "line": {"type": "integer", "minimum": 1},
                "character": {"type": "integer", "minimum": 1},
                "query": {"type": "string"},
                "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": 120}
            },
            "required": ["action", "path"]
        }),
        read_only: true,
    }
}
