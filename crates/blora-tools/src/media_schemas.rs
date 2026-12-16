// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Provider-facing schemas for image, video, speech, and vision tools.

use crate::ToolSpec;
use serde_json::json;

pub(super) fn edit_image() -> ToolSpec {
    ToolSpec {
        name: "edit_image",
        description: "Edit an existing image with a text prompt. Provide path or base64 image. Returns the edited image.",
        parameters: json!({
            "type": "object",
            "properties": {
                "path": {"type": "string"},
                "image": {"type": "string", "description": "Base64 image data"},
                "prompt": {"type": "string"},
                "mask_path": {"type": "string"},
                "size": {"type": "string"}
            },
            "required": ["prompt"]
        }),
        read_only: false,
    }
}

pub(super) fn generate_video() -> ToolSpec {
    ToolSpec {
        name: "generate_video",
        description: "Generate a short video from a prompt, optionally starting from an image. Returns a saved video file or a provider job id.",
        parameters: json!({
            "type": "object",
            "properties": {
                "prompt": {"type": "string"},
                "image_path": {"type": "string"},
                "duration_seconds": {"type": "integer", "minimum": 1, "maximum": 60},
                "aspect_ratio": {"type": "string"}
            },
            "required": ["prompt"]
        }),
        read_only: false,
    }
}

pub(super) fn text_to_speech() -> ToolSpec {
    ToolSpec {
        name: "text_to_speech",
        description: "Synthesize speech from text. Returns a saved audio file.",
        parameters: json!({
            "type": "object",
            "properties": {
                "text": {"type": "string"},
                "voice": {"type": "string"},
                "format": {"type": "string", "enum": ["mp3", "wav", "opus", "aac", "flac"]}
            },
            "required": ["text"]
        }),
        read_only: false,
    }
}

pub(super) fn vision_analyze() -> ToolSpec {
    ToolSpec {
        name: "vision_analyze",
        description: "Analyze an image with a vision model and return text. Use when the main model cannot see images or when a second opinion is useful.",
        parameters: json!({
            "type": "object",
            "properties": {
                "path": {"type": "string"},
                "image": {"type": "string", "description": "Base64 image data"},
                "prompt": {"type": "string"},
                "detail": {"type": "string", "enum": ["auto", "low", "high"]}
            },
            "required": ["prompt"]
        }),
        read_only: true,
    }
}

#[cfg(test)]
mod tests {
    use super::{edit_image, generate_video, text_to_speech, vision_analyze};

    #[test]
    fn media_schemas_keep_names_order_and_read_only_metadata() {
        let tools = [
            edit_image(),
            generate_video(),
            text_to_speech(),
            vision_analyze(),
        ];
        assert_eq!(
            tools.iter().map(|tool| tool.name).collect::<Vec<_>>(),
            [
                "edit_image",
                "generate_video",
                "text_to_speech",
                "vision_analyze"
            ]
        );
        assert_eq!(
            tools.iter().map(|tool| tool.read_only).collect::<Vec<_>>(),
            [false, false, false, true]
        );
    }
}
