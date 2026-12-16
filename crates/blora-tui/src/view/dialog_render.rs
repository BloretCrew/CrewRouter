// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Rendering for provider, tool, source-control, and login dialogs.

use super::*;
mod auth_dialog;
mod git_format;

pub fn render_passport_dialog(
    frame: &mut Frame<'_>,
    area: Rect,
    dialog: &PassportDialog,
    pointer: Option<(u16, u16)>,
    theme: &Theme,
) -> HitMap {
    auth_dialog::render_passport_dialog(frame, area, dialog, pointer, theme)
}

pub(super) fn git_feedback_lines(feedback: Option<&str>, width: usize) -> Vec<String> {
    git_format::feedback_lines(feedback, width)
}

pub(super) fn git_diff_style(line: &str, theme: &Theme) -> Style {
    git_format::diff_style(line, theme)
}

pub(super) fn git_graph_lines(log: &str, theme: &Theme) -> Vec<Line<'static>> {
    git_format::graph_lines(log, theme)
}

fn paint_dialog_chrome(frame: &mut Frame<'_>, area: Rect, theme: &Theme) -> Rect {
    frame.render_widget(ratatui::widgets::Clear, area);
    let block = Block::bordered()
        .border_type(ratatui::widgets::BorderType::Rounded)
        .style(theme.base())
        .border_style(theme.fg(theme.hairline).bg(theme.bg));
    let inner = block.inner(area);
    frame.render_widget(block, area);
    inner
}

pub(crate) fn paint_dialog_frame(
    frame: &mut Frame<'_>,
    area: Rect,
    title: &str,
    pointer: Option<(u16, u16)>,
    theme: &Theme,
    hits: &mut HitMap,
) -> Rect {
    hits.modal_area = Some(area);
    let inner = paint_dialog_chrome(frame, area, theme);
    let title_row = Rect::new(inner.x, inner.y, inner.width, inner.height.min(1));
    paint_traffic_title(frame, title_row, title, pointer, theme, hits);
    inner
}

fn paint_traffic_title(
    frame: &mut Frame<'_>,
    title_row: Rect,
    title: &str,
    pointer: Option<(u16, u16)>,
    theme: &Theme,
    hits: &mut HitMap,
) {
    if title_row.is_empty() {
        return;
    }
    let rects = liquid::paint_traffic_lights(
        frame.buffer_mut(),
        title_row.x.saturating_add(1),
        title_row.y,
        pointer,
        theme.bg,
        theme,
    );
    for (slot, rect) in hits.traffic_lights.iter_mut().zip(rects) {
        *slot = Some(rect.intersection(title_row));
    }
    let title_x = title_row.x.saturating_add(liquid::TRAFFIC_WIDTH - 1);
    let available = title_row.right().saturating_sub(title_x);
    if available > 2 {
        frame.render_widget(
            Paragraph::new(ellipsize(title, usize::from(available - 1))).style(
                theme
                    .fg(theme.text)
                    .bg(theme.bg)
                    .add_modifier(Modifier::BOLD),
            ),
            Rect::new(title_x, title_row.y, available, 1),
        );
    }
}

