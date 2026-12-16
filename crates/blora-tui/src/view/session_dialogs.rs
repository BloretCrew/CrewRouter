// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session permission, harness, and settings dialog rendering.

use super::*;
use ratatui::text::{Line, Span};
use ratatui::widgets::Paragraph;
use unicode_width::UnicodeWidthStr;

pub fn render_harness_dialog(
    frame: &mut Frame<'_>,
    area: Rect,
    model: &FrameModel<'_>,
    dialog: &HarnessDialog,
    theme: &Theme,
) -> HitMap {
    let mut hits = HitMap::default();
    let Some(modal) = dialog_outer(area, 80, 18, dialog.fullscreen, dialog.minimized) else {
        return hits;
    };
    let inner = paint_dialog_frame(
        frame,
        modal,
        &i18n::tr("harness.title", "执行内核"),
        model.pointer,
        theme,
        &mut hits,
    );
    let inner = Rect::new(
        inner.x,
        inner.y.saturating_add(1),
        inner.width,
        inner.height.saturating_sub(1),
    );
    if dialog.minimized || inner.height == 0 {
        return hits;
    }
    let kinds = blora_types::HarnessKind::all();
    let extra_rows = if inner.height as usize > kinds.len() {
        3
    } else {
        0
    };
    let capacity = (inner.height.saturating_sub(extra_rows) as usize).min(kinds.len());
    let start = dialog
        .selected
        .saturating_sub(capacity.saturating_sub(1))
        .min(kinds.len().saturating_sub(capacity));
    let current = model.projection.map(|p| p.harness).unwrap_or_default();
    for (index, kind) in kinds.iter().enumerate().skip(start).take(capacity) {
        let row = Rect::new(inner.x, inner.y + (index - start) as u16, inner.width, 1);
        let available = dialog.available.get(index).copied().unwrap_or(false);
        let state = if !available {
            i18n::tr("harness.missing", "未安装")
        } else if *kind == current {
            i18n::tr("harness.current", "当前")
        } else {
            i18n::tr("harness.installed", "已安装")
        };
        let core = format!(
            "{}{}",
            if index == dialog.selected {
                "› "
            } else {
                "  "
            },
            kind.display_name()
        );
        let full = format!("{core} · {state}");
        let text = if usize::from(row.width) >= full.width() {
            full
        } else {
            core
        };
        let style = if !available {
            theme.mute()
        } else if index == dialog.selected {
            theme.rose_bold().bg(theme.bg_select)
        } else {
            theme.base()
        };
        frame.render_widget(
            Paragraph::new(ellipsize(&text, row.width as usize)).style(style),
            row,
        );
        hits.harness_rows.push((row, index));
    }
    if inner.height as usize > capacity {
        frame.render_widget(
            Paragraph::new(i18n::tr(
                "harness.boundary",
                "仅影响当前会话前台执行；运行中不可切换。",
            ))
            .wrap(ratatui::widgets::Wrap { trim: false })
            .style(theme.dim()),
            Rect::new(
                inner.x,
                inner.y + capacity as u16,
                inner.width,
                inner.height.saturating_sub(capacity as u16 + 1),
            ),
        );
        frame.render_widget(
            Paragraph::new(i18n::tr(
                "hint.select_confirm_close",
                "↑/↓ 选择 · Enter 确认 · Esc 关闭",
            ))
            .style(theme.mute()),
            Rect::new(inner.x, inner.bottom() - 1, inner.width, 1),
        );
    }
    hits
}

