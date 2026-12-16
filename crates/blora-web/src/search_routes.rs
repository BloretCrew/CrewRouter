// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Explicit, non-recursive search routes. No credentials from model configuration.

#[cfg(test)]
#[path = "search_route_tests.rs"]
mod tests;

use crate::{
    SearchHit,
    search::hit,
    search_http::{agent, checked_query, protocol, read_json, timed_out},
};
use blora_crewrouter::{Connection, ensure_fresh_until, load_connection};
use blora_types::{BloraError, Result};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

const ANTHROPIC: &str = "https://api.anthropic.com";
const OPENAI: &str = "https://api.openai.com";

fn trusted(connection: &Connection) -> bool {
    matches!(
        connection.base_url.trim_end_matches('/'),
        "https://crewrouter.com" | "https://router.bloret.net"
    ) && valid_key(token(connection))
}

fn token(connection: &Connection) -> &str {
    connection
        .oauth
        .as_ref()
        .map_or(&connection.api_key, |oauth| &oauth.access_token)
}

fn valid_key(key: &str) -> bool {
    !key.is_empty() && key.bytes().all(|b| b.is_ascii_graphic())
}

fn native_key(route: &str, env: impl Fn(&str) -> Option<String>) -> Option<String> {
    let (origin, key, base) = match route {
        "anthropic" => (ANTHROPIC, "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"),
        "responses" => (OPENAI, "OPENAI_API_KEY", "OPENAI_BASE_URL"),
        _ => return None,
    };
    for name in [base, "BLORA_API_BASE"] {
        if let Some(value) = env(name) {
            let value = value.trim_end_matches('/');
            if value != origin && value.strip_suffix("/v1") != Some(origin) {
                return None;
            }
        }
    }
    env(key).filter(|key| valid_key(key))
}

fn environment(name: &str) -> Option<String> {
    std::env::var_os(name).map(|v| v.to_string_lossy().into_owned())
}

/// Local configuration only; server entitlement is checked after authorization.
#[must_use]
pub fn route_available(route: &str) -> bool {
    match route {
        "hosted" => load_connection()
            .ok()
            .flatten()
            .as_ref()
            .is_some_and(|connection| {
                trusted(connection) && cached_capability(connection) != Some(false)
            }),
        _ => native_key(route, environment).is_some(),
    }
}

/// Only for callers authorized to use the local user's bound account or official key.
pub fn search_route(
    route: &str,
    query: &str,
    limit: usize,
    timeout: Duration,
) -> Result<Vec<SearchHit>> {
    search_route_checked(route, query, limit, timeout, &|| Ok(()))
}

fn unavailable() -> BloraError {
    BloraError::Other("web_search 搜索后端未配置，或服务地址不受信任".into())
}

/// Revalidate the caller's authorization before token refresh, discovery and search.
pub fn search_route_checked(
    route: &str,
    query: &str,
    limit: usize,
    timeout: Duration,
    authorize: &dyn Fn() -> Result<()>,
) -> Result<Vec<SearchHit>> {
    let request = Search {
        query: checked_query(query)?,
        limit: limit.clamp(1, 20),
        deadline: Instant::now() + timeout.min(Duration::from_secs(300)),
        authorize,
    };
    match route {
        "hosted" => {
            let bound = load_connection()
                .ok()
                .flatten()
                .filter(trusted)
                .ok_or_else(unavailable)?;
            request.check()?;
            let fresh = ensure_fresh_until(&bound, request.deadline, authorize).map_err(|e| {
                if matches!(
                    e,
                    BloraError::Cancelled | BloraError::Policy(_) | BloraError::ApprovalRequired(_)
                ) {
                    return e;
                }
                if Instant::now() >= request.deadline {
                    timed_out()
                } else {
                    BloraError::Other("CrewRouter 登录刷新失败，请检查绑定账号".into())
                }
            })?;
            if !trusted(&fresh) || fresh.base_url != bound.base_url {
                return Err(unavailable());
            }
            request.hosted(&fresh, &|| {
                if load_connection().ok().flatten().as_ref() != Some(&fresh) {
                    return Err(unavailable());
                }
                Ok(())
            })
        }
        "anthropic" | "responses" => {
            let key = native_key(route, environment).ok_or_else(unavailable)?;
            let (endpoint, body) = native_request(route, request.query);
            let http = agent(request.check()?)?.post(&endpoint);
            let result = if route == "anthropic" {
                http.set("x-api-key", &key)
                    .set("anthropic-version", "2023-06-01")
            } else {
                http.set("Authorization", &format!("Bearer {key}"))
            }
            .send_json(body);
            let body = read_json(route, result)?;
            let mut hits = if route == "anthropic" {
                parse_anthropic(&body)?
            } else {
                parse_responses(&body)?
            };
            hits.truncate(request.limit);
            Ok(hits)
        }
        _ => Err(unavailable()),
    }
}

struct Search<'a> {
    query: &'a str,
    limit: usize,
    deadline: Instant,
    authorize: &'a dyn Fn() -> Result<()>,
}

// Single-entry cache is enough for one local binding. No raw tokens retained.
struct Capability {
    key: [u8; 32],
    enabled: bool,
    checked: Instant,
}
static CAPABILITY: Mutex<Option<Capability>> = Mutex::new(None);

fn capability_key(connection: &Connection) -> [u8; 32] {
    Sha256::new()
        .chain_update(connection.base_url.trim_end_matches('/'))
        .chain_update([0, u8::from(connection.oauth.is_some())])
        .chain_update(token(connection))
        .finalize()
        .into()
}

