use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
#[cfg(unix)]
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

pub const SCHEMA_VERSION: u64 = 1;
pub const USERNAME_MAX_LENGTH: usize = 64;

pub fn is_valid_profile_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    (1..=128).contains(&bytes.len())
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub fn validate_local_display_name(value: Option<&str>) -> Result<String, String> {
    let raw = value.ok_or_else(|| "请输入用户名。".to_string())?;
    let name = raw.trim();
    if name.is_empty() {
        return Err("用户名不能为空。".to_string());
    }
    if name.encode_utf16().count() > USERNAME_MAX_LENGTH {
        return Err(format!("用户名不能超过 {USERNAME_MAX_LENGTH} 个字符。"));
    }
    let dangerous = name.chars().any(|c| {
        matches!(c, '<' | '>' | '"' | '\'' | '`' | '\\' | '/') || (c as u32) <= 0x1f || (c as u32) == 0x7f
    });
    if dangerous {
        return Err("用户名包含不安全字符，请使用普通文字、数字或短横线。".to_string());
    }
    Ok(name.to_string())
}

fn normalize_bool_default_true(v: Option<&Value>) -> bool {
    !matches!(v, Some(Value::Bool(false)))
}

pub fn normalize_settings(value: &Value) -> Value {
    let theme = match value.get("theme").and_then(Value::as_str) {
        Some(t @ ("system" | "light" | "dark")) => t,
        _ => "system",
    };
    let language = match value.get("language").and_then(Value::as_str) {
        Some(l @ ("zh" | "en")) => Value::String(l.to_string()),
        _ => Value::Null,
    };
    json!({
        "autoConnect": normalize_bool_default_true(value.get("autoConnect")),
        "theme": theme,
        "language": language,
        "notifications": normalize_bool_default_true(value.get("notifications")),
        "updateChecks": normalize_bool_default_true(value.get("updateChecks"))
    })
}

fn js_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn truthy_or_null(v: Option<&Value>) -> Value {
    match v.filter(|x| js_truthy(x)) {
        Some(val) => val.clone(),
        None => Value::Null,
    }
}

fn normalize_profile(p: &Value) -> Option<Value> {
    let id = p.get("id").and_then(Value::as_str)?;
    let name = p.get("name").and_then(Value::as_str)?;
    let url = p.get("url").and_then(Value::as_str)?;
    if !is_valid_profile_id(id) {
        return None;
    }
    let display_name = p
        .get("displayName")
        .and_then(Value::as_str)
        .map(|s| Value::String(s.to_string()))
        .unwrap_or(Value::Null);
    let local_identity_id = p
        .get("localIdentityId")
        .and_then(Value::as_str)
        .map(|s| Value::String(s.to_string()))
        .unwrap_or(Value::Null);
    let mode = if p.get("mode").and_then(Value::as_str) == Some("local") {
        "local"
    } else {
        "remote"
    };
    let runtime = match p.get("runtime").and_then(Value::as_str) {
        Some(r @ ("desktop-local" | "server")) => Value::String(r.to_string()),
        _ => Value::Null,
    };
    let edition = match p.get("edition").and_then(Value::as_str) {
        Some(e @ ("personal" | "team")) => Value::String(e.to_string()),
        _ => Value::Null,
    };
    let auth = match p.get("auth") {
        Some(a) if a.is_object() && a.get("required").and_then(Value::as_bool).is_some() && a.get("methods").and_then(Value::as_array).is_some() => {
            let mut seen = HashSet::new();
            let mut methods = Vec::new();
            for m in a["methods"].as_array().into_iter().flatten().filter_map(Value::as_str) {
                if seen.insert(m.to_string()) {
                    methods.push(Value::String(m.to_string()));
                }
            }
            json!({
                "required": a.get("required").and_then(Value::as_bool).unwrap_or(false),
                "methods": methods
            })
        }
        _ => Value::Null,
    };
    let capabilities = match p.get("capabilities") {
        Some(c) if c.is_object() => c.clone(),
        _ => json!({}),
    };
    Some(json!({
        "id": id,
        "name": name,
        "displayName": display_name,
        "localIdentityId": local_identity_id,
        "url": url,
        "mode": mode,
        "runtime": runtime,
        "edition": edition,
        "auth": auth,
        "capabilities": capabilities,
        "protocolVersion": truthy_or_null(p.get("protocolVersion")),
        "lastConnectedAt": truthy_or_null(p.get("lastConnectedAt"))
    }))
}

