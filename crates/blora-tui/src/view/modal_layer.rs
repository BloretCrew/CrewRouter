// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Shared rendering contract for a single modal layer.

use super::{DialogId, FrameModel, HitMap, Theme, dialog_context, dialog_dispatch, ellipsize};
use crate::i18n;
use ratatui::Frame;
use ratatui::layout::Rect;
use ratatui::text::Line;
use ratatui::widgets::Paragraph;
use unicode_width::UnicodeWidthStr;

pub(crate) fn render_layer(
    frame: &mut Frame<'_>,
    area: Rect,
    model: &FrameModel<'_>,
    id: DialogId,
    theme: &Theme,
) -> HitMap {
    let mut owned_model = model.clone();
    let side = model.right_panel.and_then(|panel| panel.control_chat());
    dialog_context::inherit_control_session(&mut owned_model, id);
    let model = &owned_model;
    if let Some(hits) =
        dialog_dispatch::render_picker(frame, area, model, id, model.mode_menu, theme)
    {
        return hits;
    }
    let dialog_hits = dialog_dispatch::render_dialog(frame, area, model, id, theme);
    let mut hits = dialog_hits.unwrap_or_default();
    hits.modal = true;
    if matches!(
        id,
        DialogId::Provider | DialogId::Permission | DialogId::Context
    ) && let Some(rect) = hits.modal_area
    {
        let owner = side
            .map(|chat| format!("{} · {}", i18n::tr("right.chat", "侧聊"), chat.title()))
            .unwrap_or_else(|| i18n::tr("control.main", "主对话"));
        // The owner sits in the title bar, right-aligned like a window tab.
        let label = ellipsize(&owner, usize::from(rect.width.saturating_sub(6) / 3));
        let width = label.width() as u16;
        if width > 0 && rect.height > 2 {
            frame.render_widget(
                Paragraph::new(Line::from(label)).style(theme.mute()),
                Rect::new(rect.right().saturating_sub(width + 3), rect.y + 1, width, 1),
            );
        }
    }
    hits
}