pub fn render_permission_dialog(
    frame: &mut Frame<'_>,
    area: Rect,
    model: &FrameModel<'_>,
    dialog: &PermissionDialog,
    theme: &Theme,
) -> HitMap {
    let mut hits = HitMap::default();
    let Some(modal) = dialog_outer(area, 76, 16, dialog.fullscreen, dialog.minimized) else {
        return hits;
    };
    let inner = paint_dialog_frame(
        frame,
        modal,
        &i18n::tr("dialog.permission", "权限模式"),
        model.pointer,
        theme,
        &mut hits,
    );
    let inner = Rect::new(
        inner.x,
        inner.y.saturating_add(1),
        inner.width,
        inner.height.saturating_sub(1),
    );
    if dialog.minimized || inner.height == 0 {
        return hits;
    }
    let compact = inner.height < 12;
    let row_height = if compact { 1 } else { 2 };
    let capacity = (inner.height.saturating_sub(2) / row_height).max(1) as usize;
    let start = dialog.selected.saturating_sub(capacity.saturating_sub(1));
    for (index, mode) in PermissionMode::ALL
        .iter()
        .enumerate()
        .skip(start)
        .take(capacity)
    {
        let rect = Rect::new(
            inner.x,
            inner.y + ((index - start) as u16 * row_height),
            inner.width,
            row_height,
        );
        if rect.bottom() > inner.bottom() {
            break;
        }
        let name = i18n::permission_name(*mode);
        let current = if *mode == model.permission_mode {
            format!(" · {}", i18n::tr("permission.current", "当前"))
        } else {
            String::new()
        };
        let title = if usize::from(inner.width) < name.width() + 2 {
            name
        } else {
            format!(
                "{} {}{}",
                if index == dialog.selected { "›" } else { " " },
                name,
                current
            )
        };
        let title = if *mode == blora_policy::PermissionMode::Yolo {
            format!("{title} ⚠")
        } else {
            title
        };
        let text = if compact {
            title
        } else if *mode == blora_policy::PermissionMode::Yolo {
            format!(
                "{title}\n  {}",
                i18n::tr(
                    "permission.bypass.warning",
                    "全自动会跳过工具审批；硬性拒绝、网络与沙盒限制仍生效。",
                )
            )
        } else {
            format!("{title}\n  {}", permission_description(*mode))
        };
        let mut style = if *mode == PermissionMode::Yolo {
            theme.fg(theme.rust)
        } else {
            theme.base()
        };
        if index == dialog.selected {
            style = style.bg(theme.bg_select);
        }
        frame.render_widget(Paragraph::new(text).style(style), rect);
        hits.permission_rows.push((rect, index));
    }
    if inner.height >= 2 {
        let detail = Rect::new(inner.x, inner.bottom() - 2, inner.width, 1);
        frame.render_widget(
            Paragraph::new(
                if model
                    .projection
                    .is_some_and(|p| p.harness != blora_types::HarnessKind::Blora)
                {
                    i18n::tr(
                        "harness.permission_scope",
                        "外部内核使用自身权限体系，此处映射到对应模式。",
                    )
                } else {
                    permission_description(PermissionMode::ALL[dialog.selected])
                },
            )
            .style(theme.mute()),
            detail,
        );
        let hint = Rect::new(inner.x, inner.bottom() - 1, inner.width, 1);
        frame.render_widget(
            Paragraph::new(i18n::tr(
                "permission.select_hint",
                "↑↓ 选择 · Enter 确认 · Esc 取消",
            ))
            .style(theme.mute()),
            hint,
        );
    }
    hits
}

