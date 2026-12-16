// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

#[derive(Clone)]
pub(super) struct DeviceAttempt {
    pub(super) owner: String,
    pub(super) device: blora_auth::DeviceCode,
    pub(super) deadline: std::time::Instant,
    pub(super) next_poll: std::time::Instant,
    pub(super) interval: u64,
    pub(super) polling: bool,
}

#[derive(Deserialize)]
pub(super) struct LoginBody {
    token: String,
}

pub(super) async fn login(
    State(state): State<AppState>,
    Json(body): Json<LoginBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let user = state
        .runtime
        .user_by_token(&body.token)
        .map_err(ApiError::from)?
        .ok_or_else(ApiError::unauthorized)?;
    Ok(Json(
        serde_json::json!({"ok": true, "id": user.id, "name": user.name}),
    ))
}

pub(super) fn passport_config() -> Option<PassportConfig> {
    match PassportConfig::from_env() {
        Ok(config) => Some(config),
        Err(err) => {
            tracing::debug!("Passport login unavailable: {err}");
            None
        }
    }
}

pub(super) async fn passport_start(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
) -> Response {
    let Some(config) = state.passport.clone() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            "Passport login is not configured",
        )
            .into_response();
    };
    let callback_host = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("127.0.0.1:8787");
    let scheme = if headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.eq_ignore_ascii_case("https"))
    {
        "https"
    } else {
        "http"
    };
    let base =
        std::env::var("BLORA_PUBLIC_URL").unwrap_or_else(|_| format!("{scheme}://{callback_host}"));
    let url = config.authorize_url(&format!("{base}/auth/callback"));
    (
        [(
            header::LOCATION,
            HeaderValue::from_str(&url).unwrap_or_else(|_| HeaderValue::from_static("/")),
        )],
        StatusCode::FOUND,
    )
        .into_response()
}

