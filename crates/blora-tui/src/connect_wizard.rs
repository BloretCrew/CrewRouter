// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! `/connect` CrewRouter connector wizard state, daemon sync, pointer, and key handling.

use super::daemon_client::{ConnectorStatus, DaemonClient, DaemonClientError};
use super::dialogs::DialogId;
use super::view::{
    ConnectAction, ConnectDialog, ConnectOutcome, ConnectOverviewActionId, ConnectWizardStep, Hit,
};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectorConfigFile {
    #[serde(default)]
    server: Option<String>,
    #[serde(default)]
    ws_url: Option<String>,
    #[serde(default)]
    connector_id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    token: Option<String>,
    #[serde(default)]
    paired_at: Option<String>,
}

pub(super) fn redact_token(token: &str) -> String {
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

pub(super) fn resolve_config_path() -> PathBuf {
    if let Some(p) = std::env::var_os("BLORA_CONNECTOR_CONFIG").filter(|v| !v.is_empty()) {
        return PathBuf::from(p);
    }
    home_dir()
        .join(".config")
        .join("blora")
        .join("connector.json")
}

pub(super) fn validate_server_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("服务端地址不能为空".to_owned());
    }
    if trimmed.contains('?') || trimmed.contains('#') || trimmed.contains('@') {
        return Err("服务端地址不能包含凭据、查询参数或片段".to_owned());
    }
    let (scheme, rest) = trimmed
        .split_once("://")
        .ok_or_else(|| "服务端地址必须包含 https://".to_owned())?;
    let host_port = rest.split('/').next().unwrap_or("");
    if host_port.is_empty() || rest.contains('/') {
        return Err("请输入纯源站地址，例如 https://crewrouter.com".to_owned());
    }
    let host = if let Some(inner) = host_port.strip_prefix('[') {
        inner
            .split(']')
            .next()
            .map(|h| format!("[{h}]"))
            .unwrap_or_default()
    } else {
        host_port.split(':').next().unwrap_or("").to_owned()
    };
    let is_loopback_http = scheme.eq_ignore_ascii_case("http")
        && (host == "127.0.0.1"
            || host == "[::1]"
            || host == "::1"
            || host.eq_ignore_ascii_case("localhost"));
    if !scheme.eq_ignore_ascii_case("https") && !is_loopback_http {
        return Err("服务端地址必须使用 https://（仅回环调试允许 http://127.0.0.1）".to_owned());
    }
    Ok(format!("{}://{}", scheme.to_ascii_lowercase(), host_port))
}

fn read_config_file(config_path: &Path) -> Result<Option<ConnectorConfigFile>, String> {
    let meta = match fs::symlink_metadata(config_path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("读取配置失败: {err}")),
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
    let raw = fs::read_to_string(config_path).map_err(|e| format!("读取配置失败: {e}"))?;
    let parsed: ConnectorConfigFile =
        serde_json::from_str(&raw).map_err(|e| format!("解析配置失败: {e}"))?;
    Ok(Some(parsed))
}

pub(super) fn local_hostname() -> String {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .unwrap_or_else(|_| "blora-workstation".to_owned())
}

/// Connector already registered on this machine, used to replace instead of
/// duplicating the device on the next login.
pub(super) fn existing_connector_id() -> Option<String> {
    read_config_file(&resolve_config_path())
        .ok()
        .flatten()
        .and_then(|config| config.connector_id)
        .filter(|id| !id.is_empty())
}