pub fn empty_state() -> Value {
    json!({
        "schemaVersion": SCHEMA_VERSION,
        "activeProfileId": null,
        "profiles": [],
        "settings": normalize_settings(&Value::Null)
    })
}

pub fn normalize_state(raw: &Value) -> Value {
    let valid = raw
        .get("schemaVersion")
        .and_then(Value::as_u64)
        .map(|v| v == SCHEMA_VERSION)
        .unwrap_or(false)
        && raw.get("profiles").and_then(Value::as_array).is_some();
    if !valid {
        return empty_state();
    }
    let profiles: Vec<Value> = raw["profiles"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(normalize_profile)
        .collect();
    let requested_active = raw.get("activeProfileId").and_then(Value::as_str);
    let active_id = profiles
        .iter()
        .find(|p| p.get("id").and_then(Value::as_str) == requested_active)
        .or_else(|| profiles.first())
        .and_then(|p| p.get("id").cloned())
        .unwrap_or(Value::Null);
    json!({
        "schemaVersion": SCHEMA_VERSION,
        "activeProfileId": active_id,
        "profiles": profiles,
        "settings": normalize_settings(raw.get("settings").unwrap_or(&Value::Null))
    })
}

pub struct ProfileStore {
    pub path: PathBuf,
    lock: Mutex<()>,
}

impl ProfileStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            lock: Mutex::new(()),
        }
    }

    fn guard(&self) -> MutexGuard<'_, ()> {
        self.lock.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn load(&self) -> Value {
        let _g = self.guard();
        self.load_unlocked()
    }

    fn load_unlocked(&self) -> Value {
        fs::read_to_string(&self.path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .map(|v| normalize_state(&v))
            .unwrap_or_else(empty_state)
    }

    pub fn save(&self, state: &Value) -> Result<Value, String> {
        let _g = self.guard();
        self.save_unlocked(state)
    }

    fn save_unlocked(&self, state: &Value) -> Result<Value, String> {
        let mut to_save = state.clone();
        if let Some(obj) = to_save.as_object_mut() {
            obj.insert("schemaVersion".into(), Value::from(SCHEMA_VERSION));
        }
        let normalized = normalize_state(&to_save);
        if let Some(parent) = self.path.parent() {
            create_dir_all_private(parent).map_err(|e| format!("创建配置目录失败：{e}"))?;
        }
        let tmp = self
            .path
            .with_file_name(format!(
                "{}.{}.tmp",
                self.path
                    .file_name()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "profiles.json".into()),
                std::process::id()
            ));
        let text = format!(
            "{}\n",
            serde_json::to_string_pretty(&normalized).map_err(|e| e.to_string())?
        );
        write_file_private(&tmp, text.as_bytes()).map_err(|e| format!("写入配置失败：{e}"))?;
        fs::rename(&tmp, &self.path).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("替换配置失败：{e}")
        })?;
        set_file_mode(&self.path, 0o600);
        Ok(normalized)
    }

    pub fn list_profiles(&self) -> Vec<Value> {
        self.load()["profiles"]
            .as_array()
            .cloned()
            .unwrap_or_default()
    }

    pub fn get_active(&self) -> Option<Value> {
        let state = self.load();
        let active = state.get("activeProfileId").and_then(Value::as_str);
        state["profiles"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|p| p.get("id").and_then(Value::as_str) == active)
            .cloned()
    }

    pub fn upsert(&self, profile: &Value) -> Result<Value, String> {
        let _g = self.guard();
        let id = profile
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| is_valid_profile_id(id))
            .ok_or_else(|| "profile 无效".to_string())?;
        if !profile.get("name").map(Value::is_string).unwrap_or(false)
            || !profile.get("url").map(Value::is_string).unwrap_or(false)
        {
            return Err("profile 无效".to_string());
        }
        let mut candidate = profile.clone();
        if candidate.get("mode").and_then(Value::as_str).is_none() {
            candidate["mode"] = Value::String("remote".into());
        }
        let normalized_one = normalize_profile(&candidate).ok_or_else(|| "profile 无效".to_string())?;
        let mut state = self.load_unlocked();
        let mut profiles = state["profiles"].as_array().cloned().unwrap_or_default();
        if let Some(idx) = profiles
            .iter()
            .position(|p| p.get("id").and_then(Value::as_str) == Some(id))
        {
            profiles[idx] = normalized_one;
        } else {
            profiles.push(normalized_one);
        }
        state["profiles"] = Value::Array(profiles);
        state["activeProfileId"] = Value::String(id.to_string());
        self.save_unlocked(&state)
    }

    pub fn remove(&self, id: &str) -> Result<Value, String> {
        let _g = self.guard();
        let mut state = self.load_unlocked();
        let mut profiles = state["profiles"].as_array().cloned().unwrap_or_default();
        profiles.retain(|p| p.get("id").and_then(Value::as_str) != Some(id));
        if state.get("activeProfileId").and_then(Value::as_str) == Some(id) {
            state["activeProfileId"] = profiles
                .first()
                .and_then(|p| p.get("id").cloned())
                .unwrap_or(Value::Null);
        }
        state["profiles"] = Value::Array(profiles);
        self.save_unlocked(&state)
    }

    pub fn set_active(&self, id: &str) -> Result<Value, String> {
        let _g = self.guard();
        let mut state = self.load_unlocked();
        let exists = state["profiles"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|p| p.get("id").and_then(Value::as_str) == Some(id));
        if !exists {
            return Err("profile 不存在".to_string());
        }
        state["activeProfileId"] = Value::String(id.to_string());
        self.save_unlocked(&state)
    }

    pub fn rename(&self, id: &str, name: &str) -> Result<Value, String> {
        let valid_name = validate_local_display_name(Some(name))?;
        let _g = self.guard();
        let mut state = self.load_unlocked();
        let mut profiles = state["profiles"].as_array().cloned().unwrap_or_default();
        let found = profiles
            .iter_mut()
            .find(|p| p.get("id").and_then(Value::as_str) == Some(id))
            .ok_or_else(|| "profile 不存在".to_string())?;
        if let Some(obj) = found.as_object_mut() {
            obj.insert("name".into(), Value::String(valid_name.clone()));
            if obj.get("mode").and_then(Value::as_str) == Some("local") {
                obj.insert("displayName".into(), Value::String(valid_name));
            }
        }
        state["profiles"] = Value::Array(profiles);
        self.save_unlocked(&state)
    }

    pub fn get_settings(&self) -> Value {
        self.load()["settings"].clone()
    }

    pub fn save_settings(&self, settings: &Value) -> Result<Value, String> {
        let _g = self.guard();
        let mut state = self.load_unlocked();
        state["settings"] = normalize_settings(settings);
        self.save_unlocked(&state)?;
        Ok(normalize_settings(settings))
    }
}

