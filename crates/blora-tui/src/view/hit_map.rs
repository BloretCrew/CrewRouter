// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Hit testing for rendered TUI controls and overlays.

use super::*;

#[derive(Clone, Debug, Default)]
pub struct HitMap {
    pub sidebar: Option<Rect>,
    pub sidebar_divider: Option<Rect>,
    pub mobile_drawer_active: bool,
    pub mobile_left_toggle: Option<Rect>,
    pub mobile_right_toggle: Option<Rect>,
    pub mobile_drawer_dismiss: Option<Rect>,
    pub mobile_drawer_close: Option<Rect>,
    pub mobile_drawer_actions: Vec<(Rect, crate::right_panel::Action)>,
    pub mobile_left_rows: Vec<(Rect, Hit)>,
    pub sidebar_projects: Option<Rect>,
    pub sidebar_sessions: Option<Rect>,
    pub sidebar_project_max: usize,
    pub sidebar_session_max: usize,
    pub sidebar_rows: Vec<(Rect, Hit)>,
    pub modal: bool,
    pub modal_area: Option<Rect>,
    pub transcript: Rect,
    pub side_tool_summary_rows: Vec<(Rect, blora_types::SessionId, Vec<usize>)>,
    pub tool_summary_rows: Vec<(Rect, Vec<usize>)>,
    pub composer: Rect,
    pub overlay: Option<Rect>,
    pub notice: bool,
    pub slash_open: bool,
    pub slash_rows: Vec<(Rect, usize)>,
    pub allow: Option<Rect>,
    pub deny: Option<Rect>,
    pub prev_session: Option<Rect>,
    pub next_session: Option<Rect>,
    pub project_picker: Option<Rect>,
    pub project_picker_rows: Vec<(Rect, usize)>,
    pub folder_picker_rows: Vec<(Rect, usize)>,
    pub folder_picker_open: Option<Rect>,
    pub question_tabs: Vec<(Rect, usize)>,
    pub question_options: Vec<(Rect, usize, usize)>,
    pub question_rows: Vec<(Rect, usize)>,
    pub session_picker: Option<Rect>,
    pub session_search: Option<Rect>,
    pub session_picker_rows: Vec<(Rect, usize)>,
    pub mode: Option<Rect>,
    pub mode_rows: Vec<(Rect, usize)>,
    pub cancel_run: Option<Rect>,
    pub toggle_approve: Option<Rect>,
    pub provider_target: Option<Rect>,
    pub context_usage: Option<Rect>,
    pub context_tabs: Vec<(Rect, usize)>,
    pub context_ranges: Vec<(Rect, usize)>,
    pub git_status: Option<Rect>,
    pub git_tabs: Vec<(Rect, usize)>,
    pub git_message: Option<Rect>,
    pub git_generate: Option<Rect>,
    pub git_primary: Option<Rect>,
    pub git_files: Vec<(Rect, usize)>,
    pub git_diff: Option<Rect>,
    pub git_rows: Vec<(Rect, usize)>,
    pub git_actions: Vec<(Rect, usize)>,
    pub hints: Vec<(Rect, HintAction)>,
    /// macOS-style traffic-light dots of the login dialog.
    pub traffic_lights: [Option<Rect>; 3],
    /// Provider rows of the provider-switch dialog.
    pub provider_rows: Vec<(Rect, usize)>,
    /// Model rows of the provider-switch dialog.
    pub provider_model_rows: Vec<(Rect, usize)>,
    pub crew_team_rows: Vec<(Rect, usize)>,
    pub crew_provider_rows: Vec<(Rect, usize)>,
    pub crew_model_rows: Vec<(Rect, usize)>,
    pub crew_back: Option<Rect>,
    pub provider_confirm: Option<Rect>,
    pub provider_cancel: Option<Rect>,
    pub tool_detail_rows: Vec<(Rect, usize)>,
    /// Catalog rows of the add-provider wizard.
    pub add_provider_rows: Vec<(Rect, usize)>,
    /// Format-cycle arrows of the add-provider review step.
    pub add_provider_formats: Vec<(Rect, i8)>,
    pub add_provider_actions: Vec<(Rect, AddProviderAction)>,
    pub connect_actions: Vec<(Rect, ConnectAction)>,
    pub exit_confirm_rows: Vec<(Rect, usize)>,
    /// Scheme rows of the theme picker.
    pub theme_rows: Vec<(Rect, usize)>,
    /// Auto / light / dark section tabs.
    pub theme_tabs: Vec<(Rect, usize)>,
    pub harness: Option<Rect>,
    pub harness_rows: Vec<(Rect, usize)>,
    pub permission_rows: Vec<(Rect, usize)>,
    pub settings_rows: Vec<(Rect, usize)>,
    pub settings_tabs: Vec<(Rect, usize)>,
}

