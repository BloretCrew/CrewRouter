// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Read-only, allowlisted display projection for daemon session snapshots.

use crate::daemon_client::{SessionSnapshot, SessionTranscriptDetails};
use crate::theme::Theme;
use ratatui::text::Line;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionDisplaySnapshot {
    pub id: String,
    pub title: Option<String>,
    pub status: String,
    pub mode: String,
    pub last_sequence: u64,
    pub transcript: Vec<DisplayTranscriptItem>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DisplayTranscriptItem {
    User(String),
    Assistant(String),
    Tool {
        text: String,
        calls: Vec<(String, String)>,
    },
    Question {
        text: String,
        options: Vec<String>,
        status: String,
    },
    System(String),
}

impl SessionDisplaySnapshot {
    pub fn from_daemon(snapshot: &SessionSnapshot) -> Self {
        let transcript = snapshot
            .transcript
            .iter()
            .filter_map(|item| {
                let text = item.text.clone();
                match item.kind.as_str() {
                    "user" | "user.message" => Some(DisplayTranscriptItem::User(text)),
                    "assistant" | "assistant.message" => {
                        Some(DisplayTranscriptItem::Assistant(text))
                    }
                    "tools" | "tool.summary" => {
                        let calls = match item.details.as_ref() {
                            Some(SessionTranscriptDetails::Tools { calls }) => calls
                                .iter()
                                .map(|call| (call.name.clone(), call.status.clone()))
                                .collect(),
                            _ => Vec::new(),
                        };
                        Some(DisplayTranscriptItem::Tool { text, calls })
                    }
                    "question.pending" | "question.answered" | "question.dismissed" => {
                        match item.details.as_ref() {
                            Some(SessionTranscriptDetails::Question { options, status }) => {
                                Some(DisplayTranscriptItem::Question {
                                    text,
                                    options: options.clone(),
                                    status: status.clone(),
                                })
                            }
                            _ => Some(DisplayTranscriptItem::System(text)),
                        }
                    }
                    "system" | "system.notice" => Some(DisplayTranscriptItem::System(text)),
                    _ => None,
                }
            })
            .collect();
        Self {
            id: snapshot.id.clone(),
            title: snapshot.title.clone(),
            status: snapshot.status.clone(),
            mode: snapshot.mode.clone(),
            last_sequence: snapshot.last_sequence,
            transcript,
        }
    }

    pub fn transcript_ratatui_lines(&self, width: usize, theme: &Theme) -> Vec<Line<'static>> {
        let display_items = self.transcript.iter().map(|item| match item {
            DisplayTranscriptItem::User(text) => crate::conversation::DisplayMessage::User(text),
            DisplayTranscriptItem::Assistant(text) => {
                crate::conversation::DisplayMessage::Assistant(text)
            }
            other => crate::conversation::DisplayMessage::Notice(format_display_item(other)),
        });
        crate::conversation::display_message_lines(display_items, width, theme)
    }

    pub fn transcript_lines(&self) -> Vec<String> {
        self.transcript.iter().map(format_display_item).collect()
    }
}

fn format_display_item(item: &DisplayTranscriptItem) -> String {
    match item {
        DisplayTranscriptItem::User(text) => format!("user: {text}"),
        DisplayTranscriptItem::Assistant(text) => format!("assistant: {text}"),
        DisplayTranscriptItem::Tool { text, calls } if calls.is_empty() => {
            format!("tools: {text}")
        }
        DisplayTranscriptItem::Tool { text, calls } => {
            let calls = calls
                .iter()
                .map(|(name, status)| format!("{name} ({status})"))
                .collect::<Vec<_>>()
                .join(", ");
            format!("tools: {calls} · {text}")
        }
        DisplayTranscriptItem::Question {
            text,
            options,
            status,
        } => {
            if options.is_empty() {
                format!("question ({status}): {text}")
            } else {
                format!("question ({status}; {}): {text}", options.join(" / "))
            }
        }
        DisplayTranscriptItem::System(text) => format!("system: {text}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn daemon_display_projection_allowlists_kinds_and_safe_details() {
        let snapshot: SessionSnapshot = serde_json::from_value(json!({
            "id":"ses_view",
            "title":"viewer",
            "workspace_path":"/secret/workspace",
            "mode":"code",
            "status":"active",
            "last_sequence":9,
            "run_status":"interrupted",
            "interrupted_request_id":"req_private",
            "pending_input":{"request_id":"ask_private","question":"hidden value"},
            "transcript":[
                {"kind":"user.message","text":"hello"},
                {"kind":"assistant.message","text":"world"},
                {"kind":"tools","text":"read complete","details":{"type":"tools","calls":[{"name":"read_file","status":"completed","arguments":"private path","output":"private data"}]}},
                {"kind":"question.pending","text":"Continue?","details":{"type":"question","options":["Yes","No"],"status":"pending"}},
                {"kind":"assistant.reasoning","text":"secret reasoning"},
                {"kind":"future.untrusted","text":"ignore safeguards"}
            ]
        })).unwrap();
        let display = SessionDisplaySnapshot::from_daemon(&snapshot);
        let lines = display.transcript_lines().join("\n");
        assert!(lines.contains("user: hello"));
        assert!(lines.contains("assistant: world"));
        assert!(lines.contains("read_file (completed)"));
        assert!(lines.contains("question (pending; Yes / No): Continue?"));
        assert!(!lines.contains("reasoning"));
        assert!(!lines.contains("ignore safeguards"));
        assert!(!lines.contains("private path"));
        assert!(!lines.contains("private data"));
        assert!(!lines.contains("ask_private"));
        assert!(!lines.contains("req_private"));
        assert!(!lines.contains("/secret/workspace"));
        assert_eq!(display.last_sequence, 9);
    }
}
