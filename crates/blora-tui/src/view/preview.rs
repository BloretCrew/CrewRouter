// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Ignored test that dumps representative frames as JSON cell grids so the
//! visual design can be reviewed outside a terminal.
//!
//! Run with `BLORA_PREVIEW_DIR=/some/dir cargo test -p blora-tui preview -- --ignored`.

use super::*;
use ratatui::Terminal;
use ratatui::backend::TestBackend;
use std::fmt::Write as _;

fn projection() -> SessionProjection {
    use blora_events::{
        AssistantMessageCompleted, AssistantReasoning, EventEnvelope, KnownPayload, NewEvent,
        SessionCreated, ToolCompleted, ToolOutput, ToolRequested, UserInput,
    };
    let id = blora_types::SessionId::generate();
    let payloads = vec![
        KnownPayload::SessionCreated(SessionCreated {
            title: Some("重构终端界面".to_owned()),
            workspace_path: "/data/Blora-Agent".to_owned(),
            mode: Mode::Agent,
            parent_session_id: None,
        }),
        KnownPayload::UserInput(UserInput {
            text: "帮我看看 blora-tui 的主题是怎么加载的？".to_owned(),
            attachments: Vec::new(),
        }),
        KnownPayload::AssistantReasoning(AssistantReasoning {
            text: "先读 theme.rs".to_owned(),
        }),
        KnownPayload::ToolRequested(ToolRequested {
            tool: "read_file".to_owned(),
            arguments: serde_json::json!({"path": "crates/blora-tui/src/theme.rs"}),
            call_id: Some("c1".to_owned()),
        }),
        KnownPayload::ToolOutput(ToolOutput {
            text: "578 lines".to_owned(),
            call_id: Some("c1".to_owned()),
            ..ToolOutput::default()
        }),
        KnownPayload::ToolCompleted(ToolCompleted {
            tool: "read_file".to_owned(),
            ok: true,
            call_id: Some("c1".to_owned()),
        }),
        KnownPayload::AssistantMessageCompleted(AssistantMessageCompleted {
            text: "主题在 `theme.rs` 中定义：\n\n- `Palette` 列出六套预设\n- `Scheme` 控制明暗\n- `Theme::current()` 读取偏好并返回语义色\n\n需要我换成晶液风格吗？".to_owned(),
            attachments: Vec::new(),
        }),
        KnownPayload::UserInput(UserInput {
            text: "好的，顺便把对话框也做成玻璃窗口。".to_owned(),
            attachments: Vec::new(),
        }),
    ];
    let events: Vec<EventEnvelope> = payloads
        .into_iter()
        .enumerate()
        .map(|(i, payload)| {
            EventEnvelope::from_new(
                NewEvent::new(id.clone(), payload),
                i as u64 + 1,
                &blora_types::SystemClock,
            )
            .unwrap()
        })
        .collect();
    blora_session::rebuild(&events).unwrap()
}

fn sessions() -> Vec<SessionSummary> {
    [
        "重构终端界面",
        "修复 storage 锁",
        "SDK 发布流程",
        "调研晶液设计",
    ]
    .iter()
    .map(|title| SessionSummary {
        id: blora_types::SessionId::generate(),
        parent_session_id: None,
        title: Some((*title).to_owned()),
        workspace_path: "/data/Blora-Agent".to_owned(),
        mode: Mode::Agent,
        status: blora_types::SessionStatus::Active,
        updated_at: chrono::Utc::now(),
        last_sequence: 1,
        latest_run_status: None,
    })
    .collect()
}

fn base<'a>(
    projection: &'a SessionProjection,
    sessions: &'a [SessionSummary],
    sidebar: &'a SidebarState,
) -> FrameModel<'a> {
    FrameModel {
        suppress_cursor: false,
        dialog_stack: &[],
        workspace: Path::new("/data/Blora-Agent"),
        sessions,
        index: 0,
        sidebar,
        right_panel: None,
        mobile_drawer: MobileDrawer::None,
        drawer_progress: 0.0,
        projection: Some(projection),
        pending: &[],
        input: "",
        status: "ready",
        notice: None,
        paste_preview: None,
        passport_dialog: None,
        provider_dialog: None,
        add_provider_dialog: None,
        theme_dialog: None,
        connect_dialog: None,
        context_dialog: None,
        settings_dialog: None,
        harness_dialog: None,
        permission_dialog: None,
        tool_dialog: None,
        tool_detail_dialog: None,
        slash_hits: &[],
        slash_selected: 0,
        mentions: None,
        search: None,
        hide_tools: false,
        message_roles: true,
        scroll: 0,
        permission_mode: PermissionMode::Ask,
        model: "blora",
        provider: "blora",
        mode_menu: None,
        project_picker: None,
        folder_picker: None,
        question_dialog: None,
        session_picker: None,
        git_dialog: None,
        git_status: None,
        user_label: "林",
        running: false,
        tick: 0,
        pointer: None,
        text_selection: None,
    }
}

