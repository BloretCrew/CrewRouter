// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Theme dialog state, previews, and terminal palette application.

use crate::theme;
use crate::view;
use crossterm::event::KeyCode;
use std::io::{self, Write};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum InputAction {
    MoveScheme(bool),
    MovePalette(bool),
    SchemeTab(usize),
    PreviewPalette(usize),
    CommitPalette(Option<usize>),
    Cancel,
}

impl InputAction {
    pub(super) fn key(key: KeyCode) -> Option<Self> {
        Some(match key {
            KeyCode::Left | KeyCode::Right => Self::MoveScheme(key == KeyCode::Right),
            KeyCode::Up | KeyCode::Down => Self::MovePalette(key == KeyCode::Down),
            KeyCode::Enter => Self::CommitPalette(None),
            KeyCode::Esc => Self::Cancel,
            _ => return None,
        })
    }

    pub(super) fn hit(hit: Option<&view::Hit>, click: bool) -> Option<Self> {
        Some(match hit? {
            view::Hit::ThemeTab(index) => Self::SchemeTab(*index),
            view::Hit::ThemeRow(index) if click => Self::CommitPalette(Some(*index)),
            view::Hit::ThemeRow(index) => Self::PreviewPalette(*index),
            _ => return None,
        })
    }

    pub(super) fn apply(self, slot: &mut Option<view::ThemeDialog>, status: &mut String) {
        match self {
            Self::CommitPalette(index) => {
                if let Some(mut dialog) = slot.take() {
                    if let Some(index) = index {
                        dialog.selected = index;
                    }
                    *status = commit_theme_dialog(&dialog);
                }
            }
            Self::Cancel => {
                if let Some(dialog) = slot.take() {
                    cancel_theme_dialog(&dialog);
                    *status = "theme picker cancelled".to_owned();
                }
            }
            preview => {
                if let Some(dialog) = slot.as_mut() {
                    match preview {
                        Self::MoveScheme(right) => dialog.move_scheme(right),
                        Self::MovePalette(down) => dialog.move_selection(down),
                        Self::SchemeTab(index) => dialog.select_scheme_tab(index),
                        Self::PreviewPalette(index) => dialog.select_palette(index),
                        Self::CommitPalette(_) | Self::Cancel => unreachable!(),
                    }
                    preview_theme_dialog(dialog);
                }
            }
        }
    }
}

pub(super) fn dispatch_key(
    top: Option<crate::dialogs::DialogId>,
    key: KeyCode,
    slot: &mut Option<view::ThemeDialog>,
    status: &mut String,
) -> bool {
    if top != Some(crate::dialogs::DialogId::Theme) || slot.is_none() {
        return false;
    }
    if let Some(action) = InputAction::key(key) {
        action.apply(slot, status);
    }
    true
}

pub(super) fn dispatch_pointer(
    top: Option<crate::dialogs::DialogId>,
    hit: Option<&view::Hit>,
    click: bool,
    slot: &mut Option<view::ThemeDialog>,
    status: &mut String,
) -> bool {
    if top != Some(crate::dialogs::DialogId::Theme) || slot.is_none() {
        return false;
    }
    if let Some(action) = InputAction::hit(hit, click) {
        action.apply(slot, status);
    }
    true
}

pub(super) fn open_theme_dialog() -> view::ThemeDialog {
    let current_palette = theme::palette();
    let current_scheme = match theme::scheme() {
        theme::Scheme::Plain => theme::Scheme::Auto,
        other => other,
    };
    let original = theme::ThemePref {
        palette: current_palette,
        scheme: theme::scheme(),
    };
    let options = theme::Palette::ALL
        .into_iter()
        .map(|palette| {
            let hint = if palette == current_palette {
                format!("当前 · {}", palette.about_zh())
            } else {
                palette.about_zh().to_owned()
            };
            view::ThemeOption {
                id: palette.as_str().to_owned(),
                display: palette.name_zh().to_owned(),
                hint,
                swatches: palette.swatches().to_vec(),
            }
        })
        .collect::<Vec<_>>();
    let selected = options
        .iter()
        .position(|option| option.id == current_palette.as_str())
        .unwrap_or(0);
    view::ThemeDialog {
        options,
        selected,
        scheme: current_scheme,
        original,
        fullscreen: false,
        minimized: false,
    }
}

