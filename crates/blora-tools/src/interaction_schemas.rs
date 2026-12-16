// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Provider-facing schemas for plan, user-interaction, and image-generation tools.

use crate::ToolSpec;
use serde_json::json;

pub(super) fn generate_image() -> ToolSpec {
    ToolSpec {
        name: "generate_image",
        description: "Generate images from a text prompt and save them in the workspace under .blora/images/. Use this in Imagine mode. aspect_ratio is 1:1, 16:9, 9:16, 4:3, or 3:4. n is 1 to 4.",
        parameters: json!({
            "type": "object",
            "properties": {
                "prompt": {"type": "string", "description": "What the image should show"},
                "aspect_ratio": {"type": "string", "enum": ["1:1", "16:9", "9:16", "4:3", "3:4"]},
                "n": {"type": "integer", "minimum": 1, "maximum": 4},
                "image_path": {"type": "string", "description": "Optional source image for image-to-image"}
            },
            "required": ["prompt"]
        }),
        read_only: false,
    }
}

pub(super) fn update_plan() -> ToolSpec {
    ToolSpec {
        name: "update_plan",
        description: "Replace your working checklist. Send the full list every time; keep at most one step in_progress. Use it for multi-step work so the user can follow progress.",
        parameters: json!({
            "type": "object",
            "properties": {
                "steps": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "title": {"type": "string"},
                            "status": {"type": "string", "enum": ["pending", "in_progress", "done"]}
                        },
                        "required": ["title", "status"]
                    }
                },
                "note": {"type": "string", "description": "Optional one-line explanation of the change"}
            },
            "required": ["steps"]
        }),
        read_only: true,
    }
}

pub(super) fn enter_plan_mode() -> ToolSpec {
    ToolSpec {
        name: "enter_plan_mode",
        description: "Switch the session to plan mode: research only, no workspace writes except .blora/plan.md. Use it before making a multi-step plan that needs user approval.",
        parameters: json!({
            "type": "object",
            "properties": {"reason": {"type": "string", "description": "Why plan mode is needed"}}
        }),
        read_only: false,
    }
}

pub(super) fn exit_plan_mode() -> ToolSpec {
    ToolSpec {
        name: "exit_plan_mode",
        description: "Submit the plan to .blora/plan.md. Only human approval can restore execution; unattended runs stay in plan mode.",
        parameters: json!({
            "type": "object",
            "properties": {
                "plan": {"type": "string", "description": "Full Markdown plan"}
            },
            "required": ["plan"]
        }),
        read_only: false,
    }
}

pub(super) fn ask_user() -> ToolSpec {
    ToolSpec {
        name: "ask_user",
        description: "Ask the user one or more questions and wait for the answers. Use it only when you cannot proceed responsibly without their decision. Put every independent question in one call (1-6). Do not add an Other option: single, multi, and boolean questions get one automatically, and choosing it opens a text field. Put the recommended option first and append \"(Recommended)\" to its label. Types: single (2-6 options, one answer), multi (2-6 options, several answers), boolean (yes/no, do not send options), text (a short written answer), folder (a workspace directory), file (a workspace file). Do not ask for permission for routine steps.",
        parameters: json!({
            "type": "object",
            "properties": {
                "questions": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 6,
                    "description": "Questions asked together. Mix types when the answers do not depend on each other.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "type": {"type": "string", "enum": ["single", "multi", "boolean", "text", "folder", "file"]},
                            "question": {"type": "string", "description": "The full question."},
                            "header": {"type": "string", "description": "Short label, at most 16 characters."},
                            "options": {
                                "type": "array",
                                "maxItems": 6,
                                "description": "Choices for single and multi. Omit for boolean, text, folder, and file. Do not include Other.",
                                "items": {
                                    "type": "object",
                                    "properties": {
                                        "label": {"type": "string"},
                                        "description": {"type": "string"}
                                    },
                                    "required": ["label"]
                                }
                            }
                        },
                        "required": ["type", "question"]
                    }
                },
                "question": {"type": "string", "description": "Legacy one-question form. Prefer questions."},
                "options": {"type": "array", "items": {"type": "string"}, "maxItems": 6, "description": "Legacy choices for question."}
            }
        }),
        read_only: true,
    }
}
