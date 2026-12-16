// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Provider-facing schemas for MCP resource and prompt tools.

use crate::ToolSpec;
use serde_json::json;

pub(super) fn list_resources() -> ToolSpec {
    ToolSpec {
        name: "mcp_list_resources",
        description: "List resources exposed by configured MCP servers. Omit server to list all servers.",
        parameters: json!({"type": "object", "properties": {"server": {"type": "string"}}}),
        read_only: true,
    }
}

pub(super) fn read_resource() -> ToolSpec {
    ToolSpec {
        name: "mcp_read_resource",
        description: "Read one MCP resource by server and URI. Returns text content, or a note for binary blobs.",
        parameters: json!({
            "type": "object",
            "properties": {"server": {"type": "string"}, "uri": {"type": "string"}},
            "required": ["server", "uri"]
        }),
        read_only: true,
    }
}

pub(super) fn list_prompts() -> ToolSpec {
    ToolSpec {
        name: "mcp_list_prompts",
        description: "List prompts exposed by configured MCP servers. Omit server to list all servers.",
        parameters: json!({"type": "object", "properties": {"server": {"type": "string"}}}),
        read_only: true,
    }
}

pub(super) fn get_prompt() -> ToolSpec {
    ToolSpec {
        name: "mcp_get_prompt",
        description: "Fetch one MCP prompt by server and name, rendering its messages as text.",
        parameters: json!({
            "type": "object",
            "properties": {
                "server": {"type": "string"},
                "name": {"type": "string"},
                "arguments": {"type": "object"}
            },
            "required": ["server", "name"]
        }),
        read_only: true,
    }
}