pub(super) async fn passport_device(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
) -> Result<Response, ApiError> {
    let config = state
        .passport
        .clone()
        .ok_or_else(|| ApiError("Passport login is not configured".to_owned()))?;
    let supplied_owner = cookie_value(&headers, "blora_device_owner");
    let owner = {
        let attempts = state
            .device_attempts
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        supplied_owner
            .filter(|owner| attempts.values().any(|attempt| attempt.owner == *owner))
            .unwrap_or_else(|| SessionId::generate().to_string())
    };
    let device = tokio::task::spawn_blocking(move || config.request_device_code())
        .await
        .map_err(|err| ApiError(err.to_string()))?
        .map_err(|err| ApiError(err.to_string()))?;
    let id = SessionId::generate().to_string();
    let now = std::time::Instant::now();
    let interval = device.interval.max(1);
    let mut attempts = state
        .device_attempts
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    attempts.retain(|_, attempt| attempt.deadline > now && attempt.owner != owner);
    if attempts.len() >= 128 {
        return Err(ApiError("Too many pending login attempts".to_owned()));
    }
    attempts.insert(
        id.clone(),
        DeviceAttempt {
            owner: owner.clone(),
            device: device.clone(),
            deadline: now
                .checked_add(Duration::from_secs(device.expires_in))
                .ok_or_else(|| ApiError("invalid device expiry".to_owned()))?,
            next_poll: now
                .checked_add(Duration::from_secs(interval))
                .ok_or_else(|| ApiError("invalid polling interval".to_owned()))?,
            interval,
            polling: false,
        },
    );
    let cookie = format!(
        "blora_device_owner={owner}; HttpOnly; SameSite=Strict; Path=/; Max-Age={}",
        device.expires_in
    );
    Ok(([(header::SET_COOKIE, HeaderValue::from_str(&cookie).map_err(|err| ApiError(err.to_string()))?),
        (header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
        Json(serde_json::json!({"attempt_id":id,"user_code":device.user_code,
            "verification_uri":device.verification_uri,"expires_in":device.expires_in,"interval":interval}))).into_response())
}

#[derive(Deserialize)]
pub(super) struct DevicePollBody {
    attempt_id: String,
}

pub(crate) fn passport_token_expiry(
    seconds: Option<u64>,
) -> Result<chrono::DateTime<chrono::Utc>, ApiError> {
    let seconds = i64::try_from(seconds.unwrap_or(3600))
        .map_err(|_| ApiError("invalid token expiry".to_owned()))?;
    let duration = chrono::Duration::try_seconds(seconds)
        .ok_or_else(|| ApiError("invalid token expiry".to_owned()))?;
    chrono::Utc::now()
        .checked_add_signed(duration)
        .ok_or_else(|| ApiError("invalid token expiry".to_owned()))
}

fn passport_session_cookie(state: &AppState, username: &str) -> String {
    let session = SessionId::generate().to_string();
    let now = std::time::Instant::now();
    let mut sessions = state
        .passport_sessions
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    sessions.retain(|_, (_, deadline)| *deadline > now);
    sessions.insert(
        session.clone(),
        (username.to_owned(), now + Duration::from_secs(2592000)),
    );
    format!("blora_passport_user={session}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000")
}

pub(super) async fn passport_device_cancel(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Json(body): Json<DevicePollBody>,
) -> Result<StatusCode, ApiError> {
    let owner = cookie_value(&headers, "blora_device_owner").ok_or_else(ApiError::unauthorized)?;
    let mut attempts = state
        .device_attempts
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if attempts
        .get(&body.attempt_id)
        .is_some_and(|attempt| attempt.owner == owner)
    {
        attempts.remove(&body.attempt_id);
    }
    Ok(StatusCode::NO_CONTENT)
}

pub(super) async fn passport_device_poll(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Json(body): Json<DevicePollBody>,
) -> Result<Response, ApiError> {
    let owner = cookie_value(&headers, "blora_device_owner").ok_or_else(ApiError::unauthorized)?;
    let config = state
        .passport
        .clone()
        .ok_or_else(|| ApiError("Passport login is not configured".to_owned()))?;
    let device = {
        let mut attempts = state
            .device_attempts
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let attempt = attempts
            .get_mut(&body.attempt_id)
            .filter(|attempt| attempt.owner == owner)
            .ok_or_else(ApiError::unauthorized)?;
        let now = std::time::Instant::now();
        if now >= attempt.deadline {
            attempts.remove(&body.attempt_id);
            return Err(ApiError("expired_token".to_owned()));
        }
        if attempt.polling || now < attempt.next_poll {
            return Ok(
                Json(serde_json::json!({"status":"pending","interval":attempt.interval}))
                    .into_response(),
            );
        }
        attempt.polling = true;
        attempt.device.clone()
    };
    let result = tokio::task::spawn_blocking(move || config.poll_device_once(&device)).await;
    let mut attempts = state
        .device_attempts
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let attempt = attempts
        .get_mut(&body.attempt_id)
        .filter(|attempt| attempt.owner == owner)
        .ok_or_else(|| ApiError("authentication cancelled".to_owned()))?;
    attempt.polling = false;
    if std::time::Instant::now() >= attempt.deadline {
        attempts.remove(&body.attempt_id);
        return Err(ApiError("expired_token".to_owned()));
    }
    let result = match result {
        Ok(result) => result,
        Err(err) => {
            attempts.remove(&body.attempt_id);
            return Err(ApiError(err.to_string()));
        }
    };
    match result {
        Ok(blora_auth::DevicePoll::Pending) | Ok(blora_auth::DevicePoll::SlowDown) => {
            let slow = matches!(result, Ok(blora_auth::DevicePoll::SlowDown));
            if slow {
                attempt.interval = attempt.interval.saturating_add(5);
            }
            attempt.next_poll = std::time::Instant::now()
                .checked_add(Duration::from_secs(attempt.interval))
                .unwrap_or(attempt.deadline);
            Ok(Json(serde_json::json!({"status":if slow {"slow_down"} else {"pending"},"interval":attempt.interval})).into_response())
        }
        Ok(blora_auth::DevicePoll::Authenticated(user)) => {
            // Keep the attempt lock until persistence completes so cancellation cannot race success.
            attempts.remove(&body.attempt_id);
            state
                .runtime
                .upsert_passport_user(
                    &user.username,
                    user.nickname.as_deref(),
                    user.avatar.as_deref(),
                    user.email.as_deref(),
                    user.apptoken.as_deref(),
                    user.refresh_token.as_deref(),
                    Some(passport_token_expiry(user.expires_in)?),
                )
                .map_err(ApiError::from)?;
            let cookie = passport_session_cookie(&state, &user.username);
            Ok(([(header::SET_COOKIE, HeaderValue::from_str(&cookie).map_err(|err| ApiError(err.to_string()))?)],
                Json(serde_json::json!({"status":"authenticated","authenticated":true,"username":user.username,"name":user.display_name()}))).into_response())
        }
        Err(err) => {
            attempts.remove(&body.attempt_id);
            Err(ApiError(err.to_string()))
        }
    }
}

pub(super) async fn passport_url(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let Some(config) = state.passport else {
        return Err(ApiError("Passport login is not configured".to_owned()));
    };
    let host = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("127.0.0.1:8787");
    let base = std::env::var("BLORA_PUBLIC_URL").unwrap_or_else(|_| format!("http://{host}"));
    let url = config.authorize_url(&format!("{base}/auth/callback"));
    Ok(Json(serde_json::json!({"url": url})))
}

pub(super) async fn passport_callback(
    State(state): State<AppState>,
    Query(query): Query<HashMap<String, String>>,
    _headers: HttpHeaderMap,
) -> Response {
    let Some(config) = state.passport.clone() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            "Passport login is not configured",
        )
            .into_response();
    };
    let Some(code) = query.get("code").cloned() else {
        return (
            StatusCode::BAD_REQUEST,
            "Passport did not return an authorization code",
        )
            .into_response();
    };
    let result = tokio::task::spawn_blocking(move || config.verify_code(&code)).await;
    let user = match result {
        Ok(Ok(user)) => user,
        Ok(Err(err)) => return (StatusCode::UNAUTHORIZED, err.to_string()).into_response(),
        Err(err) => return (StatusCode::INTERNAL_SERVER_ERROR, err.to_string()).into_response(),
    };
    if let Err(err) = state.runtime.upsert_passport_user(
        &user.username,
        user.nickname.as_deref(),
        user.avatar.as_deref(),
        user.email.as_deref(),
        user.apptoken.as_deref(),
        user.refresh_token.as_deref(),
        match user
            .expires_in
            .map(|secs| passport_token_expiry(Some(secs)))
            .transpose()
        {
            Ok(expiry) => expiry,
            Err(err) => return err.into_response(),
        },
    ) {
        return ApiError::from(err).into_response();
    }
    let cookie = passport_session_cookie(&state, &user.username);
    (
        [
            (header::LOCATION, HeaderValue::from_static("/")),
            (
                header::SET_COOKIE,
                HeaderValue::from_str(&cookie).unwrap_or_else(|_| HeaderValue::from_static("")),
            ),
        ],
        StatusCode::FOUND,
    )
        .into_response()
}