fn write_connector_config(
    server: &str,
    name: &str,
    enrollment: &blora_crewrouter::ConnectorEnrollment,
) -> Result<(), String> {
    let path = resolve_config_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| format!("创建配置目录失败: {err}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }
    let config = ConnectorConfigFile {
        server: Some(server.to_owned()),
        ws_url: Some(enrollment.ws_url.clone()),
        connector_id: Some(enrollment.connector_id.clone()),
        name: Some(name.to_owned()),
        token: Some(enrollment.token.clone()),
        paired_at: Some(chrono::Utc::now().to_rfc3339()),
    };
    let mut payload =
        serde_json::to_string_pretty(&config).map_err(|err| format!("序列化配置失败: {err}"))?;
    payload.push('\n');
    fs::write(&path, payload).map_err(|err| format!("写入配置失败: {err}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
            .map_err(|err| format!("设置 0600 权限失败: {err}"))?;
    }
    Ok(())
}

/// Persist connector credentials obtained from an OAuth enrollment. Prefer the
/// daemon (it owns `connector.json` and the WebSocket); without a daemon, or
/// when the running daemon cannot import, write the file directly so a later
/// daemon start picks it up. The enrollment token is only issued once, so every
/// failure path must either persist it or surface it before the value is lost.
pub(super) fn import_enrollment(
    client: Option<&DaemonClient>,
    server: &str,
    enrollment: &blora_crewrouter::ConnectorEnrollment,
) -> Result<String, String> {
    if let Some(client) = client {
        match client.connector_import(
            server,
            &enrollment.connector_id,
            &enrollment.token,
            Some(&enrollment.ws_url),
            Some(&local_hostname()),
        ) {
            Ok(snapshot) => {
                return Ok(if snapshot.connected {
                    format!("远程连接已建立（{}）", snapshot.state)
                } else {
                    format!(
                        "连接器已注册，后台服务正在连接（{}）；通常几秒内自动上线，可稍后在 `/connect` 页查看",
                        snapshot.state
                    )
                });
            }
            Err(error) if error.connector_import_unavailable() => {
                write_connector_config(server, &local_hostname(), enrollment)
                    .map_err(|write_error| format!("{error}；连接器凭据保存失败：{write_error}"))?;
                return Ok("连接器凭据已保存；重启后台服务（运行 `blora daemon stop` 后重新打开 `blora`）后自动连接".to_owned());
            }
            Err(error) => return Err(connector_error_text(&error)),
        }
    }
    write_connector_config(server, &local_hostname(), enrollment)?;
    Ok("远程连接配置已保存；启动后台服务（blora daemon start）后生效".to_owned())
}

pub(super) fn open_connect_dialog(client: Option<&DaemonClient>) -> ConnectDialog {
    let config_path = resolve_config_path();
    let mut dialog = ConnectDialog {
        step: ConnectWizardStep::Overview,
        server_input: "https://crewrouter.com".to_owned(),
        code_input: String::new(),
        name_input: String::new(),
        section: crate::view::ConnectSection::Model,
        selected_action: 0,
        selected_model_action: 0,
        model_connected: false,
        model_base_url: None,
        model_has_api_key: false,
        model_has_oauth: false,
        model_needs_login: false,
        outcome: None,
        paired: false,
        state: "unpaired".to_owned(),
        connected: false,
        connector_id: None,
        connector_name: None,
        server_url: None,
        token_preview: None,
        connected_at: None,
        last_heartbeat_at: None,
        reconnect_attempt: 0,
        config_path: config_path.display().to_string(),
        busy: false,
        daemon_attached: client.is_some(),
        error: None,
        notice: None,
        fullscreen: false,
        minimized: false,
    };
    refresh_model_state(&mut dialog);
    refresh_connect_dialog(&mut dialog, client);
    dialog
}

/// Mirror `crewrouter.json` into the dialog's model half.
pub(super) fn refresh_model_state(dialog: &mut ConnectDialog) {
    match blora_crewrouter::load_connection() {
        Ok(Some(connection)) => {
            dialog.model_connected = true;
            dialog.model_base_url = Some(connection.base_url);
            dialog.model_has_api_key = !connection.api_key.is_empty();
            dialog.model_has_oauth = connection.oauth.is_some();
            dialog.model_needs_login = connection.api_key.is_empty()
                && connection.oauth.as_ref().is_none_or(|oauth| {
                    oauth.access_token.is_empty()
                        && oauth
                            .refresh_token
                            .as_deref()
                            .is_none_or(|token| token.is_empty())
                });
        }
        Ok(None) => {
            dialog.model_connected = false;
            dialog.model_base_url = None;
            dialog.model_has_api_key = false;
            dialog.model_has_oauth = false;
            dialog.model_needs_login = false;
        }
        Err(error) => {
            dialog.model_connected = false;
            dialog.model_needs_login = false;
            if dialog.error.is_none() {
                dialog.error = Some(format!("读取 CrewRouter 模型配置失败：{error}"));
            }
        }
    }
    dialog.clamp_selection();
}

pub(super) fn apply_connector_status(dialog: &mut ConnectDialog, snap: &ConnectorStatus) {
    dialog.paired = snap.paired;
    dialog.state = snap.state.clone();
    dialog.connected = snap.connected;
    dialog.connector_id = snap.connector_id.clone();
    dialog.connector_name = snap.name.clone();
    dialog.server_url = snap.server.clone().or_else(|| snap.ws_url.clone());
    if let Some(srv) = snap.server.as_deref()
        && !srv.is_empty()
    {
        dialog.server_input = srv.to_owned();
    }
    dialog.token_preview = snap.token_preview.clone();
    dialog.connected_at = snap.connected_at.clone();
    dialog.last_heartbeat_at = snap.last_heartbeat_at.clone();
    dialog.reconnect_attempt = snap.reconnect_attempt;
    if !snap.config_path.is_empty() {
        dialog.config_path = snap.config_path.clone();
    }
    dialog.error = snap.last_error.clone();
    dialog.clamp_selection();
}

fn unsupported_connector_message() -> String {
    "后台服务版本过旧，不支持 CrewRouter 连接器；请重启后台服务（运行 `blora daemon stop` 后重新打开 `blora`）再试".to_owned()
}

fn connector_error_text(err: &DaemonClientError) -> String {
    match err {
        DaemonClientError::UnsupportedCapability { .. } => unsupported_connector_message(),
        _ => err.to_string(),
    }
}

pub(super) fn refresh_connect_dialog(dialog: &mut ConnectDialog, client: Option<&DaemonClient>) {
    dialog.daemon_attached = client.is_some();
    if let Some(client) = client {
        match client.connector_status() {
            Ok(snap) => {
                apply_connector_status(dialog, &snap);
            }
            Err(err) => {
                dialog.error = Some(format!(
                    "获取后台连接器状态失败: {}",
                    connector_error_text(&err)
                ));
            }
        }
        return;
    }

    let config_path = PathBuf::from(&dialog.config_path);
    match read_config_file(&config_path) {
        Ok(Some(cfg)) if cfg.token.as_deref().is_some_and(|t| !t.is_empty()) => {
            dialog.paired = true;
            dialog.state = "offline".to_owned();
            dialog.connected = false;
            dialog.connector_id = cfg.connector_id;
            dialog.connector_name = cfg.name;
            dialog.server_url = cfg.server.clone().or(cfg.ws_url);
            if let Some(srv) = cfg.server {
                dialog.server_input = srv;
            }
            dialog.token_preview = cfg.token.as_deref().map(redact_token);
            dialog.error = None;
        }
        Ok(_) => {
            dialog.paired = false;
            dialog.state = "unpaired".to_owned();
            dialog.connected = false;
            dialog.connector_id = None;
            dialog.connector_name = None;
            dialog.server_url = None;
            dialog.token_preview = None;
            dialog.connected_at = None;
            dialog.last_heartbeat_at = None;
            dialog.reconnect_attempt = 0;
            dialog.error = None;
        }
        Err(err) => {
            dialog.paired = false;
            dialog.state = "error".to_owned();
            dialog.connected = false;
            dialog.error = Some(err);
        }
    }
    dialog.clamp_selection();
}

fn submit_pair(dialog: &mut ConnectDialog, client: Option<&DaemonClient>) -> Result<(), String> {
    let server_origin = validate_server_url(&dialog.server_input)?;
    let code = dialog.code_input.trim().to_owned();
    if code.is_empty() {
        return Err("配对码不能为空".to_owned());
    }
    let name_trimmed = dialog.name_input.trim();
    let name = if name_trimmed.is_empty() {
        None
    } else {
        Some(name_trimmed)
    };
    let Some(client) = client else {
        return Err("当前为本地直连模式，请启动后台服务后再执行配对".to_owned());
    };
    dialog.busy = true;
    let res = client.connector_pair(&server_origin, &code, name);
    dialog.busy = false;
    match res {
        Ok(snap) => {
            apply_connector_status(dialog, &snap);
            dialog.code_input.clear();
            Ok(())
        }
        Err(err) => Err(format!("配对失败: {}", connector_error_text(&err))),
    }
}

fn execute_overview_action(
    dialog: &mut ConnectDialog,
    idx: usize,
    status: &mut String,
    client: Option<&DaemonClient>,
) {
    let items = dialog.action_items();
    let Some(item) = items.get(idx).copied() else {
        return;
    };
    match dialog.section {
        crate::view::ConnectSection::Model => dialog.selected_model_action = idx,
        crate::view::ConnectSection::Remote => dialog.selected_action = idx,
    }
    dialog.error = None;
    dialog.notice = None;

    match item.id {
        ConnectOverviewActionId::Login => {
            dialog.outcome = Some(ConnectOutcome::Login);
        }
        ConnectOverviewActionId::ModelSetup => {
            dialog.outcome = Some(ConnectOutcome::OpenModelSetup { browse: false });
        }
        ConnectOverviewActionId::BrowseModels => {
            dialog.outcome = Some(ConnectOutcome::OpenModelSetup { browse: true });
        }
        ConnectOverviewActionId::ModelDisconnect => match blora_crewrouter::remove_connection() {
            Ok(()) => {
                refresh_model_state(dialog);
                let msg = "已断开 CrewRouter 模型接入".to_owned();
                dialog.notice = Some(msg.clone());
                *status = msg;
            }
            Err(error) => {
                dialog.error = Some(format!("断开模型接入失败：{error}"));
            }
        },
        ConnectOverviewActionId::Pair => {
            if client.is_some_and(|client| !client.supports("connector.pair")) {
                dialog.error = Some(unsupported_connector_message());
                return;
            }
            dialog.step = ConnectWizardStep::PairServer;
        }
        ConnectOverviewActionId::Reconnect => {
            if let Some(client) = client {
                dialog.busy = true;
                let res = client.connector_reconnect();
                dialog.busy = false;
                match res {
                    Ok(snap) => {
                        apply_connector_status(dialog, &snap);
                        let msg = "已向后台服务发起重连".to_owned();
                        dialog.notice = Some(msg.clone());
                        *status = msg;
                    }
                    Err(err) => {
                        dialog.error = Some(format!("重连失败: {}", connector_error_text(&err)));
                    }
                }
            } else {
                dialog.error = Some("当前未连接到后台服务，无法发起重连".to_owned());
            }
        }
        ConnectOverviewActionId::Refresh => {
            refresh_connect_dialog(dialog, client);
            dialog.notice = Some("已同步后台连接器状态".to_owned());
        }
        ConnectOverviewActionId::Unpair => {
            if let Some(client) = client {
                dialog.busy = true;
                let res = client.connector_unpair();
                dialog.busy = false;
                match res {
                    Ok(snap) => {
                        apply_connector_status(dialog, &snap);
                        let msg = "已断开连接并清除本机连接器凭据".to_owned();
                        dialog.notice = Some(msg.clone());
                        *status = msg;
                    }
                    Err(err) => {
                        dialog.error =
                            Some(format!("注销凭据失败: {}", connector_error_text(&err)));
                    }
                }
            } else {
                let _ = fs::remove_file(&dialog.config_path);
                refresh_connect_dialog(dialog, None);
                let msg = "已清除本机连接器凭据".to_owned();
                dialog.notice = Some(msg.clone());
                *status = msg;
            }
        }
    }
}

fn advance_wizard_step(
    dialog: &mut ConnectDialog,
    status: &mut String,
    client: Option<&DaemonClient>,
) {
    match dialog.step {
        ConnectWizardStep::Overview => {
            execute_overview_action(dialog, dialog.selected_in_section(), status, client);
        }
        ConnectWizardStep::PairServer => match validate_server_url(&dialog.server_input) {
            Ok(normalized) => {
                dialog.server_input = normalized;
                dialog.error = None;
                dialog.step = ConnectWizardStep::PairCode;
            }
            Err(err) => {
                dialog.error = Some(err);
            }
        },
        ConnectWizardStep::PairCode => {
            if dialog.code_input.trim().is_empty() {
                dialog.error = Some("请输入配对码".to_owned());
            } else {
                dialog.error = None;
                dialog.step = ConnectWizardStep::PairName;
            }
        }
        ConnectWizardStep::PairName => match submit_pair(dialog, client) {
            Ok(()) => {
                dialog.step = ConnectWizardStep::Overview;
                let msg = if dialog.connected {
                    "配对成功，连接器已在线。".to_owned()
                } else {
                    "配对成功，后台连接器正在建立在线连接。".to_owned()
                };
                dialog.notice = Some(msg.clone());
                *status = msg;
            }
            Err(err) => {
                dialog.error = Some(err);
            }
        },
    }
}

fn step_back(slot: &mut Option<ConnectDialog>, status: &mut String) {
    let Some(dialog) = slot.as_mut() else {
        return;
    };
    dialog.error = None;
    match dialog.step {
        ConnectWizardStep::Overview => {
            *slot = None;
            *status = "已关闭 CrewRouter 连接器".to_owned();
        }
        ConnectWizardStep::PairServer => {
            dialog.step = ConnectWizardStep::Overview;
        }
        ConnectWizardStep::PairCode => {
            dialog.step = ConnectWizardStep::PairServer;
        }
        ConnectWizardStep::PairName => {
            dialog.step = ConnectWizardStep::PairCode;
        }
    }
}

pub(super) fn dispatch_pointer(
    top_dialog: Option<DialogId>,
    slot: &mut Option<ConnectDialog>,
    hit: Option<&Hit>,
    status: &mut String,
    client: Option<&DaemonClient>,
) -> bool {
    if top_dialog != Some(DialogId::Connect) || slot.is_none() {
        return false;
    }
    let Some(Hit::ConnectAction(action)) = hit else {
        return false;
    };
    match *action {
        ConnectAction::OverviewRow(idx) => {
            if let Some(dialog) = slot.as_mut() {
                execute_overview_action(dialog, idx, status, client);
            }
        }
        ConnectAction::Next => {
            if let Some(dialog) = slot.as_mut() {
                advance_wizard_step(dialog, status, client);
            }
        }
        ConnectAction::Back => {
            step_back(slot, status);
        }
    }
    true
}

pub(super) fn dispatch_key(
    top_dialog: Option<DialogId>,
    slot: &mut Option<ConnectDialog>,
    key: KeyEvent,
    status: &mut String,
    client: Option<&DaemonClient>,
) -> bool {
    if top_dialog != Some(DialogId::Connect) {
        return false;
    }
    let Some(dialog) = slot.as_mut() else {
        return false;
    };

    match dialog.step {
        ConnectWizardStep::Overview => match key.code {
            KeyCode::Esc => {
                step_back(slot, status);
                true
            }
            KeyCode::Up | KeyCode::Char('k') => {
                dialog.move_selection(false);
                true
            }
            KeyCode::Down | KeyCode::Char('j') => {
                dialog.move_selection(true);
                true
            }
            KeyCode::Tab | KeyCode::BackTab => {
                dialog.toggle_section();
                dialog.clamp_selection();
                dialog.error = None;
                true
            }
            KeyCode::Enter => {
                execute_overview_action(dialog, dialog.selected_in_section(), status, client);
                true
            }
            _ => true,
        },
        ConnectWizardStep::PairServer => match key.code {
            KeyCode::Esc => {
                step_back(slot, status);
                true
            }
            KeyCode::Enter => {
                advance_wizard_step(dialog, status, client);
                true
            }
            KeyCode::Char('u') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                dialog.server_input.clear();
                true
            }
            KeyCode::Backspace => {
                dialog.server_input.pop();
                true
            }
            KeyCode::Char(c) if !c.is_control() => {
                dialog.server_input.push(c);
                true
            }
            _ => true,
        },
        ConnectWizardStep::PairCode => match key.code {
            KeyCode::Esc => {
                step_back(slot, status);
                true
            }
            KeyCode::Enter => {
                advance_wizard_step(dialog, status, client);
                true
            }
            KeyCode::Char('u') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                dialog.code_input.clear();
                true
            }
            KeyCode::Backspace => {
                dialog.code_input.pop();
                true
            }
            KeyCode::Char(c) if !c.is_control() => {
                dialog.code_input.push(c);
                true
            }
            _ => true,
        },
        ConnectWizardStep::PairName => match key.code {
            KeyCode::Esc => {
                step_back(slot, status);
                true
            }
            KeyCode::Enter => {
                advance_wizard_step(dialog, status, client);
                true
            }
            KeyCode::Char('u') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                dialog.name_input.clear();
                true
            }
            KeyCode::Backspace => {
                dialog.name_input.pop();
                true
            }
            KeyCode::Char(c) if !c.is_control() => {
                dialog.name_input.push(c);
                true
            }
            _ => true,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::view::render_connect_dialog;
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;
    use ratatui::layout::Rect;

    #[test]
    fn unsupported_connector_capability_reports_restart_guidance() {
        let error = DaemonClientError::UnsupportedCapability {
            capability: "connector.pair",
        };
        let text = connector_error_text(&error);
        assert!(text.contains("版本过旧"), "{text}");
        assert!(text.contains("blora daemon stop"), "{text}");
    }

    #[test]
    fn validates_server_urls_and_redacts_tokens() {
        assert_eq!(
            validate_server_url("https://crew.example.com/").unwrap(),
            "https://crew.example.com"
        );
        assert_eq!(
            validate_server_url("http://127.0.0.1:8443").unwrap(),
            "http://127.0.0.1:8443"
        );
        assert!(validate_server_url("http://crew.example.com").is_err());
        assert!(validate_server_url("https://crew.example.com?x=1").is_err());
        assert_eq!(redact_token("crc_secret_123456"), "crc_***");
    }

    #[test]
    fn wizard_navigates_steps_and_closes_on_esc() {
        let mut slot = Some(open_connect_dialog(None));
        {
            let dialog = slot.as_mut().unwrap();
            // Isolate the navigation test from a developer's saved connector
            // config; a paired dialog shows Reconnect first instead of Pair.
            dialog.paired = false;
            dialog.connected = false;
            dialog.model_connected = false;
            dialog.section = crate::view::ConnectSection::Model;
            dialog.selected_model_action = 0;
            dialog.selected_action = 0;
        }
        let mut status = String::new();

        // Enter on the model section asks the caller to start a login.
        assert!(dispatch_key(
            Some(DialogId::Connect),
            &mut slot,
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            &mut status,
            None,
        ));
        assert_eq!(
            slot.as_ref().unwrap().outcome,
            Some(crate::view::ConnectOutcome::Login)
        );
        assert_eq!(slot.as_ref().unwrap().step, ConnectWizardStep::Overview);

        // Remote half: Tab, then Enter on "配对".
        assert!(dispatch_key(
            Some(DialogId::Connect),
            &mut slot,
            KeyEvent::new(KeyCode::Tab, KeyModifiers::NONE),
            &mut status,
            None,
        ));
        assert_eq!(
            slot.as_ref().unwrap().section,
            crate::view::ConnectSection::Remote
        );
        assert!(dispatch_key(
            Some(DialogId::Connect),
            &mut slot,
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            &mut status,
            None,
        ));
        assert_eq!(slot.as_ref().unwrap().step, ConnectWizardStep::PairServer);

        assert!(dispatch_key(
            Some(DialogId::Connect),
            &mut slot,
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            &mut status,
            None,
        ));
        assert_eq!(slot.as_ref().unwrap().step, ConnectWizardStep::PairCode);

        assert!(dispatch_key(
            Some(DialogId::Connect),
            &mut slot,
            KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE),
            &mut status,
            None,
        ));
        assert_eq!(slot.as_ref().unwrap().step, ConnectWizardStep::PairServer);

        assert!(dispatch_key(
            Some(DialogId::Connect),
            &mut slot,
            KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE),
            &mut status,
            None,
        ));
        assert_eq!(slot.as_ref().unwrap().step, ConnectWizardStep::Overview);

        assert!(dispatch_key(
            Some(DialogId::Connect),
            &mut slot,
            KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE),
            &mut status,
            None,
        ));
        assert!(slot.is_none());
    }

    #[test]
    fn connect_center_renders_both_sections_and_model_actions() {
        let mut dialog = open_connect_dialog(None);
        dialog.model_connected = false;
        dialog.section = crate::view::ConnectSection::Model;
        dialog.selected_model_action = 0;
        let theme = crate::theme::Theme::dark();
        let mut terminal = Terminal::new(TestBackend::new(100, 36)).unwrap();
        let mut hits = crate::view::HitMap::default();
        terminal
            .draw(|frame| {
                hits = render_connect_dialog(
                    frame,
                    Rect::new(0, 0, 100, 36),
                    &dialog,
                    None,
                    &theme,
                    0,
                );
            })
            .unwrap();
        let text: String = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect();
        let compact: String = text.chars().filter(|ch| !ch.is_whitespace()).collect();
        assert!(compact.contains("模型接入"), "{text}");
        assert!(compact.contains("远程连接"), "{text}");
        assert!(compact.contains("用CrewRouter登录"), "{text}");
        assert!(
            hits.connect_actions
                .iter()
                .any(|(_, action)| *action == ConnectAction::OverviewRow(0)),
            "{:?}",
            hits.connect_actions
        );

        // Switching focus moves the rendered hit rows to the remote section.
        dialog.section = crate::view::ConnectSection::Remote;
        dialog.selected_action = 0;
        terminal
            .draw(|frame| {
                hits = render_connect_dialog(
                    frame,
                    Rect::new(0, 0, 100, 36),
                    &dialog,
                    None,
                    &theme,
                    0,
                );
            })
            .unwrap();
        assert!(
            hits.connect_actions
                .iter()
                .any(|(_, action)| *action == ConnectAction::OverviewRow(0))
        );
        assert!(
            dialog
                .remote_action_items()
                .iter()
                .any(|item| item.id == crate::view::ConnectOverviewActionId::Pair)
        );
    }

    #[test]
    fn model_section_actions_follow_connection_state() {
        let mut dialog = open_connect_dialog(None);
        dialog.model_connected = false;
        dialog.model_has_api_key = false;
        dialog.model_has_oauth = false;
        let ids: Vec<_> = dialog
            .model_action_items()
            .iter()
            .map(|item| item.id)
            .collect();
        assert_eq!(
            ids,
            vec![
                crate::view::ConnectOverviewActionId::Login,
                crate::view::ConnectOverviewActionId::ModelSetup
            ]
        );

        dialog.model_connected = true;
        dialog.model_base_url = Some("https://crewrouter.example.com".into());
        dialog.model_has_oauth = true;
        let ids: Vec<_> = dialog
            .model_action_items()
            .iter()
            .map(|item| item.id)
            .collect();
        assert!(ids.contains(&crate::view::ConnectOverviewActionId::BrowseModels));
        assert!(ids.contains(&crate::view::ConnectOverviewActionId::ModelDisconnect));
    }

    #[test]
    fn connect_wizard_exposes_clickable_actions_across_steps() {
        let mut dialog = open_connect_dialog(None);
        let theme = crate::theme::Theme::dark();
        let backend = TestBackend::new(90, 30);
        let mut terminal = Terminal::new(backend).unwrap();

        let mut hits = crate::view::HitMap::default();
        terminal
            .draw(|frame| {
                hits =
                    render_connect_dialog(frame, Rect::new(0, 0, 90, 30), &dialog, None, &theme, 0);
            })
            .unwrap();
        assert!(
            hits.connect_actions
                .iter()
                .any(|(r, a)| *a == ConnectAction::OverviewRow(0)
                    && hits.hit(r.x, r.y)
                        == Some(Hit::ConnectAction(ConnectAction::OverviewRow(0))))
        );

        dialog.step = ConnectWizardStep::PairServer;
        terminal
            .draw(|frame| {
                hits =
                    render_connect_dialog(frame, Rect::new(0, 0, 90, 30), &dialog, None, &theme, 0);
            })
            .unwrap();
        for expected in [ConnectAction::Next, ConnectAction::Back] {
            let rect = hits
                .connect_actions
                .iter()
                .find(|(_, action)| *action == expected)
                .map(|(r, _)| *r)
                .expect("expected clickable connect wizard button");
            assert_eq!(hits.hit(rect.x, rect.y), Some(Hit::ConnectAction(expected)));
        }
    }
}
