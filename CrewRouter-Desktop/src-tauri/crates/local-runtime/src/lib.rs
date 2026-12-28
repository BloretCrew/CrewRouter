mod config;
mod pg;
mod util;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use config::{build_child_env, create_runtime_config, resolve_server_entry, RuntimePaths};
use pg::PostgresInstance;
use util::{find_free_port, random_hex, redact, which_in_path};

pub struct LocalOptions {
    pub user_data: std::path::PathBuf,
    pub server_root: Option<std::path::PathBuf>,
    pub postgres_native_dir: Option<std::path::PathBuf>,
    pub node_binary: Option<std::path::PathBuf>,
    pub mode: String,
    pub host: String,
    pub display_name: String,
    pub local_identity_id: String,
    pub env: std::collections::BTreeMap<String, String>,
    pub startup_timeout_ms: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalStatus {
    pub ready: bool,
    pub pid: Option<u32>,
    pub port: Option<u16>,
    pub base_url: Option<String>,
    pub logs_dir: Option<String>,
    pub log_path: Option<String>,
    pub version: Option<String>,
    pub database: Option<String>,
}

pub struct LocalManager {
    pub options: LocalOptions,
    child: Option<tokio::process::Child>,
    log_tasks: Vec<tokio::task::JoinHandle<()>>,
    pg: Option<PostgresInstance>,
    runtime: Option<RuntimePaths>,
    local_token: Option<String>,
    status: LocalStatus,
    aborted: bool,
}

const PROGRESS_DATABASE: (u32, u32, &str) = (1, 4, "正在准备本地数据库");
const PROGRESS_DATABASE_INIT: (u32, u32, &str) = (1, 4, "正在初始化本地数据库（首次需要一些时间）");
const PROGRESS_SPAWN: (u32, u32, &str) = (2, 4, "正在启动本地服务");
const PROGRESS_READY: (u32, u32, &str) = (3, 4, "正在检查服务就绪");

fn report_progress(progress: &Option<Arc<dyn Fn(u32, u32, &str) + Send + Sync>>, item: (u32, u32, &str)) {
    if let Some(cb) = progress {
        cb(item.0, item.1, item.2);
    }
}

fn resolve_node_binary(explicit: Option<&Path>) -> Result<PathBuf, String> {
    if let Some(p) = explicit {
        if p.is_file() {
            return Ok(p.to_path_buf());
        }
        return Err(format!("指定的 Node 可执行文件不存在: {}", p.display()));
    }
    if let Ok(p) = std::env::var("CREWROUTER_NODE_BINARY") {
        let pb = PathBuf::from(p);
        if pb.is_file() {
            return Ok(pb);
        }
    }
    let candidates: &[&str] = if cfg!(windows) { &["node.exe", "node"] } else { &["node"] };
    for name in candidates.iter().copied() {
        if let Some(p) = which_in_path(name) {
            return Ok(p);
        }
    }
    Err("未找到 Node 可执行文件（请设置 node_binary、CREWROUTER_NODE_BINARY 或 PATH 中的 node）".into())
}

fn resolve_server_root(options: &LocalOptions) -> Result<PathBuf, String> {
    if let Some(root) = &options.server_root {
        return Ok(root.clone());
    }
    let env_key = if options.mode == "packaged" {
        "CREWROUTER_PACKAGED_SERVER_ROOT"
    } else {
        "CREWROUTER_SERVER_ROOT"
    };
    if let Ok(val) = std::env::var(env_key) {
        if !val.is_empty() {
            return Ok(PathBuf::from(val));
        }
    }
    Err("未配置 server_root（本地 Server 目录）".into())
}

/// 与 JS `waitUntilReady` 第 286–300 行一致的就绪校验：
/// setup.needsSetup 必须为 false，instance 的 runtime/edition/auth/demo 必须严格匹配 desktop-local。
fn check_ready_payloads(
    version_body: &Value,
    setup_body: &Value,
    instance_body: &Value,
) -> Result<Option<String>, String> {
    let needs_setup = setup_body
        .get("needsSetup")
        .and_then(|v| v.as_bool())
        .ok_or_else(|| "Setup status is invalid".to_string())?;
    if needs_setup {
        return Err("Local server still requires setup; desktop-local configuration was not applied".into());
    }
    let metadata = match instance_body.get("data") {
        Some(d) if d.is_object() => d,
        _ => instance_body,
    };
    let runtime = metadata.get("runtime").and_then(|v| v.as_str()).unwrap_or("desktop-local");
    let edition = metadata.get("edition").and_then(|v| v.as_str()).unwrap_or("personal");
    let auth = metadata.get("auth").cloned().unwrap_or_else(|| json!({"required": true, "methods": ["passport"]}));
    let demo = metadata.get("demo").and_then(|v| v.as_bool()).unwrap_or(false);
    let methods_ok = auth.get("methods").and_then(|m| m.as_array())
        .map(|arr| arr.len() == 1 && arr[0].as_str() == Some("passport"))
        .unwrap_or(false);
    let required_ok = auth.get("required").and_then(|v| v.as_bool()).unwrap_or(false);
    if runtime != "desktop-local" || edition != "personal" || !required_ok || !methods_ok || demo {
        return Err(format!(
            "Local server metadata is not desktop-local personal passport-auth non-demo: runtime={}, edition={}, auth={}, demo={}",
            runtime, edition, auth, demo
        ));
    }
    Ok(version_body.get("version").and_then(|v| v.as_str()).map(|s| s.to_string()))
}

async fn pump_logs<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    log: Arc<tokio::sync::Mutex<tokio::fs::File>>,
    secret_tok: String,
) {
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let text = String::from_utf8_lossy(&buf[..n]);
                let cleaned = redact(&text).replace(&secret_tok, "[REDACTED]");
                let mut guard = log.lock().await;
                if guard.write_all(cleaned.as_bytes()).await.is_err() {
                    break;
                }
            }
        }
    }
}

