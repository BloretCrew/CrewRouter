use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Emitter;
use url::Url;

const DEFAULT_REPO: &str = "BloretCrew/CrewRouter";
const DEFAULT_API_BASE: &str = "https://api.github.com";
const MAX_BUNDLE_BYTES: u64 = 1024 * 1024 * 1024; // 1 GiB（Tauri AppImage 含内嵌数据库，体积较大）
const MAX_SUMS_BYTES: u64 = 64 * 1024;
const MAX_REDIRECTS: usize = 5;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConfig {
    pub auto_check: bool,
    pub auto_install: bool,
    pub channel: String,
}

impl Default for UpdateConfig {
    fn default() -> Self {
        Self { auto_check: true, auto_install: false, channel: "beta".into() }
    }
}

impl UpdateConfig {
    pub fn apply_patch(&self, patch: &Value) -> Result<Self, String> {
        if !patch.is_object() {
            return Err("更新配置必须是对象".into());
        }
        if let Some(v) = patch.get("autoInstall") {
            if !v.is_boolean() {
                return Err("autoInstall 必须是布尔值".into());
            }
        }
        if let Some(v) = patch.get("autoCheck") {
            if !v.is_boolean() {
                return Err("autoCheck 必须是布尔值".into());
            }
        }
        if let Some(v) = patch.get("channel") {
            let s = v.as_str().unwrap_or("");
            if s != "beta" && s != "stable" {
                return Err("channel 必须是 beta 或 stable".into());
            }
        }
        Ok(Self {
            auto_check: patch.get("autoCheck").and_then(Value::as_bool).unwrap_or(self.auto_check),
            auto_install: patch.get("autoInstall").and_then(Value::as_bool).unwrap_or(self.auto_install),
            channel: patch.get("channel").and_then(Value::as_str).unwrap_or(&self.channel).to_string(),
        })
    }
}

#[derive(Clone, Debug)]
pub struct UpdateState {
    pub supported: bool,
    pub reason: String,
    pub platform: String,
    pub arch: String,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub channel: String,
    pub auto_install: bool,
    pub auto_check: bool,
    pub phase: String,
    pub progress: Option<u32>,
    pub has_update: bool,
    pub html_url: Option<String>,
    pub download_url: Option<String>,
    pub release_notes: Option<String>,
    pub manual_update: bool,
    pub can_install: bool,
    pub can_restart: bool,
    pub error: Option<String>,
}

impl UpdateState {
    pub fn to_json(&self) -> Value {
        json!({
            "supported": self.supported,
            "reason": self.reason,
            "platform": self.platform,
            "arch": self.arch,
            "currentVersion": self.current_version,
            "latestVersion": self.latest_version,
            "channel": self.channel,
            "autoInstall": self.auto_install,
            "autoCheck": self.auto_check,
            "phase": self.phase,
            "progress": self.progress,
            "hasUpdate": self.has_update,
            "htmlUrl": self.html_url,
            "downloadUrl": self.download_url,
            "releaseNotes": self.release_notes,
            "manualUpdate": self.manual_update,
            "macManualUpdate": self.platform == "macos",
            "canInstall": self.can_install,
            "canRestart": self.can_restart,
            "error": self.error,
        })
    }
}

#[derive(Clone, Debug)]
pub struct AssetInfo {
    pub id: Option<i64>,
    pub name: String,
    pub size: u64,
    pub api_url: Option<String>,
    pub browser_url: Option<String>,
}

impl AssetInfo {
    fn from_value(v: &Value) -> Self {
        Self {
            id: v.get("id").and_then(Value::as_i64),
            name: v.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
            size: v.get("size").and_then(Value::as_u64).unwrap_or(0),
            api_url: v.get("url").and_then(Value::as_str).map(str::to_string),
            browser_url: v
                .get("browser_download_url")
                .and_then(Value::as_str)
                .map(str::to_string),
        }
    }

    pub fn download_urls(&self) -> Vec<String> {
        // browser_download_url 不消耗 GitHub API 匿名配额，优先使用；私有仓库 404 时回退 API 地址。
        [self.browser_url.clone(), self.api_url.clone()].into_iter().flatten().filter(|s| !s.is_empty()).collect()
    }
}

#[derive(Clone, Debug)]
pub struct SelectedRelease {
    pub version: String,
    pub tag_name: String,
    pub html_url: String,
    pub body: String,
    pub assets: Vec<AssetInfo>,
}

