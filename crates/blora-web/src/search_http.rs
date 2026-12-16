// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_types::{BloraError, Result};
use serde_json::Value;
use std::{
    error::Error,
    io::{self, Read},
    time::Duration,
};

const MAX_BODY: u64 = 4 * 1024 * 1024;
const TEMPORARY: &str = "web_search 暂时不可用：";

/// Only transport failures and explicit temporary HTTP statuses allow fallback.
#[must_use]
pub fn retryable_search_error(err: &BloraError) -> bool {
    matches!(err, BloraError::Other(message) if message.starts_with(TEMPORARY))
}

pub(super) fn protocol() -> BloraError {
    BloraError::Other("web_search 搜索服务响应格式无效".into())
}

pub(super) fn retryable_backend_error(backend: &str, code: u16) -> BloraError {
    if matches!(code, 401 | 403 | 408 | 429 | 500 | 502..=504) {
        BloraError::Other(format!(
            "{TEMPORARY}{} search failed with HTTP {code}：{}",
            backend,
            match code {
                401 | 403 => "搜索服务拒绝访问，请检查凭据和账号权限",
                429 => "搜索请求被限流",
                _ => "搜索服务暂时不可用",
            }
        ))
    } else {
        status_error(backend, code)
    }
}

pub(super) fn timed_out() -> BloraError {
    BloraError::Other(format!("{TEMPORARY}请求超时"))
}

pub(super) fn checked_query(query: &str) -> Result<&str> {
    let query = query.trim();
    if query.is_empty() || query.chars().count() > 2048 {
        return Err(BloraError::Other(
            "web_search needs a query (1–2048 characters)".into(),
        ));
    }
    Ok(query)
}

pub(super) fn agent(timeout: Duration) -> Result<ureq::Agent> {
    if timeout.is_zero() {
        return Err(timed_out());
    }
    let timeout = timeout.min(Duration::from_secs(300));
    Ok(ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(timeout)
        .timeout(timeout)
        .user_agent(concat!("BloraAgent/", env!("CARGO_PKG_VERSION")))
        .build())
}

fn status_error(backend: &str, code: u16) -> BloraError {
    let reason = match code {
        401 | 403 => "搜索服务拒绝访问，请检查凭据和账号权限",
        402 | 432 => "搜索额度不足",
        429 => "搜索请求被限流",
        408 | 504 => "请求超时",
        300..=399 => "搜索服务重定向已阻止",
        404 | 501 => "搜索服务不支持此接口",
        _ => "搜索服务请求失败",
    };
    let prefix = if matches!(code, 408 | 429 | 500 | 502..=504) {
        TEMPORARY
    } else {
        ""
    };
    BloraError::Other(format!(
        "{prefix}{backend} search failed with HTTP {code}：{reason}"
    ))
}

fn transport_error(error: ureq::Transport) -> BloraError {
    let io = error
        .source()
        .and_then(|e| e.downcast_ref::<io::Error>())
        .map(io::Error::kind);
    if matches!(
        io,
        Some(io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock)
    ) {
        return timed_out();
    }
    let temporary = matches!(
        error.kind(),
        ureq::ErrorKind::ConnectionFailed | ureq::ErrorKind::Dns
    ) || matches!(
        io,
        Some(
            io::ErrorKind::ConnectionReset
                | io::ErrorKind::ConnectionRefused
                | io::ErrorKind::ConnectionAborted
                | io::ErrorKind::BrokenPipe
        )
    );
    let prefix = if temporary { TEMPORARY } else { "" };
    // Only report the origin, never the request path, query, userinfo or vendor error.
    let origin = error
        .url()
        .map(|url| url.origin().ascii_serialization())
        .unwrap_or_default();
    BloraError::Other(format!("{prefix}搜索服务连接失败 {origin}"))
}

pub(super) fn read_json(
    backend: &str,
    result: std::result::Result<ureq::Response, ureq::Error>,
) -> Result<Value> {
    let response = match result {
        Err(ureq::Error::Transport(error)) => return Err(transport_error(error)),
        Err(ureq::Error::Status(code, _)) => {
            return Err(retryable_backend_error(backend, code));
        }
        Ok(response) if !(200..300).contains(&response.status()) => {
            return Err(retryable_backend_error(backend, response.status()));
        }
        Ok(response) => response,
    };
    let mut body = Vec::new();
    response
        .into_reader()
        .take(MAX_BODY + 1)
        .read_to_end(&mut body)
        .map_err(|e| match e.kind() {
            io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => timed_out(),
            _ => protocol(),
        })?;
    if body.len() as u64 > MAX_BODY {
        return Err(protocol());
    }
    let value: Value = serde_json::from_slice(&body).map_err(|_| protocol())?;
    if !value.is_object() && !value.is_string() {
        return Err(protocol());
    }
    if value.is_object() && !value["error"].is_null() {
        return Err(protocol());
    }
    Ok(value)
}

pub(super) fn read_text(
    backend: &str,
    result: std::result::Result<ureq::Response, ureq::Error>,
) -> Result<Value> {
    let response = match result {
        Err(ureq::Error::Transport(error)) => return Err(transport_error(error)),
        Err(ureq::Error::Status(code, _)) => return Err(retryable_backend_error(backend, code)),
        Ok(response) if !(200..300).contains(&response.status()) => {
            return Err(retryable_backend_error(backend, response.status()));
        }
        Ok(response) => response,
    };
    let mut body = String::new();
    response
        .into_reader()
        .take(MAX_BODY + 1)
        .read_to_string(&mut body)
        .map_err(|error| match error.kind() {
            io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => timed_out(),
            _ => protocol(),
        })?;
    if body.len() as u64 > MAX_BODY {
        return Err(protocol());
    }
    Ok(Value::String(body))
}

pub(super) fn read_mcp(
    backend: &str,
    result: std::result::Result<ureq::Response, ureq::Error>,
) -> Result<Value> {
    let response = match result {
        Err(ureq::Error::Transport(error)) => return Err(transport_error(error)),
        Err(ureq::Error::Status(code, _)) => return Err(retryable_backend_error(backend, code)),
        Ok(response) if !(200..300).contains(&response.status()) => {
            return Err(retryable_backend_error(backend, response.status()));
        }
        Ok(response) => response,
    };
    let mut body = Vec::new();
    response
        .into_reader()
        .take(MAX_BODY + 1)
        .read_to_end(&mut body)
        .map_err(|error| match error.kind() {
            io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => timed_out(),
            _ => protocol(),
        })?;
    if body.len() as u64 > MAX_BODY {
        return Err(protocol());
    }
    let body = String::from_utf8(body).map_err(|_| protocol())?;
    if let Ok(value) = serde_json::from_str(&body) {
        return Ok(value);
    }
    let data = body
        .lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
        .last()
        .ok_or_else(protocol)?;
    Ok(data)
}