/// Two-pane provider/model switch dialog.
pub fn render_provider_dialog(
    frame: &mut Frame<'_>,
    area: Rect,
    dialog: &ProviderDialog,
    pointer: Option<(u16, u16)>,
    theme: &Theme,
    tick: u64,
) -> HitMap {
    let mut hits = HitMap::default();
    let crewrouter = dialog.current().is_some_and(|o| o.id == "crewrouter");
    let crewrouter_available = crewrouter && dialog.current().is_some_and(|o| o.available);
    let generic_models = dialog.current_models();
    let row_count = (dialog.options.len().max(generic_models.len())).clamp(1, 8) as u16;
    let compact_height = if crewrouter {
        if dialog.crew_nav == CrewNav::Models {
            30
        } else {
            22
        }
    } else {
        (row_count * 2 + 6).max(12)
    };
    let Some(frame_area) = dialog_outer(
        area,
        if crewrouter { 96 } else { 92 },
        compact_height,
        dialog.fullscreen,
        dialog.minimized,
    ) else {
        return hits;
    };
    let title = if crewrouter {
        match dialog.crew_nav {
            CrewNav::Teams => "CrewRouter · 选择 Team".to_owned(),
            CrewNav::Providers => "CrewRouter · 选择供应商".to_owned(),
            CrewNav::Models => "CrewRouter · 选择模型".to_owned(),
        }
    } else {
        format!(
            "{} · {}",
            i18n::tr("dialog.provider_model", "选择供应商与模型"),
            i18n::tr("harness.native_settings", "Blora 原生设置")
        )
    };
    let inner = paint_dialog_frame(frame, frame_area, &title, pointer, theme, &mut hits);
    if dialog.minimized || inner.height <= 1 {
        return hits;
    }
    let inner = Rect::new(inner.x, inner.y + 1, inner.width, inner.height - 1);
    if let Some(confirm) = &dialog.confirmation {
        let [message, queue, choices] = Layout::vertical([
            Constraint::Length(2),
            Constraint::Min(2),
            Constraint::Length(1),
        ])
        .areas(inner);
        frame.render_widget(
            Paragraph::new(format!(
                "更新 CrewRouter Key「{}」的{}模型绑定？",
                confirm.key_name,
                if confirm.harness.is_some() {
                    "DeepSeek Harness 专属"
                } else {
                    "默认"
                }
            ))
            .style(theme.rose_bold()),
            message,
        );
        frame.render_widget(
            Paragraph::new(if confirm.harness.is_some() {
                format!("模型 {} · 专属绑定不改变默认回退队列。", confirm.model_id)
            } else {
                format!(
                    "模型 {} · 生效队列：{}\n复用该 Key 的其他客户端也会受到影响。",
                    confirm.model_id,
                    confirm.queue.join(" → ")
                )
            })
            .style(theme.base()),
            queue,
        );
        let confirm_label = " 确认更新 ";
        let confirm_width = confirm_label.width() as u16;
        let confirm_rect = Rect::new(choices.x, choices.y, confirm_width, 1).intersection(choices);
        let mut x = choices.x.saturating_add(confirm_width + 2);
        let cancel_label = " 取消 ";
        let cancel_width = cancel_label.width() as u16;
        let cancel_rect = Rect::new(x, choices.y, cancel_width, 1).intersection(choices);
        x = x.saturating_add(cancel_width + 2);

        let confirm_hovered = pointer.is_some_and(|(col, row)| contains(confirm_rect, col, row));
        let confirm_style = if confirm_hovered {
            theme
                .fg(theme.text)
                .bg(theme.bg_select)
                .add_modifier(Modifier::BOLD)
        } else {
            theme
                .fg(theme.accent)
                .bg(theme.bg_raised)
                .add_modifier(Modifier::BOLD)
        };
        frame.render_widget(
            Paragraph::new(confirm_label).style(confirm_style),
            confirm_rect,
        );
        if confirm_rect.width == confirm_width {
            hits.provider_confirm = Some(confirm_rect);
        }

        let cancel_hovered = pointer.is_some_and(|(col, row)| contains(cancel_rect, col, row));
        let cancel_style = if cancel_hovered {
            theme
                .fg(theme.text)
                .bg(theme.bg_select)
                .add_modifier(Modifier::BOLD)
        } else {
            theme.fg(theme.text_dim).bg(theme.bg_raised)
        };
        frame.render_widget(
            Paragraph::new(cancel_label).style(cancel_style),
            cancel_rect,
        );
        if cancel_rect.width == cancel_width {
            hits.provider_cancel = Some(cancel_rect);
        }

        let hint_rect = Rect::new(x, choices.y, choices.right().saturating_sub(x), 1);
        if hint_rect.width > 0 {
            frame.render_widget(
                Paragraph::new(ellipsize(
                    " Enter 确认 · Esc 取消",
                    usize::from(hint_rect.width),
                ))
                .style(theme.mute()),
                hint_rect,
            );
        }
        return hits;
    }
    if crewrouter {
        return render_crewrouter_picker(
            frame,
            inner,
            dialog,
            pointer,
            theme,
            tick,
            hits,
            crewrouter_available,
        );
    }
    let show_filter = !dialog.search.is_empty() || dialog.loading || dialog.error.is_some();
    let [filter, body] = Layout::vertical([
        Constraint::Length(if show_filter { 1 } else { 0 }),
        Constraint::Min(1),
    ])
    .areas(inner);
    if show_filter {
        let filter_text = dialog
            .error
            .as_deref()
            .map(str::to_owned)
            .unwrap_or_else(|| {
                format!(
                    "筛选：{}{}",
                    dialog.search,
                    if dialog.loading {
                        format!(" {} 读取中…", spinner(tick))
                    } else {
                        String::new()
                    }
                )
            });
        frame.render_widget(
            Paragraph::new(ellipsize(&filter_text, filter.width as usize)).style(theme.fg(
                if dialog.error.is_some() {
                    theme.rust
                } else {
                    theme.text_dim
                },
            )),
            filter,
        );
    }
    let (left_title, right_title, left, divider, right, hint_row) = if body.width < 60 {
        let [left_title, left, right_title, right, hint_row] = Layout::vertical([
            Constraint::Length(1),
            Constraint::Min(1),
            Constraint::Length(1),
            Constraint::Min(1),
            Constraint::Length(1),
        ])
        .areas(body);
        (
            left_title,
            right_title,
            left,
            Rect::default(),
            right,
            hint_row,
        )
    } else {
        let [headings, body, hint_row] = Layout::vertical([
            Constraint::Length(1),
            Constraint::Min(0),
            Constraint::Length(1),
        ])
        .areas(body);
        let columns = [
            Constraint::Percentage(42),
            Constraint::Length(1),
            Constraint::Min(0),
        ];
        let [left_title, _, right_title] = Layout::horizontal(columns).areas(headings);
        let [left, divider, right] = Layout::horizontal(columns).areas(body);
        (left_title, right_title, left, divider, right, hint_row)
    };
    for (rect, label, active) in [
        (left_title, "供应商", dialog.pane == ProviderPane::Providers),
        (right_title, "模型", dialog.pane == ProviderPane::Models),
    ] {
        frame.render_widget(
            Paragraph::new(format!(" {label}")).style(if active {
                theme.rose_bold()
            } else {
                theme.dim()
            }),
            rect,
        );
    }
    if !dialog.search.is_empty() && dialog.pane == ProviderPane::Providers {
        frame.render_widget(
            Paragraph::new(format!("筛选：{}", dialog.search)).style(theme.fg(theme.text_dim)),
            hint_row,
        );
    }
    frame.render_widget(
        Paragraph::new(vec![Line::from("│"); divider.height as usize]).style(theme.mute()),
        divider,
    );
    let models = generic_models;
    // Keep the keyboard selection visible in lists taller than the dialog.
    let capacity = usize::from(left.height / 2).max(1);
    let provider_start = dialog.selected.saturating_sub(capacity - 1);
    for (index, option) in dialog
        .options
        .iter()
        .enumerate()
        .skip(provider_start)
        .take(capacity)
    {
        let y = left.y + ((index - provider_start) * 2) as u16;
        if y >= left.bottom() {
            break;
        }
        let rect = Rect::new(left.x, y, left.width, 2.min(left.bottom() - y));
        hits.provider_rows.push((rect, index));
        let hovered = pointer.is_some_and(|(col, row)| contains(rect, col, row));
        let selected = index == dialog.selected;
        let marker = if hovered || (selected && dialog.pane == ProviderPane::Providers) {
            "❯"
        } else if selected {
            "•"
        } else {
            " "
        };
        let hint = if option.available {
            option.hint.clone()
        } else {
            format!("不可用 · {}", option.hint)
        };
        let width = usize::from(rect.width.saturating_sub(3));
        let lines = vec![
            Line::from(vec![
                Span::styled(format!(" {marker} "), theme.fg(theme.rose)),
                Span::styled(
                    ellipsize(&option.display, width),
                    if selected {
                        theme.fg(theme.text)
                    } else {
                        theme.dim()
                    },
                ),
            ]),
            Line::from(Span::styled(
                format!("   {}", ellipsize(&hint, width)),
                theme.mute(),
            )),
        ];
        frame.render_widget(
            Paragraph::new(lines).style(if selected || hovered {
                theme.base().bg(theme.bg_select)
            } else {
                theme.base()
            }),
            rect,
        );
    }
    if dialog.is_add() {
        frame.render_widget(
            Paragraph::new(ellipsize(" 回车打开添加供应商向导", right.width as usize))
                .style(theme.mute()),
            right,
        );
    } else if models.is_empty() {
        let text = i18n::tr("provider.no_models", " 没有可列出的模型");
        frame.render_widget(
            Paragraph::new(ellipsize(&text, right.width as usize)).style(theme.mute()),
            right,
        );
    } else {
        let capacity = usize::from(right.height / 2).max(1);
        let start = dialog.model_selected.saturating_sub(capacity - 1);
        for (index, option) in models.iter().enumerate().skip(start).take(capacity) {
            let y = right.y + ((index - start) * 2) as u16;
            if y >= right.bottom() {
                break;
            }
            let rect = Rect::new(right.x, y, right.width, 2.min(right.bottom() - y));
            hits.provider_model_rows.push((rect, index));
            let hovered = pointer.is_some_and(|(col, row)| contains(rect, col, row));
            let selected = index == dialog.model_selected;
            let marker = if hovered || (selected && dialog.pane == ProviderPane::Models) {
                "❯"
            } else if selected {
                "•"
            } else {
                " "
            };
            let width = usize::from(rect.width.saturating_sub(3));
            let lines = vec![
                Line::from(vec![
                    Span::styled(format!(" {marker} "), theme.fg(theme.rose)),
                    Span::styled(
                        ellipsize(&option.display, width),
                        if selected {
                            theme.fg(theme.text)
                        } else {
                            theme.dim()
                        },
                    ),
                ]),
                Line::from(Span::styled(
                    format!("   {}", ellipsize(&option.hint, width)),
                    theme.mute(),
                )),
            ];
            frame.render_widget(
                Paragraph::new(lines).style(if selected || hovered {
                    theme.base().bg(theme.bg_select)
                } else {
                    theme.base()
                }),
                rect,
            );
        }
    }
    let hint = if hint_row.width >= 58 {
        " ↑/↓ 选择 · ←/→ 切换栏 · Enter 确认 · Esc 关闭"
    } else {
        " ↑↓ 选择 · ←→ 切换 · Enter 确认 · Esc"
    };
    frame.render_widget(
        Paragraph::new(ellipsize(hint, hint_row.width as usize)).style(theme.mute()),
        hint_row,
    );
    hits
}

