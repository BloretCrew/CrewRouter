// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! MCP client manager: multiple servers, tools, resources, and prompts.
//!
//! Configuration is read from `BLORA_MCP_CONFIG`, `<workspace>/.blora/mcp.json`,
//! and `$BLORA_HOME/mcp.json`, with earlier sources winning per server name. `BLORA_MCP_COMMAND` remains a
//! single-server compatibility fallback.

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex as StdMutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use blora_model::ToolDeclaration;
use blora_types::{BloraError, Result};
use serde::Deserialize;
use serde_json::{Value, json};

const PROTOCOL_VERSION: &str = "2024-11-05";
const DEFAULT_TIMEOUT_SECS: u64 = 30;
const MAX_TIMEOUT_SECS: u64 = 300;
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_STDERR_DIAGNOSTIC_BYTES: usize = 8 * 1024;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum McpToolPolicy {
    Allow,
    Ask,
    Deny,
    #[default]
    Inherit,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum McpToolEffect {
    Read,
    #[default]
    Write,
    External,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct McpServerConfig {
    #[serde(default)]
    pub transport: Option<String>,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub policy: McpToolPolicy,
    #[serde(default)]
    pub tools: BTreeMap<String, McpToolPolicy>,
    /// Operator-declared effects for individual tools. Unlisted tools default to write.
    #[serde(default)]
    pub effects: BTreeMap<String, McpToolEffect>,
    #[serde(default)]
    pub timeout_secs: Option<u64>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct McpConfigFile {
    #[serde(default)]
    servers: BTreeMap<String, McpServerConfig>,
}

struct McpServer {
    name: String,
    config: McpServerConfig,
    client: Mutex<Option<McpClient>>,
    config_error: Option<String>,
    metrics: Arc<McpMetrics>,
}

#[derive(Clone, Default)]
pub struct McpManager {
    servers: Arc<Vec<Arc<McpServer>>>,
    metrics: Arc<McpMetrics>,
}

#[derive(Debug, Default)]
struct McpMetrics {
    calls: AtomicU64,
    failures: AtomicU64,
    tool_result_failures: AtomicU64,
    rpc_failures: AtomicU64,
    transport_failures: AtomicU64,
    duration_total_ms: AtomicU64,
    sse_reconnects: AtomicU64,
    sse_messages: AtomicU64,
    sse_dropped_messages: AtomicU64,
    sse_session_expirations: AtomicU64,
    sse_transport_failures: AtomicU64,
    sse_invalid_messages: AtomicU64,
    sse_oversized_messages: AtomicU64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct McpMetricsSnapshot {
    pub calls: u64,
    pub failures: u64,
    pub tool_result_failures: u64,
    pub rpc_failures: u64,
    pub transport_failures: u64,
    pub duration_total_ms: u64,
    pub sse_reconnects: u64,
    pub sse_messages: u64,
    pub sse_dropped_messages: u64,
    pub sse_session_expirations: u64,
    pub sse_transport_failures: u64,
    pub sse_invalid_messages: u64,
    pub sse_oversized_messages: u64,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct McpServerStatus {
    pub name: String,
    pub transport: String,
    pub enabled: bool,
    pub read_only: bool,
    pub connected: bool,
    pub tool_count: usize,
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostic: Option<String>,
}

#[derive(Clone, Debug)]
struct McpToolInfo {
    name: String,
    description: String,
    parameters: Value,
}

impl McpManager {
    pub fn metrics(&self) -> McpMetricsSnapshot {
        McpMetricsSnapshot {
            calls: self.metrics.calls.load(Ordering::Relaxed),
            failures: self.metrics.failures.load(Ordering::Relaxed),
            tool_result_failures: self.metrics.tool_result_failures.load(Ordering::Relaxed),
            rpc_failures: self.metrics.rpc_failures.load(Ordering::Relaxed),
            transport_failures: self.metrics.transport_failures.load(Ordering::Relaxed),
            duration_total_ms: self.metrics.duration_total_ms.load(Ordering::Relaxed),
            sse_reconnects: self.metrics.sse_reconnects.load(Ordering::Relaxed),
            sse_messages: self.metrics.sse_messages.load(Ordering::Relaxed),
            sse_dropped_messages: self.metrics.sse_dropped_messages.load(Ordering::Relaxed),
            sse_session_expirations: self.metrics.sse_session_expirations.load(Ordering::Relaxed),
            sse_transport_failures: self.metrics.sse_transport_failures.load(Ordering::Relaxed),
            sse_invalid_messages: self.metrics.sse_invalid_messages.load(Ordering::Relaxed),
            sse_oversized_messages: self.metrics.sse_oversized_messages.load(Ordering::Relaxed),
        }
    }

    #[cfg(test)]
    pub(crate) fn shares_connection_pool(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.servers, &other.servers)
    }

    pub fn fingerprint_with(
        workspace: &Path,
        explicit_path: Option<&Path>,
        include_workspace: bool,
        inherit_env: bool,
    ) -> String {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        workspace.hash(&mut hasher);
        include_workspace.hash(&mut hasher);
        inherit_env.hash(&mut hasher);
        for path in config_paths_with(workspace, explicit_path, include_workspace, inherit_env) {
            path.hash(&mut hasher);
            std::fs::read(&path).ok().hash(&mut hasher);
        }
        if inherit_env {
            std::env::var("BLORA_MCP_COMMAND").ok().hash(&mut hasher);
            std::env::var("BLORA_MCP_CONFIG").ok().hash(&mut hasher);
            std::env::var("BLORA_HOME").ok().hash(&mut hasher);
        }
        format!("{:016x}", hasher.finish())
    }

    /// Load configured servers. Returns `None` when nothing is configured or
    /// every server is disabled.
    #[must_use]
    pub fn load(workspace: &Path) -> Option<Self> {
        Self::load_with(workspace, None, true, true)
    }

    /// Load servers from explicit paths and environment-compatible fallbacks.
    #[must_use]
    pub fn load_with(
        workspace: &Path,
        explicit_path: Option<&Path>,
        include_workspace: bool,
        inherit_env: bool,
    ) -> Option<Self> {
        let mut configs: BTreeMap<String, (McpServerConfig, Option<String>)> = BTreeMap::new();
        for path in config_paths_with(workspace, explicit_path, include_workspace, inherit_env) {
            let text = match read_mcp_config(&path) {
                Ok(Some(text)) => text,
                Ok(None) => continue,
                Err(error) => {
                    tracing::warn!("invalid MCP config at {}: {error}", path.display());
                    let status_error = if error.kind() == std::io::ErrorKind::InvalidInput {
                        "MCP configuration path must use regular files and non-symlink directories"
                    } else {
                        "MCP configuration file is unreadable"
                    };
                    configs.insert(
                        format!("config-{}", configs.len() + 1),
                        (McpServerConfig::default(), Some(status_error.to_owned())),
                    );
                    continue;
                }
            };
            let file = match serde_json::from_str::<McpConfigFile>(&text) {
                Ok(file) => file,
                Err(error) => {
                    tracing::warn!("invalid MCP config at {}: {error}", path.display());
                    configs.insert(
                        format!("config-{}", configs.len() + 1),
                        (
                            McpServerConfig::default(),
                            Some("MCP configuration file is not valid JSON or has unsupported fields".to_owned()),
                        ),
                    );
                    continue;
                }
            };
            let mut invalid_servers = BTreeMap::new();
            for (name, config) in &file.servers {
                if let Err(error) = config.validate(name) {
                    tracing::warn!("invalid MCP server {name} in {}: {error}", path.display());
                    invalid_servers.insert(name.clone(), error);
                }
            }
            for (name, config) in file.servers {
                if configs.contains_key(&name) {
                    continue;
                }
                let error = invalid_servers.remove(&name);
                configs.insert(name, (config, error));
            }
        }
        if configs.is_empty() && inherit_env {
            if let Ok(command) = std::env::var("BLORA_MCP_COMMAND") {
                let mut parts = command.split_whitespace();
                if let Some(program) = parts.next() {
                    configs.insert(
                        "default".to_owned(),
                        (
                            McpServerConfig {
                                command: Some(program.to_owned()),
                                args: parts.map(str::to_owned).collect(),
                                ..McpServerConfig::default()
                            },
                            None,
                        ),
                    );
                }
            }
        }
        let configs = configs
            .into_iter()
            .filter(|(_, (config, error))| error.is_some() || config.enabled.unwrap_or(true))
            .collect::<Vec<_>>();
        let mut servers = Vec::with_capacity(configs.len());
        for (name, (config, config_error)) in configs {
            servers.push(Arc::new(McpServer {
                name,
                config,
                client: Mutex::new(None),
                config_error,
                metrics: Arc::new(McpMetrics::default()),
            }));
        }
        (!servers.is_empty()).then_some(Self {
            servers: Arc::new(servers),
            metrics: Arc::new(McpMetrics::default()),
        })
    }

    #[must_use]
    pub fn server_names(&self) -> Vec<String> {
        self.servers
            .iter()
            .map(|server| server.name.clone())
            .collect()
    }

    pub fn server_statuses(&self) -> Vec<McpServerStatus> {
        self.servers
            .iter()
            .map(|server| {
                let (connected, tool_count, error) = if let Some(error) = &server.config_error {
                    (false, 0, Some(error.clone()))
                } else {
                    match server.with_client(|client| client.list_tools()) {
                        Ok(tools) => (true, tools.len(), None),
                        Err(error) => (false, 0, Some(sanitize_status_error(&error.to_string()))),
                    }
                };
                McpServerStatus {
                    name: server.name.clone(),
                    transport: server.config.transport_name().to_owned(),
                    enabled: server.config.enabled.unwrap_or(true),
                    read_only: server.config.read_only,
                    connected,
                    tool_count,
                    error,
                    diagnostic: server
                        .client
                        .lock()
                        .ok()
                        .and_then(|client| client.as_ref().and_then(McpClient::diagnostic)),
                }
            })
            .collect()
    }

    pub fn server_tool_is_read_only(&self, tool_name: &str) -> bool {
        self.server_tool_effect(tool_name)
            .is_some_and(|effect| effect == McpToolEffect::Read)
    }

    pub fn server_tool_is_explicitly_read_only(&self, tool_name: &str) -> bool {
        self.server_tool_effect(tool_name) == Some(McpToolEffect::Read)
    }

    fn server_tool_effect(&self, tool_name: &str) -> Option<McpToolEffect> {
        let (server_name, short_name) = self.split_tool_name(tool_name).ok()?;
        let server = self.server(&server_name).ok()?;
        let exists = server
            .with_client(|client| client.list_tools())
            .ok()?
            .iter()
            .any(|tool| tool.name == short_name);
        if !exists {
            return None;
        }
        Some(server.config.effects.get(&short_name).copied().unwrap_or(
            if server.config.read_only {
                McpToolEffect::Read
            } else {
                McpToolEffect::Write
            },
        ))
    }

    pub fn tool_policy(&self, tool_name: &str) -> McpToolPolicy {
        let Ok((server_name, short_name)) = self.split_tool_name(tool_name) else {
            return McpToolPolicy::Deny;
        };
        if self.server(&server_name).is_err() {
            return McpToolPolicy::Deny;
        }
        self.server_policy(&server_name, Some(&short_name))
    }

    pub fn server_policy(&self, server_name: &str, tool_name: Option<&str>) -> McpToolPolicy {
        let Ok(server) = self.server(server_name) else {
            return McpToolPolicy::Deny;
        };
        tool_name
            .and_then(|tool| server.config.tools.get(tool).copied())
            .filter(|policy| *policy != McpToolPolicy::Inherit)
            .unwrap_or(server.config.policy)
    }

    pub fn server_name_for_tool(&self, tool_name: &str) -> Option<String> {
        self.split_tool_name(tool_name)
            .ok()
            .map(|(server, _)| server)
    }

    /// Tool declarations for all servers, using `mcp__server__tool` names.
    ///
    /// A single compatibility server named `default` keeps the old
    /// `mcp__tool` spelling.
    pub fn tool_declarations(&self) -> Vec<ToolDeclaration> {
        let single_default = self.servers.len() == 1 && self.servers[0].name == "default";
        let mut out = Vec::new();
        for server in self.servers.iter() {
            let tools = match server.with_client(|client| client.list_tools()) {
                Ok(tools) => tools,
                Err(err) => {
                    tracing::warn!("MCP server {} tools/list failed: {err}", server.name);
                    continue;
                }
            };
            for tool in tools {
                let name = if single_default {
                    format!("mcp__{}", tool.name)
                } else {
                    format!("mcp__{}__{}", server.name, tool.name)
                };
                out.push(ToolDeclaration {
                    name,
                    description: tool.description,
                    parameters: tool.parameters,
                });
            }
        }
        out
    }

    pub fn catalog_tools(&self) -> Vec<crate::catalog::McpCatalogTool> {
        let single_default = self.servers.len() == 1 && self.servers[0].name == "default";
        let mut catalog = Vec::new();
        for server in self.servers.iter() {
            let tools = match server.with_client(|client| client.list_tools()) {
                Ok(tools) => tools,
                Err(error) => {
                    tracing::warn!("MCP server {} tools/list failed: {error}", server.name);
                    continue;
                }
            };
            for tool in tools {
                let read_only = server.config.effects.get(&tool.name).copied().unwrap_or(
                    if server.config.read_only {
                        McpToolEffect::Read
                    } else {
                        McpToolEffect::Write
                    },
                ) == McpToolEffect::Read;
                let name = if single_default {
                    format!("mcp__{}", tool.name)
                } else {
                    format!("mcp__{}__{}", server.name, tool.name)
                };
                catalog.push(crate::catalog::McpCatalogTool {
                    declaration: ToolDeclaration {
                        name,
                        description: tool.description,
                        parameters: tool.parameters,
                    },
                    read_only,
                });
            }
        }
        catalog
    }

    pub fn call(&self, name: &str, arguments: &Value) -> Result<String> {
        let started = Instant::now();
        let (server_name, tool) = self.split_tool_name(name)?;
        let server = self.server(&server_name)?;
        let result = server.with_client(|client| client.call_tool(&tool, arguments));
        self.metrics.calls.fetch_add(1, Ordering::Relaxed);
        if result.is_err() {
            self.metrics.failures.fetch_add(1, Ordering::Relaxed);
            let error = result.as_ref().unwrap_err();
            let message = error.to_string();
            let counter = if message.starts_with("MCP tool ") && message.ends_with(" failed") {
                &self.metrics.tool_result_failures
            } else if message.starts_with("MCP JSON-RPC request failed")
                || message.contains("MCP session expired")
            {
                &self.metrics.rpc_failures
            } else {
                &self.metrics.transport_failures
            };
            counter.fetch_add(1, Ordering::Relaxed);
        }
        self.metrics.duration_total_ms.fetch_add(
            started.elapsed().as_millis().min(u64::MAX as u128) as u64,
            Ordering::Relaxed,
        );
        if is_mcp_connection_closed(&result) {
            server.reset_client()?;
        }
        result
    }

    pub fn list_resources(&self, server: Option<&str>) -> Result<String> {
        let mut out = Vec::new();
        for entry in self.selected(server)? {
            let resources = entry.with_client(|client| client.list_resources())?;
            out.push(format!("[{}]\n{}", entry.name, resources));
        }
        Ok(out.join("\n\n"))
    }

    pub fn read_resource(&self, server: &str, uri: &str) -> Result<String> {
        self.server(server)?
            .with_client(|client| client.read_resource(uri))
    }

    pub fn list_prompts(&self, server: Option<&str>) -> Result<String> {
        let mut out = Vec::new();
        for entry in self.selected(server)? {
            let prompts = entry.with_client(|client| client.list_prompts())?;
            out.push(format!("[{}]\n{}", entry.name, prompts));
        }
        Ok(out.join("\n\n"))
    }

    pub fn get_prompt(&self, server: &str, name: &str, arguments: &Value) -> Result<String> {
        self.server(server)?
            .with_client(|client| client.get_prompt(name, arguments))
    }

    fn server(&self, name: &str) -> Result<&McpServer> {
        self.servers
            .iter()
            .find(|server| server.name == name)
            .map(Arc::as_ref)
            .ok_or_else(|| BloraError::Other(format!("unknown MCP server: {name}")))
    }

    fn selected(&self, server: Option<&str>) -> Result<Vec<&McpServer>> {
        match server {
            Some(name) => Ok(vec![self.server(name)?]),
            None => Ok(self.servers.iter().map(Arc::as_ref).collect()),
        }
    }

    fn split_tool_name(&self, name: &str) -> Result<(String, String)> {
        let rest = name
            .strip_prefix("mcp__")
            .ok_or_else(|| BloraError::Other(format!("not an MCP tool: {name}")))?;
        if let Some((server, tool)) = rest.split_once("__") {
            if self.servers.iter().any(|entry| entry.name == server) {
                return Ok((server.to_owned(), tool.to_owned()));
            }
        }
        if self.servers.len() == 1 {
            return Ok((self.servers[0].name.clone(), rest.to_owned()));
        }
        Err(BloraError::Other(format!(
            "MCP tool needs a server prefix: {name}"
        )))
    }
}

fn sanitize_status_error(error: &str) -> String {
    let mut sanitized = error.to_owned();
    for marker in ["Bearer ", "token=", "api_key=", "password="] {
        if let Some(start) = sanitized.find(marker) {
            let value_start = start + marker.len();
            let end = sanitized[value_start..]
                .find(|character: char| {
                    character.is_whitespace() || character == ',' || character == ';'
                })
                .map(|offset| value_start + offset)
                .unwrap_or(sanitized.len());
            sanitized.replace_range(value_start..end, "[redacted]");
        }
    }
    sanitized
}

impl McpServer {
    fn with_client<T>(&self, action: impl Fn(&mut McpClient) -> Result<T>) -> Result<T> {
        let mut guard = self
            .client
            .lock()
            .map_err(|_| BloraError::Other("MCP client lock poisoned".to_owned()))?;
        if guard.is_none() {
            *guard = Some(McpClient::connect(&self.config, Arc::clone(&self.metrics))?);
        }
        let result = action(guard.as_mut().expect("client initialized"));
        let session_expired = matches!(
            &result,
            Err(BloraError::Other(message)) if message.contains("MCP session expired")
        );
        if session_expired {
            *guard = Some(McpClient::connect(&self.config, Arc::clone(&self.metrics))?);
            return action(guard.as_mut().expect("client reinitialized"));
        }
        if is_mcp_connection_closed(&result) {
            *guard = None;
        }
        result
    }

    fn reset_client(&self) -> Result<()> {
        let mut guard = self
            .client
            .lock()
            .map_err(|_| BloraError::Other("MCP client lock poisoned".to_owned()))?;
        *guard = None;
        Ok(())
    }
}

fn is_mcp_connection_closed<T>(result: &Result<T>) -> bool {
    match result {
        Err(BloraError::Other(message)) => {
            message.contains("MCP server closed the connection")
                || message == "MCP stdio request timed out"
                || message == "MCP stdio response exceeded 4 MiB"
                || message == "MCP server returned invalid UTF-8"
                || message.contains("MCP stdio response is not valid UTF-8")
        }
        Err(BloraError::Exec(message)) => {
            message.contains("Broken pipe") || message.contains("Connection reset")
        }
        _ => false,
    }
}

impl McpServerConfig {
    fn validate(&self, name: &str) -> std::result::Result<(), String> {
        if name.is_empty()
            || name.len() > 64
            || !name.bytes().all(|byte| {
                byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_' || byte == b'-'
            })
        {
            return Err(
                "server name must use 1..=64 lowercase ASCII letters, digits, '_' or '-'".into(),
            );
        }
        for tool in self.tools.keys() {
            if tool.trim().is_empty() || tool.len() > 128 || tool.contains("__") {
                return Err(
                    "tool policy names must be valid MCP tool names up to 128 bytes".into(),
                );
            }
        }
        for tool in self.effects.keys() {
            if tool.trim().is_empty() || tool.len() > 128 || tool.contains("__") {
                return Err(
                    "tool effect names must be valid MCP tool names up to 128 bytes".into(),
                );
            }
        }
        for (header, value) in &self.headers {
            if header.trim().is_empty() || header.bytes().any(|byte| byte <= 32 || byte >= 127) {
                return Err("HTTP header names must be printable ASCII without whitespace".into());
            }
            if value.bytes().any(|byte| byte < 32 || byte == 127) {
                return Err(format!("HTTP header {header} contains a control character"));
            }
        }
        let transport = self.transport_name();
        if !matches!(transport, "stdio" | "http") {
            return Err(format!("unsupported transport {transport:?}"));
        }
        let timeout = self.timeout_secs.unwrap_or(DEFAULT_TIMEOUT_SECS);
        if !(1..=MAX_TIMEOUT_SECS).contains(&timeout) {
            return Err(format!("timeout_secs must be 1..={MAX_TIMEOUT_SECS}"));
        }
        match transport {
            "stdio" if self.command.as_deref().is_none_or(str::is_empty) => {
                Err("stdio transport requires command".into())
            }
            "stdio" if self.url.is_some() || !self.headers.is_empty() => {
                Err("stdio transport does not accept url or headers".into())
            }
            "http" if self.url.as_deref().is_none_or(str::is_empty) => {
                Err("http transport requires url".into())
            }
            "http"
                if self.command.is_some()
                    || !self.args.is_empty()
                    || !self.env.is_empty()
                    || self.cwd.is_some() =>
            {
                Err("http transport does not accept command, args, env or cwd".into())
            }
            "http" => {
                let url = url::Url::parse(self.url.as_deref().unwrap_or_default())
                    .map_err(|error| format!("invalid url: {error}"))?;
                if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
                    return Err("url must be an absolute http(s) URL".into());
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    fn transport_name(&self) -> &str {
        self.transport.as_deref().unwrap_or("stdio")
    }
}

fn config_paths_with(
    workspace: &Path,
    explicit_path: Option<&Path>,
    include_workspace: bool,
    inherit_env: bool,
) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(path) = explicit_path {
        paths.push(path.to_path_buf());
    } else if inherit_env {
        if let Ok(path) = std::env::var("BLORA_MCP_CONFIG") {
            paths.push(PathBuf::from(path));
        }
    }
    if include_workspace {
        paths.push(workspace.join(".blora/mcp.json"));
    }
    if inherit_env {
        let home = std::env::var("BLORA_HOME")
            .ok()
            .map(PathBuf::from)
            .or_else(|| dirs::home_dir().map(|home| home.join(".blora")));
        if let Some(home) = home {
            paths.push(home.join("mcp.json"));
        }
    }
    paths
}

fn read_mcp_config(path: &Path) -> std::io::Result<Option<String>> {
    let mut current = Some(path);
    while let Some(entry) = current {
        match std::fs::symlink_metadata(entry) {
            Ok(metadata)
                if entry == path && metadata.is_file() && !metadata.file_type().is_symlink() => {}
            Ok(_) if entry == path => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "configuration must be a regular, non-symlink file",
                ));
            }
            Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {}
            Ok(_) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "configuration path contains a non-directory or symlink ancestor",
                ));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        }
        current = entry.parent();
    }
    std::fs::read_to_string(path).map(Some)
}

enum Transport {
    Stdio {
        child: Child,
        stdin: ChildStdin,
        responses: Receiver<std::io::Result<String>>,
        stderr: Arc<StdMutex<String>>,
    },
    Http {
        url: String,
        headers: BTreeMap<String, String>,
        session_id: Option<String>,
        sse_endpoint: Arc<StdMutex<Option<String>>>,
        sse_messages: Option<Receiver<Value>>,
        sse_stop: Option<SyncSender<()>>,
        sse_reader: Option<JoinHandle<()>>,
        sse_metrics: Option<Arc<McpMetrics>>,
        sse_session: Arc<StdMutex<Option<String>>>,
        sse_expiry_sender: SyncSender<()>,
        sse_expired: Receiver<()>,
    },
}

struct McpClient {
    transport: Transport,
    next_id: u64,
    timeout_secs: u64,
    initialized: bool,
}

impl McpClient {
    fn diagnostic(&self) -> Option<String> {
        match &self.transport {
            Transport::Stdio { stderr, .. } => stderr
                .lock()
                .ok()
                .map(|value| value.clone())
                .filter(|value| !value.is_empty())
                .map(|value| sanitize_status_error(&value)),
            Transport::Http { .. } => None,
        }
    }

    #[cfg(test)]
    fn process_id(&self) -> Option<u32> {
        match &self.transport {
            Transport::Stdio { child, .. } => Some(child.id()),
            Transport::Http { .. } => None,
        }
    }

    fn connect(config: &McpServerConfig, metrics: Arc<McpMetrics>) -> Result<Self> {
        let timeout_secs = config.timeout_secs.unwrap_or(DEFAULT_TIMEOUT_SECS);
        let transport = if config.transport.as_deref() == Some("http") {
            let (sse_expiry_sender, sse_expired) = mpsc::sync_channel(1);
            let url = config
                .url
                .clone()
                .ok_or_else(|| BloraError::Other("MCP http server needs url".to_owned()))?;
            Transport::Http {
                url: expand_env(&url),
                headers: config
                    .headers
                    .iter()
                    .map(|(key, value)| (key.clone(), expand_env(value)))
                    .collect(),
                session_id: None,
                sse_endpoint: Arc::new(StdMutex::new(Some(expand_env(&url)))),
                sse_messages: None,
                sse_stop: None,
                sse_reader: None,
                sse_metrics: Some(metrics),
                sse_session: Arc::new(StdMutex::new(None)),
                sse_expiry_sender,
                sse_expired,
            }
        } else {
            let command = config
                .command
                .clone()
                .ok_or_else(|| BloraError::Other("MCP stdio server needs command".to_owned()))?;
            let mut child = Command::new(&command)
                .args(&config.args)
                .envs(
                    config
                        .env
                        .iter()
                        .map(|(key, value)| (key, expand_env(value))),
                )
                .current_dir(
                    config
                        .cwd
                        .as_deref()
                        .map(expand_env)
                        .unwrap_or_else(|| ".".into()),
                )
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(BloraError::exec)?;
            let stderr = Arc::new(StdMutex::new(String::new()));
            if let Some(mut stderr_reader) = child.stderr.take() {
                let stderr_buffer = Arc::clone(&stderr);
                thread::spawn(move || {
                    let mut chunk = [0_u8; 1024];
                    loop {
                        let Ok(count) = stderr_reader.read(&mut chunk) else {
                            break;
                        };
                        if count == 0 {
                            break;
                        }
                        let text = String::from_utf8_lossy(&chunk[..count]);
                        if let Ok(mut buffer) = stderr_buffer.lock() {
                            buffer.push_str(&text);
                            if buffer.len() > MAX_STDERR_DIAGNOSTIC_BYTES {
                                let excess = buffer.len() - MAX_STDERR_DIAGNOSTIC_BYTES;
                                let boundary = buffer
                                    .char_indices()
                                    .find(|(index, _)| *index >= excess)
                                    .map_or(buffer.len(), |(index, _)| index);
                                buffer.drain(..boundary);
                            }
                        }
                    }
                });
            }
            let Some(stdin) = child.stdin.take() else {
                let _ = child.kill();
                let _ = child.wait();
                return Err(BloraError::Other("MCP stdin missing".to_owned()));
            };
            let Some(stdout) = child.stdout.take() else {
                let _ = child.kill();
                let _ = child.wait();
                return Err(BloraError::Other("MCP stdout missing".to_owned()));
            };
            let (response_sender, responses) = mpsc::channel();
            thread::spawn(move || {
                let mut stdout = BufReader::new(stdout);
                loop {
                    let mut line = Vec::new();
                    match stdout
                        .by_ref()
                        .take((MAX_RESPONSE_BYTES + 1) as u64)
                        .read_until(b'\n', &mut line)
                    {
                        Ok(0) => break,
                        Ok(count) if count > MAX_RESPONSE_BYTES => {
                            let _ = response_sender.send(Err(std::io::Error::new(
                                std::io::ErrorKind::InvalidData,
                                "MCP stdio response exceeded 4 MiB",
                            )));
                            break;
                        }
                        Ok(_) => {
                            let line = match String::from_utf8(line) {
                                Ok(line) => line,
                                Err(error) => {
                                    let _ = response_sender.send(Err(std::io::Error::new(
                                        std::io::ErrorKind::InvalidData,
                                        error.utf8_error(),
                                    )));
                                    break;
                                }
                            };
                            if response_sender.send(Ok(line)).is_err() {
                                break;
                            }
                        }
                        Err(error) => {
                            let _ = response_sender.send(Err(error));
                            break;
                        }
                    }
                }
            });
            Transport::Stdio {
                child,
                stdin,
                responses,
                stderr,
            }
        };
        let mut client = Self {
            transport,
            next_id: 1,
            timeout_secs,
            initialized: false,
        };
        if let Err(error) = client.initialize_http_or_stdio() {
            drop(client);
            return Err(error);
        }
        Ok(client)
    }

    fn list_tools(&mut self) -> Result<Vec<McpToolInfo>> {
        let result = self.rpc("tools/list", json!({}))?;
        Ok(result
            .get("tools")
            .and_then(Value::as_array)
            .map(|tools| {
                tools
                    .iter()
                    .map(|tool| McpToolInfo {
                        name: tool
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("tool")
                            .to_owned(),
                        description: tool
                            .get("description")
                            .and_then(Value::as_str)
                            .unwrap_or("MCP tool")
                            .to_owned(),
                        parameters: tool
                            .get("inputSchema")
                            .cloned()
                            .unwrap_or_else(|| json!({})),
                    })
                    .collect()
            })
            .unwrap_or_default())
    }

    fn call_tool(&mut self, name: &str, arguments: &Value) -> Result<String> {
        let result = self.rpc("tools/call", json!({"name": name, "arguments": arguments}))?;
        let is_error = result
            .get("isError")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let text = extract_content(&result).unwrap_or_else(|| result.to_string());
        if is_error {
            tracing::warn!("MCP tool {name} returned an error result");
            return Err(BloraError::Other(format!("MCP tool {name} failed")));
        }
        Ok(text)
    }

    fn list_resources(&mut self) -> Result<String> {
        let result = self.rpc("resources/list", json!({}))?;
        let resources = result
            .get("resources")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if resources.is_empty() {
            return Ok("(no resources)".to_owned());
        }
        Ok(resources
            .iter()
            .map(|resource| {
                format!(
                    "{}  {}  {}",
                    resource.get("uri").and_then(Value::as_str).unwrap_or(""),
                    resource
                        .get("mimeType")
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                    resource.get("name").and_then(Value::as_str).unwrap_or("")
                )
            })
            .collect::<Vec<_>>()
            .join("\n"))
    }

    fn read_resource(&mut self, uri: &str) -> Result<String> {
        let result = self.rpc("resources/read", json!({"uri": uri}))?;
        let contents = result
            .get("contents")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut out = String::new();
        for content in contents {
            if let Some(text) = content.get("text").and_then(Value::as_str) {
                out.push_str(text);
                out.push('\n');
            } else if let Some(blob) = content.get("blob").and_then(Value::as_str) {
                out.push_str(&format!(
                    "[binary resource {} ({} bytes base64)]\n",
                    content.get("uri").and_then(Value::as_str).unwrap_or(uri),
                    blob.len()
                ));
            }
        }
        Ok(out.trim_end().to_owned())
    }

    fn list_prompts(&mut self) -> Result<String> {
        let result = self.rpc("prompts/list", json!({}))?;
        let prompts = result
            .get("prompts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if prompts.is_empty() {
            return Ok("(no prompts)".to_owned());
        }
        Ok(prompts
            .iter()
            .map(|prompt| {
                format!(
                    "{}  {}",
                    prompt.get("name").and_then(Value::as_str).unwrap_or(""),
                    prompt
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                )
            })
            .collect::<Vec<_>>()
            .join("\n"))
    }

    fn get_prompt(&mut self, name: &str, arguments: &Value) -> Result<String> {
        let result = self.rpc("prompts/get", json!({"name": name, "arguments": arguments}))?;
        let messages = result
            .get("messages")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(messages
            .iter()
            .map(|message| {
                let role = message
                    .get("role")
                    .and_then(Value::as_str)
                    .unwrap_or("user");
                let text = message
                    .get("content")
                    .and_then(|content| content.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                format!("{role}: {text}")
            })
            .collect::<Vec<_>>()
            .join("\n"))
    }

    fn rpc(&mut self, method: &str, params: Value) -> Result<Value> {
        if method != "initialize" && !self.initialized {
            self.initialize_http_or_stdio()?;
        }
        let id = self.next_id;
        self.next_id += 1;
        let payload = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        let result = self.rpc_once(method, id, &payload);
        if matches!(&result, Err(BloraError::Other(message)) if message.contains("MCP session expired"))
            && !self.initialized
            && method != "initialize"
        {
            self.initialized = false;
            self.initialize_http_or_stdio()?;
            return self.rpc_once(method, id, &payload);
        }
        result
    }

    fn rpc_once(&mut self, method: &str, id: u64, payload: &Value) -> Result<Value> {
        match &mut self.transport {
            Transport::Stdio {
                child,
                stdin,
                responses,
                ..
            } => {
                writeln!(stdin, "{payload}").map_err(BloraError::exec)?;
                stdin.flush().map_err(BloraError::exec)?;
                loop {
                    let line = match responses.recv_timeout(Duration::from_secs(self.timeout_secs))
                    {
                        Ok(Ok(line)) => line,
                        Ok(Err(error)) => {
                            if error.kind() == std::io::ErrorKind::InvalidData
                                && error.to_string().contains("exceeded 4 MiB")
                            {
                                let _ = child.kill();
                                let _ = child.wait();
                                return Err(BloraError::Other(
                                    "MCP stdio response exceeded 4 MiB".to_owned(),
                                ));
                            }
                            return Err(BloraError::Other(format!(
                                "MCP stdio read failed: {}",
                                error.kind()
                            )));
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            let _ = child.kill();
                            let _ = child.wait();
                            return Err(BloraError::Other(
                                "MCP stdio request timed out".to_owned(),
                            ));
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => {
                            return Err(BloraError::Other(
                                "MCP server closed the connection".to_owned(),
                            ));
                        }
                    };
                    let Ok(value) = serde_json::from_str::<Value>(line.trim()) else {
                        continue;
                    };
                    if value.get("method").is_some() && value.get("id").is_none() {
                        continue;
                    }
                    if value.get("id").and_then(Value::as_u64) != Some(id) {
                        continue;
                    }
                    if let Some(error) = value.get("error") {
                        return Err(BloraError::Other(format!(
                            "MCP JSON-RPC request failed: {}",
                            error
                                .get("code")
                                .and_then(Value::as_i64)
                                .unwrap_or_default()
                        )));
                    }
                    return Ok(value.get("result").cloned().unwrap_or(Value::Null));
                }
            }
            Transport::Http {
                url,
                headers,
                session_id,
                sse_endpoint,
                sse_messages,
                sse_stop,
                sse_reader,
                sse_metrics,
                sse_session,
                sse_expired,
                sse_expiry_sender,
            } => {
                if method.starts_with("notifications/") {
                    return Err(BloraError::Other(
                        "notifications must use MCP notify".to_owned(),
                    ));
                }
                if sse_reader.as_ref().is_some_and(JoinHandle::is_finished) {
                    if let Some(reader) = sse_reader.take() {
                        if let Some(stop) = sse_stop.take() {
                            let _ = stop.try_send(());
                        }
                        let _ = reader.join();
                    }
                    *sse_messages = None;
                }
                let endpoint = sse_endpoint
                    .lock()
                    .map_err(|_| BloraError::Other("MCP endpoint lock poisoned".to_owned()))?
                    .clone()
                    .unwrap_or_else(|| url.clone());
                let mut request = ureq::post(&endpoint)
                    .set("Content-Type", "application/json")
                    .set("Accept", "application/json, text/event-stream")
                    .timeout(std::time::Duration::from_secs(self.timeout_secs));
                for (key, value) in headers.iter() {
                    request = request.set(key, value);
                }
                if let Some(session) = session_id.as_deref() {
                    request = request.set("Mcp-Session-Id", session);
                }
                let response = request
                    .set("MCP-Protocol-Version", PROTOCOL_VERSION)
                    .send_string(&payload.to_string());
                let response = match response {
                    Ok(response) => response,
                    Err(ureq::Error::Status(code, response)) => {
                        let status = response.status_text().to_owned();
                        if sse_expired.try_recv().is_ok() {
                            reset_expired_sse_session(
                                session_id,
                                sse_session,
                                sse_messages,
                                sse_stop,
                                sse_reader,
                            );
                            self.initialized = false;
                            return Err(BloraError::Other(
                                "MCP session expired on SSE stream".to_owned(),
                            ));
                        }
                        if code == 404 || code == 410 {
                            if sse_reader.is_some() {
                                reset_expired_sse_session(
                                    session_id,
                                    sse_session,
                                    sse_messages,
                                    sse_stop,
                                    sse_reader,
                                );
                            } else {
                                *session_id = None;
                            }
                            self.initialized = false;
                            return Err(BloraError::Other("MCP session expired".to_owned()));
                        }
                        return Err(BloraError::Other(format!(
                            "MCP HTTP status failure ({code} {status})"
                        )));
                    }
                    Err(ureq::Error::Transport(_)) => {
                        if sse_expired.try_recv().is_ok() {
                            reset_expired_sse_session(
                                session_id,
                                sse_session,
                                sse_messages,
                                sse_stop,
                                sse_reader,
                            );
                            self.initialized = false;
                            return Err(BloraError::Other(
                                "MCP session expired on SSE stream".to_owned(),
                            ));
                        }
                        *session_id = None;
                        self.initialized = false;
                        return Err(BloraError::Other("MCP HTTP transport failed".to_owned()));
                    }
                };
                let session_header = response.header("Mcp-Session-Id").map(str::to_owned);
                let response_version = response.header("MCP-Protocol-Version").map(str::to_owned);
                if let Some(session) = session_header {
                    *session_id = Some(session);
                }
                if let Ok(mut current) = sse_session.lock() {
                    *current = session_id.clone();
                }
                let content_type = response
                    .header("Content-Type")
                    .unwrap_or_default()
                    .to_owned();
                if !content_type.contains("application/json")
                    && !content_type.contains("text/event-stream")
                {
                    return Err(BloraError::Other(
                        "MCP HTTP response had an unsupported content type".to_owned(),
                    ));
                }
                let mut body = String::new();
                response
                    .into_reader()
                    .take((MAX_RESPONSE_BYTES + 1) as u64)
                    .read_to_string(&mut body)
                    .map_err(BloraError::exec)?;
                if body.len() > MAX_RESPONSE_BYTES {
                    return Err(BloraError::Other(
                        "MCP HTTP response exceeded 4 MiB".to_owned(),
                    ));
                }
                let value = parse_http_body(&body).ok_or_else(|| {
                    BloraError::Other("MCP HTTP response was not JSON".to_owned())
                })?;
                if let Some(messages) = sse_messages {
                    while let Ok(message) = messages.try_recv() {
                        if message.get("id").and_then(Value::as_u64) == Some(id) {
                            return Ok(message.get("result").cloned().unwrap_or(Value::Null));
                        }
                    }
                }
                if method == "initialize" {
                    let Some(version) = response_version else {
                        return Err(BloraError::Other(
                            "MCP HTTP initialize response omitted MCP-Protocol-Version".to_owned(),
                        ));
                    };
                    if version != PROTOCOL_VERSION {
                        return Err(BloraError::Other(format!(
                            "MCP HTTP protocol version mismatch: {version}"
                        )));
                    }
                    self.initialized = true;
                    if sse_reader.is_none()
                        && let Some(reader) = open_http_sse(
                            url,
                            headers,
                            session_id.as_deref(),
                            self.timeout_secs,
                            Arc::clone(sse_endpoint),
                            sse_metrics
                                .get_or_insert_with(|| Arc::new(McpMetrics::default()))
                                .clone(),
                            Arc::clone(sse_session),
                            sse_expiry_sender.clone(),
                            sse_messages,
                            sse_stop,
                        )?
                    {
                        *sse_reader = Some(reader);
                    }
                }
                if let Some(error) = value.get("error") {
                    return Err(BloraError::Other(format!(
                        "MCP JSON-RPC request failed: {}",
                        error
                            .get("code")
                            .and_then(Value::as_i64)
                            .unwrap_or_default()
                    )));
                }
                Ok(value.get("result").cloned().unwrap_or(Value::Null))
            }
        }
    }

    fn notify(&mut self, method: &str, params: Value) -> Result<()> {
        let payload = json!({"jsonrpc": "2.0", "method": method, "params": params});
        match &mut self.transport {
            Transport::Stdio { stdin, .. } => {
                writeln!(stdin, "{payload}").map_err(BloraError::exec)?;
                stdin.flush().map_err(BloraError::exec)?;
            }
            Transport::Http {
                url,
                headers,
                session_id,
                sse_endpoint,
                sse_messages,
                sse_stop,
                sse_reader,
                sse_session,
                sse_expired,
                ..
            } => {
                let endpoint = sse_endpoint
                    .lock()
                    .map_err(|_| BloraError::Other("MCP endpoint lock poisoned".to_owned()))?
                    .clone()
                    .unwrap_or_else(|| url.clone());
                let mut request = ureq::post(&endpoint)
                    .set("Content-Type", "application/json")
                    .set("Accept", "application/json, text/event-stream")
                    .set("MCP-Protocol-Version", PROTOCOL_VERSION)
                    .timeout(Duration::from_secs(self.timeout_secs));
                for (key, value) in headers.iter() {
                    request = request.set(key, value);
                }
                if let Some(session) = session_id.as_deref() {
                    request = request.set("Mcp-Session-Id", session);
                }
                match request.send_string(&payload.to_string()) {
                    Ok(_) => {}
                    Err(ureq::Error::Status(404 | 410, _)) => {
                        *session_id = None;
                        self.initialized = false;
                        return Err(BloraError::Other(
                            "MCP session expired while sending notification".to_owned(),
                        ));
                    }
                    Err(ureq::Error::Status(code, _)) => {
                        if sse_expired.try_recv().is_ok() {
                            if let Some(stop) = sse_stop.take() {
                                let _ = stop.try_send(());
                            }
                            if let Some(reader) = sse_reader.take() {
                                let _ = reader.join();
                            }
                            *sse_messages = None;
                            *session_id = None;
                            if let Ok(mut current) = sse_session.lock() {
                                *current = None;
                            }
                            self.initialized = false;
                            return Err(BloraError::Other(
                                "MCP session expired on SSE stream".to_owned(),
                            ));
                        }
                        return Err(BloraError::Other(format!(
                            "MCP notification failed ({code})"
                        )));
                    }
                    Err(ureq::Error::Transport(_)) => {
                        if sse_expired.try_recv().is_ok() {
                            if let Some(stop) = sse_stop.take() {
                                let _ = stop.try_send(());
                            }
                            if let Some(reader) = sse_reader.take() {
                                let _ = reader.join();
                            }
                            *sse_messages = None;
                            *session_id = None;
                            if let Ok(mut current) = sse_session.lock() {
                                *current = None;
                            }
                            self.initialized = false;
                            return Err(BloraError::Other(
                                "MCP session expired on SSE stream".to_owned(),
                            ));
                        }
                        *session_id = None;
                        self.initialized = false;
                        return Err(BloraError::Other(
                            "MCP notification transport failed".to_owned(),
                        ));
                    }
                }
            }
        }
        Ok(())
    }

    fn initialize_http_or_stdio(&mut self) -> Result<()> {
        let _ = self.rpc(
            "initialize",
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "blora-agent", "version": "0.1.0"}
            }),
        )?;
        self.notify("notifications/initialized", json!({}))?;
        if let Transport::Http {
            url,
            headers,
            session_id,
            sse_endpoint,
            sse_messages,
            sse_stop,
            sse_reader,
            sse_metrics,
            sse_session,
            sse_expiry_sender,
            sse_expired,
        } = &mut self.transport
            && sse_reader.is_none()
            && let Some(metrics) = sse_metrics.clone()
        {
            while sse_expired.try_recv().is_ok() {}
            *sse_reader = open_http_sse(
                url,
                headers,
                session_id.as_deref(),
                self.timeout_secs,
                Arc::clone(sse_endpoint),
                metrics,
                Arc::clone(sse_session),
                sse_expiry_sender.clone(),
                sse_messages,
                sse_stop,
            )?;
        }
        self.initialized = true;
        Ok(())
    }
}

