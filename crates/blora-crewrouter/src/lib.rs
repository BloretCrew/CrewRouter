// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Minimal CrewRouter HTTP client based on the documented API contract.

use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

use blora_types::{BloraError, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

mod device_oauth;
pub use device_oauth::{
    ConnectorEnrollment, DEFAULT_SCOPE, DeviceCode, PollResult as DevicePoll, enroll_connector,
    poll_device_code, poll_until_authorized, refresh_oauth, request_device_code,
    request_device_code_with_scope, scope_for,
};
mod oauth_refresh;
use oauth_refresh::{DEFAULT_REFRESH_SKEW_SECS, ensure_fresh_at};
pub use oauth_refresh::{
    ensure_fresh, ensure_fresh_until, refresh_connection_if_stale, refresh_connection_if_stale_at,
};

const MAX_BODY: usize = 2 * 1024 * 1024;

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Connection {
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub key_id: Option<String>,
    #[serde(default)]
    pub oauth: Option<OAuthCredential>,
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OAuthCredential {
    pub client_id: String,
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    pub expires_at: Option<i64>,
    pub scope: String,
    #[serde(default)]
    pub api_key_id: Option<String>,
}
impl std::fmt::Debug for OAuthCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OAuthCredential")
            .field("client_id", &self.client_id)
            .field("access_token", &"[REDACTED]")
            .field(
                "refresh_token",
                &self.refresh_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("expires_at", &self.expires_at)
            .field("scope", &self.scope)
            .finish()
    }
}
impl std::fmt::Debug for Connection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Connection")
            .field("base_url", &self.base_url)
            .field("api_key", &"[REDACTED]")
            .field("key_id", &self.key_id)
            .field("oauth", &self.oauth)
            .finish()
    }
}
impl Connection {
    pub fn new(base_url: &str, api_key: &str) -> Result<Self> {
        let base_url = normalize_base_url(base_url)?;
        let api_key = api_key.trim();
        if api_key.is_empty() || api_key.len() > 16_384 || api_key.chars().any(char::is_control) {
            return Err(BloraError::Other("CrewRouter API Key 无效".into()));
        }
        Ok(Self {
            base_url,
            api_key: api_key.to_owned(),
            key_id: None,
            oauth: None,
        })
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct CrewModel {
    #[serde(alias = "id", alias = "model_id")]
    pub model_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub alias: String,
    #[serde(default)]
    pub provider_id: String,
    #[serde(default)]
    pub provider_name: String,
    #[serde(default)]
    pub team_id: String,
    #[serde(default)]
    pub team_name: String,
    #[serde(default)]
    pub series: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, alias = "input_price_per_1k_tokens")]
    pub input_price: Option<f64>,
    #[serde(default, alias = "output_price_per_1k_tokens")]
    pub output_price: Option<f64>,
    #[serde(default)]
    pub test_ok: Option<bool>,
    #[serde(default, alias = "test_latency_ms")]
    pub test_latency_ms: Option<i64>,
    #[serde(default)]
    pub test_tokens_per_second: Option<f64>,
    #[serde(default)]
    pub is_hidden: bool,
    #[serde(default)]
    pub is_starred: bool,
    #[serde(default)]
    pub provider_enabled: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ModelPage {
    pub models: Vec<CrewModel>,
    pub page: usize,
    pub has_more: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ModelLibrary {
    pub teams: Vec<CrewTeam>,
    pub starred_models: Vec<CrewModel>,
    pub total_models: usize,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct CrewTeam {
    pub id: String,
    pub name: String,
    pub description: String,
    pub is_personal: bool,
    pub is_default: bool,
    pub providers: Vec<CrewProvider>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct CrewProvider {
    pub id: String,
    pub name: String,
    pub notes: String,
    pub enabled: bool,
    pub hidden: bool,
    pub model_count: usize,
    pub visible_model_count: usize,
    pub tags: Vec<String>,
    pub models: Vec<CrewModel>,
    pub models_loaded: bool,
}
impl ModelLibrary {
    pub fn flatten(&self) -> Vec<CrewModel> {
        let mut output = Vec::new();
        for team in &self.teams {
            for provider in &team.providers {
                output.extend(provider.models.iter().cloned());
            }
        }
        output.sort_by(|a, b| {
            a.provider_name
                .to_lowercase()
                .cmp(&b.provider_name.to_lowercase())
                .then_with(|| a.team_name.to_lowercase().cmp(&b.team_name.to_lowercase()))
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        output
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ApiKeyInfo {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing)]
    pub key_value: Option<String>,
    #[serde(default)]
    pub current_model_id: Option<String>,
    #[serde(default)]
    pub model_ids: Vec<String>,
    #[serde(default)]
    pub model_queue: Vec<Value>,
    #[serde(default)]
    pub is_owner: bool,
    #[serde(default)]
    pub is_co_key: bool,
    #[serde(default)]
    pub harness_models: Vec<Value>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct CrewError {
    pub status: u16,
    pub code: Option<String>,
    pub message: String,
}
impl std::fmt::Display for CrewError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "CrewRouter HTTP {}", self.status)?;
        if let Some(code) = &self.code {
            write!(f, " ({code})")?;
        }
        write!(f, ": {}", self.message)
    }
}
impl std::error::Error for CrewError {}
#[derive(Clone)]
pub struct Client {
    connection: Connection,
    agent: ureq::Agent,
    /// Credential file used for OAuth refresh; defaults to the standard config
    /// path when `None`. Embedders and tests may point this elsewhere.
    config_path: Option<PathBuf>,
}
impl Client {
    #[must_use]
    pub fn new(connection: Connection) -> Self {
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(3))
            .timeout_read(Duration::from_secs(5))
            .timeout_write(Duration::from_secs(3))
            .build();
        Self {
            connection,
            agent,
            config_path: None,
        }
    }
    /// Construct a client whose OAuth refresh reads and writes `config_path`
    /// instead of the default credential file.
    #[must_use]
    pub fn with_config_path(connection: Connection, config_path: impl Into<PathBuf>) -> Self {
        let mut client = Self::new(connection);
        client.config_path = Some(config_path.into());
        client
    }
    /// Refresh an expiring OAuth access token before a management request.
    /// Model calls already do this through `CrewRouterProvider`; the catalog,
    /// routing and key management endpoints need it too or they start returning
    /// 401 once the 15-minute access token expires.
    fn prepared_connection(&self) -> std::result::Result<Connection, CrewError> {
        if self.connection.oauth.is_none() {
            return Ok(self.connection.clone());
        }
        let result = match self.config_path.as_deref() {
            Some(path) => ensure_fresh_at(path, &self.connection, DEFAULT_REFRESH_SKEW_SECS),
            None => ensure_fresh(&self.connection, DEFAULT_REFRESH_SKEW_SECS),
        };
        result.map_err(|error| CrewError {
            status: 0,
            code: Some("login_expired".to_owned()),
            message: error.to_string(),
        })
    }
    pub fn set_oauth_credential(&mut self, credential: OAuthCredential) {
        self.connection.oauth = Some(credential);
        self.connection.api_key.clear();
    }
    pub fn validate_instance(&self) -> std::result::Result<Value, CrewError> {
        self.get("/api/instance", false)
    }
    pub fn list_models(&self) -> std::result::Result<Vec<CrewModel>, CrewError> {
        Ok(self.model_library_tree()?.flatten())
    }
    pub fn model_library(&self) -> std::result::Result<Vec<CrewModel>, CrewError> {
        Ok(self.model_library_tree()?.flatten())
    }
    pub fn model_library_tree(&self) -> std::result::Result<ModelLibrary, CrewError> {
        let value = self.get("/api/user/model-library", true)?;
        let mut teams = Vec::new();
        for team in value
            .get("teams")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let mut providers = Vec::new();
            for provider in team
                .get("providers")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                providers.push(CrewProvider {
                    id: scalar_string(
                        provider
                            .get("provider_id")
                            .or_else(|| provider.get("id"))
                            .unwrap_or(&Value::Null),
                    )
                    .unwrap_or_default(),
                    name: provider
                        .get("provider_name")
                        .or_else(|| provider.get("name"))
                        .and_then(Value::as_str)
                        .unwrap_or("供应商")
                        .to_owned(),
                    notes: provider
                        .get("provider_notes")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned(),
                    enabled: provider
                        .get("provider_enabled")
                        .and_then(Value::as_bool)
                        .unwrap_or(true),
                    hidden: provider
                        .get("is_hidden")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    model_count: provider
                        .get("model_count")
                        .and_then(Value::as_u64)
                        .unwrap_or(0) as usize,
                    visible_model_count: provider
                        .get("visible_model_count")
                        .and_then(Value::as_u64)
                        .unwrap_or(0) as usize,
                    tags: provider
                        .get("tags")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(|tag| {
                            tag.get("name")
                                .or_else(|| tag.get("id"))
                                .and_then(Value::as_str)
                                .map(str::to_owned)
                        })
                        .collect(),
                    models: Vec::new(),
                    models_loaded: false,
                });
            }
            teams.push(CrewTeam {
                id: scalar_string(
                    team.get("team_id")
                        .or_else(|| team.get("id"))
                        .unwrap_or(&Value::Null),
                )
                .unwrap_or_default(),
                name: team
                    .get("team_name")
                    .or_else(|| team.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("Team")
                    .to_owned(),
                description: team
                    .get("team_description")
                    .or_else(|| team.get("description"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                is_personal: team
                    .get("is_personal")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                is_default: team
                    .get("is_default")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                providers,
            });
        }
        let starred_models = value
            .get("starred_models")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|item| model_from_library(item, &Value::Null, &Value::Null))
            .collect();
        let total_models = value
            .get("total_models")
            .and_then(Value::as_u64)
            .or_else(|| {
                teams
                    .iter()
                    .flat_map(|t| t.providers.iter())
                    .map(|p| p.model_count as u64)
                    .sum::<u64>()
                    .into()
            })
            .unwrap_or(0) as usize;
        Ok(ModelLibrary {
            teams,
            starred_models,
            total_models,
        })
    }
    pub fn provider_models_page(
        &self,
        team_id: &str,
        provider_id: &str,
        page: usize,
        limit: usize,
        search: &str,
    ) -> std::result::Result<ModelPage, CrewError> {
        // The provider models endpoint rejects include_hidden=1 with HTTP 500.
        let path = format!(
            "/api/user/team/{}/provider/{}/models?page={}&limit={}&search={}",
            url_encode(team_id),
            url_encode(provider_id),
            page.max(1),
            limit.clamp(1, 50),
            url_encode(search)
        );
        let value = self.get(&path, true)?;
        let rows = value
            .get("models")
            .and_then(Value::as_array)
            .or_else(|| value.as_array())
            .cloned()
            .unwrap_or_default();
        let models = rows
            .iter()
            .filter_map(|item| model_from_library(item, &Value::Null, &Value::Null))
            .collect::<Vec<_>>();
        let has_more = value
            .pointer("/pagination/has_next")
            .and_then(Value::as_bool)
            .or_else(|| {
                value
                    .pointer("/pagination/has_more")
                    .and_then(Value::as_bool)
            })
            .unwrap_or(false);
        Ok(ModelPage {
            models,
            page: page.max(1),
            has_more,
        })
    }
    pub fn load_provider_models(
        &self,
        team: &CrewTeam,
        provider: &CrewProvider,
    ) -> std::result::Result<Vec<CrewModel>, CrewError> {
        let mut models = Vec::new();
        let mut page = 1;
        loop {
            let response = self.provider_models_page(&team.id, &provider.id, page, 50, "")?;
            models.extend(response.models.into_iter().map(|mut model| {
                model.team_id = team.id.clone();
                model.team_name = team.name.clone();
                model.provider_id = provider.id.clone();
                model.provider_name = provider.name.clone();
                model.provider_enabled = provider.enabled;
                model
            }));
            if !response.has_more || page >= 1000 {
                break;
            }
            page += 1;
        }
        Ok(models)
    }
    pub fn model_library_page(
        &self,
        query: &str,
        page: usize,
        limit: usize,
    ) -> std::result::Result<ModelPage, CrewError> {
        self.search_models_page(query, page, limit)
    }
    pub fn all_models(&self) -> std::result::Result<Vec<CrewModel>, CrewError> {
        // `/model-library` returns provider groups with models intentionally unloaded;
        // fetch the flattened searchable model endpoint to populate selectable items.
        let mut models = Vec::new();
        let mut page = 1;
        loop {
            let batch = self.search_models_page("", page, 50)?;
            models.extend(batch.models);
            if !batch.has_more || page >= 1000 {
                break;
            }
            page += 1;
        }
        models.sort_by(|a, b| {
            a.provider_name
                .to_lowercase()
                .cmp(&b.provider_name.to_lowercase())
                .then_with(|| a.team_name.to_lowercase().cmp(&b.team_name.to_lowercase()))
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        let mut seen = std::collections::HashSet::new();
        models.retain(|item| seen.insert((item.model_id.clone(), item.team_name.clone())));
        Ok(models)
    }
    pub fn search_models(
        &self,
        query: &str,
        page: usize,
        limit: usize,
    ) -> std::result::Result<Vec<CrewModel>, CrewError> {
        Ok(self.search_models_page(query, page, limit)?.models)
    }
    pub fn search_models_page(
        &self,
        query: &str,
        page: usize,
        limit: usize,
    ) -> std::result::Result<ModelPage, CrewError> {
        let path = format!(
            "/api/user/model-library/search?q={}&page={}&limit={}&include_hidden=1",
            url_encode(query),
            page.max(1),
            limit.clamp(1, 50)
        );
        let value = self.get(&path, true)?;
        let rows = value
            .as_array()
            .or_else(|| value.get("models").and_then(Value::as_array))
            .cloned()
            .unwrap_or_default();
        let models = rows
            .iter()
            .filter_map(|item| model_from_library(item, &Value::Null, &Value::Null))
            .collect::<Vec<_>>();
        let has_more = value
            .pointer("/pagination/has_next")
            .and_then(Value::as_bool)
            .or_else(|| {
                value
                    .pointer("/pagination/has_more")
                    .and_then(Value::as_bool)
            })
            .unwrap_or(models.len() == limit.clamp(1, 50));
        Ok(ModelPage {
            models,
            page: page.max(1),
            has_more,
        })
    }
    pub fn list_keys(&self) -> std::result::Result<Vec<ApiKeyInfo>, CrewError> {
        let value = self.get("/api/user/api-keys", true)?;
        Ok(value
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .filter_map(|v| {
                Some(ApiKeyInfo {
                    id: scalar_string(v.get("id")?)?,
                    name: v
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("API Key")
                        .to_owned(),
                    key_value: v
                        .get("key_value")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    current_model_id: v
                        .get("current_model_id")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    model_ids: v
                        .get("model_queue")
                        .and_then(Value::as_array)
                        .map(|rows| {
                            rows.iter()
                                .filter_map(|row| {
                                    row.get("model_id")
                                        .or_else(|| row.get("id"))
                                        .and_then(Value::as_str)
                                        .map(ToOwned::to_owned)
                                })
                                .collect()
                        })
                        .unwrap_or_default(),
                    model_queue: v
                        .get("model_queue")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default(),
                    is_owner: v.get("is_owner").and_then(Value::as_bool).unwrap_or(false),
                    is_co_key: v.get("is_co_key").and_then(Value::as_bool).unwrap_or(false),
                    harness_models: v
                        .get("harness_models")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default(),
                })
            })
            .collect())
    }
    pub fn set_key_models(
        &self,
        key_id: &str,
        models: &[String],
    ) -> std::result::Result<(), CrewError> {
        let path = format!("/api/user/api-keys/{}/models", url_encode(key_id));
        self.request("PUT", &path, Some(serde_json::json!({"modelIds":models})))?;
        Ok(())
    }
    pub fn set_harness_model(
        &self,
        key_id: &str,
        harness: &str,
        model_id: Option<&str>,
    ) -> std::result::Result<(), CrewError> {
        let path = format!("/api/user/api-keys/{}/harness-models", url_encode(key_id));
        self.request(
            "PUT",
            &path,
            Some(serde_json::json!({"harness":harness,"modelId":model_id})),
        )?;
        Ok(())
    }
    pub fn connection(&self) -> &Connection {
        &self.connection
    }
    pub fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> std::result::Result<Value, CrewError> {
        let connection = self.prepared_connection()?;
        let url = format!("{}{}", connection.base_url, path);
        let mut req = self
            .agent
            .request(method, &url)
            .set("Accept", "application/json");
        req = apply_auth(req, &connection);
        req = req.set("User-Agent", "blora-agent/0.1 CrewRouter-client");
        if method == "PUT" || method == "POST" {
            req = req.set("Content-Type", "application/json");
        }
        match body {
            Some(value) => req.send_json(value),
            None => req.call(),
        }
        .map(|res| res.into_reader())
        .map_err(|error| match error {
            ureq::Error::Status(status, res) => redact_error(
                &connection,
                parse_error(status, &res.into_string().unwrap_or_default()),
            ),
            ureq::Error::Transport(error) => CrewError {
                status: 0,
                code: None,
                message: format!("网络连接失败：{error}"),
            },
        })
        .and_then(read_json)
    }
    fn get(&self, path: &str, authenticated: bool) -> std::result::Result<Value, CrewError> {
        let connection = if authenticated {
            self.prepared_connection()?
        } else {
            self.connection.clone()
        };
        let url = format!("{}{}", connection.base_url, path);
        let mut req = self.agent.get(&url).set("Accept", "application/json");
        if authenticated {
            req = apply_auth(req, &connection);
        }
        req.call()
            .map(|res| res.into_reader())
            .map_err(|error| match error {
                ureq::Error::Status(status, res) => redact_error(
                    &connection,
                    parse_error(status, &res.into_string().unwrap_or_default()),
                ),
                ureq::Error::Transport(error) => CrewError {
                    status: 0,
                    code: None,
                    message: format!("网络连接失败：{error}"),
                },
            })
            .and_then(read_json)
    }
}
fn apply_auth(request: ureq::Request, connection: &Connection) -> ureq::Request {
    if let Some(oauth) = connection.oauth.as_ref() {
        request.set("Authorization", &format!("Bearer {}", oauth.access_token))
    } else if !connection.api_key.is_empty() {
        request.set("Authorization", &format!("Bearer {}", connection.api_key))
    } else {
        request
    }
}
fn redact_error(connection: &Connection, mut error: CrewError) -> CrewError {
    let mut secrets = Vec::new();
    if !connection.api_key.is_empty() {
        secrets.push(connection.api_key.as_str());
    }
    if let Some(oauth) = connection.oauth.as_ref()
        && !oauth.access_token.is_empty()
    {
        secrets.push(oauth.access_token.as_str());
    }
    for secret in secrets {
        error.message = error
            .message
            .replace(&format!("Bearer {secret}"), "Bearer [REDACTED]")
            .replace(secret, "[REDACTED]");
    }
    error
}
fn model_from_library(item: &Value, provider: &Value, team: &Value) -> Option<CrewModel> {
    let model_id = scalar_string(item.get("model_id").or_else(|| item.get("id"))?)?;
    let str_field = |key: &str| {
        item.get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned()
    };
    let price_field = |current: &str, legacy: &str| {
        item.get(current)
            .or_else(|| item.get(legacy))
            .and_then(Value::as_f64)
    };
    let bool_field = |key: &str| item.get(key).and_then(Value::as_bool);
    let provider_name = item
        .get("provider_name")
        .or_else(|| provider.get("provider_name"))
        .or_else(|| provider.get("name"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let team_name = item
        .get("team_name")
        .or_else(|| team.get("team_name"))
        .or_else(|| team.get("name"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    Some(CrewModel {
        model_id,
        name: item
            .get("name")
            .or_else(|| item.get("alias"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        alias: str_field("alias"),
        provider_id: scalar_string(
            item.get("provider_id")
                .or_else(|| provider.get("provider_id"))
                .or_else(|| provider.get("id"))
                .unwrap_or(&Value::Null),
        )
        .unwrap_or_default(),
        provider_name,
        team_id: scalar_string(item.get("team_id").unwrap_or(&Value::Null)).unwrap_or_default(),
        team_name,
        series: str_field("series"),
        description: str_field("description"),
        input_price: price_field("input_price_per_1k_tokens", "input_price"),
        output_price: price_field("output_price_per_1k_tokens", "output_price"),
        test_ok: bool_field("test_ok"),
        test_latency_ms: item
            .get("test_latency_ms")
            .and_then(Value::as_i64)
            .or_else(|| {
                item.get("test_latency_ms")
                    .and_then(Value::as_f64)
                    .map(|v| v as i64)
            }),
        test_tokens_per_second: item.get("test_tokens_per_second").and_then(Value::as_f64),
        is_hidden: item
            .get("is_hidden")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        is_starred: item
            .get("is_starred")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        provider_enabled: item
            .get("provider_enabled")
            .and_then(Value::as_bool)
            .or_else(|| provider.get("provider_enabled").and_then(Value::as_bool))
            .unwrap_or(true),
    })
}
fn read_json(reader: impl std::io::Read) -> std::result::Result<Value, CrewError> {
    let mut bytes = Vec::new();
    reader
        .take((MAX_BODY + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| CrewError {
            status: 0,
            code: None,
            message: e.to_string(),
        })?;
    if bytes.len() > MAX_BODY {
        return Err(CrewError {
            status: 0,
            code: None,
            message: "CrewRouter 响应过大".into(),
        });
    }
    serde_json::from_slice(&bytes).map_err(|e| CrewError {
        status: 0,
        code: None,
        message: format!("CrewRouter 响应不是有效 JSON：{e}"),
    })
}
fn parse_error(status: u16, raw: &str) -> CrewError {
    let value: Value = serde_json::from_str(raw).unwrap_or(Value::Null);
    let error = value.get("error").unwrap_or(&value);
    // CrewRouter auth failures use `{ "error": "message", "code": "..." }`
    // while other endpoints nest the message under `error.message`; accept
    // both shapes instead of collapsing the real reason to "请求失败".
    let (code, message) = if let Some(message) = error.as_str() {
        (value.get("code").and_then(Value::as_str), message)
    } else {
        (
            error
                .get("code")
                .or_else(|| value.get("code"))
                .and_then(Value::as_str),
            error
                .get("message")
                .or_else(|| value.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("请求失败"),
        )
    };
    CrewError {
        status,
        code: code.map(ToOwned::to_owned),
        message: message.chars().take(500).collect(),
    }
}
fn scalar_string(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(ToOwned::to_owned)
        .or_else(|| value.as_i64().map(|n| n.to_string()))
}
fn url_encode(input: &str) -> String {
    input
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}
pub fn normalize_base_url(value: &str) -> Result<String> {
    let value = value.trim().trim_end_matches('/');
    let (scheme, rest) = value
        .split_once("://")
        .ok_or_else(|| BloraError::Other("CrewRouter 地址必须是有效 URL".into()))?;
    if !matches!(scheme, "http" | "https") || rest.contains(' ') {
        return Err(BloraError::Other(
            "CrewRouter 地址必须是有效 HTTP(S) URL".into(),
        ));
    }
    if rest.is_empty()
        || rest.contains(['@', '?', '#', '\\'])
        || rest.bytes().any(|b| b.is_ascii_control())
    {
        return Err(BloraError::Other(
            "CrewRouter 地址不得包含凭据、查询参数或片段".into(),
        ));
    }
    let authority = rest.split('/').next().unwrap_or(rest);
    let local = authority == "localhost"
        || authority.starts_with("localhost:")
        || authority == "127.0.0.1"
        || authority.starts_with("127.0.0.1:")
        || authority == "[::1]"
        || authority.starts_with("[::1]:");
    if scheme != "https" && !(scheme == "http" && local) {
        return Err(BloraError::Other(
            "CrewRouter 远程地址必须使用 HTTPS".into(),
        ));
    }
    if !authority.contains('.') && !local {
        return Err(BloraError::Other("CrewRouter 主机名无效".into()));
    }
    Ok(format!("{scheme}://{rest}"))
}
fn config_path() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("blora")
        .join("crewrouter.json")
}
fn load_connection_at(path: &Path) -> Result<Option<Connection>> {
    if fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink()) {
        return Err(BloraError::Other(
            "CrewRouter 配置路径是符号链接，拒绝读取凭据".into(),
        ));
    }
    let raw = match fs::read_to_string(path) {
        Ok(v) => v,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(BloraError::Other(format!("读取 CrewRouter 配置失败：{e}"))),
    };
    let connection = serde_json::from_str(&raw)
        .map_err(|e| BloraError::Other(format!("CrewRouter 配置损坏：{e}")))?;
    Ok(Some(connection))
}
pub fn load_connection() -> Result<Option<Connection>> {
    load_connection_at(&config_path())
}
pub fn save_connection(connection: &Connection) -> Result<()> {
    save_connection_at(&config_path(), connection)
}
pub fn remove_connection() -> Result<()> {
    match fs::remove_file(config_path()) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(BloraError::Other(format!("删除 CrewRouter 配置失败：{e}"))),
    }
}
fn save_connection_at(path: &Path, connection: &Connection) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| BloraError::Other("配置路径无父目录".into()))?;
    fs::create_dir_all(parent).map_err(|e| BloraError::Other(format!("创建配置目录失败：{e}")))?;
    if fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(BloraError::Other("拒绝覆盖符号链接配置".into()));
    }
    let temp = parent.join(format!(
        ".crewrouter-{}-{}.tmp",
        std::process::id(),
        uuid_simple()
    ));
    if temp == path {
        return Err(BloraError::Other("临时配置路径冲突".into()));
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    use std::io::Write;
    let mut file = options
        .open(&temp)
        .map_err(|e| BloraError::Other(format!("创建临时配置失败：{e}")))?;
    let result = serde_json::to_vec_pretty(connection)
        .map_err(|e| BloraError::Other(e.to_string()))
        .and_then(|data| {
            file.write_all(&data)
                .map_err(|e| BloraError::Other(e.to_string()))
        })
        .and_then(|()| {
            file.sync_all()
                .map_err(|e| BloraError::Other(e.to_string()))
        });
    drop(file);
    if let Err(error) = result {
        let _ = fs::remove_file(&temp);
        return Err(error);
    }
    fs::rename(&temp, path).map_err(|e| {
        let _ = fs::remove_file(&temp);
        BloraError::Other(format!("原子替换配置失败：{e}"))
    })
}
fn uuid_simple() -> String {
    format!(
        "{:x}-{:x}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    )
}

#[cfg(test)]
#[path = "http_tests.rs"]
mod http_tests;
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn urls_reject_credentials_and_require_remote_tls() {
        assert!(Connection::new("https://router.example.com/", "sk-key").is_ok());
        assert!(Connection::new("http://localhost:20003", "sk-key").is_ok());
        assert!(Connection::new("http://127.0.0.1:8080", "sk-key").is_ok());
        assert!(Connection::new("http://remote.example.com", "sk-key").is_err());
        assert!(Connection::new("https://user:pass@router.example.com", "sk-key").is_err());
    }
    #[test]
    fn connection_debug_redacts_key_and_key_json_is_not_serialized() {
        let key = "sk-secret-sentinel";
        let connection = Connection::new("https://router.example.com", key).unwrap();
        assert!(!format!("{connection:?}").contains(key));
        let api = ApiKeyInfo {
            id: "1".into(),
            name: "test".into(),
            key_value: Some(key.into()),
            current_model_id: None,
            model_ids: vec![],
            model_queue: vec![],
            is_owner: true,
            is_co_key: false,
            harness_models: vec![],
        };
        assert!(!serde_json::to_string(&api).unwrap().contains(key));
    }
    #[test]
    fn parses_real_model_library_summary_and_numeric_ids() {
        let response = serde_json::json!({"teams":[{"team_id":7,"team_name":"Personal","team_description":"Default workspace","is_personal":true,"is_default":true,"providers":[{"provider_id":9,"provider_name":"Acme","provider_notes":"note","provider_enabled":true,"is_hidden":false,"model_count":4,"visible_model_count":3,"tags":[]}]}],"starred_models":[]});
        let mut teams = Vec::new();
        for t in response["teams"].as_array().unwrap() {
            let providers = t["providers"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| CrewProvider {
                    id: scalar_string(&p["provider_id"]).unwrap(),
                    name: p["provider_name"].as_str().unwrap().into(),
                    notes: p["provider_notes"].as_str().unwrap().into(),
                    enabled: p["provider_enabled"].as_bool().unwrap(),
                    hidden: p["is_hidden"].as_bool().unwrap(),
                    model_count: p["model_count"].as_u64().unwrap() as usize,
                    visible_model_count: p["visible_model_count"].as_u64().unwrap() as usize,
                    tags: vec![],
                    models: vec![],
                    models_loaded: false,
                })
                .collect();
            teams.push(CrewTeam {
                id: scalar_string(&t["team_id"]).unwrap(),
                name: t["team_name"].as_str().unwrap().into(),
                description: t["team_description"].as_str().unwrap().into(),
                is_personal: t["is_personal"].as_bool().unwrap(),
                is_default: t["is_default"].as_bool().unwrap(),
                providers,
            });
        }
        assert_eq!(teams[0].id, "7");
        assert_eq!(teams[0].providers[0].id, "9");
        assert_eq!(teams[0].providers[0].visible_model_count, 3);
    }
    #[test]
    fn parses_library_search_result_and_pagination() {
        let response = serde_json::json!({"models":[{"model_id":"provider/model-a","name":"A","provider_name":"Provider","team_name":"Personal"}],"pagination":{"page":1,"limit":50,"total":51,"has_next":true}});
        let rows = response["models"].as_array().unwrap();
        let models: Vec<_> = rows
            .iter()
            .filter_map(|row| model_from_library(row, &Value::Null, &Value::Null))
            .collect();
        assert_eq!(models[0].model_id, "provider/model-a");
        assert_eq!(
            response
                .pointer("/pagination/has_next")
                .and_then(Value::as_bool),
            Some(true)
        );
    }
    #[test]
    fn error_parser_maps_permission_and_redacts_key() {
        let connection = Connection::new("https://router.example.com", "sk-secret").unwrap();
        let error = redact_error(
            &connection,
            parse_error(
                403,
                r#"{"error":{"code":"permission_denied","message":"missing models.read sk-secret"}}"#,
            ),
        );
        assert_eq!(error.code.as_deref(), Some("permission_denied"));
        assert!(!error.message.contains("sk-secret"));
    }
    #[test]
    fn error_parser_reads_flat_auth_error_shape() {
        let error = parse_error(
            401,
            r#"{"error":"OAuth 访问令牌无效","code":"invalid_token"}"#,
        );
        assert_eq!(error.status, 401);
        assert_eq!(error.code.as_deref(), Some("invalid_token"));
        assert_eq!(error.message, "OAuth 访问令牌无效");
    }
    #[test]
    fn redact_error_keeps_message_for_oauth_only_connections() {
        let connection = Connection {
            base_url: "https://router.example.com".to_owned(),
            api_key: String::new(),
            key_id: None,
            oauth: Some(OAuthCredential {
                client_id: "blora-agent".to_owned(),
                access_token: "crh-access-secret".to_owned(),
                refresh_token: None,
                expires_at: None,
                scope: DEFAULT_SCOPE.to_owned(),
                api_key_id: None,
            }),
        };
        let error = redact_error(
            &connection,
            parse_error(
                401,
                r#"{"error":"OAuth 访问令牌无效","code":"invalid_token"}"#,
            ),
        );
        assert_eq!(error.message, "OAuth 访问令牌无效");
        assert!(!error.message.contains("[REDACTED]"));

        let echoed = redact_error(
            &connection,
            CrewError {
                status: 401,
                code: None,
                message: "Bearer crh-access-secret rejected".to_owned(),
            },
        );
        assert_eq!(echoed.message, "Bearer [REDACTED] rejected");
    }
    #[test]
    fn config_save_round_trips_with_private_permissions() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("private/crewrouter.json");
        let connection = Connection::new("https://router.example.com", "sk-secret").unwrap();
        save_connection_at(&path, &connection).unwrap();
        assert_eq!(
            serde_json::from_slice::<Connection>(&fs::read(&path).unwrap()).unwrap(),
            connection
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }
}