pub fn parse_semver(input: &str) -> Option<((u64, u64, u64), Vec<String>)> {
    let text = input.trim().trim_start_matches('v');
    let core_and_pre = text.split('+').next().unwrap_or("");
    let mut parts = core_and_pre.splitn(2, '-');
    let nums = parts.next()?;
    let pre = parts.next();
    let mut ns = nums.split('.');
    let major: u64 = ns.next()?.parse().ok()?;
    let minor: u64 = ns.next()?.parse().ok()?;
    let patch: u64 = ns.next()?.parse().ok()?;
    if ns.next().is_some() {
        return None;
    }
    let prerelease: Vec<String> = match pre {
        Some(p) if !p.is_empty() => p.split('.').map(str::to_string).collect(),
        Some(_) => return None,
        None => Vec::new(),
    };
    if prerelease.iter().any(|p| p.is_empty()) {
        return None;
    }
    Some(((major, minor, patch), prerelease))
}

pub fn cmp_semver(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let (na, pa) = match parse_semver(a) {
        Some(v) => v,
        None => return a.cmp(b),
    };
    let (nb, pb) = match parse_semver(b) {
        Some(v) => v,
        None => return a.cmp(b),
    };
    if na != nb {
        return na.cmp(&nb);
    }
    match (pa.is_empty(), pb.is_empty()) {
        (true, true) => return Ordering::Equal,
        (true, false) => return Ordering::Greater,
        (false, true) => return Ordering::Less,
        (false, false) => {}
    }
    let len = pa.len().max(pb.len());
    for i in 0..len {
        if i >= pa.len() {
            return Ordering::Less;
        }
        if i >= pb.len() {
            return Ordering::Greater;
        }
        let ai = &pa[i];
        let bi = &pb[i];
        if ai == bi {
            continue;
        }
        let an = ai.parse::<u64>();
        let bn = bi.parse::<u64>();
        return match (an, bn) {
            (Ok(x), Ok(y)) => x.cmp(&y),
            (Ok(_), Err(_)) => Ordering::Less,
            (Err(_), Ok(_)) => Ordering::Greater,
            (Err(_), Err(_)) => ai.cmp(bi),
        };
    }
    Ordering::Equal
}

pub fn pick_latest_release(releases: &[Value], channel: &str) -> Option<SelectedRelease> {
    let stable_only = channel == "stable";
    let mut candidates: Vec<SelectedRelease> = releases
        .iter()
        .filter_map(|r| {
            if r.get("draft").and_then(Value::as_bool).unwrap_or(false) {
                return None;
            }
            let prerelease_flag = r.get("prerelease").and_then(Value::as_bool).unwrap_or(false);
            if stable_only && prerelease_flag {
                return None;
            }
            let tag = r.get("tag_name").and_then(Value::as_str).unwrap_or("").trim().to_string();
            let version = tag.trim_start_matches('v').to_string();
            parse_semver(&version)?;
            let assets = r.get("assets").and_then(Value::as_array).map(|arr| arr.iter().map(AssetInfo::from_value).collect()).unwrap_or_default();
            Some(SelectedRelease {
                version,
                tag_name: tag,
                html_url: r.get("html_url").and_then(Value::as_str).unwrap_or("").to_string(),
                body: r.get("body").and_then(Value::as_str).unwrap_or("").chars().take(8000).collect(),
                assets,
            })
        })
        .collect();
    candidates.sort_by(|a, b| cmp_semver(&b.version, &a.version));
    candidates.into_iter().next()
}

pub fn pick_platform_asset(assets: &[AssetInfo], platform: &str, arch: &str) -> Option<AssetInfo> {
    let match_ext = |a: &AssetInfo, ext: &str| a.name.to_ascii_lowercase().ends_with(ext);
    let arch_ok = |a: &AssetInfo| {
        let n = a.name.to_ascii_lowercase();
        match arch {
            "aarch64" => n.contains("arm64") || n.contains("aarch64"),
            _ => !n.contains("arm64") && !n.contains("aarch64"),
        }
    };
    match platform {
        "linux" => assets
            .iter()
            .filter(|a| match_ext(a, ".appimage"))
            .find(|a| arch_ok(a))
            .or_else(|| assets.iter().find(|a| match_ext(a, ".appimage")))
            .cloned(),
        "windows" => {
            let mut exes: Vec<&AssetInfo> = assets.iter().filter(|a| match_ext(a, ".exe")).collect();
            // 优先 NSIS setup 安装包
            exes.sort_by_key(|a| if a.name.to_ascii_lowercase().contains("setup") { 0 } else { 1 });
            exes.iter().find(|a| arch_ok(a)).map(|a| (*a).clone()).or_else(|| exes.first().map(|a| (*a).clone()))
        }
        "macos" => assets
            .iter()
            .filter(|a| match_ext(a, ".dmg"))
            .find(|a| arch_ok(a))
            .cloned(),
        _ => None,
    }
}

pub fn is_allowed_download_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    h == "api.github.com" || h == "github.com" || h == "codeload.github.com" || h.ends_with(".githubusercontent.com")
}