impl HitMap {
    #[must_use]
    pub fn hit(&self, col: u16, row: u16) -> Option<Hit> {
        if self.modal && !self.modal_area.is_some_and(|rect| contains(rect, col, row)) {
            return None;
        }
        if self.mobile_drawer_active {
            if self
                .mobile_drawer_close
                .is_some_and(|rect| contains(rect, col, row))
            {
                return Some(Hit::MobileDrawerClose);
            }
            if self
                .mobile_drawer_dismiss
                .is_some_and(|rect| contains(rect, col, row))
            {
                return Some(Hit::MobileDrawerDismiss);
            }
            if let Some((_, hit)) = self
                .mobile_left_rows
                .iter()
                .find(|(rect, _)| contains(*rect, col, row))
            {
                return Some(hit.clone());
            }
            if let Some((_, action)) = self
                .mobile_drawer_actions
                .iter()
                .find(|(rect, _)| contains(*rect, col, row))
            {
                return Some(match action {
                    crate::right_panel::Action::Tab(tab) => Hit::MobilePanelTab(*tab),
                    crate::right_panel::Action::Close(tab) => Hit::MobilePanelClose(*tab),
                    crate::right_panel::Action::Collapse => Hit::MobileDrawerClose,
                    _ => Hit::MobilePanelAction,
                });
            }
            return None;
        }
        if self
            .mobile_left_toggle
            .is_some_and(|rect| contains(rect, col, row))
        {
            return Some(Hit::MobileLeftToggle);
        }
        if self
            .mobile_right_toggle
            .is_some_and(|rect| contains(rect, col, row))
        {
            return Some(Hit::MobileRightToggle);
        }
        for (rect, hit) in &self.sidebar_rows {
            if contains(*rect, col, row) {
                return Some(hit.clone());
            }
        }
        for (index, rect) in self.traffic_lights.iter().enumerate() {
            if let Some(rect) = rect
                && contains(*rect, col, row)
            {
                return Some(match index {
                    0 => Hit::TrafficClose,
                    1 => Hit::TrafficMinimize,
                    _ => Hit::TrafficOpenBrowser,
                });
            }
        }
        for (rect, idx) in &self.git_tabs {
            if contains(*rect, col, row) {
                return Some(Hit::GitTab(*idx));
            }
        }
        if self
            .git_message
            .is_some_and(|rect| contains(rect, col, row))
        {
            return Some(Hit::GitMessage);
        }
        if self
            .git_generate
            .is_some_and(|rect| contains(rect, col, row))
        {
            return Some(Hit::GitGenerate);
        }
        if self
            .git_primary
            .is_some_and(|rect| contains(rect, col, row))
        {
            return Some(Hit::GitPrimary);
        }
        for (rect, idx) in &self.git_files {
            if contains(*rect, col, row) {
                return Some(Hit::GitFile(*idx));
            }
        }
        for (rect, idx) in &self.git_rows {
            if contains(*rect, col, row) {
                return Some(Hit::GitRow(*idx));
            }
        }
        for (rect, idx) in &self.git_actions {
            if contains(*rect, col, row) {
                return Some(Hit::GitAction(*idx));
            }
        }
        if self.git_status.is_some_and(|rect| contains(rect, col, row)) {
            return Some(Hit::GitStatus);
        }
        for (rect, idx) in &self.tool_detail_rows {
            if contains(*rect, col, row) {
                return Some(Hit::ToolDetailRow(*idx));
            }
        }
        for (rect, owner, indices) in &self.side_tool_summary_rows {
            if contains(*rect, col, row) {
                return Some(Hit::SideToolSummary(owner.clone(), indices.clone()));
            }
        }
        for (rect, indices) in &self.tool_summary_rows {
            if contains(*rect, col, row) {
                return Some(Hit::ToolSummary(indices.clone()));
            }
        }
        for (rect, idx) in &self.slash_rows {
            if contains(*rect, col, row) {
                return Some(Hit::Slash(*idx));
            }
        }
        if self
            .provider_confirm
            .is_some_and(|rect| contains(rect, col, row))
        {
            return Some(Hit::ProviderConfirm);
        }
        if self
            .provider_cancel
            .is_some_and(|rect| contains(rect, col, row))
        {
            return Some(Hit::ProviderCancel);
        }
        if self.crew_back.is_some_and(|rect| contains(rect, col, row)) {
            return Some(Hit::CrewBack);
        }
        for (rect, idx) in &self.crew_model_rows {
            if contains(*rect, col, row) {
                return Some(Hit::ProviderModelRow(*idx));
            }
        }
        for (rect, idx) in &self.crew_provider_rows {
            if contains(*rect, col, row) {
                return Some(Hit::CrewProviderRow(*idx));
            }
        }
        for (rect, idx) in &self.crew_team_rows {
            if contains(*rect, col, row) {
                return Some(Hit::CrewTeamRow(*idx));
            }
        }
        for (rect, idx) in &self.provider_model_rows {
            if contains(*rect, col, row) {
                return Some(Hit::ProviderModelRow(*idx));
            }
        }
        for (rect, idx) in &self.provider_rows {
            if contains(*rect, col, row) {
                return Some(Hit::ProviderRow(*idx));
            }
        }
        for (rect, idx) in &self.exit_confirm_rows {
            if contains(*rect, col, row) {
                return Some(Hit::ExitConfirmRow(*idx));
            }
        }
        for (rect, action) in &self.add_provider_actions {
            if contains(*rect, col, row) {
                return Some(Hit::AddProviderAction(*action));
            }
        }
        for (rect, action) in &self.connect_actions {
            if contains(*rect, col, row) {
                return Some(Hit::ConnectAction(*action));
            }
        }
        for (rect, delta) in &self.add_provider_formats {
            if contains(*rect, col, row) {
                return Some(Hit::AddProviderFormat(*delta));
            }
        }
        for (rect, idx) in &self.add_provider_rows {
            if contains(*rect, col, row) {
                return Some(Hit::AddProviderRow(*idx));
            }
        }
        for (rect, idx) in &self.theme_tabs {
            if contains(*rect, col, row) {
                return Some(Hit::ThemeTab(*idx));
            }
        }
        for (rect, idx) in &self.settings_tabs {
            if contains(*rect, col, row) {
                return Some(Hit::SettingsTab(*idx));
            }
        }
        for (rect, idx) in &self.context_tabs {
            if contains(*rect, col, row) {
                return Some(Hit::ContextTab(*idx));
            }
        }
        for (rect, idx) in &self.context_ranges {
            if contains(*rect, col, row) {
                return Some(Hit::ContextRange(*idx));
            }
        }
        if self.harness.is_some_and(|rect| contains(rect, col, row)) {
            return Some(Hit::Harness);
        }
        for (rect, idx) in &self.harness_rows {
            if contains(*rect, col, row) {
                return Some(Hit::HarnessRow(*idx));
            }
        }
        for (rect, idx) in &self.permission_rows {
            if contains(*rect, col, row) {
                return Some(Hit::PermissionRow(*idx));
            }
        }
        for (rect, idx) in &self.settings_rows {
            if contains(*rect, col, row) {
                return Some(Hit::SettingsRow(*idx));
            }
        }
        for (rect, idx) in &self.theme_rows {
            if contains(*rect, col, row) {
                return Some(Hit::ThemeRow(*idx));
            }
        }
        for (rect, idx) in &self.mode_rows {
            if contains(*rect, col, row) {
                return Some(Hit::ModeRow(*idx));
            }
        }
        for (rect, idx) in &self.project_picker_rows {
            if contains(*rect, col, row) {
                return Some(Hit::ProjectPickerRow(*idx));
            }
        }
        for (rect, idx) in &self.question_tabs {
            if contains(*rect, col, row) {
                return Some(Hit::QuestionTab(*idx));
            }
        }
        for (rect, question, option) in &self.question_options {
            if contains(*rect, col, row) {
                return Some(Hit::QuestionOption(*question, *option));
            }
        }
        for (rect, idx) in &self.question_rows {
            if contains(*rect, col, row) {
                return Some(Hit::QuestionRow(*idx));
            }
        }
        for (rect, idx) in &self.folder_picker_rows {
            if contains(*rect, col, row) {
                return Some(Hit::FolderPickerRow(*idx));
            }
        }
        if self
            .folder_picker_open
            .is_some_and(|rect| contains(rect, col, row))
        {
            return Some(Hit::FolderPickerOpen);
        }
        if self
            .project_picker
            .is_some_and(|rect| contains(rect, col, row))
        {
            return Some(Hit::ProjectPicker);
        }
        if self
            .session_search
            .is_some_and(|rect| contains(rect, col, row))
        {
            return Some(Hit::SessionSearch);
        }
        for (rect, idx) in &self.session_picker_rows {
            if contains(*rect, col, row) {
                return Some(Hit::SessionPickerRow(*idx));
            }
        }
        if self
            .session_picker
            .is_some_and(|rect| contains(rect, col, row))
        {
            return Some(Hit::SessionPicker);
        }
        if self.mode.is_some_and(|rect| contains(rect, col, row)) {
            return Some(Hit::Mode);
        }
        if self.notice && self.overlay.is_some_and(|rect| contains(rect, col, row)) {
            return Some(Hit::Notice);
        }
        if self.allow.is_some_and(|rect| contains(rect, col, row)) {
            return Some(Hit::Allow);
        }
        if self.deny.is_some_and(|rect| contains(rect, col, row)) {
            return Some(Hit::Deny);
        }
        for (rect, action) in &self.hints {
            if contains(*rect, col, row) {
                return Some(Hit::Hint(*action));
            }
        }
        if self
            .toggle_approve
            .is_some_and(|rect| contains(rect, col, row))
        {
            return Some(Hit::ToggleApprove);
        }
        if self
            .provider_target
            .is_some_and(|rect| contains(rect, col, row))
        {
            return Some(Hit::ProviderTarget);
        }
        if self
            .context_usage
            .is_some_and(|rect| contains(rect, col, row))
        {
            return Some(Hit::ContextUsage);
        }
        if self.cancel_run.is_some_and(|rect| contains(rect, col, row)) {
            return Some(Hit::CancelRun);
        }
        if self
            .prev_session
            .is_some_and(|rect| contains(rect, col, row))
        {
            return Some(Hit::PrevSession);
        }
        if self
            .next_session
            .is_some_and(|rect| contains(rect, col, row))
        {
            return Some(Hit::NextSession);
        }
        if contains(self.composer, col, row) {
            return Some(Hit::Composer);
        }
        if contains(self.transcript, col, row) {
            return Some(Hit::Transcript);
        }
        None
    }