fn render_crewrouter_picker(
    frame: &mut Frame<'_>,
    body: Rect,
    dialog: &ProviderDialog,
    pointer: Option<(u16, u16)>,
    theme: &Theme,
    tick: u64,
    mut hits: HitMap,
    available: bool,
) -> HitMap {
    if body.height == 0 {
        return hits;
    }
    let width = usize::from(body.width);
    if !available {
        let hint = dialog
            .current()
            .map(|option| option.hint.as_str())
            .unwrap_or("请在设置中填写实例 URL 与 API Key");
        let lines = vec![
            Line::from(Span::styled(" CrewRouter 尚未连接", theme.rose_bold())),
            Line::from(Span::styled(
                format!(" {}", ellipsize(hint, width.saturating_sub(1))),
                theme.mute(),
            )),
            Line::from(""),
            Line::from(Span::styled(
                " Enter 连接 CrewRouter · Esc 关闭",
                theme.mute(),
            )),
        ];
        frame.render_widget(Paragraph::new(lines).style(theme.base()), body);
        return hits;
    }
    let Some(library) = dialog.crew_library.as_ref() else {
        let mut lines = vec![Line::from(Span::styled(
            if dialog.loading {
                format!(" {} 正在读取 CrewRouter Team 目录…", spinner(tick))
            } else {
                " 按 Enter 读取 CrewRouter Team 目录".to_owned()
            },
            if dialog.loading {
                theme.fg(theme.sage)
            } else {
                theme.mute()
            },
        ))];
        if let Some(error) = dialog.error.as_deref() {
            lines.push(Line::from(Span::styled(
                format!(" {}", ellipsize(error, width.saturating_sub(1))),
                theme.rust,
            )));
        }
        frame.render_widget(Paragraph::new(lines).style(theme.base()), body);
        return hits;
    };
    if library.teams.is_empty() {
        frame.render_widget(
            Paragraph::new(" 当前账户没有可用的 CrewRouter Team").style(theme.mute()),
            body,
        );
        return hits;
    }
    let team_index = dialog.crew_team_selected.min(library.teams.len() - 1);
    let team = &library.teams[team_index];
    let provider_index = dialog
        .crew_provider_selected
        .min(team.providers.len().saturating_sub(1));
    let provider = team.providers.get(provider_index);
    let provider_name = provider.map_or("—", |provider| provider.name.as_str());
    let [crumb, rest] = Layout::vertical([Constraint::Length(1), Constraint::Min(1)]).areas(body);
    let crumb_text = match dialog.crew_nav {
        CrewNav::Teams => format!("CrewRouter  ›  {}  ›  选择 Team", team.name),
        CrewNav::Providers => {
            format!("CrewRouter  ›  {}  ›  选择供应商", team.name)
        }
        CrewNav::Models => {
            format!(
                "CrewRouter  ›  {}  ›  {}  ›  选择模型",
                team.name, provider_name
            )
        }
    };
    if dialog.crew_nav == CrewNav::Teams {
        frame.render_widget(
            Paragraph::new(ellipsize(&format!(" {crumb_text}"), width)).style(theme.mute()),
            crumb,
        );
    } else {
        let back_label = " ← 返回 ";
        let back_width = back_label.width() as u16;
        let back_rect = Rect::new(crumb.x, crumb.y, back_width.min(crumb.width), 1);
        let back_hovered = pointer.is_some_and(|(col, row)| contains(back_rect, col, row));
        let back_style = if back_hovered {
            theme.fg(theme.text).bg(theme.bg_select)
        } else {
            theme.fg(theme.accent)
        };
        frame.render_widget(Paragraph::new(back_label).style(back_style), back_rect);
        if back_rect.width == back_width {
            hits.crew_back = Some(back_rect);
        }
        let rest_rect = Rect::new(
            crumb.x.saturating_add(back_width),
            crumb.y,
            crumb.width.saturating_sub(back_width),
            1,
        );
        if rest_rect.width > 0 {
            frame.render_widget(
                Paragraph::new(ellipsize(
                    &format!(" {crumb_text}"),
                    usize::from(rest_rect.width),
                ))
                .style(theme.mute()),
                rest_rect,
            );
        }
    }
    let filter_height = u16::from(dialog.crew_nav == CrewNav::Models);
    let [filter, list, hint_row] = Layout::vertical([
        Constraint::Length(filter_height),
        Constraint::Min(1),
        Constraint::Length(1),
    ])
    .areas(rest);
    if dialog.crew_nav == CrewNav::Models {
        let (text, style) = if dialog.crew_filter.is_empty() {
            (" 筛选：输入模型名称、系列或 ID…".to_owned(), theme.mute())
        } else {
            (
                format!(" 筛选：{}", dialog.crew_filter),
                theme.fg(theme.text),
            )
        };
        frame.render_widget(
            Paragraph::new(ellipsize(&text, usize::from(filter.width))).style(style),
            filter,
        );
    }
    match dialog.crew_nav {
        CrewNav::Teams => {
            let capacity = usize::from(list.height).max(1);
            let start = team_index.saturating_sub(capacity.saturating_sub(1));
            for (index, entry) in library.teams.iter().enumerate().skip(start).take(capacity) {
                let y = list.y + (index - start) as u16;
                if y >= list.bottom() {
                    break;
                }
                let row = Rect::new(list.x, y, list.width, 1);
                hits.crew_team_rows.push((row, index));
                let selected = index == team_index;
                let hovered = pointer.is_some_and(|(col, row_y)| contains(row, col, row_y));
                let mut tags = String::new();
                if entry.is_personal {
                    tags.push_str(" · 个人");
                }
                if entry.is_default {
                    tags.push_str(" · 默认");
                }
                if entry.providers.is_empty() {
                    tags.push_str(" · 无供应商");
                }
                let text = format!(
                    " {} {}{}",
                    if selected { "❯" } else { " " },
                    entry.name,
                    tags
                );
                frame.render_widget(
                    Paragraph::new(ellipsize(&text, usize::from(row.width))).style(
                        if selected {
                            theme.rose_bold()
                        } else if hovered {
                            theme.fg(theme.text)
                        } else {
                            theme.base()
                        }
                        .bg(if selected || hovered {
                            theme.bg_select
                        } else {
                            theme.bg
                        }),
                    ),
                    row,
                );
            }
        }
        CrewNav::Providers => {
            if team.providers.is_empty() {
                frame.render_widget(
                    Paragraph::new(" 该 Team 没有可用供应商").style(theme.mute()),
                    list,
                );
            } else {
                let capacity = usize::from(list.height).max(1);
                let start = provider_index.saturating_sub(capacity.saturating_sub(1));
                for (index, entry) in team.providers.iter().enumerate().skip(start).take(capacity) {
                    let y = list.y + (index - start) as u16;
                    if y >= list.bottom() {
                        break;
                    }
                    let row = Rect::new(list.x, y, list.width, 1);
                    hits.crew_provider_rows.push((row, index));
                    let selected = index == provider_index;
                    let hovered = pointer.is_some_and(|(col, row_y)| contains(row, col, row_y));
                    let status = if !entry.enabled {
                        " · 已禁用"
                    } else if entry.hidden {
                        " · 已隐藏"
                    } else {
                        ""
                    };
                    let text = format!(
                        " {} {}  ·  {} 个模型{}",
                        if selected { "❯" } else { " " },
                        entry.name,
                        entry.visible_model_count,
                        status
                    );
                    let style = if !entry.enabled {
                        theme.mute()
                    } else if selected {
                        theme.rose_bold()
                    } else if hovered {
                        theme.fg(theme.text)
                    } else {
                        theme.base()
                    };
                    frame.render_widget(
                        Paragraph::new(ellipsize(&text, usize::from(row.width))).style(style.bg(
                            if selected || hovered {
                                theme.bg_select
                            } else {
                                theme.bg
                            },
                        )),
                        row,
                    );
                }
            }
        }
        CrewNav::Models => {
            let Some(provider) = provider else {
                frame.render_widget(
                    Paragraph::new(" 没有可用的供应商").style(theme.mute()),
                    list,
                );
                render_crewrouter_hint(frame, hint_row, dialog, theme);
                return hits;
            };
            if !provider.models_loaded {
                frame.render_widget(
                    Paragraph::new(if dialog.loading {
                        format!(" {} 正在加载 {} 的模型…", spinner(tick), provider.name)
                    } else {
                        format!(" 按 Enter 读取 {} 的模型", provider.name)
                    })
                    .style(if dialog.loading {
                        theme.fg(theme.sage)
                    } else {
                        theme.mute()
                    }),
                    list,
                );
                render_crewrouter_hint(frame, hint_row, dialog, theme);
                return hits;
            }
            let models: Vec<_> = dialog.filtered_crew_models().collect();
            if models.is_empty() {
                let text = if dialog.crew_filter.is_empty() {
                    " 该供应商没有可用模型".to_owned()
                } else {
                    format!(" 没有匹配“{}”的模型", dialog.crew_filter)
                };
                frame.render_widget(
                    Paragraph::new(ellipsize(&text, usize::from(list.width))).style(theme.mute()),
                    list,
                );
            } else {
                let selected = dialog
                    .crew_model_selected
                    .min(models.len().saturating_sub(1));
                let capacity = usize::from(list.height / 2).max(1);
                let start = selected.saturating_sub(capacity.saturating_sub(1));
                for (position, model) in models.iter().enumerate().skip(start).take(capacity) {
                    let y = list.y + ((position - start) * 2) as u16;
                    if y >= list.bottom() {
                        break;
                    }
                    let row = Rect::new(
                        list.x,
                        y,
                        list.width,
                        2.min(list.bottom().saturating_sub(y)),
                    );
                    hits.crew_model_rows.push((row, position));
                    let is_selected = position == selected;
                    let hovered = pointer.is_some_and(|(col, row_y)| contains(row, col, row_y));
                    let primary = if !model.name.is_empty() {
                        model.name.as_str()
                    } else if !model.alias.is_empty() {
                        model.alias.as_str()
                    } else {
                        model.model_id.as_str()
                    };
                    let mut badges = String::new();
                    if model.is_starred {
                        badges.push_str(" ★");
                    }
                    if model.is_hidden {
                        badges.push_str(" · 已隐藏");
                    }
                    if !model.provider_enabled {
                        badges.push_str(" · 供应商已禁用");
                    }
                    let mut suffix: Vec<&str> = Vec::new();
                    for value in [model.alias.as_str(), model.model_id.as_str()] {
                        if value.is_empty() || value == primary || suffix.contains(&value) {
                            continue;
                        }
                        suffix.push(value);
                    }
                    let id_suffix = if suffix.is_empty() {
                        String::new()
                    } else {
                        format!(" · {}", suffix.join(" · "))
                    };
                    let title = format!(
                        " {} {}{}{}",
                        if is_selected { "❯" } else { " " },
                        primary,
                        id_suffix,
                        badges
                    );
                    let mut meta = Vec::new();
                    if !model.series.is_empty() {
                        meta.push(model.series.clone());
                    }
                    if model.input_price.is_some() || model.output_price.is_some() {
                        meta.push(format!(
                            "入 {} · 出 {} /1K",
                            model
                                .input_price
                                .map(|value| format!("${value}"))
                                .unwrap_or_else(|| "—".to_owned()),
                            model
                                .output_price
                                .map(|value| format!("${value}"))
                                .unwrap_or_else(|| "—".to_owned())
                        ));
                    }
                    if let Some(ok) = model.test_ok {
                        let mut probe = vec![format!("测试 {}", if ok { "✓" } else { "✗" })];
                        if let Some(latency) = model.test_latency_ms {
                            probe.push(format!("{latency}ms"));
                        }
                        if let Some(speed) = model.test_tokens_per_second {
                            probe.push(format!("{speed:.1}t/s"));
                        }
                        meta.push(probe.join(" · "));
                    } else if !model.description.is_empty() {
                        meta.push(model.description.clone());
                    }
                    let meta = format!("  {}", meta.join(" · "));
                    let unavailable = !model.provider_enabled || model.is_hidden;
                    let title_style = if unavailable {
                        theme.mute()
                    } else if is_selected {
                        theme.rose_bold()
                    } else {
                        theme.base()
                    };
                    frame.render_widget(
                        Paragraph::new(vec![
                            Line::from(Span::styled(
                                ellipsize(&title, usize::from(row.width)),
                                title_style,
                            )),
                            Line::from(Span::styled(
                                ellipsize(&meta, usize::from(row.width)),
                                if is_selected {
                                    theme.fg(theme.text_dim)
                                } else {
                                    theme.mute()
                                },
                            )),
                        ])
                        .style(if is_selected || hovered {
                            theme.base().bg(theme.bg_select)
                        } else {
                            theme.base()
                        }),
                        row,
                    );
                }
            }
        }
    }
    render_crewrouter_hint(frame, hint_row, dialog, theme);
    hits
}

