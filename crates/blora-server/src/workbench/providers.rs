use super::*;
use blora_catalog::SavedProvider;

fn provider_json(provider: &SavedProvider) -> Value {
    json!({"id": provider.id, "name": provider.name, "base_url": provider.base_url,
        "format": provider.format, "models": provider.models, "has_api_key": !provider.api_key.is_empty()})
}

pub(super) async fn providers(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
) -> Result<Json<Value>, ApiError> {
    let user = current_user(&state, &headers)?;
    let mut list = vec![
        json!({"id": "blora", "name": "Bloret PassPort", "available": user.is_some(),
        "models": [{"id": blora_model::PASSPORT_MODEL_NAME, "name": blora_model::PASSPORT_MODEL_NAME}]}),
    ];
    list.extend(blora_catalog::load_saved().iter().map(provider_json));
    Ok(Json(json!({"providers": list})))
}

pub(super) async fn catalog(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
) -> Result<Json<Value>, ApiError> {
    current_user(&state, &headers)?;
    blocking(|| Ok(Json(json!({"providers": blora_catalog::fetch_catalog()?})))).await
}

pub(super) async fn models(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(provider): Path<String>,
) -> Result<Json<Value>, ApiError> {
    current_user(&state, &headers)?;
    if provider == "blora" {
        return Ok(Json(
            json!({"models": [{"id": blora_model::PASSPORT_MODEL_NAME, "name": blora_model::PASSPORT_MODEL_NAME}]}),
        ));
    }
    let models = if let Some(saved) = blora_catalog::find_saved(&provider) {
        saved.models
    } else {
        blocking(move || {
            Ok(blora_catalog::fetch_catalog()?
                .into_iter()
                .find(|entry| entry.id == provider)
                .ok_or_else(|| ApiError("unknown provider".to_owned()))?
                .models)
        })
        .await?
    };
    Ok(Json(json!({"models": models})))
}

pub(super) async fn save_provider(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Json(body): Json<SavedProvider>,
) -> Result<Json<Value>, ApiError> {
    current_user(&state, &headers)?;
    if state.require_auth {
        return Err(ApiError::forbidden());
    }
    if body.id.is_empty()
        || body.id == "blora"
        || body.id.len() > 100
        || !body.id.bytes().all(|character| {
            character.is_ascii_alphanumeric() || character == b'-' || character == b'_'
        })
        || body.name.trim().is_empty()
        || body.api_key.trim().is_empty()
        || body.api_key.len() > 16384
        || body.base_url.contains(['@', '?', '#', '\\'])
        || !body.base_url.starts_with("https://")
    {
        return Err(ApiError(
            "invalid provider; HTTPS URL without credentials/query required".to_owned(),
        ));
    }
    blocking(move || {
        let result = provider_json(&body);
        blora_catalog::save_provider(body).map_err(|error| ApiError(error.to_string()))?;
        Ok(Json(json!({"provider": result})))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_response_never_serializes_key() {
        let provider = SavedProvider {
            id: "test".into(),
            name: "Test".into(),
            api_key: "secret-sentinel".into(),
            base_url: "https://example.com/v1".into(),
            format: blora_catalog::MessageFormat::Openai,
            models: vec![blora_catalog::CatalogModel {
                id: "test".into(),
                name: "Test".into(),
                context: None,
            }],
        };
        let output = provider_json(&provider).to_string();
        assert!(!output.contains("secret-sentinel"));
        assert!(provider_json(&provider).get("api_key").is_none());
    }
}
