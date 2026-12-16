// SPDX-License-Identifier: GPL-3.0-or-later
use super::*;
mod commands;
mod events;
mod render;
pub(in crate::right_panel) use events::handle_event;
#[cfg(test)]
use ratatui::text::Line;
pub(super) use render::{ChatRenderContext, render as render_chat};

impl SideChat {
    pub(super) fn new(id: SessionId, workspace: &Path) -> Self {
        Self {
            id,
            workspace: workspace.to_path_buf(),
            projection: SessionProjection::new(),
            cancel: CancelToken::new(),
            running: false,
            draft: String::new(),
            cursor: 0,
            mentions: Default::default(),
            paste_preview: None,
            history: crate::conversation::InputHistory::default(),
            slash_selected: 0,
            slash_notice: None,
            slash_dismissed: false,
            rendered: 0.into(),
            max_scroll: 0.into(),
            unread: 0.into(),
            queue: VecDeque::new(),
            scroll: 0.into(),
            status: String::new(),
            route: None,
            permission: None,
            cache: Default::default(),
            tool_rows: Default::default(),
        }
    }

    pub(super) fn finish_run(&mut self, status: String) {
        self.running = false;
        self.cancel.cancel();
        self.status = status;
    }

    pub(super) fn drain_completions(
        &mut self,
        receiver: &std::sync::mpsc::Receiver<(SessionId, String)>,
    ) {
        while let Ok((id, status)) = receiver.try_recv() {
            if id == self.id {
                self.finish_run(status);
            }
        }
    }

    pub(super) fn close(&self) {
        self.cancel.cancel();
    }

    pub(super) fn sync_mentions(&mut self, sessions: &[blora_storage::SessionSummary]) {
        self.mentions
            .sync(&self.draft, self.cursor, Some(&self.id), sessions);
    }

    pub(super) fn mention_event(&mut self, event: &Event) -> bool {
        if !self
            .mentions
            .event(event, &mut self.draft, &mut self.cursor)
        {
            return false;
        }
        self.history.invalidate();
        true
    }

    pub(crate) fn title(&self) -> String {
        self.projection
            .session
            .as_ref()
            .and_then(|session| session.title.as_deref())
            .filter(|title| !title.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| i18n::tr("right.chat", "侧聊"))
    }
    pub(crate) fn permission(
        &self,
        fallback: blora_policy::PermissionMode,
    ) -> blora_policy::PermissionMode {
        self.permission.unwrap_or(fallback)
    }
    pub(crate) fn route(&self) -> Option<(&str, &str)> {
        self.route
            .as_ref()
            .map(|(model, provider)| (model.as_str(), provider.as_str()))
    }
    pub(crate) fn set_route(&mut self, model: String, provider: String) {
        self.route = Some((model, provider));
    }

    pub(super) fn viewport(&self, count: usize, height: usize) -> usize {
        let previous = self.rendered.replace(count);
        if self.scroll.get() > 0 && count > previous {
            self.scroll
                .set(self.scroll.get().saturating_add(count - previous));
            self.unread
                .set(self.unread.get().saturating_add(count - previous));
        }
        let max = count.saturating_sub(height);
        self.max_scroll.set(max);
        let distance = self.scroll.get().min(max);
        self.scroll.set(distance);
        if distance == 0 {
            self.unread.set(0);
        }
        distance
    }
    pub(super) fn scroll_page(&self, down: bool, page: usize) {
        let next = if down {
            self.scroll.get().saturating_sub(page)
        } else {
            self.scroll
                .get()
                .saturating_add(page)
                .min(self.max_scroll.get())
        };
        self.scroll.set(next);
        if next == 0 {
            self.unread.set(0);
        }
    }
    pub(super) fn insert(&mut self, text: &str) {
        crate::conversation::insert_input(&mut self.draft, &mut self.cursor, text);
        self.history.invalidate();
        self.slash_dismissed = false;
        self.slash_notice = None;
    }
    pub(super) fn edit(&mut self, key: crossterm::event::KeyEvent) {
        match key.code {
            KeyCode::Left
            | KeyCode::Right
            | KeyCode::Home
            | KeyCode::End
            | KeyCode::Backspace
            | KeyCode::Delete => {
                crate::conversation::edit_input(&mut self.draft, &mut self.cursor, key);
                if matches!(key.code, KeyCode::Backspace | KeyCode::Delete) {
                    self.history.invalidate();
                }
                self.slash_dismissed = false;
                self.slash_notice = None;
            }
            KeyCode::Up | KeyCode::Down
                if self.history.browsing() || !self.draft.contains('\n') =>
            {
                self.history
                    .browse(&mut self.draft, key.code == KeyCode::Up);
                self.cursor = self.draft.len();
            }
            KeyCode::Up | KeyCode::Down => {
                crate::conversation::edit_input(&mut self.draft, &mut self.cursor, key);
                self.slash_dismissed = false;
                self.slash_notice = None;
            }
            KeyCode::Enter
                if key
                    .modifiers
                    .intersects(KeyModifiers::SHIFT | KeyModifiers::ALT) =>
            {
                self.insert("\n")
            }
            KeyCode::Enter => self.send(),
            KeyCode::Char(c)
                if !key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
            {
                self.insert(&c.to_string())
            }
            _ => {}
        }
    }
    pub(super) fn send(&mut self) {
        if self.draft.trim().is_empty() {
            return;
        }
        self.history.push_bounded(self.draft.clone(), 100);
        self.queue.push_back(std::mem::take(&mut self.draft));
        self.cursor = 0;
        self.history.invalidate();
        self.scroll.set(0);
    }
    #[cfg(test)]
    pub(super) fn lines(&self, width: usize, theme: &Theme) -> Vec<Line<'static>> {
        let mut cache = crate::view::TranscriptCache::default();
        cache.ensure(
            &self.projection,
            &self.id.to_string(),
            None,
            false,
            true,
            width,
            "你",
            theme,
        );
        cache.lines
    }
}
pub(super) use crate::conversation::draft_lines;
