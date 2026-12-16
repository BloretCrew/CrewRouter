// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Confirmed session-scoped workspace and plugin actions.

use super::*;

#[derive(Deserialize)]
pub(super) struct ActionBody {
    action: String,
    name: Option<String>,
    #[serde(default)]
    confirmed: bool,
}

pub(super) async fn actions(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<ActionBody>,
) -> Result<Json<Value>, ApiError> {
    let (id, path) = session(&state, &headers, &id)?;
    if !body.confirmed {
        return Err(ApiError("confirmed: true is required".to_owned()));
    }
    if !matches!(
        body.action.as_str(),
        "distill" | "uninstall" | "init" | "users"
    ) {
        return Err(ApiError("unknown action".to_owned()));
    }
    if body.action != "users" {
        idle(&state, &id)?;
    }
    if state.require_auth && body.action != "distill" {
        return Err(ApiError::forbidden());
    }
    blocking(move || match body.action.as_str() {
        "distill" => {
            let target = validate_write_target(&path, ".blora/memory.md")?;
            if target.exists() && !target.is_file() {
                return Err(ApiError::forbidden());
            }
            let stored = state.runtime.distill_memories(&id)?;
            if !target.is_file() {
                return Err(ApiError("memory file was not written".to_owned()));
            }
            Ok(Json(json!({"action":"distill", "stored":stored, "path":target})))
        }
        "uninstall" => {
            let name = body
                .name
                .filter(|name| {
                    !name.is_empty()
                        && name.len() <= 100
                        && name
                            .bytes()
                            .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-' || ch == b'_')
                })
                .ok_or_else(|| ApiError("invalid plugin name".to_owned()))?;
            validate_write_target(&path, &format!(".blora/plugins/{name}.json"))?;
            blora_runtime::uninstall_plugin(&path, &name)?;
            Ok(Json(
                json!({"action":"uninstall", "name":name, "uninstalled":true}),
            ))
        }
        "init" => {
            let target = validate_write_target(&path, ".blora/rules.md")?;
            std::fs::create_dir_all(target.parent().ok_or_else(ApiError::forbidden)?)
                .map_err(|_| ApiError("cannot create .blora".to_owned()))?;
            use std::io::Write;
            let created = match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&target)
            {
                Ok(mut file) => {
                    file.write_all(
                        b"# Blora rules\n\nStay inside this workspace. Prefer tests before claiming a fix.\n",
                    )
                    .map_err(|_| ApiError("cannot write rules".to_owned()))?;
                    true
                }
                Err(err)
                    if err.kind() == std::io::ErrorKind::AlreadyExists && target.is_file() =>
                {
                    false
                }
                Err(_) => return Err(ApiError("cannot write rules".to_owned())),
            };
            Ok(Json(json!({"action":"init", "path":target, "created":created})))
        }
        "users" => Ok(Json(json!({"action":"users", "users":state.runtime.list_users()?.into_iter().map(|user| json!({"id":user.id, "name":user.name, "created_at":user.created_at})).collect::<Vec<_>>()}))),
        _ => Err(ApiError("unknown action".to_owned())),
    })
    .await
}

pub(super) async fn tool_details(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let (id, _) = session(&state, &headers, &id)?;
    let tools = state
        .runtime
        .show_session(&id)?
        .transcript
        .into_iter()
        .filter(|item| matches!(item, TranscriptItem::Tool { .. }))
        .collect::<Vec<_>>();
    Ok(Json(json!({"session_id":id, "tools":tools})))
}
