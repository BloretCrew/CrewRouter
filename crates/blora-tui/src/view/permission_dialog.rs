// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Permission dialog state transitions and user-facing mode descriptions.

use crate::i18n;
use blora_policy::PermissionMode;

#[derive(Clone, Debug)]
pub struct PermissionDialog {
    pub selected: usize,
    pub fullscreen: bool,
    pub minimized: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum PermissionAction {
    None,
    Close,
    Apply(PermissionMode),
}

impl PermissionDialog {
    pub fn hover(&mut self, index: usize) {
        if !self.minimized && index < PermissionMode::ALL.len() {
            self.selected = index;
        }
    }

    pub fn select(&mut self, index: usize) -> PermissionAction {
        if index >= PermissionMode::ALL.len() {
            return PermissionAction::None;
        }
        self.selected = index;
        PermissionAction::Apply(PermissionMode::ALL[index])
    }

    pub fn new(current: PermissionMode) -> Self {
        Self {
            selected: PermissionMode::ALL
                .iter()
                .position(|mode| *mode == current)
                .unwrap_or(0),
            fullscreen: false,
            minimized: false,
        }
    }

    pub fn key(&mut self, key: crossterm::event::KeyCode) -> PermissionAction {
        use crossterm::event::KeyCode;
        if key == KeyCode::Esc {
            return PermissionAction::Close;
        }
        if self.minimized {
            if key == KeyCode::Enter {
                self.minimized = false;
            }
            return PermissionAction::None;
        }
        match key {
            KeyCode::Up => self.selected = self.selected.saturating_sub(1),
            KeyCode::Down => self.selected = (self.selected + 1).min(PermissionMode::ALL.len() - 1),
            KeyCode::Enter => return self.select(self.selected),
            _ => {}
        }
        PermissionAction::None
    }
}

pub(crate) fn permission_description(mode: PermissionMode) -> String {
    let (key, fallback) = match mode {
        PermissionMode::Plan => (
            "permission.plan.description",
            "只读探索；仅可写 .blora/plan.md，禁止修改命令",
        ),
        PermissionMode::Ask => (
            "permission.default.description",
            "文件写入与修改命令均需确认",
        ),
        PermissionMode::AutoEdit => (
            "permission.accept_edits.description",
            "工作区文件编辑免确认；修改命令仍需确认",
        ),
        PermissionMode::Auto => (
            "permission.auto.description",
            "符合条件的本地测试/构建由独立审核器判断；不确定或审核器不可用时转人工",
        ),
        PermissionMode::Yolo => (
            "permission.bypass.description",
            "跳过工具审批；硬性拒绝、网络开关与沙盒限制仍生效",
        ),
    };
    i18n::tr(key, fallback)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_keyboard_confirm_cancel_and_minimize() {
        use crossterm::event::KeyCode;
        for (index, mode) in PermissionMode::ALL.iter().enumerate() {
            let mut dialog = PermissionDialog::new(*mode);
            assert_eq!(dialog.selected, index);
            assert_eq!(dialog.key(KeyCode::Enter), PermissionAction::Apply(*mode));
            assert_eq!(dialog.key(KeyCode::Esc), PermissionAction::Close);
            dialog.minimized = true;
            assert_eq!(dialog.key(KeyCode::Down), PermissionAction::None);
            assert_eq!(dialog.selected, index);
            assert_eq!(dialog.key(KeyCode::Enter), PermissionAction::None);
            assert!(!dialog.minimized);
        }
        let mut dialog = PermissionDialog::new(PermissionMode::Ask);
        dialog.key(KeyCode::Up);
        assert_eq!(
            dialog.selected,
            PermissionMode::ALL
                .iter()
                .position(|mode| *mode == PermissionMode::AutoEdit)
                .unwrap()
        );
        for _ in 0..10 {
            dialog.key(KeyCode::Down);
        }
        assert_eq!(dialog.selected, PermissionMode::ALL.len() - 1);
    }

    #[test]
    fn bypass_mode_applies_without_a_second_confirmation() {
        let mut dialog = PermissionDialog::new(PermissionMode::Ask);
        let bypass_index = PermissionDialog::new(PermissionMode::Yolo).selected;
        assert_eq!(
            dialog.select(bypass_index),
            PermissionAction::Apply(PermissionMode::Yolo)
        );
        assert_eq!(
            dialog.key(crossterm::event::KeyCode::Char('y')),
            PermissionAction::None
        );
    }

    #[test]
    fn mouse_selection_applies_auto_plan_and_bypass_directly() {
        let mut dialog = PermissionDialog::new(PermissionMode::Ask);
        for mode in [
            PermissionMode::Auto,
            PermissionMode::Plan,
            PermissionMode::Yolo,
        ] {
            let index = PermissionDialog::new(mode).selected;
            assert_eq!(dialog.select(index), PermissionAction::Apply(mode));
        }
    }

    #[test]
    fn hover_selection_respects_minimize_and_bounds() {
        let mut dialog = PermissionDialog::new(PermissionMode::Ask);
        dialog.hover(0);
        assert_eq!(dialog.selected, 0);
        dialog.minimized = true;
        dialog.hover(1);
        assert_eq!(dialog.selected, 0);
        dialog.minimized = false;
        dialog.hover(1);
        assert_eq!(dialog.selected, 1);
        dialog.hover(PermissionMode::ALL.len());
        assert_eq!(dialog.selected, 1);
    }
}
