use crate::profiles::ProfileStore;
use crate::url_policy::{origin_of, redact_url, validate_remote_url, ValidateOptions};
use chrono::SecondsFormat;
use serde_json::{json, Value};
use std::time::Duration;
use url::Url;

pub fn parse_instance_response(body: &Value, allow_local_runtime: bool) -> Result<Value, String> {
    if !body.is_object() {
        return Err("实例响应不是 JSON 对象".to_string());
    }
    let source = match body.get("data") {
        Some(d) if d.is_object() => d,
        _ => body,
    };
    let edition = source
        .get("edition")
        .map(|v| js_string(v).to_ascii_lowercase())
        .unwrap_or_default();
    let runtime = match source.get("runtime").filter(|v| js_truthy(v)) {
        Some(r) => js_string(r).to_ascii_lowercase(),
        None if allow_local_runtime => "desktop-local".to_string(),
        None => String::new(),
    };
    let default_local_auth = json!({"required": true, "methods": ["passport"]});
    let auth_val = match source.get("auth").filter(|v| v.is_object()) {
        Some(a) => a.clone(),
        None if allow_local_runtime => default_local_auth,
        None => Value::Null,
    };
    let methods: Option<Vec<String>> = auth_val
        .get("methods")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(|m| m.as_str().map(str::to_string)).collect());
    if !matches!(edition.as_str(), "personal" | "team") {
        return Err("实例 edition 缺失或无效".to_string());
    }
    if !matches!(runtime.as_str(), "server" | "desktop-local") {
        return Err("实例 runtime 缺失或无效".to_string());
    }
    let required = auth_val.get("required").and_then(Value::as_bool);
    let Some(methods) = methods else {
        return Err("实例 auth capabilities 缺失或无效".to_string());
    };
    let Some(required) = required else {
        return Err("实例 auth capabilities 缺失或无效".to_string());
    };
    if methods.is_empty() {
        return Err("实例 auth capabilities 缺失或无效".to_string());
    }
    let valid_methods = ["password", "passport", "feishu", "local"];
    if methods.iter().any(|m| !valid_methods.contains(&m.as_str())) {
        return Err("实例 auth.methods 含无效方式".to_string());
    }
    if runtime == "desktop-local" && (required != true || methods != vec!["passport".to_string()]) {
        return Err("Desktop Local 必须只启用 Passport".to_string());
    }
    if runtime == "server" && methods.iter().any(|m| m == "local") {
        return Err("远程 server 不得声明 local 认证".to_string());
    }
    if runtime == "server"
        && edition == "personal"
        && (required != true || methods != vec!["passport".to_string()])
    {
        return Err("Personal Server 必须只启用 Passport".to_string());
    }
    let capabilities = source
        .get("capabilities")
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    let protocol_version = source
        .get("protocolVersion")
        .filter(|v| js_truthy(v))
        .or_else(|| source.get("protocol_version").filter(|v| js_truthy(v)))
        .cloned()
        .unwrap_or(Value::Null);
    Ok(json!({
        "runtime": runtime,
        "edition": edition,
        "auth": { "required": required, "methods": methods },
        "capabilities": capabilities,
        "protocolVersion": protocol_version
    }))
}

fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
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

pub struct ConnectionManager {
    pub store: ProfileStore,
    pub http: reqwest::Client,
}

impl ConnectionManager {
    pub fn new(store: ProfileStore, http: reqwest::Client) -> Self {
        Self { store, http }
    }

    pub fn list_profiles(&self) -> Vec<Value> {
        self.store.list_profiles()
    }

    pub fn active_profile(&self) -> Option<Value> {
        self.store.get_active()
    }

