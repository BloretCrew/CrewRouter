mod format;
mod fs_safe;
mod value;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{json, Map, Value};
use url::Url;
use uuid::Uuid;

use crate::format::{has_comments, parse_config, serialize};
use crate::fs_safe::{
    create_parent_dirs, inspect_path, read_config_file, safe_path, with_suffix_filename,
    write_new_file, FileSnapshot, MAX_FILE,
};
use crate::value::{
    apply_config, config_err, generic_write_err, get_prop, js_truthy,
};

const CLAUDE_DESKTOP_PROFILE_ID: &str = "00000000-0000-4000-8000-435200000001";
const CLAUDE_DESKTOP_PROFILE_NAME: &str = "CrewRouter";

struct ToolDef {
    id: &'static str,
    env_var: &'static str,
    default_dir: &'static str,
    filename: &'static str,
    format: &'static str,
    display_name: &'static str,
}

const TOOLS: &[ToolDef] = &[
    ToolDef { id: "claude", env_var: "CLAUDE_CONFIG_DIR", default_dir: ".claude", filename: "settings.json", format: "jsonc", display_name: "Claude Code" },
    ToolDef { id: "codex", env_var: "CODEX_HOME", default_dir: ".codex", filename: "config.toml", format: "toml", display_name: "Codex" },
    ToolDef { id: "grok", env_var: "GROK_HOME", default_dir: ".grok", filename: "config.toml", format: "toml", display_name: "Grok Build" },
    ToolDef { id: "opencode", env_var: "XDG_CONFIG_HOME", default_dir: ".config", filename: "opencode/opencode.json", format: "jsonc", display_name: "OpenCode" },
    ToolDef { id: "qwen_code", env_var: "QWEN_HOME", default_dir: ".qwen", filename: "settings.json", format: "jsonc", display_name: "Qwen Code" },
    ToolDef { id: "hermes", env_var: "HERMES_HOME", default_dir: ".hermes", filename: "config.yaml", format: "yaml", display_name: "Hermes" },
    ToolDef { id: "openclaw", env_var: "OPENCLAW_STATE_DIR", default_dir: ".openclaw", filename: "openclaw.json", format: "json5", display_name: "OpenClaw" },
];

fn find_tool(tool: &str) -> Option<&'static ToolDef> {
    TOOLS.iter().find(|t| t.id == tool)
}

#[derive(Clone, Debug)]
pub struct ClientConfigOptions {
    pub env: std::collections::HashMap<String, String>,
    pub home: std::path::PathBuf,
    pub platform: String,
}

impl Default for ClientConfigOptions {
    fn default() -> Self {
        Self {
            env: std::env::vars().collect(),
            home: dirs_fallback(),
            platform: std::env::consts::OS.to_string(),
        }
    }
}

fn dirs_fallback() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

#[async_trait::async_trait]
pub trait ConfigPrompter: Send + Sync {
    async fn confirm(&self, title: &str, message: &str, detail: &str) -> bool;
    async fn pick_directory(&self, title: &str) -> Option<PathBuf>;
    async fn is_trusted(&self) -> bool;
}

pub fn get_client_config_target(tool: &str) -> Result<Value, String> {
    get_client_config_target_with_options(tool, &ClientConfigOptions::default())
}

pub fn get_client_config_target_with_options(
    tool: &str,
    options: &ClientConfigOptions,
) -> Result<Value, String> {
    let generic = || config_err("配置路径不安全或存在额外覆盖，请使用手动配置。");
    let home_str = options.home.to_str().ok_or_else(generic)?;
    let home = safe_path(home_str, &options.home).map_err(|_| generic())?;
    let resolved = resolve_target(tool, &home, options).map_err(|_| generic())?;
    let path_val = match resolved.path {
        Some(p) => Value::String(path_str(&p)),
        None => Value::Null,
    };
    Ok(json!({ "path": path_val, "supported": resolved.supported }))
}

