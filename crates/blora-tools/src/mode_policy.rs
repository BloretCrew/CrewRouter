// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_types::Mode;

pub(super) fn offered_in(mode: Mode, name: &str) -> bool {
    match mode {
        Mode::Imagine => matches!(
            name,
            "generate_image" | "edit_image" | "generate_video" | "text_to_speech"
        ),
        Mode::Code => !matches!(
            name,
            "generate_image"
                | "schedule_task"
                | "schedule"
                | "skill_manage"
                | "session_search"
                | "goal"
                | "team"
                | "team_task"
                | "browser"
                | "computer"
                | "workflow"
                | "edit_image"
                | "generate_video"
                | "text_to_speech"
        ),
        Mode::Work => !matches!(
            name,
            "generate_image"
                | "skill_manage"
                | "session_search"
                | "notebook_edit"
                | "lsp"
                | "execute_code"
                | "computer"
                | "subagent"
        ),
        Mode::Agent => name != "generate_image",
    }
}
