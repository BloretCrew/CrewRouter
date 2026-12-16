// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Image, video, and audio tool execution and attachment creation.

use base64::Engine as _;
use blora_content::{ContentPart, ImageData, ImageDetail, ToolOutcome};
use blora_exec::{AttachmentStore, LocalBackend, image_mime_for};
use blora_imagine::{self, permission_path};
use blora_types::{BloraError, Result};
use serde_json::Value;

use crate::ToolServices;
use crate::arguments::{optional_str, required_str};

pub(super) fn generate_image(
    backend: &LocalBackend,
    session_id: &str,
    arguments: &Value,
    services: &ToolServices,
) -> Result<String> {
    if session_id.is_empty() {
        return Err(BloraError::Other(
            "generate_image needs a session id".to_owned(),
        ));
    }
    let request = blora_imagine::ImageRequest::parse(
        required_str(arguments, "prompt")?,
        optional_str(arguments, "aspect_ratio"),
        arguments.get("n").and_then(Value::as_u64),
    )?;
    let check = permission_path(session_id);
    let check = check.to_string_lossy();
    backend
        .policy()
        .require(backend.policy().file_write_path(&check), "generate_image")?;
    if let Some(image_path) = optional_str(arguments, "image_path") {
        backend
            .policy()
            .require(backend.policy().media_generate(), "generate_image")?;
        let resolved = backend.policy().resolve(image_path)?;
        let mime = image_mime_for(&resolved).unwrap_or("image/png");
        let bytes = backend.read_media_bytes(image_path)?;
        let endpoint = services.media.as_ref().ok_or_else(|| {
            BloraError::Other("media endpoint is not configured for this agent".to_owned())
        })?;
        let file = blora_imagine::edit_image(endpoint, &bytes, mime, None, &request.prompt, None)?;
        let saved = blora_imagine::write_images(
            backend.policy().workspace(),
            session_id,
            &[blora_imagine::DecodedImage {
                mime: file.mime,
                bytes: file.bytes,
            }],
        )?;
        return Ok(blora_imagine::format_saved(&saved));
    }
    let endpoint = services.image.as_ref().ok_or_else(|| {
        BloraError::Other("image generation is not configured for this agent".to_owned())
    })?;
    let images = blora_imagine::fetch_images(endpoint, &request)?;
    let saved = blora_imagine::write_images(backend.policy().workspace(), session_id, &images)?;
    Ok(blora_imagine::format_saved(&saved))
}