pub(super) async fn auth_logout(State(state): State<AppState>, headers: HttpHeaderMap) -> Response {
    if let Some(session) = cookie_value(&headers, "blora_passport_user") {
        state
            .passport_sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&session);
    }
    if let Some(owner) = cookie_value(&headers, "blora_device_owner") {
        state
            .device_attempts
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .retain(|_, attempt| attempt.owner != owner);
    }
    (
        [(
            header::SET_COOKIE,
            HeaderValue::from_static(
                "blora_passport_user=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0",
            ),
        )],
        StatusCode::NO_CONTENT,
    )
        .into_response()
}

pub(super) async fn auth_me(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let username =
        passport_session_username(&state, &headers).ok_or_else(ApiError::unauthorized)?;
    let user = state
        .runtime
        .user_by_passport_username(&username)
        .map_err(ApiError::from)?
        .ok_or_else(ApiError::unauthorized)?;
    let token_present = user
        .passport_app_token
        .as_deref()
        .is_some_and(|token| !token.trim().is_empty());
    let refresh_soon = user
        .passport_token_expires_at
        .is_some_and(|expires| expires <= chrono::Utc::now() + chrono::Duration::minutes(2));
    let mut valid = token_present && !refresh_soon;
    if token_present && refresh_soon {
        if let (Some(config), Some(refresh)) = (
            state.passport.clone(),
            user.passport_refresh_token
                .clone()
                .filter(|token| !token.trim().is_empty()),
        ) {
            match tokio::task::spawn_blocking(move || config.refresh_access_token(&refresh)).await {
                Ok(Ok(refreshed)) => {
                    state
                        .runtime
                        .refresh_passport_token(
                            &username,
                            &refreshed.access_token,
                            refreshed.refresh_token.as_deref(),
                            Some(passport_token_expiry(refreshed.expires_in)?),
                        )
                        .map_err(ApiError::from)?;
                    valid = true;
                }
                Ok(Err(blora_auth::AuthError::Network(message))) => return Err(ApiError(message)),
                Err(err) => return Err(ApiError(err.to_string())),
                _ => {}
            }
        }
    }
    Ok(Json(
        serde_json::json!({"authenticated":true,"credentials_valid":valid,
        "id":user.id,"username":user.passport_username,"name":user.passport_nickname.unwrap_or(user.name),"avatar":user.passport_avatar}),
    ))
}
