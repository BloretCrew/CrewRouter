use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

pub const MODES: [&str; 6] = [
    "idle",
    "starting-local",
    "connecting",
    "awaiting-official-login",
    "connected",
    "error",
];
pub const PENDING_KINDS: [&str; 4] = ["local", "custom", "official-login", "profile"];

pub fn default_local_server() -> Value {
    json!({
        "ready": false,
        "pid": null,
        "port": null,
        "baseUrl": null,
        "logsDir": null
    })
}

fn clone_local_server(value: Option<&Value>) -> Value {
    let mut base = match default_local_server() {
        Value::Object(m) => m,
        _ => Map::new(),
    };
    if let Some(Value::Object(m)) = value {
        for (k, v) in m {
            base.insert(k.clone(), v.clone());
        }
    }
    Value::Object(base)
}

pub fn now_millis() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Clone, Debug)]
pub struct AppStateData {
    pub mode: String,
    pub target: Option<String>,
    pub instance: Option<Value>,
    pub profile: Option<Value>,
    pub local_profile: Option<Value>,
    pub local_server: Value,
    pub pending: Option<Value>,
    pub progress: Option<Value>,
    pub error: Option<Value>,
    pub prefill: Option<Value>,
    pub theme: String,
    pub language: String,
}

impl Default for AppStateData {
    fn default() -> Self {
        Self {
            mode: "idle".into(),
            target: None,
            instance: None,
            profile: None,
            local_profile: None,
            local_server: default_local_server(),
            pending: None,
            progress: None,
            error: None,
            prefill: None,
            theme: "system".into(),
            language: "zh".into(),
        }
    }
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

fn profile_summary(p: &Value) -> Value {
    json!({
        "id": p.get("id").cloned().unwrap_or(Value::Null),
        "name": p.get("name").cloned().unwrap_or(Value::Null),
        "mode": p.get("mode").map(|v| if js_truthy(v) { v.clone() } else { Value::Null }).unwrap_or(Value::Null),
        "lastConnectedAt": p.get("lastConnectedAt").map(|v| if js_truthy(v) { v.clone() } else { Value::Null }).unwrap_or(Value::Null),
    })
}

#[derive(Clone)]
pub struct AppState {
    inner: Arc<Mutex<AppStateData>>,
    changes: Arc<tokio::sync::broadcast::Sender<u64>>,
    revision: Arc<AtomicU64>,
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

impl AppState {
    pub fn new() -> Self {
        let (tx, _) = tokio::sync::broadcast::channel(128);
        Self {
            inner: Arc::new(Mutex::new(AppStateData::default())),
            changes: Arc::new(tx),
            revision: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn subscribe(&self) -> tokio::sync::broadcast::Receiver<u64> {
        self.changes.subscribe()
    }

    pub fn with<R>(&self, f: impl FnOnce(&AppStateData) -> R) -> R {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        f(&guard)
    }

    fn mutate<R>(&self, f: impl FnOnce(&mut AppStateData) -> R) -> R {
        let out = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            f(&mut guard)
        };
        let rev = self.revision.fetch_add(1, Ordering::Relaxed) + 1;
        let _ = self.changes.send(rev);
        out
    }

    pub fn set_patch(&self, patch: &Value) -> Result<(), String> {
        let Some(map) = patch.as_object() else {
            return Ok(());
        };
        if let Some(Value::String(m)) = map.get("mode") {
            if !MODES.contains(&m.as_str()) {
                return Err(format!("未知状态 mode={m}"));
            }
        } else if map.get("mode").is_some() {
            return Err("未知状态 mode".into());
        }
        if let Some(p) = map.get("pending") {
            if p.is_object() {
                let kind = p.get("kind").and_then(Value::as_str).unwrap_or("");
                if !PENDING_KINDS.contains(&kind) {
                    return Err(format!("未知 pending kind={kind}"));
                }
            }
        }
        let patch = patch.clone();
        self.mutate(|d| {
            for (k, v) in patch.as_object().into_iter().flatten() {
                match k.as_str() {
                    "mode" => if let Some(s) = v.as_str() { d.mode = s.to_string() },
                    "target" => d.target = v.as_str().map(str::to_string),
                    "instance" => d.instance = if v.is_null() { None } else { Some(v.clone()) },
                    "profile" => d.profile = if v.is_null() { None } else { Some(v.clone()) },
                    "localProfile" => d.local_profile = if v.is_null() { None } else { Some(v.clone()) },
                    "localServer" => d.local_server = clone_local_server(Some(v)),
                    "pending" => d.pending = if v.is_null() { None } else { Some(v.clone()) },
                    "progress" => d.progress = if v.is_null() { None } else { Some(v.clone()) },
                    "error" => d.error = if v.is_null() { None } else { Some(v.clone()) },
                    "prefill" => d.prefill = if v.is_null() { None } else { Some(v.clone()) },
                    "theme" => if let Some(s) = v.as_str() { d.theme = s.to_string() },
                    "language" => if let Some(s) = v.as_str() { d.language = s.to_string() },
                    _ => {}
                }
            }
        });
        Ok(())
    }

    pub fn begin(&self, kind: &str, extra: Value) -> Result<(), String> {
        if !PENDING_KINDS.contains(&kind) {
            return Err(format!("未知 pending kind={kind}"));
        }
        let mode = match kind {
            "local" => "starting-local",
            "official-login" => "awaiting-official-login",
            _ => "connecting",
        };
        let mut pending = json!({ "kind": kind, "startedAt": now_millis() });
        if let Some(extra_map) = extra.as_object() {
            if let Some(pm) = pending.as_object_mut() {
                for (k, v) in extra_map {
                    pm.insert(k.clone(), v.clone());
                }
            }
        }
        self.set_patch(&json!({
            "mode": mode,
            "pending": pending,
            "progress": null,
            "error": null
        }))
    }

    pub fn step(&self, step: u32, total: u32, label: &str) {
        let _ = self.set_patch(&json!({ "progress": { "step": step, "total": total, "label": label } }));
    }

    pub fn connected(&self, target: &str, instance: Value, profile: Value) {
        let _ = self.set_patch(&json!({
            "mode": "connected",
            "target": target,
            "instance": instance,
            "profile": profile,
            "pending": null,
            "progress": null,
            "error": null
        }));
    }

    pub fn fail(&self, message: &str, kind: Option<&str>, retry: Option<Value>) {
        let msg = if message.is_empty() { "未知错误" } else { message };
        let _ = self.set_patch(&json!({
            "mode": "error",
            "target": null,
            "pending": null,
            "progress": null,
            "error": {
                "message": msg,
                "kind": kind,
                "retry": retry.unwrap_or(Value::Null)
            }
        }));
    }

    pub fn reset(&self) {
        let _ = self.set_patch(&json!({
            "mode": "idle",
            "target": null,
            "instance": null,
            "profile": null,
            "pending": null,
            "progress": null,
            "error": null
        }));
    }

    pub fn detach_target(&self, keep_error: bool) {
        let mut patch = json!({
            "mode": if keep_error { "error" } else { "idle" },
            "target": null,
            "instance": null,
            "profile": null,
            "pending": null,
            "progress": null
        });
        if !keep_error {
            patch["error"] = Value::Null;
        }
        let _ = self.set_patch(&patch);
    }

    pub fn is_busy(&self) -> bool {
        self.with(|d| matches!(d.mode.as_str(), "starting-local" | "connecting" | "awaiting-official-login"))
    }

    pub fn mode(&self) -> String {
        self.with(|d| d.mode.clone())
    }

    pub fn target(&self) -> Option<String> {
        self.with(|d| d.target.clone())
    }

    pub fn instance_runtime(&self) -> Option<String> {
        self.with(|d| {
            d.instance
                .as_ref()
                .and_then(|i| i.get("runtime"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
    }

    pub fn language(&self) -> String {
        self.with(|d| d.language.clone())
    }

    pub fn theme(&self) -> String {
        self.with(|d| d.theme.clone())
    }

    pub fn snapshot(&self, audience: &str) -> Value {
        self.with(|d| {
            let local_ready = d
                .local_server
                .get("ready")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let inst_str = |key: &str| -> Value {
                d.instance
                    .as_ref()
                    .and_then(|i| i.get(key))
                    .filter(|v| js_truthy(v))
                    .cloned()
                    .unwrap_or(Value::Null)
            };
            let runtime = match d.instance.as_ref().and_then(|i| i.get("runtime")).and_then(Value::as_str) {
                Some(r) if !r.is_empty() => Value::String(r.to_string()),
                _ if local_ready => Value::String("desktop-local".into()),
                _ => Value::Null,
            };
            let base_profile = d.profile.as_ref().map(profile_summary);
            if audience == "remoteConsole" {
                let remote_profile = match &d.profile {
                    Some(p) => json!({ "name": p.get("name").cloned().unwrap_or(Value::Null) }),
                    None => Value::Null,
                };
                return json!({
                    "mode": d.mode,
                    "target": d.target,
                    "edition": inst_str("edition"),
                    "runtime": runtime,
                    "profile": remote_profile,
                    "theme": d.theme,
                    "language": d.language
                });
            }
            json!({
                "mode": d.mode,
                "target": d.target,
                "runtime": runtime,
                "edition": inst_str("edition"),
                "profile": base_profile.unwrap_or(Value::Null),
                "theme": d.theme,
                "language": d.language,
                "auth": inst_str("auth"),
                "capabilities": d.instance.as_ref().and_then(|i| i.get("capabilities")).filter(|v| v.is_object()).cloned().unwrap_or_else(|| json!({})),
                "protocolVersion": inst_str("protocolVersion"),
                "localProfile": match &d.local_profile {
                    Some(lp) => json!({
                        "id": lp.get("id").cloned().unwrap_or(Value::Null),
                        "displayName": lp.get("displayName").filter(|v| js_truthy(v)).cloned().unwrap_or(Value::Null),
                        "localIdentityId": lp.get("localIdentityId").filter(|v| js_truthy(v)).cloned().unwrap_or(Value::Null)
                    }),
                    None => Value::Null
                },
                "localServer": d.local_server,
                "pending": d.pending,
                "progress": d.progress,
                "error": d.error,
                "prefill": d.prefill
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_local_server_and_snapshot_match_electron_state() {
        let state = AppState::new();
        let full = state.snapshot("launcher");
        assert_eq!(
            full["localServer"],
            json!({"ready": false, "pid": null, "port": null, "baseUrl": null, "logsDir": null})
        );
        assert_eq!(full["mode"], "idle");
        assert_eq!(full["target"], Value::Null);
        assert_eq!(full["runtime"], Value::Null);
        assert_eq!(full["capabilities"], json!({}));

        state.set_patch(&json!({
            "localServer": {"ready": true, "pid": 1, "port": 2},
            "localProfile": {"id": "l", "displayName": "Ada", "mode": "local"},
            "prefill": {"serverUrl": "https://x.example"}
        })).unwrap();
        assert_eq!(state.snapshot("launcher")["runtime"], "desktop-local");

        state.connected(
            "https://team.example",
            json!({"runtime": "server", "edition": "team", "auth": {"required": true, "methods": ["password"]}, "capabilities": {"teamAdmin": true}}),
            json!({"id": "r1", "name": "Team", "mode": "remote", "lastConnectedAt": "now"}),
        );
        let remote = state.snapshot("remoteConsole");
        let mut keys: Vec<&str> = remote.as_object().unwrap().keys().map(|s| s.as_str()).collect();
        keys.sort();
        assert_eq!(keys, vec!["edition", "language", "mode", "profile", "runtime", "target", "theme"]);
        assert_eq!(remote["profile"], json!({"name": "Team"}));
        let full2 = state.snapshot("localConsole");
        assert_eq!(full2["localProfile"]["displayName"], "Ada");
        assert_eq!(full2["prefill"]["serverUrl"], "https://x.example");
    }

    #[test]
    fn transitions_and_validation_mirror_js() {
        let state = AppState::new();
        state.begin("local", json!({"retry": {"action": "local"}})).unwrap();
        assert_eq!(state.mode(), "starting-local");
        assert!(state.is_busy());
        assert!(state.begin("teleport", json!({})).is_err());
        assert!(state.set_patch(&json!({"mode": "bogus"})).is_err());
        assert!(state.set_patch(&json!({"pending": {"kind": "bad"}})).is_err());
        state.step(2, 4, "正在启动本地服务");
        assert_eq!(state.snapshot("launcher")["progress"]["label"], "正在启动本地服务");
        state.fail("boom", Some("local"), Some(json!({"action": "local"})));
        assert_eq!(state.mode(), "error");
        assert_eq!(state.target(), None);
        assert_eq!(state.snapshot("launcher")["error"]["message"], "boom");
        state.reset();
        assert_eq!(state.mode(), "idle");
        assert_eq!(state.snapshot("launcher")["error"], Value::Null);
    }
}
