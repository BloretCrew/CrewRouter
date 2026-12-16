// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! CrewRouter connection and key-management workbench endpoints.

use super::*;

pub(super) async fn connection(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
) -> Result<Json<Value>, ApiError> {
    current_user(&state, &headers)?;
    if state.require_auth {
        return Err(ApiError::forbidden());
    }
    let connection = blora_crewrouter::load_connection()
        .map_err(|_| ApiError("CrewRouter 配置读取失败".into()))?;
    Ok(Json(
        json!({"connected": connection.is_some(), "base_url": connection.as_ref().map(|c| &c.base_url), "has_api_key": connection.as_ref().is_some_and(|c| !c.api_key.is_empty()), "key_id": connection.and_then(|c| c.key_id)}),
    ))
}

#[derive(Deserialize)]
pub(super) struct ConnectionBody {
    base_url: String,
    api_key: String,
    #[serde(default)]
    key_id: Option<String>,
}

pub(super) async fn save_connection(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Json(body): Json<ConnectionBody>,
) -> Result<Json<Value>, ApiError> {
    current_user(&state, &headers)?;
    if body.api_key.trim().is_empty() {
        let saved = blora_crewrouter::load_connection()
            .map_err(|_| ApiError("CrewRouter 配置读取失败".into()))?
            .ok_or_else(|| ApiError("首次连接必须提供 API Key".into()))?;
        if saved.base_url != body.base_url.trim().trim_end_matches('/') {
            return Err(ApiError("更换实例地址时必须重新提供 API Key".into()));
        }
        let client = blora_crewrouter::Client::new(saved.clone());
        return blocking(move || {
            client
                .validate_instance()
                .map_err(|error| ApiError(error.to_string()))?;
            Ok(Json(json!({"connected": true, "base_url": saved.base_url, "has_api_key": true, "key_id": saved.key_id})))
        })
        .await;
    }
    let mut connection = blora_crewrouter::Connection::new(&body.base_url, &body.api_key)
        .map_err(|_| ApiError("CrewRouter 地址或 API Key 无效".into()))?;
    let previous = blora_crewrouter::load_connection()
        .map_err(|_| ApiError("CrewRouter 配置读取失败".into()))?;
    connection.key_id = body.key_id.or_else(|| {
        previous
            .filter(|saved| {
                saved.base_url == connection.base_url && saved.api_key == connection.api_key
            })
            .and_then(|saved| saved.key_id)
    });
    let client = blora_crewrouter::Client::new(connection.clone());
    blocking(move || {
        client
            .validate_instance()
            .map_err(|error| ApiError(error.to_string()))?;
        client
            .list_models()
            .map_err(|error| ApiError(error.to_string()))?;
        let keys = client.list_keys().map_err(|error| {
            ApiError(format!(
                "连接验证需要读取本人 Key（keys.read 和 keys.secret）：{error}"
            ))
        })?;
        let key = keys
            .iter()
            .find(|key| key.is_owner && key.key_value.as_deref() == Some(connection.api_key.as_str()))
            .ok_or_else(|| ApiError("无法将所提供的 API Key 安全关联到本人 Key；请授予 keys.secret 并使用本人 Key 连接".into()))?;
        connection.key_id = Some(key.id.clone());
        blora_crewrouter::save_connection(&connection)
            .map_err(|_| ApiError("无法安全保存 CrewRouter 配置".into()))?;
        Ok(Json(json!({"connected": true, "base_url": connection.base_url, "has_api_key": true, "key_id": connection.key_id})))
    })
    .await
}

pub(super) async fn delete_connection(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
) -> Result<Json<Value>, ApiError> {
    current_user(&state, &headers)?;
    blocking(|| {
        blora_crewrouter::remove_connection()
            .map_err(|_| ApiError("无法删除 CrewRouter 配置".into()))?;
        Ok(Json(json!({"connected": false})))
    })
    .await
}

