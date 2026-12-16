// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session collection, search, preview, and creation endpoints.

use super::*;
use blora_storage::CreateSession;
use session_json::{SessionJson, SessionListItem, to_json};

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sessions", get(list_sessions).post(create_session))
        .route("/api/sessions/search", get(search_session_page))
        .route("/api/sessions/previews", post(session_previews))
}

#[derive(Deserialize)]
pub(crate) struct CreateBody {
    pub(crate) title: Option<String>,
    pub(crate) workspace: Option<String>,
    pub(crate) mode: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct SessionListQuery {
    q: Option<String>,
    #[serde(default)]
    include_children: bool,
}

#[derive(Deserialize)]
pub(super) struct SessionSearchQuery {
    q: String,
    #[serde(default = "default_session_search_limit")]
    limit: usize,
    cursor: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct SearchCursor {
    query_hash: String,
    at: String,
    rowid: i64,
}

#[derive(Deserialize)]
pub(super) struct SessionPreviewsBody {
    ids: Vec<String>,
}

fn default_session_search_limit() -> usize {
    20
}

pub(super) async fn search_session_page(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Query(query): Query<SessionSearchQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let user = current_user(&state, &headers)?;
    if query.q.len() > 4096 {
        return Err(ApiError("search query is too long".to_owned()));
    }
    let query_hash = format!("{:x}", sha2::Sha256::digest(query.q.as_bytes()));
    if query
        .cursor
        .as_ref()
        .is_some_and(|cursor| cursor.len() > 2048)
    {
        return Err(ApiError("search cursor is too long".to_owned()));
    }
    let cursor = query
        .cursor
        .as_deref()
        .map(|cursor| {
            use base64::Engine;
            let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(cursor)
                .map_err(|_| ApiError("invalid search cursor".to_owned()))?;
            let cursor: SearchCursor = serde_json::from_slice(&decoded)
                .map_err(|_| ApiError("invalid search cursor".to_owned()))?;
            if cursor.query_hash != query_hash {
                return Err(ApiError("search cursor does not match query".to_owned()));
            }
            Ok((cursor.at, cursor.rowid))
        })
        .transpose()?;
    let limit = query.limit.clamp(1, 50);
    let runtime = state.runtime.clone();
    let search_q = query.q.clone();
    let owned_user_id = user.map(|user| user.id);
    let (hits, next) = tokio::task::spawn_blocking(move || {
        runtime.session_search_page_for_user(
            &search_q,
            limit,
            owned_user_id.as_deref(),
            cursor.as_ref(),
        )
    })
    .await
    .map_err(|error| ApiError(error.to_string()))?
    .map_err(ApiError::from)?;
    let hits = hits
        .into_iter()
        .filter(|hit| {
            SessionId::parse(&hit.session_id)
                .ok()
                .is_some_and(|session_id| ensure_session(&state, &headers, &session_id).is_ok())
        })
        .collect::<Vec<_>>();
    let next_cursor = next.map(|(at, rowid)| {
        use base64::Engine;
        let encoded = serde_json::to_vec(&SearchCursor {
            query_hash,
            at,
            rowid,
        })
        .unwrap_or_default();
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(encoded)
    });
    Ok(Json(
        serde_json::json!({"hits": hits, "next_cursor": next_cursor}),
    ))
}

pub(super) async fn session_previews(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Json(body): Json<SessionPreviewsBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    current_user(&state, &headers)?;
    if body.ids.len() > 50 || body.ids.iter().any(|id| id.len() > 200) {
        return Err(ApiError(
            "at most 50 session ids of at most 200 bytes are allowed".to_owned(),
        ));
    }
    let ids = body
        .ids
        .iter()
        .map(SessionId::parse)
        .collect::<Result<Vec<_>, _>>()
        .map_err(ApiError::from)?;
    let runtime = state.runtime.clone();
    let preview_ids = ids.clone();
    let previews = tokio::task::spawn_blocking(move || {
        runtime.session_message_previews(&preview_ids)
    })
    .await
    .map_err(|error| ApiError(error.to_string()))?
    .map_err(ApiError::from)?
    .into_iter()
        .filter(|(id, _, _)| ensure_session(&state, &headers, id).is_ok())
        .map(|(id, last_sequence, preview)| {
            serde_json::json!({"id": id, "last_sequence": last_sequence, "preview": preview})
        })
        .collect::<Vec<_>>();
    Ok(Json(serde_json::json!({"previews": previews})))
}

pub(super) async fn list_sessions(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Query(query): Query<SessionListQuery>,
) -> Result<Json<Vec<SessionListItem>>, ApiError> {
    let user = current_user(&state, &headers)?;
    let owned_user_id = user.filter(|_| !query.include_children).map(|item| item.id);
    let runtime = state.runtime.clone();
    let search_q = query.q.filter(|value| !value.trim().is_empty());
    let sessions = tokio::task::spawn_blocking(move || {
        let user_id = owned_user_id.as_deref();
        if let Some(q) = search_q {
            runtime.search_sessions_for_user(&q, user_id)
        } else {
            runtime.list_sessions_for_user(user_id)
        }
    })
    .await
    .map_err(|error| ApiError(error.to_string()))?
    .map_err(ApiError::from)?;
    let out = sessions
        .into_iter()
        .filter(|session| {
            (query.include_children || session.parent_session_id.is_none())
                && ensure_session(&state, &headers, &session.id).is_ok()
        })
        .map(|session| SessionListItem {
            id: session.id.to_string(),
            parent_session_id: session.parent_session_id.as_ref().map(ToString::to_string),
            title: session.title,
            workspace_path: session.workspace_path,
            mode: session.mode.as_str().to_owned(),
            status: session.status.as_str().to_owned(),
            updated_at: session.updated_at.to_rfc3339(),
            last_sequence: session.last_sequence,
            run_status: state
                .daemon_mode
                .then(|| session.latest_run_status.clone())
                .flatten(),
        })
        .collect();
    Ok(Json(out))
}

pub(super) async fn create_session(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Json(body): Json<CreateBody>,
) -> Result<Json<SessionJson>, ApiError> {
    let user = current_user(&state, &headers)?;
    let workspace = workbench::bounded_path(&state, body.workspace.as_deref().unwrap_or("."))?
        .display()
        .to_string();
    let mode = body
        .mode
        .as_deref()
        .map(Mode::parse)
        .transpose()
        .map_err(ApiError::from)?
        .unwrap_or(Mode::Code);
    let id = state
        .runtime
        .create_session(CreateSession {
            title: body.title,
            workspace_path: workspace,
            mode,
            parent_session_id: None,
        })
        .map_err(ApiError::from)?;
    if let Some(user) = user {
        state
            .runtime
            .set_session_user(&id, &user.id)
            .map_err(ApiError::from)?;
    }
    to_json(&state, &id).map(Json)
}
