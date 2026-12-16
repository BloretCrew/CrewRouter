// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_events::EventEnvelope;
use blora_session::SessionProjection;
use blora_types::SessionId;

use crate::daemon_client::{DaemonClient, DaemonClientError, EventPage};

const PAGE_SIZE: usize = 256;

impl DaemonClient {
    /// Read a projection from real canonical events up to a fixed watermark.
    /// Call off the terminal thread; an incomplete projection is never returned.
    pub fn load_canonical_projection(
        &self,
        session_id: &SessionId,
        through: u64,
    ) -> Result<SessionProjection, DaemonClientError> {
        let mut projection = SessionProjection::new();
        if through == 0 {
            return Err(invalid_history("session has no canonical creation event"));
        }
        self.advance_canonical_projection(session_id, through, &mut projection)?;
        Ok(projection)
    }

    pub(crate) fn advance_canonical_projection(
        &self,
        session_id: &SessionId,
        through: u64,
        projection: &mut SessionProjection,
    ) -> Result<(), DaemonClientError> {
        while projection.last_sequence < through {
            let after = projection.last_sequence;
            let limit = (through - after).min(PAGE_SIZE as u64) as usize;
            let page = self.canonical_event_page(session_id, after, limit)?;
            validate_page(session_id, &page, after, limit)?;
            for event in page.events {
                projection
                    .apply(&event)
                    .map_err(|error| invalid_history(error.to_string()))?;
            }
            if projection.last_sequence < through && !page.has_more {
                return Err(invalid_history(
                    "history ended before the requested watermark",
                ));
            }
        }
        if projection.session.as_ref().map(|session| &session.id) != Some(session_id) {
            return Err(invalid_history(
                "history did not create the requested session",
            ));
        }
        Ok(())
    }
}

fn validate_page(
    session_id: &SessionId,
    page: &EventPage<EventEnvelope>,
    after: u64,
    limit: usize,
) -> Result<(), DaemonClientError> {
    if page.after != after || page.events.is_empty() || page.events.len() > limit {
        return Err(invalid_history("unexpected history page bounds"));
    }
    let mut cursor = after;
    for event in &page.events {
        if &event.session_id != session_id || cursor.checked_add(1) != Some(event.sequence) {
            return Err(invalid_history(
                "history is not contiguous for the requested session",
            ));
        }
        cursor = event.sequence;
    }
    if page.next_after != cursor {
        return Err(invalid_history(
            "history cursor does not match the final event",
        ));
    }
    Ok(())
}

fn invalid_history(message: impl Into<String>) -> DaemonClientError {
    DaemonClientError::Decode(message.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use blora_events::{KnownPayload, NewEvent, UserInput};

    #[test]
    fn history_page_rejects_gaps_cross_session_events_and_cursor_skips() {
        let id = SessionId::generate();
        let event = EventEnvelope::from_new(
            NewEvent::new(
                id.clone(),
                KnownPayload::UserInput(UserInput {
                    text: "hello".into(),
                    attachments: Vec::new(),
                }),
            ),
            2,
            &blora_types::SystemClock,
        )
        .unwrap();
        let mut page = EventPage {
            events: vec![event],
            after: 1,
            next_after: 2,
            has_more: false,
        };
        assert!(validate_page(&id, &page, 1, 1).is_ok());
        assert!(validate_page(&SessionId::generate(), &page, 1, 1).is_err());
        page.next_after = 3;
        assert!(validate_page(&id, &page, 1, 1).is_err());
        page.events[0].sequence = 3;
        assert!(validate_page(&id, &page, 1, 1).is_err());
    }
}
