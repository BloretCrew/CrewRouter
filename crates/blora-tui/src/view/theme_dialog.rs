// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Theme picker state and rendering.

use super::*;
use super::{dialog_outer, paint_dialog_frame, split_n_rows};
use crate::theme::{Scheme, Theme, ThemePref};
use ratatui::Frame;
use ratatui::layout::Rect;
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Paragraph};
use unicode_width::UnicodeWidthStr;

/// One selectable scheme inside the theme picker.
#[derive(Clone, Debug)]
pub struct ThemeOption {
    /// Palette id (`coral`, `indigo`, …) or scheme id (`dark`, `light`, …).
    pub id: String,
    pub display: String,
    pub hint: String,
    /// Five-swatch preview from Blora Design `THEME_PRESETS`.
    pub swatches: Vec<Color>,
}

/// Color-scheme picker shown via `/theme` with no arguments.
#[derive(Clone, Debug)]
pub struct ThemeDialog {
    pub options: Vec<ThemeOption>,
    pub selected: usize,
    /// Auto / light / dark section currently shown.
    pub scheme: Scheme,
    /// Preference restored if the picker is cancelled.
    pub original: ThemePref,
    pub fullscreen: bool,
    pub minimized: bool,
}

impl ThemeDialog {
    pub fn select_palette(&mut self, index: usize) {
        self.selected = index.min(self.options.len().saturating_sub(1));
    }

    pub fn select_scheme_tab(&mut self, index: usize) {
        self.scheme = match index {
            1 => Scheme::Light,
            2 => Scheme::Dark,
            _ => Scheme::Auto,
        };
    }

    pub fn move_selection(&mut self, down: bool) {
        let maximum = self.options.len().saturating_sub(1);
        self.selected = if down {
            self.selected.saturating_add(1).min(maximum)
        } else {
            self.selected.saturating_sub(1)
        };
    }

    pub fn move_scheme(&mut self, right: bool) {
        self.scheme = match (self.scheme, right) {
            (Scheme::Auto | Scheme::Plain, true) => Scheme::Light,
            (Scheme::Light, true) => Scheme::Dark,
            (Scheme::Dark, true) => Scheme::Auto,
            (Scheme::Auto | Scheme::Plain, false) => Scheme::Dark,
            (Scheme::Light, false) => Scheme::Auto,
            (Scheme::Dark, false) => Scheme::Light,
        };
    }
}

const THEME_TABS: [(Scheme, &str); 3] = [
    (Scheme::Auto, "自动"),
    (Scheme::Light, "浅色"),
    (Scheme::Dark, "深色"),
];

/// Color-scheme picker: three scheme sections, then the six palettes.
pub(crate) fn render_theme_dialog(
    frame: &mut Frame<'_>,
    area: Rect,
    dialog: &ThemeDialog,
    pointer: Option<(u16, u16)>,
    theme: &Theme,
) -> HitMap {
    let mut hits = HitMap::default();
    let palette_count = dialog.options.len().clamp(1, 12) as u16;
    let row_count = palette_count + 1;
    let compact_height = row_count + 5;
    if dialog.options.is_empty() {
        return hits;
    }
    let content_width = dialog
        .options
        .iter()
        .map(|option| option.display.width() + option.hint.width() + 14)
        .max()
        .unwrap_or(24) as u16;
    let compact_width = (content_width + 6).clamp(52, area.width.saturating_sub(4).max(52));
    let Some(frame_y) = dialog_outer(
        area,
        compact_width,
        compact_height,
        dialog.fullscreen,
        dialog.minimized,
    ) else {
        return hits;
    };

    let inner = paint_dialog_frame(frame, frame_y, "主题配色", pointer, theme, &mut hits);

    if inner.height == 0 {
        return hits;
    }
    let mut rows = split_n_rows(inner, row_count + 1);
    rows.remove(0);

    if dialog.minimized {
        return hits;
    }

    if let Some(tab_row) = rows.first().copied() {
        rows.remove(0);
        paint_theme_tabs(frame, tab_row, dialog, pointer, theme, &mut hits);
    }

    for (index, option) in dialog.options.iter().enumerate() {
        let rect = rows
            .get(index)
            .copied()
            .unwrap_or(Rect::new(inner.x, inner.y, 0, 0));
        if rect.height == 0 {
            continue;
        }
        hits.theme_rows.push((rect, index));
        let is_selected = index == dialog.selected;
        let hovered = pointer
            .map(|(col, row)| contains(rect, col, row))
            .unwrap_or(false);
        if is_selected || hovered {
            frame.render_widget(
                Block::default().style(Style::default().bg(theme.bg_select)),
                rect,
            );
        }
        let marker = if is_selected || hovered { "❯" } else { " " };
        let name_style = if is_selected {
            theme.fg(theme.text)
        } else {
            theme.fg(theme.text_dim)
        };
        let mut spans = vec![
            Span::styled(format!(" {marker} "), theme.fg(theme.rose)),
            Span::styled(option.display.clone(), name_style),
            Span::styled("  ".to_owned(), theme.mute()),
            Span::styled(option.hint.clone(), theme.mute()),
        ];
        if !option.swatches.is_empty() {
            spans.push(Span::styled("  ".to_owned(), theme.mute()));
            for color in &option.swatches {
                spans.push(Span::styled("●", Style::default().fg(*color)));
            }
        }
        frame.render_widget(Paragraph::new(Line::from(spans)).style(theme.base()), rect);
    }
    hits
}

