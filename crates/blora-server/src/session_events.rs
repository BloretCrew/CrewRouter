// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Bounded canonical event-history pagination for session APIs.

use super::*;

const MAX_EVENT_HISTORY_PAGE: usize = 2_000;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sessions/{id}/events", get(session_events))
        .route(
            "/api/sessions/{id}/events/history",
            get(session_event_history),
        )
}

#[derive(Deserialize)]
pub(super) struct EventStreamQuery {
    after: Option<u64>,
}

pub(super) async fn session_events(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Query(query): Query<EventStreamQuery>,
) -> Result<Sse<impl tokio_stream::Stream<Item = std::result::Result<Event, Infallible>>>, ApiError>
{
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &session_id)?;
    let runtime = state.runtime.clone();
    let (tx, rx) = mpsc::channel::<std::result::Result<Event, Infallible>>(64);
    let receiver = runtime.subscribe();
    let shutdown = state.shutdown.as_ref().map(|sender| sender.subscribe());
    let stream = ReceiverStream::new(rx);
    tokio::task::spawn_blocking(move || {
        let send_frame = |frame| {
            if shutdown.as_ref().is_some_and(|rx| *rx.borrow()) {
                return false;
            }
            match tx.try_send(Ok(frame)) {
                Ok(()) => true,
                Err(mpsc::error::TrySendError::Closed(_)) => false,
                Err(mpsc::error::TrySendError::Full(frame)) => {
                    if let Some(mut shutdown) = shutdown.clone() {
                        tokio::runtime::Handle::current().block_on(async {
                            tokio::select! {
                                biased;
                                _ = shutdown.wait_for(|stopping| *stopping) => false,
                                result = tx.send(frame) => result.is_ok(),
                            }
                        })
                    } else {
                        tx.blocking_send(frame).is_ok()
                    }
                }
            }
        };
        let make = |sequence: u64, kind: &str, status: Option<&str>, payload: serde_json::Value| {
            Event::default()
                .json_data(serde_json::json!({
                    "sequence": sequence,
                    "type": kind,
                    "status": status,
                    "payload": payload,
                }))
                .unwrap_or_else(|_| Event::default())
        };
        let Ok(mut projection) = runtime.show_session(&session_id) else {
            return;
        };
        let latest_sequence = projection.last_sequence;
        let requested_after = query.after;
        let mut cursor =
            requested_after.map_or(latest_sequence, |after| after.min(latest_sequence));
        let initial_payload = requested_after.map_or(serde_json::Value::Null, |after| {
            let reset = after > latest_sequence;
            serde_json::json!({
                "after": cursor,
                "requested_after": after,
                "latest_sequence": latest_sequence,
                "cursor_reset": reset,
                "replaying": cursor < latest_sequence
            })
        });
        if !send_frame(make(
            cursor,
            "snapshot",
            projection.runs.last().map(|run| run.status.as_str()),
            initial_payload,
        )) {
            return;
        }
        let mut send = |cursor: &mut u64, event: blora_events::EventEnvelope| {
            if event.sequence != *cursor + 1 {
                return false;
            }
            if event.sequence > projection.last_sequence && projection.apply(&event).is_err() {
                return false;
            }
            let payload = if event.event_type == "tool.output" {
                serde_json::Value::Null
            } else if event.visibility != blora_types::Visibility::User {
                serde_json::Value::Null
            } else {
                event.payload
            };
            if !send_frame(make(
                event.sequence,
                &event.event_type,
                projection.runs.last().map(|run| run.status.as_str()),
                payload,
            )) {
                return false;
            }
            *cursor = event.sequence;
            true
        };
        let catch_up =
            |cursor: &mut u64,
             target: u64,
             send: &mut dyn FnMut(&mut u64, blora_events::EventEnvelope) -> bool| {
                while *cursor < target {
                    let limit = (target - *cursor).min(512) as usize;
                    let Ok(batch) = runtime.events_after_limit(&session_id, *cursor, limit) else {
                        return false;
                    };
                    if batch.is_empty() || !batch.into_iter().all(|event| send(cursor, event)) {
                        return false;
                    }
                }
                true
            };
        if !catch_up(&mut cursor, latest_sequence, &mut send) {
            return;
        }
        let mut checked = std::time::Instant::now();
        while !tx.is_closed() && !shutdown.as_ref().is_some_and(|rx| *rx.borrow()) {
            if checked.elapsed() >= Duration::from_secs(1) {
                checked = std::time::Instant::now();
                let Ok(latest) = runtime.last_sequence(&session_id) else {
                    return;
                };
                if latest > cursor {
                    if !catch_up(&mut cursor, latest, &mut send) {
                        return;
                    }
                } else if !send_frame(make(
                    cursor,
                    "heartbeat",
                    None,
                    serde_json::json!({"latest": cursor}),
                )) {
                    return;
                }
            }
            match receiver.recv_timeout(Duration::from_secs(1).saturating_sub(checked.elapsed())) {
                Ok(event) if event.session_id == session_id && event.sequence > cursor => {
                    let caught_up = if event.sequence == cursor + 1 {
                        send(&mut cursor, event)
                    } else {
                        catch_up(&mut cursor, event.sequence, &mut send)
                    };
                    if !caught_up {
                        return;
                    }
                }
                Ok(_) | Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return,
            }
        }
    });
    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}

#[derive(Deserialize)]
pub(super) struct EventHistoryQuery {
    #[serde(default)]
    after: u64,
    #[serde(default = "default_event_limit")]
    limit: usize,
}

fn default_event_limit() -> usize {
    500
}

#[derive(Serialize)]
pub(super) struct EventHistoryPage {
    events: Vec<blora_events::EventEnvelope>,
    after: u64,
    next_after: u64,
    has_more: bool,
}

pub(super) async fn session_event_history(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Query(query): Query<EventHistoryQuery>,
) -> Result<Json<EventHistoryPage>, ApiError> {
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &session_id)?;
    let limit = query.limit.clamp(1, MAX_EVENT_HISTORY_PAGE);
    let mut events = state
        .runtime
        .events_after_limit(&session_id, query.after, limit.saturating_add(1))
        .map_err(ApiError::from)?;
    let has_more = events.len() > limit;
    if has_more {
        events.pop();
    }
    let next_after = events.last().map_or(query.after, |event| event.sequence);
    Ok(Json(EventHistoryPage {
        events,
        after: query.after,
        next_after,
        has_more,
    }))
}