fn render_crewrouter_hint(
    frame: &mut Frame<'_>,
    row: Rect,
    dialog: &ProviderDialog,
    theme: &Theme,
) {
    let (text, style) = if let Some(error) = dialog.error.as_deref() {
        (format!(" {error}"), theme.fg(theme.rust))
    } else {
        let text = match dialog.crew_nav {
            CrewNav::Teams => " ↑↓ 或点击选择 Team · Enter 查看供应商 · Esc 关闭",
            CrewNav::Providers => " ↑↓ 或点击选择供应商 · Enter 查看模型 · Esc 返回 Team",
            CrewNav::Models if !dialog.crew_filter.is_empty() => {
                " ↑↓ 选择 · 输入筛选 · Enter 使用 · Esc 清空筛选"
            }
            CrewNav::Models => {
                " ↑↓ 或点击选择 · 输入筛选 · Enter 使用 · Tab 远程连接 · Esc 返回供应商"
            }
        };
        (text.to_owned(), theme.mute())
    };
    frame.render_widget(
        Paragraph::new(ellipsize(&text, usize::from(row.width))).style(style),
        row,
    );
}

pub fn render_git_dialog(
    frame: &mut Frame<'_>,
    area: Rect,
    dialog: &GitDialog,
    pointer: Option<(u16, u16)>,
    theme: &Theme,
    tick: u64,
) -> HitMap {
    let mut hits = HitMap::default();
    let Some(frame_area) = dialog_outer(area, 108, 24, dialog.fullscreen, dialog.minimized) else {
        return hits;
    };
    let inner = paint_dialog_frame(frame, frame_area, "Git", pointer, theme, &mut hits);
    let [_, tabs, body, hint_row] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Length(1),
        Constraint::Min(4),
        Constraint::Length(1),
    ])
    .areas(inner);
    if dialog.minimized {
        return hits;
    }
    let labels = ["操作", "Git 图", "输出"];
    for (index, label) in labels.iter().enumerate() {
        let start = tabs.x + tabs.width * index as u16 / labels.len() as u16;
        let end = tabs.x + tabs.width * (index as u16 + 1) / labels.len() as u16;
        let rect = Rect::new(start, tabs.y, end - start, 1);
        hits.git_tabs.push((rect, index));
        let selected = dialog.page == index;
        let hovered = pointer.is_some_and(|(col, row)| contains(rect, col, row));
        let style = if selected {
            theme
                .fg(theme.text)
                .bg(theme.bg_select)
                .add_modifier(Modifier::BOLD)
        } else if hovered {
            theme.fg(theme.text).bg(theme.bg_raised)
        } else {
            theme.mute()
        };
        frame.render_widget(
            Paragraph::new(format!(" {} {} ", if selected { "▸" } else { " " }, label))
                .style(style),
            rect,
        );
    }
    match dialog.page {
        0 => render_git_commit_page(frame, body, dialog, theme, &mut hits, tick),
        1 => {
            let graph_area = Rect::new(
                body.x.saturating_add(1),
                body.y,
                body.width.saturating_sub(2),
                body.height,
            );
            if dialog.info.log.trim().is_empty() {
                frame.render_widget(
                    Paragraph::new("暂无提交记录").style(theme.mute()),
                    graph_area,
                );
            } else {
                let lines = git_graph_lines(&dialog.info.log, theme);
                let total = lines.len();
                let visible_rows = usize::from(graph_area.height);
                let scroll = dialog.scroll.min(total.saturating_sub(visible_rows));
                let visible: Vec<Line<'static>> = lines
                    .into_iter()
                    .skip(scroll)
                    .take(visible_rows)
                    .enumerate()
                    .map(|(row, line)| {
                        if row == 0 {
                            line.style(Style::default().bg(theme.bg_select))
                        } else {
                            line
                        }
                    })
                    .collect();
                frame.render_widget(Paragraph::new(visible).style(theme.base()), graph_area);
            }
        }
        2 => {
            let lines = git_feedback_lines(dialog.feedback.as_deref(), body.width as usize);
            let scroll = dialog
                .scroll
                .min(lines.len().saturating_sub(body.height as usize));
            frame.render_widget(
                Paragraph::new(
                    lines
                        .into_iter()
                        .skip(scroll)
                        .map(Line::from)
                        .collect::<Vec<_>>(),
                )
                .style(theme.fg(theme.amber)),
                body,
            );
        }
        _ => render_git_commit_page(frame, body, dialog, theme, &mut hits, tick),
    }
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            if dialog.page == 0 {
                "单击选中 · 双击/空格勾选 · PgUp/Dn 差异 · Enter 提交 · Esc 关闭"
            } else if dialog.page == 1 {
                "↑/↓ 或滚轮浏览 · ←/→ 分页 · 最近 100 次提交 · Esc 关闭"
            } else {
                "↑/↓、PgUp/Dn 或滚轮浏览完整输出 · ←/→ 分页 · Esc 关闭"
            },
            theme.mute(),
        )))
        .style(theme.base()),
        hint_row,
    );
    hits
}

