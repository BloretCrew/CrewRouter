// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session and event response types decoded from the daemon API.

use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Clone, Deserialize)]
pub struct SessionSnapshot {
    pub id: String,
    pub title: Option<String>,
    pub workspace_path: String,
    pub mode: String,
    pub status: String,
    pub last_sequence: u64,
    pub run_status: Option<String>,
    #[serde(default)]
    pub interrupted_request_id: Option<String>,
    #[serde(default)]
    pub recovery_replacement_request_id: Option<String>,
    #[serde(default)]
    pub transcript: Vec<SessionTranscriptItem>,
    #[serde(default)]
    pub pending_input: Option<Value>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SessionTranscriptItem {
    pub kind: String,
    pub text: String,
    #[serde(default)]
    pub details: Option<SessionTranscriptDetails>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SessionTranscriptDetails {
    Tools {
        calls: Vec<SessionToolCall>,
    },
    Question {
        options: Vec<String>,
        status: String,
    },
}

#[derive(Debug, Clone, Deserialize)]
pub struct SessionToolCall {
    pub name: String,
    pub status: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DaemonEvent {
    pub sequence: u64,
    #[serde(rename = "type")]
    pub event_type: String,
    #[serde(default)]
    pub payload: Value,
}

#[derive(Debug, Clone, Deserialize)]
pub struct EventPage<E = DaemonEvent> {
    pub events: Vec<E>,
    pub after: u64,
    pub next_after: u64,
    pub has_more: bool,
}

#[derive(Debug)]
pub enum EventStreamMessage {
    Event(Value),
    Disconnected(String),
}
