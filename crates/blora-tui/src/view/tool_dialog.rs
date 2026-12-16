// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Rendering for tool-call list and detail dialogs.

use super::*;

const LIST_TITLE: &str = "详细工具调用";
const DETAIL_TITLE: &str = "工具调用详情";

pub fn render_tool_dialog(
    frame: &mut Frame<'_>,
    area: Rect,
    dialog: &ToolDialog,
    pointer: Option<(u16, u16)>,
    theme: &Theme,
) -> HitMap {
    let mut hits = HitMap::default();
    let height = (dialog.tools.len() as u16 * 2 + 5).min(area.height.saturating_sub(2).max(8));
    let Some(frame_area) = dialog_outer(area, 88, height, dialog.fullscreen, dialog.minimized)
    else {
        return hits;
    };
    let inner = paint_dialog_frame(frame, frame_area, LIST_TITLE, pointer, theme, &mut hits);
    let [_, body, hint_row] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Min(3),
        Constraint::Length(1),
    ])
    .areas(inner);

    if dialog.minimized {
        return hits;
    }

    let rows = (body.height as usize / 2).max(1);
    dialog.view_rows.set(rows);
    let max_scroll = dialog.tools.len().saturating_sub(rows);
    let start = dialog.scroll.min(max_scroll);
    let has_scrollbar = dialog.tools.len() > rows && body.width > 8;
    let content_width = body.width.saturating_sub(u16::from(has_scrollbar));
    let content_cols = content_width as usize;
    let content_area = Rect::new(body.x, body.y, content_width, body.height);

    let mut lines = Vec::with_capacity(rows * 2);
    for (index, tool) in dialog.tools.iter().enumerate().skip(start).take(rows) {
        let selected = index == dialog.selected;
        let item_y = body.y + ((index - start) * 2) as u16;
        let item_height = (body.bottom().saturating_sub(item_y)).min(2);
        if item_height > 0 {
            hits.tool_detail_rows
                .push((Rect::new(body.x, item_y, content_width, item_height), index));
        }
        let hovered = pointer.is_some_and(|(column, row)| {
            column >= body.x
                && column < body.x + content_width
                && row >= item_y
                && row < item_y + item_height
        });
        let active = selected || hovered;
        let row_bg = active.then_some(theme.bg_select);
        let pad_style = match row_bg {
            Some(bg) => theme.base().bg(bg),
            None => theme.base(),
        };

        let (icon, color) = status_visual(&tool.status, theme);
        let status = status_label(&tool.status);
        let status_width = status.width();
        let marker = if selected { "▸ " } else { "  " };
        let number = format!("{:>2} ", index + 1);
        let fixed = marker.width() + number.width() + icon.width() + 1;
        let name_width = content_cols.saturating_sub(fixed + status_width + 1).max(1);
        let name = ellipsize(&tool_label(&tool.name), name_width);
        let mut header = vec![
            Span::styled(marker, theme.fg(theme.rose)),
            Span::styled(number, theme.fg(theme.rose)),
            Span::styled(format!("{icon} "), theme.fg(color)),
            Span::styled(name, theme.fg(theme.text).add_modifier(Modifier::BOLD)),
        ];
        let used: usize = header.iter().map(|span| span.content.width()).sum();
        let gap = content_cols.saturating_sub(used + status_width).max(1);
        header.push(Span::styled(" ".repeat(gap), pad_style));
        header.push(Span::styled(status.to_owned(), theme.fg(color)));
        lines.push(fill_line(
            Line::from(with_bg(header, row_bg)),
            content_cols,
            pad_style,
        ));

        let preview = argument_summary(
            tool.arguments.as_deref(),
            content_cols.saturating_sub(4).max(1),
        );
        let mut preview_spans = vec![
            Span::styled("    ", pad_style),
            Span::styled(preview, theme.mute()),
        ];
        if let Some(bg) = row_bg {
            preview_spans[1].style = preview_spans[1].style.bg(bg);
        }
        lines.push(fill_line(
            Line::from(preview_spans),
            content_cols,
            pad_style,
        ));
    }

    frame.render_widget(Paragraph::new(lines).style(theme.base()), content_area);
    if has_scrollbar {
        render_tool_scrollbar(frame, body, dialog.tools.len(), rows, start, theme);
    }
    let hint = if dialog.tools.len() > rows {
        "↑/↓ 选择 · PgUp/PgDn 翻页 · Enter 查看详情 · Esc 关闭"
    } else {
        "↑/↓ 选择 · Enter 查看详情 · Esc 关闭"
    };
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(hint, theme.mute()))).style(theme.base()),
        hint_row,
    );
    hits
}