fn git_primary_label(info: &GitStatusInfo, excluded: &std::collections::HashSet<String>) -> String {
    let counts = format!(
        "{}{}",
        if info.ahead > 0 {
            format!(" ↑{}", info.ahead)
        } else {
            String::new()
        },
        if info.behind > 0 {
            format!(" ↓{}", info.behind)
        } else {
            String::new()
        },
    );
    match git_primary_action(info, excluded) {
        GitPrimaryAction::Commit(count) => format!("提交 {count} 个更改"),
        GitPrimaryAction::Pull => format!("拉取{counts}"),
        GitPrimaryAction::Push => format!("推送{counts}"),
        GitPrimaryAction::None => "已同步".to_owned(),
    }
}

fn render_git_commit_page(
    frame: &mut Frame<'_>,
    body: Rect,
    dialog: &GitDialog,
    theme: &Theme,
    hits: &mut HitMap,
    tick: u64,
) {
    if body.height < 5 || body.width < 20 {
        return;
    }
    let (body, diff_area) = if dialog.diff_path.is_some() && body.width >= 72 {
        let [list, diff] =
            Layout::horizontal([Constraint::Percentage(40), Constraint::Percentage(60)])
                .areas(body);
        (list, Some(diff))
    } else if dialog.diff_path.is_some() && body.height >= 14 {
        let [list, diff] =
            Layout::vertical([Constraint::Length(9), Constraint::Min(5)]).areas(body);
        (list, Some(diff))
    } else {
        (body, None)
    };
    if let Some(diff) = diff_area {
        render_git_diff(frame, diff, dialog, theme, hits);
    }
    let message = Rect::new(body.x + 1, body.y + 1, body.width.saturating_sub(2), 1);
    let left_width = message.width / 2;
    let generate = Rect::new(message.x, body.y + 2, left_width.saturating_sub(1), 1);
    let primary = Rect::new(
        message.x + left_width,
        body.y + 2,
        message.width - left_width,
        1,
    );
    hits.git_message = Some(message);
    hits.git_generate = Some(generate);
    hits.git_primary = Some(primary);
    let message_text = if dialog.message.is_empty() {
        format!(
            "提交消息（在 {} 上提交）",
            dialog
                .info
                .raw
                .lines()
                .next()
                .unwrap_or(if dialog.info.branch.is_empty() {
                    "当前分支"
                } else {
                    &dialog.info.branch
                })
                .trim_start_matches("## ")
        )
    } else {
        dialog.message.clone()
    };
    frame.render_widget(
        Paragraph::new(format!(
            " {}{}",
            message_text,
            if dialog.editing_message { "▏" } else { "" }
        ))
        .style(
            theme
                .fg(if dialog.message.is_empty() {
                    theme.text_dim
                } else {
                    theme.text
                })
                .bg(theme.bg_raised),
        ),
        message,
    );
    let generate_label = if dialog.generating_message {
        format!(" {} 正在生成提交信息…", spinner(tick))
    } else {
        " ✦ 生成提交信息".to_owned()
    };
    frame.render_widget(
        Paragraph::new(generate_label).style(theme.fg(theme.sage).bg(theme.bg_raised)),
        generate,
    );
    let primary_label = if dialog.syncing {
        format!(" {} 正在同步…", spinner(tick))
    } else {
        format!(
            " {}",
            git_primary_label(&dialog.info, &dialog.excluded_files)
        )
    };
    let primary_style = if matches!(
        git_primary_action(&dialog.info, &dialog.excluded_files),
        GitPrimaryAction::None | GitPrimaryAction::Commit(0)
    ) {
        theme.fg(theme.text_dim).bg(theme.bg_raised)
    } else {
        theme
            .fg(theme.text)
            .bg(theme.bg_select)
            .add_modifier(Modifier::BOLD)
    };
    frame.render_widget(Paragraph::new(primary_label).style(primary_style), primary);
    let files = dialog.info.changed_files();
    let selected = files
        .iter()
        .filter(|file| !dialog.excluded_files.contains(&file.path))
        .count();
    let summary = Rect::new(message.x, body.y + 3, message.width, 1);
    if summary.y >= body.bottom() {
        return;
    }
    frame.render_widget(
        Paragraph::new(format!(
            "更改 {} · 已勾选 {} · 双击/空格勾选",
            files.len(),
            selected
        ))
        .style(theme.fg(theme.text_dim).add_modifier(Modifier::BOLD)),
        summary,
    );
    if files.is_empty() {
        let row = Rect::new(message.x, summary.y + 1, message.width, 1);
        frame.render_widget(
            Paragraph::new("  工作区没有待提交的更改").style(theme.mute()),
            row,
        );
    }
    let visible = body
        .bottom()
        .saturating_sub(summary.y + if dialog.feedback.is_some() { 2 } else { 1 })
        as usize;
    let scroll = dialog.scroll.min(files.len().saturating_sub(visible));
    for (offset, file) in files.iter().enumerate().skip(scroll).take(visible) {
        let y = summary.y + 1 + (offset - scroll) as u16;
        let row = Rect::new(message.x, y, message.width, 1);
        hits.git_files.push((row, offset));
        let status = if dialog.excluded_files.contains(&file.path) {
            "○"
        } else {
            "●"
        };
        let text = format!(" {}  {}  {}", status, file.status, file.path);
        let style = if dialog.selected == offset && !dialog.editing_message {
            theme.fg(theme.text).bg(theme.bg_select)
        } else {
            theme.fg(theme.text)
        };
        frame.render_widget(Paragraph::new(text).style(style), row);
    }
    if let Some(feedback) = &dialog.feedback {
        frame.render_widget(
            Paragraph::new(format!(
                "{} · → 输出页查看完整内容",
                feedback.lines().next().unwrap_or("")
            ))
            .style(theme.fg(theme.amber)),
            Rect::new(message.x, body.bottom() - 1, message.width, 1),
        );
    }
}

