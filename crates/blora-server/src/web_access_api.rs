// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Private, workspace-scoped web permissions. No credentials or workspace paths on the wire.

use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Scope {
    session: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Decision {
    Inherit,
    Deny,
    Ask,
    Allow,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Backend {
    Auto,
    Searxng,
    Tavily,
    Exa,
    Brave,
    Hosted,
    Anthropic,
    Responses,
    Duckduckgo,
    Ddgs,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Update {
    version: u64,
    search: Decision,
    fetch: Decision,
    background: bool,
    backend: Backend,
    fallback: bool,
}

fn authorize(
    state: &AppState,
    headers: &HttpHeaderMap,
    scope: Scope,
) -> Result<SessionId, ApiError> {
    let id = SessionId::parse(&scope.session)?;
    ensure_session(state, headers, &id)?;
    // ensure_session permits anonymous local reads. For preferences an owner
    // must match exactly, including when no Passport cookie was presented.
    let caller = current_user(state, headers)?.map(|user| user.id);
    if state.runtime.session_user_id(&id)? != caller
        || state.runtime.session_parent(&id)?.is_some()
        || state
            .runtime
            .session_id_as_agent(&id)?
            .is_some_and(|agent| agent.depth > 0)
    {
        return Err(ApiError::forbidden());
    }
    Ok(id)
}

pub(super) async fn read(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Query(scope): Query<Scope>,
) -> Result<Json<Value>, ApiError> {
    let id = authorize(&state, &headers, scope)?;
    state
        .runtime
        .web_access_status(&id)
        .map(Json)
        .map_err(|_| ApiError::unavailable("cannot read web access settings"))
}

pub(super) async fn update(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Query(scope): Query<Scope>,
    Json(body): Json<Update>,
) -> Result<Json<Value>, ApiError> {
    let id = authorize(&state, &headers, scope)?;
    // Runtime performs the atomic compare-and-set. Never retry stale writes.
    match state.runtime.set_web_access(&id, &json!(body)) {
        Ok(status) => Ok(Json(status)),
        Err(blora_types::BloraError::Storage(message))
            if message == "web access version conflict" =>
        {
            Err(ApiError::conflict(
                "web access settings changed; refresh before saving",
            ))
        }
        Err(_) => Err(ApiError("cannot save web access settings".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_requires_complete_versioned_allowlist() {
        let valid = json!({"version":0,"search":"deny","fetch":"ask","background":false,"backend":"searxng","fallback":false});
        let parsed: Update = serde_json::from_value(valid.clone()).unwrap();
        assert_eq!(json!(parsed), valid);
        for key in valid.as_object().unwrap().keys() {
            let mut missing = valid.clone();
            missing.as_object_mut().unwrap().remove(key);
            assert!(serde_json::from_value::<Update>(missing).is_err());
        }
        for (key, value) in [
            ("workspace", json!("/")),
            ("owner", json!("other")),
            ("search", json!(true)),
            ("backend", json!("url")),
            ("version", json!(-1)),
        ] {
            let mut invalid = valid.clone();
            invalid[key] = value;
            assert!(serde_json::from_value::<Update>(invalid).is_err());
        }
    }
}
