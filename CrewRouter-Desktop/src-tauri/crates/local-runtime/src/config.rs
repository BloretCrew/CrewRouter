use crate::util::{
    create_private_dir_all, is_inherited_config_key, random_hex, sha256_hex, write_private_file_atomic,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

pub const DESKTOP_PASSPORT_APP_ID: &str = "CREWROUTER_DESKTOP_PASSPORT_APP_ID";
pub const DESKTOP_PASSPORT_APP_SECRET: &str = "CREWROUTER_DESKTOP_PASSPORT_APP_SECRET";

#[derive(Clone, Debug)]
pub struct RuntimePaths {
    pub runtime_dir: PathBuf,
    pub config_path: PathBuf,
    pub data_dir: PathBuf,
    pub logs_dir: PathBuf,
}

pub fn merge_value(base: &mut Value, overrides: &Value) {
    if let (Some(base_map), Some(over_map)) = (base.as_object_mut(), overrides.as_object()) {
        for (k, v) in over_map {
            match base_map.get_mut(k) {
                Some(existing) if existing.is_object() && v.is_object() => merge_value(existing, v),
                _ => {
                    base_map.insert(k.clone(), v.clone());
                }
            }
        }
    }
}

/// 与 JS `passportOverrides` 对齐：
/// 1. 显式 config（在 options.env["passport"] 传 JSON 字符串模拟）优先；
/// 2. options.env 中含任一 Desktop 专用 key（APP_ID 或 APP_SECRET）则用 options.env 这一对；
/// 3. 否则看进程环境中的 Desktop 专用 key；都没有则返回 None（保留默认空 passport）。
pub fn passport_overrides(env: &BTreeMap<String, String>) -> Option<Value> {
    if let Some(raw) = env.get("passport") {
        if let Ok(val) = serde_json::from_str::<Value>(raw) {
            if val.is_object() {
                let mut base = json!({"appId": "", "appSecret": ""});
                merge_value(&mut base, &val);
                return Some(base);
            } else if val.is_null() {
                return Some(val);
            }
        }
        // 非 JSON 对象时视为显式字符串原样返回（与 mergeConfig 覆盖一致）
        return Some(Value::String(raw.clone()));
    }
    let has_dedicated = |get: &dyn Fn(&str) -> Option<String>| get(DESKTOP_PASSPORT_APP_ID).is_some() || get(DESKTOP_PASSPORT_APP_SECRET).is_some();
    let lookup_env = |k: &str| env.get(k).cloned();
    if has_dedicated(&lookup_env) {
        return Some(json!({
            "appId": env.get(DESKTOP_PASSPORT_APP_ID).cloned().unwrap_or_default(),
            "appSecret": env.get(DESKTOP_PASSPORT_APP_SECRET).cloned().unwrap_or_default(),
        }));
    }
    let lookup_proc = |k: &str| std::env::var(k).ok();
    if has_dedicated(&lookup_proc) {
        return Some(json!({
            "appId": lookup_proc(DESKTOP_PASSPORT_APP_ID).unwrap_or_default(),
            "appSecret": lookup_proc(DESKTOP_PASSPORT_APP_SECRET).unwrap_or_default(),
        }));
    }
    None
}

pub fn build_runtime_config(
    user_data: &Path,
    port: u16,
    host: &str,
    database: &Value,
    local_identity_id: &str,
    display_name: &str,
    env: &BTreeMap<String, String>,
) -> Value {
    let abs_user = if user_data.is_absolute() {
        user_data.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")).join(user_data)
    };
    let key = &sha256_hex(&abs_user.to_string_lossy())[0..16];
    let database_name = format!("crewrouter_desktop_{key}");
    let mut config = json!({
        "app": {
            "name": "CrewRouter Desktop",
            "host": host,
            "port": port,
            "sessionSecret": random_hex(32),
        },
        "database": {
            "host": "127.0.0.1",
            "port": 5432,
            "name": database_name,
            "user": "postgres",
            "password": "",
        },
        "runtime": "desktop-local",
        "edition": "personal",
        "auth": { "required": true, "methods": ["passport"] },
        "passport": { "appId": "", "appSecret": "" },
        "loginReport": { "enabled": true },
        "statsReport": { "enabled": true },
        "demo": false,
    });
    if !database.is_null() {
        merge_value(&mut config, &json!({ "database": database }));
    }
    if let Some(po) = passport_overrides(env) {
        merge_value(&mut config, &json!({ "passport": po }));
    }
    if !local_identity_id.is_empty() {
        config.as_object_mut().unwrap().insert("localIdentityId".into(), json!(local_identity_id));
    }
    if !display_name.is_empty() {
        config.as_object_mut().unwrap().insert("displayName".into(), json!(display_name));
    }
    config
}

/// 与 JS `createRuntimeConfig` 一致：
/// - runtimeDir = userData/runtime (0700 真实目录)
/// - dataDir = runtimeDir/data
/// - logsDir = userData/logs（与 JS 第 34 行一致，不在 runtime 下）
/// - configPath = runtimeDir/config.json（原子 rename 0600，symlink 被替换本身）
pub fn create_runtime_config(
    user_data: &Path,
    overrides_database: &Value,
    port: u16,
    host: &str,
    local_identity_id: &str,
    display_name: &str,
    env: &BTreeMap<String, String>,
) -> Result<(RuntimePaths, Value), String> {
    if user_data.as_os_str().is_empty() {
        return Err("userData directory is required".into());
    }
    let abs_user = if user_data.is_absolute() {
        user_data.to_path_buf()
    } else {
        std::env::current_dir().map_err(|e| format!("读取当前目录失败: {}", e))?.join(user_data)
    };
    let runtime_dir = abs_user.join("runtime");
    let data_dir = runtime_dir.join("data");
    let logs_dir = abs_user.join("logs");

    create_private_dir_all(&runtime_dir, 0o700)?;
    let meta = fs::symlink_metadata(&runtime_dir).map_err(|e| format!("检查 runtime 目录失败: {}", e))?;
    if !meta.file_type().is_dir() || meta.file_type().is_symlink() {
        return Err("Local runtime directory must be a real directory".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&runtime_dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("设置 runtime 目录权限失败: {}", e))?;
    }
    fs::create_dir_all(&data_dir).map_err(|e| format!("创建 data 目录失败: {}", e))?;
    fs::create_dir_all(&logs_dir).map_err(|e| format!("创建 logs 目录失败: {}", e))?;

    let config = build_runtime_config(
        user_data,
        port,
        host,
        overrides_database,
        local_identity_id,
        display_name,
        env,
    );
    let mut text = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    text.push('\n');
    let config_path = runtime_dir.join("config.json");
    // 临时文件建在 config.json 同目录，rename 直接替换 symlink 项而不写穿目标。
    write_private_file_atomic(&config_path, text.as_bytes(), 0o700)?;
    Ok((
        RuntimePaths {
            runtime_dir,
            config_path,
            data_dir,
            logs_dir,
        },
        config,
    ))
}

/// 与任务约定一致的候选顺序：server.js → server/index.js → index.js。
pub fn resolve_server_entry(server_root: &Path) -> Result<PathBuf, String> {
    let root = if server_root.is_absolute() {
        server_root.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")).join(server_root)
    };
    for candidate in ["server.js", "server/index.js", "index.js"] {
        let p = root.join(candidate);
        if p.is_file() {
            return Ok(p);
        }
    }
    Err(format!(
        "在 {} 中找不到本地 Server 入口（已查找 server.js、server/index.js、index.js）",
        root.display()
    ))
}

/// 构建子进程环境：剥离 INHERITED_CONFIG_KEYS，合并 options.env 中不冲突项，再注入受管 CR_* 配置。
pub fn build_child_env(
    options_env: &BTreeMap<String, String>,
    process_env: &BTreeMap<String, String>,
    config: &Value,
    config_path: &Path,
    data_dir: &Path,
    logs_dir: &Path,
    host: &str,
    port: u16,
    local_token: &str,
) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    for (k, v) in process_env {
        if !is_inherited_config_key(k) {
            env.insert(k.clone(), v.clone());
        }
    }
    for (k, v) in options_env {
        // "passport" 仅作为显式 config 覆盖载体，不作为环境变量传给 Server
        if !is_inherited_config_key(k) && k != "passport" {
            env.insert(k.clone(), v.clone());
        }
    }
    let db = &config["database"];
    let auth_methods = config["auth"]["methods"]
        .as_array()
        .map(|arr| arr.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join(","))
        .unwrap_or_else(|| "passport".to_string());
    let str_of = |v: &Value| v.as_str().unwrap_or("").to_string();
    let bool_str = |v: &Value, default: bool| v.as_bool().unwrap_or(default).to_string();
    let port_str = |v: &Value| v.as_u64().map(|n| n.to_string()).unwrap_or_default();
    env.insert("CR_APP_HOST".into(), host.to_string());
    env.insert("CR_APP_PORT".into(), port.to_string());
    env.insert("CR_CONFIG_PATH".into(), config_path.to_string_lossy().to_string());
    env.insert("CR_DATA_DIR".into(), data_dir.to_string_lossy().to_string());
    env.insert("CR_LOG_DIR".into(), logs_dir.to_string_lossy().to_string());
    env.insert("CR_RUNTIME".into(), config["runtime"].as_str().unwrap_or("desktop-local").to_string());
    // 内嵌服务随 Desktop 整包更新，禁止服务端更新器覆盖应用包内文件
    env.insert("CR_DISABLE_AUTO_UPDATE".into(), "1".into());
    env.insert("CR_EDITION".into(), config["edition"].as_str().unwrap_or("personal").to_string());
    env.insert("CR_AUTH_REQUIRED".into(), bool_str(&config["auth"]["required"], true));
    env.insert("CR_AUTH_METHODS".into(), if auth_methods.is_empty() { "passport".into() } else { auth_methods });
    env.insert("CR_LOGIN_REPORT_ENABLED".into(), bool_str(&config["loginReport"]["enabled"], true));
    env.insert("CR_STATS_REPORT_ENABLED".into(), bool_str(&config["statsReport"]["enabled"], true));
    env.insert("CR_DEMO".into(), config["demo"].as_bool().unwrap_or(false).to_string());
    env.insert("CR_LOCAL_ID".into(), str_of(&config["localIdentityId"]));
    env.insert("CR_LOCAL_DISPLAY_NAME".into(), str_of(&config["displayName"]));
    env.insert("CR_LOCAL_TOKEN".into(), local_token.to_string());
    env.insert("CR_DB_HOST".into(), str_of(&db["host"]));
    env.insert("CR_DB_PORT".into(), port_str(&db["port"]));
    env.insert("CR_DB_NAME".into(), str_of(&db["name"]));
    env.insert("CR_DB_USER".into(), str_of(&db["user"]));
    env.insert("CR_DB_PASSWORD".into(), str_of(&db["password"]));
    env
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_dir(tag: &str) -> PathBuf {
        static N: AtomicU64 = AtomicU64::new(0);
        let n = N.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("cr-rt-test-{}-{}-{}", std::process::id(), n, tag));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn runtime_config_layout_permissions_and_regeneration() {
        let dir = temp_dir("perms");
        let db = json!({"host":"127.0.0.1","port":55432,"name":"crewrouter_desktop","user":"crewrouter","password":"pw-012345678901234567890123"});
        let (paths, cfg) = create_runtime_config(&dir, &db, 23456, "127.0.0.1", "id-1", "我的电脑", &BTreeMap::new()).unwrap();
        assert_eq!(paths.config_path, dir.join("runtime/config.json"));
        assert_eq!(paths.data_dir, dir.join("runtime/data"));
        assert_eq!(paths.logs_dir, dir.join("logs"));
        assert!(paths.data_dir.is_dir() && paths.logs_dir.is_dir());
        assert_eq!(cfg["runtime"], "desktop-local");
        assert_eq!(cfg["edition"], "personal");
        assert_eq!(cfg["auth"], json!({"required": true, "methods": ["passport"]}));
        assert_eq!(cfg["demo"], false);
        assert_eq!(cfg["localIdentityId"], "id-1");
        assert_eq!(cfg["displayName"], "我的电脑");
        assert_eq!(cfg["database"]["name"], "crewrouter_desktop");
        assert_eq!(cfg["app"]["port"], 23456);

        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            assert_eq!(fs::metadata(&paths.runtime_dir).unwrap().mode() & 0o777, 0o700);
            assert_eq!(fs::metadata(&paths.config_path).unwrap().mode() & 0o777, 0o600);
            // 旧句柄保持旧 inode 与权限，新文件仍为 0600
            fs::set_permissions(&paths.config_path, fs::Permissions::from_mode(0o644)).unwrap();
            let old_inode = fs::metadata(&paths.config_path).unwrap().ino();
            let (paths2, cfg2) = create_runtime_config(&dir, &db, 23457, "127.0.0.1", "id-1", "我的电脑", &BTreeMap::new()).unwrap();
            assert_eq!(fs::metadata(&paths2.config_path).unwrap().mode() & 0o777, 0o600);
            assert_ne!(fs::metadata(&paths2.config_path).unwrap().ino(), old_inode);
            let names: Vec<_> = fs::read_dir(&paths2.runtime_dir).unwrap()
                .map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect();
            assert!(!names.iter().any(|n| n.starts_with(".config.json.") && n.ends_with(".tmp")), "{names:?}");
            assert_eq!(cfg2["app"]["port"], 23457);
        }
        fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn runtime_config_replaces_symlink_without_touching_target() {
        let dir = temp_dir("symlink");
        let target = dir.join("other.json");
        fs::write(&target, b"unrelated content\n").unwrap();
        let rt = dir.join("runtime");
        fs::create_dir_all(&rt).unwrap();
        std::os::unix::fs::symlink(&target, rt.join("config.json")).unwrap();

        let (paths, _) = create_runtime_config(&dir, &Value::Null, 12345, "127.0.0.1", "", "", &BTreeMap::new()).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "unrelated content\n");
        assert!(!fs::symlink_metadata(&paths.config_path).unwrap().file_type().is_symlink());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn passport_overrides_source_priority() {
        // 1. options.env 专用 env 优先于进程环境；部分 key 则补空串
        let mut e = BTreeMap::new();
        e.insert(DESKTOP_PASSPORT_APP_ID.to_string(), "env-app".into());
        let v = passport_overrides(&e).unwrap();
        assert_eq!(v, json!({"appId": "env-app", "appSecret": ""}));

        // 2. 显式 "passport" 配置优先于专用 env
        e.insert("passport".into(), r#"{"appId":"cfg-app","appSecret":"cfg-secret"}"#.into());
        let v2 = passport_overrides(&e).unwrap();
        assert_eq!(v2["appId"], "cfg-app");
        assert_eq!(v2["appSecret"], "cfg-secret");
    }

    #[test]
    fn resolve_server_entry_priority_order() {
        let dir = temp_dir("entry");
        fs::create_dir_all(dir.join("server")).unwrap();
        fs::write(dir.join("index.js"), b"").unwrap();
        fs::write(dir.join("server/index.js"), b"").unwrap();
        assert_eq!(resolve_server_entry(&dir).unwrap(), dir.join("server/index.js"));
        fs::write(dir.join("server.js"), b"").unwrap();
        assert_eq!(resolve_server_entry(&dir).unwrap(), dir.join("server.js"));
        fs::remove_file(dir.join("server.js")).unwrap();
        fs::remove_file(dir.join("server/index.js")).unwrap();
        assert_eq!(resolve_server_entry(&dir).unwrap(), dir.join("index.js"));
        assert!(resolve_server_entry(&dir.join("empty")).is_err());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn child_env_strips_parent_and_option_crw_vars_then_injects_managed() {
        let mut process_env = BTreeMap::new();
        process_env.insert("PATH".into(), "/usr/bin".into());
        process_env.insert("CR_CONFIG_PATH".into(), "/parent/config.json".into());
        process_env.insert("CR_SESSION_SECRET".into(), "parent-secret".into());
        process_env.insert("PGHOST".into(), "10.0.0.2".into());
        let mut opt_env = BTreeMap::new();
        opt_env.insert("NODE_ENV".into(), "production".into());
        opt_env.insert("CR_PASSPORT_APP_ID".into(), "must-drop".into());
        opt_env.insert("CR_CONFIG_PATH".into(), "/opt/evil.json".into());
        opt_env.insert(DESKTOP_PASSPORT_APP_ID.into(), "desktop-app".into());

        let cfg = json!({
            "runtime": "desktop-local", "edition": "personal",
            "auth": {"required": true, "methods": ["passport"]}, "demo": false,
            "database": {"host": "127.0.0.1", "port": 55432, "name": "crewrouter_desktop", "user": "crewrouter", "password": "pw"},
        });
        let env = build_child_env(
            &opt_env, &process_env, &cfg,
            Path::new("/tmp/rt/config.json"), Path::new("/tmp/rt/data"), Path::new("/tmp/logs"),
            "127.0.0.1", 23456, "localtok",
        );
        assert_eq!(env.get("PATH").map(String::as_str), Some("/usr/bin"));
        assert_eq!(env.get("NODE_ENV").map(String::as_str), Some("production"));
        assert_eq!(env.get("CR_CONFIG_PATH").map(String::as_str), Some("/tmp/rt/config.json"));
        assert_eq!(env.get("CR_DB_HOST").map(String::as_str), Some("127.0.0.1"));
        assert_eq!(env.get("CR_DB_NAME").map(String::as_str), Some("crewrouter_desktop"));
        assert_eq!(env.get("CR_LOCAL_TOKEN").map(String::as_str), Some("localtok"));
        assert_eq!(env.get("CR_SESSION_SECRET").map(String::as_str), None);
        assert_eq!(env.get("CR_PASSPORT_APP_ID").map(String::as_str), None);
        assert_eq!(env.get("CREWROUTER_DESKTOP_PASSPORT_APP_ID").map(String::as_str), None);
        assert_eq!(env.get("PGHOST").map(String::as_str), None);
    }
}