fn paint_theme_tabs(
    frame: &mut Frame<'_>,
    tab_row: Rect,
    dialog: &ThemeDialog,
    pointer: Option<(u16, u16)>,
    theme: &Theme,
    hits: &mut HitMap,
) {
    let tab_w = (tab_row.width / 3).max(6);
    for (index, (scheme, label)) in THEME_TABS.iter().enumerate() {
        let x = tab_row
            .x
            .saturating_add(u16::try_from(index).unwrap_or(0).saturating_mul(tab_w));
        let rect = Rect {
            x,
            y: tab_row.y,
            width: tab_w,
            height: tab_row.height.max(1),
        };
        hits.theme_tabs.push((rect, index));
        let hovered = pointer
            .map(|(col, row)| contains(rect, col, row))
            .unwrap_or(false);
        let selected = dialog.scheme == *scheme;
        // Segmented control: a raised track with the selected segment as the
        // droplet in the soft accent.
        let fill = if selected {
            theme.bg_select
        } else if hovered {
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
        let label_width = (*label).width() + marker.width();
        let pad = usize::from(rect.width).saturating_sub(label_width) / 2;
        frame.render_widget(
            Paragraph::new(Line::from(vec![
                Span::styled(" ".repeat(pad), style),
                Span::styled(marker.to_owned(), theme.fg(theme.accent).bg(fill)),
                Span::styled((*label).to_owned(), style),
            ]))
            .style(Style::default().bg(fill)),
            rect,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::theme::Palette;
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;

    fn flatten(line: &str) -> String {
        line.chars().filter(|ch| *ch != ' ').collect()
    }

    fn sample_theme_dialog() -> ThemeDialog {
        ThemeDialog {
            options: vec![
                ThemeOption {
                    id: "coral".to_owned(),
                    display: "珊瑚".to_owned(),
                    hint: "当前 · 深靛灰与柔和珊瑚红".to_owned(),
                    swatches: vec![],
                },
                ThemeOption {
                    id: "indigo".to_owned(),
                    display: "靛蓝".to_owned(),
                    hint: "冷灰基底与沉静蓝".to_owned(),
                    swatches: vec![],
                },
                ThemeOption {
                    id: "graphite".to_owned(),
                    display: "石墨".to_owned(),
                    hint: "冷灰界面与低饱和钢蓝".to_owned(),
                    swatches: vec![],
                },
                ThemeOption {
                    id: "mono".to_owned(),
                    display: "单色".to_owned(),
                    hint: "纯中性灰与近黑主色".to_owned(),
                    swatches: vec![],
                },
                ThemeOption {
                    id: "circuit".to_owned(),
                    display: "电路".to_owned(),
                    hint: "碳灰界面与克制青色".to_owned(),
                    swatches: vec![],
                },
                ThemeOption {
                    id: "dusk".to_owned(),
                    display: "暮色".to_owned(),
                    hint: "暮色灰紫".to_owned(),
                    swatches: vec![],
                },
            ],
            selected: 0,
            scheme: Scheme::Light,
            original: ThemePref {
                palette: Palette::Coral,
                scheme: Scheme::Light,
            },
            fullscreen: false,
            minimized: false,
        }
    }

    #[test]
    fn navigation_clamps_selection_and_cycles_schemes() {
        let mut dialog = sample_theme_dialog();
        dialog.selected = usize::MAX;
        dialog.move_selection(true);
        assert_eq!(dialog.selected, dialog.options.len() - 1);
        dialog.move_selection(true);
        assert_eq!(dialog.selected, dialog.options.len() - 1);
        dialog.move_selection(false);
        assert_eq!(dialog.selected, dialog.options.len() - 2);

        dialog.scheme = Scheme::Dark;
        dialog.move_scheme(true);
        assert_eq!(dialog.scheme, Scheme::Auto);
        dialog.move_scheme(false);
        assert_eq!(dialog.scheme, Scheme::Dark);

        dialog.options.clear();
        dialog.selected = usize::MAX;
        dialog.move_selection(true);
        assert_eq!(dialog.selected, 0);
        dialog.select_palette(usize::MAX);
        assert_eq!(dialog.selected, 0);
        dialog.select_scheme_tab(usize::MAX);
        assert_eq!(dialog.scheme, Scheme::Auto);
        dialog.select_scheme_tab(1);
        assert_eq!(dialog.scheme, Scheme::Light);
    }

    fn render_theme_with_hits(
        area: Rect,
        dialog: &ThemeDialog,
        pointer: Option<(u16, u16)>,
    ) -> (Vec<String>, HitMap) {
        let backend = TestBackend::new(area.width, area.height);
        let mut terminal = Terminal::new(backend).unwrap();
        let mut hits = HitMap::default();
        terminal
            .draw(|frame| {
                hits = render_theme_dialog(frame, area, dialog, pointer, &Theme::dark());
            })
            .unwrap();
        let mut lines = Vec::new();
        for row in 0..area.height {
            let mut line = String::new();
            for col in 0..area.width {
                let cell = terminal
                    .backend()
                    .buffer()
                    .cell((col, row))
                    .cloned()
                    .unwrap_or_default();
                line.push_str(cell.symbol());
            }
            lines.push(line);
        }
        (lines, hits)
    }

    #[test]
    fn theme_dialog_renders_rows_and_marks_selection() {
        let dialog = sample_theme_dialog();
        let area = Rect::new(0, 0, 80, 24);
        let (lines, hits) = render_theme_with_hits(area, &dialog, None);
        assert_eq!(hits.theme_rows.len(), 6);
        let find_row = |needle: &str| {
            lines
                .iter()
                .position(|line| flatten(line).contains(needle))
                .unwrap_or_else(|| panic!("{needle} rendered"))
        };
        let title_row = find_row("主题配色");
        let auto_tab = find_row("自动");
        let light_tab = find_row("浅色");
        let dark_tab = find_row("深色");
        let coral_row = find_row("珊瑚");
        let indigo_row = find_row("靛蓝");
        assert!(auto_tab > title_row);
        assert_eq!(auto_tab, light_tab);
        assert_eq!(light_tab, dark_tab);
        assert!(coral_row > auto_tab);
        assert!(indigo_row > coral_row);
        assert_eq!(hits.theme_tabs.len(), 3);
        assert_eq!(
            hits.hit(hits.theme_tabs[0].0.x, hits.theme_tabs[0].0.y),
            Some(Hit::ThemeTab(0))
        );
        assert_eq!(
            hits.hit(hits.theme_tabs[2].0.x, hits.theme_tabs[2].0.y),
            Some(Hit::ThemeTab(2))
        );
        assert!(
            lines[coral_row].contains('❯'),
            "selected coral row has ❯, got {}",
            lines[coral_row]
        );
        assert!(
            !lines[indigo_row].contains('❯'),
            "unselected indigo row has no ❯, got {}",
            lines[indigo_row]
        );
        for (rect, index) in &hits.theme_rows {
            assert_eq!(hits.hit(rect.x, rect.y), Some(Hit::ThemeRow(*index)));
        }
    }

    #[test]
    fn theme_dialog_retains_controls_on_compact_screens() {
        let dialog = sample_theme_dialog();
        let (lines, hits) = render_theme_with_hits(Rect::new(0, 0, 20, 4), &dialog, None);
        assert!(lines.iter().any(|line| !line.trim().is_empty()));
        assert!(hits.traffic_lights[0].is_some());
    }

    #[test]
    fn theme_dialog_traffic_lights_are_clickable() {
        let dialog = sample_theme_dialog();
        let area = Rect::new(0, 0, 80, 24);
        let (lines, hits) = render_theme_with_hits(area, &dialog, None);
        let cases: [(usize, Hit); 3] = [
            (0, Hit::TrafficClose),
            (1, Hit::TrafficMinimize),
            (2, Hit::TrafficOpenBrowser),
        ];
        for (index, expected) in cases {
            let rect = hits.traffic_lights[index].expect("hit area");
            assert_eq!(hits.hit(rect.x, rect.y), Some(expected));
        }
        let red = hits.traffic_lights[0].expect("red");
        let row_chars = |line: &str| -> Vec<char> { line.chars().collect() };
        assert_eq!(row_chars(&lines[red.y as usize])[red.x as usize], '●');
        let (lines, _) = render_theme_with_hits(area, &dialog, Some((red.x, red.y)));
        assert_eq!(
            row_chars(&lines[red.y as usize])[red.x as usize],
            '✕',
            "red shows ✕ on hover"
        );
    }

    #[test]
    fn theme_dialog_minimize_hides_rows_fullscreen_grows() {
        let mut dialog = sample_theme_dialog();
        let area = Rect::new(0, 0, 80, 24);
        dialog.minimized = true;
        let (lines, hits) = render_theme_with_hits(area, &dialog, None);
        assert!(hits.theme_rows.is_empty(), "minimized has no option rows");
        assert!(hits.traffic_lights[0].is_some());
        assert!(
            lines.iter().any(|line| flatten(line).contains("主题配色")),
            "title bar remains"
        );
        assert!(
            !lines.iter().any(|line| flatten(line).contains("靛蓝")),
            "option names are hidden while minimized"
        );

        dialog.minimized = false;
        dialog.fullscreen = true;
        let (_, hits) = render_theme_with_hits(area, &dialog, None);
        assert_eq!(hits.theme_rows.len(), 6);
        let first = hits.theme_rows[0].0;
        // Fullscreen inner content starts near the terminal edge, not mid-screen.
        assert!(first.x <= 4, "fullscreen hugs the left, x={}", first.x);
    }
}
