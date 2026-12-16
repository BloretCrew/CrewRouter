// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Animated modal rendering and cached layer composition.

use super::{
    DialogId, FrameModel, HitMap, Theme, TranscriptCache, blend_region, composite_fade,
    copy_region, dim_region, draw, ease_backdrop_weight, paint_drop_shadow, render_layer,
    retheme_layer, snapshot_region,
};
use ratatui::Frame;
use ratatui::layout::Rect;
use ratatui::widgets::{Block, Paragraph};

pub fn draw_animated(
    frame: &mut Frame<'_>,
    model: Option<&FrameModel<'_>>,
    transcript_cache: &mut TranscriptCache,
    visuals: &mut crate::dialogs::DialogVisuals,
    now: std::time::Instant,
    mut guide: Option<&mut crate::onboarding::Onboarding>,
    username: &str,
    logged_in: bool,
) -> HitMap {
    let theme = Theme::current();
    let area = frame.area();
    let mut hits = if let Some(model) = model {
        let mut base = model.clone();
        base.dialog_stack = &[];
        base.suppress_cursor |= !visuals.layers.is_empty();
        draw(frame, &base, transcript_cache)
    } else {
        frame.render_widget(Block::default().style(theme.base()), area);
        frame.render_widget(
            Paragraph::new("终端较小，请扩大窗口；/onboarding 打开引导"),
            area,
        );
        HitMap::default()
    };
    let base_hits = hits.clone();
    let top_is_settings = model
        .as_ref()
        .is_some_and(|model| model.dialog_stack.last().copied() == Some(DialogId::Settings));
    let count = visuals.layers.len();
    if model.as_ref().is_some_and(|model| model.suppress_cursor) && count == 0 {
        frame.set_cursor_position((area.x, area.y));
    }
    // Settings lives in the main conversation area, so it has no visual layer.
    let render_indices: Vec<usize> = (0..count)
        .filter(|&index| visuals.layers[index].id != DialogId::Settings)
        .collect();
    let depth: f64 = render_indices
        .iter()
        .map(|&index| ease_backdrop_weight(visuals.layers[index].weight(now)))
        .sum();
    dim_region(frame.buffer_mut(), area, depth, &theme);
    for (rank, &index) in render_indices.iter().enumerate() {
        let above: f64 = render_indices[rank + 1..]
            .iter()
            .map(|&next| visuals.layers[next].weight(now))
            .sum();
        let settings_above = visuals.layers[index + 1..]
            .iter()
            .any(|layer| layer.id == DialogId::Settings);
        let visual = &mut visuals.layers[index];
        let mut layer_hits = HitMap {
            modal: true,
            ..HitMap::default()
        };
        if visual.live() {
            // Live layers are drawn straight into the frame before being
            // composited from their snapshot. Restore the pre-draw frame so the
            // unshifted copy does not linger under the animated one.
            let backup = frame.buffer_mut().clone();
            let rect = if visual.id == DialogId::Onboarding {
                guide.as_deref_mut().map(|guide| {
                    guide.draw(frame, username, logged_in);
                    guide.render_area(area)
                })
            } else if let Some(model) = model {
                let mut layer_model = model.clone();
                if index + 1 != count || settings_above {
                    layer_model.pointer = None;
                }
                layer_hits = render_layer(frame, area, &layer_model, visual.id, &theme);
                layer_hits.modal_area
            } else {
                None
            };
            visual.layer = rect.map(|rect| snapshot_region(frame.buffer_mut(), rect));
            visual.theme = Some(theme);
            if rect.is_some() {
                copy_region(&backup, frame.buffer_mut());
            }
        }
        if let Some(raw) = &visual.layer {
            let mut layer = raw.clone();
            if let Some(old) = visual.theme {
                retheme_layer(&mut layer, old, theme);
            }
            let rect: Rect = layer.area;
            let weight = visual.weight(now).clamp(0.0, 1.0);
            paint_drop_shadow(frame.buffer_mut(), rect, weight, &theme);
            let stack_retain = 0.72_f64.powf(above.max(0.0)).max(0.35);
            if stack_retain < 0.999 {
                blend_region(&mut layer, rect, stack_retain, &theme);
            }
            composite_fade(&layer, frame.buffer_mut(), weight, &theme);
        }
        hits = layer_hits;
    }
    if top_is_settings {
        hits = base_hits;
    }
    hits
}
