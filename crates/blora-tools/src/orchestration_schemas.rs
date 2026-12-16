// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Provider-facing schemas for workflow, goal, and team orchestration tools.

use crate::ToolSpec;
use serde_json::json;

pub(super) fn workflow() -> ToolSpec {
    ToolSpec {
        name: "workflow",
        description: "Manage explicit multi-step workflows. create stores a definition {steps:[...]}; start creates a run; status shows the current step; advance moves to the next step (optionally recording a result); cancel/delete manage the workflow.",
        parameters: json!({
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["create", "start", "status", "list", "advance", "cancel", "delete"]},
                "workflow_id": {"type": "string"},
                "name": {"type": "string"},
                "definition": {"type": "object", "description": "{\"steps\": [...]} or an array"},
                "result": {"description": "Optional result to record when advancing"},
                "background": {"type": "boolean", "description": "Run steps automatically in the background on start"}
            },
            "required": ["action"]
        }),
        read_only: false,
    }
}

pub(super) fn goal() -> ToolSpec {
    ToolSpec {
        name: "goal",
        description: "Manage goals: propose, get, list, update, approve, reject. Goals are durable per session.",
        parameters: json!({
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["propose", "get", "list", "update", "approve", "reject"]},
                "goal_id": {"type": "string"},
                "title": {"type": "string"},
                "description": {"type": "string"},
                "status": {"type": "string"},
                "priority": {"type": "integer"},
                "progress": {"type": "integer", "minimum": 0, "maximum": 100},
                "due_at": {"type": "string"}
            },
            "required": ["action"]
        }),
        read_only: false,
    }
}

pub(super) fn team() -> ToolSpec {
    ToolSpec {
        name: "team",
        description: "Manage a workspace team task board: create, list, board, dispatch ready tasks to background subagents, delete.",
        parameters: json!({
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["create", "list", "board", "dispatch", "delete"]},
                "team_id": {"type": "string"},
                "name": {"type": "string"},
                "description": {"type": "string"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 8}
            },
            "required": ["action"]
        }),
        read_only: false,
    }
}

pub(super) fn team_task() -> ToolSpec {
    ToolSpec {
        name: "team_task",
        description: "Manage team tasks: create, get, list, claim, complete, block, unblock, update, request_review, request_changes, approve, heartbeat, comment, comments, attach, attachments, link, links, delete. claim enforces depends_on.",
        parameters: json!({
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["create", "get", "list", "claim", "complete", "block", "unblock", "update", "request_review", "request_changes", "approve", "heartbeat", "comment", "comments", "attach", "attachments", "link", "links", "delete"]},
                "team_id": {"type": "string"},
                "task_id": {"type": "string"},
                "title": {"type": "string"},
                "description": {"type": "string"},
                "status": {"type": "string"},
                "priority": {"type": "integer"},
                "assignee": {"type": "string"},
                "review_state": {"type": "string"},
                "reason": {"type": "string"},
                "body": {"type": "string"},
                "kind": {"type": "string"},
                "target": {"type": "string"},
                "mime": {"type": "string"},
                "size": {"type": "integer"},
                "depends_on": {"type": "array", "items": {"type": "string"}}
            },
            "required": ["action"]
        }),
        read_only: false,
    }
}

pub(super) fn schedule() -> ToolSpec {
    ToolSpec {
        name: "schedule",
        description: "Manage durable scheduled tasks. Actions: create, list, get, update, pause, resume, delete, run_now. create accepts prompt plus cron or delay_seconds; update accepts title, prompt, cron, max_attempts.",
        parameters: json!({
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["create", "list", "get", "update", "pause", "resume", "delete", "run_now"]},
                "task_id": {"type": "string"},
                "title": {"type": "string"},
                "prompt": {"type": "string"},
                "cron": {"type": "string", "description": "Five-field cron expression"},
                "delay_seconds": {"type": "integer", "minimum": 0},
                "max_attempts": {"type": "integer", "minimum": 1, "maximum": 10}
            },
            "required": ["action"]
        }),
        read_only: false,
    }
}

pub(super) fn schedule_task() -> ToolSpec {
    ToolSpec {
        name: "schedule_task",
        description: "Queue a durable background task on this session. delay_seconds=0 runs on the next scheduler tick. Optional 5-field cron.",
        parameters: json!({
            "type": "object",
            "properties": {
                "title": {"type": "string"},
                "prompt": {"type": "string"},
                "delay_seconds": {"type": "integer", "minimum": 0},
                "cron": {"type": "string", "description": "5-field cron, for example 0 * * * *"}
            },
            "required": ["title", "prompt"]
        }),
        read_only: false,
    }
}