async fn client(
    state: &AppState,
    headers: &HttpHeaderMap,
) -> Result<blora_crewrouter::Client, ApiError> {
    current_user(state, headers)?;
    let connection = blora_crewrouter::load_connection()
        .map_err(|_| ApiError("CrewRouter 配置读取失败".into()))?
        .ok_or_else(|| ApiError("尚未连接 CrewRouter".into()))?;
    Ok(blora_crewrouter::Client::new(connection))
}

pub(super) async fn instance(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
) -> Result<Json<Value>, ApiError> {
    let client = client(&state, &headers).await?;
    blocking(move || {
        client
            .validate_instance()
            .map(Json)
            .map_err(|error| ApiError(error.to_string()))
    })
    .await
}

pub(super) async fn models(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Query(query): Query<std::collections::HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let client = client(&state, &headers).await?;
    let query_text = query.get("q").cloned().unwrap_or_default();
    let page = query
        .get("page")
        .and_then(|value| value.parse().ok())
        .unwrap_or(1);
    let result = blocking(move || {
        client
            .model_library_page(&query_text, page, 50)
            .map_err(|error| ApiError(error.to_string()))
    })
    .await?;
    Ok(Json(
        json!({"models": result.models, "page": result.page, "has_more": result.has_more}),
    ))
}

pub(super) async fn keys(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
) -> Result<Json<Value>, ApiError> {
    let client = client(&state, &headers).await?;
    let keys = blocking(move || {
        client
            .list_keys()
            .map_err(|error| ApiError(error.to_string()))
    })
    .await?;
    Ok(Json(
        json!({"keys": keys.into_iter().map(|key| json!({"id": key.id, "name": key.name, "is_owner": key.is_owner, "is_co_key": key.is_co_key, "model_ids": key.model_ids, "current_model_id": key.current_model_id, "model_queue": key.model_queue, "harness_models": key.harness_models})).collect::<Vec<_>>()}),
    ))
}

#[derive(Deserialize)]
pub(super) struct QueueBody {
    models: Vec<String>,
}

pub(super) async fn set_key_harness_model(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<HarnessBody>,
) -> Result<Json<Value>, ApiError> {
    let _owner = current_user(&state, &headers)?;
    let client = client(&state, &headers).await?;
    if body.harness != "deepseek_harness" || body.model_id.trim().is_empty() {
        return Err(ApiError(
            "仅接受有效的 deepseek_harness 专属模型绑定".into(),
        ));
    }
    let client_for_check = client.clone();
    let api_key = client.connection().api_key.clone();
    let id_for_check = id.clone();
    let key = blocking(move || {
        client_for_check
            .list_keys()
            .map_err(|error| ApiError(error.to_string()))?
            .into_iter()
            .find(|key| key.id == id_for_check && key.is_owner)
            .ok_or_else(ApiError::forbidden)
    })
    .await?;
    let harness_binding =
        key.key_value.is_none() && client.connection().key_id.as_deref() == Some(id.as_str());
    if key.key_value.as_deref() != Some(api_key.as_str()) && !harness_binding {
        return Err(ApiError::forbidden());
    }
    let key_id = id.clone();
    let model_id = body.model_id.clone();
    let harness = body.harness.clone();
    blocking(move || {
        client
            .set_harness_model(&key_id, &harness, Some(&model_id))
            .map_err(|error| ApiError(error.to_string()))
    })
    .await?;
    Ok(Json(
        json!({"updated":true,"harness":body.harness,"model_id":body.model_id}),
    ))
}

#[derive(Deserialize)]
pub(super) struct HarnessBody {
    harness: String,
    model_id: String,
}

pub(super) async fn set_key_models(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<QueueBody>,
) -> Result<Json<Value>, ApiError> {
    let _owner = current_user(&state, &headers)?;
    let client = client(&state, &headers).await?;
    if body.models.is_empty()
        || body.models.len() > 10
        || body.models.iter().any(|model| model.trim().is_empty())
    {
        return Err(ApiError("模型队列需包含 1–10 个有效模型 ID".into()));
    }
    let models = body.models;
    let response_models = models.clone();
    blocking(move || {
        client
            .set_key_models(&id, &models)
            .map_err(|error| ApiError(error.to_string()))
    })
    .await?;
    Ok(Json(
        json!({"updated": true, "model_queue": response_models}),
    ))
}