#[cfg(unix)]
fn create_dir_all_private(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().recursive(true).mode(0o700).create(path)
}

#[cfg(not(unix))]
fn create_dir_all_private(path: &Path) -> std::io::Result<()> {
    fs::create_dir_all(path)
}

#[cfg(unix)]
fn write_file_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut opts = fs::OpenOptions::new();
    opts.create(true).truncate(true).write(true).mode(0o600);
    let mut f = opts.open(path)?;
    f.write_all(bytes)?;
    f.sync_all().ok();
    Ok(())
}

#[cfg(not(unix))]
fn write_file_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    fs::write(path, bytes)
}

#[cfg(unix)]
fn set_file_mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(mode));
}

#[cfg(not(unix))]
fn set_file_mode(_path: &Path, _mode: u32) {}


#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_store() -> ProfileStore {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("cr-rs-profile-{}-{nonce}", std::process::id()));
        ProfileStore::new(dir.join("profiles.json"))
    }

    #[test]
    fn display_name_validation_matches_js() {
        assert_eq!(validate_local_display_name(Some("  Ada  ")).unwrap(), "Ada");
        assert_eq!(validate_local_display_name(Some("   ")).unwrap_err(), "用户名不能为空。");
        assert!(validate_local_display_name(Some("<img src=x>")).is_err());
        assert!(validate_local_display_name(Some(&"a".repeat(65))).is_err());
        assert!(validate_local_display_name(Some(&"😀".repeat(33))).is_err());
        assert_eq!(validate_local_display_name(Some("中文用户-01")).unwrap(), "中文用户-01");
        assert!(validate_local_display_name(Some("a\nb")).is_err());
        assert_eq!(validate_local_display_name(None).unwrap_err(), "请输入用户名。");
    }

    #[test]
    fn profile_persistence_normalization_and_permissions() {
        let store = temp_store();
        store.upsert(&json!({"id": "local", "name": "本地 CrewRouter", "displayName": "Ada", "localIdentityId": "stable-local-id", "url": "http://localhost:1234", "mode": "local"})).unwrap();
        store.upsert(&json!({"id": "remote", "name": "Remote", "url": "https://remote.example", "mode": "remote"})).unwrap();
        let loaded = store.load();
        let profiles = loaded["profiles"].as_array().unwrap();
        assert_eq!(profiles[0]["displayName"], "Ada");
        assert_eq!(profiles[0]["localIdentityId"], "stable-local-id");
        assert_eq!(profiles[1]["displayName"], Value::Null);
        assert_eq!(loaded["activeProfileId"], "remote");

        store.rename("remote", "远程工作区").unwrap();
        assert_eq!(store.get_settings(), json!({"autoConnect": true, "theme": "system", "language": null, "notifications": true, "updateChecks": true}));
        let saved = store.save_settings(&json!({"theme": "dark", "language": "en", "autoConnect": false, "notifications": true, "updateChecks": false, "token": "must-not-persist"})).unwrap();
        assert_eq!(saved, json!({"theme": "dark", "language": "en", "autoConnect": false, "notifications": true, "updateChecks": false}));
        assert!(!saved.to_string().contains("token"));
        assert_eq!(store.save_settings(&json!({"language": "fr"})).unwrap()["language"], Value::Null);
        store.set_active("local").unwrap();
        assert_eq!(store.get_active().unwrap()["id"], "local");
        assert!(store.set_active("missing").is_err());
        store.remove("local").unwrap();
        assert_eq!(store.list_profiles().len(), 1);

        #[cfg(unix)]
        {
            let meta = fs::metadata(&store.path).unwrap();
            assert_eq!(meta.permissions().mode() & 0o777, 0o600);
            let dir_mode = fs::metadata(store.path.parent().unwrap()).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode & 0o077, 0);
        }

        fs::write(&store.path, "{broken").unwrap();
        assert_eq!(store.list_profiles().len(), 0);
        assert_eq!(store.get_settings()["theme"], "system");
        let _ = fs::remove_dir_all(store.path.parent().unwrap());
    }

    #[test]
    fn invalid_ids_and_schema_rejected_cleanly() {
        assert!(!is_valid_profile_id(""));
        assert!(!is_valid_profile_id("bad id"));
        assert!(!is_valid_profile_id(&"a".repeat(129)));
        assert!(is_valid_profile_id("Profile_1.2-3"));
        assert_eq!(normalize_state(&json!({"schemaVersion": 2, "profiles": [{"id":"a"}]}))["profiles"], json!([]));
        let st = normalize_state(&json!({"schemaVersion": 1, "activeProfileId": "x", "profiles": [
            {"id": "ok", "name": "A", "url": "https://a.example", "auth": {"required": true, "methods": ["passport", "passport", 5]}},
            {"id": "bad id", "name": "B", "url": "https://b.example"}
        ]}));
        assert_eq!(st["profiles"].as_array().unwrap().len(), 1);
        assert_eq!(st["activeProfileId"], "ok");
        assert_eq!(st["profiles"][0]["auth"]["methods"], json!(["passport"]));
    }
}
