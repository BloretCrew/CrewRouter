// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::{DaemonClient, DaemonClientError, EventPage, EventStreamMessage};

use std::io::{BufRead, BufReader};
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::thread;
use std::time::Duration;

use serde_json::Value;

pub(super) enum EventDelivery {
    Delivered,
    Backpressure,
    ReceiverClosed,
}

pub(super) fn deliver_event(
    sender: &SyncSender<EventStreamMessage>,
    value: Value,
    cursor: &mut u64,
) -> EventDelivery {
    let sequence = value["sequence"].as_u64();
    let next_cursor = match value["type"].as_str() {
        Some("snapshot") if value["payload"]["cursor_reset"] == true => {
            value["payload"]["after"].as_u64()
        }
        Some("snapshot" | "heartbeat" | "resync_required") => None,
        _ => sequence.filter(|&sequence| sequence == cursor.saturating_add(1)),
    };
    match sender.try_send(EventStreamMessage::Event(value)) {
        Ok(()) => {
            if let Some(sequence) = next_cursor {
                *cursor = sequence;
            }
            EventDelivery::Delivered
        }
        Err(mpsc::TrySendError::Full(_)) => EventDelivery::Backpressure,
        Err(mpsc::TrySendError::Disconnected(_)) => EventDelivery::ReceiverClosed,
    }
}

impl DaemonClient {
    pub fn event_page(
        &self,
        session_id: &str,
        after: u64,
        limit: usize,
    ) -> Result<EventPage, DaemonClientError> {
        self.read_event_page(session_id, after, limit)
    }

    fn read_event_page<E: serde::de::DeserializeOwned>(
        &self,
        session_id: &str,
        after: u64,
        limit: usize,
    ) -> Result<EventPage<E>, DaemonClientError> {
        let limit = limit.clamp(1, 2_000);
        self.get_json(&format!(
            "/api/sessions/{session_id}/events/history?after={after}&limit={limit}"
        ))
    }

    pub fn canonical_event_page(
        &self,
        session_id: &blora_types::SessionId,
        after: u64,
        limit: usize,
    ) -> Result<EventPage<blora_events::EventEnvelope>, DaemonClientError> {
        self.read_event_page(session_id.as_str(), after, limit)
    }

    /// Subscribe to a session's SSE stream, reconnecting from the last
    /// delivered cursor. The stream follows discovery: when the daemon
    /// restarts on a new ephemeral port (or rotates its token) the next
    /// reconnect attempt adopts the new endpoint instead of hammering the old
    /// one forever.
    pub fn subscribe_events(&self, session_id: String, after: u64) -> Receiver<EventStreamMessage> {
        let (sender, receiver) = mpsc::sync_channel(128);
        let client = self.clone();
        thread::spawn(move || {
            let mut cursor = after;
            loop {
                let connection = client.connection_snapshot();
                let address = format!(
                    "{}/api/sessions/{session_id}/events?after={cursor}",
                    connection.base_url
                );
                let mut reconnect_from_cursor = false;
                let result = (|| -> Result<(), String> {
                    let mut request = client
                        .agent
                        .get(&address)
                        .set("Accept", "text/event-stream");
                    if let Some(token) = connection.bearer_token.as_deref() {
                        request = request.set("Authorization", &format!("Bearer {token}"));
                    }
                    let response = match request.call() {
                        Ok(response) => response,
                        Err(ureq::Error::Status(status, _)) => {
                            // The control token rotates with every daemon
                            // start; adopt the new one before the next retry.
                            if status == 401 {
                                client.try_refresh_connection();
                            }
                            return Err(format!("SSE returned HTTP {status}"));
                        }
                        Err(error) => {
                            if client.should_reconnect(&error, true) {
                                client.try_refresh_connection();
                            }
                            return Err(error.to_string());
                        }
                    };
                    let mut reader = BufReader::new(response.into_reader());
                    loop {
                        let mut line = String::new();
                        match reader.read_line(&mut line) {
                            Ok(0) => return Err("SSE connection closed".to_owned()),
                            Ok(_) => {}
                            Err(error) => return Err(error.to_string()),
                        }
                        if let Some(data) = line.strip_prefix("data:") {
                            let value: Value = serde_json::from_str(data.trim())
                                .map_err(|error| error.to_string())?;
                            match deliver_event(&sender, value, &mut cursor) {
                                EventDelivery::Delivered => {}
                                EventDelivery::Backpressure => {
                                    reconnect_from_cursor = true;
                                    return Err(String::new());
                                }
                                EventDelivery::ReceiverClosed => return Ok(()),
                            }
                        }
                    }
                })();
                if let Err(error) = result {
                    if !reconnect_from_cursor {
                        match sender.try_send(EventStreamMessage::Disconnected(error)) {
                            Ok(()) => {}
                            Err(mpsc::TrySendError::Full(_)) => {}
                            Err(mpsc::TrySendError::Disconnected(_)) => break,
                        }
                    }
                    thread::sleep(Duration::from_millis(500));
                } else {
                    break;
                }
            }
        });
        receiver
    }
}
