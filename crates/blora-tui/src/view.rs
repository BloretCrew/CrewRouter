// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Frame layout: open canvas, focused composer, dim chrome.

mod composer;
mod context_dialog;
pub(crate) use composer::visible_input;
pub(super) use composer::{
    context_usage_line, render_composer, render_hints, render_status, split_dialog_rows,
    split_n_rows,
};
pub use composer::{fmt_tokens, wrap_text};
mod add_provider_dialog;
mod animated;
mod dialog_context;
mod dialog_dispatch;
mod dialog_render;
mod dialog_state;
mod frame_layout;
mod frame_model;
mod frame_renderer;
mod geometry;
mod header;
mod layers;
mod layout_helpers;
pub(crate) mod liquid;
pub(crate) use liquid::workspace_area;
mod modal_layer;
mod modal_stack;
mod mode_dialog;
pub(super) use context_dialog::render_context_dialog;
pub(super) use geometry::dialog_outer;
use geometry::{ellipsize, inset, pad_right};
pub(super) use header::render_header;
#[cfg(test)]
use header::{git_header_rect, git_indicator_text, header_item};
#[cfg(test)]
use layers::dialog_backdrop_retain;
pub(super) use layers::{
    blend_region, composite_fade, copy_region, dim_region, ease_backdrop_weight, paint_drop_shadow,
    retheme_layer, snapshot_region,
};
use layout_helpers::{catalog_window_offset, paint_prompt_block};
pub use mode_dialog::{MODE_OPTIONS, ModeMenu, ModeOption};
mod overlay;
mod overlay_layout;
#[cfg(test)]
mod preview;
pub(crate) use overlay::render_notice;
use overlay::{render_approval, render_rule, render_scrollable_notice, render_slash};
mod permission_dialog;
mod provider_dialog;
pub(super) use permission_dialog::permission_description;
pub(crate) use permission_dialog::{PermissionAction, PermissionDialog};
mod question_dialog;
mod session_dialogs;
mod session_picker;
pub(super) use session_picker::{render_folder_picker, render_project_picker};
mod connect_dialog;
mod theme_dialog;
pub use session_dialogs::render_exit_confirm_dialog;
pub(super) use session_dialogs::{
    render_harness_dialog, render_permission_dialog, render_settings_dialog, render_settings_page,
};
mod sidebar;
pub(super) use session_picker::render_session_picker;
mod text_helpers;
mod tool_dialog;
mod transcript;
pub(crate) use crate::git_status::git_primary_action;
pub(crate) use crate::git_status::{GitChangedFile, GitPrimaryAction};
pub(super) use connect_dialog::render_connect_dialog;
pub use connect_dialog::{
    ConnectDialog, ConnectOutcome, ConnectOverviewActionId, ConnectSection, ConnectWizardStep,
};
pub(super) use dialog_render::{
    paint_dialog_frame, render_add_provider_dialog, render_git_dialog, render_passport_dialog,
    render_provider_dialog,
};
pub(super) use question_dialog::render_question_dialog;
pub(crate) use sidebar::fallback_title_from_text;
pub(super) use sidebar::{
    MobileDrawer, SidebarState, canvas_regions, is_empty_session, render_mobile_drawer,
    render_sidebar,
};
pub(super) use text_helpers::{display_model_name, mode_label, pretty_route_id};
pub(crate) use text_helpers::{line_count, sanitize_title};
pub(crate) use text_helpers::{spinner, title_label, window_title};
pub(super) use theme_dialog::{ThemeDialog, ThemeOption, render_theme_dialog};
pub(super) use tool_dialog::{render_tool_detail_dialog, render_tool_dialog};
#[cfg(test)]
use transcript::transcript_lines;
pub(crate) use transcript::{
    TranscriptCache, composer_placeholder, highlight_selection, is_error_summary,
    plain_transcript_lines, render_transcript, role_block_lines, spinner_line, toggle_reasoning,
    tool_summary_hit_rows, transcript_window, welcome_lines,
};
use transcript::{highlight_spans, workspace_status};

use std::path::Path;

use blora_policy::PermissionMode;
#[cfg(test)]
use blora_session::SessionProjection;
use blora_session::TranscriptItem;
use blora_storage::SessionSummary;
use blora_types::Mode;
use ratatui::Frame;
use ratatui::layout::{Constraint, Layout, Position, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, List, ListItem, ListState, Paragraph};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

use crate::dialogs::DialogId;
use crate::i18n;
use crate::selection::Selection;
use crate::slash::{self, SlashCommand};
use crate::theme::{self, Theme};

/// Work indicator: ping-pong through this star sequence.
const SPINNER: &[char] = &[
    '✦', '✧', '✩', '✪', '✫', '✬', '✭', '✮', '✯', '✰', '✴', '✵', '✶', '✷', '✸', '✹', '✺', '✻', '✼',
    '✽',
];

pub use dialog_state::{
    ContextAction, ContextDialog, FolderPicker, GitDialog, GitDialogEnterAction,
    GitDialogKeyAction, GitStatusInfo, HarnessDialog, PassportDialog, ProjectPicker,
    SettingsDialog, ToolCallDetail, ToolDetailDialog, ToolDialog,
};

pub use provider_dialog::{
    CrewNav, ModelOption, ProviderDialog, ProviderOption, ProviderPane, RoutingConfirmation,
};

pub use crate::session_picker::SessionPicker;
pub use frame_model::FrameModel;

mod hit_map;
pub use hit_map::HitMap;
use hit_map::contains;
mod hit;
pub use add_provider_dialog::{AddProviderDialog, AddProviderStep, CrewAuthMode};

pub fn draw(
    frame: &mut Frame<'_>,
    model: &FrameModel<'_>,
    transcript_cache: &mut TranscriptCache,
) -> HitMap {
    frame_renderer::draw(frame, model, transcript_cache)
}

pub use hit::{AddProviderAction, ConnectAction, HintAction, Hit};
pub(super) use modal_layer::render_layer;

/// Render each live window before caching only its uncomposited rectangle.
pub use animated::draw_animated;

#[cfg(test)]
mod tests {
    use super::dialog_render::{git_diff_style, git_feedback_lines, git_graph_lines};
    use super::*;
    use ratatui::Terminal;
    use ratatui::backend::TestBackend;

    #[test]
    fn welcome_adapts_to_small_and_large_canvases() {
        let theme = Theme::current();
        for width in [0, 18, 22, 36, 80, 120] {
            for height in [0, 1, 3, 6, 20] {
                let lines = welcome_lines(width, height, &theme);
                assert!(lines.len() <= height);
                assert!(lines.iter().all(|line| line.width() <= width));
                if width >= 18 && height >= 3 {
                    assert!(lines.iter().any(|line| line.to_string().contains('/')));
                }
            }
        }
        let lines = welcome_lines(80, 20, &theme);
        assert!(lines.iter().any(|line| line.to_string().contains("Ctrl+N")));
    }

    #[test]
    fn composer_feedback_and_workspace_labels_fit_available_width() {
        for width in [0, 1, 18, 22, 80] {
            for imagine in [false, true] {
                for running in [false, true] {
                    assert!(composer_placeholder(imagine, running, width).width() <= width);
                }
            }
            assert!(workspace_status(Path::new("/data/中文项目"), "", width).width() <= width);
        }
        assert!(composer_placeholder(false, true, 80).contains("Enter"));
        assert_eq!(
            workspace_status(Path::new("/data/project"), "", 80),
            "project"
        );
        assert_eq!(workspace_status(Path::new("/"), "", 80), "/");
        assert_eq!(
            workspace_status(Path::new("/data/project"), "ready", 80),
            "ready"
        );
    }

    #[test]
    fn harness_disabled_keys_and_minimize() {
        use crossterm::event::KeyCode;
        let kinds = blora_types::HarnessKind::all();
        assert_eq!(kinds.len(), 9);
        let mut dialog = HarnessDialog {
            selected: 0,
            available: vec![true; kinds.len()],
            fullscreen: false,
            minimized: false,
        };
        assert_eq!(dialog.select(kinds.len()), None);
        dialog.key(KeyCode::Up);
        assert_eq!(dialog.selected, 0);
        for (index, kind) in kinds.into_iter().enumerate() {
            assert_eq!(dialog.selected, index);
            dialog.available[index] = false;
            assert_eq!(dialog.select(index), None);
            assert_eq!(dialog.key(KeyCode::Enter), None);
            dialog.available[index] = true;
            assert_eq!(dialog.key(KeyCode::Enter), Some(kind));
            dialog.key(KeyCode::Down);
        }
        assert_eq!(dialog.selected, kinds.len() - 1);
        dialog.key(KeyCode::Down);
        assert_eq!(dialog.selected, kinds.len() - 1);
        dialog.minimized = true;
        assert_eq!(dialog.select(0), None);
        dialog.key(KeyCode::Up);
        assert_eq!(dialog.key(KeyCode::Enter), None);
        assert!(!dialog.minimized);
        assert_eq!(dialog.selected, kinds.len() - 1);
        for index in (0..kinds.len() - 1).rev() {
            dialog.key(KeyCode::Up);
            assert_eq!(dialog.selected, index);
        }
    }