fn with_bg(mut spans: Vec<Span<'static>>, bg: Option<Color>) -> Vec<Span<'static>> {
    if let Some(bg) = bg {
        for span in &mut spans {
            span.style = span.style.bg(bg);
        }
    }
    spans
}

fn fill_line(mut line: Line<'static>, width: usize, style: Style) -> Line<'static> {
    let used: usize = line.spans.iter().map(|span| span.content.width()).sum();
    if used < width {
        line.spans
            .push(Span::styled(" ".repeat(width - used), style));
    }
    line
}

fn status_visual(status: &str, theme: &Theme) -> (&'static str, Color) {
    match status {
        "completed" => ("✓", theme.sage),
        "running" | "requested" => ("⋯", theme.amber),
        "failed" | "error" => ("✕", theme.rust),
        _ => ("·", theme.text_dim),
    }
}

fn argument_summary(arguments: Option<&str>, width: usize) -> String {
    let Some(arguments) = arguments.map(str::trim).filter(|value| !value.is_empty()) else {
        return "（无参数）".to_owned();
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(arguments) else {
        return ellipsize(&single_line(arguments), width);
    };
    if let Some(object) = value.as_object() {
        for key in [
            "path", "command", "query", "pattern", "title", "prompt", "url", "include",
        ] {
            if let Some(value) = object.get(key) {
                let text = match value {
                    serde_json::Value::String(text) => text.clone(),
                    other => other.to_string(),
                };
                if !text.is_empty() {
                    return ellipsize(&single_line(&text), width);
                }
            }
        }
        if let Some((key, value)) = object
            .iter()
            .find(|(_, value)| !value.is_object() && !value.is_array())
        {
            let text = format!("{key}: {}", pretty_json(value));
            return ellipsize(&single_line(&text), width);
        }
    }
    ellipsize(&single_line(&pretty_json(&value)), width)
}

fn single_line(text: &str) -> String {
    text.lines().map(str::trim).collect::<Vec<_>>().join(" ")
}

fn render_tool_scrollbar(
    frame: &mut Frame<'_>,
    area: Rect,
    total: usize,
    visible: usize,
    start: usize,
    theme: &Theme,
) {
    let height = area.height as usize;
    if height == 0 || visible == 0 || total <= visible || area.width == 0 {
        return;
    }
    let max_scroll = total - visible;
    let thumb_len = ((height * visible) / total).clamp(1, height);
    let track_span = height.saturating_sub(thumb_len);
    let thumb_start = (start.min(max_scroll) * track_span)
        .checked_div(max_scroll)
        .unwrap_or(0);
    let bar_x = area.right().saturating_sub(1);
    for row in 0..height {
        let is_thumb = row >= thumb_start && row < thumb_start + thumb_len;
        let (glyph, style) = if is_thumb {
            ("┃", theme.fg(theme.sage))
        } else {
            ("│", theme.fg(theme.hairline))
        };
        frame.render_widget(
            Paragraph::new(glyph).style(style),
            Rect::new(bar_x, area.y + row as u16, 1, 1),
        );
    }
}

fn tool_label(name: &str) -> String {
    match name {
        "update_plan" => "更新任务计划".to_owned(),
        "read_file" => "读取文件".to_owned(),
        "write_file" => "写入文件".to_owned(),
        "apply_patch" | "edit" => "编辑文件".to_owned(),
        "search" | "grep" => "搜索内容".to_owned(),
        "glob" => "查找文件".to_owned(),
        "list_dir" => "列出目录".to_owned(),
        "git_status" => "查看 Git 状态".to_owned(),
        "git_diff" => "查看 Git 差异".to_owned(),
        "git_log" => "查看 Git 提交记录".to_owned(),
        "shell" | "bash" | "exec" => "执行命令".to_owned(),
        "todo_write" | "todo" => "更新任务清单".to_owned(),
        "delegate" => "派发子代理".to_owned(),
        _ => name.to_owned(),
    }
}

fn status_label(status: &str) -> &str {
    match status {
        "completed" => "已完成",
        "running" => "执行中",
        "requested" => "等待执行",
        "failed" | "error" => "失败",
        _ => status,
    }
}

fn tool_detail_lines(tool: &ToolCallDetail, width: usize, theme: &Theme) -> Vec<Line<'static>> {
    let content_width = width.saturating_sub(4).max(12);
    let (icon, color) = status_visual(&tool.status, theme);
    let mut lines = vec![
        Line::from(vec![
            Span::styled("工具：", theme.fg(theme.text_dim)),
            Span::styled(
                tool_label(&tool.name),
                theme.fg(theme.text).add_modifier(Modifier::BOLD),
            ),
            Span::styled(format!("  ({})", tool.name), theme.mute()),
        ]),
        Line::from(vec![
            Span::styled("状态：", theme.fg(theme.text_dim)),
            Span::styled(
                format!("{icon} {}", status_label(&tool.status)),
                theme.fg(color),
            ),
        ]),
        Line::default(),
    ];

    lines.push(section_header("调用参数", theme));
    let arguments = tool
        .arguments
        .as_deref()
        .map(str::trim)
        .filter(|arguments| !arguments.is_empty());
    match arguments {
        Some(arguments) => lines.extend(render_arguments(arguments, content_width, theme)),
        None => lines.push(Line::from(Span::styled("  （无参数）", theme.mute()))),
    }
    lines.push(Line::default());

    lines.push(section_header("工具输出", theme));
    match tool.output.as_deref().map(str::trim) {
        Some(output) if !output.is_empty() => lines.extend(wrap_labeled_text(
            "  ",
            output,
            content_width,
            theme.fg(theme.text_dim),
        )),
        _ => lines.push(Line::from(Span::styled("  （暂无输出）", theme.mute()))),
    }
    lines
}

fn section_header(title: &str, theme: &Theme) -> Line<'static> {
    Line::from(Span::styled(
        title.to_owned(),
        theme.fg(theme.rose).add_modifier(Modifier::BOLD),
    ))
}

fn render_arguments(arguments: &str, width: usize, theme: &Theme) -> Vec<Line<'static>> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(arguments) else {
        return wrap_labeled_text("  ", arguments, width, theme.mute());
    };
    let Some(object) = value.as_object() else {
        return wrap_labeled_text("  ", &pretty_json(&value), width, theme.mute());
    };
    let mut lines = Vec::new();
    for (key, value) in object {
        let label = argument_label(key);
        if value.is_object() || value.is_array() {
            lines.push(Line::from(vec![Span::styled(
                format!("  {label}："),
                theme.fg(theme.text_dim),
            )]));
            for line in pretty_json(value).lines() {
                lines.push(Line::from(Span::styled(
                    format!("    {line}"),
                    theme.mute(),
                )));
            }
        } else {
            lines.extend(wrap_labeled_text(
                &format!("  {label}："),
                &pretty_json(value),
                width,
                theme.mute(),
            ));
        }
    }
    if lines.is_empty() {
        lines.push(Line::from(Span::styled("  （无参数）", theme.mute())));
    }
    lines
}