#[derive(Deserialize)]
pub(super) struct OAuthDeviceBody {
    base_url: String,
}

/// Start the CrewRouter device-code login from the Web connection center.
pub(super) async fn oauth_device(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Json(body): Json<OAuthDeviceBody>,
) -> Result<Json<Value>, ApiError> {
    current_user(&state, &headers)?;
    if state.require_auth {
        return Err(ApiError::forbidden());
    }
    blocking(move || {
        let device = blora_crewrouter::request_device_code_with_scope(
            &body.base_url,
            blora_crewrouter::scope_for(true),
        )
        .map_err(|error| ApiError(format!("申请 CrewRouter 设备码失败：{error}")))?;
        let value = serde_json::to_value(device).map_err(|error| ApiError(error.to_string()))?;
        Ok(Json(value))
    })
    .await
}

#[derive(Deserialize)]
pub(super) struct OAuthPollBody {
    base_url: String,
    device: blora_crewrouter::DeviceCode,
}

/// Poll the device code once. On approval this also saves the model
/// connection, enrolls a connector, and hands it to the daemon.
pub(super) async fn oauth_poll(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Json(body): Json<OAuthPollBody>,
) -> Result<Json<Value>, ApiError> {
    current_user(&state, &headers)?;
    if state.require_auth {
        return Err(ApiError::forbidden());
    }
    let connector = state.connector.clone();
    blocking(move || {
        match blora_crewrouter::poll_device_code(&body.base_url, &body.device)
            .map_err(|error| ApiError(format!("轮询 CrewRouter 设备码失败：{error}")))?
        {
            blora_crewrouter::DevicePoll::Pending => Ok(Json(json!({"status": "pending"}))),
            blora_crewrouter::DevicePoll::SlowDown => Ok(Json(json!({"status": "slow_down"}))),
            blora_crewrouter::DevicePoll::Authorized(credential) => {
                let connection = blora_crewrouter::Connection {
                    base_url: body.base_url.clone(),
                    api_key: String::new(),
                    key_id: None,
                    oauth: Some(credential.clone()),
                };
                blora_crewrouter::save_connection(&connection)
                    .map_err(|error| ApiError(format!("保存 CrewRouter 登录失败：{error}")))?;
                let mut connector_state = None;
                let mut connector_error = None;
                if credential
                    .scope
                    .split_whitespace()
                    .any(|scope| scope == "connector:manage")
                {
                    let hostname = std::env::var("HOSTNAME")
                        .or_else(|_| std::env::var("COMPUTERNAME"))
                        .unwrap_or_else(|_| "blora-workstation".to_owned());
                    let previous = connector.snapshot().connector_id;
                    match blora_crewrouter::enroll_connector(
                        &body.base_url,
                        &credential.access_token,
                        &hostname,
                        std::env::consts::OS,
                        env!("CARGO_PKG_VERSION"),
                        previous.as_deref(),
                    ) {
                        Ok(enrollment) => {
                            match connector.import_credentials(
                                &body.base_url,
                                &enrollment.connector_id,
                                &enrollment.token,
                                Some(&enrollment.ws_url),
                                Some(&hostname),
                            ) {
                                Ok(()) => {
                                    connector_state = Some(connector.snapshot().state.to_owned())
                                }
                                Err(error) => connector_error = Some(error),
                            }
                        }
                        Err(error) => connector_error = Some(error.to_string()),
                    }
                }
                Ok(Json(json!({
                    "status": "authorized",
                    "base_url": connection.base_url,
                    "key_id": credential.api_key_id,
                    "connector": connector_state,
                    "connector_error": connector_error,
                })))
            }
        }
    })
    .await
}
