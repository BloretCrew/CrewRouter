use serde_json::{Map, Value};

pub fn config_err(msg: &str) -> String {
    msg.to_string()
}

pub fn generic_write_err() -> String {
    config_err("配置写入失败，请检查格式、目录权限，或使用手动配置。")
}

/// 精确复刻 JS truthiness：空对象/空数组为 true，空字符串/0/false/null 为 false。
pub fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub fn get_prop<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.as_object().and_then(|m| m.get(key))
}

pub fn object_at<'a>(root: &'a mut Value, keys: &[&str]) -> Result<&'a mut Map<String, Value>, String> {
    let mut cur = root;
    for key in keys {
        let map = cur
            .as_object_mut()
            .ok_or_else(|| config_err("配置字段类型冲突，请使用手动配置。"))?;
        if !map.contains_key(*key) {
            map.insert((*key).to_string(), Value::Object(Map::new()));
        }
        cur = map.get_mut(*key).expect("inserted key must exist");
        if !cur.is_object() {
            return Err(config_err("配置字段类型冲突，请使用手动配置。"));
        }
    }
    cur.as_object_mut()
        .ok_or_else(|| config_err("配置字段类型冲突，请使用手动配置。"))
}

pub fn merge(root: &mut Value, keys: &[&str], values: Vec<(&str, Value)>) -> Result<(), String> {
    let map = object_at(root, keys)?;
    for (k, v) in values {
        map.insert(k.to_string(), v);
    }
    Ok(())
}

pub fn merge_model(
    root: &mut Value,
    keys: &[&str],
    model: &str,
    values: Vec<(&str, Value)>,
) -> Result<(), String> {
    let (last, prefix) = keys
        .split_last()
        .ok_or_else(|| config_err("模型列表结构无效，请使用手动配置。"))?;
    let parent = object_at(root, prefix)?;
    if !parent.contains_key(*last) {
        parent.insert((*last).to_string(), Value::Array(Vec::new()));
    }
    let arr = parent
        .get_mut(*last)
        .and_then(|v| v.as_array_mut())
        .ok_or_else(|| config_err("模型列表结构无效，请使用手动配置。"))?;
    for item in arr.iter() {
        let valid = item
            .as_object()
            .map(|m| m.get("id").and_then(|v| v.as_str()).is_some())
            .unwrap_or(false);
        if !valid {
            return Err(config_err("模型列表结构无效，请使用手动配置。"));
        }
    }
    let matches: Vec<usize> = arr
        .iter()
        .enumerate()
        .filter(|(_, item)| item.get("id").and_then(|v| v.as_str()) == Some(model))
        .map(|(i, _)| i)
        .collect();
    if matches.len() > 1 {
        return Err(config_err("模型列表存在重复 ID。"));
    }
    if let Some(&idx) = matches.first() {
        if let Some(m) = arr[idx].as_object_mut() {
            for (k, v) in values {
                m.insert(k.to_string(), v);
            }
        }
    } else {
        let mut m = Map::new();
        m.insert("id".to_string(), Value::String(model.to_string()));
        for (k, v) in values {
            m.insert(k.to_string(), v);
        }
        arr.push(Value::Object(m));
    }
    Ok(())
}

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991; // 2^53 - 1

fn validate_number(n: &serde_json::Number) -> Result<(), String> {
    if let Some(u) = n.as_u64() {
        if u > MAX_SAFE_INTEGER {
            return Err(config_err("配置包含无法安全保留的数值。"));
        }
        return Ok(());
    }
    if let Some(i) = n.as_i64() {
        if i < -(MAX_SAFE_INTEGER as i64) {
            return Err(config_err("配置包含无法安全保留的数值。"));
        }
        return Ok(());
    }
    let f = n
        .as_f64()
        .ok_or_else(|| config_err("配置包含无法安全保留的数值。"))?;
    if !f.is_finite() || (f.fract() == 0.0 && f.abs() > MAX_SAFE_INTEGER as f64) {
        return Err(config_err("配置包含无法安全保留的数值。"));
    }
    Ok(())
}

pub fn validate_tree(value: &Value, depth: usize) -> Result<(), String> {
    if depth > 40 {
        return Err(config_err("配置结构过于复杂，请使用手动配置。"));
    }
    match value {
        Value::Null | Value::Bool(_) | Value::String(_) => Ok(()),
        Value::Number(n) => validate_number(n),
        Value::Array(items) => {
            for item in items {
                validate_tree(item, depth + 1)?;
            }
            Ok(())
        }
        Value::Object(map) => {
            for (key, item) in map {
                if matches!(
                    key.as_str(),
                    "__proto__"
                        | "constructor"
                        | "prototype"
                        | "$include"
                        | "include"
                        | "includes"
                        | "extends"
                ) {
                    return Err(config_err(
                        "配置包含不支持的引用或复杂字段，请使用手动配置。",
                    ));
                }
                validate_tree(item, depth + 1)?;
            }
            Ok(())
        }
    }
}

