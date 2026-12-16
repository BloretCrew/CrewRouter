// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! `blora connect …`: one login wires both the model gateway and the remote connector.

use std::path::{Path, PathBuf};
use std::time::Duration;

use blora_crewrouter::{Connection, ConnectorEnrollment, OAuthCredential};
use blora_tui::daemon_client::DaemonClient;

use crate::cli_schema::ConnectCommands;

const DEFAULT_SERVER: &str = "https://crewrouter.com";

pub(crate) fn dispatch(
    home: Option<&Path>,
    command: &ConnectCommands,
) -> Result<(), Box<dyn std::error::Error>> {
    let home = crate::state_commands::resolve_home(home)?;
    match command {
        ConnectCommands::Login {
            server,
            name,
            model_only,
        } => login(&home, server.as_deref(), name.as_deref(), *model_only),
        ConnectCommands::Status => status(&home),
        ConnectCommands::Start => start(&home),
        ConnectCommands::Stop => stop(&home),
        ConnectCommands::Logout => logout(&home),
        ConnectCommands::Pair { server, code, name } => {
            pair(&home, server.as_deref(), code, name.as_deref())
        }
    }
}

fn daemon(home: &Path) -> Option<DaemonClient> {
    crate::daemon::read_discovery(home).ok().flatten()?;
    DaemonClient::connect_discovered(home).ok()
}

fn default_server() -> String {
    blora_crewrouter::load_connection()
        .ok()
        .flatten()
        .map(|connection| connection.base_url)
        .unwrap_or_else(|| DEFAULT_SERVER.to_owned())
}

fn connector_config_path() -> PathBuf {
    if let Some(path) = std::env::var_os("BLORA_CONNECTOR_CONFIG").filter(|value| !value.is_empty())
    {
        return PathBuf::from(path);
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".config").join("blora").join("connector.json")
}

