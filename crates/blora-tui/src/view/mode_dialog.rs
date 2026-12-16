// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::{HitMap, dialog_render::paint_dialog_frame, geometry::dialog_outer};
use blora_types::Mode;
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Paragraph};

#[derive(Clone, Debug)]
pub struct ModeMenu {
    pub selected: usize,
    pub fullscreen: bool,
    pub minimized: bool,
}

impl ModeMenu {
    pub fn move_selection(&mut self, down: bool) {
        let maximum = MODE_OPTIONS.len().saturating_sub(1);
        self.selected = if down {
            self.selected.saturating_add(1).min(maximum)
        } else {
            self.selected.min(maximum).saturating_sub(1)
        };
    }

    pub fn select(&mut self, index: usize) {
        self.selected = index.min(MODE_OPTIONS.len().saturating_sub(1));
    }
}

#[derive(Clone, Copy, Debug)]
pub struct ModeOption {
    pub mode: Mode,
    pub title: &'static str,
    pub description: &'static str,
}

pub const MODE_OPTIONS: [ModeOption; 4] = [
    ModeOption {
        mode: Mode::Code,
        title: "Code · 编码",
        description: "读写代码、运行测试与 Git",
    },
    ModeOption {
        mode: Mode::Work,
        title: "Work · 工作产出",
        description: "调研检索、文档处理与报告产出",
    },
    ModeOption {
        mode: Mode::Agent,
        title: "Agent · 自主助理",
        description: "自主规划、多代理协作与定时任务",
    },
    ModeOption {
        mode: Mode::Imagine,
        title: "Imagine · 图像生成",
        description: "根据描述生成并保存图像",
    },
];

pub(super) fn render_mode_dialog(
    frame: &mut Frame<'_>,
    area: Rect,
    menu: &ModeMenu,
    pointer: Option<(u16, u16)>,
    theme: &crate::theme::Theme,
) -> HitMap {
    let mut hits = HitMap {
        modal: true,
        ..HitMap::default()
    };
    let menu_width = 58u16.min(area.width.saturating_sub(4));
    let menu_height = (MODE_OPTIONS.len() as u16 * 3 + 4).min(area.height.saturating_sub(4));
    let Some(menu_area) = dialog_outer(
        area,
        menu_width,
        menu_height,
        menu.fullscreen,
        menu.minimized,
    ) else {
        return hits;
    };
    let mut dialog_hits = HitMap::default();
    let inner = paint_dialog_frame(
        frame,
        menu_area,
        &crate::i18n::tr("dialog.mode", "运行模式"),
        pointer,
        theme,
        &mut dialog_hits,
    );
    let [_, body, hint_row] = Layout::vertical([
        Constraint::Length(1),
        Constraint::Min(3),
        Constraint::Length(1),
    ])
    .areas(inner);
    hits.traffic_lights = dialog_hits.traffic_lights;
    hits.modal_area = dialog_hits.modal_area;
    if menu.minimized {
        return hits;
    }
    let rows = super::composer::split_n_rows(body, MODE_OPTIONS.len() as u16);
    for (index, option) in MODE_OPTIONS.iter().enumerate() {
        if let Some(rect) = rows.get(index).copied() {
            hits.mode_rows.push((rect, index));
            let selected = index == menu.selected;
            let hovered = pointer.is_some_and(|(col, row)| super::contains(rect, col, row));
            if selected || hovered {
                frame.render_widget(
                    Block::default().style(Style::default().bg(theme.bg_select)),
                    rect,
                );
            }
            let marker = if selected { "❯ " } else { "  " };
            let line = Line::from(vec![
                Span::styled(marker, theme.fg(theme.rose)),
                Span::styled(
                    option.title,
                    theme.fg(theme.text).add_modifier(Modifier::BOLD),
                ),
                Span::styled("  ", theme.mute()),
                Span::styled(option.description, theme.mute()),
            ]);
            frame.render_widget(Paragraph::new(line).style(theme.base()), rect);
        }
    }
    frame.render_widget(
        Paragraph::new(Line::from(Span::styled(
            crate::i18n::tr(
                "hint.select_confirm_close",
                "↑/↓ 选择 · Enter 确认 · Esc 关闭",
            ),
            theme.mute(),
        )))
        .style(theme.base()),
        hint_row,
    );
    hits
}

#[cfg(test)]
mod tests {
    use super::ModeMenu;

    #[test]
    fn mode_menu_navigation_clamps_and_selects_rows() {
        let mut menu = ModeMenu {
            selected: usize::MAX,
            fullscreen: false,
            minimized: false,
        };
        menu.move_selection(true);
        assert_eq!(menu.selected, 3);
        menu.move_selection(true);
        assert_eq!(menu.selected, 3);
        menu.select(usize::MAX);
        assert_eq!(menu.selected, 3);
        menu.move_selection(false);
        assert_eq!(menu.selected, 2);
    }
}