fn render_git_diff(
    frame: &mut Frame<'_>,
    area: Rect,
    dialog: &GitDialog,
    theme: &Theme,
    hits: &mut HitMap,
) {
    let block = Block::default()
        .borders(ratatui::widgets::Borders::LEFT)
        .border_style(theme.fg(theme.hairline))
        .style(theme.base());
    let inner = block.inner(area);
    frame.render_widget(block, area);
    let content = Rect::new(
        inner.x + 1,
        inner.y,
        inner.width.saturating_sub(1),
        inner.height,
    );
    if content.height < 3 || content.width == 0 {
        return;
    }
    let title = dialog.diff_path.as_deref().unwrap_or("");
    frame.render_widget(
        Paragraph::new(format!("差异 · {title}"))
            .style(theme.fg(theme.text).add_modifier(Modifier::BOLD)),
        Rect::new(content.x, content.y, content.width, 1),
    );
    let text_area = Rect::new(
        content.x,
        content.y + 2,
        content.width,
        content.height.saturating_sub(3),
    );
    hits.git_diff = Some(text_area);
    let lines: Vec<Line<'static>> = dialog
        .diff_text
        .lines()
        .skip(dialog.diff_scroll)
        .map(|line| {
            let style = git_diff_style(line, theme);
            Line::from(Span::styled(line.to_owned(), style)).style(style)
        })
        .collect();
    frame.render_widget(
        Paragraph::new(lines)
            .style(theme.base())
            .wrap(ratatui::widgets::Wrap { trim: false }),
        text_area,
    );
    frame.render_widget(
        Paragraph::new("滚轮 / PgUp PgDn 浏览完整差异").style(theme.mute()),
        Rect::new(content.x, content.bottom() - 1, content.width, 1),
    );
}