pub async fn write_client_config(
    request: Value,
    prompter: &dyn ConfigPrompter,
) -> Result<Value, String> {
    write_client_config_with_options(request, prompter, ClientConfigOptions::default()).await
}

static WRITE_LOCK: AtomicBool = AtomicBool::new(false);

struct BusyGuard;

impl Drop for BusyGuard {
    fn drop(&mut self) {
        WRITE_LOCK.store(false, Ordering::Release);
    }
}

fn acquire_busy() -> Result<BusyGuard, String> {
    if WRITE_LOCK
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
    {
        Ok(BusyGuard)
    } else {
        Err(config_err("已有配置写入正在进行，请稍候。"))
    }
}

fn path_str(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

fn env_nonempty<'a>(options: &'a ClientConfigOptions, key: &str) -> Option<&'a str> {
    options
        .env
        .get(key)
        .map(String::as_str)
        .filter(|s| !s.is_empty())
}

struct TargetInfo {
    path: Option<PathBuf>,
    supported: bool,
    format: &'static str,
    desktop_files: Vec<DesktopFileTarget>,
}

#[derive(Clone)]
struct DesktopFileTarget {
    path: PathBuf,
    key: &'static str,
}

fn claude_desktop_files(
    home: &Path,
    options: &ClientConfigOptions,
) -> Result<Vec<DesktopFileTarget>, String> {
    let root = match options.platform.as_str() {
        "darwin" | "macos" => home.join("Library").join("Application Support"),
        "win32" | "windows" => {
            let default_root = path_str(&home.join("AppData").join("Local"));
            let val = env_nonempty(options, "LOCALAPPDATA").unwrap_or(&default_root);
            safe_path(val, home)?
        }
        "linux" => {
            let default_root = path_str(&home.join(".config"));
            let val = env_nonempty(options, "XDG_CONFIG_HOME").unwrap_or(&default_root);
            safe_path(val, home)?
        }
        _ => return Err(config_err("当前系统暂不支持 Claude Desktop 一键配置。")),
    };
    let normal_dir = root.join("Claude");
    let threep_dir = root.join("Claude-3p");
    let library_dir = threep_dir.join("configLibrary");
    Ok(vec![
        DesktopFileTarget {
            path: normal_dir.join("claude_desktop_config.json"),
            key: "normal",
        },
        DesktopFileTarget {
            path: threep_dir.join("claude_desktop_config.json"),
            key: "threep",
        },
        DesktopFileTarget {
            path: library_dir.join("_meta.json"),
            key: "meta",
        },
        DesktopFileTarget {
            path: library_dir.join(format!("{}.json", CLAUDE_DESKTOP_PROFILE_ID)),
            key: "profile",
        },
    ])
}

