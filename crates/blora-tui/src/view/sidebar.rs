// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Sidebar state, project/session lists, and mobile drawer rendering.

use super::*;
use ratatui::widgets::Paragraph;
use std::path::Path;

#[derive(Debug, Default)]
pub struct SidebarState {
    pub projects: usize,
    pub sessions: usize,
    pub collapsed: bool,
    width: Option<u16>,
    active: Option<String>,
    workspace: Option<String>,
    height: u16,
    pub(crate) notice_scroll: std::cell::Cell<usize>,
    pub(crate) notice_max: std::cell::Cell<usize>,
    pub(super) notice_body: std::cell::RefCell<String>,
    drawer: std::cell::Cell<MobileDrawer>,
    drawer_progress: std::cell::Cell<f64>,
}

impl Clone for SidebarState {
    fn clone(&self) -> Self {
        Self {
            projects: self.projects,
            sessions: self.sessions,
            collapsed: self.collapsed,
            width: self.width,
            active: self.active.clone(),
            workspace: self.workspace.clone(),
            height: self.height,
            notice_scroll: self.notice_scroll.clone(),
            notice_max: self.notice_max.clone(),
            notice_body: self.notice_body.clone(),
            drawer: std::cell::Cell::new(self.drawer.get()),
            drawer_progress: std::cell::Cell::new(self.drawer_progress.get()),
        }
    }
}

impl SidebarState {
    pub(crate) fn clear_notice(&self) {
        self.notice_body.borrow_mut().clear();
        self.notice_scroll.set(0);
        self.notice_max.set(0);
    }

