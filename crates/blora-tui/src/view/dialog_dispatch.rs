// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Modal dialog routing to their dedicated renderers.

use super::{
    FrameModel, HitMap, ModeMenu, render_add_provider_dialog, render_connect_dialog,
    render_context_dialog, render_folder_picker, render_git_dialog, render_harness_dialog,
    render_passport_dialog, render_permission_dialog, render_project_picker,
    render_provider_dialog, render_question_dialog, render_session_picker, render_settings_dialog,
    render_theme_dialog, render_tool_detail_dialog, render_tool_dialog,
};
use crate::dialogs::DialogId;
use crate::question::QuestionForm;
use crate::theme::Theme;
use ratatui::{Frame, layout::Rect};

pub(super) fn render_dialog(
    frame: &mut Frame<'_>,
    area: Rect,
    model: &FrameModel<'_>,
    id: DialogId,
    theme: &Theme,
) -> Option<HitMap> {
    if id == DialogId::Git {
        return model.git_dialog.map(|dialog| {
            render_git_dialog(frame, area, dialog, model.pointer, theme, model.tick)
        });
    }
    if id == DialogId::ToolDetail {
        return model
            .tool_detail_dialog
            .map(|dialog| render_tool_detail_dialog(frame, area, dialog, model.pointer, theme));
    }
    if id == DialogId::Tool {
        return model
            .tool_dialog
            .map(|dialog| render_tool_dialog(frame, area, dialog, model.pointer, theme));
    }
    if id == DialogId::Passport {
        return model
            .passport_dialog
            .map(|dialog| render_passport_dialog(frame, area, dialog, model.pointer, theme));
    }
    if id == DialogId::AddProvider {
        return model.add_provider_dialog.map(|dialog| {
            render_add_provider_dialog(frame, area, dialog, model.pointer, theme, model.tick)
        });
    }
    if id == DialogId::Theme {
        return model
            .theme_dialog
            .map(|dialog| render_theme_dialog(frame, area, dialog, model.pointer, theme));
    }
    if id == DialogId::Connect {
        return model.connect_dialog.map(|dialog| {
            render_connect_dialog(frame, area, dialog, model.pointer, theme, model.tick)
        });
    }
    if id == DialogId::Provider {
        return model.provider_dialog.map(|dialog| {
            render_provider_dialog(frame, area, dialog, model.pointer, theme, model.tick)
        });
    }
    if id == DialogId::Context {
        return model.context_dialog.map(|dialog| {
            render_context_dialog(frame, area, model.projection, dialog, model.pointer, theme)
        });
    }
    if id == DialogId::Harness {
        return model
            .harness_dialog
            .map(|dialog| render_harness_dialog(frame, area, model, dialog, theme));
    }
    if id == DialogId::Permission {
        return model
            .permission_dialog
            .map(|dialog| render_permission_dialog(frame, area, model, dialog, theme));
    }
    if id == DialogId::Settings {
        return model
            .settings_dialog
            .map(|dialog| render_settings_dialog(frame, area, model, dialog, theme));
    }
    if id == DialogId::Question {
        return model.question_dialog.map(|dialog: &QuestionForm| {
            render_question_dialog(frame, area, dialog, model.pointer, theme)
        });
    }
    None
}

pub(super) fn render_picker(
    frame: &mut Frame<'_>,
    area: Rect,
    model: &FrameModel<'_>,
    id: DialogId,
    mode_menu: Option<&ModeMenu>,
    theme: &Theme,
) -> Option<HitMap> {
    let hits = match id {
        DialogId::Project => model.project_picker.map(|picker| {
            render_project_picker(frame, area, picker, model.sessions, model.pointer, theme)
        }),
        DialogId::Folder => model
            .folder_picker
            .map(|picker| render_folder_picker(frame, area, picker, model.pointer, theme)),
        DialogId::Session => model.session_picker.map(|picker| {
            render_session_picker(frame, area, picker, model.sessions, model.pointer, theme)
        }),
        DialogId::Mode => mode_menu.map(|menu| {
            super::mode_dialog::render_mode_dialog(frame, area, menu, model.pointer, theme)
        }),
        _ => None,
    }?;
    Some(HitMap {
        modal: true,
        ..hits
    })
}
