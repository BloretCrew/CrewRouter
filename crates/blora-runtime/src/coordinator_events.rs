// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Runtime event subscriptions and session projection synchronization.

use super::*;

impl Runtime {
    /// Append a canonical event for an existing session and notify
    /// subscribers. For integrations that import or replay events; regular
    /// runs append their own events.
    pub fn append_event(
        &self,
        session_id: &SessionId,
        run_id: Option<&RunId>,
        payload: KnownPayload,
    ) -> Result<()> {
        self.emit(session_id, run_id, None, payload)
    }

    pub(crate) fn emit(
        &self,
        session_id: &SessionId,
        run_id: Option<&RunId>,
        turn_id: Option<&TurnId>,
        payload: KnownPayload,
    ) -> Result<()> {
        let mut event = NewEvent::new(session_id.clone(), payload);
        if let Some(run_id) = run_id {
            event = event.with_run(run_id.clone());
        }
        if let Some(turn_id) = turn_id {
            event = event.with_turn(turn_id.clone());
        }
        let stored = self.store.append(event)?;
        self.notify(&stored);
        #[cfg(test)]
        if std::env::var("BLORA_TEST_KILL_AFTER_EVENT").as_deref() == Ok(stored.event_type.as_str())
        {
            if let Some(path) = std::env::var_os("BLORA_TEST_KILL_READY_FILE") {
                let _ = std::fs::write(path, b"ready");
            }
            loop {
                std::thread::park();
            }
        }
        Ok(())
    }

    /// Receive every event appended by this runtime, across all sessions.
    #[must_use]
    pub fn subscribe(&self) -> Receiver<EventEnvelope> {
        let (tx, rx) = sync_channel(256);
        self.subscribers
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(tx);
        rx
    }

    /// Receive only events for one session. The underlying broadcast remains
    /// lossy; callers that need lossless delivery must use [`Self::events_after`].
    #[must_use]
    pub fn subscribe_session(&self, session_id: &SessionId) -> Receiver<EventEnvelope> {
        let source = self.subscribe();
        let wanted = session_id.clone();
        let (tx, rx) = sync_channel(256);
        std::thread::spawn(move || {
            while let Ok(event) = source.recv() {
                if event.session_id != wanted {
                    continue;
                }
                if tx.send(event).is_err() {
                    break;
                }
            }
        });
        rx
    }

    /// Events after `after_sequence` for one session, in order.
    pub fn events_after(
        &self,
        session_id: &SessionId,
        after_sequence: u64,
    ) -> Result<Vec<EventEnvelope>> {
        self.store.load_events_after(session_id, after_sequence)
    }

    pub(crate) fn notify(&self, event: &EventEnvelope) {
        let mut subscribers = self
            .subscribers
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        subscribers.retain(|tx| {
            !matches!(
                tx.try_send(event.clone()),
                Err(TrySendError::Disconnected(_))
            )
        });
    }

    /// Highest event sequence stored for the session (0 if none).
    pub fn last_sequence(&self, session_id: &SessionId) -> Result<u64> {
        self.store.last_sequence(session_id)
    }

    /// Bring a cached projection up to date by applying only new events.
    /// Falls back to a full rebuild when the cache cannot be advanced.
    /// Returns true when anything changed.
    pub fn refresh_projection(
        &self,
        session_id: &SessionId,
        projection: &mut SessionProjection,
    ) -> Result<bool> {
        if projection.last_sequence == 0 {
            *projection = self.store.load_projection(session_id)?;
            return Ok(true);
        }
        let fresh = self
            .store
            .load_events_after(session_id, projection.last_sequence)?;
        if fresh.is_empty() {
            return Ok(false);
        }
        for event in &fresh {
            if projection.apply(event).is_err() {
                *projection = self.store.load_projection(session_id)?;
                return Ok(true);
            }
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use blora_storage::SqliteStore;

    fn session(runtime: &Runtime) -> SessionId {
        runtime
            .create_session(CreateSession {
                title: Some("events test".to_owned()),
                workspace_path: "/tmp".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap()
    }

    #[test]
    fn subscribers_receive_events_and_projection_refreshes_incrementally() {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        let receiver = runtime.subscribe();
        let session = session(&runtime);
        let mut projection = blora_session::SessionProjection::new();
        assert!(
            runtime
                .refresh_projection(&session, &mut projection)
                .unwrap()
        );
        let before = projection.last_sequence;
        assert!(
            !runtime
                .refresh_projection(&session, &mut projection)
                .unwrap()
        );
        crate::test_support::run_text(&runtime, &session, "hello", &["Hello, world."]).unwrap();
        assert!(
            runtime
                .refresh_projection(&session, &mut projection)
                .unwrap()
        );
        assert!(projection.last_sequence > before);
        assert_eq!(
            projection.last_sequence,
            runtime.last_sequence(&session).unwrap()
        );
        let seen: Vec<_> = receiver.try_iter().collect();
        assert!(seen.iter().any(|e| e.event_type == "session.created"));
        assert!(seen.iter().any(|e| e.event_type == "run.completed"));
        drop(receiver);
        // A disconnected subscriber must not break later appends.
        runtime.archive_session(&session).unwrap();
    }
}