async fn fetch_ready_payloads(client: &reqwest::Client, base_url: &str) -> Result<(Value, Value, Value), String> {
    async fn get(client: &reqwest::Client, url: String) -> Result<Value, String> {
        let resp = client.get(&url).header("accept", "application/json").send().await.map_err(|e| format!("请求 {} 失败: {}", url, e))?;
        let status = resp.status();
        let text = resp.text().await.map_err(|e| format!("读取 {} 响应失败: {}", url, e))?;
        if !status.is_success() {
            return Err(format!("Health check {} returned HTTP {}", url, status.as_u16()));
        }
        serde_json::from_str(&text).map_err(|e| format!("Health check {} 返回非 JSON: {}", url, e))
    }
    let version = get(client, format!("{}/api/version", base_url)).await?;
    let setup = get(client, format!("{}/api/setup/status", base_url)).await?;
    let instance = get(client, format!("{}/api/instance", base_url)).await?;
    Ok((version, setup, instance))
}

async fn terminate_child(child: &mut tokio::process::Child, pid: u32) {
    #[cfg(unix)]
    {
        // 负 pid 表示向整个进程组发送信号（子进程通过 process_group(0) 自成组长）
        unsafe { util::sys::kill(-(pid as i32), util::sys::SIGTERM) };
        unsafe { util::sys::kill(pid as i32, util::sys::SIGTERM) };
    }
    #[cfg(not(unix))]
    {
        let _ = child.start_kill();
    }
    let exited = tokio::time::timeout(Duration::from_secs(5), child.wait()).await.is_ok();
    if !exited {
        #[cfg(unix)]
        unsafe { util::sys::kill(-(pid as i32), util::sys::SIGKILL) };
        let _ = child.kill().await;
        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    }
}

impl LocalManager {
    pub fn new(options: LocalOptions) -> Self {
        Self {
            options,
            child: None,
            log_tasks: Vec::new(),
            pg: None,
            runtime: None,
            local_token: None,
            status: LocalStatus::default(),
            aborted: false,
        }
    }

    pub fn local_token(&self) -> Option<String> {
        self.local_token.clone()
    }

    async fn terminate_owned(&mut self) -> Result<(), String> {
        if let Some(mut child) = self.child.take() {
            let pid = child.id().or(self.status.pid).unwrap_or(0);
            if pid > 0 && matches!(child.try_wait(), Ok(None)) {
                terminate_child(&mut child, pid).await;
            } else {
                // 已退出时仍需回收句柄
                let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
            }
        }
        for mut task in self.log_tasks.drain(..) {
            if tokio::time::timeout(Duration::from_secs(2), &mut task).await.is_err() {
                task.abort();
            }
        }
        let pg_result = if let Some(pg) = self.pg.take() {
            pg.stop().await
        } else {
            Ok(())
        };
        self.local_token = None;
        self.status.ready = false;
        self.status.pid = None;
        pg_result
    }

