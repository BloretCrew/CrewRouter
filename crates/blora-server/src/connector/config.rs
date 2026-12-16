// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Connector configuration file persistence and URL validation.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectorConfigFile {
    #[serde(default)]
    pub server: Option<String>,
    #[serde(default)]
    pub ws_url: Option<String>,
    #[serde(default)]
    pub connector_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub paired_at: Option<String>,
}

pub(crate) fn redact_token(token: &str) -> String {
    if token.is_empty() {
        return "<none>".to_owned();
    }
    let visible = (token.len() / 4).clamp(2, 6).min(token.len());
    format!("{}***", &token[..visible])
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

/// Default Blora daemon home. Homes other than this are treated as isolated
/// (tests, throwaway profiles) and do not auto-connect the shared connector.
pub(crate) fn default_home() -> PathBuf {
    home_dir().join(".blora")
}

pub(crate) fn resolve_config_path() -> PathBuf {
    if let Some(path) = std::env::var_os("BLORA_CONNECTOR_CONFIG").filter(|v| !v.is_empty()) {
        return PathBuf::from(path);
    }
    home_dir()
        .join(".config")
        .join("blora")
        .join("connector.json")
}

pub(crate) fn is_loopback_host(host: &str) -> bool {
    let bare = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    bare == "127.0.0.1" || bare == "::1" || bare.eq_ignore_ascii_case("localhost")
}

pub(crate) fn validate_server_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("服务端地址不能为空".to_owned());
    }
    if trimmed.contains('?') || trimmed.contains('#') || trimmed.contains('@') {
        return Err("服务端地址不能包含凭据、查询参数或片段".to_owned());
    }
    let parsed = url::Url::parse(trimmed).map_err(|err| format!("服务端地址无效: {err}"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("服务端地址不能包含凭据".to_owned());
    }
    if parsed.path() != "/" && !parsed.path().is_empty() {
        return Err("请输入纯源站地址，例如 https://crewrouter.com".to_owned());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "服务端地址缺少主机名".to_owned())?;
    let scheme = parsed.scheme();
    let is_loopback_http = scheme.eq_ignore_ascii_case("http") && is_loopback_host(host);
    if !scheme.eq_ignore_ascii_case("https") && !is_loopback_http {
        return Err("服务端地址必须使用 https://（仅回环调试允许 http://127.0.0.1）".to_owned());
    }
    let mut origin = format!("{}://{}", scheme.to_ascii_lowercase(), host);
    if let Some(port) = parsed.port() {
        origin.push(':');
        origin.push_str(&port.to_string());
    }
    Ok(origin)
}

pub(crate) fn derive_ws_url(
    server_origin: &str,
    explicit_ws: Option<&str>,
) -> Result<String, String> {
    let raw = if let Some(ws) = explicit_ws.filter(|s| !s.trim().is_empty()) {
        ws.trim().to_owned()
    } else if let Some(rest) = server_origin.strip_prefix("https://") {
        format!("wss://{rest}/api/connectors/ws")
    } else if let Some(rest) = server_origin.strip_prefix("http://") {
        format!("ws://{rest}/api/connectors/ws")
    } else {
        format!("{server_origin}/api/connectors/ws")
    };
    validate_ws_url(&raw)?;
    Ok(raw)
}

pub(crate) fn validate_ws_url(raw: &str) -> Result<(), String> {
    let parsed = url::Url::parse(raw).map_err(|err| format!("WebSocket 地址无效: {err}"))?;
    if parsed.query().is_some()
        || parsed.fragment().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("WebSocket URL 不能包含凭据、查询参数或片段".to_owned());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "WebSocket URL 缺少主机名".to_owned())?;
    let is_tls = parsed.scheme() == "wss";
    let is_loopback_ws = parsed.scheme() == "ws" && is_loopback_host(host);
    if !is_tls && !is_loopback_ws {
        return Err("WebSocket URL 必须使用 wss://（仅回环调试允许 ws://127.0.0.1）".to_owned());
    }
    Ok(())
}

pub(crate) fn read_config_file(config_path: &Path) -> Result<Option<ConnectorConfigFile>, String> {
    let meta = match fs::symlink_metadata(config_path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("读取连接器配置失败: {err}")),
    };
    if !meta.file_type().is_file() {
        return Err("连接器配置文件不是常规文件".to_owned());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if (meta.permissions().mode() & 0o077) != 0 {
            return Err("连接器配置文件权限过宽（应为 0600）".to_owned());
        }
    }
    let raw =
        fs::read_to_string(config_path).map_err(|err| format!("读取连接器配置失败: {err}"))?;
    let parsed: ConnectorConfigFile =
        serde_json::from_str(&raw).map_err(|err| format!("解析连接器配置失败: {err}"))?;
    Ok(Some(parsed))
}

pub(crate) fn write_config_file(
    config_path: &Path,
    cfg: &ConnectorConfigFile,
) -> Result<(), String> {
    if let Some(parent) = config_path.parent() {
        fs::create_dir_all(parent).map_err(|err| format!("创建配置目录失败: {err}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }
    let mut payload =
        serde_json::to_string_pretty(cfg).map_err(|err| format!("序列化配置失败: {err}"))?;
    payload.push('\n');
    fs::write(config_path, payload).map_err(|err| format!("写入配置失败: {err}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(config_path, fs::Permissions::from_mode(0o600))
            .map_err(|err| format!("设置 0600 权限失败: {err}"))?;
    }
    Ok(())
}

pub(crate) fn remove_config_file(config_path: &Path) -> Result<(), String> {
    match fs::remove_file(config_path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("删除连接器配置失败: {err}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_server_and_ws_urls() {
        assert_eq!(
            validate_server_url("https://crew.example.com/").unwrap(),
            "https://crew.example.com"
        );
        assert_eq!(
            validate_server_url("http://127.0.0.1:8443/").unwrap(),
            "http://127.0.0.1:8443"
        );
        assert!(validate_server_url("http://crew.example.com").is_err());
        assert!(validate_server_url("https://crew.example.com?x=1").is_err());
        assert!(validate_server_url("https://crew.example.com/sub").is_err());
        assert_eq!(
            derive_ws_url("https://crew.example.com", None).unwrap(),
            "wss://crew.example.com/api/connectors/ws"
        );
        assert_eq!(redact_token("crc_secret_123456"), "crc_***");
    }
}