fn color(color: Option<Color>, fallback: &str) -> String {
    match color {
        Some(Color::Rgb(r, g, b)) => format!("#{r:02x}{g:02x}{b:02x}"),
        Some(Color::Reset) | None => fallback.to_owned(),
        Some(other) => format!("{other:?}"),
    }
}

fn dump(name: &str, terminal: &Terminal<TestBackend>, dir: &str, theme: &Theme) {
    let buffer = terminal.backend().buffer();
    let area = buffer.area;
    let fg_default = color(Some(theme.text), "#ffffff");
    let bg_default = color(Some(theme.bg), "#000000");
    let mut out = format!("{{\"w\":{},\"h\":{},\"cells\":[", area.width, area.height);
    for y in 0..area.height {
        if y > 0 {
            out.push(',');
        }
        out.push('[');
        for x in 0..area.width {
            if x > 0 {
                out.push(',');
            }
            let cell = &buffer[(x, y)];
            let bold = cell.modifier.contains(Modifier::BOLD);
            let dim = cell.modifier.contains(Modifier::DIM);
            let _ = write!(
                out,
                "[{},\"{}\",\"{}\",{}]",
                serde_json::to_string(cell.symbol()).unwrap(),
                color(Some(cell.fg), &fg_default),
                color(Some(cell.bg), &bg_default),
                u8::from(bold) | (u8::from(dim) << 1)
            );
        }
        out.push(']');
    }
    out.push_str("]}");
    std::fs::write(format!("{dir}/{name}.json"), out).unwrap();
}

fn render(model: &FrameModel<'_>, width: u16, height: u16) -> Terminal<TestBackend> {
    let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
    terminal
        .draw(|frame| {
            draw(frame, model, &mut TranscriptCache::default());
        })
        .unwrap();
    terminal
}

#[test]
#[ignore = "writes preview frames for manual design review"]
fn preview_frames() {
    let Ok(dir) = std::env::var("BLORA_PREVIEW_DIR") else {
        return;
    };
    std::fs::create_dir_all(&dir).unwrap();
    let projection = projection();
    let sessions = sessions();
    let sidebar = SidebarState::default();
    for (scheme, dark) in [("dark", true), ("light", false)] {
        crate::theme::set_pref(crate::theme::ThemePref {
            palette: crate::theme::palette(),
            scheme: if dark {
                crate::theme::Scheme::Dark
            } else {
                crate::theme::Scheme::Light
            },
        });
        let theme = Theme::current();
        let mut model = base(&projection, &sessions, &sidebar);
        model.input = "继续";
        dump(
            &format!("main-{scheme}"),
            &render(&model, 140, 40),
            &dir,
            &theme,
        );

        let permission = PermissionDialog::new(PermissionMode::Ask);
        let stack = [DialogId::Permission];
        let mut model = base(&projection, &sessions, &sidebar);
        model.permission_dialog = Some(&permission);
        model.dialog_stack = &stack;
        model.pointer = Some((0, 0));
        dump(
            &format!("permission-{scheme}"),
            &render(&model, 140, 40),
            &dir,
            &theme,
        );

        let theme_dialog = ThemeDialog {
            options: crate::theme::Palette::ALL
                .iter()
                .map(|palette| ThemeOption {
                    id: palette.as_str().to_owned(),
                    display: palette.name_zh().to_owned(),
                    hint: palette.about_zh().to_owned(),
                    swatches: palette.swatches().to_vec(),
                })
                .collect(),
            selected: 0,
            scheme: crate::theme::Scheme::Dark,
            original: crate::theme::ThemePref {
                palette: crate::theme::palette(),
                scheme: crate::theme::scheme(),
            },
            fullscreen: false,
            minimized: false,
        };
        let stack = [DialogId::Theme];
        let mut model = base(&projection, &sessions, &sidebar);
        model.theme_dialog = Some(&theme_dialog);
        model.dialog_stack = &stack;
        dump(
            &format!("theme-{scheme}"),
            &render(&model, 140, 40),
            &dir,
            &theme,
        );

        let mut model = base(&projection, &sessions, &sidebar);
        model.input = "/";
        dump(
            &format!("compact-{scheme}"),
            &render(&model, 110, 30),
            &dir,
            &theme,
        );
        let model = base(&projection, &sessions, &sidebar);
        dump(
            &format!("small-{scheme}"),
            &render(&model, 80, 24),
            &dir,
            &theme,
        );

        let mut model = base(&projection, &sessions, &sidebar);
        model.projection = None;
        dump(
            &format!("welcome-{scheme}"),
            &render(&model, 140, 40),
            &dir,
            &theme,
        );
    }
}