pub fn validate_download_url(raw: &str) -> Result<Url, String> {
    let u = Url::parse(raw).map_err(|_| format!("无效的下载 URL: {raw}"))?;
    if u.scheme() != "https" {
        return Err(format!("下载地址必须使用 HTTPS: {raw}"));
    }
    if !u.username().is_empty() || u.password().is_some() {
        return Err("下载 URL 不允许包含凭据".into());
    }
    let host = u.host_str().unwrap_or("");
    if !is_allowed_download_host(host) {
        return Err(format!("下载地址域名不在允许范围内: {host}"));
    }
    Ok(u)
}

pub fn is_loopback_http(url_str: &str) -> bool {
    if let Ok(u) = Url::parse(url_str) {
        return u.scheme() == "http" && matches!(u.host_str(), Some("127.0.0.1") | Some("localhost"));
    }
    false
}

pub fn parse_sha256_sums(text: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split_whitespace();
        let hash = parts.next().unwrap_or("");
        if hash.len() != 64 || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
            continue;
        }
        let rest = line[hash.len()..].trim_start();
        let name = rest.strip_prefix('*').unwrap_or(rest).trim();
        if name.is_empty() {
            continue;
        }
        map.insert(name.to_string(), hash.to_ascii_lowercase());
        let base = Path::new(name).file_name().and_then(|s| s.to_str()).unwrap_or(name).to_string();
        map.entry(base).or_insert_with(|| hash.to_ascii_lowercase());
    }
    map
}