pub fn render_add_provider_dialog(
    frame: &mut Frame<'_>,
    area: Rect,
    dialog: &AddProviderDialog,
    pointer: Option<(u16, u16)>,
    theme: &Theme,
    tick: u64,
) -> HitMap {
    let mut hits = HitMap::default();
    let crewrouter_setup = dialog.custom_id.eq_ignore_ascii_case("crewrouter");
    let compact_height = if crewrouter_setup { 15 } else { 18 };
    let Some(frame_y) = dialog_outer(
        area,
        if crewrouter_setup { 62 } else { 64 },
        compact_height,
        dialog.fullscreen,
        dialog.minimized,
    ) else {
        return hits;
    };
    let title = match dialog.step {
        AddProviderStep::Catalog if crewrouter_setup => "连接 CrewRouter · 专属设置".to_owned(),
        AddProviderStep::CustomId if crewrouter_setup => "连接 CrewRouter · 连接说明".to_owned(),
        AddProviderStep::CustomBase if crewrouter_setup => "连接 CrewRouter · 实例地址".to_owned(),
        AddProviderStep::ApiKey if crewrouter_setup && dialog.auth_mode == CrewAuthMode::Choose => {
            "连接 CrewRouter · 登录方式".to_owned()
        }
        AddProviderStep::ApiKey
            if crewrouter_setup && dialog.auth_mode == CrewAuthMode::OAuthDevice =>
        {
            "连接 CrewRouter · OAuth 授权".to_owned()
        }
        AddProviderStep::ApiKey if crewrouter_setup => "连接 CrewRouter · API Key".to_owned(),
        AddProviderStep::Review if crewrouter_setup => "连接 CrewRouter · 确认".to_owned(),
        AddProviderStep::Catalog => {
            i18n::tr("dialog.add_provider.catalog", "添加供应商 · 选择来源")
        }
        AddProviderStep::CustomId => i18n::tr("dialog.add_provider.id", "添加供应商 · 标识"),
        AddProviderStep::CustomBase => {
            i18n::tr("dialog.add_provider.base", "添加供应商 · 接口地址")
        }
        AddProviderStep::ApiKey => i18n::tr("dialog.add_provider.key", "添加供应商 · API 密钥"),
        AddProviderStep::Review => i18n::tr("dialog.add_provider.review", "添加供应商 · 确认"),
    };
    let inner = paint_dialog_frame(frame, frame_y, &title, pointer, theme, &mut hits);
    if inner.height == 0 {
        return hits;
    }
    // Validation and I/O failures can be long; give them two wrapped rows
    // instead of clipping the reason the user needs to act on.
    let hint_height = if dialog.error.is_some() { 3 } else { 1 };
    let [_, body, actions_row, hint_row] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Min(3),
        Constraint::Length(1),
        Constraint::Length(hint_height),
    ])
    .areas(inner);
    if dialog.minimized {
        return hits;
    }

    match dialog.step {
        AddProviderStep::Catalog => {
            let filtered = dialog.filtered_catalog();
            let total = filtered.len().saturating_add(1);
            let [filter_row, list_body] =
                Layout::vertical([Constraint::Length(1), Constraint::Min(2)]).areas(body);
            let loading_suffix = if dialog.loading {
                format!("  {} 正在加载供应商列表…", spinner(tick))
            } else {
                String::new()
            };
            let filter_shown = if dialog.filter.is_empty() && !dialog.loading {
                "▏".to_owned()
            } else if dialog.filter.is_empty() {
                String::new()
            } else {
                format!("{}▏", dialog.filter)
            };
            frame.render_widget(
                Paragraph::new(Line::from(vec![
                    Span::styled(" 筛选  ", theme.mute()),
                    Span::styled(filter_shown, theme.fg(theme.text)),
                    Span::styled(loading_suffix, theme.fg(theme.sage)),
                ]))
                .style(theme.base()),
                filter_row,
            );
            let visible = list_body.height.max(1) as usize;
            let offset = catalog_window_offset(dialog.selected, visible, total);
            let rows = split_n_rows(list_body, visible.min(total.saturating_sub(offset)) as u16);
            for vis in 0..rows.len() {
                let index = offset + vis;
                if index >= total {
                    break;
                }
                let rect =
                    rows.get(vis)
                        .copied()
                        .unwrap_or(Rect::new(list_body.x, list_body.y, 0, 0));
                if rect.height == 0 {
                    continue;
                }
                hits.add_provider_rows.push((rect, index));
                let hovered = pointer
                    .map(|(col, row)| contains(rect, col, row))
                    .unwrap_or(false);
                let is_selected = index == dialog.selected;
                if is_selected || hovered {
                    frame.render_widget(
                        Block::default().style(Style::default().bg(theme.bg_select)),
                        rect,
                    );
                }
                let marker = if is_selected || hovered { "❯" } else { " " };
                let (display, hint) = if index == 0 {
                    (
                        "+ 列表中没有我想要的供应商".to_owned(),
                        "自定义 OpenAI 兼容端点".to_owned(),
                    )
                } else {
                    let entry = filtered[index - 1];
                    let count = entry.models.len();
                    let count_hint = if count == 0 {
                        "需拉取模型".to_owned()
                    } else {
                        format!("{count} 个模型")
                    };
                    (
                        entry.name.clone(),
                        format!("{} · {}", count_hint, entry.format().label()),
                    )
                };
                let line = Line::from(vec![
                    Span::styled(format!(" {marker} "), theme.fg(theme.rose)),
                    Span::styled(display, theme.fg(theme.text)),
                    Span::styled("  ", theme.mute()),
                    Span::styled(hint, theme.mute()),
                ]);
                frame.render_widget(Paragraph::new(line).style(theme.base()), rect);
            }
        }
        AddProviderStep::CustomId if dialog.custom_id.eq_ignore_ascii_case("crewrouter") => {
            frame.render_widget(Paragraph::new("CrewRouter 专属连接向导\n\n下一步填写服务实例的根地址（如 https://router.example.com），不附加 /v1。\n\n继续后会单独输入 API Key；已连接时保留字段为空即可重新验证或更新模型库。\n远程服务必须使用 HTTPS。".to_owned()).style(theme.base()), body);
        }
        AddProviderStep::CustomId => {
            paint_prompt_block(
                frame,
                body,
                "供应商 id",
                &dialog.custom_id,
                "crewrouter",
                "小写字母、数字、连字符或下划线",
                theme,
            );
        }
        AddProviderStep::CustomBase if dialog.custom_id.eq_ignore_ascii_case("crewrouter") => {
            paint_prompt_block(
                frame,
                body,
                "CrewRouter 实例根地址",
                &dialog.custom_base,
                "https://crewrouter.com",
                "可省略 https:// 或误贴的 /v1 后缀，留空直接回车将使用默认地址",
                theme,
            );
        }
        AddProviderStep::CustomBase => {
            let preview = blora_catalog::openai_base_candidates(&dialog.custom_base)
                .into_iter()
                .find(|base| base.ends_with("/v1"));
            let hint = if dialog.custom_base.trim().is_empty() {
                "OpenAI 兼容地址，通常以 /v1 结尾，例如 https://router.bloret.net/v1".to_owned()
            } else if let Some(base) = preview {
                format!("将请求 {base}/models")
            } else {
                format!(
                    "将请求 {}/models",
                    dialog.custom_base.trim().trim_end_matches('/')
                )
            };
            paint_prompt_block(
                frame,
                body,
                "API 基址",
                &dialog.custom_base,
                "https://host/v1",
                &hint,
                theme,
            );
        }
        AddProviderStep::ApiKey if dialog.custom_id.eq_ignore_ascii_case("crewrouter") => {
            if dialog.auth_mode == CrewAuthMode::Choose {
                let inset = Rect::new(
                    body.x.saturating_add(1),
                    body.y,
                    body.width.saturating_sub(2),
                    body.height,
                );
                let title_rect =
                    Rect::new(inset.x, inset.y, inset.width, u16::from(inset.height > 0));
                frame.render_widget(
                    Paragraph::new("选择 CrewRouter 登录方式").style(theme.base()),
                    title_rect,
                );
                let options = [
                    (
                        AddProviderAction::ChooseOAuth,
                        "Enter",
                        "使用 OAuth 设备码授权（推荐）",
                    ),
                    (
                        AddProviderAction::ChooseApiKey,
                        "Tab  ",
                        "改用本人 API Key 连接",
                    ),
                    (AddProviderAction::Back, "Esc  ", "返回修改实例地址"),
                ];
                for (offset, (action, key_label, desc)) in options.into_iter().enumerate() {
                    let y = inset.y.saturating_add(2 + offset as u16);
                    if y >= inset.bottom() {
                        break;
                    }
                    let row_rect = Rect::new(inset.x, y, inset.width, 1);
                    hits.add_provider_actions.push((row_rect, action));
                    let hovered = pointer.is_some_and(|(col, row)| contains(row_rect, col, row));
                    let row_style = if hovered {
                        theme.base().bg(theme.bg_select)
                    } else {
                        theme.base()
                    };
                    let marker = if hovered { "❯ " } else { "  " };
                    frame.render_widget(
                        Paragraph::new(Line::from(vec![
                            Span::styled(marker, theme.fg(theme.rose)),
                            Span::styled(format!("{key_label}  "), theme.fg(theme.accent)),
                            Span::styled(desc, theme.fg(theme.text)),
                        ]))
                        .style(row_style),
                        row_rect,
                    );
                }
            } else if dialog.auth_mode == CrewAuthMode::ApiKey {
                let masked = dialog.api_key.chars().map(|_| '•').collect::<String>();
                paint_prompt_block(
                    frame,
                    body,
                    "CrewRouter API Key",
                    &masked,
                    "cr-sk-…",
                    "仅保存在本机配置文件（权限 0600） · Tab 切换回 OAuth · Esc 返回",
                    theme,
                );
            } else if let Some(device) = dialog.device_code.as_ref() {
                frame.render_widget(
                    Paragraph::new(format!(
                        "CrewRouter OAuth 设备码登录\n\n请访问：{}\n\n在浏览器输入设备码：{}\n\n{}",
                        device.verification_uri,
                        device.user_code,
                        if dialog.oauth_waiting {
                            "等待浏览器完成授权…（Esc 取消）"
                        } else {
                            "提交授权后回到此处，Enter 轮询状态"
                        }
                    ))
                    .style(theme.base()),
                    body,
                );
            } else {
                frame.render_widget(Paragraph::new("CrewRouter 连接方式\n\nEnter：使用 OAuth 设备码登录（推荐）\n\nTab：改用 API Key 直接连接".to_owned()).style(theme.base()), body);
            }
        }
        AddProviderStep::ApiKey => {
            let masked: String = dialog.api_key.chars().map(|_| '•').collect();
            paint_prompt_block(
                frame,
                body,
                "API key",
                &masked,
                "",
                if dialog.custom_id.eq_ignore_ascii_case("crewrouter") {
                    "只保存在本机 CrewRouter 配置文件（Unix 0600）"
                } else {
                    "只保存在本机 ~/.config/blora/providers.json"
                },
                theme,
            );
        }
        AddProviderStep::Review => {
            let [format_row, base_row, list_body] = Layout::vertical([
                Constraint::Length(1),
                Constraint::Length(1),
                Constraint::Min(2),
            ])
            .areas(body);
            // Only the ← / → glyphs cycle the format. The whole row used to be
            // one hit target, so hovering anywhere on it cycled the format on
            // every mouse move and fired a model fetch each time.
            let label_width = dialog.format.label().width() as u16;
            let left_arrow = Rect::new(format_row.x.saturating_add(7), format_row.y, 2, 1);
            let right_arrow = Rect::new(
                format_row.x.saturating_add(9).saturating_add(label_width),
                format_row.y,
                2,
                1,
            )
            .intersection(format_row);
            hits.add_provider_formats.push((left_arrow, -1));
            hits.add_provider_formats.push((right_arrow, 1));
            frame.render_widget(
                Paragraph::new(Line::from(vec![
                    Span::styled(" 格式  ", theme.mute()),
                    Span::styled("← ".to_owned(), theme.fg(theme.rose)),
                    Span::styled(dialog.format.label().to_owned(), theme.fg(theme.text)),
                    Span::styled(" →".to_owned(), theme.fg(theme.rose)),
                ]))
                .style(theme.base()),
                format_row,
            );
            let base = if dialog.resolved_base.is_empty() {
                dialog.custom_base.trim()
            } else {
                dialog.resolved_base.as_str()
            };
            frame.render_widget(
                Paragraph::new(Line::from(vec![
                    Span::styled(" 基址  ", theme.mute()),
                    Span::styled(base.to_owned(), theme.fg(theme.text)),
                ]))
                .style(theme.base()),
                base_row,
            );
            if dialog.preview_models.is_empty() {
                frame.render_widget(
                    Paragraph::new(Line::from(Span::styled(
                        " 没有列出模型。可切换格式重试，或返回修改基址。",
                        theme.fg(theme.rust),
                    )))
                    .style(theme.base()),
                    list_body,
                );
            } else {
                let shown = dialog
                    .preview_models
                    .len()
                    .clamp(1, list_body.height.max(1) as usize);
                let rows = split_n_rows(list_body, shown as u16);
                for (index, model) in dialog.preview_models.iter().take(shown).enumerate() {
                    let rect = rows.get(index).copied().unwrap_or(Rect::new(
                        list_body.x,
                        list_body.y,
                        0,
                        0,
                    ));
                    let label = if model.name == model.id {
                        model.id.clone()
                    } else {
                        format!("{}  {}", model.id, model.name)
                    };
                    frame.render_widget(
                        Paragraph::new(Line::from(vec![
                            Span::styled("   ", theme.mute()),
                            Span::styled(label, theme.fg(theme.text)),
                        ]))
                        .style(theme.base()),
                        rect,
                    );
                }
            }
        }
    }
    let mut buttons: Vec<(&str, AddProviderAction, bool)> = match dialog.step {
        AddProviderStep::Catalog => vec![
            (" 下一步 ", AddProviderAction::Next, true),
            (" 关闭 ", AddProviderAction::Back, false),
        ],
        AddProviderStep::Review => vec![
            (" 保存 ", AddProviderAction::Next, true),
            (" 上一步 ", AddProviderAction::Back, false),
        ],
        AddProviderStep::ApiKey if crewrouter_setup && dialog.auth_mode == CrewAuthMode::Choose => {
            vec![
                (" OAuth 授权 ", AddProviderAction::ChooseOAuth, true),
                (" API Key 连接 ", AddProviderAction::ChooseApiKey, false),
                (" 返回 ", AddProviderAction::Back, false),
            ]
        }
        AddProviderStep::ApiKey if crewrouter_setup && dialog.auth_mode == CrewAuthMode::ApiKey => {
            vec![
                (" 连接 ", AddProviderAction::Next, true),
                (" 切换 OAuth ", AddProviderAction::ChooseOAuth, false),
                (" 返回 ", AddProviderAction::Back, false),
            ]
        }
        AddProviderStep::ApiKey
            if crewrouter_setup && dialog.auth_mode == CrewAuthMode::OAuthDevice =>
        {
            let mut list = Vec::new();
            if !dialog.oauth_waiting {
                list.push((" 轮询状态 ", AddProviderAction::Next, true));
            }
            list.push((" 改用 API Key ", AddProviderAction::ChooseApiKey, false));
            list.push((" 取消 ", AddProviderAction::Back, false));
            list
        }
        _ => vec![
            (" 下一步 ", AddProviderAction::Next, true),
            (" 上一步 ", AddProviderAction::Back, false),
        ],
    };
    let mut btn_x = actions_row.x.saturating_add(1);
    for (label, action, primary) in buttons.drain(..) {
        let w = label.width() as u16;
        if btn_x.saturating_add(w) > actions_row.right() {
            break;
        }
        let rect = Rect::new(btn_x, actions_row.y, w, 1);
        hits.add_provider_actions.push((rect, action));
        let hovered = pointer.is_some_and(|(col, row)| contains(rect, col, row));
        let style = if hovered {
            theme
                .fg(theme.text)
                .bg(theme.bg_select)
                .add_modifier(Modifier::BOLD)
        } else if primary {
            theme
                .fg(theme.accent)
                .bg(theme.bg_raised)
                .add_modifier(Modifier::BOLD)
        } else {
            theme.fg(theme.text_dim).bg(theme.bg_raised)
        };
        frame.render_widget(Paragraph::new(label).style(style), rect);
        btn_x = btn_x.saturating_add(w + 2);
    }

    if let Some(err) = &dialog.error {
        frame.render_widget(
            Paragraph::new(err.clone())
                .wrap(ratatui::widgets::Wrap { trim: true })
                .style(theme.base().fg(theme.rust)),
            hint_row,
        );
    } else if dialog.loading && dialog.step != AddProviderStep::Catalog {
        let msg = if crewrouter_setup && dialog.auth_mode == CrewAuthMode::OAuthDevice {
            format!("{} 正在请求 OAuth 授权…", spinner(tick))
        } else {
            format!("{} 正在连接 CrewRouter…", spinner(tick))
        };
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(msg, theme.fg(theme.sage)))).style(theme.base()),
            hint_row,
        );
    } else {
        let footer = match dialog.step {
            AddProviderStep::Catalog => i18n::tr(
                "hint.add_provider.catalog",
                " 输入筛选  ·  enter 下一步  ·  esc 关闭",
            ),
            AddProviderStep::Review => i18n::tr(
                "hint.add_provider.review",
                " enter 保存  ·  ←→ 切换格式  ·  esc 返回",
            ),
            _ => i18n::tr("hint.add_provider.next", " enter 下一步  ·  esc 上一步"),
        };
        frame.render_widget(
            Paragraph::new(Line::from(Span::styled(footer, theme.mute()))).style(theme.base()),
            hint_row,
        );
    }
    hits
}