fn cached_capability(connection: &Connection) -> Option<bool> {
    let key = capability_key(connection);
    CAPABILITY
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .filter(|entry| entry.key == key && entry.checked.elapsed() < Duration::from_secs(30))
        .map(|entry| entry.enabled)
}

impl Search<'_> {
    fn check(&self) -> Result<Duration> {
        (self.authorize)()?;
        self.deadline
            .checked_duration_since(Instant::now())
            .filter(|v| !v.is_zero())
            .ok_or_else(timed_out)
    }

    fn hosted(
        &self,
        connection: &Connection,
        check_binding: &dyn Fn() -> Result<()>,
    ) -> Result<Vec<SearchHit>> {
        let base = connection.base_url.trim_end_matches('/');
        let bearer = format!("Bearer {}", token(connection));
        let key = capability_key(connection);
        let cached = cached_capability(connection);
        let enabled = if let Some(enabled) = cached {
            enabled
        } else {
            check_binding()?;
            let response = agent(self.check()?)?
                .get(&format!("{base}/v1/search/capabilities"))
                .set("Authorization", &bearer)
                .call();
            let body = read_json("hosted", response)?;
            let enabled = body["enabled"].as_bool().ok_or_else(protocol)?;
            *CAPABILITY.lock().unwrap_or_else(|e| e.into_inner()) = Some(Capability {
                key,
                enabled,
                checked: Instant::now(),
            });
            enabled
        };
        if !enabled {
            return Err(crate::search_http::retryable_backend_error("hosted", 403));
        }
        check_binding()?;
        let response = agent(self.check()?)?
            .post(&format!("{base}/v1/search"))
            .set("Authorization", &bearer)
            .send_json(json!({"query":self.query,"limit":self.limit}));
        let body = read_json("hosted", response)?;
        body["results"]
            .as_array()
            .ok_or_else(protocol)?
            .iter()
            .take(self.limit)
            .map(|item| {
                let snippet = item["snippet"].as_str().ok_or_else(protocol)?;
                item["title"].as_str().ok_or_else(protocol)?;
                hit(item, snippet).ok_or_else(protocol)
            })
            .collect()
    }
}

fn native_request(route: &str, query: &str) -> (String, Value) {
    if route == "anthropic" {
        (
            format!("{ANTHROPIC}/v1/messages"),
            json!({
                "model":"claude-haiku-4-5","max_tokens":1024,
                "tools":[{"type":"web_search_20250305","name":"web_search","max_uses":1}],
                "tool_choice":{"type":"tool","name":"web_search"},
                "messages":[{"role":"user","content":query}]
            }),
        )
    } else {
        (
            format!("{OPENAI}/v1/responses"),
            json!({
                "model":"gpt-4.1-mini","store":false,"input":query,
                "tools":[{"type":"web_search"}],"tool_choice":"required","max_tool_calls":1,
                "include":["web_search_call.action.sources"]
            }),
        )
    }
}

fn unsupported() -> BloraError {
    BloraError::Other("web_search 原生搜索未返回有效的检索证据或引用".into())
}

fn parse_anthropic(body: &Value) -> Result<Vec<SearchHit>> {
    let blocks = body["content"].as_array().ok_or_else(unsupported)?;
    let result = blocks
        .iter()
        .find(|v| v["type"] == "web_search_tool_result")
        .ok_or_else(unsupported)?;
    let content = &result["content"];
    if content["type"] == "web_search_tool_result_error" {
        return Err(match content["error_code"].as_str() {
            Some("too_many_requests") => BloraError::Other("原生搜索请求被限流".into()),
            Some("max_uses_exceeded") => BloraError::Other("原生搜索次数已用尽".into()),
            _ => unsupported(),
        });
    }
    content
        .as_array()
        .ok_or_else(unsupported)?
        .iter()
        .map(|item| {
            if item["type"] != "web_search_result" {
                return Err(unsupported());
            }
            let snippet = blocks
                .iter()
                .filter(|v| v["type"] == "text")
                .filter_map(|v| v["citations"].as_array())
                .flatten()
                .find(|c| c["type"] == "web_search_result_location" && c["url"] == item["url"])
                .and_then(|c| c["cited_text"].as_str())
                .unwrap_or("");
            hit(item, snippet).ok_or_else(unsupported)
        })
        .collect()
}

fn parse_responses(body: &Value) -> Result<Vec<SearchHit>> {
    if body["status"] != "completed" {
        return Err(unsupported());
    }
    let output = body["output"].as_array().ok_or_else(unsupported)?;
    let search = output
        .iter()
        .find(|v| {
            v["type"] == "web_search_call"
                && v["status"] == "completed"
                && (v["action"].is_null() || v["action"]["type"] == "search")
        })
        .ok_or_else(unsupported)?;
    let sources = &search["action"]["sources"];
    let mut hits = Vec::new();
    for citation in output
        .iter()
        .filter(|v| v["type"] == "message")
        .filter_map(|v| v["content"].as_array())
        .flatten()
        .filter(|v| v["type"] == "output_text")
        .filter_map(|v| v["annotations"].as_array())
        .flatten()
        .filter(|v| v["type"] == "url_citation")
    {
        if !sources.is_null()
            && !sources
                .as_array()
                .is_some_and(|list| list.iter().any(|v| v["url"] == citation["url"]))
        {
            continue;
        }
        let item = hit(citation, "").ok_or_else(unsupported)?;
        if !hits.iter().any(|h: &SearchHit| h.url == item.url) {
            hits.push(item);
        }
    }
    if hits.is_empty() {
        return Err(unsupported());
    }
    Ok(hits)
}