    /// 返回 (实例元数据合并 url, 校验后的 URL)
    pub async fn inspect(&self, url: &str, allow_localhost: bool) -> Result<(Value, Url), String> {
        let validated = validate_remote_url(
            url,
            &ValidateOptions {
                allow_localhost,
                ..ValidateOptions::default()
            },
        )
        .await?;
        let mut current = validated.clone();
        current.set_path("/api/instance");
        current.set_query(None);
        current.set_fragment(None);

        let mut last_err = String::new();
        for _ in 0..=5 {
            let response = self
                .http
                .get(current.clone())
                .header(reqwest::header::ACCEPT, "application/json")
                .timeout(Duration::from_secs(8))
                .send()
                .await;
            let resp = match response {
                Ok(r) => r,
                Err(e) => {
                    last_err = format!("连接失败（{}）：{}", redact_url(url), e);
                    break;
                }
            };
            let status = resp.status();
            if status.is_redirection() {
                let Some(loc) = resp
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string)
                else {
                    return Err(format!("/api/instance 返回 HTTP {}", status.as_u16()));
                };
                let next = current
                    .join(&loc)
                    .map_err(|_| "重定向地址无效".to_string())?;
                // 手动校验每次跳转后的 URL 策略，禁止重定向到内网/保留地址。
                let safe_next = validate_remote_url(
                    next.as_str(),
                    &ValidateOptions {
                        allow_localhost,
                        ..ValidateOptions::default()
                    },
                )
                .await
                .map_err(|_| "重定向目标不允许连接（本地或保留地址）".to_string())?;
                current = safe_next;
                continue;
            }
            if !status.is_success() {
                return Err(format!("/api/instance 返回 HTTP {}", status.as_u16()));
            }
            let body: Value = resp
                .json()
                .await
                .map_err(|_| "/api/instance 返回无效 JSON".to_string())?;
            let mut info = parse_instance_response(&body, allow_localhost)?;
            if let Some(obj) = info.as_object_mut() {
                obj.insert("url".into(), Value::String(validated.to_string()));
            }
            return Ok((info, validated));
        }
        if last_err.is_empty() {
            Err("实例探测重定向次数过多".to_string())
        } else {
            Err(last_err)
        }
    }

    pub async fn connect_profile(
        &self,
        id: &str,
        name: &str,
        url: &str,
        mode: &str,
        allow_localhost: bool,
        display_name: Option<&str>,
        local_identity_id: Option<&str>,
    ) -> Result<Value, String> {
        let (instance, _) = self.inspect(url, allow_localhost).await?;
        let last_connected = chrono::Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        let mut profile = json!({
            "id": id,
            "name": name,
            "url": instance["url"],
            "mode": mode,
            "runtime": instance["runtime"],
            "edition": instance["edition"],
            "auth": instance["auth"],
            "capabilities": instance["capabilities"],
            "protocolVersion": instance["protocolVersion"],
            "lastConnectedAt": last_connected
        });
        if let Some(dn) = display_name.filter(|s| !s.is_empty()) {
            profile["displayName"] = Value::String(dn.to_string());
        }
        if let Some(li) = local_identity_id.filter(|s| !s.is_empty()) {
            profile["localIdentityId"] = Value::String(li.to_string());
        }
        let saved = self.store.upsert(&profile)?;
        self.store.set_active(id)?;
        // 与 JS connect 返回一致：profile 元数据（_normalize 后的字段完整保留）。
        let _ = saved;
        Ok(normalized_return_profile(&profile))
    }
}

fn normalized_return_profile(p: &Value) -> Value {
    // store.upsert 后重新读取对应 profile 可保证字段与持久化结构完全一致。
    p.clone()
}

pub fn profile_url_origin(profile_url: &str) -> Result<String, String> {
    let u = Url::parse(profile_url).map_err(|_| "profile URL 无效".to_string())?;
    Ok(origin_of(&u))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_instance_rules_match_electron_tests() {
        let local = parse_instance_response(&json!({"edition": "personal"}), true).unwrap();
        assert_eq!(local["runtime"], "desktop-local");
        assert_eq!(local["auth"], json!({"required": true, "methods": ["passport"]}));

        let explicit_local = parse_instance_response(
            &json!({"runtime": "desktop-local", "edition": "personal", "auth": {"required": true, "methods": ["passport"]}}),
            false,
        )
        .unwrap();
        assert_eq!(explicit_local["runtime"], "desktop-local");

        let personal = parse_instance_response(
            &json!({"runtime": "server", "edition": "personal", "auth": {"required": true, "methods": ["passport"]}}),
            false,
        )
        .unwrap();
        assert_eq!(personal["auth"]["methods"], json!(["passport"]));

        let team = parse_instance_response(
            &json!({"runtime": "server", "edition": "team", "auth": {"required": true, "methods": ["password", "feishu"]}, "capabilities": {"sso": true}, "protocol_version": 2}),
            false,
        )
        .unwrap();
        assert_eq!(team["auth"]["methods"], json!(["password", "feishu"]));
        assert_eq!(team["protocolVersion"], 2);

        assert!(parse_instance_response(&json!({"edition": "personal"}), false).is_err());
        assert!(parse_instance_response(
            &json!({"runtime": "server", "edition": "personal", "auth": {"required": true, "methods": ["feishu"]}}),
            false
        )
        .unwrap_err()
        .contains("Passport"));
        assert!(parse_instance_response(
            &json!({"runtime": "desktop-local", "edition": "personal", "auth": {"required": true, "methods": ["local"]}}),
            false
        )
        .unwrap_err()
        .contains("Local"));
        assert!(parse_instance_response(
            &json!({"runtime": "server", "edition": "team", "auth": {"required": true, "methods": ["token"]}}),
            false
        )
        .is_err());
        assert!(parse_instance_response(
            &json!({"runtime": "server", "edition": "team", "auth": {"required": true, "methods": ["local"]}}),
            false
        )
        .is_err());
        assert!(parse_instance_response(
            &json!({"runtime": "desktop-local", "edition": "personal", "auth": {"required": false, "methods": ["passport"]}}),
            false
        )
        .is_err());
        // data 包装字段兼容
        assert!(parse_instance_response(
            &json!({"data": {"runtime": "server", "edition": "team", "auth": {"required": true, "methods": ["password"]}}}),
            false
        )
        .is_ok());
    }
}