fn preview_theme_dialog(dialog: &view::ThemeDialog) {
    let palette = dialog
        .options
        .get(dialog.selected)
        .and_then(|option| theme::Palette::parse(&option.id))
        .unwrap_or(theme::Palette::Mineral);
    theme::set_pref(theme::ThemePref {
        palette,
        scheme: dialog.scheme,
    });
    write_cursor();
}

fn commit_theme_dialog(dialog: &view::ThemeDialog) -> String {
    preview_theme_dialog(dialog);
    apply_theme_pref(theme::ThemePref {
        palette: dialog
            .options
            .get(dialog.selected)
            .and_then(|option| theme::Palette::parse(&option.id))
            .unwrap_or(theme::Palette::Mineral),
        scheme: dialog.scheme,
    })
}

pub(super) fn cancel_theme_dialog(dialog: &view::ThemeDialog) {
    theme::set_pref(dialog.original);
    write_cursor();
}

pub(super) fn apply_theme_pref(pref: theme::ThemePref) -> String {
    theme::set_pref(pref);
    write_cursor();
    let resolved = if theme::Theme::current().is_dark() {
        "dark"
    } else if theme::scheme() == theme::Scheme::Plain {
        "plain"
    } else {
        "light"
    };
    format!(
        "theme={} scheme={} (resolved {resolved})",
        pref.palette.as_str(),
        pref.scheme.as_str()
    )
}

pub(super) fn write_cursor() {
    let _ = write!(io::stdout(), "{}", theme::Theme::current().terminal_osc());
    let _ = io::stdout().flush();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn palette_hover_only_previews_while_click_or_enter_commits() {
        let row = view::Hit::ThemeRow(2);
        assert_eq!(
            InputAction::hit(Some(&row), false),
            Some(InputAction::PreviewPalette(2))
        );
        assert_eq!(
            InputAction::hit(Some(&row), true),
            Some(InputAction::CommitPalette(Some(2)))
        );
        assert_eq!(
            InputAction::key(KeyCode::Enter),
            Some(InputAction::CommitPalette(None))
        );
        assert_eq!(InputAction::key(KeyCode::Esc), Some(InputAction::Cancel));
        assert_eq!(InputAction::key(KeyCode::Tab), None);
    }

    #[test]
    fn pointer_and_key_dispatch_require_the_top_theme_dialog() {
        let mut dialog = Some(open_theme_dialog());
        let mut status = "stable".to_owned();
        let selected = dialog.as_ref().unwrap().selected;
        assert!(!dispatch_pointer(
            Some(crate::dialogs::DialogId::Git),
            Some(&view::Hit::ThemeRow(2)),
            false,
            &mut dialog,
            &mut status,
        ));
        assert_eq!(dialog.as_ref().unwrap().selected, selected);
        assert!(dispatch_pointer(
            Some(crate::dialogs::DialogId::Theme),
            Some(&view::Hit::ThemeRow(2)),
            false,
            &mut dialog,
            &mut status,
        ));
        assert_eq!(dialog.as_ref().unwrap().selected, 2);
        assert!(dispatch_pointer(
            Some(crate::dialogs::DialogId::Theme),
            Some(&view::Hit::ThemeRow(1)),
            true,
            &mut dialog,
            &mut status,
        ));
        assert!(dialog.is_none());

        let mut dialog = Some(open_theme_dialog());
        assert!(dispatch_key(
            Some(crate::dialogs::DialogId::Theme),
            KeyCode::Esc,
            &mut dialog,
            &mut status,
        ));
        assert!(dialog.is_none());
    }
}
