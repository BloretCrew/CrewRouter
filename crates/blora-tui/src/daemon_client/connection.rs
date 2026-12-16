// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Daemon discovery validation and protocol handshake.

use super::*;
use std::time::Duration;

pub(super) const API_VERSION: u64 = 1;

#[derive(Deserialize)]
struct Discovery {
    endpoint: String,
    protocol_version: u64,
    instance_id: Option<String>,
}

pub(super) fn connect_discovered(home: &Path) -> Result<DaemonClient, DaemonClientError> {
    let discovery_path = home.join("daemon.json");
    let metadata = std::fs::symlink_metadata(&discovery_path)
        .map_err(|error| DaemonClientError::Transport(error.to_string()))?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(DaemonClientError::Decode(
            "daemon discovery must be a regular non-symlink file".to_owned(),
        ));
    }
    let discovery: Discovery = serde_json::from_slice(
        &std::fs::read(&discovery_path)
            .map_err(|error| DaemonClientError::Transport(error.to_string()))?,
    )
    .map_err(|error| DaemonClientError::Decode(error.to_string()))?;
    if discovery.protocol_version != API_VERSION {
        return Err(DaemonClientError::VersionMismatch {
            expected: API_VERSION,
            actual: discovery.protocol_version,
        });
    }
    let endpoint: SocketAddr = discovery
        .endpoint
        .parse()
        .map_err(|error| DaemonClientError::Decode(format!("invalid daemon endpoint: {error}")))?;
    if !endpoint.ip().is_loopback() {
        return Err(DaemonClientError::NonLoopback);
    }
    let token_path = home.join("daemon.control");
    let token_metadata = std::fs::symlink_metadata(&token_path)
        .map_err(|error| DaemonClientError::Transport(error.to_string()))?;
    if token_metadata.file_type().is_symlink() || !token_metadata.is_file() {
        return Err(DaemonClientError::Decode(
            "daemon control token must be a regular non-symlink file".to_owned(),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if token_metadata.permissions().mode() & 0o077 != 0 {
            return Err(DaemonClientError::Decode(
                "daemon control token permissions are too broad".to_owned(),
            ));
        }
    }
    #[cfg(windows)]
    {
        blora_types::restrict_private_path(home, true)
            .and_then(|()| blora_types::restrict_private_path(&token_path, false))
            .map_err(|error| DaemonClientError::Decode(error.to_string()))?;
    }
    let probe = DaemonClient::connect(endpoint)?;
    let probe_connection = probe.connection_snapshot();
    if discovery.instance_id.is_some() && discovery.instance_id != probe_connection.instance_id {
        return Err(DaemonClientError::Decode(
            "daemon discovery does not match the listening instance".to_owned(),
        ));
    }
    let token = std::fs::read_to_string(token_path)
        .map_err(|error| DaemonClientError::Transport(error.to_string()))?;
    if discovery.instance_id.is_some() {
        return Ok(DaemonClient {
            connection: std::sync::Arc::new(std::sync::RwLock::new(Connection {
                bearer_token: Some(token.clone()),
                control_token: Some(token),
                ..probe_connection
            })),
            home: Some(home.to_path_buf()),
            ..probe
        });
    }
    let mut client = connect_with_tokens(endpoint, Some(token.clone()), Some(token))?;
    client.home = Some(home.to_path_buf());
    Ok(client)
}

pub(super) fn connect_with_tokens(
    endpoint: SocketAddr,
    bearer_token: Option<String>,
    control_token: Option<String>,
) -> Result<DaemonClient, DaemonClientError> {
    if !endpoint.ip().is_loopback() {
        return Err(DaemonClientError::NonLoopback);
    }
    let client = DaemonClient {
        connection: std::sync::Arc::new(std::sync::RwLock::new(Connection {
            base_url: format!("http://{endpoint}"),
            bearer_token,
            control_token,
            ..Connection::default()
        })),
        agent: ureq::AgentBuilder::new()
            .redirects(0)
            .timeout_connect(Duration::from_secs(2))
            .timeout_read(Duration::from_secs(30))
            .build(),
        home: None,
    };
    let health: Health = client.get_json("/health")?;
    if health.protocol_version != API_VERSION {
        return Err(DaemonClientError::VersionMismatch {
            expected: API_VERSION,
            actual: health.protocol_version,
        });
    }
    if health.service != "blora-daemon" || health.status != "ready" {
        return Err(DaemonClientError::Decode(
            "unexpected daemon health response".to_owned(),
        ));
    }
    let required = [
        "sessions.read",
        "sessions.create",
        "sessions.search",
        "sessions.previews",
        "events.history",
        "clients.lease",
        "runs.recovery_checklist",
    ];
    let missing = required
        .iter()
        .filter(|capability| !health.capabilities.iter().any(|item| item == **capability))
        .copied()
        .collect::<Vec<_>>();
    if !missing.is_empty() {
        return Err(DaemonClientError::Decode(format!(
            "daemon lacks required capabilities: {}",
            missing.join(", ")
        )));
    }
    let mut connection = client
        .connection
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    connection.instance_id = health.instance_id;
    connection.capabilities = health.capabilities;
    drop(connection);
    Ok(client)
}