pub(super) fn media_tool_outcome(
    backend: &LocalBackend,
    session_id: &str,
    name: &str,
    arguments: &Value,
    services: &ToolServices,
) -> Result<ToolOutcome> {
    backend
        .policy()
        .require(backend.policy().media_generate(), name)?;
    let endpoint = services.media.as_ref().ok_or_else(|| {
        BloraError::Other("media endpoint is not configured for this agent".to_owned())
    })?;
    match name {
        "vision_analyze" => {
            let (bytes, mime) = media_image(backend, arguments)?;
            let prompt = required_str(arguments, "prompt")?;
            let text = blora_imagine::vision_analyze(endpoint, &bytes, &mime, prompt)?;
            Ok(ToolOutcome::text(text))
        }
        "edit_image" => {
            let (bytes, mime) = media_image(backend, arguments)?;
            let prompt = required_str(arguments, "prompt")?;
            let mask = optional_str(arguments, "mask_path")
                .map(|path| {
                    let resolved = backend.policy().resolve(path)?;
                    let mime = image_mime_for(&resolved).unwrap_or("image/png");
                    Ok::<_, BloraError>((backend.read_media_bytes(path)?, mime.to_owned()))
                })
                .transpose()?;
            let mask_ref = mask
                .as_ref()
                .map(|(bytes, mime)| (bytes.as_slice(), mime.as_str()));
            let file = blora_imagine::edit_image(
                endpoint,
                &bytes,
                &mime,
                mask_ref,
                prompt,
                optional_str(arguments, "size"),
            )?;
            let reference = AttachmentStore::new(backend.policy().workspace()).save_bytes(
                session_id,
                "image",
                &file.mime,
                Some(&format!("edited.{}", file.extension)),
                &file.bytes,
            )?;
            Ok(ToolOutcome::from_parts(vec![
                ContentPart::text(format!("edited image {} bytes", reference.bytes)),
                ContentPart::Image {
                    media_type: file.mime,
                    data: ImageData::Path {
                        path: reference.path,
                        sha256: Some(reference.sha256),
                        bytes: Some(reference.bytes),
                    },
                    detail: None,
                    alt: Some("edited image".to_owned()),
                },
            ]))
        }
        "generate_video" => {
            let prompt = required_str(arguments, "prompt")?;
            let image = optional_str(arguments, "image_path")
                .map(|path| backend.read_media_bytes(path))
                .transpose()?;
            let output = blora_imagine::generate_video(
                endpoint,
                prompt,
                image.as_deref(),
                arguments
                    .get("duration_seconds")
                    .and_then(Value::as_u64)
                    .map(|value| value as u32),
                optional_str(arguments, "aspect_ratio"),
            )?;
            match output {
                blora_imagine::VideoOutput::Job(id) => {
                    Ok(ToolOutcome::text(format!("video job started: {id}")))
                }
                blora_imagine::VideoOutput::File(file) => {
                    let reference = AttachmentStore::new(backend.policy().workspace()).save_bytes(
                        session_id,
                        "video",
                        &file.mime,
                        Some(&format!("video.{}", file.extension)),
                        &file.bytes,
                    )?;
                    Ok(ToolOutcome::from_parts(vec![
                        ContentPart::text(format!("video saved to {}", reference.path)),
                        ContentPart::File {
                            media_type: file.mime,
                            name: format!("video.{}", file.extension),
                            data: ImageData::Path {
                                path: reference.path,
                                sha256: Some(reference.sha256),
                                bytes: Some(reference.bytes),
                            },
                        },
                    ]))
                }
            }
        }
        "text_to_speech" => {
            let text = required_str(arguments, "text")?;
            let file = blora_imagine::text_to_speech(
                endpoint,
                text,
                optional_str(arguments, "voice"),
                optional_str(arguments, "format"),
            )?;
            let reference = AttachmentStore::new(backend.policy().workspace()).save_bytes(
                session_id,
                "audio",
                &file.mime,
                Some(&format!("speech.{}", file.extension)),
                &file.bytes,
            )?;
            Ok(ToolOutcome::from_parts(vec![
                ContentPart::text(format!("audio saved to {}", reference.path)),
                ContentPart::File {
                    media_type: file.mime,
                    name: format!("speech.{}", file.extension),
                    data: ImageData::Path {
                        path: reference.path,
                        sha256: Some(reference.sha256),
                        bytes: Some(reference.bytes),
                    },
                },
            ]))
        }
        other => Err(BloraError::Other(format!("unknown media tool: {other}"))),
    }
}

fn media_image(backend: &LocalBackend, arguments: &Value) -> Result<(Vec<u8>, String)> {
    if let Some(path) = optional_str(arguments, "path") {
        let resolved = backend.policy().resolve(path)?;
        let mime = image_mime_for(&resolved).unwrap_or("image/png");
        return Ok((backend.read_media_bytes(path)?, mime.to_owned()));
    }
    if let Some(data) = optional_str(arguments, "image") {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data.trim())
            .map_err(|err| BloraError::Other(format!("invalid base64 image: {err}")))?;
        return Ok((bytes, "image/png".to_owned()));
    }
    Err(BloraError::Other(
        "media action needs path or image".to_owned(),
    ))
}

pub(super) fn media_outcome(
    backend: &LocalBackend,
    session_id: &str,
    path: &str,
    detail: Option<ImageDetail>,
) -> Result<ToolOutcome> {
    let resolved = backend.policy().resolve(path)?;
    let mime = image_mime_for(&resolved)
        .ok_or_else(|| BloraError::Other(format!("not a supported image: {path}")))?;
    let bytes = backend.read_media_bytes(path)?;
    let name = resolved.file_name().and_then(|value| value.to_str());
    let reference = AttachmentStore::new(backend.policy().workspace())
        .save_bytes(session_id, "image", mime, name, &bytes)?;
    let label = match (reference.width, reference.height) {
        (Some(width), Some(height)) => format!("image {path} ({mime}, {width}x{height})"),
        _ => format!("image {path} ({mime})"),
    };
    Ok(ToolOutcome::from_parts(vec![
        ContentPart::text(label),
        ContentPart::Image {
            media_type: mime.to_owned(),
            data: ImageData::Path {
                path: reference.path,
                sha256: Some(reference.sha256),
                bytes: Some(reference.bytes),
            },
            detail,
            alt: Some(path.to_owned()),
        },
    ]))
}