impl Drop for McpClient {
    fn drop(&mut self) {
        match &mut self.transport {
            Transport::Stdio { child, .. } => {
                let _ = child.kill();
                let _ = child.wait();
            }
            Transport::Http {
                sse_stop,
                sse_reader,
                ..
            } => {
                if let Some(stop) = sse_stop.take() {
                    let _ = stop.try_send(());
                }
                if let Some(reader) = sse_reader.take() {
                    let _ = reader.join();
                }
            }
        }
    }
}

fn parse_http_body(body: &str) -> Option<Value> {
    if let Ok(value) = serde_json::from_str::<Value>(body.trim()) {
        return Some(value);
    }
    for line in body.lines() {
        if let Some(data) = line.strip_prefix("data:") {
            if let Ok(value) = serde_json::from_str::<Value>(data.trim()) {
                return Some(value);
            }
        }
    }
    None
}

fn reset_expired_sse_session(
    session_id: &mut Option<String>,
    current_session: &Arc<StdMutex<Option<String>>>,
    messages: &mut Option<Receiver<Value>>,
    stop: &mut Option<SyncSender<()>>,
    reader: &mut Option<JoinHandle<()>>,
) {
    if let Some(stop) = stop.take() {
        let _ = stop.try_send(());
    }
    if let Some(reader) = reader.take() {
        let _ = reader.join();
    }
    *messages = None;
    *session_id = None;
    if let Ok(mut current) = current_session.lock() {
        *current = None;
    }
}