fn resolve_target(
    tool: &str,
    home: &Path,
    options: &ClientConfigOptions,
) -> Result<TargetInfo, String> {
    if tool == "claude_desktop" {
        let files = claude_desktop_files(home, options)?;
        for item in &files {
            inspect_path(&item.path)?;
        }
        return Ok(TargetInfo {
            path: Some(files[3].path.clone()),
            supported: true,
            format: "jsonc",
            desktop_files: files,
        });
    }

    let Some(def) = find_tool(tool) else {
        return Ok(TargetInfo {
            path: None,
            supported: false,
            format: "",
            desktop_files: Vec::new(),
        });
    };

    if (tool == "hermes" && env_nonempty(options, "HERMES_PROFILE").is_some())
        || (tool == "openclaw" && env_nonempty(options, "OPENCLAW_PROFILE").is_some())
        || (tool == "opencode"
            && (env_nonempty(options, "OPENCODE_CONFIG").is_some()
                || env_nonempty(options, "OPENCODE_CONFIG_DIR").is_some()
                || env_nonempty(options, "OPENCODE_CONFIG_CONTENT").is_some()))
    {
        return Err(config_err("存在 profile 或额外配置覆盖，请使用手动配置。"));
    }

    let effective_home = if tool == "openclaw" {
        match env_nonempty(options, "OPENCLAW_HOME") {
            Some(oh) => safe_path(oh, home)?,
            None => home.to_path_buf(),
        }
    } else {
        home.to_path_buf()
    };

    let default_dir = path_str(&effective_home.join(def.default_dir));
    let dir_val = env_nonempty(options, def.env_var).unwrap_or(&default_dir);
    let dir = safe_path(dir_val, &effective_home)?;
    let mut file = dir.join(def.filename);

    if tool == "openclaw" {
        if let Some(custom) = env_nonempty(options, "OPENCLAW_CONFIG_PATH") {
            file = safe_path(custom, home)?;
        }
    }

    if tool == "opencode" {
        resolve_opencode_jsonc(&mut file)?;
    }

    inspect_path(&file)?;
    let managed: &[&str] = match tool {
        "claude" => &["managed-settings.json", "settings.local.json"],
        "codex" => &["managed_config.toml"],
        "openclaw" => &["clawdbot.json", "moltbot.json"],
        _ => &[],
    };
    let parent = file.parent().unwrap_or(home);
    for name in managed {
        let other = parent.join(name);
        inspect_path(&other)?;
        if other.exists() {
            return Err(config_err("配置存在托管或额外文件覆盖，请使用手动配置。"));
        }
    }

    Ok(TargetInfo {
        path: Some(file),
        supported: true,
        format: def.format,
        desktop_files: Vec::new(),
    })
}

fn jsonc_alternative(file: &Path) -> PathBuf {
    let s = path_str(file);
    if let Some(prefix) = s.strip_suffix(".json") {
        PathBuf::from(format!("{}.jsonc", prefix))
    } else {
        file.to_path_buf()
    }
}

fn resolve_opencode_jsonc(file: &mut PathBuf) -> Result<(), String> {
    let alternative = jsonc_alternative(file);
    inspect_path(&alternative)?;
    if alternative.exists() {
        if file.exists() {
            return Err(config_err("同时存在多个 OpenCode 配置，请使用手动配置。"));
        }
        *file = alternative;
    }
    Ok(())
}

fn validate_request(request: &Value) -> Result<(), String> {
    let map = request
        .as_object()
        .ok_or_else(|| config_err("配置请求字段无效。"))?;
    for key in map.keys() {
        if !matches!(key.as_str(), "tool" | "baseUrl" | "apiKey" | "model" | "project") {
            return Err(config_err("配置请求字段无效。"));
        }
    }
    let tool = map.get("tool").and_then(|v| v.as_str());
    if !tool
        .map(|t| find_tool(t).is_some() || t == "claude_desktop")
        .unwrap_or(false)
    {
        return Err(config_err("不支持此客户端自动写入。"));
    }
    for (key, max) in [("baseUrl", 2048usize), ("apiKey", 4096), ("model", 256)] {
        let valid = map
            .get(key)
            .and_then(|v| v.as_str())
            .map(|s| {
                !s.trim().is_empty()
                    && s.encode_utf16().count() <= max
                    && !s
                        .chars()
                        .any(|c| ('\u{0}'..='\u{20}').contains(&c) || c == '\u{7f}')
            })
            .unwrap_or(false);
        if !valid {
            return Err(config_err("配置请求参数无效。"));
        }
    }
    let model = map.get("model").and_then(|v| v.as_str()).unwrap_or("");
    if matches!(model, "__proto__" | "constructor" | "prototype") {
        return Err(config_err("模型名称无效。"));
    }
    let base_url = map.get("baseUrl").and_then(|v| v.as_str()).unwrap_or("");
    let url = Url::parse(base_url).map_err(|_| config_err("服务地址无效。"))?;
    let query_ok = url.query().map(|q| q.is_empty()).unwrap_or(true);
    let frag_ok = url.fragment().map(|f| f.is_empty()).unwrap_or(true);
    let pass_ok = url.password().map(|p| p.is_empty()).unwrap_or(true);
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || !pass_ok
        || !query_ok
        || !frag_ok
        || url.cannot_be_a_base()
    {
        return Err(config_err(
            "服务地址必须是无凭证、无查询参数的 HTTP(S) 地址。",
        ));
    }
    if let Some(project) = map.get("project") {
        if !project.is_boolean() || tool != Some("opencode") {
            return Err(config_err("只有 OpenCode 支持项目配置请求。"));
        }
    }
    Ok(())
}

