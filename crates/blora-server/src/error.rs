// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};

#[derive(Debug)]
pub(crate) struct ApiError(pub(crate) String);

impl ApiError {
    pub(crate) fn payload_too_large(message: impl Into<String>) -> Self {
        Self(format!("payload_too_large: {}", message.into()))
    }

    pub(crate) fn not_found(message: &str) -> Self {
        Self(format!("not_found: {message}"))
    }

    pub(crate) fn conflict(message: impl Into<String>) -> Self {
        Self(format!("conflict: {}", message.into()))
    }

    pub(crate) fn unauthorized() -> Self {
        Self("unauthorized".to_owned())
    }

    pub(crate) fn forbidden() -> Self {
        Self("forbidden".to_owned())
    }

    pub(crate) fn too_many_requests(message: impl Into<String>) -> Self {
        Self(format!("capacity_exhausted: {}", message.into()))
    }

    pub(crate) fn unavailable(message: &str) -> Self {
        Self(format!("unavailable: {message}"))
    }

    pub(crate) fn internal(message: &str) -> Self {
        Self(format!("internal: {message}"))
    }
}

impl From<blora_types::BloraError> for ApiError {
    fn from(value: blora_types::BloraError) -> Self {
        Self(value.to_string())
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = match self.0.as_str() {
            "unauthorized" => StatusCode::UNAUTHORIZED,
            "forbidden" => StatusCode::FORBIDDEN,
            message if message.starts_with("not_found:") => StatusCode::NOT_FOUND,
            message if message.starts_with("conflict:") => StatusCode::CONFLICT,
            message if message.starts_with("capacity_exhausted:") => StatusCode::TOO_MANY_REQUESTS,
            message if message.starts_with("unavailable:") => StatusCode::SERVICE_UNAVAILABLE,
            message if message.starts_with("internal:") => StatusCode::INTERNAL_SERVER_ERROR,
            message if message.starts_with("payload_too_large:") => StatusCode::PAYLOAD_TOO_LARGE,
            _ => StatusCode::BAD_REQUEST,
        };
        (status, self.0).into_response()
    }
}