fn open_http_sse(
    url: &str,
    headers: &BTreeMap<String, String>,
    session_id: Option<&str>,
    timeout_secs: u64,
    endpoint: Arc<StdMutex<Option<String>>>,
    metrics: Arc<McpMetrics>,
    current_session: Arc<StdMutex<Option<String>>>,
    expiry_sender: SyncSender<()>,
    message_receiver: &mut Option<Receiver<Value>>,
    stop_sender: &mut Option<SyncSender<()>>,
) -> Result<Option<JoinHandle<()>>> {
    let (sender, receiver) = mpsc::sync_channel(64);
    let (stop, stopped) = mpsc::sync_channel(1);
    *message_receiver = Some(receiver);
    *stop_sender = Some(stop);
    let url = url.to_owned();
    let headers = headers.clone();
    let session_id = Arc::new(StdMutex::new(session_id.map(str::to_owned)));
    let reader = thread::spawn(move || {
        let mut backoff = Duration::from_millis(250);
        loop {
            if stopped.try_recv().is_ok() {
                break;
            }
            metrics.sse_reconnects.fetch_add(1, Ordering::Relaxed);
            let mut request = ureq::get(&url)
                .set("Accept", "text/event-stream")
                .set("MCP-Protocol-Version", PROTOCOL_VERSION)
                .timeout(Duration::from_secs(timeout_secs.min(2).max(1)));
            for (key, value) in &headers {
                request = request.set(key, value);
            }
            let session = session_id
                .lock()
                .ok()
                .and_then(|value| value.clone())
                .or_else(|| current_session.lock().ok().and_then(|value| value.clone()));
            if let Some(session) = session.as_deref() {
                request = request.set("Mcp-Session-Id", session);
            }
            let response = match request.call() {
                Err(ureq::Error::Status(404 | 410, _)) => {
                    metrics
                        .sse_session_expirations
                        .fetch_add(1, Ordering::Relaxed);
                    let _ = expiry_sender.try_send(());
                    break;
                }
                Ok(response) => Some(response),
                Err(_) => {
                    metrics
                        .sse_transport_failures
                        .fetch_add(1, Ordering::Relaxed);
                    None
                }
            }
            .filter(|response| {
                response
                    .header("Content-Type")
                    .is_some_and(|value| value.contains("text/event-stream"))
            });
            if let Some(response) = response {
                backoff = Duration::from_millis(250);
                let mut reader = BufReader::new(response.into_reader());
                let mut event = String::new();
                let mut event_name = String::new();
                let mut data = String::new();
                loop {
                    if stopped.try_recv().is_ok() {
                        return;
                    }
                    event.clear();
                    match reader
                        .by_ref()
                        .take((MAX_RESPONSE_BYTES + 1) as u64)
                        .read_line(&mut event)
                    {
                        Ok(0) => break,
                        Ok(count) if count > MAX_RESPONSE_BYTES => {
                            metrics
                                .sse_oversized_messages
                                .fetch_add(1, Ordering::Relaxed);
                            break;
                        }
                        Ok(_) => {}
                        Err(error)
                            if matches!(
                                error.kind(),
                                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                            ) =>
                        {
                            continue;
                        }
                        Err(_) => break,
                    }
                    let line = event.trim_end_matches(['\r', '\n']);
                    if line.is_empty() {
                        dispatch_sse_event(&event_name, &data, &sender, &endpoint, &metrics);
                        event_name.clear();
                        data.clear();
                    } else if let Some(value) = line.strip_prefix("event:") {
                        event_name = value.trim().to_owned();
                    } else if let Some(value) = line.strip_prefix("data:") {
                        if !data.is_empty() {
                            data.push('\n');
                        }
                        data.push_str(value.trim_start());
                        if data.len() > MAX_RESPONSE_BYTES {
                            metrics
                                .sse_oversized_messages
                                .fetch_add(1, Ordering::Relaxed);
                            break;
                        }
                    }
                }
                dispatch_sse_event(&event_name, &data, &sender, &endpoint, &metrics);
            } else {
                metrics
                    .sse_transport_failures
                    .fetch_add(1, Ordering::Relaxed);
            }
            if stopped.recv_timeout(backoff).is_ok() {
                break;
            }
            backoff = (backoff * 2).min(Duration::from_secs(5));
        }
    });
    Ok(Some(reader))
}

