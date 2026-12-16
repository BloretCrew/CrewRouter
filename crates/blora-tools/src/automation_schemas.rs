// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Provider-facing schemas for desktop and browser automation tools.

use crate::ToolSpec;
use serde_json::json;

pub(super) fn computer() -> ToolSpec {
    ToolSpec {
        name: "computer",
        description: "Control the desktop through platform tools. Actions: screenshot, click, move, type, key, scroll, wait. Disabled unless BLORA_COMPUTER_USE=1; screenshots return images.",
        parameters: json!({
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["screenshot", "click", "move", "type", "key", "scroll", "wait"]},
                "x": {"type": "integer", "minimum": 0},
                "y": {"type": "integer", "minimum": 0},
                "text": {"type": "string"},
                "key": {"type": "string"},
                "amount": {"type": "integer"}
            },
            "required": ["action"]
        }),
        read_only: false,
    }
}

pub(super) fn browser() -> ToolSpec {
    ToolSpec {
        name: "browser",
        description: "Drive a headless Chrome/Chromium via CDP. Actions: open/navigate, snapshot, click, type, press, scroll, screenshot, evaluate, console, dialog, cdp, wait_for, back, forward, list, close. Use snapshot to get element refs, then click/type with ref.",
        parameters: json!({
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["open", "navigate", "snapshot", "click", "type", "press", "scroll", "screenshot", "evaluate", "console", "dialog", "cdp", "wait_for", "back", "forward", "list", "close"]},
                "url": {"type": "string"},
                "selector": {"type": "string"},
                "ref": {"type": "string"},
                "text": {"type": "string"},
                "key": {"type": "string"},
                "x": {"type": "integer"},
                "y": {"type": "integer"},
                "full_page": {"type": "boolean"},
                "expression": {"type": "string"},
                "accept": {"type": "boolean"},
                "prompt_text": {"type": "string"},
                "method": {"type": "string"},
                "params": {"type": "object"},
                "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": 120}
            },
            "required": ["action"]
        }),
        read_only: false,
    }
}

#[cfg(test)]
mod tests {
    use super::{browser, computer};

    #[test]
    fn automation_schemas_keep_catalog_order_and_mutability() {
        let tools = [computer(), browser()];
        assert_eq!(
            tools.iter().map(|tool| tool.name).collect::<Vec<_>>(),
            ["computer", "browser"]
        );
        assert!(tools.iter().all(|tool| !tool.read_only));
        assert_eq!(
            tools[0].parameters["properties"]["action"]["enum"][0],
            "screenshot"
        );
        assert_eq!(
            tools[1].parameters["properties"]["action"]["enum"][0],
            "open"
        );
    }
}
