// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::super::session_controls::{SessionEditError, session_edit_guard};
use super::*;
use blora_types::HarnessKind;
use serde::Deserialize;
use serde_json::{Value, json};

pub(super) async fn harnesses(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
) -> Result<Json<Value>, ApiError> {
    current_user(&state, &headers)?;
    Ok(Json(
        json!({"harnesses": HarnessKind::all().iter().map(|kind| json!({
        "id": kind.as_str(), "name": kind.display_name(),
        "installed": *kind == HarnessKind::Blora || blora_harness::detect(*kind).is_some(),
        "native": *kind == HarnessKind::Blora,
        "provider_selection": *kind == HarnessKind::Blora,
        "imagine": *kind == HarnessKind::Blora,
        "permissions": match kind {
            HarnessKind::Blora => vec!["default", "acceptEdits", "auto", "plan", "bypassPermissions"],
            HarnessKind::Codex => vec!["plan", "default", "bypassPermissions"],
            HarnessKind::ClaudeCode | HarnessKind::GrokBuild | HarnessKind::QwenCode => vec!["default", "acceptEdits", "bypassPermissions"],
            HarnessKind::OpenCode => vec!["default", "bypassPermissions"],
            _ => vec!["bypassPermissions"],
        },
        "authentication": if *kind == HarnessKind::Blora { "blora" } else { "external-cli" }
    })).collect::<Vec<_>>()}),
    ))
}

#[derive(Deserialize)]
pub(super) struct HarnessBody {
    harness: HarnessKind,
    expected_sequence: Option<u64>,
}

pub(super) async fn set_harness(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<HarnessBody>,
) -> Result<Json<SessionJson>, SessionEditError> {
    let (id, _) = session(&state, &headers, &id)?;
    let guard = session_edit_guard(&state, &id, body.expected_sequence)?;
    idle(&state, &id)?;
    state.runtime.set_session_harness(&id, body.harness)?;
    drop(guard);
    Ok(Json(to_json(&state, &id)?))
}

#[derive(Deserialize)]
pub(super) struct RoutingBody {
    provider: String,
    #[serde(default)]
    model: String,
    expected_sequence: Option<u64>,
}

pub(super) async fn set_routing(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<RoutingBody>,
) -> Result<Json<SessionJson>, SessionEditError> {
    let (id, _) = session(&state, &headers, &id)?;
    let guard = session_edit_guard(&state, &id, body.expected_sequence)?;
    idle(&state, &id)?;
    if state.runtime.show_session(&id)?.harness != HarnessKind::Blora {
        return Err(ApiError("external CLI owns model configuration".to_owned()).into());
    }
    state
        .runtime
        .set_session_routing(&id, body.provider, body.model)?;
    drop(guard);
    Ok(Json(to_json(&state, &id)?))
}