fn local_connector_id() -> Option<String> {
    let raw = std::fs::read_to_string(connector_config_path()).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    value
        .get("connectorId")
        .and_then(serde_json::Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}

fn local_hostname() -> String {
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .unwrap_or_else(|_| "blora-workstation".to_owned())
}

fn write_connector_config(
    server: &str,
    name: &str,
    enrollment: &ConnectorEnrollment,
) -> Result<(), String> {
    let path = connector_config_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("创建配置目录失败：{error}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
        }
    }
    let payload = serde_json::json!({
        "server": server,
        "wsUrl": enrollment.ws_url,
        "connectorId": enrollment.connector_id,
        "name": name,
        "token": enrollment.token,
        "pairedAt": chrono::Utc::now().to_rfc3339(),
    });
    let mut encoded = serde_json::to_string_pretty(&payload)
        .map_err(|error| format!("序列化连接器配置失败：{error}"))?;
    encoded.push('\n');
    std::fs::write(&path, encoded).map_err(|error| format!("写入连接器配置失败：{error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
            .map_err(|error| format!("设置 0600 权限失败：{error}"))?;
    }
    Ok(())
}

fn enroll(
    base: &str,
    credential: &OAuthCredential,
    name: &str,
) -> Option<Result<ConnectorEnrollment, String>> {
    if !credential
        .scope
        .split_whitespace()
        .any(|scope| scope == "connector:manage")
    {
        return None;
    }
    Some(
        blora_crewrouter::enroll_connector(
            base,
            &credential.access_token,
            name,
            std::env::consts::OS,
            env!("CARGO_PKG_VERSION"),
            local_connector_id().as_deref(),
        )
        .map_err(|error| error.to_string()),
    )
}

fn import_enrollment(
    daemon: Option<&DaemonClient>,
    base: &str,
    enrollment: &ConnectorEnrollment,
) -> Result<String, String> {
    if let Some(client) = daemon {
        match client.connector_import(
            base,
            &enrollment.connector_id,
            &enrollment.token,
            Some(&enrollment.ws_url),
            Some(&local_hostname()),
        ) {
            Ok(snapshot) => {
                return Ok(if snapshot.connected {
                    format!("在线 · {}", snapshot.name.unwrap_or_else(local_hostname))
                } else {
                    format!(
                        "{} · {}（稍后自动上线，可用 `blora connect status` 查看）",
                        snapshot.state,
                        snapshot.name.unwrap_or_else(local_hostname)
                    )
                });
            }
            Err(error) if error.connector_import_unavailable() => {
                write_connector_config(base, &local_hostname(), enrollment)
                    .map_err(|write_error| format!("{error}；连接器凭据保存失败：{write_error}"))?;
                return Ok(
                    "凭据已保存 · 重启后台服务（运行 `blora daemon stop` 后重新打开 `blora`）后自动连接"
                        .to_owned(),
                );
            }
            Err(error) => return Err(error.to_string()),
        }
    }
    write_connector_config(base, &local_hostname(), enrollment)?;
    Ok("已保存 · 启动后台服务（blora daemon start）后生效".to_owned())
}

fn describe_model(connection: &Connection) -> String {
    let base = &connection.base_url;
    if let Some(oauth) = connection.oauth.as_ref() {
        if oauth.access_token.is_empty()
            && oauth
                .refresh_token
                .as_deref()
                .is_none_or(|token| token.is_empty())
        {
            return format!("需要重新登录 · {base}");
        }
        return format!("已登录（OAuth）· {base}");
    }
    if !connection.api_key.is_empty() {
        return format!("已登录（API Key）· {base}");
    }
    format!("需要重新登录 · {base}")
}

fn login(
    home: &Path,
    server: Option<&str>,
    name: Option<&str>,
    model_only: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let base = server.map(str::to_owned).unwrap_or_else(default_server);
    let scope = blora_crewrouter::scope_for(!model_only);
    let device = blora_crewrouter::request_device_code_with_scope(&base, scope)
        .map_err(|error| format!("申请设备码失败：{error}"))?;
    println!("请在浏览器打开：{}", device.verification_uri);
    println!("用户码：{}", device.user_code);
    println!("等待浏览器确认…（Ctrl+C 取消）");

    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let credential = poll_until_authorized(&base, &device, &cancel)
        .map_err(|error| format!("设备授权失败：{error}"))?;

    let connection = Connection {
        base_url: base.clone(),
        api_key: String::new(),
        key_id: None,
        oauth: Some(credential.clone()),
    };
    blora_crewrouter::save_connection(&connection)?;
    println!("模型接入  {}", describe_model(&connection));

    let name = name.map(str::to_owned).unwrap_or_else(local_hostname);
    if model_only {
        println!("远程连接  未配置（--model-only）");
        return Ok(());
    }
    match enroll(&base, &credential, &name) {
        Some(Ok(enrollment)) => {
            let client = daemon(home);
            match import_enrollment(client.as_ref(), &base, &enrollment) {
                Ok(detail) => println!("远程连接  {detail}"),
                Err(error) => eprintln!("模型登录成功，但远程连接未能建立：{error}"),
            }
        }
        Some(Err(error)) => eprintln!("模型登录成功，但连接器注册失败：{error}"),
        None => println!("远程连接  未授权（scope 不含 connector:manage）"),
    }
    Ok(())
}

fn poll_until_authorized(
    base: &str,
    device: &blora_crewrouter::DeviceCode,
    cancel: &std::sync::atomic::AtomicBool,
) -> Result<OAuthCredential, blora_crewrouter::CrewError> {
    let deadline = std::time::Instant::now() + Duration::from_secs(device.expires_in);
    let mut interval = device.interval.max(1);
    while std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_secs(interval));
        if cancel.load(std::sync::atomic::Ordering::Relaxed) {
            return Err(blora_crewrouter::CrewError {
                status: 0,
                code: Some("cancelled".into()),
                message: "设备授权已取消".into(),
            });
        }
        match blora_crewrouter::poll_device_code(base, device)? {
            blora_crewrouter::DevicePoll::Pending => {}
            blora_crewrouter::DevicePoll::SlowDown => interval = interval.saturating_add(5),
            blora_crewrouter::DevicePoll::Authorized(credential) => return Ok(credential),
        }
    }
    Err(blora_crewrouter::CrewError {
        status: 400,
        code: Some("expired_token".into()),
        message: "设备码已过期，请重新运行 blora connect login".into(),
    })
}

