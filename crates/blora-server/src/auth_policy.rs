// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use axum::body::Body;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::http::Request;
use axum::http::header;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

use crate::{ApiError, AppState};

pub(crate) fn passport_session_username(state: &AppState, headers: &HeaderMap) -> Option<String> {
    let session = cookie_value(headers, "blora_passport_user")?;
    let mut sessions = state
        .passport_sessions
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    sessions.retain(|_, (_, deadline)| *deadline > std::time::Instant::now());
    sessions.get(&session).map(|(username, _)| username.clone())
}

pub(crate) fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .find_map(|part| {
            let (key, value) = part.trim().split_once('=')?;
            (key == name).then(|| value.to_owned())
        })
}

fn bearer_token(headers: &HeaderMap) -> String {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or("")
        .to_owned()
}

pub(crate) fn current_user(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Option<blora_storage::UserRecord>, ApiError> {
    if state.require_auth {
        let token = bearer_token(headers);
        if token.is_empty() {
            return Err(ApiError::unauthorized());
        }
        let user = state
            .runtime
            .user_by_token(&token)
            .map_err(ApiError::from)?
            .ok_or_else(ApiError::unauthorized)?;
        return Ok(Some(user));
    }
    if state.passport.is_some() && cookie_value(headers, "blora_passport_user").is_some() {
        let username =
            passport_session_username(state, headers).ok_or_else(ApiError::unauthorized)?;
        let user = state
            .runtime
            .user_by_passport_username(&username)
            .map_err(ApiError::from)?
            .ok_or_else(ApiError::unauthorized)?;
        return Ok(Some(user));
    }
    Ok(None)
}

pub(crate) fn ensure_session(
    state: &AppState,
    headers: &HeaderMap,
    session_id: &blora_types::SessionId,
) -> Result<(), ApiError> {
    crate::workbench::session_workspace(state, session_id)?;
    let Some(user) = current_user(state, headers)? else {
        return Ok(());
    };
    let mut session = session_id.clone();
    for _ in 0..=blora_runtime::MAX_SUBAGENT_DEPTH {
        match state
            .runtime
            .session_user_id(&session)
            .map_err(ApiError::from)?
        {
            Some(owner) if owner == user.id => return Ok(()),
            Some(_) => return Err(ApiError::forbidden()),
            None => {}
        }
        // Historical subagent sessions can lack an owner row of their own.
        match state
            .runtime
            .session_id_as_agent(&session)
            .map_err(ApiError::from)?
        {
            Some(agent) if agent.depth > 0 && agent.parent_session_id != session => {
                session = agent.parent_session_id;
            }
            _ if state.require_auth => return Err(ApiError::forbidden()),
            _ => return Ok(()),
        }
    }
    Err(ApiError::forbidden())
}

pub(super) async fn gateway_auth(
    State(state): State<AppState>,
    request: Request<Body>,
    next: Next,
) -> Response {
    let path = request.uri().path();
    if path.starts_with("/api/") || path == "/ws" {
        if !state.require_auth
            && !request
                .headers()
                .get(header::HOST)
                .and_then(|value| value.to_str().ok())
                .is_some_and(host_is_loopback)
        {
            return ApiError::forbidden().into_response();
        }
        if let Some(origin) = request.headers().get(header::ORIGIN) {
            let origin = origin.to_str().unwrap_or("");
            let host = request
                .headers()
                .get(header::HOST)
                .and_then(|value| value.to_str().ok())
                .unwrap_or("");
            if origin != format!("http://{host}") && origin != format!("https://{host}") {
                return ApiError::forbidden().into_response();
            }
        }
    }
    let public_api =
        path.starts_with("/api/auth/") || path == "/api/login" || path == "/api/settings";
    if path.starts_with("/daemon/") {
        return next.run(request).await;
    }
    if state.daemon_mode && (path.starts_with("/api/") || path == "/ws") {
        let supplied = request
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
            .unwrap_or_default();
        if !constant_time_eq(state.control_token.as_deref().unwrap_or_default(), supplied) {
            return ApiError::unauthorized().into_response();
        }
    }
    if state.require_auth && ((path.starts_with("/api/") && !public_api) || path == "/ws") {
        if let Err(error) = crate::current_user(&state, request.headers()) {
            return error.into_response();
        }
    }
    if path == "/api/web-access" {
        // Host and forwarded headers are not proof of a local connection.
        // Daemon requests already passed the bearer check above.
        let local = request
            .extensions()
            .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
            .is_some_and(|peer| peer.0.ip().is_loopback());
        if state.require_auth
            || (state.daemon_mode && state.control_token.as_deref().is_none_or(str::is_empty))
            || (!state.daemon_mode && !local)
        {
            return ApiError::forbidden().into_response();
        }
        let mut response = next.run(request).await;
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            axum::http::HeaderValue::from_static("private, no-store"),
        );
        return response;
    }
    next.run(request).await
}

pub(super) fn host_is_loopback(host: &str) -> bool {
    let host = host.trim();
    let host = if let Some(rest) = host.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host.split(':').next().unwrap_or("")
    };
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    host.parse::<std::net::IpAddr>()
        .is_ok_and(|addr| addr.is_loopback())
}

pub(super) fn constant_time_eq(expected: &str, supplied: &str) -> bool {
    expected.len() == supplied.len()
        && expected
            .bytes()
            .zip(supplied.bytes())
            .fold(0u8, |acc, (left, right)| acc | (left ^ right))
            == 0
}

pub(super) fn daemon_control_authorized(state: &AppState, headers: &HeaderMap) -> bool {
    let Some(expected) = state.control_token.as_deref() else {
        return false;
    };
    let supplied = headers
        .get("x-blora-daemon-control")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    constant_time_eq(expected, supplied)
}

#[cfg(test)]
mod tests {
    use super::host_is_loopback;

    #[test]
    fn detects_loopback_host_literals_only() {
        for host in [
            "127.0.0.1",
            "127.0.0.1:8787",
            "127.0.0.2:1",
            "localhost",
            "LOCALHOST:8787",
            "[::1]",
            "[::1]:8787",
        ] {
            assert!(host_is_loopback(host), "{host} should be loopback");
        }
        for host in [
            "",
            "evil.example",
            "evil.example:8787",
            "127.0.0.1.evil.example",
            "0.0.0.0:8787",
            "[::ffff:127.0.0.1]:8787",
        ] {
            assert!(!host_is_loopback(host), "{host} should not be loopback");
        }
    }
}