fn render_settings_body(
    frame: &mut Frame<'_>,
    tabs: Rect,
    body: Rect,
    hint: Rect,
    model: &FrameModel<'_>,
    dialog: &SettingsDialog,
    theme: &Theme,
    hits: &mut HitMap,
) {
    let native_settings = i18n::tr("harness.native_settings", "Blora 原生设置");
    let pages = ["常规", "外观", native_settings.as_str(), "Daemon", "联网"];
    debug_assert_eq!(pages.len(), crate::settings::SETTINGS_PAGE_COUNT);
    let tab_width = (tabs.width / pages.len() as u16).max(1);
    for (index, label) in pages.iter().enumerate() {
        let rect = Rect {
            x: tabs.x + tab_width * index as u16,
            y: tabs.y,
            width: if index + 1 == pages.len() {
                tabs.width.saturating_sub(tab_width * index as u16)
            } else {
                tab_width
            },
            height: tabs.height,
        };
        hits.settings_tabs.push((rect, index));
        let selected = index == dialog.page;
        let tab_hovered = model
            .pointer
            .is_some_and(|(col, row)| contains(rect, col, row));
        let fill = if selected {
            theme.bg_select
        } else if tab_hovered {
            liquid::mix(theme.bg_raised, theme.bg_select, 0.5)
        } else {
            theme.bg_raised
        };
        let style = if selected {
            theme.fg(theme.text).bg(fill).add_modifier(Modifier::BOLD)
        } else {
            theme.fg(theme.text_dim).bg(fill)
        };
        let marker = if selected { "▸ " } else { "  " };
        let label_width = label.width() + marker.width();
        let pad = usize::from(rect.width).saturating_sub(label_width) / 2;
        frame.render_widget(
            Paragraph::new(Line::from(vec![
                Span::styled(" ".repeat(pad), style),
                Span::styled(marker, theme.fg(theme.accent).bg(fill)),
                Span::styled((*label).to_owned(), style),
            ]))
            .style(Style::default().bg(fill)),
            rect,
        );
    }
    let permission_name = i18n::permission_name(model.permission_mode);
    let permission_label = i18n::tr("dialog.permission", "权限模式");
    let context_label = match blora_catalog::context_limit(model.model) {
        Some(limit) if limit > 0 => format!("{}K", limit / 1000),
        _ => "自动".to_owned(),
    };
    let bool_label = |enabled: bool| {
        if enabled {
            "开启".to_owned()
        } else {
            "关闭".to_owned()
        }
    };
    let rows: Vec<(String, String)> = match dialog.page {
        0 => vec![
            (permission_label.to_owned(), permission_name.clone()),
            ("隐藏工具调用".to_owned(), bool_label(model.hide_tools)),
            ("确认提示".to_owned(), "始终显示".to_owned()),
            ("终端标题".to_owned(), "启用".to_owned()),
            ("首次使用引导".to_owned(), "打开".to_owned()),
        ],
        1 => vec![
            ("主题".to_owned(), model.theme_name().to_owned()),
            ("配色模式".to_owned(), theme::scheme().as_str().to_owned()),
            (
                "减少编辑器动画".to_owned(),
                bool_label(model.right_panel.is_some_and(|panel| panel.reduce_motion)),
            ),
            ("界面语言".to_owned(), "简体中文".to_owned()),
            ("消息角色标记".to_owned(), bool_label(model.message_roles)),
            (
                "专注模式 (收起侧栏)".to_owned(),
                bool_label(crate::settings::focus_mode()),
            ),
            (
                "用户消息底色".to_owned(),
                bool_label(crate::settings::user_message_tint()),
            ),
            (
                "Markdown 块间距".to_owned(),
                bool_label(crate::settings::markdown_block_spacing()),
            ),
            (
                "隐藏空会话".to_owned(),
                bool_label(crate::settings::hide_empty_sessions()),
            ),
            (
                "信息栏进度条".to_owned(),
                bool_label(crate::settings::info_panel_bars()),
            ),
        ],
        2 => vec![
            (
                "供应商".to_owned(),
                if model.provider.is_empty() {
                    "默认".to_owned()
                } else {
                    model.provider.to_owned()
                },
            ),
            (
                "模型".to_owned(),
                if model.model.is_empty() {
                    "默认".to_owned()
                } else {
                    model.model.to_owned()
                },
            ),
            ("上下文窗口".to_owned(), context_label.clone()),
            ("响应方式".to_owned(), "流式".to_owned()),
        ],
        crate::web_settings::PAGE => dialog.web_rows(model.tick),
        _ => {
            let daemon = &dialog.daemon;
            let status = if let Some(error) = &daemon.error {
                format!("错误：{error}")
            } else if daemon.loading {
                "读取中…".to_owned()
            } else if daemon.available {
                "运行中".to_owned()
            } else {
                "未连接（本地模式）".to_owned()
            };
            let endpoint = if daemon.endpoint.is_empty() {
                "-".to_owned()
            } else {
                daemon.endpoint.clone()
            };
            let action = |row: usize| {
                if !daemon.available {
                    "不可用".to_owned()
                } else if daemon.loading {
                    "处理中…".to_owned()
                } else if dialog.daemon_confirm == Some(row) {
                    "再次 Enter 确认".to_owned()
                } else {
                    "Enter 执行".to_owned()
                }
            };
            let shadow = if daemon.permission_shadow_evaluation {
                "开启"
            } else {
                "关闭"
            };
            let rows = vec![
                ("Daemon 状态".to_owned(), status),
                ("监听地址".to_owned(), endpoint),
                ("活动运行".to_owned(), daemon.active_runs.to_string()),
                ("等待处理".to_owned(), daemon.waiting_sessions.to_string()),
                (
                    "中断请求".to_owned(),
                    daemon.interrupted_requests.to_string(),
                ),
                (
                    "影子评估（只记录）".to_owned(),
                    format!("{} · ←/→ 标注最近记录", shadow),
                ),
                ("刷新状态".to_owned(), action(6)),
                ("重启 Daemon".to_owned(), action(7)),
                ("停止 Daemon".to_owned(), action(8)),
                ("强制停止（取消运行）".to_owned(), action(9)),
            ];
            rows
        }
    };
    let mut rows = rows;
    if dialog.page == crate::settings::SETTINGS_DAEMON_PAGE {
        for record in dialog.daemon.shadow_evaluations.iter().take(3) {
            let label = record.human_verdict.as_deref().unwrap_or("未标注");
            rows.push((
                format!(
                    "影子 {} {} · 人工 {}",
                    record.capability, record.shadow_verdict, label
                ),
                format!(
                    "←/→ · {} · {}ms · v{} · {}",
                    record.model, record.elapsed_ms, record.policy_version, record.created_at
                ),
            ));
        }
    }
    let rows_area = split_n_rows(body, rows.len() as u16);
    for (index, (label, value)) in rows.iter().enumerate() {
        let rect = rows_area[index];
        let selected = index == dialog.selected;
        let hovered = model
            .pointer
            .is_some_and(|(col, row)| contains(rect, col, row));
        let style = if selected || hovered {
            theme.base().bg(theme.bg_select)
        } else {
            theme.base()
        };
        let (val_display, val_style) = match value.as_str() {
            "开启" => (
                "● 开启".to_owned(),
                theme.fg(theme.sage).add_modifier(Modifier::BOLD),
            ),
            "关闭" => ("○ 关闭".to_owned(), theme.mute()),
            "运行中" => (
                "● 运行中".to_owned(),
                theme.fg(theme.sage).add_modifier(Modifier::BOLD),
            ),
            "不可用" | "未连接（本地模式）" => (value.clone(), theme.mute()),
            value if value.starts_with("错误") => (value.to_owned(), theme.fg(theme.rose)),
            other => (other.to_owned(), theme.fg(theme.sage)),
        };
        let mut spans = vec![
            Span::styled(if selected { "❯ " } else { "  " }, theme.fg(theme.rose)),
            Span::styled(pad_right(label, 16), theme.fg(theme.text)),
            Span::styled(val_display, val_style),
        ];
        if selected {
            let suffix = match (dialog.page, index) {
                (0, 0..=1) | (1, 0..=2 | 4..=9) => Some("  ‹ ›"),
                (crate::web_settings::PAGE, 0..=4) if matches!(dialog.web_status, Some(Ok(_))) => {
                    Some("  ‹ ›")
                }
                (0, 4) => Some("  Enter ↗"),
                (2, 0..=1) if value != "默认" => Some("  ← 重置"),
                (3, 5) if dialog.daemon.available => Some("  Enter"),
                (3, 6..=9) if dialog.daemon.available => Some("  Enter"),
                (3, 10..=12) if dialog.daemon.available => Some("  ←→ 标注"),
                _ => None,
            };
            if let Some(suffix) = suffix {
                spans.push(Span::styled(suffix, theme.mute()));
            }
        }
        frame.render_widget(Paragraph::new(Line::from(spans)).style(style), rect);
        hits.settings_rows.push((rect, index));
    }
    let hint_text = if dialog.page == crate::web_settings::PAGE {
        if dialog.web_dirty() {
            "←→ 修改 · Enter 保存到当前工作区 · Esc 撤销"
        } else if dialog.selected == 4 {
            "自动模式允许将查询发给备用服务 · ←→ 修改"
        } else {
            "↑↓ 选择 · ←→ 修改 · Enter 保存 · Tab 切换 · Esc 返回"
        }
    } else if dialog.page == crate::settings::SETTINGS_DAEMON_PAGE {
        if dialog.daemon_confirm.is_some() {
            "再次 Enter 确认操作 · Esc 取消"
        } else if dialog.daemon.available {
            "↑↓ 选择 · ←→ 切换评估标签 · Enter 执行/开关 · Tab 切换分类 · Esc 返回"
        } else {
            "Daemon 管理仅在附着 daemon 时可用 · Tab 切换分类 · Esc 返回对话"
        }
    } else {
        "↑↓ 选择 · ←→ 修改 · Tab 切换分类 · Enter 确认 · Esc 返回对话"
    };
    let hint_pad = usize::from(hint.width).saturating_sub(hint_text.width()) / 2;
    frame.render_widget(
        Paragraph::new(format!("{}{hint_text}", " ".repeat(hint_pad))).style(theme.mute()),
        hint,
    );
}