fn check_ambiguity(cfg: &Value, text: &str, tool: &str, model: &str) -> Result<(), String> {
    for key in ["profile", "profiles", "managed", "custom_providers"] {
        if let Some(v) = get_prop(cfg, key) {
            if js_truthy(v) {
                return Err(config_err("配置存在 profile 或托管歧义，请使用手动配置。"));
            }
        }
    }

    let provider = match tool {
        "codex" => get_prop(cfg, "model_providers").and_then(|v| get_prop(v, "crewrouter")),
        "grok" => get_prop(cfg, "model").and_then(|v| get_prop(v, "crewrouter")),
        "hermes" => get_prop(cfg, "providers").and_then(|v| get_prop(v, "crewrouter")),
        _ => None,
    };
    if let Some(p) = provider {
        if js_truthy(p) {
            for k in [
                "env_key",
                "auth_provider",
                "http_headers",
                "env_http_headers",
                "extra_headers",
                "key_env",
                "api_key_env",
                "key_cmd",
                "api_mode",
            ] {
                if get_prop(p, k).is_some() {
                    return Err(config_err("配置存在认证覆盖，请使用手动配置。"));
                }
            }
        }
    }

    if tool == "qwen_code" {
        if let Some(arr) = get_prop(cfg, "modelProviders")
            .and_then(|mp| get_prop(mp, "crewrouter"))
            .and_then(|v| v.as_array())
        {
            for item in arr {
                let id_match = get_prop(item, "id").and_then(|v| v.as_str()) == Some(model);
                let auth_override = get_prop(item, "envKey").is_some() || get_prop(item, "apiKey").is_some();
                if id_match && auth_override {
                    return Err(config_err("配置存在模型认证覆盖，请使用手动配置。"));
                }
            }
        }
        let has_cr_models = get_prop(cfg, "modelProviders")
            .and_then(|mp| get_prop(mp, "crewrouter"))
            .map(js_truthy)
            .unwrap_or(false);
        if has_comments(text, false) && has_cr_models {
            return Err(config_err("无法安全保留模型列表注释，请使用手动配置。"));
        }
    }

    if let Some(p) = provider {
        let req_auth = get_prop(p, "requires_openai_auth") == Some(&Value::Bool(true));
        if req_auth || get_prop(p, "auth").is_some() {
            return Err(config_err("配置存在认证覆盖，请使用手动配置。"));
        }
    }

    if tool == "opencode" {
        let p = get_prop(cfg, "provider").and_then(|v| get_prop(v, "crewrouter"));
        let h1 = p.and_then(|v| get_prop(v, "headers"));
        let h2 = p
            .and_then(|v| get_prop(v, "options"))
            .and_then(|o| get_prop(o, "headers"));
        for headers in [h1, h2].into_iter().flatten() {
            let bad = match headers.as_object() {
                None => true,
                Some(m) => m.keys().any(|k| k.to_lowercase() == "authorization"),
            };
            if bad {
                return Err(config_err("配置存在认证请求头覆盖，请使用手动配置。"));
            }
        }
    }
    Ok(())
}

