// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session image and attachment upload/download handlers.

use super::{ApiError, AppState, ensure_session};
use axum::Json;
use axum::Router;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderValue, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use blora_types::SessionId;
use serde::Deserialize;
use std::path::Path as FsPath;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sessions/{id}/images/{name}", get(session_image))
        .route("/api/sessions/{id}/attachments", post(upload_attachment))
        .route(
            "/api/sessions/{id}/attachments/{name}",
            get(session_attachment),
        )
}

async fn session_image(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Path((id, name)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &session_id)?;
    if !image_name_ok(&name) {
        return Err(ApiError("image not found".to_owned()));
    }
    let projection = state
        .runtime
        .show_session(&session_id)
        .map_err(ApiError::from)?;
    let workspace = projection
        .session
        .as_ref()
        .map(|session| session.workspace_path.clone())
        .ok_or_else(|| ApiError("image not found".to_owned()))?;
    let path = FsPath::new(&workspace)
        .join(".blora")
        .join("images")
        .join(session_id.as_str())
        .join(&name)
        .canonicalize()
        .map_err(|_| ApiError("image not found".to_owned()))?;
    let workspace = FsPath::new(&workspace)
        .canonicalize()
        .map_err(|_| ApiError::forbidden())?;
    if !path.starts_with(workspace) {
        return Err(ApiError::forbidden());
    }
    let bytes = std::fs::read(&path).map_err(|_| ApiError("image not found".to_owned()))?;
    let mime = match name.rsplit('.').next() {
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        _ => "image/png",
    };
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(mime).unwrap_or(HeaderValue::from_static("image/png")),
    );
    Ok((headers, bytes).into_response())
}

fn image_name_ok(name: &str) -> bool {
    let Some((hash, ext)) = name.rsplit_once('.') else {
        return false;
    };
    matches!(ext, "png" | "jpg" | "jpeg" | "webp")
        && hash.len() == 64
        && hash.chars().all(|ch| ch.is_ascii_hexdigit())
}

#[derive(Deserialize)]
struct AttachmentBody {
    #[serde(default)]
    kind: Option<String>,
    mime: String,
    #[serde(default)]
    name: Option<String>,
    data: String,
}

async fn upload_attachment(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<AttachmentBody>,
) -> Result<Json<blora_content::AttachmentRef>, ApiError> {
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &session_id)?;
    let projection = state
        .runtime
        .show_session(&session_id)
        .map_err(ApiError::from)?;
    let workspace = projection
        .session
        .as_ref()
        .map(|session| session.workspace_path.clone())
        .ok_or_else(|| ApiError("session not found".to_owned()))?;
    let store = blora_exec::AttachmentStore::new(FsPath::new(&workspace));
    let reference = store
        .save_base64(
            session_id.as_str(),
            body.kind.as_deref().unwrap_or("file"),
            &body.mime,
            body.name.as_deref(),
            &body.data,
        )
        .map_err(ApiError::from)?;
    Ok(Json(reference))
}