/// 与 JS applyConfig 对齐。调用前 base_url 已完成常规规范化；
/// claude_desktop 分支内部再做去尾斜杠 + 不区分大小写去 /v1（对应 JS 原实现）。
pub fn apply_config(
    config: &mut Value,
    tool: &str,
    base_url: &str,
    api_key: &str,
    model: &str,
) -> Result<(), String> {
    if tool == "claude_desktop" {
        let trimmed = base_url.trim_end_matches('/');
        let stripped = if trimmed.len() >= 3
            && trimmed
                .get(trimmed.len() - 3..)
                .map(|tail| tail.eq_ignore_ascii_case("/v1"))
                .unwrap_or(false)
        {
            &trimmed[..trimmed.len() - 3]
        } else {
            trimmed
        };
        let mut fields = Map::new();
        fields.insert(
            "disableDeploymentModeChooser".to_string(),
            Value::Bool(true),
        );
        fields.insert(
            "inferenceGatewayApiKey".to_string(),
            Value::String(api_key.to_string()),
        );
        fields.insert(
            "inferenceGatewayAuthScheme".to_string(),
            Value::String("bearer".to_string()),
        );
        fields.insert(
            "inferenceGatewayBaseUrl".to_string(),
            Value::String(stripped.to_string()),
        );
        fields.insert(
            "inferenceModels".to_string(),
            serde_json::json!([{ "name": model }]),
        );
        fields.insert(
            "inferenceProvider".to_string(),
            Value::String("gateway".to_string()),
        );
        *config = Value::Object(fields);
        return Ok(());
    }

    let m = || Value::String(model.to_string());
    let s = |v: &str| Value::String(v.to_string());
    match tool {
        "claude" => {
            merge(
                config,
                &["env"],
                vec![
                    ("ANTHROPIC_BASE_URL", s(base_url)),
                    ("ANTHROPIC_AUTH_TOKEN", s(api_key)),
                    ("ANTHROPIC_MODEL", m()),
                    ("ANTHROPIC_DEFAULT_HAIKU_MODEL", m()),
                    ("ANTHROPIC_DEFAULT_SONNET_MODEL", m()),
                    ("ANTHROPIC_DEFAULT_OPUS_MODEL", m()),
                ],
            )?;
            if let Some(map) = config.as_object_mut() {
                map.insert("model".to_string(), m());
                if !map.contains_key("effortLevel") {
                    map.insert("effortLevel".to_string(), s("high"));
                }
                map.insert("includeCoAuthoredBy".to_string(), Value::Bool(false));
                map.insert(
                    "attribution".to_string(),
                    serde_json::json!({ "commit": "", "pr": "", "sessionUrl": false }),
                );
            }
        }
        "codex" => {
            if let Some(map) = config.as_object_mut() {
                map.insert("model".to_string(), m());
                map.insert("model_provider".to_string(), s("crewrouter"));
            }
            merge(
                config,
                &["model_providers", "crewrouter"],
                vec![
                    ("name", s("CrewRouter")),
                    ("base_url", s(base_url)),
                    ("experimental_bearer_token", s(api_key)),
                    ("wire_api", s("responses")),
                    ("requires_openai_auth", Value::Bool(false)),
                ],
            )?;
        }
        "grok" => {
            merge(
                config,
                &["model", "crewrouter"],
                vec![
                    ("model", m()),
                    ("name", s("CrewRouter")),
                    ("base_url", s(base_url)),
                    ("api_key", s(api_key)),
                    ("api_backend", s("chat_completions")),
                ],
            )?;
            {
                let crew = object_at(config, &["model", "crewrouter"])?;
                if !crew.contains_key("context_window") {
                    crew.insert("context_window".to_string(), Value::Number(200_000.into()));
                }
            }
            merge(config, &["models"], vec![("default", s("crewrouter"))])?;
        }
        "opencode" => {
            merge(
                config,
                &["provider", "crewrouter"],
                vec![
                    ("npm", s("@ai-sdk/openai-compatible")),
                    ("name", s("CrewRouter")),
                ],
            )?;
            merge(
                config,
                &["provider", "crewrouter", "options"],
                vec![("baseURL", s(base_url)), ("apiKey", s(api_key))],
            )?;
            merge(
                config,
                &["provider", "crewrouter", "models", model],
                vec![("name", m())],
            )?;
            if let Some(map) = config.as_object_mut() {
                map.insert("model".to_string(), s(&format!("crewrouter/{}", model)));
            }
        }
        "qwen_code" => {
            merge(
                config,
                &["model"],
                vec![("name", m()), ("baseUrl", s(base_url))],
            )?;
            merge(
                config,
                &["security", "auth"],
                vec![
                    ("selectedType", s("openai")),
                    ("apiKey", s(api_key)),
                    ("baseUrl", s(base_url)),
                ],
            )?;
            merge(config, &["providerProtocol"], vec![("crewrouter", s("openai"))])?;
            merge_model(
                config,
                &["modelProviders", "crewrouter"],
                model,
                vec![("name", m()), ("baseUrl", s(base_url))],
            )?;
        }
        "hermes" => {
            merge(
                config,
                &["model"],
                vec![("provider", s("custom:crewrouter")), ("default", m())],
            )?;
            merge(
                config,
                &["providers", "crewrouter"],
                vec![
                    ("base_url", s(base_url)),
                    ("api_key", s(api_key)),
                    ("transport", s("openai_chat")),
                    ("default_model", m()),
                ],
            )?;
        }
        "openclaw" => {
            merge(
                config,
                &["models", "providers", "crewrouter"],
                vec![
                    ("baseUrl", s(base_url)),
                    ("apiKey", s(api_key)),
                    ("api", s("openai-completions")),
                ],
            )?;
            merge_model(
                config,
                &["models", "providers", "crewrouter", "models"],
                model,
                vec![("name", m())],
            )?;
            merge(
                config,
                &["agents", "defaults", "model"],
                vec![("primary", s(&format!("crewrouter/{}", model)))],
            )?;
        }
        _ => return Err(config_err("不支持此客户端自动写入。")),
    }
    Ok(())
}