pub async fn write_client_config_with_options(
    request: Value,
    prompter: &dyn ConfigPrompter,
    options: ClientConfigOptions,
) -> Result<Value, String> {
    let _busy_guard = acquire_busy()?;
    validate_request(&request)?;
    let home_str = options
        .home
        .to_str()
        .ok_or_else(|| config_err("配置目录无效，请使用手动配置。"))?;
    let home = safe_path(home_str, &options.home)?;

    let tool = request
        .get("tool")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    if tool == "claude_desktop" {
        return write_claude_desktop(&request, prompter, &options, &home).await;
    }

    let api_key = request
        .get("apiKey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let model = request
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let raw_base = request
        .get("baseUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let base = raw_base.trim_end_matches('/');
    let norm_base = if tool == "claude" {
        base.strip_suffix("/v1").unwrap_or(base).to_string()
    } else if base.ends_with("/v1") {
        base.to_string()
    } else {
        format!("{}/v1", base)
    };

    let is_project = request
        .get("project")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let initial = resolve_target(&tool, &home, &options)?;
    let format = initial.format;
    let mut file = initial
        .path
        .clone()
        .ok_or_else(|| config_err("不支持此客户端自动写入。"))?;

    if is_project {
        let Some(picked) = prompter.pick_directory("选择 OpenCode 项目目录").await else {
            return Ok(json!({ "path": null, "backupPath": null, "canceled": true }));
        };
        let picked_str = picked
            .to_str()
            .ok_or_else(|| config_err("配置目录无效，请使用手动配置。"))?;
        let dir = safe_path(picked_str, &home)?;
        file = dir.join("opencode.json");
        resolve_opencode_jsonc(&mut file)?;
    }

    let original = read_config_file(&file, format)?;
    check_ambiguity(&original.config, &original.text, &tool, &model)?;

    let mut after = original.config.clone();
    apply_config(&mut after, &tool, &norm_base, &api_key, &model)?;
    let output = serialize(&original.text, &original.config, &after, format)?;
    if output.len() > MAX_FILE {
        return Err(config_err("配置文件合并后过大，请使用手动配置。"));
    }
    parse_config(&output, format)?;

    let display_name = find_tool(&tool).map(|d| d.display_name).unwrap_or(tool.as_str());
    let title = "写入客户端配置？";
    let message = format!("写入 {} 配置？", display_name);
    let detail = format!(
        "目标文件：{}\n将更新 CrewRouter 服务地址、认证密钥和默认模型；保留其他字段，已有文件自动备份。",
        path_str(&file)
    );
    if !prompter.confirm(title, &message, &detail).await {
        return Ok(json!({
            "path": path_str(&file),
            "backupPath": null,
            "canceled": true,
        }));
    }

    if !prompter.is_trusted().await {
        return Err(config_err("页面已变化，请重新打开配置窗口。"));
    }
    if !is_project {
        let again = resolve_target(&tool, &home, &options)?;
        if again.path.as_ref() != Some(&file) {
            return Err(config_err("目标配置已变化，请重试。"));
        }
    }

    let current = read_config_file(&file, format)?;
    if current.text != original.text || current.exists != original.exists {
        return Err(config_err("配置文件已变化，请重试。"));
    }
    inspect_path(&file)?;
    create_parent_dirs(&file)?;
    inspect_path(&file)?;

    let suffix = Uuid::new_v4().to_string();
    let backup_path = if !original.text.is_empty() {
        let bp = with_suffix_filename(&file, &format!(".crewrouter-backup-{}", suffix));
        write_new_file(&bp, &original.text).map_err(|_| generic_write_err())?;
        Some(bp)
    } else {
        None
    };

    let temp = file
        .parent()
        .unwrap_or(&home)
        .join(format!(".crewrouter-{}.tmp", suffix));
    if let Err(_) = write_new_file(&temp, &output) {
        let _ = std::fs::remove_file(&temp);
        return Err(generic_write_err());
    }

    let commit: Result<Value, String> = async {
        inspect_path(&file)?;
        let trusted = prompter.is_trusted().await;
        if !trusted || read_config_file(&file, format)?.text != original.text {
            return Err(config_err("配置或页面已变化，请重试。"));
        }
        std::fs::rename(&temp, &file).map_err(|_| generic_write_err())?;
        let bp_val = match &backup_path {
            Some(bp) => Value::String(path_str(bp)),
            None => Value::Null,
        };
        Ok(json!({
            "path": path_str(&file),
            "backupPath": bp_val,
            "canceled": false,
        }))
    }
    .await;

    match commit {
        Ok(v) => Ok(v),
        Err(e) => {
            let _ = std::fs::remove_file(&temp);
            Err(e)
        }
    }
}

struct DesktopChange {
    target: DesktopFileTarget,
    original: FileSnapshot,
    output: String,
}

fn is_internal_io_err(msg: &str) -> bool {
    msg == generic_write_err()
}

async fn write_claude_desktop(
    request: &Value,
    prompter: &dyn ConfigPrompter,
    options: &ClientConfigOptions,
    home: &Path,
) -> Result<Value, String> {
    let resolved = resolve_target("claude_desktop", home, options)?;
    let profile_path = resolved
        .path
        .clone()
        .ok_or_else(|| config_err("不支持此客户端自动写入。"))?;
    let api_key = request.get("apiKey").and_then(|v| v.as_str()).unwrap_or("");
    let model = request.get("model").and_then(|v| v.as_str()).unwrap_or("");
    let raw_base = request.get("baseUrl").and_then(|v| v.as_str()).unwrap_or("");

    let mut changes = Vec::with_capacity(resolved.desktop_files.len());
    for item in &resolved.desktop_files {
        let original = read_config_file(&item.path, "jsonc")?;
        let mut config = original.config.clone();
        if item.key == "normal" || item.key == "threep" {
            if let Some(map) = config.as_object_mut() {
                map.insert("deploymentMode".to_string(), Value::String("3p".to_string()));
            }
        } else if item.key == "profile" {
            let mut extra = Value::Object(Map::new());
            apply_config(&mut extra, "claude_desktop", raw_base, api_key, model)?;
            if let (Some(target_map), Some(extra_map)) =
                (config.as_object_mut(), extra.as_object())
            {
                for (k, v) in extra_map {
                    target_map.insert(k.clone(), v.clone());
                }
            }
        } else {
            if let Some(entries_val) = config.get("entries") {
                if !entries_val.is_array() {
                    return Err(config_err(
                        "Claude Desktop profile 清单格式异常，请手动修复。",
                    ));
                }
            }
            let mut entries = config
                .get("entries")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let found_idx = entries.iter().position(|row| {
                get_prop(row, "id").and_then(|v| v.as_str()) == Some(CLAUDE_DESKTOP_PROFILE_ID)
            });
            if let Some(idx) = found_idx {
                if let Some(map) = entries[idx].as_object_mut() {
                    map.insert(
                        "name".to_string(),
                        Value::String(CLAUDE_DESKTOP_PROFILE_NAME.to_string()),
                    );
                }
            } else {
                entries.push(json!({
                    "id": CLAUDE_DESKTOP_PROFILE_ID,
                    "name": CLAUDE_DESKTOP_PROFILE_NAME,
                }));
            }
            if let Some(map) = config.as_object_mut() {
                map.insert("entries".to_string(), Value::Array(entries));
                map.insert(
                    "appliedId".to_string(),
                    Value::String(CLAUDE_DESKTOP_PROFILE_ID.to_string()),
                );
            }
        }
        let output = serialize(&original.text, &original.config, &config, "jsonc")?;
        if output.len() > MAX_FILE {
            return Err(config_err("Claude Desktop 配置文件过大。"));
        }
        parse_config(&output, "jsonc")?;
        changes.push(DesktopChange {
            target: item.clone(),
            original,
            output,
        });
    }

    let title = "写入客户端配置？";
    let message = "写入 Claude Desktop 第三方模型配置？";
    let detail = format!(
        "将创建并启用 CrewRouter gateway profile，保留其他 profile 并备份已有文件。完成后需完全退出并重新打开 Claude Desktop。\n配置文件：\n{}",
        changes
            .iter()
            .map(|c| path_str(&c.target.path))
            .collect::<Vec<_>>()
            .join("\n")
    );
    if !prompter.confirm(title, message, &detail).await {
        return Ok(json!({
            "path": path_str(&profile_path),
            "backupPath": null,
            "canceled": true,
        }));
    }

    if !prompter.is_trusted().await {
        return Err(config_err("页面已变化，请重新打开配置窗口。"));
    }
    for item in &changes {
        let current = read_config_file(&item.target.path, "jsonc")?;
        if current.text != item.original.text || current.exists != item.original.exists {
            return Err(config_err("Claude Desktop 配置已变化，请重试。"));
        }
        create_parent_dirs(&item.target.path)?;
        inspect_path(&item.target.path)?;
    }

    let suffix = Uuid::new_v4().to_string();
    let mut staged: Vec<(&DesktopChange, PathBuf)> = Vec::new();
    let mut backups: Vec<String> = Vec::new();
    let mut committed: Vec<(&DesktopChange, PathBuf)> = Vec::new();

    let result: Result<Value, String> = async {
        for item in &changes {
            let temp = item
                .target
                .path
                .parent()
                .unwrap_or(home)
                .join(format!(".crewrouter-{}-{}.tmp", item.target.key, suffix));
            write_new_file(&temp, &item.output).map_err(|_| generic_write_err())?;
            staged.push((item, temp));
            if !item.original.text.is_empty() {
                let bp = with_suffix_filename(
                    &item.target.path,
                    &format!(".crewrouter-backup-{}", suffix),
                );
                write_new_file(&bp, &item.original.text).map_err(|_| generic_write_err())?;
                backups.push(path_str(&bp));
            }
        }
        if !prompter.is_trusted().await {
            return Err(config_err("页面已变化，请重新打开配置窗口。"));
        }
        for (item, _) in &staged {
            let current = read_config_file(&item.target.path, "jsonc")?;
            if current.text != item.original.text {
                return Err(config_err("Claude Desktop 配置已变化，请重试。"));
            }
        }
        for (item, temp) in &staged {
            std::fs::rename(temp, &item.target.path).map_err(|_| generic_write_err())?;
            committed.push((item, (*temp).clone()));
        }
        let bp_val = if backups.is_empty() {
            Value::Null
        } else {
            Value::String(backups.join("\n"))
        };
        Ok(json!({
            "path": path_str(&profile_path),
            "backupPath": bp_val,
            "canceled": false,
        }))
    }
    .await;

    // 清理所有仍残留的临时文件（已 rename 的会被忽略）。
    for (_, temp) in &staged {
        let _ = std::fs::remove_file(temp);
    }

    match result {
        Ok(v) => Ok(v),
        Err(e) => {
            for (item, _) in committed.iter().rev() {
                if !item.original.text.is_empty() {
                    let rollback = item
                        .target
                        .path
                        .parent()
                        .unwrap_or(home)
                        .join(format!(
                            ".crewrouter-rollback-{}-{}.tmp",
                            item.target.key, suffix
                        ));
                    if write_new_file(&rollback, &item.original.text).is_ok() {
                        if std::fs::rename(&rollback, &item.target.path).is_err() {
                            let _ = std::fs::remove_file(&rollback);
                        }
                    }
                } else {
                    let _ = std::fs::remove_file(&item.target.path);
                }
            }
            if is_internal_io_err(&e) {
                Err(config_err("Claude Desktop 多文件配置写入失败；已尽力恢复原配置。"))
            } else {
                Err(e)
            }
        }
    }
}