    pub async fn start(
        &mut self,
        progress: Option<std::sync::Arc<dyn Fn(u32, u32, &str) + Send + Sync>>,
    ) -> Result<LocalStatus, String> {
        if self.child.is_some() {
            return Err("本地服务已在运行".into());
        }
        self.aborted = false;
        self.status = LocalStatus::default();
        let timeout_ms = if self.options.startup_timeout_ms == 0 {
            30_000
        } else {
            self.options.startup_timeout_ms
        };
        let host = if self.options.host.trim().is_empty() {
            "127.0.0.1".to_string()
        } else {
            self.options.host.clone()
        };
        let user_data = self.options.user_data.clone();

        let server_root = resolve_server_root(&self.options)?;
        let entry = resolve_server_entry(&server_root)?;
        let node_bin = resolve_node_binary(self.options.node_binary.as_deref())?;

        let server_port = find_free_port(&host)?;
        let mut pg_port = find_free_port("127.0.0.1")?;
        while pg_port == server_port {
            pg_port = find_free_port("127.0.0.1")?;
        }

        // 1/4 数据库准备
        report_progress(&progress, PROGRESS_DATABASE);
        let init_progress = progress.clone();
        let pg = match PostgresInstance::start(
            self.options.postgres_native_dir.as_deref(),
            &user_data,
            pg_port,
            move || report_progress(&init_progress, PROGRESS_DATABASE_INIT),
        ).await {
            Ok(pg) => pg,
            Err(e) => return Err(e),
        };
        let db_config = pg.config_json();
        let db_name = pg.database.clone();
        self.pg = Some(pg);

        // 写入 runtime 配置（原子 0600）
        let (paths, config) = match create_runtime_config(
            &user_data,
            &db_config,
            server_port,
            &host,
            &self.options.local_identity_id,
            &self.options.display_name,
            &self.options.env,
        ) {
            Ok(v) => v,
            Err(e) => {
                self.terminate_owned().await.ok();
                return Err(e);
            }
        };
        let log_path = paths.logs_dir.join("server.log");
        self.runtime = Some(paths.clone());

        // 2/4 启动 Server 子进程
        report_progress(&progress, PROGRESS_SPAWN);
        let local_token = random_hex(24);
        let process_env: BTreeMap<String, String> = std::env::vars().collect();
        let child_env = build_child_env(
            &self.options.env,
            &process_env,
            &config,
            &paths.config_path,
            &paths.data_dir,
            &paths.logs_dir,
            &host,
            server_port,
            &local_token,
        );

        let log_file = {
            let mut opts = std::fs::OpenOptions::new();
            opts.create(true).append(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            match opts.open(&log_path) {
                Ok(f) => f,
                Err(e) => {
                    self.terminate_owned().await.ok();
                    return Err(format!("打开 server.log 失败: {}", e));
                }
            }
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&log_path, std::fs::Permissions::from_mode(0o600)).ok();
        }
        let shared_log = Arc::new(tokio::sync::Mutex::new(tokio::fs::File::from_std(log_file)));

        let mut cmd = tokio::process::Command::new(&node_bin);
        cmd.arg(&entry)
            // 与 JS 一致 cwd 为 runtimeDir，CR_CONFIG_PATH 为绝对路径；
            // Node 对入口内 require 以脚本所在目录向上解析 node_modules（staged server 自带 node_modules），
            // 故 cwd 在 runtimeDir 不影响模块加载。
            .current_dir(&paths.runtime_dir)
            .envs(&child_env)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        cmd.process_group(0);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                self.terminate_owned().await.ok();
                return Err(format!("启动本地服务子进程失败: {}", e));
            }
        };
        let child_pid = child.id();

        if let Some(out) = child.stdout.take() {
            self.log_tasks.push(tokio::spawn(pump_logs(out, shared_log.clone(), local_token.clone())));
        }
        if let Some(err_stream) = child.stderr.take() {
            self.log_tasks.push(tokio::spawn(pump_logs(err_stream, shared_log.clone(), local_token.clone())));
        }

        self.child = Some(child);
        self.local_token = Some(local_token);
        self.status = LocalStatus {
            ready: false,
            pid: child_pid,
            port: Some(server_port),
            base_url: Some(format!("http://{}:{}", host, server_port)),
            logs_dir: Some(paths.logs_dir.to_string_lossy().to_string()),
            log_path: Some(log_path.to_string_lossy().to_string()),
            version: None,
            database: Some(db_name),
        };

        // 3/4 检查服务就绪
        report_progress(&progress, PROGRESS_READY);
        let client = reqwest::Client::builder()
            .timeout(Duration::from_millis(1500))
            .no_proxy()
            .build()
            .map_err(|e| format!("创建健康检查 HTTP 客户端失败: {}", e))?;
        let base_url = self.status.base_url.clone().unwrap_or_default();
        let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
        let mut last_error = String::from("尚未收到响应");

        while tokio::time::Instant::now() < deadline {
            if self.aborted {
                self.terminate_owned().await.ok();
                return Err("本地服务启动已取消".into());
            }
            if let Some(child_ref) = self.child.as_mut() {
                match child_ref.try_wait() {
                    Ok(Some(exit)) => {
                        let code = exit.code().map(|c| c.to_string()).unwrap_or_else(|| "null".into());
                        self.terminate_owned().await.ok();
                        return Err(format!(
                            "Local server exited before becoming ready (code {}); see {}",
                            code,
                            log_path.display()
                        ));
                    }
                    Err(e) => {
                        self.terminate_owned().await.ok();
                        return Err(format!("检查本地服务进程状态失败: {}", e));
                    }
                    Ok(None) => {}
                }
            }
            match fetch_ready_payloads(&client, &base_url).await {
                Ok((v, s, i)) => match check_ready_payloads(&v, &s, &i) {
                    Ok(version) => {
                        self.status.version = version;
                        self.status.ready = true;
                        return Ok(self.status.clone());
                    }
                    Err(e) => last_error = e,
                },
                Err(e) => last_error = redact(&e),
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        self.terminate_owned().await.ok();
        Err(format!(
            "Local server readiness timed out after {}ms: {}",
            timeout_ms, last_error
        ))
    }

    pub async fn stop(&mut self) -> Result<(), String> {
        self.aborted = true;
        self.terminate_owned().await
    }

    pub fn status(&self) -> LocalStatus {
        self.status.clone()
    }

    pub async fn issue_session_ticket(&self, http: &reqwest::Client) -> Result<String, String> {
        let token = self.local_token.as_deref().ok_or_else(|| "本地服务未运行，缺少 Desktop token".to_string())?;
        let port = self.status.port.ok_or_else(|| "本地服务端口未知".to_string())?;
        let origin = format!("http://127.0.0.1:{}", port);
        let url = format!("{}/auth/passport/desktop-ticket", origin);
        let resp = http
            .post(&url)
            .header("x-crewrouter-desktop-token", token)
            // Origin 与同源 Host 一致，便于通过 Server 的 CSRF Origin 白名单（无 Origin 的裸 POST 会被 CSRF 拒绝）
            .header(reqwest::header::ORIGIN, &origin)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body("{}")
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .map_err(|e| format!("请求桌面会话票据失败: {}", redact(&e.to_string())))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format!(
                "签发桌面会话票据返回 HTTP {}: {}",
                status.as_u16(),
                redact(&text.chars().take(300).collect::<String>())
            ));
        }
        let value: Value = serde_json::from_str(&text).map_err(|e| format!("票据响应不是合法 JSON: {}", e))?;
        let ticket_url = value
            .get("ticketUrl")
            .or_else(|| value.get("url"))
            .and_then(|v| v.as_str())
            .ok_or_else(|| "票据响应缺少 ticketUrl".to_string())?;
        if !ticket_url.starts_with('/') || ticket_url.starts_with("//") {
            return Err(format!("票据 URL 不是安全的相对路径: {}", ticket_url));
        }
        Ok(ticket_url.to_string())
    }
}

