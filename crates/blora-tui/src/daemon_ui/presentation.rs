// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

pub(super) struct PageState {
    pub mode_picker: bool,
    pub usage_view: bool,
    pub file_document: bool,
    pub git_sync_mode: u8,
    pub git_commit_mode: u8,
    pub git_view: bool,
    pub file_browser: bool,
    pub session_attached: bool,
    pub search_mode: bool,
    pub selected_session_archived: bool,
}

pub(super) fn page_title(state: &PageState) -> &'static str {
    if state.mode_picker {
        "Session mode · ↑/↓ select · Enter apply · Esc cancel"
    } else if state.usage_view {
        "Usage activity · ←/→ page · r range · R refresh · ↑/↓ scroll · Esc back"
    } else if state.file_document {
        "Workspace editor · Ctrl+S save · Esc back · dirty edits are local until saved"
    } else if state.git_sync_mode == 2 {
        "Remote sync confirmation · y execute · n/Esc cancel"
    } else if state.git_sync_mode == 1 {
        "Choose remote sync · p pull · u push · Esc cancel"
    } else if state.git_commit_mode == 2 {
        "Commit confirmation · y commit · n/Esc cancel"
    } else if state.git_view {
        "Git workspace · c commit · s sync · y confirm · Esc back"
    } else if state.file_browser {
        "Workspace · ↑/↓ select · Enter open · r refresh · Esc back"
    } else if state.session_attached {
        "Session · M mode · f files · g Git · r run · u check request · ! acknowledge recovery review · R refresh · a approve · i answer · s steer · h history · q exit"
    } else if state.search_mode {
        "Search sessions · Enter search · n next page · Esc cancel"
    } else if state.selected_session_archived {
        "Blora daemon viewer · ↑/↓ select · Enter attach · f fork · u resume · / search · n next · c new · R refresh · q quit"
    } else {
        "Blora daemon viewer · ↑/↓ select · Enter attach · f fork · / search · n next · c new · R refresh · q quit"
    }
}

pub(super) struct InputState {
    pub usage_page: Option<usize>,
    pub usage_range: usize,
    pub search_mode: bool,
    pub input_mode: bool,
    pub git_commit_mode: u8,
    pub creating_session: bool,
    pub checking_request: bool,
    pub pending_answer: bool,
    pub steer_mode: bool,
}

pub(super) fn input_text(state: &InputState, query: &str, prompt: &str, message: &str) -> String {
    if let Some(page) = state.usage_page {
        format!(
            "{} · {}",
            if page == 0 { "总览" } else { "模型" },
            ["全量", "近 30 天", "近 7 天"][state.usage_range % 3]
        )
    } else if state.search_mode {
        format!("Search: {query}")
    } else if state.input_mode {
        let action = if state.git_commit_mode == 1 {
            "Git 提交说明（输入后还需 y 二次确认）"
        } else if state.creating_session {
            "新会话标题（可留空）"
        } else if state.checking_request {
            "检查 run request ID（只读）"
        } else if state.pending_answer {
            "回答"
        } else if state.steer_mode {
            "追加指导"
        } else {
            "Run prompt"
        };
        format!("{action}: {prompt}  (Enter 提交，Esc 取消)")
    } else {
        message.to_owned()
    }
}

pub(super) fn input_title(usage_view: bool, search_mode: bool, input_mode: bool) -> &'static str {
    if usage_view {
        "Usage activity"
    } else if search_mode {
        "Session Search"
    } else if input_mode {
        "Daemon 操作"
    } else {
        "Status"
    }
}

pub(super) fn run_request_notice(status: &crate::daemon_client::RunRequestStatus) -> String {
    if status.status == "interrupted" {
        let base = format!(
            "request {}: interrupted (RunId: {}). 结果及副作用未知；",
            status.request_id,
            status.run_id.as_deref().unwrap_or("unknown")
        );
        if let Some(guidance) = &status.recovery_guidance {
            let checks = guidance.checks.join("; ");
            let tools = guidance
                .recorded_tools
                .iter()
                .map(|tool| {
                    format!(
                        "#{} {} {} — {}",
                        tool.sequence,
                        tool.tool.as_deref().unwrap_or("unknown tool"),
                        tool.event,
                        tool.verification_focus
                    )
                })
                .collect::<Vec<_>>();
            format!(
                "{base} outcome={}, automatic_replay={}. 检查：{}。{}。记录的工具事件（不证明副作用）：{}。不要重试旧 ID，也不要宣称 exactly-once。",
                guidance.outcome,
                guidance.automatic_replay,
                checks,
                guidance.next_step,
                if tools.is_empty() {
                    "无/RunId未知".to_owned()
                } else {
                    tools.join("; ")
                }
            )
        } else {
            format!(
                "{base}先检查 canonical history/tool details，再核对工作区与外部系统；只有用户决定继续后才用新 request ID 提交。不要重试旧 ID，也不要宣称 exactly-once。"
            )
        }
    } else {
        format!(
            "request {}: {} (RunId: {}).",
            status.request_id,
            status.status,
            status.run_id.as_deref().unwrap_or("unknown")
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page_state() -> PageState {
        PageState {
            mode_picker: false,
            usage_view: false,
            file_document: false,
            git_sync_mode: 0,
            git_commit_mode: 0,
            git_view: false,
            file_browser: false,
            session_attached: false,
            search_mode: false,
            selected_session_archived: false,
        }
    }

    #[test]
    fn page_title_keeps_overlay_precedence_and_session_context() {
        let mut state = page_state();
        state.mode_picker = true;
        state.usage_view = true;
        assert!(page_title(&state).starts_with("Session mode"));

        state.mode_picker = false;
        state.session_attached = true;
        assert!(page_title(&state).starts_with("Usage activity"));
        state.usage_view = false;
        assert!(page_title(&state).starts_with("Session ·"));
        state.session_attached = false;
        state.selected_session_archived = true;
        assert!(page_title(&state).contains("u resume"));
    }

    #[test]
    fn input_text_preserves_page_and_prompt_precedence() {
        let state = InputState {
            usage_page: Some(2),
            usage_range: 1,
            search_mode: true,
            input_mode: true,
            git_commit_mode: 1,
            creating_session: true,
            checking_request: false,
            pending_answer: false,
            steer_mode: false,
        };
        assert_eq!(
            input_text(&state, "needle", "body", "status"),
            "模型 · 近 30 天"
        );

        let state = InputState {
            usage_page: None,
            search_mode: false,
            ..state
        };
        assert_eq!(
            input_text(&state, "needle", "body", "status"),
            "Git 提交说明（输入后还需 y 二次确认）: body  (Enter 提交，Esc 取消)"
        );
    }
}