fn dispatch_sse_event(
    event_name: &str,
    data: &str,
    sender: &SyncSender<Value>,
    endpoint: &Arc<StdMutex<Option<String>>>,
    metrics: &McpMetrics,
) {
    if data.is_empty() {
        return;
    }
    if data.len() > MAX_RESPONSE_BYTES {
        metrics
            .sse_oversized_messages
            .fetch_add(1, Ordering::Relaxed);
        return;
    }
    if event_name == "endpoint" {
        let path = serde_json::from_str::<String>(data).unwrap_or_else(|_| data.to_owned());
        let resolved = url::Url::parse(&path).or_else(|_| {
            let base = endpoint
                .lock()
                .ok()
                .and_then(|current| current.clone())
                .unwrap_or_default();
            url::Url::parse(&base)?.join(&path)
        });
        if let Ok(resolved) = resolved
            && let Ok(mut current) = endpoint.lock()
        {
            *current = Some(resolved.to_string());
        }
        return;
    }
    let Ok(value) = serde_json::from_str::<Value>(data) else {
        metrics.sse_invalid_messages.fetch_add(1, Ordering::Relaxed);
        return;
    };
    if !event_name.is_empty() && event_name != "message" {
        return;
    }
    metrics.sse_messages.fetch_add(1, Ordering::Relaxed);
    match sender.try_send(value) {
        Ok(()) => {}
        Err(TrySendError::Full(_)) => {
            metrics.sse_dropped_messages.fetch_add(1, Ordering::Relaxed);
        }
        Err(TrySendError::Disconnected(_)) => {
            metrics.sse_dropped_messages.fetch_add(1, Ordering::Relaxed);
        }
    }
}