    pub(crate) fn scroll_notice(&self, delta: isize) {
        self.notice_scroll.set(
            self.notice_scroll
                .get()
                .saturating_add_signed(delta)
                .min(self.notice_max.get()),
        );
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum MobileDrawer {
    #[default]
    None,
    Left,
    Right,
}

pub(crate) fn is_empty_session(
    projection: Option<&blora_session::SessionProjection>,
    summary: Option<&SessionSummary>,
) -> bool {
    projection.map_or_else(
        || {
            summary.is_some_and(|session| {
                session.last_sequence <= 1
                    && session.title.is_none()
                    && session.latest_run_status.is_none()
                    && session.parent_session_id.is_none()
            })
        },
        |proj| proj.transcript.is_empty() && proj.runs.is_empty(),
    )
}

pub(crate) fn canvas_regions(area: Rect) -> (Option<Rect>, Rect) {
    if area.width < 100 || area.height < 18 {
        return (None, area);
    }
    (
        Some(Rect::new(area.x, area.y, 28, area.height)),
        Rect::new(area.x + 28, area.y, area.width - 28, area.height),
    )
}

fn sidebar_list_heights(height: u16) -> (usize, usize) {
    let available = height.saturating_sub(11) as usize;
    let projects = (available / 3).clamp(1, 4);
    (projects, available.saturating_sub(projects))
}

pub(crate) fn fallback_title_from_text(text: &str) -> Option<String> {
    let first_line = text.lines().map(str::trim).find(|line| !line.is_empty())?;
    let mut out = String::new();
    let mut count = 0usize;
    for ch in first_line.chars() {
        if count >= 15 {
            out.push('…');
            break;
        }
        out.push(ch);
        count += 1;
    }
    (!out.is_empty()).then_some(out)
}

fn sidebar_session_indices(
    sessions: &[SessionSummary],
    workspace: &Path,
    active_index: usize,
) -> Vec<usize> {
    let hide_empty = crate::settings::hide_empty_sessions();
    sessions
        .iter()
        .enumerate()
        .filter(|(index, session)| {
            Path::new(&session.workspace_path) == workspace
                && (!hide_empty || *index == active_index || !is_empty_session(None, Some(session)))
        })
        .map(|(index, _)| index)
        .collect()
}

impl SidebarState {
    pub fn regions(&self, area: Rect) -> (Option<Rect>, Rect) {
        if area.width < 58 || area.height < 18 {
            return (None, area);
        }
        let width = if self.collapsed {
            3
        } else {
            self.width
                .unwrap_or(28)
                .clamp(18, area.width.saturating_sub(40).max(18))
        };
        (
            (!self.collapsed).then_some(Rect::new(area.x, area.y, width, area.height)),
            Rect::new(area.x + width, area.y, area.width - width, area.height),
        )
    }

    pub fn resize(&mut self, area: Rect, column: u16) {
        self.width = Some(
            column
                .saturating_sub(area.x)
                .saturating_add(1)
                .clamp(18, area.width.saturating_sub(40).max(18)),
        );
    }

    pub fn drawer(&self) -> MobileDrawer {
        self.drawer.get()
    }
    pub fn set_drawer(&self, drawer: MobileDrawer) {
        self.drawer.set(drawer);
    }
    pub(crate) fn close_unavailable_drawer(&self, width: u16, height: u16) -> bool {
        let drawer = self.drawer();
        let redundant = match drawer {
            MobileDrawer::Left => width >= 100 && height >= 18,
            MobileDrawer::Right => width >= 124 && height >= 18,
            MobileDrawer::None => false,
        };
        if !redundant {
            return false;
        }
        self.set_drawer(MobileDrawer::None);
        true
    }
    pub fn drawer_progress(&self) -> f64 {
        self.drawer_progress.get()
    }
    pub fn set_drawer_progress(&self, progress: f64) {
        self.drawer_progress.set(progress);
    }
    pub fn sync(
        &mut self,
        sessions: &[SessionSummary],
        index: usize,
        workspace: &Path,
        height: u16,
    ) {
        let active_workspace = sessions
            .get(index)
            .map(|session| Path::new(&session.workspace_path))
            .unwrap_or(workspace);
        let active = sessions.get(index).map(|session| session.id.to_string());
        let path = active_workspace.display().to_string();
        let (project_height, session_height) = sidebar_list_heights(height);
        let projects = crate::project_paths(sessions);
        let indices = sidebar_session_indices(sessions, active_workspace, index);
        if self.workspace.as_ref() != Some(&path) {
            self.sessions = 0;
            if let Some(position) = projects.iter().position(|project| project == &path) {
                reveal_sidebar_row(&mut self.projects, position, project_height);
            }
        }
        if self.active != active || self.workspace.as_ref() != Some(&path) || self.height != height
        {
            if let Some(position) = indices.iter().position(|target| *target == index) {
                reveal_sidebar_row(&mut self.sessions, position, session_height);
            }
        }
        self.projects = self
            .projects
            .min(projects.len().saturating_sub(project_height));
        self.sessions = self
            .sessions
            .min(indices.len().saturating_sub(session_height));
        self.height = height;
        self.active = active;
        self.workspace = Some(path);
    }

    pub fn scroll(&mut self, hits: &HitMap, col: u16, row: u16, up: bool) -> bool {
        if hits.modal || !hits.sidebar.is_some_and(|rect| contains(rect, col, row)) {
            return false;
        }
        let target = if hits
            .sidebar_projects
            .is_some_and(|rect| contains(rect, col, row))
        {
            Some((&mut self.projects, hits.sidebar_project_max))
        } else if hits
            .sidebar_sessions
            .is_some_and(|rect| contains(rect, col, row))
        {
            Some((&mut self.sessions, hits.sidebar_session_max))
        } else {
            None
        };
        if let Some((offset, max)) = target {
            *offset = if up {
                offset.saturating_sub(3)
            } else {
                offset.saturating_add(3).min(max)
            };
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drawer_closes_only_when_its_layout_threshold_is_crossed() {
        let sidebar = SidebarState::default();
        sidebar.set_drawer(MobileDrawer::Left);
        assert!(!sidebar.close_unavailable_drawer(99, 18));
        assert!(sidebar.close_unavailable_drawer(100, 18));
        assert_eq!(sidebar.drawer(), MobileDrawer::None);

        sidebar.set_drawer(MobileDrawer::Right);
        assert!(!sidebar.close_unavailable_drawer(124, 17));
        assert!(sidebar.close_unavailable_drawer(124, 18));
        assert_eq!(sidebar.drawer(), MobileDrawer::None);
    }
}

fn reveal_sidebar_row(offset: &mut usize, position: usize, height: usize) {
    if position < *offset {
        *offset = position;
    } else if position >= offset.saturating_add(height) {
        *offset = position.saturating_add(1).saturating_sub(height);
    }
}

/// One sidebar row sitting on the glass. Selected rows carry the droplet: a
/// capsule that is lighter than the glass; hovered rows get a fainter one.
fn sidebar_row(
    frame: &mut Frame<'_>,
    area: Rect,
    text: &str,
    hit: Option<Hit>,
    selected: bool,
    model: &FrameModel<'_>,
    theme: &Theme,
    hits: &mut HitMap,
) {
    let hovered = hit.is_some()
        && model
            .pointer
            .is_some_and(|(col, row)| contains(area, col, row));
    let caption = hit.is_none() || matches!(hit, Some(Hit::ProjectPicker));
    let fill = if selected || hovered {
        theme.bg_select
    } else {
        theme.bg
    };
    let style = if selected {
        theme.fg(theme.text).bg(fill).add_modifier(Modifier::BOLD)
    } else if caption {
        theme.fg(theme.text_mute).bg(fill)
    } else {
        theme.fg(theme.text).bg(fill)
    };
    let text = ellipsize(&sanitize_title(text), area.width.saturating_sub(3) as usize);
    let marker = if selected && model.running && matches!(hit, Some(Hit::SidebarSession(_))) {
        Span::styled(
            format!("{} ", spinner(model.tick)),
            theme.rose_bold().bg(fill),
        )
    } else if selected {
        Span::styled("▸ ", theme.fg(theme.accent).bg(fill))
    } else if hovered {
        Span::styled("· ", theme.fg(theme.text_dim).bg(fill))
    } else {
        Span::styled("  ", style)
    };
    let spans = vec![marker, Span::styled(text, style)];
    frame.render_widget(
        Paragraph::new(Line::from(spans)).style(Style::default().bg(fill)),
        area,
    );
    if let Some(hit) = hit {
        hits.sidebar_rows.push((area, hit));
    }
}

pub fn render_sidebar(
    frame: &mut Frame<'_>,
    area: Rect,
    model: &FrameModel<'_>,
    theme: &Theme,
    hits: &mut HitMap,
) {
    hits.sidebar = Some(area);
    frame.render_widget(
        Block::default()
            .borders(ratatui::widgets::Borders::RIGHT)
            .border_style(theme.fg(theme.hairline))
            .style(theme.base()),
        area,
    );
    let row = |y| Rect::new(area.x + 1, area.y + y, area.width - 3, 1);
    let brand_glyph = if model.running {
        spinner(model.tick)
    } else {
        '✦'
    };
    frame.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled(format!("{brand_glyph} "), theme.rose_bold()),
            Span::styled("Blora", theme.fg(theme.text).add_modifier(Modifier::BOLD)),
        ]))
        .style(theme.base()),
        row(1),
    );
    let new_disabled = is_empty_session(model.projection, model.sessions.get(model.index));
    let new_area = row(3);
    if new_disabled {
        frame.render_widget(
            Paragraph::new(ellipsize(
                &format!(" + {}", i18n::tr("sidebar.new", "新建会话")),
                new_area.width as usize,
            ))
            .style(theme.mute()),
            new_area,
        );
    } else {
        sidebar_row(
            frame,
            new_area,
            &format!("+ {}", i18n::tr("sidebar.new", "新建会话")),
            Some(Hit::Hint(HintAction::New)),
            false,
            model,
            theme,
            hits,
        );
    }
    sidebar_row(
        frame,
        row(4),
        &format!("⌕ {}", i18n::tr("sidebar.search", "搜索会话")),
        Some(Hit::SessionPicker),
        false,
        model,
        theme,
        hits,
    );
    let active_workspace = model
        .sessions
        .get(model.index)
        .map(|session| Path::new(&session.workspace_path))
        .unwrap_or(model.workspace);
    let projects = crate::project_paths(model.sessions);
    let indices = sidebar_session_indices(model.sessions, active_workspace, model.index);
    let (project_height, session_height) = sidebar_list_heights(area.height);
    hits.sidebar_projects = Some(Rect::new(
        area.x,
        area.y + 7,
        area.width - 1,
        project_height as u16,
    ));
    hits.sidebar_sessions = Some(Rect::new(
        area.x,
        area.y + 9 + project_height as u16,
        area.width - 1,
        session_height as u16,
    ));
    hits.sidebar_project_max = projects.len().saturating_sub(project_height);
    hits.sidebar_session_max = indices.len().saturating_sub(session_height);
    let proj_arrows = match (
        model.sidebar.projects > 0,
        model.sidebar.projects < hits.sidebar_project_max,
    ) {
        (true, true) => " ▲▼",
        (true, false) => " ▲",
        (false, true) => " ▼",
        (false, false) => "",
    };
    sidebar_row(
        frame,
        row(6),
        &format!(
            "⌂ {}{} ›",
            i18n::tr("sidebar.projects", "项目"),
            proj_arrows
        ),
        Some(Hit::ProjectPicker),
        false,
        model,
        theme,
        hits,
    );
    for (visible, (index, path)) in projects
        .iter()
        .enumerate()
        .skip(model.sidebar.projects.min(hits.sidebar_project_max))
        .take(project_height)
        .enumerate()
    {
        let name = Path::new(path)
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| path.clone());
        sidebar_row(
            frame,
            row(7 + visible as u16),
            &name,
            Some(Hit::ProjectPickerRow(index)),
            Path::new(path) == active_workspace,
            model,
            theme,
            hits,
        );
    }
    let sess_arrows = match (
        model.sidebar.sessions > 0,
        model.sidebar.sessions < hits.sidebar_session_max,
    ) {
        (true, true) => " ▲▼",
        (true, false) => " ▲",
        (false, true) => " ▼",
        (false, false) => "",
    };
    sidebar_row(
        frame,
        row(8 + project_height as u16),
        &format!(
            "◷ {}{}",
            i18n::tr("sidebar.recent", "最近会话"),
            sess_arrows
        ),
        None,
        false,
        model,
        theme,
        hits,
    );
    if indices.is_empty() {
        sidebar_row(
            frame,
            row(9 + project_height as u16),
            &i18n::tr("sidebar.empty", "暂无会话"),
            None,
            false,
            model,
            theme,
            hits,
        );
    }
    for (visible, index) in indices
        .iter()
        .skip(model.sidebar.sessions.min(hits.sidebar_session_max))
        .take(session_height)
        .enumerate()
    {
        let projection_fallback =
            model
                .projection
                .filter(|_| *index == model.index)
                .and_then(|projection| {
                    projection.transcript.iter().find_map(|item| match item {
                        blora_session::TranscriptItem::User { text, .. } => {
                            fallback_title_from_text(text)
                        }
                        _ => None,
                    })
                });
        let title = model
            .projection
            .filter(|_| *index == model.index)
            .and_then(|projection| projection.session.as_ref())
            .and_then(|session| session.title.as_deref())
            .or(model.sessions[*index].title.as_deref())
            .map(str::trim)
            .filter(|title| !title.is_empty() && *title != "tui")
            .map(str::to_owned)
            .or(projection_fallback)
            .unwrap_or_else(|| i18n::tr("session.untitled", "未命名会话"));
        sidebar_row(
            frame,
            row(9 + project_height as u16 + visible as u16),
            &title,
            Some(Hit::SidebarSession(*index)),
            *index == model.index,
            model,
            theme,
            hits,
        );
    }
    sidebar_row(
        frame,
        row(area.height - 2),
        &format!("⚙ {}", i18n::tr("sidebar.settings", "设置")),
        Some(Hit::SidebarSettings),
        model.settings_dialog.is_some(),
        model,
        theme,
        hits,
    );
    let is_guest = model.user_label.trim().is_empty() || model.user_label == "you";
    let user_area = row(area.height - 1);
    let user_spans = if is_guest {
        vec![
            Span::styled("○ ", theme.mute()),
            Span::styled(
                ellipsize(
                    &i18n::tr("sidebar.guest", "未登录"),
                    user_area.width.saturating_sub(3) as usize,
                ),
                theme.mute(),
            ),
        ]
    } else {
        vec![
            Span::styled("● ", theme.fg(theme.sage)),
            Span::styled(
                ellipsize(
                    &sanitize_title(model.user_label),
                    user_area.width.saturating_sub(3) as usize,
                ),
                theme.fg(theme.text),
            ),
        ]
    };
    frame.render_widget(
        Paragraph::new(Line::from(user_spans)).style(theme.base()),
        user_area,
    );
}

