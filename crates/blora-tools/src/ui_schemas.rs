// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Provider-facing schema for the generated-interface tool.

use crate::ToolSpec;
use serde_json::json;

/// The `present_ui` tool.
///
/// The model describes one interface with a single component object. The
/// runtime validates the description before any client sees it, and rejects
/// anything it does not understand rather than guessing.
pub(super) fn present_ui() -> ToolSpec {
    ToolSpec {
        name: "present_ui",
        description: "Show the user one interface built from a component. Use it when a table, comparison, checklist, choice, or form makes the answer easier to use than plain text. Keep the conclusion in your prose first, then present the interface. Use card for a titled explanation, comparison for a few options against shared criteria, table for rows of data, checklist for items with a done state, choice for options the user should pick from, and form for fields the user should fill in. Do not present an interface for a simple question, and never ask for permission inside one: use ask_user for a decision. This tool only shows things; it does not run anything.",
        parameters: json!({
            "type": "object",
            "properties": {
                "component": {
                    "type": "object",
                    "description": "The interface to show.",
                    "oneOf": [
                        {
                            "type": "object",
                            "properties": {
                                "type": {"type": "string", "const": "card"},
                                "title": {"type": "string", "description": "Short heading."},
                                "body": {"type": "string", "description": "The explanation."},
                                "items": {"type": "array", "items": {"type": "string"}, "description": "Optional bullet points."}
                            },
                            "required": ["type", "title"]
                        },
                        {
                            "type": "object",
                            "properties": {
                                "type": {"type": "string", "const": "comparison"},
                                "title": {"type": "string"},
                                "columns": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": 8, "description": "The options being compared, in display order."},
                                "rows": {
                                    "type": "array",
                                    "maxItems": 50,
                                    "description": "One entry per criterion.",
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "label": {"type": "string", "description": "The criterion."},
                                            "values": {"type": "array", "items": {"type": "string"}, "description": "One value per column, in the same order."}
                                        },
                                        "required": ["label", "values"]
                                    }
                                }
                            },
                            "required": ["type", "title", "columns", "rows"]
                        },
                        {
                            "type": "object",
                            "properties": {
                                "type": {"type": "string", "const": "table"},
                                "title": {"type": "string"},
                                "columns": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": 8},
                                "rows": {
                                    "type": "array",
                                    "maxItems": 50,
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "label": {"type": "string"},
                                            "values": {"type": "array", "items": {"type": "string"}, "description": "One value per column, in the same order."}
                                        },
                                        "required": ["label", "values"]
                                    }
                                }
                            },
                            "required": ["type", "title", "columns", "rows"]
                        },
                        {
                            "type": "object",
                            "properties": {
                                "type": {"type": "string", "const": "checklist"},
                                "title": {"type": "string"},
                                "items": {
                                    "type": "array",
                                    "maxItems": 50,
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "label": {"type": "string"},
                                            "checked": {"type": "boolean"},
                                            "description": {"type": "string"}
                                        },
                                        "required": ["label"]
                                    }
                                }
                            },
                            "required": ["type", "title", "items"]
                        },
                        {
                            "type": "object",
                            "properties": {
                                "type": {"type": "string", "const": "choice"},
                                "title": {"type": "string"},
                                "description": {"type": "string"},
                                "options": {
                                    "type": "array",
                                    "minItems": 1,
                                    "maxItems": 8,
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "id": {"type": "string", "description": "A short stable identifier."},
                                            "label": {"type": "string"},
                                            "description": {"type": "string"},
                                            "recommended": {"type": "boolean"}
                                        },
                                        "required": ["id", "label"]
                                    }
                                }
                            },
                            "required": ["type", "title", "options"]
                        },
                        {
                            "type": "object",
                            "properties": {
                                "type": {"type": "string", "const": "form"},
                                "title": {"type": "string"},
                                "description": {"type": "string"},
                                "fields": {
                                    "type": "array",
                                    "minItems": 1,
                                    "maxItems": 12,
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "id": {"type": "string", "description": "A short stable identifier used as the answer key."},
                                            "label": {"type": "string"},
                                            "kind": {"type": "string", "enum": ["text", "select", "boolean"]},
                                            "required": {"type": "boolean"},
                                            "options": {"type": "array", "items": {"type": "string"}, "description": "Choices for a select field."}
                                        },
                                        "required": ["id", "label", "kind"]
                                    }
                                }
                            },
                            "required": ["type", "title", "fields"]
                        }
                    ]
                }
            },
            "required": ["component"]
        }),
        read_only: true,
    }
}