impl Drop for LocalManager {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(child) = &self.child {
            if let Some(pid) = child.id() {
                unsafe { util::sys::kill(-(pid as i32), util::sys::SIGKILL) };
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ready_payloads_enforce_local_metadata_and_non_demo() {
        let version = json!({"version": "27.0.0"});
        let setup_ok = json!({"needsSetup": false});
        let inst_ok = json!({"runtime": "desktop-local", "edition": "personal", "auth": {"required": true, "methods": ["passport"]}, "demo": false});
        assert_eq!(check_ready_payloads(&version, &setup_ok, &inst_ok).unwrap(), Some("27.0.0".into()));
        // 支持 { data: {...} } 包装
        assert!(check_ready_payloads(&version, &setup_ok, &json!({"data": inst_ok})).is_ok());

        assert!(check_ready_payloads(&version, &json!({"needsSetup": true}), &inst_ok).is_err());
        assert!(check_ready_payloads(&version, &json!({}), &inst_ok).is_err());
        assert!(check_ready_payloads(&version, &setup_ok, &json!({"runtime": "server", "edition": "personal", "auth": {"required": true, "methods": ["passport"]}, "demo": false})).is_err());
        assert!(check_ready_payloads(&version, &setup_ok, &json!({"runtime": "desktop-local", "edition": "saas", "auth": {"required": true, "methods": ["passport"]}, "demo": false})).is_err());
        assert!(check_ready_payloads(&version, &setup_ok, &json!({"runtime": "desktop-local", "edition": "personal", "auth": {"required": true, "methods": ["passport", "password"]}, "demo": false})).is_err());
        assert!(check_ready_payloads(&version, &setup_ok, &json!({"runtime": "desktop-local", "edition": "personal", "auth": {"required": false, "methods": ["passport"]}, "demo": false})).is_err());
        assert!(check_ready_payloads(&version, &setup_ok, &json!({"runtime": "desktop-local", "edition": "personal", "auth": {"required": true, "methods": ["passport"]}, "demo": true})).is_err());
    }
}
