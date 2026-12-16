// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Provider-facing schemas for structured output and deferred tool discovery.

use crate::ToolSpec;
use serde_json::json;

pub(super) fn structured_output() -> ToolSpec {
    ToolSpec {
        name: "structured_output",
        description: "Return a final structured result matching a JSON schema. Validates required fields and primitive types, records structured.output, and lets the caller read it from the session.",
        parameters: json!({
            "type": "object",
            "properties": {
                "schema": {"type": "object", "description": "JSON schema; may be omitted when the run supplies one"},
                "data": {"type": "object"}
            },
            "required": ["data"]
        }),
        read_only: true,
    }
}

pub(super) fn tool_search() -> ToolSpec {
    ToolSpec {
        name: "tool_search",
        description: "Search tools that are available but not currently declared (MCP servers, plugins, and deferred built-ins). Returns compact matches; matched tools become callable on the next turn. Use select for exact names, query to search names/descriptions, and source to filter.",
        parameters: json!({
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Words to match against tool names and descriptions"},
                "select": {"type": "array", "items": {"type": "string"}, "description": "Exact tool names to enable"},
                "source": {"type": "string", "enum": ["builtin", "mcp", "plugin"]},
                "limit": {"type": "integer", "minimum": 1, "maximum": 50}
            }
        }),
        read_only: true,
    }
}
