// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Overlay precedence and vertical space allocation for the main frame.

use super::{FrameModel, slash};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct OverlayVisibility {
    pub show_slash: bool,
    pub show_notice: bool,
    pub show_paste: bool,
}

impl OverlayVisibility {
    pub fn new(
        input: &str,
        mention_height: u16,
        notice: Option<&str>,
        paste: Option<&str>,
    ) -> Self {
        let show_slash = slash::is_open(input);
        Self {
            show_slash,
            show_notice: !show_slash && mention_height == 0 && notice.is_some(),
            show_paste: !show_slash && mention_height == 0 && paste.is_some(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct OverlayLayout {
    pub visibility: OverlayVisibility,
    pub mention_height: u16,
    pub extra_height: u16,
}

impl OverlayLayout {
    pub fn plan(model: &FrameModel<'_>, area_height: u16, terminal_width: u16) -> Self {
        let mention_height = model.mentions.map_or(0, |mentions| mentions.height());
        let visibility = OverlayVisibility::new(
            model.input,
            mention_height,
            model.notice,
            model.paste_preview,
        );
        let requested = if visibility.show_slash {
            u16::try_from(model.slash_hits.len().clamp(1, slash::MAX_VISIBLE)).unwrap_or(1)
        } else if mention_height > 0 {
            mention_height
        } else if visibility.show_notice {
            u16::try_from((model.notice.map(super::line_count).unwrap_or(1) + 1).clamp(2, 12))
                .unwrap_or(2)
        } else if visibility.show_paste {
            u16::try_from(
                model
                    .paste_preview
                    .map(super::line_count)
                    .unwrap_or(1)
                    .clamp(1, 6),
            )
            .unwrap_or(1)
        } else {
            0
        };
        let show_approval = !model.pending.is_empty();
        let compact = area_height < 14 || terminal_width < 60;
        let tiny = area_height < 11;
        let chrome_height = if tiny {
            2
        } else if compact {
            4
        } else {
            6
        };
        let keep_approval = show_approval && !tiny;
        let minimum =
            u16::from(visibility.show_slash || mention_height > 0 || visibility.show_notice);
        let extra_height = allocated_height(
            requested,
            minimum,
            area_height,
            chrome_height,
            keep_approval,
            compact,
            tiny,
            visibility.show_notice,
        );
        Self {
            visibility,
            mention_height,
            extra_height,
        }
    }
}

pub(super) fn allocated_height(
    requested: u16,
    minimum: u16,
    area_height: u16,
    chrome_height: u16,
    keep_approval: bool,
    compact: bool,
    tiny: bool,
    show_notice: bool,
) -> u16 {
    if tiny {
        if show_notice {
            requested.min(area_height.saturating_sub(5)).max(minimum)
        } else {
            minimum.min(1)
        }
    } else {
        requested
            .min(area_height.saturating_sub(
                chrome_height + u16::from(keep_approval) + if compact { 3 } else { 4 },
            ))
            .max(minimum)
    }
}

#[cfg(test)]
mod tests {
    use super::{OverlayLayout, allocated_height};
    use crate::view::{FrameModel, MobileDrawer, SidebarState};
    use std::path::Path;

    #[test]
    fn overlay_height_respects_tiny_notice_and_chrome_limits() {
        assert_eq!(allocated_height(8, 2, 10, 2, false, true, true, true), 5);
        assert_eq!(allocated_height(8, 1, 10, 2, false, true, true, false), 1);
        assert_eq!(allocated_height(8, 1, 20, 6, true, false, false, false), 8);
        assert_eq!(allocated_height(8, 1, 10, 6, true, false, false, false), 1);
    }

    #[test]
    fn overlay_plan_applies_precedence_and_bounds_notice_height() {
        let sessions = Vec::new();
        let sidebar = SidebarState::default();
        let model = FrameModel {
            suppress_cursor: false,
            dialog_stack: &[],
            workspace: Path::new("."),
            sessions: &sessions,
            index: 0,
            sidebar: &sidebar,
            right_panel: None,
            mobile_drawer: MobileDrawer::None,
            drawer_progress: 0.0,
            projection: None,
            pending: &[],
            input: "",
            status: "",
            notice: Some(
                "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\ntwelve\nthirteen",
            ),
            paste_preview: Some("paste"),
            passport_dialog: None,
            provider_dialog: None,
            add_provider_dialog: None,
            theme_dialog: None,
            connect_dialog: None,
            context_dialog: None,
            harness_dialog: None,
            permission_dialog: None,
            settings_dialog: None,
            tool_dialog: None,
            tool_detail_dialog: None,
            slash_hits: &[],
            slash_selected: 0,
            mentions: None,
            search: None,
            hide_tools: false,
            message_roles: true,
            scroll: 0,
            permission_mode: blora_policy::PermissionMode::Ask,
            model: "",
            provider: "",
            mode_menu: None,
            project_picker: None,
            folder_picker: None,
            question_dialog: None,
            session_picker: None,
            git_dialog: None,
            git_status: None,
            user_label: "",
            running: false,
            tick: 0,
            pointer: None,
            text_selection: None,
        };
        let plan = OverlayLayout::plan(&model, 24, 100);
        assert!(plan.visibility.show_notice);
        assert!(plan.visibility.show_paste);
        assert_eq!(plan.extra_height, 12);
    }
}