pub fn render_mobile_drawer(
    frame: &mut Frame<'_>,
    terminal: Rect,
    model: &FrameModel<'_>,
    drawer: MobileDrawer,
    progress: f64,
    theme: &Theme,
    hits: &mut HitMap,
) {
    let Some(side) = (drawer != MobileDrawer::None).then_some(drawer) else {
        return;
    };
    let progress = progress.clamp(0.0, 1.0);
    dim_region(frame.buffer_mut(), terminal, (1.0 - progress) * 0.68, theme);
    let width = ((terminal.width as f64 * progress).round() as u16).clamp(1, terminal.width.max(1));
    let area = match side {
        MobileDrawer::Left => Rect::new(terminal.x, terminal.y, width, terminal.height),
        MobileDrawer::Right => Rect::new(
            terminal.right().saturating_sub(width),
            terminal.y,
            width,
            terminal.height,
        ),
        MobileDrawer::None => return,
    };
    if progress >= 0.75 || side == MobileDrawer::Right {
        let close = Rect::new(
            if side == MobileDrawer::Right {
                area.x.min(terminal.right().saturating_sub(1))
            } else {
                area.x
            },
            area.y,
            1,
            1,
        );
        hits.mobile_drawer_close = Some(close);
        hits.mobile_drawer_dismiss = match side {
            MobileDrawer::Left => Some(Rect::new(
                area.right().saturating_sub(1),
                area.y,
                terminal
                    .right()
                    .saturating_sub(area.right().saturating_sub(1)),
                area.height,
            )),
            MobileDrawer::Right => Some(Rect::new(
                terminal.x,
                terminal.y,
                area.x.saturating_sub(terminal.x),
                terminal.height,
            )),
            MobileDrawer::None => None,
        };
    }
    if side == MobileDrawer::Left {
        if progress >= 0.75 {
            hits.mobile_left_rows.clear();
            let sidebar_area = area;
            let mut left_hits = HitMap::default();
            frame.render_widget(Block::default().style(theme.on_glass()), area);
            render_sidebar(frame, sidebar_area, model, theme, &mut left_hits);
            hits.mobile_left_rows = left_hits.sidebar_rows;
            let close = Rect::new(area.x, area.y, 1, 1);
            frame.render_widget(Paragraph::new("×").style(theme.fg(theme.rose)), close);
            hits.mobile_drawer_close = Some(close);
            hits.mobile_drawer_dismiss = Some(Rect::new(
                area.right().saturating_sub(1),
                area.y,
                terminal
                    .right()
                    .saturating_sub(area.right().saturating_sub(1)),
                area.height,
            ));
        }
    } else if progress >= 0.75 {
        let close = Rect::new(area.x, area.y, 1, 1);
        frame.render_widget(Paragraph::new("×").style(theme.fg(theme.rose)), close);
        hits.mobile_drawer_close = Some(close);
        hits.mobile_drawer_dismiss = Some(Rect::new(
            terminal.x,
            terminal.y,
            area.x.saturating_sub(terminal.x),
            terminal.height,
        ));
    }
}
