// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use crate::view::SettingsDialog;
use serde_json::{Value, json};

pub(crate) const PAGE: usize = 4;
const PERMISSIONS: &[(&str, &str)] = &[
    ("inherit", "继承策略"),
    ("deny", "禁止"),
    ("ask", "启用 · 先询问"),
    ("allow", "启用 · 免询问"),
];
const BACKENDS: &[(&str, &str)] = &[
    ("auto", "自动选择"),
    ("hosted", "托管搜索"),
    ("searxng", "SearXNG"),
    ("tavily", "Tavily"),
    ("exa", "Exa"),
    ("brave", "Brave"),
    ("anthropic", "Anthropic"),
    ("responses", "Responses"),
];
const SWITCH: &[(&str, &str)] = &[("false", "关闭"), ("true", "开启")];
type Field = (
    &'static str,
    &'static str,
    &'static [(&'static str, &'static str)],
);
const FIELDS: &[Field] = &[
    ("search", "联网搜索", PERMISSIONS),
    ("fetch", "网页读取", PERMISSIONS),
    ("backend", "搜索服务", BACKENDS),
    ("background", "后台任务联网", SWITCH),
    ("fallback", "查询发往备用服务", SWITCH),
];
pub(crate) const SAVE: usize = FIELDS.len();
pub(crate) const RELOAD: usize = SAVE + 1;
pub(crate) const ROWS: usize = RELOAD + 3;

fn position(value: &Value, options: &[(&str, &str)]) -> Option<usize> {
    let raw = match value {
        Value::Bool(true) => "true",
        Value::Bool(false) => "false",
        Value::String(text) => text,
        _ => return None,
    };
    options.iter().position(|(id, _)| *id == raw)
}

#[derive(Clone, Debug, Default)]
pub(crate) struct Editor {
    draft: Option<Value>,
    pub submit: bool,
    pub saving: bool,
    pub saved: bool,
}

impl SettingsDialog {
    fn web_current(&self) -> Option<&Value> {
        self.web_status.as_ref()?.as_ref().ok()
    }

    pub(crate) fn adjust_web(&mut self, forward: bool) {
        let Some(&(key, _, options)) = FIELDS.get(self.selected) else {
            return;
        };
        let Some(current) = self.web_current() else {
            return;
        };
        let mut draft = self
            .web_editor
            .draft
            .clone()
            .unwrap_or_else(|| current.clone());
        let Some(i) = position(&draft[key], options) else {
            return;
        };
        let step = if forward { 1 } else { options.len() - 1 };
        let next = options[(i + step) % options.len()].0;
        draft[key] = if draft[key].is_boolean() {
            json!(next == "true")
        } else {
            json!(next)
        };
        self.web_editor.draft = (draft != *current).then_some(draft);
        self.web_editor.saved = false;
    }

    pub(crate) fn web_dirty(&self) -> bool {
        self.web_editor.draft.is_some()
    }

    pub(crate) fn take_web_update(&mut self) -> Option<Value> {
        if !std::mem::take(&mut self.web_editor.submit) {
            return None;
        }
        let draft = self.web_editor.draft.take()?;
        let mut body = json!({"version": draft["version"].as_u64()?});
        for &(key, _, _) in FIELDS {
            body[key] = draft[key].clone();
        }
        self.web_status = None;
        self.web_editor.saving = true;
        Some(body)
    }

    pub(crate) fn finish_web(&mut self, result: Result<Value, String>) {
        self.web_editor = Editor {
            saved: self.web_editor.saving && result.is_ok(),
            ..Editor::default()
        };
        self.web_status = Some(result);
    }

    pub(crate) fn web_rows(&self, tick: u64) -> Vec<(String, String)> {
        let current = self.web_current();
        let values = self.web_editor.draft.as_ref().or(current);
        let mut rows: Vec<_> = FIELDS
            .iter()
            .map(|&(key, label, options)| {
                let display = values
                    .and_then(|v| position(&v[key], options))
                    .map(|i| options[i].1)
                    .unwrap_or("—");
                (label.to_owned(), display.to_owned())
            })
            .collect();
        let save = match &self.web_status {
            _ if self.web_session.is_none() => "请先打开会话".to_owned(),
            None => format!(
                "{} {}",
                crate::view::spinner(tick),
                if self.web_editor.saving {
                    "正在保存"
                } else {
                    "正在读取"
                }
            ),
            Some(Err(err)) => format!("错误：{err}"),
            Some(Ok(_)) if self.web_dirty() => "有未保存的更改 · Enter 保存".into(),
            Some(Ok(_)) if self.web_editor.saved => "已保存".into(),
            _ => "无更改".into(),
        };
        rows.push(("保存到工作区".into(), save));
        rows.push((
            "重新读取".into(),
            if self.web_dirty() {
                "放弃更改并刷新"
            } else {
                "刷新设置"
            }
            .into(),
        ));
        let text = |key: &str| current.and_then(|v| v[key].as_str()).unwrap_or("—");
        rows.push((
            "宿主网络".into(),
            format!(
                "{} · {}",
                match text("network") {
                    "ask" => "先询问",
                    "deny" => "禁止",
                    "enabled" => "已启用",
                    other => other,
                },
                text("source")
            ),
        ));
        rows.push((
            "联网诊断".into(),
            if self.web_dirty() {
                "保存后更新诊断"
            } else {
                text("diagnostic")
            }
            .into(),
        ));
        rows
    }
}
