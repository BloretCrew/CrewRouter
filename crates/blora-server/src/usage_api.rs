// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Usage totals and activity API handlers.

use super::*;

pub(super) async fn usage(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Query(query): Query<TaskQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let user = current_user(&state, &headers)?;
    let session_id = query.session.as_deref().map(SessionId::parse).transpose()?;
    if let Some(id) = &session_id {
        if let Some(user) = user.as_ref() {
            match state.runtime.session_user_id(id).map_err(ApiError::from)? {
                Some(owner) if owner != user.id => return Err(ApiError::forbidden()),
                None if state.require_auth => return Err(ApiError::forbidden()),
                _ => {}
            }
        }
        ensure_session(&state, &headers, id)?;
    } else if state.require_auth {
        return Err(ApiError("session query is required".to_owned()));
    }
    let runtime = state.runtime.clone();
    let totals = tokio::task::spawn_blocking(move || runtime.usage(session_id.as_ref()))
        .await
        .map_err(|error| ApiError(error.to_string()))?
        .map_err(ApiError::from)?;
    Ok(Json(serde_json::json!({
        "input_tokens": totals.input_tokens,
        "output_tokens": totals.output_tokens,
        "cached_tokens": totals.cached_tokens,
    })))
}

const MAX_USAGE_ACTIVITY_ROWS: usize = 100_000;

#[derive(Deserialize)]
pub(super) struct UsageActivityQuery {
    limit: Option<usize>,
}

#[derive(Serialize)]
struct UsageSampleJson {
    day: String,
    model: String,
    session_id: String,
    input_tokens: u64,
    output_tokens: u64,
    cached_tokens: u64,
}

#[derive(Serialize)]
struct SessionSpanJson {
    id: String,
    created_at: String,
    updated_at: String,
}

pub(super) async fn usage_activity(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Query(query): Query<UsageActivityQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let user = current_user(&state, &headers)?;
    let limit = query
        .limit
        .unwrap_or(MAX_USAGE_ACTIVITY_ROWS)
        .clamp(1, MAX_USAGE_ACTIVITY_ROWS);
    let runtime = state.runtime.clone();
    let owned_user_id = user.map(|user| user.id);
    let activity = tokio::task::spawn_blocking(move || {
        runtime.usage_activity_for_user(owned_user_id.as_deref(), limit + 1)
    })
    .await
    .map_err(|error| ApiError(error.to_string()))?
    .map_err(ApiError::from)?;
    let truncated = activity.samples.len() > limit || activity.sessions.len() > limit;
    if truncated {
        return Err(ApiError::payload_too_large(format!(
            "usage activity exceeds the requested {limit} row limit"
        )));
    }
    let samples = activity
        .samples
        .into_iter()
        .map(|sample| UsageSampleJson {
            day: sample.day.to_string(),
            model: sample.model,
            session_id: sample.session_id,
            input_tokens: sample.input_tokens,
            output_tokens: sample.output_tokens,
            cached_tokens: sample.cached_tokens,
        })
        .collect::<Vec<_>>();
    let sessions = activity
        .sessions
        .into_iter()
        .map(|session| SessionSpanJson {
            id: session.id,
            created_at: session.created_at.to_rfc3339(),
            updated_at: session.updated_at.to_rfc3339(),
        })
        .collect::<Vec<_>>();
    Ok(Json(serde_json::json!({
        "truncated": false,
        "samples": samples,
        "sessions": sessions,
    })))
}