    fn frame_text(terminal: &Terminal<TestBackend>) -> String {
        let buffer = terminal.backend().buffer();
        let area = buffer.area;
        (0..area.height)
            .map(|y| {
                let mut line = String::new();
                let mut skip = 0usize;
                for x in 0..area.width {
                    if skip > 0 {
                        skip -= 1;
                        continue;
                    }
                    let symbol = buffer[(x, y)].symbol();
                    skip = symbol.width().saturating_sub(1);
                    line.push_str(symbol);
                }
                line
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn question_projection() -> SessionProjection {
        use blora_events::{
            AssistantReasoning, ContextCompactionCompleted, EventEnvelope, InputRequested,
            KnownPayload, NewEvent, SessionCreated,
        };
        let id = blora_types::SessionId::generate();
        let payloads = vec![
            KnownPayload::SessionCreated(SessionCreated {
                title: Some("q".to_owned()),
                workspace_path: "/tmp".to_owned(),
                mode: Mode::Agent,
                parent_session_id: None,
            }),
            KnownPayload::AssistantReasoning(AssistantReasoning {
                text: "HIDDEN-THOUGHT about the plan".to_owned(),
            }),
            KnownPayload::ContextCompactionCompleted(ContextCompactionCompleted {
                summary: "s".to_owned(),
                preserve_from_sequence: None,
                tokens_before: 0,
                tokens_after: 0,
            }),
            KnownPayload::InputRequested(InputRequested {
                request_id: "ask_1".to_owned(),
                question: "Which region?".to_owned(),
                options: vec!["EU".to_owned(), "US".to_owned()],
                call_id: None,
                questions: Vec::new(),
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

    #[test]
    fn question_bar_reasoning_fold_and_compaction_badge() {
        let projection = question_projection();
        assert!(projection.pending_input.is_some());
        let mut model = FrameModel {
            dialog_stack: &[],
            suppress_cursor: false,
            workspace: Path::new("/tmp"),
            sessions: &[],
            index: 0,
            sidebar: &SidebarState::default(),
            right_panel: None,
            mobile_drawer: MobileDrawer::None,
            drawer_progress: 0.0,
            projection: Some(&projection),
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
            model: "scripted",
            provider: "scripted",
            mode_menu: None,
            project_picker: None,
            folder_picker: None,
            question_dialog: None,
            session_picker: None,
            git_dialog: None,
            git_status: None,
            user_label: "you",
            running: true,
            tick: 0,
            pointer: None,
            text_selection: None,
        };
        let mut terminal = Terminal::new(TestBackend::new(100, 30)).unwrap();
        let mut cache = TranscriptCache::default();
        terminal
            .draw(|frame| {
                draw(frame, &model, &mut cache);
            })
            .unwrap();
        let text = frame_text(&terminal);
        assert!(text.contains("Which region?"), "{text}");
        assert!(text.contains("1. EU"), "{text}");
        assert!(
            !text.contains("数字键选择选项"),
            "the composer no longer answers questions:\n{text}"
        );
        assert!(text.contains("思考过程"), "reasoning is summarised");
        assert!(
            !text.contains("HIDDEN-THOUGHT"),
            "reasoning is folded by default"
        );
        assert!(text.contains("⟲1"), "compaction count is shown");
        assert!(toggle_reasoning());
        model.input = "x";
        terminal
            .draw(|frame| {
                draw(frame, &model, &mut cache);
            })
            .unwrap();
        assert!(frame_text(&terminal).contains("HIDDEN-THOUGHT"));
        assert!(!toggle_reasoning());
    }

    #[test]
    fn question_dialog_shows_types_other_input_and_files() {
        let dir = std::env::temp_dir().join(format!("blora-ask-view-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("note.txt"), "hi").unwrap();
        let questions = vec![
            blora_events::AskedQuestion {
                id: "q1".into(),
                kind: "single".into(),
                question: "用哪个？".into(),
                header: Some("数据库".into()),
                options: vec![
                    blora_events::QuestionChoice {
                        label: "SQLite".into(),
                        description: None,
                        other: false,
                    },
                    blora_events::QuestionChoice {
                        label: "其他".into(),
                        description: None,
                        other: true,
                    },
                ],
            },
            blora_events::AskedQuestion {
                id: "q2".into(),
                kind: "boolean".into(),
                question: "继续吗？".into(),
                header: Some("继续".into()),
                options: vec![
                    blora_events::QuestionChoice {
                        label: "是".into(),
                        description: None,
                        other: false,
                    },
                    blora_events::QuestionChoice {
                        label: "否".into(),
                        description: None,
                        other: false,
                    },
                ],
            },
            blora_events::AskedQuestion {
                id: "q3".into(),
                kind: "file".into(),
                question: "读哪个文件？".into(),
                header: Some("文件".into()),
                options: Vec::new(),
            },
        ];
        let pending = blora_session::PendingInput {
            request_id: "ask_1".into(),
            question: "用哪个？".into(),
            options: Vec::new(),
            questions,
            run_id: None,
        };
        let mut form = crate::question::QuestionForm::open(&pending, &dir);
        form.on_key(crossterm::event::KeyCode::Down, &dir);
        form.on_key(crossterm::event::KeyCode::Char(' '), &dir);
        form.on_key(crossterm::event::KeyCode::Char('T'), &dir);
        form.on_key(crossterm::event::KeyCode::Char('u'), &dir);
        let mut terminal = Terminal::new(TestBackend::new(100, 30)).unwrap();
        let mut render = |form: &crate::question::QuestionForm| {
            let stack = [DialogId::Question];
            let model = FrameModel {
                dialog_stack: &stack,
                suppress_cursor: true,
                workspace: &dir,
                sessions: &[],
                index: 0,
                sidebar: &SidebarState::default(),
                right_panel: None,
                mobile_drawer: MobileDrawer::None,
                drawer_progress: 0.0,
                projection: None,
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
                model: "scripted",
                provider: "scripted",
                mode_menu: None,
                project_picker: None,
                folder_picker: None,
                question_dialog: Some(form),
                session_picker: None,
                git_dialog: None,
                git_status: None,
                user_label: "you",
                running: false,
                tick: 0,
                pointer: None,
                text_selection: None,
            };
            let mut cache = TranscriptCache::default();
            terminal
                .draw(|frame| {
                    draw(frame, &model, &mut cache);
                })
                .unwrap();
            frame_text(&terminal)
        };
        let text = render(&form);
        assert!(text.contains("Blora 提问"), "{text}");
        assert!(text.contains("数据库"), "{text}");
        assert!(text.contains("其他"), "{text}");
        assert!(text.contains("Tu"), "{text}");
        assert!(text.contains("▌"), "{text}");
        assert!(text.contains('['), "{text}");
        let tabs_at = text.find("继续").expect("sibling title");
        let prompt_at = text.find("用哪个").expect("prompt");
        assert!(
            tabs_at < prompt_at && text.find("文件").unwrap() < prompt_at,
            "titles stay on the top row:\n{text}"
        );
        form.focus = 2;
        let text = render(&form);
        assert!(text.contains("note.txt"), "{text}");
        assert!(text.contains("sub/"), "{text}");
        assert!(text.find("数据库").unwrap() < text.find("读哪个").unwrap());
        assert!(
            !text.contains(" .."),
            "parent stays inside the workspace:\n{text}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn harness_mobile_hits_disabled_gray_and_controls() {
        let mut model = FrameModel {
            suppress_cursor: false,
            dialog_stack: &[],
            workspace: Path::new("/tmp"),
            sessions: &[],
            index: 0,
            sidebar: &SidebarState::default(),
            right_panel: None,
            mobile_drawer: MobileDrawer::None,
            drawer_progress: 0.0,
            projection: None,
            pending: &[],
            input: "手机终端输入一段很长的中文消息用于验证光标",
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
            model: "a-very-long-model-name-that-exceeds-the-phone-width",
            provider: "provider",
            mode_menu: None,
            project_picker: None,
            folder_picker: None,
            question_dialog: None,
            session_picker: None,
            git_dialog: None,
            git_status: None,
            user_label: "you",
            running: false,
            tick: 0,
            pointer: None,
            text_selection: None,
        };
        let mut projection = SessionProjection::new();
        projection.harness = blora_types::HarnessKind::ClaudeCode;
        model.projection = Some(&projection);
        for (width, height) in [(20, 6), (24, 10), (40, 24), (100, 30)] {
            model.dialog_stack = &[];
            let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
            let mut cache = TranscriptCache::default();
            let mut hits = HitMap::default();
            terminal
                .draw(|frame| hits = draw(frame, &model, &mut cache))
                .unwrap();
            let rect = hits.harness.expect("visible harness entry");
            assert!(rect.width > 0);
            assert_eq!(hits.hit(rect.x, rect.y), Some(Hit::Harness));
            for selected in 0..blora_types::HarnessKind::all().len() {
                for (minimized, fullscreen) in [(false, false), (true, false), (false, true)] {
                    let mut dialog = HarnessDialog {
                        selected,
                        available: blora_types::HarnessKind::all()
                            .iter()
                            .enumerate()
                            .map(|(index, _)| index != selected && index != 1)
                            .collect(),
                        fullscreen,
                        minimized,
                    };
                    let mut local = model.clone();
                    local.dialog_stack = &[DialogId::Settings, DialogId::Harness];
                    local.harness_dialog = Some(&dialog);
                    terminal
                        .draw(|frame| hits = draw(frame, &local, &mut cache))
                        .unwrap();
                    assert!(hits.modal);
                    assert!(hits.traffic_lights.iter().all(Option::is_some));
                    if minimized {
                        assert!(hits.harness_rows.is_empty());
                    } else {
                        assert!(
                            hits.harness_rows
                                .iter()
                                .any(|(_, index)| *index == selected)
                        );
                        if width == 100 && height == 30 && !fullscreen {
                            assert_eq!(
                                hits.harness_rows.len(),
                                blora_types::HarnessKind::all().len()
                            );
                        }
                        if width == 24
                            && height == 10
                            && selected == blora_types::HarnessKind::all().len() - 1
                        {
                            assert!(hits.harness_rows[0].1 > 0);
                        }
                        for (rect, index) in &hits.harness_rows {
                            assert_eq!(hits.hit(rect.x, rect.y), Some(Hit::HarnessRow(*index)));
                            if !dialog.available[*index] {
                                assert_eq!(
                                    terminal.backend().buffer()[(rect.x, rect.y)].fg,
                                    Theme::current().mute().fg.unwrap()
                                );
                            }
                        }
                    }
                    let disabled = dialog.select(1);
                    assert!(disabled.is_none());
                    assert_eq!(dialog.select(selected), None);
                    dialog.available[selected] = true;
                    if !minimized {
                        assert_eq!(
                            dialog.select(selected),
                            Some(blora_types::HarnessKind::all()[selected])
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn permission_window_rendering_and_hits_at_mobile_sizes() {
        let mut model = FrameModel {
            suppress_cursor: false,
            dialog_stack: &[],
            workspace: Path::new("/tmp"),
            sessions: &[],
            index: 0,
            sidebar: &SidebarState::default(),
            right_panel: None,
            mobile_drawer: MobileDrawer::None,
            drawer_progress: 0.0,
            projection: None,
            pending: &[],
            input: "手机终端输入一段很长的中文消息用于验证光标",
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
            model: "a-very-long-model-name-that-exceeds-the-phone-width",
            provider: "provider",
            mode_menu: None,
            project_picker: None,
            folder_picker: None,
            question_dialog: None,
            session_picker: None,
            git_dialog: None,
            git_status: None,
            user_label: "you",
            running: false,
            tick: 0,
            pointer: None,
            text_selection: None,
        };
        for (width, height) in [(20, 10), (24, 10), (36, 12), (40, 24), (100, 30)] {
            for mode in PermissionMode::ALL {
                let mut dialog = PermissionDialog::new(mode);
                model.permission_mode = mode;
                model.dialog_stack = &[];
                let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
                let mut cache = TranscriptCache::default();
                let mut footer_hits = HitMap::default();
                terminal
                    .draw(|frame| footer_hits = draw(frame, &model, &mut cache))
                    .unwrap();
                let rect = footer_hits
                    .toggle_approve
                    .expect("visible permission footer");
                assert_eq!(footer_hits.hit(rect.x, rect.y), Some(Hit::ToggleApprove));
                let text: String = (rect.x..rect.right())
                    .map(|x| terminal.backend().buffer()[(x, rect.y)].symbol())
                    .collect();
                assert!(
                    text.replace(' ', "")
                        .contains(&i18n::permission_name(mode).replace(' ', "")),
                    "{text}"
                );
                model.dialog_stack = &[DialogId::Permission];
                for (minimized, fullscreen) in [(false, false), (true, false), (false, true)] {
                    dialog.minimized = minimized;
                    dialog.fullscreen = fullscreen;
                    let mut model = model.clone();
                    model.permission_dialog = Some(&dialog);
                    let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
                    let mut cache = TranscriptCache::default();
                    let mut hits = HitMap::default();
                    terminal
                        .draw(|frame| hits = draw(frame, &model, &mut cache))
                        .unwrap();
                    assert!(hits.modal);
                    assert!(hits.traffic_lights.iter().all(Option::is_some));
                    for (index, hit) in [
                        Hit::TrafficClose,
                        Hit::TrafficMinimize,
                        Hit::TrafficOpenBrowser,
                    ]
                    .iter()
                    .enumerate()
                    {
                        let rect = hits.traffic_lights[index].unwrap();
                        assert_eq!(hits.hit(rect.x, rect.y).as_ref(), Some(hit));
                    }
                    if minimized {
                        assert!(hits.permission_rows.is_empty());
                    } else {
                        let (rect, index) = hits
                            .permission_rows
                            .iter()
                            .find(|(_, index)| *index == dialog.selected)
                            .unwrap();
                        assert_eq!(hits.hit(rect.x, rect.y), Some(Hit::PermissionRow(*index)));
                        let row: String = (rect.x..rect.right())
                            .map(|x| terminal.backend().buffer()[(x, rect.y)].symbol())
                            .collect();
                        assert!(
                            row.replace(' ', "")
                                .contains(&i18n::permission_name(mode).replace(' ', "")),
                            "{row}"
                        );
                        if rect.width >= i18n::permission_name(mode).width() as u16 + 7 {
                            assert!(row.contains("当"), "current marker missing: {row}");
                        }
                        for (rect, _) in &hits.permission_rows {
                            assert!(rect.right() <= width && rect.bottom() <= height);
                        }
                    }
                    assert_eq!(hits.hit(0, 0), None);
                    model.permission_dialog = None;
                }
            }
        }
    }

    #[test]
    fn diff_backgrounds_distinguish_added_removed_and_context() {
        for theme in [Theme::dark(), Theme::light()] {
            let added = git_diff_style("+new", &theme);
            let removed = git_diff_style("-old", &theme);
            assert_ne!(added.bg, removed.bg);
            assert_ne!(added.bg, Some(theme.bg));
            assert_ne!(removed.bg, Some(theme.bg));
            assert_eq!(git_diff_style(" context", &theme), theme.base());
            assert_eq!(
                git_diff_style("+++ b/file", &theme),
                theme.fg(theme.text_dim)
            );
        }
    }

    #[test]
    fn git_graph_keeps_connectors_and_does_not_invent_nodes() {
        let theme = Theme::dark();
        let log = "*   abc123 (HEAD -> main) merge\n|\\  \n| * def456 (feature) change\n|/  \n* fed321 root";
        let lines = git_graph_lines(log, &theme);
        let text: Vec<String> = lines
            .iter()
            .map(|line| {
                line.spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect()
            })
            .collect();
        assert_eq!(text[0], "●   abc123 (HEAD -> main) merge");
        assert_eq!(text[1], "│╲  ");
        assert_eq!(text[2], "│ ● def456 (feature) change");
        assert_eq!(text[3], "│╱  ");
        assert_eq!(text[4], "● fed321 root");
        assert_eq!(
            text.iter()
                .map(|line| line.matches('●').count())
                .sum::<usize>(),
            3
        );
    }

    #[test]
    fn idle_context_bar_fills_by_usage() {
        let theme = Theme::current();
        let empty = context_usage_line(0, 100_000, &theme);
        let empty_text: String = empty
            .spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect();
        assert!(empty_text.contains("▢"), "{empty_text}");
        assert!(empty_text.contains("0%"), "{empty_text}");
        let full = context_usage_line(100_000, 100_000, &theme);
        let full_text: String = full
            .spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect();
        assert!(full_text.contains("■■■■■■■■■■"), "{full_text}");
        assert!(full_text.contains("100%"), "{full_text}");
        let mid = context_usage_line(35_000, 100_000, &theme);
        let mid_text: String = mid.spans.iter().map(|span| span.content.as_ref()).collect();
        assert!(mid_text.contains("▣"), "{mid_text}");
        assert!(mid_text.contains("▢"), "{mid_text}");
    }

    #[test]
    fn context_dialog_has_current_overview_and_model_pages() {
        use chrono::{Duration, TimeZone, Utc};
        let today = Utc::now().date_naive();
        let previous = today.checked_sub_signed(Duration::days(1)).unwrap_or(today);
        let activity = blora_storage::UsageActivity {
            samples: vec![blora_storage::UsageSample {
                day: previous,
                model: "Fable 5.1".to_owned(),
                session_id: "s".to_owned(),
                input_tokens: 1_000,
                output_tokens: 2_000,
                cached_tokens: 30,
            }],
            sessions: vec![blora_storage::SessionSpan {
                id: "s".to_owned(),
                created_at: Utc.from_utc_datetime(&previous.and_hms_opt(0, 0, 0).unwrap()),
                updated_at: Utc.from_utc_datetime(&today.and_hms_opt(4, 0, 0).unwrap()),
            }],
        };
        let mut projection = SessionProjection::default();
        projection.input_tokens = 1_000;
        projection.output_tokens = 250;
        let mut dialog = ContextDialog {
            scroll: 0,
            page: 0,
            range: 0,
            fullscreen: false,
            minimized: false,
            activity,
        };
        let theme = Theme::dark();
        let page0 = context_page_text(&projection, &dialog, &theme);
        assert!(page0.contains("当前上下文"), "{page0}");
        assert!(page0.contains("总览"), "{page0}");
        assert!(page0.contains("模型"), "{page0}");
        assert!(page0.contains("翻页"), "{page0}");
        dialog.page = 1;
        let page1 = context_page_text(&projection, &dialog, &theme);
        assert!(page1.contains("常用模型"), "{page1}");
        assert!(page1.contains("Fable 5.1"), "{page1}");
        assert!(page1.contains("近 7 天"), "{page1}");
        assert!(page1.contains("少"), "{page1}");
        dialog.page = 2;
        let (page2, hits) = context_page(&projection, &dialog, &theme);
        assert!(page2.contains("每日 Token"), "{page2}");
        assert!(page2.contains("Fable 5.1"), "{page2}");
        assert!(page2.contains("缓存读取"), "{page2}");
        assert_eq!(hits.context_tabs.len(), 3);
        assert_eq!(hits.context_ranges.len(), 3);
        let (tab, index) = &hits.context_tabs[1];
        assert_eq!(*index, 1);
        assert_eq!(hits.hit(tab.x, tab.y), Some(Hit::ContextTab(1)));
        let (range, range_index) = &hits.context_ranges[2];
        assert_eq!(*range_index, 2);
        assert_eq!(hits.hit(range.x, range.y), Some(Hit::ContextRange(2)));
        dialog.cycle_page(1);
        assert_eq!(dialog.page, 0);
        dialog.cycle_page(-1);
        assert_eq!(dialog.page, 2);
        dialog.cycle_range();
        assert_eq!(dialog.range, 1);
        dialog.set_page(0);
        dialog.cycle_range();
        assert_eq!(dialog.range, 1);
    }

    fn context_page_text(
        projection: &SessionProjection,
        dialog: &ContextDialog,
        theme: &Theme,
    ) -> String {
        context_page(projection, dialog, theme).0
    }

    fn context_page(
        projection: &SessionProjection,
        dialog: &ContextDialog,
        theme: &Theme,
    ) -> (String, HitMap) {
        let mut terminal = Terminal::new(TestBackend::new(110, 36)).unwrap();
        let mut hits = HitMap::default();
        terminal
            .draw(|frame| {
                hits = render_context_dialog(
                    frame,
                    frame.area(),
                    Some(projection),
                    dialog,
                    None,
                    theme,
                );
            })
            .unwrap();
        (frame_text(&terminal), hits)
    }

    #[test]
    fn empty_passport_model_displays_blora_not_mock() {
        assert_eq!(display_model_name("", "Bloret PassPort"), "blora");
        assert_eq!(display_model_name("", "blora"), "blora");
        assert_eq!(display_model_name("", "crewrouter"), "—");
        assert_eq!(display_model_name("fusion", "crewrouter"), "fusion");
    }

    #[test]
    fn transcript_window_pins_newest_lines() {
        let lines: Vec<Line> = (0..10).map(|i| Line::from(i.to_string())).collect();
        let visible = transcript_window(&lines, None, 4, 0);
        assert_eq!(
            visible.iter().map(ToString::to_string).collect::<Vec<_>>(),
            vec!["6", "7", "8", "9"]
        );
        let older = transcript_window(&lines, None, 4, 3);
        assert_eq!(
            older.iter().map(ToString::to_string).collect::<Vec<_>>(),
            vec!["3", "4", "5", "6"]
        );
        let with_spinner = transcript_window(&lines, Some(Line::from("spin")), 4, 0);
        assert_eq!(
            with_spinner
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>(),
            vec!["7", "8", "9", "spin"]
        );
    }

    #[test]
    fn git_output_page_wraps_and_scrolls_to_last_error_line() {
        for (width, height) in [(110, 30), (48, 18)] {
            let area = Rect::new(0, 0, width, height);
            let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
            let feedback = format!(
                "execution error: {}\n{}\nEND_OF_ERROR",
                "long/path/".repeat(40),
                "details\n".repeat(50)
            );
            let mut dialog = GitDialog {
                info: GitStatusInfo {
                    branch: String::new(),
                    added: 0,
                    removed: 0,
                    ahead: 0,
                    behind: 0,
                    stashes: 0,
                    clean: true,
                    raw: String::new(),
                    files: None,
                    diff: String::new(),
                    log: String::new(),
                },
                page: 2,
                selected: 0,
                message: String::new(),
                editing_message: false,
                generating_message: false,
                syncing: false,
                excluded_files: Default::default(),
                diff_path: None,
                diff_text: String::new(),
                diff_scroll: 0,
                scroll: 0,
                feedback: Some(feedback.clone()),
                fullscreen: false,
                minimized: false,
            };
            let wrapped = git_feedback_lines(Some(&feedback), width as usize);
            assert_eq!(wrapped.join(""), feedback.replace('\n', ""));
            terminal
                .draw(|frame| {
                    render_git_dialog(frame, area, &dialog, None, &Theme::current(), 0);
                })
                .unwrap();
            let rendered: String = terminal
                .backend()
                .buffer()
                .content
                .iter()
                .map(|cell| cell.symbol())
                .collect();
            assert!(rendered.contains("execution error:"));
            assert!(!rendered.contains("END_OF_ERROR"));
            dialog.scroll = usize::MAX;
            terminal
                .draw(|frame| {
                    render_git_dialog(frame, area, &dialog, None, &Theme::current(), 0);
                })
                .unwrap();
            let rendered: String = terminal
                .backend()
                .buffer()
                .content
                .iter()
                .map(|cell| cell.symbol())
                .collect();
            assert!(rendered.contains("END_OF_ERROR"));
        }
        assert_eq!(git_feedback_lines(None, 80), vec!["暂无操作输出"]);
    }

    #[test]
    fn git_commit_page_renders_files_and_click_targets() {
        let area = Rect::new(0, 0, 110, 30);
        let mut terminal = Terminal::new(TestBackend::new(area.width, area.height)).unwrap();
        let dialog = GitDialog {
            info: GitStatusInfo {
                branch: "main".into(),
                added: 2,
                removed: 0,
                ahead: 0,
                behind: 0,
                stashes: 0,
                clean: false,
                raw: "## main\nM  src/main.rs\n M src/view.rs\n?? notes.txt".into(),
                files: None,
                diff: String::new(),
                log: String::new(),
            },
            page: 0,
            selected: 0,
            message: "修复界面".into(),
            editing_message: false,
            generating_message: false,
            syncing: false,
            excluded_files: Default::default(),
            diff_path: None,
            diff_text: String::new(),
            diff_scroll: 0,
            scroll: 0,
            feedback: None,
            fullscreen: false,
            minimized: false,
        };
        let mut hits = HitMap::default();
        terminal
            .draw(|frame| {
                hits = render_git_dialog(frame, area, &dialog, None, &Theme::current(), 0);
            })
            .unwrap();
        assert_eq!(hits.git_tabs.len(), 3);
        assert_eq!(
            hits.git_tabs
                .iter()
                .map(|(_, page)| *page)
                .collect::<Vec<_>>(),
            vec![0, 1, 2]
        );
        let rendered: String = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect();
        assert!(rendered.contains("操作") || rendered.replace(' ', "").contains("操作"));
        assert!(!rendered.replace(' ', "").contains("Git状态"));
        let message = hits.git_message.unwrap();
        let generate = hits.git_generate.unwrap();
        let primary = hits.git_primary.unwrap();
        assert_eq!(hits.hit(message.x, message.y), Some(Hit::GitMessage));
        assert_eq!(hits.hit(generate.x, generate.y), Some(Hit::GitGenerate));
        assert_eq!(hits.hit(primary.x, primary.y), Some(Hit::GitPrimary));
        assert_eq!(primary.x, generate.right() + 1);
        assert_eq!(generate.y, message.y + 1);
        assert_eq!(hits.git_files.len(), 3);
        for (row, index) in &hits.git_files {
            assert_eq!(hits.hit(row.x, row.y), Some(Hit::GitFile(*index)));
        }
        let files = dialog.info.changed_files();
        assert!(files[0].staged);
        assert!(!files[1].staged);
        let mut with_diff = dialog.clone();
        with_diff.diff_path = Some("src/main.rs".into());
        with_diff.diff_text = "@@ -1 +1 @@\n-old code\n+new code".into();
        terminal
            .draw(|frame| {
                hits = render_git_dialog(frame, area, &with_diff, None, &Theme::current(), 0);
            })
            .unwrap();
        let diff = hits.git_diff.expect("selected file has a diff sidebar");
        assert!(hits.git_files.iter().all(|(row, _)| row.right() <= diff.x));
        let rendered: String = terminal
            .backend()
            .buffer()
            .content
            .iter()
            .map(|cell| cell.symbol())
            .collect();
        assert!(rendered.contains("+new code"));
        assert!(rendered.contains("-old code"));
        assert!(!files[2].staged);
        assert!(dialog.excluded_files.is_empty());
        assert!(
            hits.git_files
                .iter()
                .all(|(_, index)| !dialog.excluded_files.contains(&files[*index].path))
        );
    }

    #[test]
    fn git_generate_button_uses_running_spinner() {
        let area = Rect::new(0, 0, 110, 30);
        let mut terminal = Terminal::new(TestBackend::new(area.width, area.height)).unwrap();
        let mut dialog = GitDialog {
            info: GitStatusInfo {
                branch: "main".into(),
                added: 0,
                removed: 0,
                ahead: 0,
                behind: 0,
                stashes: 0,
                clean: false,
                raw: "## main\n M test.rs".into(),
                files: None,
                diff: String::new(),
                log: String::new(),
            },
            page: 0,
            selected: 0,
            message: String::new(),
            editing_message: false,
            generating_message: true,
            syncing: false,
            excluded_files: Default::default(),
            diff_path: None,
            diff_text: String::new(),
            diff_scroll: 0,
            scroll: 0,
            feedback: None,
            fullscreen: false,
            minimized: false,
        };
        let mut hits = HitMap::default();
        terminal
            .draw(|frame| {
                hits = render_git_dialog(frame, area, &dialog, None, &Theme::current(), 1);
            })
            .unwrap();
        let rect = hits.git_generate.unwrap();
        assert_eq!(
            terminal
                .backend()
                .buffer()
                .cell((rect.x + 1, rect.y))
                .unwrap()
                .symbol(),
            spinner(1).to_string()
        );
        dialog.generating_message = false;
        terminal
            .draw(|frame| {
                render_git_dialog(frame, area, &dialog, None, &Theme::current(), 1);
            })
            .unwrap();
        assert_eq!(
            terminal
                .backend()
                .buffer()
                .cell((rect.x + 1, rect.y))
                .unwrap()
                .symbol(),
            "✦"
        );
    }

    #[test]
    fn git_indicator_shows_tracking_counts_for_clean_workspace() {
        let mut status = GitStatusInfo {
            branch: String::new(),
            added: 0,
            removed: 0,
            ahead: 5,
            behind: 2,
            stashes: 2,
            clean: true,
            raw: String::new(),
            files: None,
            diff: String::new(),
            log: String::new(),
        };
        assert_eq!(git_indicator_text(&status), "↑5 ↓2 ⍟2");
        status.clean = false;
        status.added = 3;
        status.removed = 1;
        assert_eq!(git_indicator_text(&status), "+3-1");
    }

    #[test]
    fn git_indicator_stays_left_of_context_with_gap() {
        let inner = Rect::new(2, 0, 76, 1);
        let context = Rect::new(65, 0, 13, 1);
        let git = git_header_rect(inner, context, "↑5 ↓2 ⍟2".width()).unwrap();
        assert_eq!(context.x - git.right(), 2);
        assert!(git_header_rect(Rect::new(2, 0, 15, 1), Rect::new(4, 0, 13, 1), 8).is_none());
    }

    /// Double-width CJK cells leave a placeholder space in the buffer, so
    /// text assertions compare with all spaces removed.
    fn flatten(line: &str) -> String {
        line.chars().filter(|ch| *ch != ' ').collect()
    }

    /// Build a dialog, render it, and return the text lines so tests can
    /// assert content and layout.
    fn render_passport(area: Rect, dialog: &PassportDialog) -> Vec<String> {
        render_passport_with_hits(area, dialog, None).0
    }

    /// Like [`render_passport`], but also returns the hit map so tests can
    /// assert the traffic-light click targets, and takes a hover pointer.
    fn render_passport_with_hits(
        area: Rect,
        dialog: &PassportDialog,
        pointer: Option<(u16, u16)>,
    ) -> (Vec<String>, HitMap) {
        let backend = TestBackend::new(area.width, area.height);
        let mut terminal = Terminal::new(backend).unwrap();
        let mut hits = HitMap::default();
        terminal
            .draw(|frame| {
                hits = render_passport_dialog(frame, area, dialog, pointer, &Theme::current());
            })
            .unwrap();
        let mut lines = Vec::new();
        for row in 0..area.height {
            let mut line = String::new();
            for col in 0..area.width {
                let cell = terminal
                    .backend()
                    .buffer()
                    .cell((col, row))
                    .cloned()
                    .unwrap_or_default();
                line.push_str(cell.symbol());
            }
            lines.push(line);
        }
        (lines, hits)
    }

    /// Build a provider dialog, render it, and return lines plus hit areas.
    fn render_provider_with_hits(
        area: Rect,
        dialog: &ProviderDialog,
        pointer: Option<(u16, u16)>,
    ) -> (Vec<String>, HitMap) {
        let backend = TestBackend::new(area.width, area.height);
        let mut terminal = Terminal::new(backend).unwrap();
        let mut hits = HitMap::default();
        terminal
            .draw(|frame| {
                hits = render_provider_dialog(frame, area, dialog, pointer, &Theme::current(), 0);
            })
            .unwrap();
        let mut lines = Vec::new();
        for row in 0..area.height {
            let mut line = String::new();
            for col in 0..area.width {
                let cell = terminal
                    .backend()
                    .buffer()
                    .cell((col, row))
                    .cloned()
                    .unwrap_or_default();
                line.push_str(cell.symbol());
            }
            lines.push(line);
        }
        (lines, hits)
    }

    fn sidebar_model<'a>(
        sessions: &'a [SessionSummary],
        sidebar: &'a SidebarState,
    ) -> FrameModel<'a> {
        FrameModel {
            suppress_cursor: false,
            dialog_stack: &[],
            workspace: Path::new("/tmp"),
            sessions,
            index: 0,
            sidebar,
            right_panel: None,
            mobile_drawer: MobileDrawer::None,
            drawer_progress: 0.0,
            projection: None,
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
            model: "scripted",
            provider: "scripted",
            mode_menu: None,
            project_picker: None,
            folder_picker: None,
            question_dialog: None,
            session_picker: None,
            git_dialog: None,
            git_status: None,
            user_label: "you",
            running: false,
            tick: 0,
            pointer: None,
            text_selection: None,
        }
    }

    fn sidebar_frame(
        width: u16,
        height: u16,
        model: &FrameModel<'_>,
    ) -> (Terminal<TestBackend>, HitMap) {
        let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
        let mut hits = HitMap::default();
        terminal
            .draw(|frame| {
                hits = draw(frame, model, &mut TranscriptCache::default());
            })
            .unwrap();
        (terminal, hits)
    }

    #[test]
    fn sidebar_thresholds_empty_lists_and_canvas_offsets() {
        let state = SidebarState::default();
        let mut model = sidebar_model(&[], &state);
        model.input = "draft 中文";
        for (width, height, visible) in [
            (99, 30, false),
            (100, 17, false),
            (100, 18, true),
            (120, 30, true),
            (140, 10, false),
            (40, 24, false),
            (24, 10, false),
        ] {
            let (terminal, hits) = sidebar_frame(width, height, &model);
            assert_eq!(hits.sidebar.is_some(), visible, "{width}×{height}");
            assert_eq!(
                hits.composer.x,
                inset(Rect::new(
                    if visible { 28 } else { 0 },
                    0,
                    if visible { width - 28 } else { width },
                    2
                ))
                .x
            );
            assert_eq!(hits.transcript.x, hits.composer.x);
            if visible {
                assert_eq!(hits.sidebar.unwrap().width, 28);
                let buffer = terminal.backend().buffer();
                assert_eq!(buffer[(1, 1)].bg, Theme::current().bg);
                assert_eq!(buffer[(27, 1)].symbol(), "│");
                let projects = hits.sidebar_projects.unwrap();
                let recent = hits.sidebar_sessions.unwrap();
                assert_eq!(recent.y, projects.bottom() + 2);
                assert!(frame_text(&terminal).contains("未登录"));
                assert!(hits.sidebar_rows.iter().all(|(rect, _)| rect.right() < 28));
                assert!(frame_text(&terminal).contains("暂无会话"));
                assert_eq!(hits.hit(2, 3), Some(Hit::Hint(HintAction::New)));
                assert_eq!(hits.hit(2, 4), Some(Hit::SessionPicker));
                assert_eq!(hits.hit(2, 6), Some(Hit::ProjectPicker));
                assert_eq!(hits.hit(2, height - 2), Some(Hit::SidebarSettings));
                assert_eq!(hits.hit(2, 8), None);
            }
        }
        assert_eq!(model.input, "draft 中文");
        let (sidebar, canvas) = canvas_regions(Rect::new(5, 7, 100, 18));
        assert_eq!(sidebar, Some(Rect::new(5, 7, 28, 18)));
        assert_eq!(canvas, Rect::new(33, 7, 72, 18));
    }

    #[test]
    fn sidebar_resize_clamps_and_restores_width_after_collapse() {
        let area = Rect::new(5, 7, 100, 24);
        let mut sidebar = SidebarState::default();
        sidebar.resize(area, 44);
        assert_eq!(sidebar.regions(area).0.unwrap().width, 40);
        sidebar.collapsed = true;
        assert_eq!(sidebar.regions(area), (None, Rect::new(8, 7, 97, 24)));
        sidebar.collapsed = false;
        assert_eq!(sidebar.regions(area).0.unwrap().width, 40);
        sidebar.resize(area, 0);
        assert_eq!(sidebar.regions(area).0.unwrap().width, 18);
        sidebar.resize(area, u16::MAX);
        assert_eq!(sidebar.regions(area).1.width, 40);
    }

    #[test]
    fn sidebar_buttons_and_divider_follow_resized_layout() {
        let mut sidebar = SidebarState::default();
        sidebar.resize(Rect::new(0, 0, 120, 30), 39);
        let model = sidebar_model(&[], &sidebar);
        let (_, hits) = sidebar_frame(120, 30, &model);
        assert_eq!(hits.sidebar.unwrap().width, 40);
        assert_eq!(hits.sidebar_divider, Some(Rect::new(39, 0, 1, 30)));
        assert_eq!(hits.hit(36, 1), Some(Hit::SidebarToggle));
        sidebar.collapsed = true;
        let model = sidebar_model(&[], &sidebar);
        let (_, hits) = sidebar_frame(120, 30, &model);
        assert!(hits.sidebar.is_none());
        assert!(hits.sidebar_divider.is_none());
        assert_eq!(hits.hit(1, 1), Some(Hit::SidebarToggle));
        assert_eq!(hits.transcript.x, inset(Rect::new(3, 0, 117, 30)).x);
    }

    #[test]
    fn tiny_notice_wraps_and_scrolls_to_last_line() {
        let sidebar = SidebarState::default();
        let mut model = sidebar_model(&[], &sidebar);
        model.notice = Some(
            "[session]\n中文很长的命令输出需要换行并且保持完整\nsecond\nthird\nLAST_NOTICE_LINE",
        );
        let (_, hits) = sidebar_frame(24, 10, &model);
        assert!(hits.notice && hits.overlay.is_some());
        assert!(sidebar.notice_max.get() > 0);
        sidebar.notice_scroll.set(sidebar.notice_max.get());
        let (terminal, _) = sidebar_frame(24, 10, &model);
        assert!(frame_text(&terminal).contains("LAST_NOTICE_LINE"));
        model.notice = Some("new output");
        let (terminal, _) = sidebar_frame(24, 10, &model);
        assert_eq!(sidebar.notice_scroll.get(), 0);
        assert!(frame_text(&terminal).contains("new output"));
    }

    #[test]
    fn sidebar_notice_scroll_clamps_to_visible_range() {
        let sidebar = SidebarState::default();
        sidebar.notice_max.set(5);
        sidebar.scroll_notice(-3);
        assert_eq!(sidebar.notice_scroll.get(), 0);
        sidebar.scroll_notice(8);
        assert_eq!(sidebar.notice_scroll.get(), 5);
        sidebar.scroll_notice(2);
        assert_eq!(sidebar.notice_scroll.get(), 5);
    }

    #[test]
    fn zero_width_right_drawer_keeps_close_inside_frame() {
        let sidebar = SidebarState::default();
        let mut model = sidebar_model(&[], &sidebar);
        let panel = crate::right_panel::RightPanel::default();
        model.right_panel = Some(&panel);
        model.mobile_drawer = MobileDrawer::Right;
        let (_, hits) = sidebar_frame(24, 10, &model);
        assert!(hits.mobile_drawer_close.unwrap().right() <= 24);
    }

    #[test]
    fn right_drawer_is_reachable_at_every_hidden_panel_size() {
        let sidebar = SidebarState::default();
        let mut model = sidebar_model(&[], &sidebar);
        for (width, height) in [
            (40, 24),
            (60, 24),
            (80, 24),
            (99, 24),
            (100, 24),
            (120, 24),
            (123, 24),
            (160, 17),
        ] {
            model.mobile_drawer = MobileDrawer::None;
            let (_, hits) = sidebar_frame(width, height, &model);
            let toggle = hits
                .mobile_right_toggle
                .expect("hidden right panel has a drawer entry");
            assert_eq!(hits.hit(toggle.x, toggle.y), Some(Hit::MobileRightToggle));
            assert_eq!(
                hits.mobile_left_toggle.is_some(),
                width < 100 || height < 18
            );
            model.mobile_drawer = MobileDrawer::Right;
            model.drawer_progress = 1.0;
            let (_, hits) = sidebar_frame(width, height, &model);
            assert!(hits.mobile_drawer_active, "{width}x{height}");
            assert!(hits.mobile_drawer_close.is_some());
        }
        model.mobile_drawer = MobileDrawer::None;
        let (_, hits) = sidebar_frame(124, 24, &model);
        assert!(hits.mobile_right_toggle.is_none());
    }

    #[test]
    fn mobile_drawers_cover_canvas_and_capture_background_hits() {
        let sidebar = SidebarState::default();
        let mut model = sidebar_model(&[], &sidebar);
        let mut terminal = Terminal::new(TestBackend::new(40, 24)).unwrap();
        let mut hits = HitMap::default();
        model.mobile_drawer = MobileDrawer::Left;
        model.drawer_progress = 1.0;
        terminal
            .draw(|frame| hits = draw(frame, &model, &mut TranscriptCache::default()))
            .unwrap();
        assert_eq!(hits.hit(0, 0), Some(Hit::MobileDrawerClose));
        assert_eq!(hits.hit(39, 12), Some(Hit::MobileDrawerDismiss));
        assert_eq!(hits.hit(20, 10), None);

        model.mobile_drawer = MobileDrawer::Right;
        model.drawer_progress = 1.0;
        terminal
            .draw(|frame| hits = draw(frame, &model, &mut TranscriptCache::default()))
            .unwrap();
        assert_eq!(hits.hit(0, 0), Some(Hit::MobileDrawerClose));
        assert_eq!(hits.hit(0, 12), None);

        model.mobile_drawer = MobileDrawer::None;
        terminal
            .draw(|frame| hits = draw(frame, &model, &mut TranscriptCache::default()))
            .unwrap();
        assert!(hits.mobile_left_toggle.is_some());
        assert!(hits.mobile_right_toggle.is_some());
        assert_eq!(
            hits.hit(hits.mobile_left_toggle.unwrap().x, 0),
            Some(Hit::MobileLeftToggle)
        );
        assert_eq!(
            hits.hit(hits.mobile_right_toggle.unwrap().x, 0),
            Some(Hit::MobileRightToggle)
        );
    }

    #[test]
    fn tiny_mobile_canvas_keeps_composer_and_actions_inside_terminal() {
        let mut model = FrameModel {
            suppress_cursor: false,
            dialog_stack: &[],
            workspace: Path::new("/tmp"),
            sessions: &[],
            index: 0,
            sidebar: &SidebarState::default(),
            right_panel: None,
            mobile_drawer: MobileDrawer::None,
            drawer_progress: 0.0,
            projection: None,
            pending: &[],
            input: "输入中文",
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
            model: "model",
            provider: "provider",
            mode_menu: None,
            project_picker: None,
            folder_picker: None,
            question_dialog: None,
            session_picker: None,
            git_dialog: None,
            git_status: None,
            user_label: "you",
            running: false,
            tick: 0,
            pointer: None,
            text_selection: None,
        };
        for (width, height) in [(20, 10), (24, 10), (32, 12), (40, 14), (60, 16), (80, 18)] {
            let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
            let mut hits = HitMap::default();
            terminal
                .draw(|frame| hits = draw(frame, &model, &mut TranscriptCache::default()))
                .unwrap();
            assert!(hits.composer.width > 0 && hits.composer.height >= 2);
            assert!(hits.composer.right() <= width && hits.composer.bottom() <= height);
            assert!(hits.transcript.width > 0);
            for (rect, _) in hits.hints {
                assert!(rect.right() <= width && rect.bottom() <= height);
            }
            model.input = "/";
        }
    }

    #[test]
    fn sidebar_scroll_hits_filtering_and_current_visibility() {
        let mut sessions = picker_sessions(30);
        sessions[0].workspace_path = "/tmp/other".into();
        sessions[29].title = Some("很长的中文会话标题".repeat(10));
        sessions[28].title = Some("tui".into());
        let workspace = Path::new("/tmp/中文项目");
        let mut state = SidebarState::default();
        state.sync(&sessions, 29, workspace, 18);
        let mut model = sidebar_model(&sessions, &state);
        model.index = 29;
        let (terminal, hits) = sidebar_frame(100, 18, &model);
        assert_eq!(hits.sidebar_project_max, 0);
        assert_eq!(hits.sidebar_session_max, 24);
        assert!(
            hits.sidebar_rows
                .iter()
                .any(|(_, hit)| *hit == Hit::SidebarSession(29))
        );
        assert!(
            !hits
                .sidebar_rows
                .iter()
                .any(|(_, hit)| *hit == Hit::SidebarSession(0))
        );
        let (rect, _) = hits
            .sidebar_rows
            .iter()
            .find(|(_, hit)| *hit == Hit::SidebarSession(29))
            .unwrap();
        assert_eq!(hits.hit(rect.x, rect.y), Some(Hit::SidebarSession(29)));
        assert!(frame_text(&terminal).contains("很长的中文会话标题"));
        assert!(frame_text(&terminal).contains("…"));
        assert!(frame_text(&terminal).contains("未命名会话"));
        assert_eq!(crate::project_paths(&sessions).len(), 2);
        let list = hits.sidebar_sessions.unwrap();
        assert!(state.scroll(&hits, list.x + 1, list.y, true));
        let manual = state.sessions;
        state.sync(&sessions, 29, workspace, 18);
        assert_eq!(state.sessions, manual);
        let mut model = sidebar_model(&sessions, &state);
        model.index = 29;
        let (_, scrolled) = sidebar_frame(100, 18, &model);
        assert_eq!(
            scrolled.hit(2, list.y),
            Some(Hit::SidebarSession(manual + 1))
        );
        for _ in 0..100 {
            state.scroll(&hits, list.x + 1, list.y, true);
        }
        assert_eq!(state.sessions, 0);
        for _ in 0..100 {
            state.scroll(&hits, list.x + 1, list.y, false);
        }
        assert_eq!(state.sessions, hits.sidebar_session_max);
        assert!(!state.scroll(&hits, 50, list.y, true));
        state.sync(&sessions, 1, workspace, 18);
        assert_eq!(state.sessions, 0);
        state.sync(&sessions, 29, workspace, 30);
        state.sync(&sessions, 29, workspace, 18);
        assert_eq!(state.sessions, 24);
    }

    #[test]
    fn sidebar_project_scroll_is_independent_and_clamped() {
        let mut sessions = picker_sessions(20);
        for (index, session) in sessions.iter_mut().enumerate() {
            session.workspace_path = format!("/tmp/project-{index:02}");
        }
        let mut state = SidebarState::default();
        state.sync(&sessions, 0, Path::new("/tmp"), 18);
        let (_, hits) = sidebar_frame(100, 18, &sidebar_model(&sessions, &state));
        let projects = hits.sidebar_projects.unwrap();
        let recent = hits.sidebar_sessions.unwrap();
        assert!(state.scroll(&hits, 2, projects.y, false));
        assert_eq!(state.projects, 3);
        assert_eq!(state.sessions, 0);
        let (_, scrolled) = sidebar_frame(100, 18, &sidebar_model(&sessions, &state));
        assert_eq!(scrolled.hit(2, projects.y), Some(Hit::ProjectPickerRow(3)));
        assert!(state.scroll(&hits, 2, recent.y, false));
        assert_eq!(state.projects, 3);
        assert_eq!(state.sessions, 0);
        for _ in 0..100 {
            state.scroll(&hits, 2, projects.y, false);
        }
        assert_eq!(state.projects, 18);
        state.sync(&sessions, 0, Path::new("/tmp"), 18);
        assert_eq!(state.projects, 18);
        state.sync(&sessions, 1, Path::new("/tmp"), 18);
        assert_eq!(state.projects, 1);
        assert!(state.scroll(&hits, 2, 1, false));
        assert_eq!(state.projects, 1);
        sessions.clear();
        state.sync(&sessions, 0, Path::new("/tmp"), 18);
        assert_eq!((state.projects, state.sessions), (0, 0));
    }

    #[test]
    fn settings_web_page_shows_controls_and_save_target() {
        let state = SidebarState::default();
        let mut model = sidebar_model(&[], &state);
        let mut dialog = SettingsDialog::new(crate::web_settings::PAGE);
        dialog.web_session = Some(blora_types::SessionId::generate());
        dialog.finish_web(Ok(serde_json::json!({
            "version":1, "search":"ask", "fetch":"deny", "backend":"searxng",
            "background":false, "fallback":false, "network":"ask", "source":"workspace",
            "diagnostic":"测试诊断"
        })));
        model.settings_dialog = Some(&dialog);
        model.dialog_stack = &[DialogId::Settings];
        let (page, hits) = sidebar_frame(120, 30, &model);
        let text = frame_text(&page);
        for label in [
            "联网搜索",
            "先询问",
            "网页读取",
            "SearXNG",
            "保存到工作区",
            "测试诊断",
        ] {
            assert!(text.contains(label), "{label}: {text}");
        }
        let (rect, _) = hits.settings_rows[crate::web_settings::SAVE];
        assert_eq!(
            hits.hit(rect.x, rect.y),
            Some(Hit::SettingsRow(crate::web_settings::SAVE))
        );
    }

    #[test]
    fn settings_page_uses_main_area_and_blocks_background() {
        let state = SidebarState::default();
        let mut model = sidebar_model(&[], &state);
        let dialog = SettingsDialog::new(0);
        model.settings_dialog = Some(&dialog);
        model.dialog_stack = &[DialogId::Settings];
        let (page, hits) = sidebar_frame(120, 30, &model);
        assert!(hits.modal);
        assert_eq!(hits.hit(2, 3), None);
        assert!(hits.sidebar.is_none());
        let rect = hits.modal_area.unwrap();
        // The page fills the conversation area instead of a centered 76-column dialog.
        assert!(rect.width > 76);
        assert!(rect.height > 18);
        assert!(!hits.settings_tabs.is_empty());
        assert!(!hits.settings_rows.is_empty());
        model.settings_dialog = None;
        model.dialog_stack = &[];
        let (base, base_hits) = sidebar_frame(120, 30, &model);
        let sample = (rect.x + 2, rect.y + 1);
        assert_ne!(
            page.backend().buffer()[sample].symbol(),
            base.backend().buffer()[sample].symbol()
        );
        let mut state = SidebarState::default();
        assert!(!state.scroll(&hits, 2, 10, false));
        assert!(state.scroll(&base_hits, 2, 10, false));
    }

    fn picker_sessions(count: usize) -> Vec<SessionSummary> {
        (0..count)
            .map(|index| SessionSummary {
                id: blora_types::SessionId::generate(),
                parent_session_id: None,
                title: Some(format!("中文会话 {index}")),
                workspace_path: "/tmp/中文项目".to_owned(),
                mode: Mode::Code,
                status: blora_types::SessionStatus::Active,
                updated_at: chrono::Utc::now(),
                last_sequence: 1,
                latest_run_status: None,
            })
            .collect()
    }

    fn render_picker_with_hits(
        area: Rect,
        picker: &SessionPicker,
        sessions: &[SessionSummary],
    ) -> (Terminal<TestBackend>, HitMap) {
        let mut terminal = Terminal::new(TestBackend::new(area.width, area.height)).unwrap();
        let mut hits = HitMap::default();
        terminal
            .draw(|frame| {
                hits =
                    render_session_picker(frame, area, picker, sessions, None, &Theme::current());
            })
            .unwrap();
        (terminal, hits)
    }

    #[test]
    fn session_picker_layout_keeps_selected_rows_visible_on_narrow_screens() {
        let sessions = picker_sessions(30);
        for (width, height) in [(140, 40), (80, 24), (24, 10), (20, 5)] {
            let mut picker = SessionPicker::new(&sessions, None, 0);
            for selected in [0, 15, 29, 0] {
                picker.selected = selected;
                let (_, hits) =
                    render_picker_with_hits(Rect::new(0, 0, width, height), &picker, &sessions);
                let outer = hits.modal_area.unwrap();
                let search = hits.session_search.unwrap();
                assert_eq!(search.height, 1);
                assert_eq!(hits.hit(search.x, search.y), Some(Hit::SessionSearch));
                assert!(
                    hits.session_picker_rows
                        .iter()
                        .any(|(_, index)| *index == selected)
                );
                for (rect, index) in &hits.session_picker_rows {
                    assert!(rect.right() < outer.right());
                    assert!(rect.bottom() < outer.bottom());
                    assert_eq!(
                        hits.hit(rect.x, rect.y),
                        Some(Hit::SessionPickerRow(*index))
                    );
                }
                assert_eq!(hits.hit(0, 0), None);
                if width == 140 {
                    assert_eq!(outer.width, 110);
                }
            }
        }
    }

    #[test]
    fn session_picker_content_rows_use_picker_indices_and_highlight_matches() {
        let sessions = picker_sessions(2);
        let mut picker = SessionPicker::new(&sessions, None, 0);
        picker.query = "命中".to_owned();
        picker.rows = vec![
            crate::session_picker::PickerRow {
                id: sessions[1].id.clone(),
                content: None,
            },
            crate::session_picker::PickerRow {
                id: sessions[0].id.clone(),
                content: Some("这里命中正文".to_owned()),
            },
        ];
        picker
            .previews
            .insert(sessions[1].id.to_string(), (1, "缓存预览".to_owned()));
        picker.selected = 1;
        picker.searching = true;
        let (terminal, hits) =
            render_picker_with_hits(Rect::new(0, 0, 120, 24), &picker, &sessions);
        let text = frame_text(&terminal);
        assert!(text.contains("正在深入搜索会话内容"), "{text}");
        assert!(text.contains("缓存预览"), "{text}");
        assert!(text.contains("这里命中正文"), "{text}");
        assert_eq!(
            hits.session_picker_rows
                .iter()
                .map(|(_, index)| *index)
                .collect::<Vec<_>>(),
            vec![0, 0, 1, 1]
        );
        let preview = hits.session_picker_rows[3].0;
        assert_eq!(
            terminal.backend().buffer()[(preview.x + 6, preview.y)].fg,
            Theme::current().amber
        );
        picker.searching = false;
        let (terminal, _) = render_picker_with_hits(Rect::new(0, 0, 120, 24), &picker, &sessions);
        assert!(frame_text(&terminal).contains("1 条结果"));
        picker.error = Some("测试错误".to_owned());
        let (terminal, _) = render_picker_with_hits(Rect::new(0, 0, 120, 24), &picker, &sessions);
        assert!(frame_text(&terminal).contains("内容搜索失败：测试错误"));
    }

    #[test]
    fn session_picker_empty_fullscreen_and_tiny_layouts_are_safe() {
        let picker = SessionPicker::new(&[], None, 0);
        let (terminal, hits) = render_picker_with_hits(Rect::new(0, 0, 80, 24), &picker, &[]);
        assert!(frame_text(&terminal).contains("没有匹配的会话"));
        assert!(hits.session_picker_rows.is_empty());
        let sessions = picker_sessions(1);
        let mut picker = SessionPicker::new(&sessions, None, 0);
        picker.fullscreen = true;
        let (_, hits) = render_picker_with_hits(Rect::new(0, 0, 80, 24), &picker, &sessions);
        assert_eq!(hits.modal_area.unwrap().width, 78);
        assert_eq!(hits.session_picker_rows.len(), 2);
        for (width, height) in [(19, 10), (20, 3), (20, 4)] {
            let (_, hits) =
                render_picker_with_hits(Rect::new(0, 0, width, height), &picker, &sessions);
            assert!(hits.session_picker_rows.is_empty());
        }
    }

    #[test]
    fn session_picker_minimized_has_only_window_controls() {
        let sessions = picker_sessions(1);
        let mut picker = SessionPicker::new(&sessions, None, 0);
        picker.minimized = true;
        let (terminal, hits) = render_picker_with_hits(Rect::new(0, 0, 80, 24), &picker, &sessions);
        assert!(hits.session_search.is_none());
        assert!(hits.session_picker_rows.is_empty());
        assert!(!frame_text(&terminal).contains("中文会话"));
        assert!(hits.traffic_lights.iter().all(Option::is_some));
    }

    #[test]
    fn shared_dialog_frame_keeps_controls_inside_the_border() {
        for (width, height, minimized) in [(80, 24, false), (24, 5, true), (20, 3, true)] {
            let area = Rect::new(0, 0, width, height);
            let outer = dialog_outer(area, 72, 17, false, minimized).unwrap();
            let backend = TestBackend::new(width, height);
            let mut terminal = Terminal::new(backend).unwrap();
            let mut hits = HitMap::default();
            let mut inner = Rect::default();
            terminal
                .draw(|frame| {
                    inner = paint_dialog_frame(
                        frame,
                        outer,
                        "测试对话框",
                        None,
                        &Theme::current(),
                        &mut hits,
                    );
                })
                .unwrap();
            assert!(outer.contains(ratatui::layout::Position::new(inner.x, inner.y)));
            for (index, expected) in [
                Hit::TrafficClose,
                Hit::TrafficMinimize,
                Hit::TrafficOpenBrowser,
            ]
            .into_iter()
            .enumerate()
            {
                let rect = hits.traffic_lights[index].unwrap();
                assert!(inner.contains(ratatui::layout::Position::new(rect.x, rect.y)));
                assert_eq!(hits.hit(rect.x, rect.y), Some(expected));
            }
        }
    }

    #[test]
    fn passport_dialog_is_centered_and_complete() {
        let dialog = PassportDialog {
            user_code: "ABCD-2345".to_owned(),
            verification_uri: "https://passport.bloret.net/oauth/device?user_code=ABCD-2345"
                .to_owned(),
            opened_browser: false,
        };
        let area = Rect::new(0, 0, 90, 30);
        let (lines, hits) = render_passport_with_hits(area, &dialog, None);
        let title_row = lines
            .iter()
            .position(|line| flatten(line).contains("BloretPassPort登录"))
            .expect("dialog title rendered");
        // The title row leads with a padding space, then the three dots
        // separated by single spaces. Offsets are relative to the dialog's
        // inner area (the whole-screen row also contains the left border).
        let inner_x = hits.traffic_lights[0]
            .expect("red hit area")
            .x
            .saturating_sub(1);
        let title_chars: Vec<char> = lines[title_row].chars().collect();
        let red_col = title_chars
            .iter()
            .position(|ch| *ch == '●')
            .expect("red dot glyph");
        assert_eq!(
            u16::try_from(red_col).unwrap_or(0),
            inner_x + 1,
            "one space inside the frame before the red dot"
        );
        assert_eq!(title_chars[red_col + 1], ' ');
        assert_eq!(title_chars[red_col + 2], '●');
        assert_eq!(title_chars[red_col + 3], ' ');
        assert_eq!(title_chars[red_col + 4], '●');
        let code_row = lines
            .iter()
            .position(|line| flatten(line).contains("ABCD-2345"))
            .expect("device code rendered");
        let link_row = lines
            .iter()
            .position(|line| flatten(line).contains("passport.bloret.net"))
            .expect("verification uri rendered");
        let hint_row = lines
            .iter()
            .position(|line| {
                let flat = flatten(line);
                flat.contains("隐藏对话框") && flat.contains("等待授权")
            })
            .expect("footer hint rendered");
        assert!(code_row > title_row);
        assert!(link_row > code_row);
        assert!(hint_row > link_row);
        // All three dots expose click targets, one column apart, on the title
        // row after the leading space.
        let dot_column = |index: usize| {
            hits.traffic_lights[index]
                .expect("traffic light hit area")
                .x
        };
        assert_eq!(dot_column(0), u16::try_from(red_col).unwrap_or(0));
        assert_eq!(dot_column(1), dot_column(0) + 2);
        assert_eq!(dot_column(2), dot_column(0) + 4);
        assert_eq!(
            hits.traffic_lights[0].unwrap().y,
            u16::try_from(title_row).unwrap_or(0)
        );
        // Centered horizontally: the top border's corner margins are symmetric.
        let frame_row = &lines[title_row - 1];
        // `find` returns a byte offset; these box glyphs are multi-byte UTF-8.
        let column = |needle: char| {
            frame_row
                .char_indices()
                .position(|(_, ch)| ch == needle)
                .expect("border corner")
        };
        let left = column('╭');
        let right = column('╮');
        assert_eq!(left, area.width as usize - right - 1);
    }

    #[test]
    fn traffic_lights_show_symbols_on_hover() {
        let dialog = PassportDialog {
            user_code: "ABCD-2345".to_owned(),
            verification_uri: "https://passport.bloret.net".to_owned(),
            opened_browser: false,
        };
        let area = Rect::new(0, 0, 70, 20);
        let (lines, hits) = render_passport_with_hits(area, &dialog, None);
        let red = hits.traffic_lights[0].expect("red hit area");
        let row_chars = |line: &str| -> Vec<char> { line.chars().collect() };
        // No hover: plain dots.
        assert_eq!(row_chars(&lines[red.y as usize])[red.x as usize], '●');
        // Hovering the red dot swaps its glyph for the close symbol.
        let (lines, _) = render_passport_with_hits(area, &dialog, Some((red.x, red.y)));
        let chars = row_chars(&lines[red.y as usize]);
        assert_eq!(chars[red.x as usize], '✕', "red shows ✕ on hover");
        assert_eq!(chars[red.x as usize + 2], '●', "yellow stays a dot");
        assert_eq!(chars[red.x as usize + 4], '●', "green stays a dot");
        // Hovering the green dot shows the fullscreen plus.
        let green = hits.traffic_lights[2].expect("green hit area");
        let (lines, _) = render_passport_with_hits(area, &dialog, Some((green.x, green.y)));
        let chars = row_chars(&lines[green.y as usize]);
        assert_eq!(chars[green.x as usize], '+', "green shows + on hover");
    }

    #[test]
    fn run_failure_summary_renders_red_wrapped_and_copiable() {
        let error = "run failed: provider error: HTTP 401 · 模型请求被拒绝，请检查 API Key 或额度，详情见服务日志";
        let projection = {
            let mut p = SessionProjection::new();
            p.transcript.push(TranscriptItem::User {
                text: "测试请求".to_owned(),
                event_id: blora_types::EventId::generate(),
                attachments: Vec::new(),
            });
            p.transcript.push(TranscriptItem::System {
                summary: error.to_owned(),
                event_id: blora_types::EventId::generate(),
            });
            p.transcript.push(TranscriptItem::System {
                summary: "task completed: ok".to_owned(),
                event_id: blora_types::EventId::generate(),
            });
            p
        };
        let theme = Theme::dark();
        let rendered = transcript_lines(&projection, None, false, true, 48, "you", &theme);
        // Wrapped error occupies several rows; the trailing detail must be
        // visible instead of clipped off the edge. Joining without newlines
        // merges the wrapped continuation rows.
        // Drop the 2-space gutter spans before joining continuation rows.
        let joined: String = rendered
            .lines
            .iter()
            .map(|line| {
                line.spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect::<String>()
                    .trim_start()
                    .to_owned()
            })
            .collect::<Vec<_>>()
            .join("");
        assert!(joined.contains("详情见服务日志"), "{joined}");
        // Every error row is painted with the theme's error color. Rows are
        // located by the rendered error start index rather than by text
        // fragments, so wrapped continuation rows are all covered.
        let plain = crate::view::plain_transcript_lines(&rendered.lines);
        let error_start = plain
            .iter()
            .position(|line| line.trim_start().starts_with("run failed:"))
            .expect("error start row");
        let error_end = plain
            .iter()
            .position(|line| line.contains("task completed"))
            .expect("non-error row after the error");
        assert!(error_end > error_start, "{plain:?}");
        for line in &rendered.lines[error_start..error_end - 1] {
            assert!(
                line.spans
                    .iter()
                    .any(|span| span.style.fg == Some(theme.rust)),
                "error row must be red: {line:?}"
            );
        }
        // The non-error summary following it stays muted.
        let note = rendered
            .lines
            .iter()
            .find(|line| line.to_string().contains("task completed"))
            .expect("note row");
        assert!(
            note.spans
                .iter()
                .all(|span| span.style.fg != Some(theme.rust)),
            "non-error row must not be red: {note:?}"
        );
        // The copy source is the same wrapped rendered rows: joining the
        // gutter-trimmed error rows without newlines restores the full
        // error text, and a cell-wise drag over those rows copies it whole.
        let copied = crate::selection::copied_text(&rendered.lines);
        let rejoined: String = copied[error_start..error_end - 1]
            .iter()
            .map(|line| line.trim_start())
            .collect::<Vec<_>>()
            .join("");
        assert_eq!(rejoined, error, "{copied:?}");
        let selected = crate::selection::selected_text(
            &copied,
            Rect::new(0, 0, 48, 20),
            crate::selection::Selection {
                start: (0, error_start as u16),
                end: (48, (error_end - 2) as u16),
            },
            0,
            0,
        );
        // Wrapping splits words across rows, so the copied selection keeps
        // row breaks. Removing them restores the complete error message.
        let selected_joined: String = selected
            .lines()
            .map(|line| line.trim_start())
            .collect::<Vec<_>>()
            .join("");
        assert_eq!(selected_joined, error, "{selected:?}");
    }

    #[test]
    fn imagine_transcript_lists_saved_images_and_failures() {
        let mut projection = SessionProjection::new();
        projection.session = Some(blora_session::SessionRecord {
            id: blora_types::SessionId::generate(),
            title: None,
            workspace_path: "/tmp".to_owned(),
            mode: Mode::Imagine,
            status: blora_types::SessionStatus::Active,
            parent_session_id: None,
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        });
        let hash = "a".repeat(64);
        projection.transcript.push(TranscriptItem::User {
            text: "一张珊瑚壁纸\n画幅 16:9，张数 1".to_owned(),
            event_id: blora_types::EventId::generate(),
            attachments: Vec::new(),
        });
        projection.transcript.push(TranscriptItem::Tool {
            name: "generate_image".to_owned(),
            status: "completed".to_owned(),
            event_id: blora_types::EventId::generate(),
            arguments: None,
            output: Some(format!(".blora/images/sess/{hash}.png image/png 1x1")),
            call_id: None,
            attachments: Vec::new(),
        });
        projection.transcript.push(TranscriptItem::Tool {
            name: "generate_image".to_owned(),
            status: "failed".to_owned(),
            event_id: blora_types::EventId::generate(),
            arguments: None,
            output: Some("image API HTTP 401".to_owned()),
            call_id: None,
            attachments: Vec::new(),
        });
        let rendered =
            transcript_lines(&projection, None, false, true, 78, "you", &Theme::current());
        let text = rendered
            .lines
            .iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("已生成"));
        assert!(text.contains("一张珊瑚壁纸"));
        assert!(text.contains(".blora/images/sess/"));
        assert!(text.contains("HTTP 401"));
        assert!(!text.contains("you"));
    }

    #[test]
    fn shared_conversation_matches_main_for_roles_tools_streaming_and_scroll() {
        let mut projection = SessionProjection::new();
        projection.transcript.push(TranscriptItem::User {
            text: "用户 **Markdown**".into(),
            event_id: blora_types::EventId::generate(),
            attachments: Vec::new(),
        });
        projection.transcript.push(TranscriptItem::Tool {
            name: "read_file".into(),
            status: "completed".into(),
            event_id: blora_types::EventId::generate(),
            arguments: None,
            output: None,
            call_id: None,
            attachments: Vec::new(),
        });
        let event = blora_events::EventEnvelope::stamped(
            blora_events::NewEvent::new(
                blora_types::SessionId::generate(),
                blora_events::KnownPayload::AssistantDelta(blora_events::AssistantDelta {
                    text: "流式 **正文**".into(),
                }),
            ),
            1,
        )
        .unwrap();
        projection.apply(&event).unwrap();
        let sidebar = SidebarState::default();
        let mut model = sidebar_model(&[], &sidebar);
        model.projection = Some(&projection);
        model.running = true;
        for roles in [false, true] {
            for hide in [false, true] {
                for scroll in [0, 2, 100] {
                    model.message_roles = roles;
                    model.hide_tools = hide;
                    model.scroll = scroll;
                    let mut main = Terminal::new(TestBackend::new(36, 8)).unwrap();
                    let mut side = Terminal::new(TestBackend::new(36, 8)).unwrap();
                    let mut hits = HitMap::default();
                    let mut rows = Vec::new();
                    main.draw(|frame| {
                        render_transcript(
                            frame,
                            Rect::new(0, 0, 36, 8),
                            &model,
                            &Theme::current(),
                            &mut hits,
                            &mut TranscriptCache::default(),
                        )
                    })
                    .unwrap();
                    side.draw(|frame| {
                        rows = crate::conversation::render_transcript(
                            frame,
                            inset(Rect::new(0, 0, 36, 8)),
                            &model,
                            &Theme::current(),
                            &mut TranscriptCache::default(),
                        )
                    })
                    .unwrap();
                    assert_eq!(main.backend().buffer(), side.backend().buffer());
                    assert_eq!(hits.tool_summary_rows, rows);
                    if hide {
                        assert!(rows.is_empty());
                    }
                }
            }
        }
    }

    #[test]
    fn side_tool_summary_hit_keeps_session_owner() {
        let owner = blora_types::SessionId::generate();
        let mut hits = HitMap::default();
        hits.tool_summary_rows = vec![(Rect::new(1, 1, 10, 1), vec![0])];
        hits.side_tool_summary_rows = vec![(Rect::new(40, 1, 10, 1), owner.clone(), vec![0])];
        assert_eq!(hits.hit(1, 1), Some(Hit::ToolSummary(vec![0])));
        assert_eq!(hits.hit(40, 1), Some(Hit::SideToolSummary(owner, vec![0])));
        assert_eq!(hits.hit(50, 1), None);
    }

    #[test]
    fn message_role_toggle_updates_cached_history_and_streaming() {
        let mut projection = SessionProjection::new();
        projection.transcript.push(TranscriptItem::User {
            text: "用户正文".to_owned(),
            event_id: blora_types::EventId::generate(),
            attachments: Vec::new(),
        });
        projection.transcript.push(TranscriptItem::Assistant {
            text: "**助手正文**".to_owned(),
            event_id: blora_types::EventId::generate(),
        });
        let event = blora_events::EventEnvelope::stamped(
            blora_events::NewEvent::new(
                blora_types::SessionId::generate(),
                blora_events::KnownPayload::AssistantDelta(blora_events::AssistantDelta {
                    text: "流式正文".to_owned(),
                }),
            ),
            1,
        )
        .unwrap();
        projection.apply(&event).unwrap();
        for width in [20, 80] {
            let theme = Theme::dark();
            let mut cache = TranscriptCache::default();
            cache.ensure(
                &projection,
                "session",
                None,
                false,
                true,
                width,
                "you",
                &theme,
            );
            assert!(
                cache
                    .lines
                    .iter()
                    .any(|line| line.to_string().contains("● you"))
            );
            cache.ensure(
                &projection,
                "session",
                None,
                false,
                false,
                width,
                "you",
                &theme,
            );
            assert_eq!(cache.rebuilds(), 2);
            let text = cache
                .lines
                .iter()
                .map(|line| line.to_string())
                .collect::<Vec<_>>()
                .join("\n");
            for body in ["用户正文", "助手正文", "流式正文"] {
                assert!(text.contains(body), "{text}");
            }
            for label in ["┃", "you", "Blora", "blora"] {
                assert!(!text.contains(label), "{text}");
            }
            assert!(cache.live_visible);
            cache.ensure(
                &projection,
                "session",
                None,
                false,
                true,
                width,
                "you",
                &theme,
            );
            assert_eq!(cache.rebuilds(), 3);
            assert!(
                cache
                    .lines
                    .iter()
                    .any(|line| line.to_string().contains("✦ Blora"))
            );
        }
    }

    #[test]
    fn tool_summary_click_target_covers_only_the_visible_text() {
        let mut projection = SessionProjection::new();
        for name in ["search", "read_file"] {
            projection.transcript.push(TranscriptItem::Tool {
                name: name.to_owned(),
                status: "completed".to_owned(),
                event_id: blora_types::EventId::generate(),
                arguments: None,
                output: None,
                call_id: None,
                attachments: Vec::new(),
            });
        }
        let area = Rect::new(4, 5, 80, 8);
        let rendered =
            transcript_lines(&projection, None, false, true, 78, "you", &Theme::current());
        let rows = tool_summary_hit_rows(&rendered.marks, rendered.lines.len(), area, 0);
        assert_eq!(rows.len(), 1);
        let (target, indices) = &rows[0];
        assert_eq!(indices, &vec![0, 1]);
        assert_eq!(target.x, area.x + 3);
        assert_eq!(
            target.width as usize,
            blora_session::summarize_tool_run(
                &projection.transcript.iter().collect::<Vec<_>>(),
                false
            )
            .width()
        );
        assert!(target.width < area.width - 2);
        let mut hits = HitMap::default();
        hits.tool_summary_rows = rows.clone();
        assert_eq!(
            hits.hit(target.x, target.y),
            Some(Hit::ToolSummary(vec![0, 1]))
        );
        assert_ne!(
            hits.hit(area.x, target.y),
            Some(Hit::ToolSummary(vec![0, 1]))
        );
        assert_ne!(
            hits.hit(target.right(), target.y),
            Some(Hit::ToolSummary(vec![0, 1]))
        );
        let scrolled = rendered.lines.len() + 12;
        assert!(tool_summary_hit_rows(&rendered.marks, scrolled, area, 0).is_empty());
    }

    #[test]
    fn reasoning_and_tools_fold_into_one_activity_line() {
        let mut projection = SessionProjection::new();
        projection.transcript.push(TranscriptItem::Reasoning {
            text: "先看看项目结构".to_owned(),
            event_id: blora_types::EventId::generate(),
        });
        projection.transcript.push(TranscriptItem::Tool {
            name: "search".to_owned(),
            status: "completed".to_owned(),
            event_id: blora_types::EventId::generate(),
            arguments: Some("{\"pattern\":\"foo\"}".to_owned()),
            output: None,
            call_id: None,
            attachments: Vec::new(),
        });
        let area = Rect::new(0, 0, 78, 8);
        let rendered =
            transcript_lines(&projection, None, false, true, 78, "you", &Theme::current());
        let text = rendered
            .lines
            .iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        assert_eq!(rendered.lines.len(), 1, "{text}");
        assert!(text.contains("搜索了 1 次"), "{text}");
        assert!(text.contains("思考过程 7 字"), "{text}");
        let rows = tool_summary_hit_rows(&rendered.marks, rendered.lines.len(), area, 0);
        assert_eq!(rows.len(), 1, "{text}");
        assert_eq!(rows[0].1, vec![1]);
    }

    #[test]
    fn transcript_cache_keeps_layout_until_content_inputs_change() {
        let mut projection = SessionProjection::new();
        projection.transcript.push(TranscriptItem::User {
            text: "hello".to_owned(),
            event_id: blora_types::EventId::generate(),
            attachments: Vec::new(),
        });
        let theme = Theme::current();
        let mut cache = TranscriptCache::default();
        cache.ensure(&projection, "ses_a", None, false, true, 40, "you", &theme);
        assert_eq!(cache.rebuilds(), 1);
        cache.ensure(&projection, "ses_a", None, false, true, 40, "you", &theme);
        assert_eq!(cache.rebuilds(), 1);
        cache.ensure(&projection, "ses_a", None, false, true, 80, "you", &theme);
        assert_eq!(cache.rebuilds(), 2);

        let session = blora_types::SessionId::generate();
        let event = blora_events::EventEnvelope::stamped(
            blora_events::NewEvent::new(
                session,
                blora_events::KnownPayload::AssistantDelta(blora_events::AssistantDelta {
                    text: "Hi".to_owned(),
                }),
            ),
            1,
        )
        .unwrap();
        projection.apply(&event).unwrap();
        cache.ensure(&projection, "ses_a", None, false, true, 80, "you", &theme);
        assert_eq!(cache.rebuilds(), 3);
        assert!(cache.live_visible);
        cache.ensure(&projection, "ses_a", None, false, true, 80, "you", &theme);
        assert_eq!(cache.rebuilds(), 3);
    }

    #[test]
    fn tool_dialog_controls_take_priority_over_background_tool_rows() {
        let area = Rect::new(0, 0, 80, 24);
        let backend = TestBackend::new(area.width, area.height);
        let mut terminal = Terminal::new(backend).unwrap();
        let dialog = ToolDialog::new(Vec::new());
        let mut hits = HitMap::default();
        terminal
            .draw(|frame| {
                hits = render_tool_dialog(frame, area, &dialog, None, &Theme::current());
            })
            .unwrap();
        for (index, expected) in [
            Hit::TrafficClose,
            Hit::TrafficMinimize,
            Hit::TrafficOpenBrowser,
        ]
        .into_iter()
        .enumerate()
        {
            let rect = hits.traffic_lights[index].expect("window control hit area");
            hits.tool_summary_rows.push((rect, vec![0]));
            assert_eq!(hits.hit(rect.x, rect.y), Some(expected));
        }
    }

    #[test]
    fn tool_dialog_renders_selection_status_and_argument_preview() {
        let area = Rect::new(0, 0, 90, 24);
        let backend = TestBackend::new(area.width, area.height);
        let mut terminal = Terminal::new(backend).unwrap();
        let dialog = ToolDialog::new(vec![
            ToolCallDetail {
                name: "read_file".to_owned(),
                status: "completed".to_owned(),
                arguments: Some(r#"{"path":"crates/blora-tui/src/lib.rs"}"#.to_owned()),
                output: None,
            },
            ToolCallDetail {
                name: "shell".to_owned(),
                status: "failed".to_owned(),
                arguments: Some(r#"{"command":"cargo test"}"#.to_owned()),
                output: None,
            },
        ]);
        let mut hits = HitMap::default();
        terminal
            .draw(|frame| {
                hits = render_tool_dialog(frame, area, &dialog, None, &Theme::current());
            })
            .unwrap();
        let text = frame_text(&terminal);
        assert!(text.contains("详细工具调用"), "{text}");
        assert!(text.contains("▸"), "{text}");
        assert!(text.contains("✓"), "{text}");
        assert!(text.contains("读取文件"), "{text}");
        assert!(text.contains("已完成"), "{text}");
        assert!(text.contains("crates/blora-tui/src/lib.rs"), "{text}");
        assert!(text.contains("✕"), "{text}");
        assert!(text.contains("执行命令"), "{text}");
        assert!(text.contains("失败"), "{text}");
        assert!(text.contains("cargo test"), "{text}");
        assert!(text.contains("Enter 查看详情"), "{text}");
        assert_eq!(hits.tool_detail_rows.len(), 2);
        assert!(
            hits.tool_detail_rows
                .iter()
                .all(|(rect, _)| rect.height == 2)
        );
    }

    #[test]
    fn tool_detail_dialog_renders_status_and_missing_output_placeholder() {
        let area = Rect::new(0, 0, 90, 24);
        let backend = TestBackend::new(area.width, area.height);
        let mut terminal = Terminal::new(backend).unwrap();
        let dialog = ToolDetailDialog::new(ToolCallDetail {
            name: "shell".to_owned(),
            status: "failed".to_owned(),
            arguments: Some(r#"{"command":"false"}"#.to_owned()),
            output: None,
        });
        terminal
            .draw(|frame| {
                render_tool_detail_dialog(frame, area, &dialog, None, &Theme::current());
            })
            .unwrap();
        let text = frame_text(&terminal);
        assert!(text.contains("工具调用详情"), "{text}");
        assert!(text.contains("✕ 失败"), "{text}");
        assert!(text.contains("命令"), "{text}");
        assert!(text.contains("false"), "{text}");
        assert!(text.contains("（暂无输出）"), "{text}");
        assert!(text.contains("Esc 返回"), "{text}");
    }

    #[test]
    fn traffic_lights_resolve_to_hits() {
        let dialog = PassportDialog {
            user_code: "ABCD-2345".to_owned(),
            verification_uri: "https://passport.bloret.net".to_owned(),
            opened_browser: false,
        };
        let area = Rect::new(0, 0, 70, 20);
        let (_, hits) = render_passport_with_hits(area, &dialog, None);
        let cases: [(usize, Hit); 3] = [
            (0, Hit::TrafficClose),
            (1, Hit::TrafficMinimize),
            (2, Hit::TrafficOpenBrowser),
        ];
        for (index, expected) in cases {
            let rect = hits.traffic_lights[index].expect("hit area");
            assert_eq!(
                hits.hit(rect.x, rect.y),
                Some(expected),
                "dot {index} resolves"
            );
        }
    }

    #[test]
    fn passport_dialog_survives_narrow_screens() {
        let dialog = PassportDialog {
            user_code: "ABCD-2345".to_owned(),
            verification_uri: "https://passport.bloret.net".to_owned(),
            opened_browser: true,
        };
        // Too small: nothing drawn, no panic.
        let lines = render_passport(Rect::new(0, 0, 16, 4), &dialog);
        assert!(lines.iter().all(|line| line.trim().is_empty()));
        // Small but sufficient: the browser-opened status replaces 等待授权.
        let lines = render_passport(Rect::new(0, 0, 70, 20), &dialog);
        assert!(
            lines
                .iter()
                .any(|line| flatten(line).contains("已打开浏览器"))
        );
    }

    #[test]
    fn splits_dialog_rows_evenly_with_remainder_on_top() {
        let inner = Rect::new(3, 2, 40, 7);
        let rows = split_dialog_rows(inner, 5);
        let total: u16 = rows.iter().map(|row| row.height).sum();
        assert_eq!(total, 7);
        // 7 rows over 5 slots: the first two get the extra row.
        assert_eq!(rows[0].height, 2);
        assert_eq!(rows[1].height, 2);
        assert!(rows[2..].iter().all(|row| row.height == 1));
        for (index, row) in rows.iter().enumerate() {
            let expected_y = inner.y + rows[..index].iter().map(|row| row.height).sum::<u16>();
            assert_eq!(row.y, expected_y);
            assert_eq!(row.x, inner.x);
            assert_eq!(row.width, inner.width);
        }
    }

    fn sample_provider_dialog() -> ProviderDialog {
        ProviderDialog {
            options: vec![
                ProviderOption {
                    id: "blora".to_owned(),
                    display: "Bloret PassPort".to_owned(),
                    hint: "默认 · 200 次/天".to_owned(),
                    available: true,
                    models: vec![ModelOption {
                        id: "blora".to_owned(),
                        display: "Blora".to_owned(),
                        hint: String::new(),
                        selectable: true,
                        team_id: None,
                        provider_id: None,
                        price_hint: String::new(),
                        performance_hint: String::new(),
                        description: String::new(),
                        starred: false,
                        model: None,
                    }],
                },
                ProviderOption {
                    id: "openai".to_owned(),
                    display: "OpenAI".to_owned(),
                    hint: "已保存".to_owned(),
                    available: false,
                    models: vec![ModelOption {
                        id: "gpt-4o-mini".to_owned(),
                        display: "gpt-4o-mini".to_owned(),
                        hint: String::new(),
                        selectable: true,
                        team_id: None,
                        provider_id: None,
                        price_hint: String::new(),
                        performance_hint: String::new(),
                        description: String::new(),
                        starred: false,
                        model: None,
                    }],
                },
                ProviderOption {
                    id: blora_catalog::ADD_PROVIDER_ID.to_owned(),
                    display: "+ 添加供应商".to_owned(),
                    hint: "从 models.dev 接入".to_owned(),
                    available: true,
                    models: Vec::new(),
                },
            ],
            crew_library: None,
            crew_team_selected: 0,
            crew_provider_selected: 0,
            crew_model_selected: 0,
            crew_nav: CrewNav::Teams,
            crew_filter: String::new(),
            selected: 0,
            search: String::new(),
            search_cursor: 0,
            loading: false,
            error: None,
            pane: ProviderPane::Providers,
            model_selected: 0,
            confirmation: None,
            fullscreen: false,
            minimized: false,
        }
    }

    #[test]
    fn provider_dialog_renders_rows_and_marks_selection() {
        let dialog = sample_provider_dialog();
        let area = Rect::new(0, 0, 80, 24);
        let (lines, hits) = render_provider_with_hits(area, &dialog, None);
        assert_eq!(hits.provider_rows.len(), 3, "one hit area per row");
        assert!(!hits.provider_model_rows.is_empty());
        let find_row = |needle: &str| {
            lines
                .iter()
                .position(|line| flatten(line).contains(needle))
                .unwrap_or_else(|| panic!("{needle} rendered"))
        };
        let title_row = find_row("选择供应商与模型");
        let blora_row = find_row("BloretPassPort");
        let openai_row = find_row("OpenAI");
        let add_row = find_row("+添加供应商");
        assert!(blora_row > title_row);
        assert!(openai_row > blora_row);
        assert!(add_row > openai_row);
        let marker_row = &lines[blora_row];
        assert!(
            marker_row.contains('❯'),
            "selected row has ❯, got {marker_row}"
        );
        assert!(
            lines.iter().all(|line| !flatten(line).contains("默认（")),
            "no synthetic default row"
        );
        let unavailable_row = &lines[openai_row + 1];
        assert!(
            flatten(unavailable_row).contains("不可用"),
            "unavailable provider is labeled, got {unavailable_row}"
        );
        for (rect, index) in &hits.provider_rows {
            assert_eq!(hits.hit(rect.x, rect.y), Some(Hit::ProviderRow(*index)));
        }
    }

    #[test]
    fn provider_headings_and_rows_stay_below_title_bar() {
        let dialog = sample_provider_dialog();
        for (width, height) in [(100, 30), (80, 24), (60, 16), (40, 24), (24, 10)] {
            let (lines, hits) =
                render_provider_with_hits(Rect::new(0, 0, width, height), &dialog, None);
            let title_y = hits.traffic_lights[0].unwrap().y;
            for (rect, index) in &hits.provider_rows {
                assert!(rect.y > title_y);
                assert_eq!(hits.hit(rect.x, rect.y), Some(Hit::ProviderRow(*index)));
            }
            for (rect, index) in &hits.provider_model_rows {
                assert!(rect.y > title_y);
                assert_eq!(
                    hits.hit(rect.x, rect.y),
                    Some(Hit::ProviderModelRow(*index))
                );
            }
            let title = flatten(&lines[usize::from(title_y)]);
            assert!(
                !title.contains("供应商选择"),
                "heading overlaps title: {title}"
            );
            assert!(
                !title.ends_with("模型模型"),
                "model heading overlaps title: {title}"
            );
            if width >= 80 {
                assert!(title.contains("选择供应商与模型·Blora原生设置"));
                let headings = flatten(&lines[usize::from(title_y + 1)]);
                assert!(headings.contains("供应商"));
                assert!(headings.contains("模型"));
            }
        }
    }

    #[test]
    fn provider_dialog_keeps_long_list_selection_visible() {
        let mut dialog = sample_provider_dialog();
        dialog.options[0].models = (0..30)
            .map(|index| ModelOption {
                id: format!("model-{index}"),
                display: format!("model-{index}"),
                hint: "很长的模型说明".repeat(20),
                selectable: true,
                team_id: None,
                provider_id: None,
                price_hint: String::new(),
                performance_hint: String::new(),
                description: String::new(),
                starred: false,
                model: None,
            })
            .collect();
        dialog.pane = ProviderPane::Models;
        dialog.model_selected = 29;
        for (width, height) in [(100, 30), (60, 16), (40, 12)] {
            let (lines, hits) =
                render_provider_with_hits(Rect::new(0, 0, width, height), &dialog, None);
            assert!(lines.iter().any(|line| flatten(line).contains("model-29")));
            let (rect, index) = hits.provider_model_rows.last().unwrap();
            assert_eq!(*index, 29);
            assert_eq!(hits.hit(rect.x, rect.y), Some(Hit::ProviderModelRow(29)));
            assert!(lines.iter().any(|line| line.contains('…')));
        }
    }

    fn sample_crewrouter_dialog() -> ProviderDialog {
        let mut dialog = sample_provider_dialog();
        dialog.options = vec![ProviderOption {
            id: "crewrouter".to_owned(),
            display: "CrewRouter".to_owned(),
            hint: "https://router.example".to_owned(),
            available: true,
            models: Vec::new(),
        }];
        dialog.selected = 0;
        dialog.crew_library = Some(
            serde_json::from_value(serde_json::json!({
                "teams": [
                    {"id":"alpha","name":"Alpha","description":"","is_personal":true,"is_default":true,"providers":[
                        {"id":"openai","name":"OpenAI","notes":"","enabled":true,"hidden":false,"model_count":3,"visible_model_count":3,"tags":["fast"],"models":[
                            {"id":"gpt-one","name":"GPT One","alias":"gpt-one","provider_id":"openai","provider_name":"OpenAI","team_id":"alpha","team_name":"Alpha","series":"balanced","description":"general model","input_price":0.5,"output_price":1.5,"test_ok":true,"test_latency_ms":120,"test_tokens_per_second":42.5,"is_hidden":false,"is_starred":true,"provider_enabled":true},
                            {"id":"gpt-two","name":"GPT Two","alias":"","provider_id":"openai","provider_name":"OpenAI","team_id":"alpha","team_name":"Alpha","series":"reasoning","description":"","input_price":2.0,"output_price":8.0,"test_ok":null,"is_hidden":false,"is_starred":false,"provider_enabled":true},
                            {"id":"gpt-deep","name":"GPT Deep","alias":"gpt-deep","provider_id":"openai","provider_name":"OpenAI","team_id":"alpha","team_name":"Alpha","series":"cheap","description":"","input_price":0.1,"output_price":0.2,"test_ok":null,"is_hidden":false,"is_starred":false,"provider_enabled":true}
                        ],"models_loaded":true}
                    ]},
                    {"id":"beta","name":"Beta","description":"","is_personal":false,"is_default":false,"providers":[]}
                ],
                "starred_models": [], "total_models": 3
            }))
            .unwrap(),
        );
        dialog.crew_nav = CrewNav::Teams;
        dialog
    }

    #[test]
    fn crewrouter_picker_renders_one_stage_with_breadcrumb_and_team_hits() {
        let dialog = sample_crewrouter_dialog();
        let (lines, hits) = render_provider_with_hits(Rect::new(0, 0, 100, 30), &dialog, None);
        let text = lines.iter().map(|line| flatten(line)).collect::<Vec<_>>();
        assert!(text.iter().any(|line| line.contains("CrewRouter·选择Team")));
        assert!(text.iter().any(|line| line.contains("Alpha")));
        assert!(text.iter().any(|line| line.contains("Beta")));
        assert!(text.iter().any(|line| line.contains("个人")));
        assert!(
            text.iter().all(|line| !line.contains("BloretPassPort")),
            "the provider column must not compete with the CrewRouter stage"
        );
        assert!(hits.provider_rows.is_empty());
        assert_eq!(hits.crew_team_rows.len(), 2);
        for (rect, index) in &hits.crew_team_rows {
            assert_eq!(hits.hit(rect.x, rect.y), Some(Hit::CrewTeamRow(*index)));
        }
    }

    #[test]
    fn crewrouter_model_stage_shows_filter_details_and_filtered_hits() {
        let mut dialog = sample_crewrouter_dialog();
        dialog.crew_nav = CrewNav::Models;
        let (lines, hits) = render_provider_with_hits(Rect::new(0, 0, 100, 30), &dialog, None);
        let text = lines.iter().map(|line| flatten(line)).collect::<Vec<_>>();
        assert!(
            text.iter()
                .any(|line| line.contains("CrewRouter›Alpha›OpenAI›选择模型"))
        );
        assert!(text.iter().any(|line| line.contains("筛选")));
        assert!(text.iter().any(|line| line.contains("gpt-one")));
        assert!(text.iter().any(|line| line.contains("gpt-two")));
        assert!(text.iter().any(|line| line.contains("gpt-deep")));
        assert!(
            text.iter()
                .all(|line| !line.contains("gpt-deep · gpt-deep"))
        );
        assert!(text.iter().any(|line| line.contains("$0.5")));
        assert!(text.iter().any(|line| line.contains("42.5t/s")));
        assert_eq!(hits.crew_model_rows.len(), 3);
        assert_eq!(
            hits.hit(hits.crew_model_rows[0].0.x, hits.crew_model_rows[0].0.y),
            Some(Hit::ProviderModelRow(0))
        );

        dialog.crew_filter = "two".to_owned();
        let (lines, hits) = render_provider_with_hits(Rect::new(0, 0, 100, 30), &dialog, None);
        let text = lines.iter().map(|line| flatten(line)).collect::<Vec<_>>();
        assert!(text.iter().any(|line| line.contains("gpt-two")));
        assert!(text.iter().all(|line| !line.contains("gpt-one")));
        assert_eq!(hits.crew_model_rows.len(), 1);
    }

    #[test]
    fn crewrouter_picker_exposes_clickable_back_control_after_team_stage() {
        let mut dialog = sample_crewrouter_dialog();
        let (_, team_hits) = render_provider_with_hits(Rect::new(0, 0, 100, 30), &dialog, None);
        assert!(team_hits.crew_back.is_none());

        for nav in [CrewNav::Providers, CrewNav::Models] {
            dialog.crew_nav = nav;
            let (lines, hits) = render_provider_with_hits(Rect::new(0, 0, 100, 30), &dialog, None);
            let back = hits.crew_back.expect("back control is clickable");
            assert_eq!(hits.hit(back.x, back.y), Some(Hit::CrewBack));
            assert!(
                lines.iter().any(|line| flatten(line).contains("返回")),
                "back label is rendered"
            );
        }
    }

    #[test]
    fn crewrouter_confirmation_exposes_clickable_confirm_and_cancel() {
        let mut dialog = sample_crewrouter_dialog();
        dialog.crew_nav = CrewNav::Models;
        dialog.confirmation = Some(RoutingConfirmation {
            model_id: "gpt-one".to_owned(),
            queue: vec!["gpt-one".to_owned(), "gpt-two".to_owned()],
            key_name: "work".to_owned(),
            key_id: "key-1".to_owned(),
            harness: None,
        });
        let (lines, hits) = render_provider_with_hits(Rect::new(0, 0, 100, 30), &dialog, None);
        let confirm = hits.provider_confirm.expect("confirm button is clickable");
        let cancel = hits.provider_cancel.expect("cancel button is clickable");
        assert_eq!(hits.hit(confirm.x, confirm.y), Some(Hit::ProviderConfirm));
        assert_eq!(hits.hit(cancel.x, cancel.y), Some(Hit::ProviderCancel));
        let text = lines.iter().map(|line| flatten(line)).collect::<Vec<_>>();
        assert!(text.iter().any(|line| line.contains("确认更新")));
        assert!(text.iter().any(|line| line.contains("取消")));
    }

    #[test]
    fn provider_dialog_hover_highlights_row() {
        let dialog = sample_provider_dialog();
        let area = Rect::new(0, 0, 80, 24);
        let (_, hits) = render_provider_with_hits(area, &dialog, None);
        let third = hits.provider_rows[1].0;
        let (lines, _) = render_provider_with_hits(area, &dialog, Some((third.x + 1, third.y)));
        let openai_row = lines
            .iter()
            .position(|line| flatten(line).contains("OpenAI"))
            .expect("openai row");
        // Hovering moves the ❯ marker to the hovered row.
        let marker_row = &lines[openai_row];
        assert!(
            marker_row.contains('❯'),
            "hovered row gets ❯, got {marker_row}"
        );
    }

    fn render_add_provider_with_hits(
        area: Rect,
        dialog: &AddProviderDialog,
        pointer: Option<(u16, u16)>,
    ) -> (Vec<String>, HitMap) {
        render_add_provider_with_hits_at_tick(area, dialog, pointer, 0)
    }

    fn render_add_provider_with_hits_at_tick(
        area: Rect,
        dialog: &AddProviderDialog,
        pointer: Option<(u16, u16)>,
        tick: u64,
    ) -> (Vec<String>, HitMap) {
        let backend = TestBackend::new(area.width, area.height);
        let mut terminal = Terminal::new(backend).unwrap();
        let mut hits = HitMap::default();
        terminal
            .draw(|frame| {
                hits = render_add_provider_dialog(
                    frame,
                    area,
                    dialog,
                    pointer,
                    &Theme::current(),
                    tick,
                );
            })
            .unwrap();
        let mut lines = Vec::new();
        for row in 0..area.height {
            let mut line = String::new();
            for col in 0..area.width {
                let cell = terminal
                    .backend()
                    .buffer()
                    .cell((col, row))
                    .cloned()
                    .unwrap_or_default();
                line.push_str(cell.symbol());
            }
            lines.push(line);
        }
        (lines, hits)
    }

    #[test]
    fn crewrouter_setup_dialog_stays_compact_across_steps() {
        let area = Rect::new(0, 0, 100, 30);
        for step in [
            AddProviderStep::Catalog,
            AddProviderStep::CustomId,
            AddProviderStep::CustomBase,
            AddProviderStep::ApiKey,
        ] {
            let dialog = AddProviderDialog {
                step,
                catalog: Vec::new(),
                selected: 0,
                filter: String::new(),
                custom_id: "crewrouter".into(),
                custom_base: String::new(),
                api_key: String::new(),
                auth_mode: CrewAuthMode::Choose,
                cancel_token: None,
                device_code: None,
                oauth_waiting: false,
                format: blora_catalog::MessageFormat::Openai,
                preview_models: Vec::new(),
                resolved_base: String::new(),
                error: None,
                loading: false,
                fullscreen: false,
                minimized: false,
            };
            let (_, hits) = render_add_provider_with_hits(area, &dialog, None);
            let modal = hits.modal_area.expect("modal frame");
            assert_eq!(modal.height, 15, "{step:?} height");
            assert!(
                modal.width < 64,
                "CrewRouter dialog should be narrower than generic wizard"
            );
        }
    }

    #[test]
    fn add_provider_lists_custom_first() {
        let dialog = AddProviderDialog {
            step: AddProviderStep::Catalog,
            catalog: vec![blora_catalog::CatalogEntry {
                id: "openai".to_owned(),
                name: "OpenAI".to_owned(),
                api: Some("https://api.openai.com/v1".to_owned()),
                env: vec!["OPENAI_API_KEY".to_owned()],
                npm: Some("@ai-sdk/openai".to_owned()),
                models: Vec::new(),
            }],
            selected: 0,
            filter: String::new(),
            custom_id: String::new(),
            custom_base: String::new(),
            api_key: String::new(),
            auth_mode: CrewAuthMode::Choose,
            cancel_token: None,
            device_code: None,
            oauth_waiting: false,
            format: blora_catalog::MessageFormat::Openai,
            preview_models: Vec::new(),
            resolved_base: String::new(),
            error: None,
            loading: false,
            fullscreen: false,
            minimized: false,
        };
        let (lines, hits) = render_add_provider_with_hits(Rect::new(0, 0, 80, 24), &dialog, None);
        assert!(
            lines
                .iter()
                .any(|line| flatten(line).contains("+列表中没有我想要的供应商"))
        );
        assert!(hits.add_provider_rows.len() >= 2);
        assert_eq!(
            hits.hit(hits.add_provider_rows[0].0.x, hits.add_provider_rows[0].0.y),
            Some(Hit::AddProviderRow(0))
        );
    }

    #[test]
    fn add_provider_loading_shows_animated_spinner() {
        let dialog = AddProviderDialog {
            step: AddProviderStep::Catalog,
            catalog: Vec::new(),
            selected: 0,
            filter: String::new(),
            custom_id: String::new(),
            custom_base: String::new(),
            api_key: String::new(),
            auth_mode: CrewAuthMode::Choose,
            cancel_token: None,
            device_code: None,
            oauth_waiting: false,
            format: blora_catalog::MessageFormat::Openai,
            preview_models: Vec::new(),
            resolved_base: String::new(),
            error: None,
            loading: true,
            fullscreen: false,
            minimized: false,
        };
        let (first, _) = render_add_provider_with_hits(Rect::new(0, 0, 80, 24), &dialog, None);
        let mut next = None;
        for tick in 1..40 {
            let (lines, _) =
                render_add_provider_with_hits_at_tick(Rect::new(0, 0, 80, 24), &dialog, None, tick);
            if lines != first {
                next = Some(lines);
                break;
            }
        }
        let first_text = first.iter().map(|line| flatten(line)).collect::<String>();
        let next_text = next
            .expect("spinner frame should change")
            .iter()
            .map(|line| flatten(line))
            .collect::<String>();
        assert!(first_text.contains("正在加载供应商列表"));
        assert_ne!(first_text, next_text);
    }

    #[test]
    fn add_provider_filter_narrows_catalog() {
        let mut dialog = AddProviderDialog {
            step: AddProviderStep::Catalog,
            catalog: vec![
                blora_catalog::CatalogEntry {
                    id: "openai".to_owned(),
                    name: "AcmeAI".to_owned(),
                    api: None,
                    env: Vec::new(),
                    npm: None,
                    models: vec![blora_catalog::CatalogModel {
                        id: "gpt-4o".to_owned(),
                        name: "GPT-4o".to_owned(),
                        context: None,
                    }],
                },
                blora_catalog::CatalogEntry {
                    id: "deepseek".to_owned(),
                    name: "DeepSeek".to_owned(),
                    api: None,
                    env: Vec::new(),
                    npm: None,
                    models: Vec::new(),
                },
            ],
            selected: 1,
            filter: "deep".to_owned(),
            custom_id: String::new(),
            custom_base: String::new(),
            api_key: String::new(),
            auth_mode: CrewAuthMode::Choose,
            cancel_token: None,
            device_code: None,
            oauth_waiting: false,
            format: blora_catalog::MessageFormat::Openai,
            preview_models: Vec::new(),
            resolved_base: String::new(),
            error: None,
            loading: false,
            fullscreen: false,
            minimized: false,
        };
        dialog.clamp_catalog_selected();
        let (lines, _) = render_add_provider_with_hits(Rect::new(0, 0, 80, 24), &dialog, None);
        let joined: String = lines.iter().map(|line| flatten(line)).collect();
        assert!(
            joined.contains("DeepSeek"),
            "filtered catalog keeps DeepSeek"
        );
        assert!(
            !joined.contains("AcmeAI"),
            "filtered catalog hides AcmeAI, got {joined}"
        );
        assert!(joined.contains("筛选"));
    }

    #[test]
    fn add_provider_review_lists_models_and_base() {
        let dialog = AddProviderDialog {
            step: AddProviderStep::Review,
            catalog: Vec::new(),
            selected: 0,
            filter: String::new(),
            custom_id: "crewrouter".to_owned(),
            custom_base: "https://router.bloret.net".to_owned(),
            api_key: "sk-test".to_owned(),
            auth_mode: CrewAuthMode::Choose,
            cancel_token: None,
            device_code: None,
            oauth_waiting: false,
            loading: false,
            format: blora_catalog::MessageFormat::Openai,
            preview_models: vec![
                blora_catalog::CatalogModel {
                    id: "fusion".to_owned(),
                    name: "fusion".to_owned(),
                    context: None,
                },
                blora_catalog::CatalogModel {
                    id: "crew-router".to_owned(),
                    name: "crew-router".to_owned(),
                    context: None,
                },
            ],
            resolved_base: "https://router.bloret.net/v1".to_owned(),
            error: None,
            fullscreen: false,
            minimized: false,
        };
        let (lines, _) = render_add_provider_with_hits(Rect::new(0, 0, 80, 24), &dialog, None);
        let joined: String = lines.iter().map(|line| flatten(line)).collect();
        assert!(joined.contains("https://router.bloret.net/v1"));
        assert!(joined.contains("fusion"));
        assert!(joined.contains("OpenAIChatCompletions"));
        assert!(joined.contains("enter保存"));
    }

    #[test]
    fn add_provider_review_hover_does_not_cycle_format() {
        let dialog = AddProviderDialog {
            step: AddProviderStep::Review,
            catalog: Vec::new(),
            selected: 0,
            filter: String::new(),
            custom_id: "crewrouter".to_owned(),
            custom_base: "https://router.bloret.net".to_owned(),
            api_key: "sk-test".to_owned(),
            auth_mode: CrewAuthMode::Choose,
            cancel_token: None,
            device_code: None,
            oauth_waiting: false,
            loading: false,
            format: blora_catalog::MessageFormat::Openai,
            preview_models: Vec::new(),
            resolved_base: "https://router.bloret.net/v1".to_owned(),
            error: None,
            fullscreen: false,
            minimized: false,
        };
        let (lines, hits) = render_add_provider_with_hits(Rect::new(0, 0, 80, 24), &dialog, None);
        assert_eq!(hits.add_provider_formats.len(), 2);
        let (left, left_delta) = hits.add_provider_formats[0];
        let (right, right_delta) = hits.add_provider_formats[1];
        assert_eq!((left_delta, right_delta), (-1, 1));
        assert_eq!(hits.hit(left.x, left.y), Some(Hit::AddProviderFormat(-1)));
        assert_eq!(hits.hit(right.x, right.y), Some(Hit::AddProviderFormat(1)));
        // The label between the arrows must not be a hit target: hovering the
        // row used to cycle the format and refetch models on every move.
        let label_x = left.x + 2;
        assert_eq!(hits.hit(label_x, left.y), None);
        assert!(
            lines
                .iter()
                .map(|line| flatten(line))
                .any(|line| line.contains("格式") && line.contains("OpenAIChatCompletions")),
            "format row still renders its label"
        );
    }

    #[test]
    fn crewrouter_wizard_exposes_clickable_actions_across_steps() {
        let mut dialog = AddProviderDialog {
            step: AddProviderStep::CustomBase,
            catalog: Vec::new(),
            selected: 0,
            filter: String::new(),
            custom_id: "crewrouter".to_owned(),
            custom_base: "https://crewrouter.com".to_owned(),
            api_key: String::new(),
            auth_mode: CrewAuthMode::Choose,
            cancel_token: None,
            device_code: None,
            oauth_waiting: false,
            loading: false,
            format: blora_catalog::MessageFormat::Openai,
            preview_models: Vec::new(),
            resolved_base: String::new(),
            error: None,
            fullscreen: false,
            minimized: false,
        };
        let (_, base_hits) = render_add_provider_with_hits(Rect::new(0, 0, 80, 24), &dialog, None);
        assert!(
            base_hits
                .add_provider_actions
                .iter()
                .any(|(r, a)| *a == AddProviderAction::Next
                    && base_hits.hit(r.x, r.y)
                        == Some(Hit::AddProviderAction(AddProviderAction::Next)))
        );
        assert!(
            base_hits
                .add_provider_actions
                .iter()
                .any(|(r, a)| *a == AddProviderAction::Back
                    && base_hits.hit(r.x, r.y)
                        == Some(Hit::AddProviderAction(AddProviderAction::Back)))
        );

        dialog.step = AddProviderStep::ApiKey;
        let (_, auth_hits) = render_add_provider_with_hits(Rect::new(0, 0, 80, 24), &dialog, None);
        for expected in [
            AddProviderAction::ChooseOAuth,
            AddProviderAction::ChooseApiKey,
            AddProviderAction::Back,
        ] {
            let rect = auth_hits
                .add_provider_actions
                .iter()
                .find(|(_, action)| *action == expected)
                .map(|(rect, _)| *rect)
                .expect("expected clickable action");
            assert_eq!(
                auth_hits.hit(rect.x, rect.y),
                Some(Hit::AddProviderAction(expected))
            );
        }
    }

    #[test]
    fn add_provider_long_error_wraps_instead_of_clipping() {
        let dialog = AddProviderDialog {
            step: AddProviderStep::Review,
            catalog: Vec::new(),
            selected: 0,
            filter: String::new(),
            custom_id: "crewrouter".to_owned(),
            custom_base: "https://router.bloret.net".to_owned(),
            api_key: "sk-test".to_owned(),
            auth_mode: CrewAuthMode::Choose,
            cancel_token: None,
            device_code: None,
            oauth_waiting: false,
            loading: false,
            format: blora_catalog::MessageFormat::Openai,
            preview_models: Vec::new(),
            resolved_base: "https://router.bloret.net/v1".to_owned(),
            // The shape of a real I/O failure from `blora-catalog`.
            error: Some(
                "替换 C:\\Users\\me\\AppData\\Roaming\\blora\\providers.json 失败：拒绝访问。 \
                 (os error 5)；请确认该文件不是只读、不是同名目录，且所在目录可写"
                    .to_owned(),
            ),
            fullscreen: false,
            minimized: false,
        };
        let (lines, _) = render_add_provider_with_hits(Rect::new(0, 0, 80, 24), &dialog, None);
        // Wrapping may split the message across rows, so compare without
        // whitespace; the point is that nothing is dropped.
        let joined: String = lines
            .iter()
            .map(|line| flatten(line))
            .collect::<String>()
            .chars()
            .filter(|ch| !ch.is_whitespace())
            .collect();
        assert!(
            joined.contains("providers.json"),
            "the path must survive rendering, got {joined}"
        );
        // Provenance matters: the reader must see the OS error and the hint,
        // not just "cannot save provider".
        assert!(
            joined.contains("oserror") && joined.contains("拒绝访问"),
            "the OS error must survive rendering, got {joined}"
        );
        assert!(
            joined.contains("请确认该文件不是只读"),
            "the actionable hint must survive rendering, got {joined}"
        );
    }

    #[test]
    fn provider_dialog_retains_controls_on_compact_screens() {
        let dialog = sample_provider_dialog();
        let (lines, hits) = render_provider_with_hits(Rect::new(0, 0, 20, 4), &dialog, None);
        assert!(lines.iter().any(|line| !line.trim().is_empty()));
        assert!(hits.traffic_lights[0].is_some());
    }

    #[test]
    fn wraps_on_width() {
        let lines = wrap_text("abcdef", 3);
        assert_eq!(lines, vec!["abc", "def"]);
        let lines = wrap_text("a\n\nb", 8);
        assert_eq!(lines, vec!["a", "", "b"]);
    }

    #[test]
    fn formats_token_counts() {
        assert_eq!(fmt_tokens(12), "12");
        assert_eq!(fmt_tokens(1200), "1.2K");
        assert_eq!(fmt_tokens(12_000), "12K");
        assert_eq!(fmt_tokens(1_200_000), "1.2M");
    }

    #[test]
    fn header_items_fit_mobile_columns_and_visible_hit_regions() {
        for width in [0, 1, 12, 24, 36, 40, 60, 80, 120] {
            let area = Rect::new(2, 1, width, 1);
            let mut line = Line::default();
            for text in [
                "Code",
                "‹ 1/42 ›",
                "手机项目-CrewRo+19411–5171",
                "一个很长的会话标题",
            ] {
                if let Some(hit) = header_item(&mut line, area, " · ", text, Style::default(), true)
                {
                    assert!(hit.width > 0);
                    assert!(hit.x >= area.x);
                    assert!(hit.right() <= area.right());
                }
                assert!(line.width() <= usize::from(width));
            }
        }
        let area = Rect::new(0, 0, 10, 1);
        let mut line = Line::from("Code");
        assert!(header_item(&mut line, area, " · ", "‹ 1/42 ›", Style::default(), false).is_none());
        assert_eq!(line.width(), 4);
    }

    #[test]
    fn mobile_canvas_keeps_controls_visible_and_slash_hits_aligned() {
        let mut model = FrameModel {
            suppress_cursor: false,
            dialog_stack: &[],
            workspace: Path::new("/tmp"),
            sessions: &[],
            index: 0,
            sidebar: &SidebarState::default(),
            right_panel: None,
            mobile_drawer: MobileDrawer::None,
            drawer_progress: 0.0,
            projection: None,
            pending: &[],
            input: "手机终端输入一段很长的中文消息用于验证光标",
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
            model: "a-very-long-model-name-that-exceeds-the-phone-width",
            provider: "provider",
            mode_menu: None,
            project_picker: None,
            folder_picker: None,
            question_dialog: None,
            session_picker: None,
            git_dialog: None,
            git_status: None,
            user_label: "you",
            running: false,
            tick: 0,
            pointer: None,
            text_selection: None,
        };
        let commands = slash::matches("/");
        for (width, height) in [(24, 10), (36, 12), (40, 20), (60, 16), (120, 30)] {
            let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
            let mut cache = TranscriptCache::default();
            for show_menu in [false, true] {
                model.input = if show_menu {
                    "/"
                } else {
                    "手机终端输入一段很长的中文消息用于验证光标"
                };
                model.slash_hits = if show_menu { &commands } else { &[] };
                model.slash_selected = commands.len().saturating_sub(1);
                let mut hits = HitMap::default();
                terminal
                    .draw(|frame| {
                        hits = draw(frame, &model, &mut cache);
                    })
                    .unwrap();
                assert!(hits.composer.height >= 2);
                assert!(
                    hits.transcript.height
                        >= if height <= 10 || width <= 40 && height < 14 {
                            0
                        } else {
                            3
                        }
                );
                for rect in hits
                    .hints
                    .iter()
                    .map(|(rect, _)| *rect)
                    .chain(hits.provider_target)
                    .chain(hits.toggle_approve)
                {
                    assert!(rect.width > 0 && rect.height > 0);
                    assert!(rect.right() <= width && rect.bottom() <= height);
                }
                assert!(hits.toggle_approve.is_some());
                assert!(hits.provider_target.is_some());
                if show_menu {
                    let overlay = hits.overlay.unwrap();
                    assert!(
                        hits.slash_rows
                            .iter()
                            .any(|(_, index)| *index == model.slash_selected)
                    );
                    for (rect, index) in &hits.slash_rows {
                        assert!(rect.bottom() <= overlay.bottom());
                        let text: String = (rect.x..rect.right())
                            .map(|x| terminal.backend().buffer()[(x, rect.y)].symbol())
                            .collect();
                        assert!(text.contains(commands[*index].name), "{text}");
                    }
                }
            }
            model.input = "";
            model.slash_hits = &[];
            model.running = true;
            let mut hits = HitMap::default();
            terminal
                .draw(|frame| hits = draw(frame, &model, &mut cache))
                .unwrap();
            let (send, _) = hits
                .hints
                .iter()
                .find(|(_, action)| matches!(action, HintAction::Send))
                .unwrap();
            let label: String = (send.x..send.right())
                .map(|x| terminal.backend().buffer()[(x, send.y)].symbol())
                .collect();
            assert!(label.contains("引") || label.contains("steer"), "{label}");
            assert!(matches!(
                hits.hit(send.x, send.y),
                Some(Hit::Hint(HintAction::Send))
            ));
            model.running = false;
        }
    }

    #[test]
    fn mobile_provider_lists_stack_and_follow_selection() {
        let mut dialog = sample_provider_dialog();
        for index in 0..12 {
            let mut option = dialog.options[0].clone();
            option.display = format!("provider-{index}");
            dialog.options.push(option);
        }
        dialog.selected = dialog.options.len() - 1;
        dialog.model_selected = dialog.current_models().len().saturating_sub(1);
        for size in [(24, 10), (36, 12), (40, 24), (60, 16)] {
            let (_, hits) =
                render_provider_with_hits(Rect::new(0, 0, size.0, size.1), &dialog, None);
            let provider = hits
                .provider_rows
                .iter()
                .find(|(_, i)| *i == dialog.selected)
                .unwrap()
                .0;
            let model = hits
                .provider_model_rows
                .iter()
                .find(|(_, i)| *i == dialog.model_selected)
                .unwrap()
                .0;
            assert_eq!(provider.x, model.x);
            assert_eq!(provider.width, model.width);
            assert!(provider.bottom() < model.y);
            assert!(model.right() <= size.0 && model.bottom() <= size.1);
        }
    }

    #[test]
    fn chinese_input_tail_fits_without_splitting_wide_characters() {
        assert_eq!(visible_input("你好手机", 3), ("机".into(), 2));
        assert_eq!(visible_input("手机", 1), (String::new(), 0));
        assert_eq!(visible_input("手机a", 3), ("机a".into(), 3));
    }

    #[test]
    fn ellipsizes_long_text() {
        assert_eq!(ellipsize("hello", 10), "hello");
        assert!(ellipsize("hello world", 8).ends_with('…'));
        assert!(ellipsize("hello world", 8).width() <= 8);
    }

    #[test]
    fn visible_input_keeps_tail() {
        let (shown, col) = visible_input("abcdefghij", 4);
        assert_eq!(shown, "ghij");
        assert_eq!(col, 4);
        let (shown, col) = visible_input("ab", 8);
        assert_eq!(shown, "ab");
        assert_eq!(col, 2);
    }

    #[test]
    fn hitmap_prefers_slash_then_buttons() {
        let mut hits = HitMap {
            transcript: Rect::new(0, 0, 80, 20),
            composer: Rect::new(0, 21, 80, 2),
            slash_open: true,
            overlay: Some(Rect::new(2, 10, 40, 4)),
            ..HitMap::default()
        };
        hits.slash_rows.push((Rect::new(2, 11, 40, 1), 3));
        hits.allow = Some(Rect::new(40, 9, 7, 1));
        assert_eq!(hits.hit(5, 11), Some(Hit::Slash(3)));
        assert_eq!(hits.hit(42, 9), Some(Hit::Allow));
        assert_eq!(hits.hit(4, 4), Some(Hit::Transcript));
        assert_eq!(hits.hit(4, 21), Some(Hit::Composer));
        assert!(hits.over_slash(5, 11));
        assert!(!hits.over_slash(4, 4));
    }

    #[test]
    fn project_picker_rows_resolve_to_project_switch_targets() {
        let mut hits = HitMap::default();
        hits.project_picker_rows.push((Rect::new(4, 5, 20, 1), 0));
        assert_eq!(hits.hit(5, 5), Some(Hit::ProjectPickerRow(0)));
    }
}

#[cfg(test)]
mod dialog_layer_tests {
    use super::*;
    use unicode_width::UnicodeWidthStr;

    // Compare what the user sees. A diffing backend keeps stale glyphs in the
    // hidden second column of wide characters, so only read cells that are
    // actually rendered.
    fn visible_rows(buffer: &ratatui::buffer::Buffer) -> Vec<String> {
        use unicode_width::UnicodeWidthStr;
        buffer
            .content
            .chunks(buffer.area.width as usize)
            .map(|row| {
                let mut line = String::new();
                let mut skip = 0;
                for cell in row {
                    if skip > 0 {
                        skip -= 1;
                        continue;
                    }
                    if cell.skip {
                        continue;
                    }
                    line.push_str(cell.symbol());
                    skip = cell.symbol().width().saturating_sub(1);
                }
                line
            })
            .collect()
    }

    #[test]
    fn backdrop_brightness_is_continuous_nonlinear_and_bounded() {
        assert_eq!(ease_backdrop_weight(0.0), 0.0);
        assert_eq!(ease_backdrop_weight(0.5), 0.5);
        assert_eq!(ease_backdrop_weight(1.0), 1.0);
        assert_eq!(ease_backdrop_weight(-0.1), 0.0);
        assert_eq!(ease_backdrop_weight(1.1), 1.0);
        let mut previous = 0.0;
        for step in 0..=100 {
            let t = f64::from(step) / 100.0;
            let eased = ease_backdrop_weight(t);
            assert!(eased >= previous && eased <= 1.0);
            assert!((eased + ease_backdrop_weight(1.0 - t) - 1.0).abs() < 1e-9);
            previous = eased;
        }
        assert_eq!(dialog_backdrop_retain(0.0), 1.0);
        assert_eq!(dialog_backdrop_retain(-1.0), 1.0);
        let start = dialog_backdrop_retain(0.2);
        let end = dialog_backdrop_retain(1.0);
        assert!(1.0 > start && start > end && end >= 0.35);
        assert_ne!(ease_backdrop_weight(0.2), 0.2);
    }

    #[test]
    fn fractional_depth_and_window_visibility_are_continuous_and_clipped() {
        for dark in [true, false] {
            let theme = Theme::of(theme::Palette::Coral, dark);
            let rect = Rect::new(5, 4, 4, 2);
            let mut raw = ratatui::buffer::Buffer::empty(rect);
            raw[(5, 4)]
                .set_symbol("标题")
                .set_fg(theme.rose)
                .set_bg(theme.bg);
            let mut previous = None;
            for weight in [0.0, 0.25, 0.5, 0.75, 1.0] {
                let mut layer = raw.clone();
                blend_region(&mut layer, rect, 0.35 + 0.65 * weight, &theme);
                if let Some(previous) = previous {
                    assert_ne!(layer[(5, 4)].fg, previous);
                }
                previous = Some(layer[(5, 4)].fg);
                assert_eq!(layer[(5, 4)].bg, theme.bg);
                assert_eq!(layer[(5, 4)].symbol(), "标题");
                let mut redraw = raw.clone();
                blend_region(&mut redraw, rect, 0.35 + 0.65 * weight, &theme);
                assert_eq!(layer, redraw);
                let mut clipped = ratatui::buffer::Buffer::empty(Rect::new(0, 0, 6, 5));
                copy_region(&layer, &mut clipped);
                assert_eq!(clipped[(5, 4)], layer[(5, 4)]);
            }
            let mut half = raw.clone();
            let mut full = raw.clone();
            dim_region(&mut half, rect, 0.5, &theme);
            dim_region(&mut full, rect, 1.0, &theme);
            assert_ne!(half[(5, 4)].fg, full[(5, 4)].fg);
            assert_ne!(half[(5, 4)].fg, raw[(5, 4)].fg);
        }
    }

    #[test]
    fn cached_layers_retheme_without_mutating_original_colors() {
        let old = Theme::of(theme::Palette::Coral, true);
        let new = Theme::of(theme::Palette::Indigo, false);
        let rect = Rect::new(0, 0, 1, 1);
        let mut raw = ratatui::buffer::Buffer::empty(rect);
        raw[(0, 0)].set_fg(old.rose).set_bg(old.bg);
        let mut layer = raw.clone();
        retheme_layer(&mut layer, old, new);
        assert_eq!(layer[(0, 0)].fg, new.rose);
        assert_eq!(layer[(0, 0)].bg, new.bg);
        assert_eq!(raw[(0, 0)].fg, old.rose);
    }

    #[test]
    fn independent_onboarding_keeps_original_layer_after_business_drop() {
        use crate::dialogs::{DialogVisuals, TRANSITION_DURATION};
        use ratatui::{Terminal, backend::TestBackend};
        use std::time::{Duration, Instant};
        for (width, height) in [(100, 32), (24, 8), (3, 2)] {
            let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
            let mut guide = crate::onboarding::Onboarding::new(false);
            let mut visuals = DialogVisuals::default();
            let mut cache = TranscriptCache::default();
            let start = Instant::now();
            visuals.sync(&[DialogId::Onboarding], start);
            let mut frames = Vec::new();
            for elapsed in [Duration::ZERO, TRANSITION_DURATION / 2, TRANSITION_DURATION] {
                terminal
                    .draw(|frame| {
                        draw_animated(
                            frame,
                            None,
                            &mut cache,
                            &mut visuals,
                            start + elapsed,
                            Some(&mut guide),
                            "测试账号",
                            false,
                        );
                    })
                    .unwrap();
                frames.push(terminal.backend().buffer().clone());
            }
            assert_ne!(frames[0], frames[1]);
            assert_ne!(frames[1], frames[2]);
            let raw = visuals.layers[0].layer.clone().unwrap();
            let close = start + TRANSITION_DURATION;
            visuals.sync(&[], close);
            drop(guide);
            for elapsed in [Duration::ZERO, TRANSITION_DURATION / 2] {
                terminal
                    .draw(|frame| {
                        let hits = draw_animated(
                            frame,
                            None,
                            &mut cache,
                            &mut visuals,
                            close + elapsed,
                            None,
                            "测试账号",
                            false,
                        );
                        assert!(hits.modal);
                        assert!(hits.modal_area.is_none());
                    })
                    .unwrap();
                assert_eq!(visuals.layers[0].layer.as_ref(), Some(&raw));
                if elapsed.is_zero() {
                    assert_eq!(terminal.backend().buffer(), &frames[2]);
                }
            }
            assert_eq!(
                visible_rows(terminal.backend().buffer()),
                visible_rows(&frames[1])
            );
            visuals.sync(&[], close + TRANSITION_DURATION);
            assert!(visuals.layers.is_empty());
        }
    }

    #[test]
    fn dimming_tracks_depth_and_preserves_background_for_both_schemes() {
        for dark in [true, false] {
            let theme = Theme::of(theme::Palette::Coral, dark);
            let area = Rect::new(0, 0, 2, 1);
            let mut original = ratatui::buffer::Buffer::empty(area);
            original[(0, 0)]
                .set_symbol("字")
                .set_fg(theme.rose)
                .set_bg(theme.bg)
                .set_style(Style::default().add_modifier(Modifier::BOLD));
            let mut one = original.clone();
            let mut two = original.clone();
            dim_region(&mut one, area, 1.0, &theme);
            dim_region(&mut two, area, 2.0, &theme);
            assert_ne!(one[(0, 0)].fg, original[(0, 0)].fg);
            assert_ne!(one[(0, 0)].fg, two[(0, 0)].fg);
            assert_eq!(two[(0, 0)].bg, theme.bg);
            assert_eq!(two[(0, 0)].symbol(), "字");
            assert!(!two[(0, 0)].modifier.contains(Modifier::BOLD));
            let mut next_frame = original.clone();
            dim_region(&mut next_frame, area, 2.0, &theme);
            assert_eq!(two, next_frame);
            let mut closed = original.clone();
            dim_region(&mut closed, area, 0.0, &theme);
            assert_eq!(closed, original);
            dim_region(&mut next_frame, area, 0.0, &theme);
            let mut deepest = original.clone();
            let mut deeper = original.clone();
            dim_region(&mut deepest, area, 16.0, &theme);
            dim_region(&mut deeper, area, 32.0, &theme);
            assert_eq!(deepest, deeper);
        }
    }

    #[test]
    fn dimming_only_changes_requested_layer_and_handles_terminal_colors() {
        let theme = Theme::of(theme::Palette::Coral, true);
        let area = Rect::new(0, 0, 4, 1);
        let mut buffer = ratatui::buffer::Buffer::empty(area);
        for (x, color) in [
            Color::Reset,
            Color::Indexed(200),
            Color::Indexed(240),
            Color::LightBlue,
        ]
        .into_iter()
        .enumerate()
        {
            buffer[(x as u16, 0)].set_fg(color);
        }
        let top = buffer[(3, 0)].clone();
        dim_region(&mut buffer, Rect::new(0, 0, 3, 1), 2.0, &theme);
        assert_eq!(buffer[(3, 0)], top);
        for x in 0..3 {
            assert!(matches!(buffer[(x, 0)].fg, Color::Rgb(..)));
        }
    }

    #[test]
    fn stacked_windows_draw_in_order_and_only_top_has_hits() {
        use ratatui::{Terminal, backend::TestBackend};
        let provider = ProviderDialog {
            options: vec![],
            crew_library: None,
            crew_team_selected: 0,
            crew_provider_selected: 0,
            crew_model_selected: 0,
            crew_nav: CrewNav::Teams,
            crew_filter: String::new(),
            selected: 0,
            search: String::new(),
            search_cursor: 0,
            loading: false,
            error: None,
            pane: ProviderPane::Providers,
            model_selected: 0,
            confirmation: None,
            fullscreen: false,
            minimized: false,
        };
        let settings = SettingsDialog::new(0);
        let theme_dlg = ThemeDialog {
            options: vec![crate::view::theme_dialog::ThemeOption {
                id: "coral".into(),
                display: "Coral".into(),
                hint: "default".into(),
                swatches: vec![],
            }],
            selected: 0,
            scheme: crate::theme::Scheme::Dark,
            original: crate::theme::ThemePref::parse("coral").unwrap(),
            fullscreen: false,
            minimized: false,
        };
        let mut model = FrameModel {
            suppress_cursor: false,
            dialog_stack: &[],
            workspace: Path::new("/tmp"),
            sessions: &[],
            index: 0,
            sidebar: &SidebarState::default(),
            right_panel: None,
            mobile_drawer: MobileDrawer::None,
            drawer_progress: 0.0,
            projection: None,
            pending: &[],
            input: "draft",
            status: "ready",
            notice: None,
            paste_preview: None,
            passport_dialog: None,
            provider_dialog: Some(&provider),
            add_provider_dialog: None,
            theme_dialog: Some(&theme_dlg),
            connect_dialog: None,
            context_dialog: None,
            settings_dialog: Some(&settings),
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
            model: "model",
            provider: "provider",
            mode_menu: None,
            project_picker: None,
            folder_picker: None,
            question_dialog: None,
            session_picker: None,
            git_dialog: None,
            git_status: None,
            user_label: "you",
            running: false,
            tick: 0,
            pointer: None,
            text_selection: None,
        };
        for (width, height) in [(120, 40), (40, 12)] {
            let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
            let mut cache = TranscriptCache::default();
            let mut hits = HitMap::default();
            terminal
                .draw(|f| {
                    hits = draw(f, &model, &mut cache);
                })
                .unwrap();
            let base = terminal.backend().buffer().clone();
            // The composer normally owns the cursor; opening any stacked dialog
            // must hide it instead of letting it jump between page/editor fields.
            assert!(terminal.backend().buffer().area.width > 0);
            model.dialog_stack = &[DialogId::Provider, DialogId::Theme];
            model.suppress_cursor = true;
            terminal
                .draw(|f| {
                    hits = draw(f, &model, &mut cache);
                })
                .unwrap();
            let stacked = terminal.backend().buffer().clone();
            assert!(hits.modal);
            let close = hits.traffic_lights[0].expect("theme close control");
            assert_eq!(stacked[(close.x, close.y)].symbol(), "●");
            assert!(hits.provider_rows.is_empty());
            assert_eq!(hits.hit(0, 0), None);
            assert_ne!(base[(0, 0)].fg, stacked[(0, 0)].fg);
            terminal
                .draw(|f| {
                    hits = draw(f, &model, &mut cache);
                })
                .unwrap();
            assert_eq!(terminal.backend().buffer(), &stacked);
            let start = std::time::Instant::now();
            let mut visuals = crate::dialogs::DialogVisuals::default();
            visuals.sync(model.dialog_stack, start);
            let settled = start + crate::dialogs::TRANSITION_DURATION;
            terminal
                .draw(|frame| {
                    hits = draw_animated(
                        frame,
                        Some(&model),
                        &mut cache,
                        &mut visuals,
                        settled,
                        None,
                        "you",
                        false,
                    );
                })
                .unwrap();
            assert_eq!(
                visible_rows(terminal.backend().buffer()),
                visible_rows(&stacked)
            );
            let parent_raw = visuals.layers[0].layer.clone().unwrap();
            let child_raw = visuals.layers[1].layer.clone().unwrap();
            visuals.sync(&[DialogId::Provider], settled);
            terminal
                .draw(|frame| {
                    hits = draw_animated(
                        frame,
                        Some(&model),
                        &mut cache,
                        &mut visuals,
                        settled,
                        None,
                        "you",
                        false,
                    );
                })
                .unwrap();
            assert_eq!(
                visible_rows(terminal.backend().buffer()),
                visible_rows(&stacked)
            );
            assert!(hits.settings_rows.is_empty());
            assert!(hits.provider_rows.is_empty());
            assert!(hits.modal);
            let mid = settled + crate::dialogs::TRANSITION_DURATION / 2;
            terminal
                .draw(|frame| {
                    draw_animated(
                        frame,
                        Some(&model),
                        &mut cache,
                        &mut visuals,
                        mid,
                        None,
                        "you",
                        false,
                    );
                })
                .unwrap();
            assert_ne!(terminal.backend().buffer(), &stacked);
            assert_eq!(visuals.layers[0].layer.as_ref(), Some(&parent_raw));
            assert_eq!(visuals.layers[1].layer.as_ref(), Some(&child_raw));
            visuals.sync(
                &[DialogId::Provider],
                settled + crate::dialogs::TRANSITION_DURATION,
            );
            terminal
                .draw(|frame| {
                    hits = draw_animated(
                        frame,
                        Some(&model),
                        &mut cache,
                        &mut visuals,
                        settled + crate::dialogs::TRANSITION_DURATION,
                        None,
                        "you",
                        false,
                    );
                })
                .unwrap();
            assert_eq!(visuals.layers.len(), 1);
            assert_eq!(visuals.layers[0].layer.as_ref(), Some(&parent_raw));
            assert!(hits.settings_rows.is_empty());
            model.settings_dialog = Some(&settings);
            model.dialog_stack = &[DialogId::Settings, DialogId::Provider];
            terminal
                .draw(|f| {
                    hits = draw(f, &model, &mut cache);
                })
                .unwrap();
            assert!(hits.settings_rows.is_empty());
            assert!(hits.traffic_lights[0].is_some());
            model.dialog_stack = &[];
            terminal
                .draw(|f| {
                    hits = draw(f, &model, &mut cache);
                })
                .unwrap();
            let restored = terminal.backend().buffer();
            for y in base.area.y..base.area.bottom() {
                let mut x = base.area.x;
                while x < base.area.right() {
                    // Wide glyphs hide continuation cells in the terminal backend.
                    assert_eq!(restored[(x, y)], base[(x, y)]);
                    x += base[(x, y)].symbol().width().max(1) as u16;
                }
            }
        }
    }

    #[test]
    fn isolated_dialog_map_has_no_page_targets() {
        let map = HitMap {
            modal: true,
            ..HitMap::default()
        };
        assert_eq!(map.hit(20, 10), None);
        assert!(!map.over_slash(20, 10));
    }
}