    #[must_use]
    pub fn over_slash(&self, col: u16, row: u16) -> bool {
        self.overlay
            .is_some_and(|rect| self.slash_open && contains(rect, col, row))
    }
}

pub(super) fn contains(rect: Rect, col: u16, row: u16) -> bool {
    col >= rect.x
        && col < rect.x.saturating_add(rect.width)
        && row >= rect.y
        && row < rect.y.saturating_add(rect.height)
}

#[cfg(test)]
mod tests {
    use super::{Hit, HitMap};
    use ratatui::layout::Rect;

    #[test]
    fn modal_bounds_gate_hits_and_composer_remains_hit_testable_inside() {
        let mut hits = HitMap {
            modal: true,
            modal_area: Some(Rect::new(2, 2, 6, 4)),
            composer: Rect::new(3, 4, 4, 1),
            ..HitMap::default()
        };
        assert_eq!(hits.hit(3, 4), Some(Hit::Composer));
        assert_eq!(hits.hit(1, 4), None);
        hits.modal = false;
        assert_eq!(hits.hit(1, 4), None);
    }

    #[test]
    fn mobile_drawer_hits_take_priority_over_underlying_controls() {
        let hits = HitMap {
            mobile_drawer_active: true,
            mobile_drawer_close: Some(Rect::new(0, 0, 2, 1)),
            composer: Rect::new(0, 0, 4, 1),
            ..HitMap::default()
        };
        assert_eq!(hits.hit(0, 0), Some(Hit::MobileDrawerClose));
        assert_eq!(hits.hit(3, 0), None);
    }

    #[test]
    fn slash_overlay_is_reported_only_when_open_and_inside() {
        let mut hits = HitMap {
            overlay: Some(Rect::new(4, 2, 8, 3)),
            slash_open: true,
            ..HitMap::default()
        };
        assert!(hits.over_slash(4, 2));
        assert!(!hits.over_slash(12, 2));
        hits.slash_open = false;
        assert!(!hits.over_slash(4, 2));
    }
}