fn argument_label(key: &str) -> String {
    match key {
        "path" => "路径".to_owned(),
        "pattern" => "匹配模式".to_owned(),
        "include" => "包含文件".to_owned(),
        "max_results" => "最大结果数".to_owned(),
        "offset" => "起始位置".to_owned(),
        "limit" => "读取行数".to_owned(),
        "query" => "搜索内容".to_owned(),
        "command" => "命令".to_owned(),
        "prompt" => "提示词".to_owned(),
        "description" => "描述".to_owned(),
        "url" => "地址".to_owned(),
        "timeout" => "超时".to_owned(),
        "note" => "备注".to_owned(),
        "steps" => "步骤".to_owned(),
        "status" => "状态".to_owned(),
        "title" => "标题".to_owned(),
        _ => key.to_owned(),
    }
}

fn pretty_json(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::String(value) => value.clone(),
        _ => serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string()),
    }
}

fn wrap_labeled_text(prefix: &str, text: &str, width: usize, style: Style) -> Vec<Line<'static>> {
    let mut lines = Vec::new();
    for source_line in text.lines() {
        let chunks = wrap_text(source_line, width.saturating_sub(prefix.width()).max(8));
        if chunks.is_empty() {
            lines.push(Line::from(Span::styled(prefix.to_owned(), style)));
        } else {
            for chunk in chunks {
                lines.push(Line::from(Span::styled(format!("{prefix}{chunk}"), style)));
            }
        }
    }
    if lines.is_empty() {
        lines.push(Line::from(Span::styled(prefix.to_owned(), style)));
    }
    lines
}

pub fn render_tool_detail_dialog(
    frame: &mut Frame<'_>,
    area: Rect,
    dialog: &ToolDetailDialog,
    pointer: Option<(u16, u16)>,
    theme: &Theme,
) -> HitMap {
    let mut hits = HitMap::default();
    let compact_height = area.height.saturating_sub(6).clamp(12, 28);
    let frame_area = dialog_outer(
        area,
        88,
        compact_height,
        dialog.fullscreen,
        dialog.minimized,
    );
    let Some(frame_area) = frame_area else {
        return hits;
    };
    let inner = paint_dialog_frame(frame, frame_area, DETAIL_TITLE, pointer, theme, &mut hits);
    let [_, body, hint_row] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Min(3),
        Constraint::Length(1),
    ])
    .areas(inner);

    if dialog.minimized {
        return hits;
    }

    let viewport = body.height as usize;
    dialog.viewport.set(viewport.max(1));
    let has_scrollbar = body.width > 8;
    let content_area = Rect::new(
        body.x,
        body.y,
        body.width.saturating_sub(u16::from(has_scrollbar)),
        body.height,
    );
    let lines = tool_detail_lines(&dialog.tool, content_area.width as usize, theme);
    let max_scroll = lines.len().saturating_sub(viewport);
    dialog.max_scroll.set(max_scroll);
    let start = dialog.scroll.min(max_scroll);
    let visible = lines
        .into_iter()
        .skip(start)
        .take(viewport)
        .collect::<Vec<_>>();
    frame.render_widget(Paragraph::new(visible).style(theme.base()), content_area);
    if has_scrollbar && max_scroll > 0 {
        render_tool_scrollbar(frame, body, viewport + max_scroll, viewport, start, theme);
    }
    let hint = if max_scroll > 0 {
        "↑/↓ 滚动 · PgUp/PgDn 翻页 · Esc 返回"
    } else {
        "Esc 返回"
    };
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(hint, theme.mute()))).style(theme.base()),
        hint_row,
    );
    hits
}
