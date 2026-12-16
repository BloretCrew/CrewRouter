// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use crate::{
    ToolRegistry, ToolServices,
    arguments::{optional_str, required_str},
    automation_tools,
    image_detail::parse_detail,
    media_tools, web_tools,
};
use blora_content::ToolOutcome;
use blora_exec::{LocalBackend, image_mime_for};
use blora_types::Result;
use serde_json::Value;

pub(super) fn execute(
    backend: &LocalBackend,
    session_id: &str,
    name: &str,
    arguments: &Value,
    services: &ToolServices,
) -> Result<ToolOutcome> {
    if name == "generate_image" {
        return media_tools::generate_image(backend, session_id, arguments, services)
            .map(ToolOutcome::text);
    }
    if name == "browser" {
        return automation_tools::browser_outcome(backend, session_id, arguments);
    }
    if name == "computer" {
        return automation_tools::computer_outcome(backend, session_id, arguments);
    }
    if matches!(
        name,
        "edit_image" | "generate_video" | "text_to_speech" | "vision_analyze"
    ) {
        return media_tools::media_tool_outcome(backend, session_id, name, arguments, services);
    }
    if name == "view_image" {
        let path = required_str(arguments, "path")?;
        let detail = optional_str(arguments, "detail").map(parse_detail);
        return media_tools::media_outcome(backend, session_id, path, detail);
    }
    if name == "read_file" && arguments.get("offset").is_none() && arguments.get("limit").is_none()
    {
        let path = required_str(arguments, "path")?;
        let resolved = backend.policy().resolve(path)?;
        if image_mime_for(&resolved).is_some() {
            return media_tools::media_outcome(backend, session_id, path, None);
        }
    }
    match name {
        "web_search" | "web_fetch" => {
            web_tools::execute(backend, name, arguments, services).map(ToolOutcome::text)
        }
        "edit_image" | "generate_video" | "text_to_speech" | "vision_analyze" => {
            media_tools::media_tool_outcome(backend, session_id, name, arguments, services)
        }
        _ => ToolRegistry::execute_with_services(backend, session_id, name, arguments, services)
            .map(ToolOutcome::text),
    }
}
