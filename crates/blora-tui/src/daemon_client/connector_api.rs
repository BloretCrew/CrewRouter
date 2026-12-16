// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Built-in CrewRouter connector status and pairing endpoints on the daemon.

use super::*;

#[derive(Debug, Clone, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorStatus {
    #[serde(default)]
    pub paired: bool,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub connected: bool,
    #[serde(default)]
    pub connector_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub server: Option<String>,
    #[serde(default)]
    pub ws_url: Option<String>,
    #[serde(default)]
    pub token_preview: Option<String>,
    #[serde(default)]
    pub paired_at: Option<String>,
    #[serde(default)]
    pub connected_at: Option<String>,
    #[serde(default)]
    pub last_heartbeat_at: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub reconnect_attempt: u32,
    #[serde(default)]
    pub config_path: String,
}

impl DaemonClient {
    fn require_connector_capability(
        &self,
        capability: &'static str,
    ) -> Result<(), DaemonClientError> {
        if self.supports(capability) {
            Ok(())
        } else {
            Err(DaemonClientError::UnsupportedCapability { capability })
        }
    }

    pub fn connector_status(&self) -> Result<ConnectorStatus, DaemonClientError> {
        self.require_connector_capability("connector.status")?;
        self.get_json("/api/connector/status")
    }

    pub fn connector_pair(
        &self,
        server: &str,
        code: &str,
        name: Option<&str>,
    ) -> Result<ConnectorStatus, DaemonClientError> {
        self.require_connector_capability("connector.pair")?;
        self.post_json(
            "/api/connector/pair",
            &serde_json::json!({
                "server": server,
                "code": code,
                "name": name,
            }),
        )
    }

    pub fn connector_reconnect(&self) -> Result<ConnectorStatus, DaemonClientError> {
        self.require_connector_capability("connector.reconnect")?;
        self.post_empty_json("/api/connector/reconnect")
    }

    /// Hand credentials obtained from an OAuth connector enrollment to the
    /// daemon so it writes `connector.json` and starts the WebSocket.
    pub fn connector_import(
        &self,
        server: &str,
        connector_id: &str,
        token: &str,
        ws_url: Option<&str>,
        name: Option<&str>,
    ) -> Result<ConnectorStatus, DaemonClientError> {
        self.require_connector_capability("connector.import")?;
        self.post_json(
            "/api/connector/import",
            &serde_json::json!({
                "server": server,
                "connectorId": connector_id,
                "token": token,
                "wsUrl": ws_url,
                "name": name,
            }),
        )
    }

    /// Take the remote connection offline but keep credentials.
    pub fn connector_pause(&self) -> Result<ConnectorStatus, DaemonClientError> {
        self.require_connector_capability("connector.pause")?;
        self.post_empty_json("/api/connector/pause")
    }

    pub fn connector_unpair(&self) -> Result<ConnectorStatus, DaemonClientError> {
        self.require_connector_capability("connector.unpair")?;
        self.delete_json("/api/connector/pair")
    }
}
