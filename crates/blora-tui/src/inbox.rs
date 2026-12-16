// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use serde_json::Value;

pub(super) struct Command<'a> {
    pub action: &'a str,
    pub id: i64,
    pub text: Option<&'a str>,
}

pub(super) fn parse(args: &str) -> Result<Command<'_>, &'static str> {
    const HELP: &str = "/queue [edit ID 内容 | cancel ID | promote ID | clear | resume]";
    let mut parts = args.trim().splitn(2, char::is_whitespace);
    let action = parts.next().unwrap_or_default();
    let rest = parts.next().unwrap_or_default().trim();
    let mut parts = rest.splitn(2, char::is_whitespace);
    let id = match action {
        "" | "resume" | "clear" if rest.is_empty() => 0,
        "edit" | "cancel" | "promote" => parts
            .next()
            .and_then(|s| s.parse().ok())
            .filter(|id| *id > 0)
            .ok_or(HELP)?,
        _ => return Err(HELP),
    };
    let text = parts.next().map(str::trim).filter(|s| !s.is_empty());
    if (action == "edit") != text.is_some() {
        return Err(HELP);
    }
    Ok(Command { action, id, text })
}

pub(super) fn render(value: &Value) -> String {
    let mut lines = vec![if value["paused"] == true {
        "队列已暂停 · /queue resume 恢复".to_string()
    } else {
        "消息队列 · Enter 引导 · Alt+Enter 排队 · Esc 停止".to_string()
    }];
    for item in value["inputs"].as_array().into_iter().flatten() {
        let mode = if item["mode"] == "steer" {
            "引导"
        } else {
            "后续"
        };
        let status = if item["status"] == "claimed" {
            " · 投递中"
        } else {
            ""
        };
        lines.push(format!(
            "#{} {mode}{status}  {}",
            item["id"],
            item["text"].as_str().unwrap_or_default()
        ));
    }
    if lines.len() == 1 {
        lines.push("没有待处理消息".into());
    }
    lines.push("/queue edit ID 内容 · cancel ID · promote ID · clear".into());
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn queue_commands_validate_target_and_preserve_text() {
        let cmd = parse("edit  42 新要求  保留空格").unwrap();
        assert_eq!((cmd.id, cmd.text), (42, Some("新要求  保留空格")));
        for invalid in ["clear 1", "cancel -1", "edit 3", "promote 1 2", "claim 7"] {
            assert!(parse(invalid).is_err());
        }
        assert_eq!(parse("resume").unwrap().id, 0);
    }
}