pub fn sha256_file(path: &Path) -> Result<String, String> {
    let mut f = std::fs::File::open(path).map_err(|e| format!("打开更新包失败: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        use std::io::Read;
        let n = f.read(&mut buf).map_err(|e| format!("读取更新包失败: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

pub fn install_appimage_file(verified_file: &Path, appimage_path: &Path) -> Result<(), String> {
    if !appimage_path.exists() {
        return Err(format!("当前 AppImage 路径不存在: {}", appimage_path.display()));
    }
    let parent = appimage_path.parent().ok_or_else(|| "无法解析 AppImage 父目录".to_string())?;
    let tmp = parent.join(format!(".cr-update-{}.tmp", std::process::id()));
    if tmp.exists() {
        let _ = std::fs::remove_file(&tmp);
    }
    std::fs::copy(verified_file, &tmp).map_err(|e| format!("复制更新包到目标目录失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))
            .map_err(|e| format!("设置 AppImage 可执行权限失败: {e}"))?;
    }
    std::fs::rename(&tmp, appimage_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("替换 AppImage 失败: {e}")
    })
}

pub fn write_restart_helper(dir: &Path, appimage_path: &Path, parent_pid: u32) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let script_path = dir.join(format!("restart-{parent_pid}.sh"));
    let quoted = appimage_path.to_string_lossy().replace('\'', "'\\''");
    let content = format!(
        "#!/bin/sh\nPID={parent_pid}\nAPP='{quoted}'\nfor i in $(seq 1 50); do\n  kill -0 \"$PID\" 2>/dev/null || break\n  sleep 0.2\ndone\nexec \"$APP\"\n"
    );
    std::fs::write(&script_path, content).map_err(|e| format!("写入重启脚本失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
    }
    Ok(script_path)
}

pub struct UpdateManager {
    dir: PathBuf,
    current_version: String,
    platform: String,
    arch: String,
    appimage_path: Option<PathBuf>,
    config: tokio::sync::RwLock<UpdateConfig>,
    state: tokio::sync::RwLock<UpdateState>,
    selected_assets: Mutex<Vec<AssetInfo>>,
    op_lock: tokio::sync::Mutex<()>,
    client: reqwest::Client,
}

impl UpdateManager {
    pub fn new(dir: PathBuf, current_version: String, platform: String, arch: String, appimage_path: Option<PathBuf>) -> Self {
        let config = load_config(&dir);
        let appimage_ok = platform == "windows" || (platform == "linux" && appimage_path.as_ref().map(|p| p.exists()).unwrap_or(false));
        let can_install = (platform == "windows" || platform == "linux") && appimage_ok;
        let reason = match platform.as_str() {
            "macos" => "macOS 请下载安装包覆盖安装",
            "linux" if !appimage_ok => "未检测到可更新的 AppImage 路径，仅支持检查并手动下载替换",
            _ => "",
        };
        let state = UpdateState {
            supported: true,
            reason: reason.to_string(),
            platform: platform.clone(),
            arch,
            current_version,
            latest_version: None,
            channel: config.channel.clone(),
            auto_install: config.auto_install,
            auto_check: config.auto_check,
            phase: "idle".into(),
            progress: None,
            has_update: false,
            html_url: None,
            download_url: None,
            release_notes: None,
            manual_update: !can_install,
            can_install,
            can_restart: false,
            error: None,
        };
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            dir,
            current_version: state.current_version.clone(),
            platform: state.platform.clone(),
            arch: state.arch.clone(),
            appimage_path,
            config: tokio::sync::RwLock::new(config),
            state: tokio::sync::RwLock::new(state),
            selected_assets: Mutex::new(Vec::new()),
            op_lock: tokio::sync::Mutex::new(()),
            client,
        }
    }

    fn emit(&self, app: Option<&tauri::AppHandle>, value: &Value) {
        if let Some(handle) = app {
            let _ = handle.emit_to("main", "desktop:update", value.clone());
        }
    }

    pub async fn get_state(&self) -> Value {
        self.state.read().await.to_json()
    }

    pub async fn set_config(&self, patch: &Value, app: Option<&tauri::AppHandle>) -> Result<Value, String> {
        let mut cfg = self.config.write().await;
        let next = cfg.apply_patch(patch)?;
        save_config(&self.dir, &next)?;
        *cfg = next.clone();
        drop(cfg);
        {
            let mut st = self.state.write().await;
            st.channel = next.channel.clone();
            st.auto_install = next.auto_install;
            st.auto_check = next.auto_check;
            if patch.get("channel").is_some() {
                st.latest_version = None;
                st.has_update = false;
                st.phase = "idle".into();
            }
            let out = st.to_json();
            self.emit(app, &out);
            Ok(out)
        }
    }

    pub async fn check(&self, app: Option<&tauri::AppHandle>) -> Value {
        let Ok(_guard) = self.op_lock.try_lock() else {
            return self.get_state().await;
        };
        {
            let mut st = self.state.write().await;
            st.phase = "checking".into();
            st.error = None;
            let v = st.to_json();
            self.emit(app, &v);
        }
        let result = self.do_check().await;
        let mut st = self.state.write().await;
        match result {
            Ok(Some(rel)) => {
                *self.selected_assets.lock().unwrap() = rel.assets.clone();
                let asset = pick_platform_asset(&rel.assets, &self.platform, &self.arch);
                let has_update = cmp_semver(&self.current_version, &rel.version) == std::cmp::Ordering::Less;
                let can_install = (self.platform == "windows" || self.platform == "linux")
                    && (self.platform == "windows" || self.appimage_path.as_ref().map(|p| p.exists()).unwrap_or(false))
                    && asset.is_some();
                st.latest_version = Some(rel.version.clone());
                st.html_url = Some(if rel.html_url.is_empty() { format!("https://github.com/{}/releases", DEFAULT_REPO) } else { rel.html_url });
                st.release_notes = Some(rel.body);
                st.has_update = has_update;
                st.can_install = can_install;
                st.can_restart = false;
                st.error = None;
                st.phase = if has_update { "available".into() } else { "up_to_date".into() };
                st.manual_update = !can_install;
                st.reason = match self.platform.as_str() {
                    "macos" => "macOS 请下载安装包覆盖安装".into(),
                    "linux" if !can_install => "AppImage 路径不可写或未找到对应平台安装包，请手动下载替换".into(),
                    "windows" if !can_install => "未找到对应平台安装包，请前往 Release 页面下载".into(),
                    _ => String::new(),
                };
                st.download_url = asset.and_then(|a| a.download_urls().into_iter().next()).or_else(|| st.html_url.clone());
            }
            Ok(None) => {
                st.phase = "up_to_date".into();
                st.has_update = false;
                st.can_restart = false;
                st.reason = "当前渠道暂无符合条件的 Release，可尝试切换更新渠道".into();
            }
            Err(e) => {
                st.phase = "error".into();
                st.error = Some(e);
                st.can_restart = false;
            }
        }
        let out = st.to_json();
        drop(st);
        self.emit(app, &out);
        out
    }

    async fn do_check(&self) -> Result<Option<SelectedRelease>, String> {
        let api_base = std::env::var("CR_UPDATE_GITHUB_API_URL").unwrap_or_else(|_| DEFAULT_API_BASE.into());
        let api_base = api_base.trim_end_matches('/');
        if !api_base.starts_with("https://") && !is_loopback_http(&format!("{api_base}/")) {
            return Err("GitHub API 地址必须为 HTTPS".into());
        }
        let channel = self.config.read().await.channel.clone();
        let mut url = format!("{api_base}/repos/{DEFAULT_REPO}/releases?per_page=50");
        if !is_valid_repo_name() {
            return Err("CR_UPDATE_GITHUB_REPO 仓库格式无效".into());
        }
        if let Ok(repo) = std::env::var("CR_UPDATE_GITHUB_REPO") {
            url = format!("{api_base}/repos/{repo}/releases?per_page=50");
        }
        let body = self.http_get_text(&url, MAX_SUMS_BYTES * 80, "application/vnd.github+json", true).await?;
        let releases: Vec<Value> = serde_json::from_str(&body).map_err(|_| "GitHub Releases 响应不是有效 JSON".to_string())?;
        Ok(pick_latest_release(&releases, &channel))
    }

    async fn http_get_text(&self, url: &str, max_bytes: u64, accept: &str, allow_loopback: bool) -> Result<String, String> {
        let urls = [url.to_string()];
        self.download_bytes_multi(&urls, max_bytes, accept, allow_loopback).await.map(|(b, _)| String::from_utf8_lossy(&b).into_owned())
    }

    async fn download_bytes_multi(&self, urls: &[String], max_bytes: u64, accept: &str, allow_loopback: bool) -> Result<(Vec<u8>, String), String> {
        let mut last_err = String::new();
        for u in urls {
            match self.request_bytes_with_redirects(u, max_bytes, accept, allow_loopback).await {
                Ok((bytes, final_url)) => return Ok((bytes, final_url)),
                Err(e) => last_err = e,
            }
        }
        Err(if last_err.is_empty() { "下载地址缺失".into() } else { last_err })
    }

    async fn request_bytes_with_redirects(&self, start_url: &str, max_bytes: u64, accept: &str, allow_loopback: bool) -> Result<(Vec<u8>, String), String> {
        let token = std::env::var("CR_UPDATE_GITHUB_TOKEN").or_else(|_| std::env::var("GITHUB_TOKEN")).ok();
        let mut current = Url::parse(start_url).map_err(|_| format!("无效 URL: {start_url}"))?;
        let mut redirects = 0usize;
        loop {
            let is_api_host = current.host_str() == Some("api.github.com");
            let loopback_ok = allow_loopback && is_loopback_http(current.as_str());
            if !loopback_ok {
                validate_download_url(current.as_str())?;
            }
            let mut req = self
                .client
                .get(current.clone())
                .header("Accept", accept)
                .header("User-Agent", format!("CrewRouter-Desktop-Updater/{}", self.current_version))
                .header("X-GitHub-Api-Version", "2022-11-28");
            if let (true, Some(tok)) = (is_api_host, &token) {
                if !tok.is_empty() {
                    req = req.header("Authorization", format!("Bearer {tok}"));
                }
            }
            let mut resp = req.send().await.map_err(|e| format!("请求失败: {e}"))?;
            let status = resp.status().as_u16();
            if matches!(status, 301 | 302 | 303 | 307 | 308) {
                redirects += 1;
                if redirects > MAX_REDIRECTS {
                    return Err(format!("下载重定向次数超过上限（{MAX_REDIRECTS} 次）"));
                }
                let loc = resp.headers().get("location").and_then(|v| v.to_str().ok()).ok_or_else(|| "重定向缺少 Location".to_string())?;
                current = current.join(loc).map_err(|_| format!("无效的重定向地址: {loc}"))?;
                // 跨域跳到非 api.github.com 时下一次循环不会携带 Authorization
                continue;
            }
            if status != 200 {
                return Err(format!("下载失败 HTTP {status}"));
            }
            if resp.content_length().unwrap_or(0) > max_bytes {
                return Err("下载文件超过大小限制".into());
            }
            let mut out: Vec<u8> = Vec::new();
            while let Some(chunk) = resp.chunk().await.map_err(|e| format!("读取下载流失败: {e}"))? {
                out.extend_from_slice(&chunk);
                if out.len() as u64 > max_bytes {
                    return Err("下载文件超过大小限制".into());
                }
            }
            return Ok((out, current.to_string()));
        }
    }

    pub async fn install(&self, app: &tauri::AppHandle) -> Result<Value, String> {
        if self.platform == "macos" {
            let url = {
                let st = self.state.read().await;
                st.download_url.clone().or_else(|| st.html_url.clone())
            }
            .ok_or_else(|| "请先检查更新".to_string())?;
            let parsed = validate_download_url(&url)?;
            if parsed.host_str() != Some("github.com") {
                return Err("仅允许打开 github.com 的下载链接".into());
            }
            tauri_plugin_opener::OpenerExt::opener(app)
                .open_url(parsed.as_str(), None::<&str>)
                .map_err(|e| format!("打开下载页失败: {e}"))?;
            return Ok(self.get_state().await);
        }

        if !self.state.read().await.has_update {
            let checked = self.check(Some(app)).await;
            if checked.get("hasUpdate").and_then(Value::as_bool) != Some(true) {
                return Ok(checked);
            }
        }
        let Ok(_guard) = self.op_lock.try_lock() else {
            return Err("已有更新任务正在执行".into());
        };
        let assets = self.selected_assets.lock().unwrap().clone();
        let asset = pick_platform_asset(&assets, &self.platform, &self.arch).ok_or_else(|| "Release 中未找到当前平台的安装包".to_string())?;
        let suffix = match self.platform.as_str() {
            "windows" => "windows",
            _ => "linux",
        };
        let sums_asset = assets
            .iter()
            .find(|a| a.name == format!("SHA256SUMS-{suffix}.txt"))
            .or_else(|| assets.iter().find(|a| a.name == "SHA256SUMS.txt"))
            .ok_or_else(|| "Release 缺少平台 SHA256SUMS 校验文件，已拒绝安装".to_string())?;

        {
            let mut st = self.state.write().await;
            st.phase = "downloading".into();
            st.progress = Some(0);
            let v = st.to_json();
            self.emit(Some(app), &v);
        }

        let work = self.dir.join("downloads");
        std::fs::create_dir_all(&work).map_err(|e| format!("创建更新目录失败: {e}"))?;
        let safe_name = Path::new(&asset.name).file_name().and_then(|s| s.to_str()).unwrap_or("bundle.bin").to_string();
        let dest = work.join(&safe_name);
        let partial = work.join(format!("{safe_name}.part"));

        let token = std::env::var("CR_UPDATE_GITHUB_TOKEN").or_else(|_| std::env::var("GITHUB_TOKEN")).ok();
        let fetch_to_file = |urls: Vec<String>, out_path: PathBuf, max_bytes: u64| {
            let client = self.client.clone();
            let current_version = self.current_version.clone();
            async move {
                let mut last_err = String::new();
                for u in urls {
                    match stream_to_file(&client, &u, &out_path, max_bytes, &current_version, token.as_deref()).await {
                        Ok(_) => return Ok(out_path),
                        Err(e) => last_err = e,
                    }
                }
                Err(last_err)
            }
        };

        // 1) 下载 SHA256SUMS（小文件）与安装包
        let sums_text = self
            .download_bytes_multi(&sums_asset.download_urls(), MAX_SUMS_BYTES, "application/octet-stream", false)
            .await
            .map_err(|e| format!("下载校验文件失败: {e}"))?
            .0;
        let sums_text = String::from_utf8_lossy(&sums_text).to_string();
        let expected = parse_sha256_sums(&sums_text)
            .get(&asset.name)
            .cloned()
            .ok_or_else(|| format!("SHA256SUMS 中未找到 {} 的校验值", asset.name))?;

        let out_for_dl = partial.clone();
        let dl_result = fetch_to_file(asset.download_urls(), out_for_dl.clone(), MAX_BUNDLE_BYTES).await;
        if let Err(e) = dl_result {
            let _ = std::fs::remove_file(&partial);
            let mut st = self.state.write().await;
            st.phase = "error".into();
            st.error = Some(e.clone());
            self.emit(Some(app), &st.to_json());
            return Err(e);
        }

        let actual = tokio::task::spawn_blocking(move || sha256_file(&out_for_dl))
            .await
            .map_err(|e| e.to_string())??;
        if !actual.eq_ignore_ascii_case(&expected) {
            let _ = std::fs::remove_file(&partial);
            let msg = "更新包 SHA256 校验失败，已拒绝安装";
            let mut st = self.state.write().await;
            st.phase = "error".into();
            st.error = Some(msg.into());
            self.emit(Some(app), &st.to_json());
            return Err(msg.into());
        }
        if partial.exists() {
            let _ = std::fs::remove_file(&dest);
            std::fs::rename(&partial, &dest).map_err(|e| format!("保存更新包失败: {e}"))?;
        }

        if self.platform == "linux" {
            let appimage_path = self.appimage_path.clone().ok_or_else(|| "未检测到 APPIMAGE 路径".to_string())?;
            install_appimage_file(&dest, &appimage_path)?;
            {
                let mut st = self.state.write().await;
                st.phase = "downloaded".into();
                st.progress = Some(100);
                st.can_restart = true;
            }
            let script = write_restart_helper(&self.dir, &appimage_path, std::process::id())?;
            std::process::Command::new("setsid")
                .arg("sh")
                .arg(&script)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .map_err(|e| format!("启动重启助手失败: {e}"))?;
            let out = self.get_state().await;
            self.emit(Some(app), &out);
            app.exit(0);
            return Ok(out);
        }

        if self.platform == "windows" {
            std::process::Command::new(&dest)
                .arg("/S")
                .spawn()
                .map_err(|e| format!("启动 NSIS 安装程序失败: {e}"))?;
            {
                let mut st = self.state.write().await;
                st.phase = "downloaded".into();
                st.progress = Some(100);
                st.can_restart = true;
            }
            let out = self.get_state().await;
            self.emit(Some(app), &out);
            app.exit(0);
            return Ok(out);
        }

        Ok(self.get_state().await)
    }

    pub fn start_background(self: std::sync::Arc<Self>, app: tauri::AppHandle) {
        let mgr = self.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            loop {
                let auto_check = mgr.config.read().await.auto_check;
                if auto_check {
                    let st = mgr.check(Some(&app)).await;
                    let auto_install = mgr.config.read().await.auto_install;
                    if auto_install
                        && st.get("hasUpdate").and_then(Value::as_bool) == Some(true)
                        && st.get("canInstall").and_then(Value::as_bool) == Some(true)
                    {
                        let _ = mgr.install(&app).await;
                    }
                }
                tokio::time::sleep(std::time::Duration::from_secs(6 * 3600)).await;
            }
        });
    }
}

async fn stream_to_file(
    client: &reqwest::Client,
    start_url: &str,
    out_path: &Path,
    max_bytes: u64,
    current_version: &str,
    token: Option<&str>,
) -> Result<(), String> {
    let mut current = Url::parse(start_url).map_err(|_| format!("无效 URL: {start_url}"))?;
    let mut redirects = 0usize;
    loop {
        validate_download_url(current.as_str())?;
        let mut req = client
            .get(current.clone())
            .header("Accept", "application/octet-stream")
            .header("User-Agent", format!("CrewRouter-Desktop-Updater/{current_version}"));
        if current.host_str() == Some("api.github.com") {
            if let Some(tok) = token {
                req = req.header("Authorization", format!("Bearer {tok}"));
            }
        }
        let mut resp = req.send().await.map_err(|e| format!("请求失败: {e}"))?;
        let status = resp.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            redirects += 1;
            if redirects > MAX_REDIRECTS {
                return Err("下载重定向次数超过上限".into());
            }
            let loc = resp.headers().get("location").and_then(|v| v.to_str().ok()).ok_or_else(|| "重定向缺少 Location".to_string())?;
            current = current.join(loc).map_err(|_| format!("重定向地址无效: {loc}"))?;
            continue;
        }
        if status != 200 {
            return Err(format!("下载失败 HTTP {status}"));
        }
        if resp.content_length().unwrap_or(0) > max_bytes {
            return Err("下载文件超过大小限制".into());
        }
        if out_path.exists() {
            let _ = std::fs::remove_file(out_path);
        }
        let mut file = tokio::fs::File::create(out_path).await.map_err(|e| format!("创建临时下载文件失败: {e}"))?;
        let mut received: u64 = 0;
        while let Some(chunk) = resp.chunk().await.map_err(|e| format!("读取下载流失败: {e}"))? {
            received += chunk.len() as u64;
            if received > max_bytes {
                drop(file);
                let _ = std::fs::remove_file(out_path);
                return Err("下载文件超过大小限制".into());
            }
            tokio::io::AsyncWriteExt::write_all(&mut file, &chunk).await.map_err(|e| format!("写入更新包失败: {e}"))?;
        }
        tokio::io::AsyncWriteExt::flush(&mut file).await.map_err(|e| format!("刷新下载文件失败: {e}"))?;
        if received < 100 {
            let _ = std::fs::remove_file(out_path);
            return Err("下载文件过小，可能不是有效安装包".into());
        }
        return Ok(());
    }
}

fn is_valid_repo_name() -> bool {
    if let Ok(repo) = std::env::var("CR_UPDATE_GITHUB_REPO") {
        let mut parts = repo.split('/');
        let (a, b) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        return !a.is_empty() && !b.is_empty() && parts.next().is_none() && repo.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_' | '.'));
    }
    true
}

fn load_config(dir: &Path) -> UpdateConfig {
    let path = dir.join("update-config.json");
    let Ok(text) = std::fs::read_to_string(path) else {
        return UpdateConfig::default();
    };
    let Ok(v) = serde_json::from_str::<Value>(&text) else {
        return UpdateConfig::default();
    };
    UpdateConfig::default().apply_patch(&v).unwrap_or_default()
}

fn save_config(dir: &Path, cfg: &UpdateConfig) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("创建配置目录失败: {e}"))?;
    let tmp = dir.join(format!("update-config.json.tmp-{}", std::process::id()));
    let data = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    let mut f = std::fs::File::create(&tmp).map_err(|e| format!("写入配置失败: {e}"))?;
    f.write_all(data.as_bytes()).map_err(|e| format!("写入配置失败: {e}"))?;
    f.sync_all().ok();
    std::fs::rename(&tmp, dir.join("update-config.json")).map_err(|e| format!("替换配置文件失败: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("cr-tauri-update-{}-{}-{}", tag, std::process::id(), uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn semver_prerelease_ordering() {
        assert_eq!(cmp_semver("27.0.0-beta.5", "27.0.0-beta.6"), std::cmp::Ordering::Less);
        assert_eq!(cmp_semver("27.0.0-beta.6", "27.0.0"), std::cmp::Ordering::Less);
        assert_eq!(cmp_semver("v27.0.0", "27.0.0"), std::cmp::Ordering::Equal);
        assert_eq!(cmp_semver("27.0.0-rc.2", "27.0.0-rc.10"), std::cmp::Ordering::Less);
    }

    #[test]
    fn release_channel_and_unordered_selection() {
        let list = vec![
            json!({"tag_name": "v27.0.0-beta.4", "prerelease": true, "draft": false}),
            json!({"tag_name": "v27.0.0", "prerelease": false, "draft": false}),
            json!({"tag_name": "v27.2.0-beta.1", "prerelease": true, "draft": false}),
            json!({"tag_name": "v99.0.0-beta.1", "prerelease": true, "draft": true}),
        ];
        assert_eq!(pick_latest_release(&list, "beta").unwrap().version, "27.2.0-beta.1");
        assert_eq!(pick_latest_release(&list, "stable").unwrap().version, "27.0.0");
    }

    #[test]
    fn platform_asset_matching() {
        let assets = vec![
            AssetInfo { id: Some(1), name: "CrewRouter.Desktop-27.0.0-arm64.dmg".into(), size: 100, api_url: None, browser_url: Some("https://github.com/a".into()) },
            AssetInfo { id: Some(2), name: "CrewRouter.Desktop-27.0.0.dmg".into(), size: 100, api_url: None, browser_url: Some("https://github.com/b".into()) },
            AssetInfo { id: Some(3), name: "CrewRouter_27.0.0_x64-setup.exe".into(), size: 100, api_url: None, browser_url: None },
            AssetInfo { id: Some(4), name: "CrewRouter_27.0.0_amd64.AppImage".into(), size: 100, api_url: None, browser_url: None },
        ];
        assert_eq!(pick_platform_asset(&assets, "macos", "aarch64").unwrap().id, Some(1));
        assert_eq!(pick_platform_asset(&assets, "macos", "x86_64").unwrap().id, Some(2));
        assert_eq!(pick_platform_asset(&assets, "windows", "x86_64").unwrap().id, Some(3));
        assert_eq!(pick_platform_asset(&assets, "linux", "x86_64").unwrap().id, Some(4));
    }

    #[test]
    fn download_url_allowlist_and_sha256_sums() {
        assert!(validate_download_url("https://github.com/a/b/releases/download/v1/x.AppImage").is_ok());
        assert!(validate_download_url("https://release-assets.githubusercontent.com/github-production-release-asset/1/x").is_ok());
        assert!(validate_download_url("http://github.com/x").is_err());
        assert!(validate_download_url("https://evil.example.com/x").is_err());
        assert!(validate_download_url("https://user:secret-pass@github.com/x").is_err());
        assert!(validate_download_url("https://127.0.0.1/x").is_err());

        let h = "a".repeat(64);
        let sums = format!("{h}  *./nested/CrewRouter.AppImage\n");
        let map = parse_sha256_sums(&sums);
        assert_eq!(map.get("CrewRouter.AppImage"), Some(&h));
    }

    #[test]
    fn appimage_atomic_replace_and_config_roundtrip() {
        let dir = temp_dir("install");
        let appimage = dir.join("CrewRouter.AppImage");
        std::fs::write(&appimage, b"old-binary").unwrap();
        let fresh = dir.join("new-download");
        std::fs::write(&fresh, b"new-binary-content-for-update").unwrap();
        install_appimage_file(&fresh, &appimage).unwrap();
        assert_eq!(std::fs::read(&appimage).unwrap(), b"new-binary-content-for-update");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&appimage).unwrap().permissions().mode() & 0o111, 0o111);
        }

        let cfg = UpdateConfig::default().apply_patch(&json!({"autoInstall": true, "channel": "stable"})).unwrap();
        save_config(&dir, &cfg).unwrap();
        let loaded = load_config(&dir);
        assert!(loaded.auto_install);
        assert_eq!(loaded.channel, "stable");
        assert!(UpdateConfig::default().apply_patch(&json!({"channel": "nightly"})).is_err());
        assert!(UpdateConfig::default().apply_patch(&json!({"autoInstall": "yes"})).is_err());

        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn real_http_check_against_local_stub_server() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let body = serde_json::to_string(&vec![
            json!({"tag_name": "v27.0.0-beta.99", "prerelease": true, "draft": false, "html_url": "https://github.com/BloretCrew/CrewRouter/releases/tag/v27.0.0-beta.99", "assets": []}),
        ]).unwrap();
        let body_clone = body.clone();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let _ = sock.read(&mut buf).await.unwrap();
            let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body_clone.len(), body_clone);
            sock.write_all(resp.as_bytes()).await.unwrap();
            let _ = sock.shutdown().await;
        });

        std::env::set_var("CR_UPDATE_GITHUB_API_URL", format!("http://{addr}"));
        let dir = temp_dir("http-stub");
        let mgr = UpdateManager::new(dir.clone(), "27.0.0-beta.6".into(), "linux".into(), "x86_64".into(), None);
        let out = mgr.check(None).await;
        server.await.unwrap();
        std::env::remove_var("CR_UPDATE_GITHUB_API_URL");

        assert_eq!(out.get("latestVersion").and_then(Value::as_str), Some("27.0.0-beta.99"));
        assert_eq!(out.get("hasUpdate").and_then(Value::as_bool), Some(true));
        assert_eq!(out.get("canInstall").and_then(Value::as_bool), Some(false)); // 非 AppImage 路径不可自动安装
        std::fs::remove_dir_all(&dir).ok();
    }
}
