// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

pub(super) async fn upgrade(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    headers: HttpHeaderMap,
) -> Response {
    ws.on_upgrade(move |socket| run(socket, state, headers))
}

async fn run(mut socket: WebSocket, state: AppState, headers: HttpHeaderMap) {
    while let Some(Ok(message)) = socket.recv().await {
        let Message::Text(text) = message else {
            continue;
        };
        let value: serde_json::Value =
            serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
        let op = value
            .get("op")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        let reply = match op {
            "cancel" => {
                if let Some(id) = value.get("session_id").and_then(serde_json::Value::as_str) {
                    let authorized = SessionId::parse(id)
                        .ok()
                        .is_some_and(|id| ensure_session(&state, &headers, &id).is_ok());
                    if !authorized {
                        let _ = socket
                            .send(Message::Text(
                                serde_json::json!({"error":"forbidden"}).to_string().into(),
                            ))
                            .await;
                        continue;
                    }
                    if let Some(token) = state
                        .cancels
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .get(id)
                    {
                        token.cancel();
                    }
                }
                serde_json::json!({"ok": true, "op": "cancel"})
            }
            "approve" => {
                let id = value
                    .get("id")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("");
                let allow = value
                    .get("allow")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false);
                let authorized = state
                    .runtime
                    .pending_approvals_all()
                    .ok()
                    .and_then(|rows| rows.into_iter().find(|row| row.id.as_str() == id))
                    .is_some_and(|row| ensure_session(&state, &headers, &row.session_id).is_ok());
                if !authorized {
                    let _ = socket
                        .send(Message::Text(
                            serde_json::json!({"error":"forbidden"}).to_string().into(),
                        ))
                        .await;
                    continue;
                }
                let runtime = state.runtime.clone();
                let parsed = blora_types::ApprovalId::parse(id);
                let result = tokio::task::spawn_blocking(move || {
                    parsed
                        .ok()
                        .and_then(|id| runtime.resolve_approval(&id, allow).ok())
                })
                .await;
                serde_json::json!({"ok": result.ok().flatten().is_some(), "op": "approve"})
            }
            _ => serde_json::json!({"error": format!("unknown op {op}")}),
        };
        if socket
            .send(Message::Text(reply.to_string().into()))
            .await
            .is_err()
        {
            break;
        }
    }
}
