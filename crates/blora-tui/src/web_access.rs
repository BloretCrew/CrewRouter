// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use crate::daemon_client::DaemonClientError;
use serde_json::{Value, json};

const USAGE: &str = "/web-access [search=ask fetch=deny background=off backend=auto fallback=off]\n搜索/读取：inherit、deny、ask、allow；后台/回退：on、off\n后端：auto、duckduckgo、searxng、tavily、exa、brave、hosted、anthropic、responses";

pub(super) fn daemon_error(error: DaemonClientError) -> String {
    match error {
        DaemonClientError::Http {
            status: 404 | 405, ..
        } => "此 daemon 不支持联网设置，请升级并重启 daemon".into(),
        DaemonClientError::Http { status: 409, .. } => "联网设置已改变，请重新读取后再修改".into(),
        DaemonClientError::Http { status: 403, .. } => {
            "无权访问联网设置，请检查当前会话属主；多用户网关不支持此功能".into()
        }
        other => other.to_string(),
    }
}

fn update(current: &Value, args: &str) -> Result<Value, String> {
    let mut body = json!({});
    for key in [
        "version",
        "search",
        "fetch",
        "background",
        "backend",
        "fallback",
    ] {
        body[key] = current
            .get(key)
            .ok_or("执行端返回的联网设置不完整")?
            .clone();
    }
    let mut seen = std::collections::HashSet::new();
    for arg in args.split_whitespace() {
        let (key, value) = arg.split_once('=').ok_or(USAGE)?;
        if !seen.insert(key) {
            return Err(USAGE.into());
        }
        body[key] = match (key, value) {
            ("search" | "fetch", "inherit" | "deny" | "ask" | "allow")
            | (
                "backend",
                "auto" | "duckduckgo" | "ddgs" | "searxng" | "tavily" | "exa" | "brave" | "hosted"
                | "anthropic" | "responses",
            ) => json!(value),
            ("background" | "fallback", "on" | "true") => json!(true),
            ("background" | "fallback", "off" | "false") => json!(false),
            _ => return Err(USAGE.into()),
        };
    }
    Ok(body)
}

pub(super) fn run(
    endpoint: &str,
    args: &str,
    current: Value,
    save: impl FnOnce(&Value) -> Result<Value, String>,
) -> Result<String, String> {
    let changed = !args.trim().is_empty();
    let status = if changed {
        save(&update(&current, args)?)?
    } else {
        current
    };
    let text = |key: &str| status[key].as_str().unwrap_or("-");
    let saved = if changed { "已保存 · " } else { "" };
    Ok(format!(
        "{saved}工作区联网设置 · {endpoint} · v{}\nnetwork={} · 来源={}\nsearch={} · fetch={} · background={}\nbackend={} · fallback={}\n诊断：{}\n修改将持久化到当前工作区，不改变 Shell 权限。\n{USAGE}",
        status["version"],
        text("network"),
        text("source"),
        text("search"),
        text("fetch"),
        status["background"],
        text("backend"),
        status["fallback"],
        text("diagnostic"),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status() -> Value {
        json!({"version":7,"search":"inherit","fetch":"deny","background":false,"backend":"auto","fallback":false,"network":"restricted","source":"policy","diagnostic":"offline"})
    }

    #[test]
    fn reads_do_not_write_and_updates_preserve_other_values() {
        let view = run("daemon", "", status(), |_| panic!()).unwrap();
        assert!(view.contains("restricted") && view.contains("offline") && view.contains("policy"));
        let saved = run("daemon", "search=ask background=on backend=brave", status(), |body| {
            assert_eq!(body, &json!({"version":7,"search":"ask","fetch":"deny","background":true,"backend":"brave","fallback":false}));
            let mut result = status();
            result["version"] = json!(8);
            Ok(result)
        }).unwrap();
        assert!(saved.contains("v8"));
    }

    #[test]
    fn invalid_arguments_never_write() {
        for args in [
            "version=2",
            "fetch=on",
            "search=deny search=allow",
            "backend=other",
            "key=secret",
            "fallback",
        ] {
            assert!(run("local", args, status(), |_| panic!()).is_err());
        }
    }
}