fn status(home: &Path) -> Result<(), Box<dyn std::error::Error>> {
    match blora_crewrouter::load_connection()? {
        Some(connection) => println!("模型接入  {}", describe_model(&connection)),
        None => println!("模型接入  未登录"),
    }
    if let Some(client) = daemon(home) {
        match client.connector_status() {
            Ok(snapshot) => println!(
                "远程连接  {} · {}{}",
                if snapshot.paired {
                    snapshot.state.clone()
                } else {
                    "未配对".to_owned()
                },
                snapshot.name.unwrap_or_else(|| "-".to_owned()),
                snapshot
                    .last_heartbeat_at
                    .map(|beat| format!(" · 心跳 {beat}"))
                    .unwrap_or_default()
            ),
            Err(error) => println!("远程连接  状态不可用（{error}）"),
        }
    } else if let Some(id) = local_connector_id() {
        println!("远程连接  离线 · {id} · 启动后台服务后上线");
    } else {
        println!("远程连接  未配对");
    }
    Ok(())
}

fn start(home: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let client =
        daemon(home).ok_or("后台服务未运行；请先运行 `blora daemon start --background`")?;
    let snapshot = client.connector_reconnect()?;
    println!(
        "远程连接  {} · {}",
        snapshot.state,
        snapshot.name.unwrap_or_default()
    );
    Ok(())
}

fn stop(home: &Path) -> Result<(), Box<dyn std::error::Error>> {
    match daemon(home) {
        Some(client) => {
            let snapshot = client.connector_pause()?;
            println!("远程连接  {} · 凭据已保留", snapshot.state);
        }
        None => println!("远程连接  后台服务未运行；凭据保留，无需操作"),
    }
    Ok(())
}

fn logout(home: &Path) -> Result<(), Box<dyn std::error::Error>> {
    if let Ok(Some(connection)) = blora_crewrouter::load_connection() {
        if connection.oauth.is_some() {
            let live = blora_crewrouter::ensure_fresh(&connection, 30).unwrap_or(connection);
            let connector_id = daemon(home)
                .and_then(|client| client.connector_status().ok())
                .and_then(|snapshot| snapshot.connector_id)
                .or_else(local_connector_id);
            if let (Some(credential), Some(id)) = (live.oauth.as_ref(), connector_id) {
                let client = blora_crewrouter::Client::new(Connection {
                    base_url: live.base_url.clone(),
                    api_key: String::new(),
                    key_id: None,
                    oauth: Some(credential.clone()),
                });
                if let Err(error) =
                    client.request("DELETE", &format!("/api/user/connectors/{id}"), None)
                {
                    eprintln!("提示：服务端连接器撤销失败（{error}）；本地凭据仍会被清除");
                }
            }
        }
    }
    blora_crewrouter::remove_connection()?;
    if let Some(client) = daemon(home) {
        let _ = client.connector_unpair();
    } else {
        let _ = std::fs::remove_file(connector_config_path());
    }
    println!("已退出 CrewRouter：模型与远程连接凭据均已清除");
    Ok(())
}

fn pair(
    home: &Path,
    server: Option<&str>,
    code: &str,
    name: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    eprintln!("提示：配对码方式已标记为兼容模式，推荐使用 `blora connect login`");
    let client =
        daemon(home).ok_or("后台服务未运行；配对码模式需要 daemon（或使用 npm 包兜底连接器）")?;
    let snapshot = client.connector_pair(server.unwrap_or(DEFAULT_SERVER), code, name)?;
    println!(
        "远程连接  {} · {}",
        snapshot.state,
        snapshot.name.unwrap_or_default()
    );
    Ok(())
}