/// Settings rendered as a page in the main conversation area instead of a modal.
pub fn render_settings_page(
    frame: &mut Frame<'_>,
    area: Rect,
    model: &FrameModel<'_>,
    dialog: &SettingsDialog,
    theme: &Theme,
) -> HitMap {
    let mut hits = HitMap {
        modal: true,
        modal_area: Some(area),
        ..HitMap::default()
    };
    frame.render_widget(Block::default().style(theme.base()), area);
    if area.width < 12 || area.height < 4 {
        return hits;
    }
    let inner = Rect::new(
        area.x.saturating_add(2),
        area.y.saturating_add(1),
        area.width.saturating_sub(4),
        area.height.saturating_sub(2),
    );
    let [title, gap, tabs, rule, body, hint] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Min(3),
        Constraint::Length(1),
    ])
    .areas(inner);
    let _ = gap;
    frame.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("设置", theme.fg(theme.text).add_modifier(Modifier::BOLD)),
            Span::styled("  ·  主对话", theme.mute()),
        ])),
        title,
    );
    frame.render_widget(
        Paragraph::new("─".repeat(usize::from(rule.width))).style(theme.mute()),
        rule,
    );
    let rows = crate::settings::settings_page_len(dialog.page) as u16;
    let body = Rect::new(body.x, body.y, body.width, body.height.min(rows).max(1));
    render_settings_body(frame, tabs, body, hint, model, dialog, theme, &mut hits);
    hits
}