/// A reference is not a capability. Only accept the exact content-addressed file
/// in the authenticated session, not an arbitrary path inside the workspace.
pub(super) async fn validate(
    state: &AppState,
    session: &SessionId,
    refs: &[blora_content::AttachmentRef],
) -> Result<(), ApiError> {
    use sha2::Digest;
    if refs.is_empty() {
        return Ok(());
    }
    let workspace = crate::workbench::session_workspace(state, session)?;
    let prefix = format!(".blora/attachments/{session}/");
    let refs = refs.to_vec();
    crate::workbench::blocking(move || {
        let mut seen = std::collections::HashSet::new();
        for item in refs {
            let Some((hash, ext)) = item
                .path
                .strip_prefix(&prefix)
                .and_then(|name| name.split_once('.'))
            else {
                return Err(ApiError::forbidden());
            };
            if hash.len() != 64
                || !hash.bytes().all(|b| b.is_ascii_hexdigit())
                || ext.len() > 8
                || !ext.bytes().all(|b| b.is_ascii_alphanumeric())
                || hash != item.sha256
                || item.id != format!("att_{hash}")
                || !(1..=20 * 1024 * 1024).contains(&item.bytes)
            {
                return Err(ApiError::forbidden());
            }
            let path = workspace.join(&item.path);
            if !seen.insert((path.clone(), item.bytes)) {
                continue;
            }
            if path.canonicalize().ok().as_ref() != Some(&path)
                || !path
                    .metadata()
                    .is_ok_and(|meta| meta.is_file() && meta.len() == item.bytes)
            {
                return Err(ApiError::forbidden());
            }
            let bytes = std::fs::read(path).map_err(|_| ApiError::forbidden())?;
            if format!("{:x}", sha2::Sha256::digest(bytes)) != hash {
                return Err(ApiError::forbidden());
            }
        }
        Ok(())
    })
    .await
}

async fn session_attachment(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Path((id, name)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let session_id = SessionId::parse(&id).map_err(ApiError::from)?;
    ensure_session(&state, &headers, &session_id)?;
    if !attachment_name_ok(&name) {
        return Err(ApiError("attachment not found".to_owned()));
    }
    let projection = state
        .runtime
        .show_session(&session_id)
        .map_err(ApiError::from)?;
    let workspace = projection
        .session
        .as_ref()
        .map(|session| session.workspace_path.clone())
        .ok_or_else(|| ApiError("attachment not found".to_owned()))?;
    let path = FsPath::new(&workspace)
        .join(".blora")
        .join("attachments")
        .join(session_id.as_str())
        .join(&name)
        .canonicalize()
        .map_err(|_| ApiError("attachment not found".to_owned()))?;
    let workspace = FsPath::new(&workspace)
        .canonicalize()
        .map_err(|_| ApiError::forbidden())?;
    if !path.starts_with(workspace) {
        return Err(ApiError::forbidden());
    }
    let bytes = std::fs::read(&path).map_err(|_| ApiError("attachment not found".to_owned()))?;
    let mime = attachment_mime(&name);
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(mime).unwrap_or(HeaderValue::from_static("application/octet-stream")),
    );
    Ok((headers, bytes).into_response())
}

fn attachment_name_ok(name: &str) -> bool {
    let Some((hash, ext)) = name.rsplit_once('.') else {
        return false;
    };
    hash.len() == 64
        && hash.chars().all(|ch| ch.is_ascii_hexdigit())
        && matches!(
            ext,
            "png" | "jpg" | "jpeg" | "webp" | "gif" | "svg" | "pdf" | "mp3" | "wav" | "mp4"
        )
}

fn attachment_mime(name: &str) -> &'static str {
    match name.rsplit('.').next() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("pdf") => "application/pdf",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("mp4") => "video/mp4",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::{attachment_mime, attachment_name_ok, image_name_ok};

    #[test]
    fn image_names_require_hash_and_supported_extension() {
        let hash = "a".repeat(64);
        assert!(image_name_ok(&format!("{hash}.png")));
        assert!(image_name_ok(&format!("{hash}.webp")));
        assert!(!image_name_ok("../image.png"));
        assert!(!image_name_ok(&format!("{hash}.gif")));
        assert!(!image_name_ok(&format!("{}.png", "a".repeat(63))));
    }

    #[test]
    fn attachment_names_and_mime_types_are_bounded() {
        let hash = "b".repeat(64);
        assert!(attachment_name_ok(&format!("{hash}.pdf")));
        assert!(attachment_name_ok(&format!("{hash}.mp4")));
        assert!(!attachment_name_ok(&format!("{hash}.exe")));
        assert_eq!(attachment_mime(&format!("{hash}.svg")), "image/svg+xml");
        assert_eq!(
            attachment_mime(&format!("{hash}.unknown")),
            "application/octet-stream"
        );
    }
}