fn extract_content(result: &Value) -> Option<String> {
    let content = result.get("content")?.as_array()?;
    let text = content
        .iter()
        .filter_map(|item| item.get("text").and_then(Value::as_str))
        .collect::<Vec<_>>()
        .join("\n");
    (!text.is_empty()).then_some(text)
}

fn expand_env(value: &str) -> String {
    let mut out = String::new();
    let mut rest = value;
    while let Some(start) = rest.find("${") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        if let Some(end) = after.find('}') {
            let name = &after[..end];
            out.push_str(&std::env::var(name).unwrap_or_default());
            rest = &after[end + 1..];
        } else {
            out.push_str("${");
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expands_environment() {
        let value = expand_env("prefix-${PATH}");
        assert!(value.starts_with("prefix-"));
        assert!(value.len() > "prefix-".len());
        assert_eq!(expand_env("plain"), "plain");
    }

    #[test]
    fn parses_sse_body() {
        let value = parse_http_body("event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1}\n\n");
        assert_eq!(value.unwrap()["id"], 1);
    }

    #[test]
    fn dispatches_sse_messages_and_resolves_endpoint_events() {
        let (sender, receiver) = mpsc::sync_channel(2);
        let endpoint = Arc::new(StdMutex::new(Some(
            "https://mcp.example.test/root".to_owned(),
        )));
        let metrics = McpMetrics::default();
        dispatch_sse_event("endpoint", "/reply?token=abc", &sender, &endpoint, &metrics);
        assert_eq!(
            endpoint.lock().unwrap().as_deref(),
            Some("https://mcp.example.test/reply?token=abc")
        );
        dispatch_sse_event(
            "message",
            r#"{"jsonrpc":"2.0","method":"notifications/resources/updated"}"#,
            &sender,
            &endpoint,
            &metrics,
        );
        assert_eq!(
            receiver.try_recv().unwrap()["method"],
            "notifications/resources/updated"
        );
    }

    #[test]
    fn sse_invalid_and_oversized_messages_are_counted_separately() {
        let (sender, receiver) = mpsc::sync_channel(2);
        let endpoint = Arc::new(StdMutex::new(Some(
            "https://mcp.example.test/root".to_owned(),
        )));
        let metrics = McpMetrics::default();
        dispatch_sse_event("message", "not-json", &sender, &endpoint, &metrics);
        dispatch_sse_event(
            "message",
            &"x".repeat(MAX_RESPONSE_BYTES + 1),
            &sender,
            &endpoint,
            &metrics,
        );
        assert_eq!(metrics.sse_invalid_messages.load(Ordering::Relaxed), 1);
        assert_eq!(metrics.sse_oversized_messages.load(Ordering::Relaxed), 1);
        assert_eq!(metrics.sse_messages.load(Ordering::Relaxed), 0);
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn sse_delivery_to_closed_queue_counts_as_client_drop() {
        let (sender, receiver) = mpsc::sync_channel(1);
        drop(receiver);
        let endpoint = Arc::new(StdMutex::new(Some(
            "https://mcp.example.test/root".to_owned(),
        )));
        let metrics = McpMetrics::default();
        dispatch_sse_event(
            "message",
            r#"{"jsonrpc":"2.0","method":"notifications/resources/updated"}"#,
            &sender,
            &endpoint,
            &metrics,
        );
        assert_eq!(metrics.sse_messages.load(Ordering::Relaxed), 1);
        assert_eq!(metrics.sse_dropped_messages.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn http_sse_reconnects_after_eof_and_drop_stops_the_reader() {
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            for attempt in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 512];
                loop {
                    let count = match stream.read(&mut buffer) {
                        Ok(count) => count,
                        Err(error) if error.kind() == std::io::ErrorKind::ConnectionReset => break,
                        Err(error) => panic!("failed to read fake MCP request: {error}"),
                    };
                    if count == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..count]);
                    if request.windows(4).any(|window| window == b"\r\n\r\n") {
                        break;
                    }
                }
                if attempt == 0 {
                    stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                } else {
                    stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/reconnected\"}\n\n").unwrap();
                }
            }
        });
        let url = format!("http://{address}/events");
        let endpoint = Arc::new(StdMutex::new(Some(url.clone())));
        let mut receiver = None;
        let mut stop = None;
        let metrics = Arc::new(McpMetrics::default());
        let current_session = Arc::new(StdMutex::new(Some("session".to_owned())));
        let (expiry_sender, expiry_receiver) = mpsc::sync_channel(1);
        let reader = open_http_sse(
            &url,
            &BTreeMap::new(),
            Some("session"),
            2,
            endpoint,
            Arc::clone(&metrics),
            Arc::clone(&current_session),
            expiry_sender,
            &mut receiver,
            &mut stop,
        )
        .unwrap()
        .unwrap();
        let message = receiver
            .unwrap()
            .recv_timeout(Duration::from_secs(3))
            .unwrap();
        assert_eq!(message["method"], "notifications/reconnected");
        assert_eq!(metrics.sse_reconnects.load(Ordering::Relaxed), 2);
        assert_eq!(metrics.sse_messages.load(Ordering::Relaxed), 1);
        assert!(expiry_receiver.try_recv().is_err());
        let _ = stop.unwrap().try_send(());
        reader.join().unwrap();
        server.join().unwrap();
    }

    #[test]
    fn sse_http_session_expiry_signals_reinitialization() {
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0_u8; 1024];
            let _ = stream.read(&mut request).unwrap();
            assert!(String::from_utf8_lossy(&request).contains("Mcp-Session-Id: old-session"));
            stream
                .write_all(b"HTTP/1.1 410 Gone\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .unwrap();
        });
        let url = format!("http://{address}/events");
        let endpoint_state = Arc::new(StdMutex::new(Some(url.clone())));
        let session = Arc::new(StdMutex::new(Some("old-session".to_owned())));
        let metrics = Arc::new(McpMetrics::default());
        let (expiry_sender, expiry_receiver) = mpsc::sync_channel(1);
        let (_sender, receiver) = mpsc::sync_channel(1);
        let mut messages = Some(receiver);
        let mut stop = None;
        let reader = open_http_sse(
            &url,
            &BTreeMap::new(),
            Some("old-session"),
            2,
            endpoint_state,
            Arc::clone(&metrics),
            Arc::clone(&session),
            expiry_sender,
            &mut messages,
            &mut stop,
        )
        .unwrap()
        .unwrap();
        expiry_receiver
            .recv_timeout(Duration::from_secs(2))
            .unwrap();
        assert_eq!(metrics.sse_session_expirations.load(Ordering::Relaxed), 1);
        assert_eq!(metrics.sse_transport_failures.load(Ordering::Relaxed), 0);
        assert_eq!(session.lock().unwrap().as_deref(), Some("old-session"));
        let _ = stop.unwrap().try_send(());
        reader.join().unwrap();
        server.join().unwrap();
    }

    #[test]
    fn http_initialize_opens_get_sse_and_receives_server_messages() {
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 1024];
                loop {
                    let count = stream.read(&mut buffer).unwrap();
                    if count == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..count]);
                    if request.windows(4).any(|window| window == b"\r\n\r\n") {
                        break;
                    }
                }
                let request_text = String::from_utf8_lossy(&request);
                if request_text.starts_with("POST /mcp ") {
                    let body = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"fake","version":"1"}}}"#;
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: session-1\r\nMCP-Protocol-Version: 2024-11-05\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    )
                    .unwrap();
                } else if request_text.starts_with("GET /mcp ") {
                    assert!(request_text.contains("Accept: text/event-stream"));
                    assert!(request_text.contains("Mcp-Session-Id: session-1"));
                    let body = "event: endpoint\ndata: /reply\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/resources/updated\"}\n\n";
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{body}"
                    )
                    .unwrap();
                } else {
                    assert!(request_text.starts_with("POST /reply "));
                    assert!(request_text.contains("Mcp-Session-Id: session-1"));
                    write!(
                        stream,
                        "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .unwrap();
                }
            }
        });
        let config = McpServerConfig {
            transport: Some("http".to_owned()),
            url: Some(format!("http://{address}/mcp")),
            timeout_secs: Some(2),
            ..McpServerConfig::default()
        };
        let mut client = McpClient::connect(&config, Arc::new(McpMetrics::default())).unwrap();
        let Transport::Http {
            sse_messages: Some(messages),
            ..
        } = &mut client.transport
        else {
            panic!("GET SSE receiver was not installed");
        };
        let message = messages.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(message["method"], "notifications/resources/updated");
        drop(client);
        server.join().unwrap();
    }

    #[test]
    fn http_session_expiry_reinitializes_before_retrying_request() {
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let mut requests = Vec::new();
            while requests.len() < 6 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 1024];
                loop {
                    let count = stream.read(&mut buffer).unwrap();
                    if count == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..count]);
                    if request.windows(4).any(|window| window == b"\r\n\r\n") {
                        let header_end = request
                            .windows(4)
                            .position(|window| window == b"\r\n\r\n")
                            .unwrap()
                            + 4;
                        let header_text = String::from_utf8_lossy(&request[..header_end]);
                        let content_length = header_text
                            .lines()
                            .find_map(|line| line.strip_prefix("Content-Length: "))
                            .and_then(|value| value.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        if request.len() >= header_end + content_length {
                            break;
                        }
                    }
                }
                let text = String::from_utf8_lossy(&request).into_owned();
                if text.starts_with("GET /mcp ") {
                    write!(stream, "HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                    continue;
                }
                let request_body = text.split("\r\n\r\n").nth(1).unwrap_or_default();
                let request_value: Value =
                    serde_json::from_str(request_body).unwrap_or(Value::Null);
                let method = request_value["method"].as_str().unwrap_or_default();
                let is_initialize = method == "initialize";
                let is_notification = method == "notifications/initialized";
                let is_tool_list = method == "tools/list";
                requests.push(text);
                if is_initialize {
                    let body = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"fake","version":"1"}}}"#;
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: session-{}\r\nMCP-Protocol-Version: 2024-11-05\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        requests.iter().filter(|request| request.contains("\"method\":\"initialize\"")).count(),
                        body.len()
                    )
                    .unwrap();
                } else if is_notification {
                    write!(
                        stream,
                        "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .unwrap();
                } else if is_tool_list
                    && requests
                        .iter()
                        .filter(|request| request.contains("tools/list"))
                        .count()
                        == 1
                {
                    write!(
                        stream,
                        "HTTP/1.1 410 Gone\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .unwrap();
                } else {
                    let body = r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}"#;
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .unwrap();
                }
            }
            requests
        });
        let config = McpServerConfig {
            transport: Some("http".to_owned()),
            url: Some(format!("http://{address}/mcp")),
            timeout_secs: Some(2),
            ..McpServerConfig::default()
        };
        let mut client = McpClient::connect(&config, Arc::new(McpMetrics::default())).unwrap();
        assert_eq!(
            client.rpc("tools/list", json!({})).unwrap()["tools"],
            json!([])
        );
        drop(client);
        let requests = server.join().unwrap();
        assert_eq!(
            requests
                .iter()
                .filter(|request| request.contains("\"method\":\"initialize\""))
                .count(),
            2
        );
        assert_eq!(
            requests
                .iter()
                .filter(|request| request.contains("tools/list"))
                .count(),
            2
        );
        let tool_requests = requests
            .iter()
            .filter(|request| request.contains("tools/list"))
            .collect::<Vec<_>>();
        assert!(tool_requests[0].contains("Mcp-Session-Id: session-1"));
        assert!(tool_requests[1].contains("Mcp-Session-Id: session-2"));
    }

    #[test]
    fn sse_get_expiry_reinitializes_and_retries_the_in_flight_rpc_once() {
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let mut handlers = Vec::new();
            for request_number in 0..8 {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let assigned_session = match request_number {
                    0 => "session-1",
                    4 => "session-2",
                    _ => "session-2",
                };
                let handler = thread::spawn(move || {
                    let mut request = Vec::new();
                    let mut buffer = [0_u8; 2048];
                    loop {
                        let count = stream.read(&mut buffer).unwrap();
                        assert_ne!(count, 0, "HTTP request ended before its body");
                        request.extend_from_slice(&buffer[..count]);
                        let Some(header_end) = request
                            .windows(4)
                            .position(|window| window == b"\r\n\r\n")
                            .map(|offset| offset + 4)
                        else {
                            continue;
                        };
                        let headers = String::from_utf8_lossy(&request[..header_end]);
                        let content_length = headers
                            .lines()
                            .find_map(|line| line.strip_prefix("Content-Length: "))
                            .and_then(|value| value.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        if request.len() >= header_end + content_length {
                            break;
                        }
                    }
                    let text = String::from_utf8_lossy(&request).into_owned();
                    let request_line = text.lines().next().unwrap_or_default();
                    if request_line.starts_with("GET ") {
                        if text.contains("Mcp-Session-Id: session-1") {
                            stream.write_all(b"HTTP/1.1 410 Gone\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                        } else {
                            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: keep-alive\r\n\r\n").unwrap();
                            let mut buffer = [0_u8; 1];
                            let _ = stream.read(&mut buffer);
                        }
                        return text;
                    }
                    let body = text.split("\r\n\r\n").nth(1).unwrap_or_default();
                    let request_value: Value = serde_json::from_str(body).unwrap();
                    let method = request_value["method"].as_str().unwrap_or_default();
                    match method {
                        "initialize" => {
                            let body = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"fake","version":"1"}}}"#;
                            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: {assigned_session}\r\nMCP-Protocol-Version: 2024-11-05\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                        }
                        "notifications/initialized" => {
                            stream.write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                        }
                        "tools/list" if text.contains("Mcp-Session-Id: session-1") => {
                            stream.write_all(b"HTTP/1.1 410 Gone\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                        }
                        "tools/list" => {
                            let body = r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}"#;
                            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                        }
                        _ => panic!("unexpected JSON-RPC method {method}"),
                    }
                    text
                });
                handlers.push(handler);
                if request_number == 7 {
                    break;
                }
            }
            handlers
                .into_iter()
                .map(|handler| handler.join().unwrap())
                .collect::<Vec<_>>()
        });
        let config = McpServerConfig {
            transport: Some("http".to_owned()),
            url: Some(format!("http://{address}/mcp")),
            timeout_secs: Some(2),
            ..McpServerConfig::default()
        };
        let mut client = McpClient::connect(&config, Arc::new(McpMetrics::default())).unwrap();
        let result = client.list_tools();
        drop(client);
        let requests = server.join().unwrap();
        assert!(result.is_ok(), "{result:?}; {requests:?}");
        assert_eq!(
            requests
                .iter()
                .filter(|request| request.contains("\"method\":\"initialize\""))
                .count(),
            2
        );
        assert_eq!(
            requests
                .iter()
                .filter(|request| request.contains("\"method\":\"tools/list\""))
                .count(),
            2
        );
        assert_eq!(
            requests
                .iter()
                .filter(|request| request.starts_with("GET "))
                .count(),
            2
        );
        let tool_calls = requests
            .iter()
            .filter(|request| request.contains("tools/list"))
            .collect::<Vec<_>>();
        assert!(tool_calls[0].contains("Mcp-Session-Id: session-1"));
        assert!(tool_calls[1].contains("Mcp-Session-Id: session-2"));
    }

    #[test]
    fn http_server_error_status_and_json_rpc_errors_are_sanitized_and_classified() {
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            for _ in 0..5 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 1024];
                loop {
                    let count = stream.read(&mut buffer).unwrap();
                    if count == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..count]);
                    if request.windows(4).any(|window| window == b"\r\n\r\n") {
                        let header_end = request
                            .windows(4)
                            .position(|window| window == b"\r\n\r\n")
                            .unwrap()
                            + 4;
                        let headers = String::from_utf8_lossy(&request[..header_end]);
                        let length = headers
                            .lines()
                            .find_map(|line| line.strip_prefix("Content-Length: "))
                            .and_then(|value| value.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        if request.len() >= header_end + length {
                            break;
                        }
                    }
                }
                let text = String::from_utf8_lossy(&request);
                if text.starts_with("GET /mcp ") {
                    write!(stream, "HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                    continue;
                }
                let body = text.split("\r\n\r\n").nth(1).unwrap_or_default();
                let value: Value = serde_json::from_str(body).unwrap_or(Value::Null);
                let method = value["method"].as_str().unwrap_or_default();
                let (status, body) = match method {
                    "initialize" => (
                        "200 OK",
                        r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"fake","version":"1"}}}"#,
                    ),
                    "notifications/initialized" => ("202 Accepted", ""),
                    _ if method == "tools/call"
                        && value["params"]["arguments"]["arguments"]["name"] == "http-failure" =>
                    {
                        ("503 Service Unavailable", r#"{"private":"http-secret"}"#)
                    }
                    _ => (
                        "200 OK",
                        r#"{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"rpc-secret"}}"#,
                    ),
                };
                let protocol = if method == "initialize" {
                    "MCP-Protocol-Version: 2024-11-05\r\n"
                } else {
                    ""
                };
                write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\n{protocol}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let config = McpServerConfig {
            transport: Some("http".into()),
            url: Some(format!("http://{address}/mcp")),
            timeout_secs: Some(2),
            ..McpServerConfig::default()
        };
        let manager = McpManager {
            servers: Arc::new(vec![Arc::new(McpServer {
                name: "test".into(),
                config: config.clone(),
                client: Mutex::new(None),
                config_error: None,
                metrics: Arc::new(McpMetrics::default()),
            })]),
            metrics: Arc::new(McpMetrics::default()),
        };
        let http_error = manager
            .call(
                "mcp__test__call",
                &json!({"name":"tool","arguments":{"name":"http-failure"}}),
            )
            .unwrap_err()
            .to_string();
        assert!(http_error.contains("503"));
        assert!(!http_error.contains("http-secret"));
        let rpc_error = manager
            .call(
                "mcp__test__call",
                &json!({"name":"tool","arguments":{"name":"rpc-failure"}}),
            )
            .unwrap_err()
            .to_string();
        assert!(rpc_error.contains("JSON-RPC"));
        assert!(!rpc_error.contains("rpc-secret"));
        assert_eq!(manager.metrics().transport_failures, 1);
        assert_eq!(manager.metrics().rpc_failures, 1);
        drop(manager);
        server.join().unwrap();
    }

    #[test]
    fn http_disconnect_does_not_replay_the_failed_call_and_next_call_reconnects() {
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let mut methods: Vec<String> = Vec::new();
            let mut disconnected = false;
            while methods
                .iter()
                .filter(|method| method.as_str() == "tools/call")
                .count()
                < 2
            {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 1024];
                loop {
                    let count = stream.read(&mut buffer).unwrap();
                    if count == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..count]);
                    if request.windows(4).any(|window| window == b"\r\n\r\n") {
                        let end = request
                            .windows(4)
                            .position(|window| window == b"\r\n\r\n")
                            .unwrap()
                            + 4;
                        let headers = String::from_utf8_lossy(&request[..end]);
                        let length = headers
                            .lines()
                            .find_map(|line| line.strip_prefix("Content-Length: "))
                            .and_then(|value| value.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        if request.len() >= end + length {
                            break;
                        }
                    }
                }
                let text = String::from_utf8_lossy(&request);
                if text.starts_with("GET /mcp ") {
                    write!(stream, "HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                    continue;
                }
                let body = text.split("\r\n\r\n").nth(1).unwrap_or_default();
                let value: Value = serde_json::from_str(body).unwrap_or(Value::Null);
                let method = value["method"].as_str().unwrap_or_default();
                methods.push(method.to_owned());
                if method == "tools/call" && !disconnected {
                    disconnected = true;
                    continue;
                }
                let response_body = if method == "initialize" {
                    r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"fake","version":"1"}}}"#
                } else if method == "notifications/initialized" {
                    ""
                } else {
                    r#"{"jsonrpc":"2.0","id":2,"result":{"ok":true}}"#
                };
                write!(stream, "HTTP/1.1 {}\r\nContent-Type: application/json\r\n{}Content-Length: {}\r\nConnection: close\r\n\r\n{response_body}", if method == "notifications/initialized" { "202 Accepted" } else { "200 OK" }, if method == "initialize" { "MCP-Protocol-Version: 2024-11-05\r\n" } else { "" }, response_body.len()).unwrap();
            }
            methods
        });
        let config = McpServerConfig {
            transport: Some("http".into()),
            url: Some(format!("http://{address}/mcp")),
            timeout_secs: Some(2),
            ..McpServerConfig::default()
        };
        let manager = McpManager {
            servers: Arc::new(vec![Arc::new(McpServer {
                name: "test".into(),
                config,
                client: Mutex::new(None),
                config_error: None,
                metrics: Arc::new(McpMetrics::default()),
            })]),
            metrics: Arc::new(McpMetrics::default()),
        };
        assert!(
            manager
                .call("mcp__test__call", &json!({"name":"first","arguments":{}}))
                .is_err()
        );
        assert!(
            manager
                .call("mcp__test__call", &json!({"name":"second","arguments":{}}))
                .is_ok()
        );
        drop(manager);
        let methods = server.join().unwrap();
        assert_eq!(
            methods
                .iter()
                .filter(|method| method.as_str() == "tools/call")
                .count(),
            2
        );
        assert_eq!(
            methods
                .iter()
                .filter(|method| method.as_str() == "initialize")
                .count(),
            2
        );
    }

    #[test]
    fn http_timeout_does_not_replay_and_next_call_reinitializes() {
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let mut methods: Vec<String> = Vec::new();
            let mut delayed_once = false;
            while methods
                .iter()
                .filter(|method| method.as_str() == "tools/call")
                .count()
                < 2
            {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 1024];
                loop {
                    let count = stream.read(&mut buffer).unwrap();
                    if count == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..count]);
                    if request.windows(4).any(|window| window == b"\r\n\r\n") {
                        let end = request
                            .windows(4)
                            .position(|window| window == b"\r\n\r\n")
                            .unwrap()
                            + 4;
                        let headers = String::from_utf8_lossy(&request[..end]);
                        let length = headers
                            .lines()
                            .find_map(|line| line.strip_prefix("Content-Length: "))
                            .and_then(|value| value.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        if request.len() >= end + length {
                            break;
                        }
                    }
                }
                let text = String::from_utf8_lossy(&request);
                if text.starts_with("GET /mcp ") {
                    write!(stream, "HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                    continue;
                }
                let body = text.split("\r\n\r\n").nth(1).unwrap_or_default();
                let value: Value = serde_json::from_str(body).unwrap_or(Value::Null);
                let method = value["method"].as_str().unwrap_or_default().to_owned();
                methods.push(method.clone());
                if method == "tools/call" && !delayed_once {
                    delayed_once = true;
                    thread::sleep(Duration::from_millis(1500));
                }
                let (status, response_body) = if method == "initialize" {
                    (
                        "200 OK",
                        r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"fake","version":"1"}}}"#,
                    )
                } else if method == "notifications/initialized" {
                    ("202 Accepted", "")
                } else {
                    (
                        "200 OK",
                        r#"{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"reconnected"}]}}"#,
                    )
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\n{}Content-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                    if method == "initialize" {
                        "MCP-Protocol-Version: 2024-11-05\r\n"
                    } else {
                        ""
                    },
                    response_body.len()
                );
            }
            methods
        });
        let manager = McpManager {
            servers: Arc::new(vec![Arc::new(McpServer {
                name: "test".to_owned(),
                config: McpServerConfig {
                    transport: Some("http".to_owned()),
                    url: Some(format!("http://{address}/mcp")),
                    timeout_secs: Some(1),
                    ..McpServerConfig::default()
                },
                client: Mutex::new(None),
                config_error: None,
                metrics: Arc::new(McpMetrics::default()),
            })]),
            metrics: Arc::new(McpMetrics::default()),
        };
        assert!(
            manager
                .call("mcp__test__call", &json!({"name":"first","arguments":{}}))
                .is_err()
        );
        assert_eq!(
            manager
                .call("mcp__test__call", &json!({"name":"second","arguments":{}}))
                .unwrap(),
            "reconnected"
        );
        drop(manager);
        let methods = server.join().unwrap();
        assert_eq!(
            methods
                .iter()
                .filter(|method| method.as_str() == "tools/call")
                .count(),
            2
        );
        assert_eq!(
            methods
                .iter()
                .filter(|method| method.as_str() == "initialize")
                .count(),
            2
        );
    }

    #[test]
    fn http_initialize_timeout_does_not_leave_a_half_initialized_client() {
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let mut initialize_count = 0;
            let mut methods = Vec::new();
            while methods.iter().any(|method| method == "tools/list") == false {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 1024];
                loop {
                    let count = stream.read(&mut buffer).unwrap();
                    assert_ne!(count, 0, "request ended before complete body");
                    request.extend_from_slice(&buffer[..count]);
                    let Some(header_end) = request
                        .windows(4)
                        .position(|window| window == b"\r\n\r\n")
                        .map(|offset| offset + 4)
                    else {
                        continue;
                    };
                    let headers = String::from_utf8_lossy(&request[..header_end]);
                    let content_length = headers
                        .lines()
                        .find_map(|line| line.strip_prefix("Content-Length: "))
                        .and_then(|value| value.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    if request.len() >= header_end + content_length {
                        break;
                    }
                }
                let text = String::from_utf8_lossy(&request);
                if text.starts_with("GET /mcp ") {
                    stream.write_all(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                    continue;
                }
                let body = text.split("\r\n\r\n").nth(1).unwrap_or_default();
                let value: Value = serde_json::from_str(body).unwrap();
                let method = value["method"].as_str().unwrap().to_owned();
                methods.push(method.clone());
                if method == "initialize" {
                    initialize_count += 1;
                    if initialize_count == 1 {
                        thread::sleep(Duration::from_millis(1300));
                        continue;
                    }
                    let body = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"fake","version":"1"}}}"#;
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMCP-Protocol-Version: 2024-11-05\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                } else if method == "notifications/initialized" {
                    stream.write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                } else {
                    let body = r#"{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}"#;
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                }
            }
            methods
        });
        let config = McpServerConfig {
            transport: Some("http".to_owned()),
            url: Some(format!("http://{address}/mcp")),
            timeout_secs: Some(1),
            ..McpServerConfig::default()
        };
        let metrics = Arc::new(McpMetrics::default());
        assert!(McpClient::connect(&config, Arc::clone(&metrics)).is_err());
        let mut client = McpClient::connect(&config, metrics).unwrap();
        assert!(client.list_tools().unwrap().is_empty());
        drop(client);
        let methods = server.join().unwrap();
        assert_eq!(
            methods
                .iter()
                .filter(|method| method.as_str() == "initialize")
                .count(),
            2
        );
        assert_eq!(
            methods
                .iter()
                .filter(|method| method.as_str() == "notifications/initialized")
                .count(),
            1
        );
        assert_eq!(
            methods
                .iter()
                .filter(|method| method.as_str() == "tools/list")
                .count(),
            1
        );
    }

    #[test]
    fn http_invalid_content_type_and_malformed_json_fail_without_exposing_body() {
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let mut post_count = 0;
            while post_count < 4 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 1024];
                loop {
                    let count = stream.read(&mut buffer).unwrap();
                    if count == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..count]);
                    if request.windows(4).any(|window| window == b"\r\n\r\n") {
                        let end = request
                            .windows(4)
                            .position(|window| window == b"\r\n\r\n")
                            .unwrap()
                            + 4;
                        let headers = String::from_utf8_lossy(&request[..end]);
                        let length = headers
                            .lines()
                            .find_map(|line| line.strip_prefix("Content-Length: "))
                            .and_then(|value| value.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        if request.len() >= end + length {
                            break;
                        }
                    }
                }
                let text = String::from_utf8_lossy(&request);
                if text.starts_with("GET /mcp ") {
                    write!(stream, "HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                    continue;
                }
                post_count += 1;
                let request_body = text.split("\r\n\r\n").nth(1).unwrap_or_default();
                let value: Value = serde_json::from_str(request_body).unwrap_or(Value::Null);
                let method = value["method"].as_str().unwrap_or_default();
                if method == "initialize" {
                    let response = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"fake","version":"1"}}}"#;
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMCP-Protocol-Version: 2024-11-05\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
                } else if method == "notifications/initialized" {
                    write!(
                        stream,
                        "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .unwrap();
                } else if value["params"]["arguments"]["name"] == "bad-content" {
                    let response = "private-content-type-body";
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
                } else {
                    let response = "private-malformed-json-body";
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
                }
            }
        });
        let config = McpServerConfig {
            transport: Some("http".into()),
            url: Some(format!("http://{address}/mcp")),
            timeout_secs: Some(2),
            ..McpServerConfig::default()
        };
        let manager = McpManager {
            servers: Arc::new(vec![Arc::new(McpServer {
                name: "test".into(),
                config,
                client: Mutex::new(None),
                config_error: None,
                metrics: Arc::new(McpMetrics::default()),
            })]),
            metrics: Arc::new(McpMetrics::default()),
        };
        let content_error = manager
            .call(
                "mcp__test__call",
                &json!({"name":"tool","arguments":{"name":"bad-content"}}),
            )
            .unwrap_err()
            .to_string();
        assert!(content_error.contains("not JSON") || content_error.contains("content type"));
        assert!(!content_error.contains("private-content-type-body"));
        let json_error = manager
            .call(
                "mcp__test__call",
                &json!({"name":"tool","arguments":{"name":"bad-json"}}),
            )
            .unwrap_err()
            .to_string();
        assert!(json_error.contains("not JSON"));
        assert!(!json_error.contains("private-malformed-json-body"));
        assert_eq!(manager.metrics().transport_failures, 2);
        drop(manager);
        server.join().unwrap();
    }

    #[test]
    fn talks_to_the_fake_stdio_server() {
        if std::process::Command::new("python3")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/fake_mcp_server.py");
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".blora")).unwrap();
        std::fs::write(
            dir.path().join(".blora/mcp.json"),
            serde_json::to_string(&json!({
                "servers": {
                    "default": {
                        "command": "python3",
                        "args": [script.display().to_string()]
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let manager = McpManager::load(dir.path()).unwrap();
        let tools = manager.tool_declarations();
        let echo = tools
            .iter()
            .find(|tool| tool.name == "mcp__echo")
            .expect("echo tool");
        assert!(echo.description.contains("Echo"));
        let result = manager.call("mcp__echo", &json!({"text": "hi"})).unwrap();
        assert_eq!(result, "hi");
        let error = manager
            .call("mcp__error", &json!({}))
            .unwrap_err()
            .to_string();
        assert!(error.contains("MCP tool error failed"));
        assert!(!error.contains("private-test-token"));
        let metrics = manager.metrics();
        assert_eq!(metrics.calls, 2);
        assert_eq!(metrics.failures, 1);
        assert!(
            manager
                .list_resources(None)
                .unwrap()
                .contains("fake://readme")
        );
        assert!(
            manager
                .read_resource("default", "fake://readme")
                .unwrap()
                .contains("fake MCP resource")
        );
        assert!(manager.list_prompts(None).unwrap().contains("greet"));
        assert!(
            manager
                .get_prompt("default", "greet", &json!({"name": "Ada"}))
                .unwrap()
                .contains("Hello, Ada!")
        );
    }

    #[test]
    fn stdio_server_crash_reconnects_on_the_next_call_without_replaying_the_failed_call() {
        if std::process::Command::new("python3")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/fake_mcp_server.py");
        let dir = tempfile::tempdir().unwrap();
        let manager = McpManager {
            metrics: Arc::new(McpMetrics::default()),
            servers: Arc::new(vec![Arc::new(McpServer {
                name: "crashing".to_owned(),
                config: McpServerConfig {
                    command: Some("python3".to_owned()),
                    args: vec![script.display().to_string()],
                    env: BTreeMap::from([
                        ("BLORA_FAKE_MCP_EXIT_AFTER".to_owned(), "3".to_owned()),
                        (
                            "BLORA_FAKE_MCP_CRASH_MARKER".to_owned(),
                            dir.path().join("crashed").to_string_lossy().into_owned(),
                        ),
                    ]),
                    cwd: Some(dir.path().to_string_lossy().into_owned()),
                    ..McpServerConfig::default()
                },
                client: Mutex::new(None),
                metrics: Arc::new(McpMetrics::default()),
                config_error: None,
            })]),
        };

        let first = manager.call("mcp__crashing__echo", &json!({"text": "first"}));
        assert!(first.is_err());
        assert_eq!(
            manager
                .call("mcp__crashing__echo", &json!({"text": "second"}))
                .unwrap(),
            "second"
        );
    }

    #[test]
    fn stdio_timeout_discards_the_dead_process_and_reconnects_on_the_next_call() {
        if std::process::Command::new("python3")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/fake_mcp_server.py");
        let dir = tempfile::tempdir().unwrap();
        let manager = McpManager {
            metrics: Arc::new(McpMetrics::default()),
            servers: Arc::new(vec![Arc::new(McpServer {
                name: "slow".to_owned(),
                config: McpServerConfig {
                    command: Some("python3".to_owned()),
                    args: vec![script.display().to_string()],
                    env: BTreeMap::from([
                        (
                            "BLORA_FAKE_MCP_DELAY_METHOD".to_owned(),
                            "tools/call".to_owned(),
                        ),
                        ("BLORA_FAKE_MCP_DELAY_SECS".to_owned(), "2".to_owned()),
                        (
                            "BLORA_FAKE_MCP_DELAY_MARKER".to_owned(),
                            dir.path().join("delayed").to_string_lossy().into_owned(),
                        ),
                    ]),
                    timeout_secs: Some(1),
                    ..McpServerConfig::default()
                },
                client: Mutex::new(None),
                metrics: Arc::new(McpMetrics::default()),
                config_error: None,
            })]),
        };

        let first = manager.call("mcp__slow__echo", &json!({"text": "first"}));
        assert!(first.unwrap_err().to_string().contains("timed out"));
        assert_eq!(
            manager
                .call("mcp__slow__echo", &json!({"text": "second"}))
                .unwrap(),
            "second"
        );
    }

    #[test]
    fn stdio_notifications_do_not_replace_the_pending_response() {
        if std::process::Command::new("python3")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/fake_mcp_server.py");
        let manager = McpManager {
            metrics: Arc::new(McpMetrics::default()),
            servers: Arc::new(vec![Arc::new(McpServer {
                name: "notifying".to_owned(),
                config: McpServerConfig {
                    command: Some("python3".to_owned()),
                    args: vec![script.display().to_string()],
                    env: BTreeMap::from([(
                        "BLORA_FAKE_MCP_NOTIFY_METHOD".to_owned(),
                        "tools/call".to_owned(),
                    )]),
                    ..McpServerConfig::default()
                },
                client: Mutex::new(None),
                metrics: Arc::new(McpMetrics::default()),
                config_error: None,
            })]),
        };
        assert_eq!(
            manager
                .call("mcp__notifying__echo", &json!({"text": "response"}))
                .unwrap(),
            "response"
        );
    }

    #[test]
    fn oversized_stdio_response_discards_process_and_next_call_reconnects() {
        if std::process::Command::new("python3")
            .arg("--version")
            .output()
            .is_err()
        {
            return;
        }
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/fake_mcp_server.py");
        let dir = tempfile::tempdir().unwrap();
        let manager = McpManager {
            metrics: Arc::new(McpMetrics::default()),
            servers: Arc::new(vec![Arc::new(McpServer {
                name: "large".to_owned(),
                config: McpServerConfig {
                    command: Some("python3".to_owned()),
                    args: vec![script.display().to_string()],
                    env: BTreeMap::from([
                        (
                            "BLORA_FAKE_MCP_OVERSIZED_METHOD".to_owned(),
                            "tools/call".to_owned(),
                        ),
                        (
                            "BLORA_FAKE_MCP_OVERSIZED_MARKER".to_owned(),
                            dir.path().join("oversized").to_string_lossy().into_owned(),
                        ),
                    ]),
                    ..McpServerConfig::default()
                },
                client: Mutex::new(None),
                metrics: Arc::new(McpMetrics::default()),
                config_error: None,
            })]),
        };
        assert!(
            manager
                .call("mcp__large__echo", &json!({"text": "first"}))
                .unwrap_err()
                .to_string()
                .contains("exceeded 4 MiB")
        );
        assert_eq!(
            manager
                .call("mcp__large__echo", &json!({"text": "second"}))
                .unwrap(),
            "second"
        );
    }

    #[test]
    fn dropping_manager_reaps_stdio_server_process() {
        if !cfg!(unix) {
            return;
        }
        let manager = McpManager {
            metrics: Arc::new(McpMetrics::default()),
            servers: Arc::new(vec![Arc::new(McpServer {
                name: "sleepy".to_owned(),
                config: McpServerConfig {
                    command: Some("sh".to_owned()),
                    args: vec![
                        "-c".to_owned(),
                        "while IFS= read -r line; do printf '%s\\n' \"$line\"; done".to_owned(),
                    ],
                    ..McpServerConfig::default()
                },
                client: Mutex::new(None),
                metrics: Arc::new(McpMetrics::default()),
                config_error: None,
            })]),
        };
        let pid = {
            let server = manager.server("sleepy").unwrap();
            server
                .with_client(|client| Ok(client.process_id().unwrap()))
                .unwrap()
        };
        drop(manager);
        let output = Command::new("sh")
            .args(["-c", &format!("kill -0 {pid} 2>/dev/null")])
            .status()
            .unwrap();
        assert!(!output.success());
    }

    #[test]
    fn loads_configured_servers_and_honours_enabled() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".blora")).unwrap();
        std::fs::write(
            dir.path().join(".blora/mcp.json"),
            r#"{"servers":{"a":{"command":"echo"},"b":{"transport":"http","url":"http://example.test","enabled":false}}}"#,
        )
        .unwrap();
        let manager = McpManager::load(dir.path()).unwrap();
        assert_eq!(manager.servers.len(), 1);
        assert_eq!(manager.servers[0].name, "a");
    }

    #[test]
    fn validates_custom_server_configuration() {
        for (name, config) in [
            ("BadName", json!({"command":"echo"})),
            ("missing", json!({"transport":"stdio"})),
            (
                "unknown",
                json!({"transport":"ws","url":"wss://mcp.example.test"}),
            ),
            ("timeout", json!({"command":"echo","timeout_secs":0})),
            (
                "bad_tool_policy",
                json!({"command":"echo","tools":{"bad__name":"deny"}}),
            ),
            ("http", json!({"transport":"http","url":"file:///tmp/mcp"})),
            (
                "header_injection",
                json!({"transport":"http","url":"https://mcp.example.test","headers":{"Authorization":"Bearer token\r\nX-Injected: yes"}}),
            ),
            ("extra", json!({"command":"echo","surprise":true})),
        ] {
            let parsed = serde_json::from_value::<McpServerConfig>(config);
            match parsed {
                Ok(config) => assert!(config.validate(name).is_err(), "{name}"),
                Err(_) => assert_eq!(name, "extra"),
            }
        }
        assert!(
            McpServerConfig {
                transport: Some("http".to_owned()),
                url: Some("https://mcp.example.test/rpc".to_owned()),
                ..McpServerConfig::default()
            }
            .validate("valid_1")
            .is_ok()
        );
    }

    #[test]
    fn invalid_named_server_is_reported_in_status_without_connection() {
        let directory = tempfile::tempdir().unwrap();
        let config = directory.path().join("mcp.json");
        std::fs::write(
            &config,
            r#"{"servers":{"broken":{"command":"echo","timeout_secs":0}}}"#,
        )
        .unwrap();
        let manager = McpManager::load_with(directory.path(), Some(&config), false, false).unwrap();
        let statuses = manager.server_statuses();
        assert_eq!(statuses.len(), 1);
        assert!(!statuses[0].connected);
        assert!(
            statuses[0]
                .error
                .as_deref()
                .is_some_and(|error| error.contains("timeout_secs"))
        );
        assert!(manager.tool_declarations().is_empty());
    }

    #[test]
    fn invalid_and_symlinked_config_files_are_reported_without_loading_servers() {
        let directory = tempfile::tempdir().unwrap();
        let malformed = directory.path().join("malformed.json");
        std::fs::write(&malformed, r#"{\"token\":\"private-test-token\", broken}"#).unwrap();
        let manager = McpManager::load_with(directory.path(), Some(&malformed), false, false)
            .expect("invalid config should remain visible in status");
        let status = manager.server_statuses().remove(0);
        let error = status.error.unwrap();
        assert!(error.contains("not valid JSON"));
        assert!(!error.contains("private-test-token"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let target = directory.path().join("target.json");
            let link = directory.path().join("linked.json");
            std::fs::write(&target, r#"{\"servers\":{}}"#).unwrap();
            symlink(&target, &link).unwrap();
            let manager = McpManager::load_with(directory.path(), Some(&link), false, false)
                .expect("symlink error should remain visible in status");
            let statuses = manager.server_statuses();
            let error = statuses[0].error.as_deref().unwrap();
            assert!(error.contains("symlink"));
            assert!(!error.contains("linked.json"));
        }
    }

    #[test]
    fn status_errors_redact_common_credential_values() {
        let error = sanitize_status_error(
            "request failed Authorization: Bearer abc123 token=xyz api_key=secret",
        );
        assert!(!error.contains("abc123"));
        assert!(!error.contains("xyz"));
        assert!(!error.contains("secret"));
        assert!(error.contains("[redacted]"));
    }

    #[test]
    fn explicit_mcp_config_overrides_workspace_server_by_name() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("workspace");
        let explicit = dir.path().join("explicit.json");
        std::fs::create_dir_all(workspace.join(".blora")).unwrap();
        std::fs::write(
            workspace.join(".blora/mcp.json"),
            r#"{"servers":{"shared":{"command":"workspace-server"},"workspace-only":{"command":"workspace"}}}"#,
        )
        .unwrap();
        std::fs::write(
            &explicit,
            r#"{"servers":{"shared":{"command":"explicit-server"},"explicit-only":{"command":"explicit"}}}"#,
        )
        .unwrap();
        let manager = McpManager::load_with(&workspace, Some(&explicit), true, false).unwrap();
        assert_eq!(
            manager.server_names(),
            ["explicit-only", "shared", "workspace-only"]
        );
        assert_eq!(
            manager.server("shared").unwrap().config.command.as_deref(),
            Some("explicit-server")
        );
    }

    #[test]
    fn config_sources_override_per_server_name_and_keep_other_servers() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("workspace");
        let home = dir.path().join("home");
        std::fs::create_dir_all(workspace.join(".blora")).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        let explicit = dir.path().join("explicit.json");
        std::fs::write(
            &explicit,
            r#"{"servers":{"shared":{"command":"explicit"},"explicit":{"command":"echo"}}}"#,
        )
        .unwrap();
        std::fs::write(
            workspace.join(".blora/mcp.json"),
            r#"{"servers":{"shared":{"command":"workspace"},"workspace":{"command":"echo"}}}"#,
        )
        .unwrap();
        std::fs::write(
            home.join("mcp.json"),
            r#"{"servers":{"shared":{"command":"user"},"user":{"command":"echo"}}}"#,
        )
        .unwrap();
        let manager = McpManager::load_with(&workspace, Some(&explicit), true, false).unwrap();
        assert_eq!(
            manager.server_names(),
            vec!["explicit", "shared", "workspace"]
        );
        assert_eq!(
            manager.server("shared").unwrap().config.command.as_deref(),
            Some("explicit")
        );
    }

    #[test]
    fn read_only_server_requires_the_tool_to_be_in_the_server_catalog() {
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/fake_mcp_server.py");
        let manager = McpManager {
            metrics: Arc::new(McpMetrics::default()),
            servers: Arc::new(vec![Arc::new(McpServer {
                name: "query".to_owned(),
                config: McpServerConfig {
                    command: Some("python3".to_owned()),
                    args: vec![script.display().to_string()],
                    read_only: true,
                    ..McpServerConfig::default()
                },
                client: Mutex::new(None),
                metrics: Arc::new(McpMetrics::default()),
                config_error: None,
            })]),
        };
        assert!(manager.server_tool_is_explicitly_read_only("mcp__query__echo"));
        assert!(!manager.server_tool_is_explicitly_read_only("mcp__query__missing"));
    }

    #[test]
    fn tool_effects_are_exact_and_unknown_tools_default_to_write() {
        let manager = McpManager {
            metrics: Arc::new(McpMetrics::default()),
            servers: Arc::new(vec![Arc::new(McpServer {
                name: "remote".to_owned(),
                config: McpServerConfig {
                    effects: BTreeMap::from([
                        ("lookup".to_owned(), McpToolEffect::Read),
                        ("publish".to_owned(), McpToolEffect::External),
                    ]),
                    ..McpServerConfig::default()
                },
                client: Mutex::new(None),
                metrics: Arc::new(McpMetrics::default()),
                config_error: None,
            })]),
        };
        assert!(manager.server_tool_is_read_only("mcp__remote__lookup"));
        assert!(!manager.server_tool_is_read_only("mcp__remote__publish"));
        assert!(!manager.server_tool_is_read_only("mcp__remote__unknown"));
    }

    #[test]
    fn splits_namespaced_tool_names() {
        let manager = McpManager {
            metrics: Arc::new(McpMetrics::default()),
            servers: Arc::new(vec![Arc::new(McpServer {
                name: "github".to_owned(),
                config: McpServerConfig::default(),
                client: Mutex::new(None),
                metrics: Arc::new(McpMetrics::default()),
                config_error: None,
            })]),
        };
        let (server, tool) = manager.split_tool_name("mcp__github__list_issues").unwrap();
        assert_eq!(server, "github");
        assert_eq!(tool, "list_issues");
    }

    #[test]
    fn tool_policy_overrides_server_default() {
        let manager = McpManager {
            metrics: Arc::new(McpMetrics::default()),
            servers: Arc::new(vec![Arc::new(McpServer {
                name: "remote".to_owned(),
                config: McpServerConfig {
                    policy: McpToolPolicy::Ask,
                    tools: [("read".to_owned(), McpToolPolicy::Allow)]
                        .into_iter()
                        .collect(),
                    ..McpServerConfig::default()
                },
                client: Mutex::new(None),
                metrics: Arc::new(McpMetrics::default()),
                config_error: None,
            })]),
        };
        assert_eq!(
            manager.tool_policy("mcp__remote__write"),
            McpToolPolicy::Ask
        );
        assert_eq!(
            manager.tool_policy("mcp__remote__read"),
            McpToolPolicy::Allow
        );
        assert_eq!(
            manager.tool_policy("mcp__remote__missing"),
            McpToolPolicy::Ask
        );
    }
}