pub fn render_settings_dialog(
    frame: &mut Frame<'_>,
    area: Rect,
    model: &FrameModel<'_>,
    dialog: &SettingsDialog,
    theme: &Theme,
) -> HitMap {
    let mut hits = HitMap::default();
    let Some(modal) = dialog_outer(area, 76, 18, dialog.fullscreen, dialog.minimized) else {
        return hits;
    };
    let inner = paint_dialog_frame(frame, modal, "设置", model.pointer, theme, &mut hits);
    if dialog.minimized {
        return hits;
    }
    let [_, tabs, _, body, hint] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Min(4),
        Constraint::Length(1),
    ])
    .areas(inner);
    let body = Rect::new(
        body.x.saturating_add(1),
        body.y,
        body.width.saturating_sub(2),
        body.height,
    );
    render_settings_body(frame, tabs, body, hint, model, dialog, theme, &mut hits);
    hits
}

pub fn render_exit_confirm_dialog(
    frame: &mut Frame<'_>,
    area: Rect,
    pointer: Option<(u16, u16)>,
    selected: usize,
    theme: &Theme,
    hits: &mut HitMap,
) {
    let Some(modal) = dialog_outer(area, 58, 11, false, false) else {
        return;
    };
    hits.modal = true;
    hits.modal_area = Some(modal);
    let inner = paint_dialog_frame(frame, modal, "退出确认", pointer, theme, hits);
    if inner.height < 5 {
        return;
    }
    let [_, prompt_row, _, options_area, hint_row] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Min(3),
        Constraint::Length(1),
    ])
    .areas(inner);
    let inset = |rect: Rect| {
        Rect::new(
            rect.x.saturating_add(1),
            rect.y,
            rect.width.saturating_sub(2),
            rect.height,
        )
    };
    frame.render_widget(
        Paragraph::new("当前仍有任务正在运行，请选择退出方式：").style(theme.base()),
        inset(prompt_row),
    );
    let options = [
        ("1", "取消当前运行并退出"),
        ("2", "保留后台运行并退出"),
        ("3", "留在当前界面"),
    ];
    let rows = split_n_rows(inset(options_area), options.len() as u16);
    for (index, (key_label, text)) in options.iter().enumerate() {
        let Some(rect) = rows.get(index).copied() else {
            break;
        };
        if rect.height == 0 {
            continue;
        }
        hits.exit_confirm_rows.push((rect, index));
        let hovered = pointer.is_some_and(|(col, row)| contains(rect, col, row));
        let active = index == selected;
        let fill = if active || hovered {
            theme.base().bg(theme.bg_select)
        } else {
            theme.base()
        };
        let marker = if active || hovered { "❯ " } else { "  " };
        frame.render_widget(
            Paragraph::new(Line::from(vec![
                Span::styled(marker, theme.fg(theme.rose)),
                Span::styled(format!("{key_label}  "), theme.fg(theme.accent)),
                Span::styled((*text).to_owned(), theme.fg(theme.text)),
            ]))
            .style(fill),
            rect,
        );
    }
    let hint_text = "↑↓ 选择 · Enter 确认 · 1/2/3 快捷 · Esc 取消";
    let pad = usize::from(hint_row.width).saturating_sub(hint_text.width()) / 2;
    frame.render_widget(
        Paragraph::new(format!("{}{hint_text}", " ".repeat(pad))).style(theme.mute()),
        hint_row,
    );
}
