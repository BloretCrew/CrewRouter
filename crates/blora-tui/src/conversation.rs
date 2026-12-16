// SPDX-License-Identifier: GPL-3.0-or-later
use crate::{
    theme::Theme,
    view::{self, FrameModel, TranscriptCache},
};
use blora_types::Mode;
use crossterm::event::KeyCode;
use ratatui::{
    Frame,
    layout::Rect,
    text::{Line, Span},
    widgets::Paragraph,
};
use unicode_width::UnicodeWidthChar;
use view::{
    highlight_selection, spinner_line, tool_summary_hit_rows, transcript_window, welcome_lines,
};

pub(crate) fn tool_details_for_indices(
    projection: &blora_session::SessionProjection,
    indices: &[usize],
) -> Vec<view::ToolCallDetail> {
    tool_details_from_transcript(&projection.transcript, indices)
}

pub(crate) fn tool_details_for_hit(
    hit: &view::Hit,
    main_projection: Option<&blora_session::SessionProjection>,
    side_projection: Option<(&blora_types::SessionId, &blora_session::SessionProjection)>,
) -> Option<Vec<view::ToolCallDetail>> {
    let (owner, indices) = match hit {
        view::Hit::ToolSummary(indices) => (main_projection, indices),
        view::Hit::SideToolSummary(id, indices) => (
            side_projection
                .filter(|(side_id, _)| *side_id == id)
                .map(|(_, projection)| projection),
            indices,
        ),
        _ => return None,
    };
    Some(
        owner
            .map(|projection| tool_details_for_indices(projection, indices))
            .unwrap_or_default(),
    )
}

fn tool_details_from_transcript(
    transcript: &[blora_session::TranscriptItem],
    indices: &[usize],
) -> Vec<view::ToolCallDetail> {
    indices
        .iter()
        .filter_map(|index| match transcript.get(*index)? {
            blora_session::TranscriptItem::Tool {
                name,
                status,
                arguments,
                output,
                ..
            } => Some(view::ToolCallDetail {
                name: name.clone(),
                status: status.clone(),
                arguments: arguments.clone(),
                output: output.clone(),
            }),
            _ => None,
        })
        .collect()
}

pub(crate) fn render_transcript(
    frame: &mut Frame<'_>,
    inner: Rect,
    model: &FrameModel<'_>,
    theme: &Theme,
    cache: &mut TranscriptCache,
) -> Vec<(Rect, Vec<usize>)> {
    let width = inner.width.saturating_sub(2).max(8) as usize;
    let session_id = model
        .projection
        .and_then(|projection| projection.session.as_ref())
        .map(|session| session.id.to_string())
        .unwrap_or_default();
    if let Some(projection) = model.projection {
        cache.ensure(
            projection,
            &session_id,
            model.search,
            model.hide_tools,
            model.message_roles,
            width,
            model.user_label,
            theme,
        );
    }
    let show_cached = model.projection.is_some() && !cache.lines.is_empty();
    let spinner = show_cached && model.running;
    let line_count = if show_cached {
        cache.lines.len() + usize::from(spinner)
    } else {
        0
    };
    let visible = if show_cached {
        transcript_window(
            &cache.lines,
            spinner.then(|| spinner_line(model.tick, theme)),
            inner.height as usize,
            model.scroll,
        )
    } else {
        welcome_lines(inner.width as usize, inner.height as usize, theme)
    };
    render_readonly_lines(
        frame,
        inner,
        &visible,
        model.scroll,
        model.text_selection,
        theme,
    );
    if show_cached {
        render_transcript_scrollbar(frame, inner, line_count, model.scroll, theme);
        tool_summary_hit_rows(&cache.marks, line_count, inner, model.scroll)
    } else {
        Vec::new()
    }
}

fn render_transcript_scrollbar(
    frame: &mut Frame<'_>,
    area: Rect,
    total_lines: usize,
    scroll: usize,
    theme: &Theme,
) {
    let height = area.height as usize;
    if height < 3 || area.width < 8 || total_lines <= height {
        return;
    }
    let max_scroll = total_lines - height;
    let clamped_scroll = scroll.min(max_scroll);
    let thumb_len = ((height * height) / total_lines).clamp(1, height);
    let track_span = height.saturating_sub(thumb_len);
    let from_top = max_scroll.saturating_sub(clamped_scroll);
    let thumb_start = if max_scroll == 0 {
        0
    } else {
        (from_top * track_span) / max_scroll
    };
    let bar_x = area.right().saturating_sub(1);
    let thumb_style = if clamped_scroll > 0 {
        theme.fg(theme.sage)
    } else {
        theme.fg(theme.text_dim)
    };
    let track_style = theme.fg(theme.hairline);
    for row in 0..height {
        let is_thumb = row >= thumb_start && row < thumb_start + thumb_len;
        let (glyph, style) = if is_thumb {
            ("┃", thumb_style)
        } else {
            ("│", track_style)
        };
        frame.render_widget(
            Paragraph::new(glyph).style(style),
            Rect::new(bar_x, area.y + row as u16, 1, 1),
        );
    }
    if clamped_scroll > 0 && area.width >= 20 {
        let badge = format!(" ↓ {clamped_scroll}L ");
        let badge_w = u16::try_from(badge.len()).unwrap_or(0);
        if badge_w > 0 && badge_w < area.width.saturating_sub(2) {
            let badge_rect = Rect::new(
                bar_x.saturating_sub(badge_w + 1),
                area.bottom().saturating_sub(1),
                badge_w,
                1,
            );
            frame.render_widget(
                Paragraph::new(badge).style(
                    ratatui::style::Style::default()
                        .fg(theme.amber)
                        .bg(theme.bg_raised)
                        .add_modifier(ratatui::style::Modifier::BOLD),
                ),
                badge_rect,
            );
        }
    }
}

pub(crate) enum DisplayMessage<'a> {
    User(&'a str),
    Assistant(&'a str),
    Notice(String),
}

pub(crate) fn display_message_lines<'a>(
    messages: impl IntoIterator<Item = DisplayMessage<'a>>,
    width: usize,
    theme: &Theme,
) -> Vec<Line<'static>> {
    let mut lines = Vec::new();
    for message in messages {
        if !lines.is_empty() {
            lines.push(Line::default());
        }
        match message {
            DisplayMessage::User(text) => lines.extend(view::role_block_lines(
                "you", theme.rose, text, width, None, true, theme,
            )),
            DisplayMessage::Assistant(text) => lines.extend(view::role_block_lines(
                "Blora", theme.sage, text, width, None, true, theme,
            )),
            DisplayMessage::Notice(text) => lines.push(Line::from(Span::styled(text, theme.dim()))),
        }
    }
    lines
}

pub(crate) fn render_readonly_lines(
    frame: &mut Frame<'_>,
    area: Rect,
    lines: &[Line<'static>],
    scroll: usize,
    selection: Option<crate::selection::Selection>,
    theme: &Theme,
) {
    let visible = transcript_window(lines, None, area.height as usize, scroll);
    let visible = highlight_selection(visible, area, selection, theme);
    frame.render_widget(Paragraph::new(visible).style(theme.base()), area);
}

pub(crate) fn render_composer(
    frame: &mut Frame<'_>,
    prompt: Rect,
    model: &FrameModel<'_>,
    theme: &Theme,
) -> u16 {
    render_editor(frame, prompt, model, theme, None).1
}

pub(crate) fn render_editor(
    frame: &mut Frame<'_>,
    prompt: Rect,
    model: &FrameModel<'_>,
    theme: &Theme,
    cursor: Option<usize>,
) -> (u16, u16) {
    let available = prompt.width.saturating_sub(3) as usize;
    let (visible, cursor_row, cursor_col) = if let Some(cursor) = cursor {
        let (lines, (row, col)) = draft_lines(model.input, cursor, available.max(1));
        let offset = row.saturating_sub(prompt.height.saturating_sub(1) as usize);
        (
            lines
                .into_iter()
                .skip(offset)
                .take(prompt.height as usize)
                .collect::<Vec<_>>(),
            (row - offset) as u16,
            col as u16,
        )
    } else {
        let (line, col) = view::visible_input(model.input, available);
        (vec![line], 0, col)
    };
    let imagine = model
        .projection
        .and_then(|p| p.session.as_ref())
        .is_some_and(|s| s.mode == Mode::Imagine);
    let empty = model.input.is_empty();
    let prompt_style = if model.running {
        theme
            .fg(theme.amber)
            .add_modifier(ratatui::style::Modifier::BOLD)
    } else if crate::slash::is_open(model.input) {
        theme.sage_bold()
    } else {
        theme.rose_bold()
    };
    let lines = visible
        .into_iter()
        .enumerate()
        .map(|(row, text)| {
            Line::from(vec![
                Span::styled(if row == 0 { "❯ " } else { "  " }, prompt_style),
                if empty {
                    Span::styled(
                        view::composer_placeholder(imagine, model.running, available),
                        theme.mute().bg(theme.bg_raised),
                    )
                } else {
                    Span::styled(text, theme.base().bg(theme.bg_raised))
                },
            ])
        })
        .collect::<Vec<_>>();
    frame.render_widget(
        Paragraph::new(lines).style(theme.base().bg(theme.bg_raised)),
        prompt,
    );
    (cursor_row, cursor_col)
}

#[derive(Default)]
pub(crate) struct InputHistory {
    entries: Vec<String>,
    index: Option<usize>,
    draft: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum InputNavigationAction {
    SlashSelection(usize),
    BrowseHistory { older: bool },
    ScrollTranscript { up: bool },
    Ignore,
}

pub(crate) struct MainNavigation<'a> {
    pub input: &'a mut String,
    pub history: &'a mut InputHistory,
    pub paste_preview: &'a mut Option<String>,
    pub slash_selected: &'a mut usize,
}

pub(crate) fn route_main_navigation(
    state: MainNavigation<'_>,
    commands: &[&crate::slash::SlashCommand],
    key: KeyCode,
) -> InputNavigationAction {
    let older = key == KeyCode::Up;
    if crate::slash::is_open(state.input) && matches!(key, KeyCode::Up | KeyCode::Down) {
        *state.slash_selected =
            crate::slash::move_selection(*state.slash_selected, key, commands.len());
        InputNavigationAction::SlashSelection(*state.slash_selected)
    } else {
        let action = navigate_main_input(state.input, state.history, state.paste_preview, older);
        if matches!(action, InputNavigationAction::BrowseHistory { .. }) {
            *state.slash_selected = 0;
        }
        action
    }
}

pub(crate) fn dispatch_main_navigation(
    state: MainNavigation<'_>,
    commands: &[&crate::slash::SlashCommand],
    key: KeyCode,
    scroll: &mut usize,
    scroll_animation: &mut crate::interaction_state::ScrollAnimation,
    now: std::time::Instant,
) -> bool {
    match route_main_navigation(state, commands, key) {
        InputNavigationAction::SlashSelection(_) | InputNavigationAction::Ignore => false,
        InputNavigationAction::BrowseHistory { .. } => true,
        InputNavigationAction::ScrollTranscript { up } => {
            *scroll = scroll_animation.apply(
                *scroll,
                crate::interaction_state::ScrollAction::Nudge(if up { 1 } else { -1 }),
                now,
            );
            true
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MainInputSubmitAction {
    Ignore,
    MissingSession,
    QueueSteer,
    RequireLogin,
    StartRun,
}

pub(crate) enum ComposerHintAction {
    Ignore,
    Submit,
    Complete,
}

pub(crate) fn apply_composer_hint(
    action: crate::view::HintAction,
    input: &mut String,
    slash_hits: &[&crate::slash::SlashCommand],
    slash_selected: &mut usize,
    notice: &mut Option<String>,
) -> ComposerHintAction {
    use crate::view::HintAction;
    match action {
        HintAction::Close => {
            *notice = None;
            if crate::slash::is_open(input) {
                input.clear();
                *slash_selected = 0;
            }
            ComposerHintAction::Ignore
        }
        HintAction::Commands => {
            if input.is_empty() {
                input.push('/');
                *slash_selected = 0;
            }
            ComposerHintAction::Ignore
        }
        HintAction::Complete => {
            if let Some(command) = crate::slash::selected_command(slash_hits, *slash_selected) {
                *input = crate::slash::complete(command);
                *slash_selected = 0;
                ComposerHintAction::Complete
            } else {
                ComposerHintAction::Ignore
            }
        }
        HintAction::Run | HintAction::Send => ComposerHintAction::Submit,
        _ => ComposerHintAction::Ignore,
    }
}

pub(crate) fn dispatch_composer_hint(
    hit: Option<&crate::view::Hit>,
    input: &mut String,
    slash_hits: &[&crate::slash::SlashCommand],
    slash_selected: &mut usize,
    notice: &mut Option<String>,
) -> Option<ComposerHintAction> {
    let crate::view::Hit::Hint(action) = hit? else {
        return None;
    };
    matches!(
        action,
        crate::view::HintAction::Close
            | crate::view::HintAction::Commands
            | crate::view::HintAction::Complete
            | crate::view::HintAction::Run
            | crate::view::HintAction::Send
    )
    .then(|| apply_composer_hint(*action, input, slash_hits, slash_selected, notice))
}

pub(crate) fn dismiss_notice_from_pointer(
    hit: Option<&crate::view::Hit>,
    notice: &mut Option<String>,
) -> bool {
    if !matches!(hit, Some(crate::view::Hit::Notice)) {
        return false;
    }
    *notice = None;
    true
}

pub(crate) fn apply_non_composer_pointer_fallback(
    hit: Option<&crate::view::Hit>,
    input: &mut String,
    slash_selected: &mut usize,
    notice: &mut Option<String>,
) -> bool {
    if matches!(hit, Some(crate::view::Hit::Composer)) {
        return false;
    }
    if crate::slash::is_open(input) {
        input.clear();
        *slash_selected = 0;
        true
    } else if notice.is_some() {
        *notice = None;
        true
    } else {
        false
    }
}

pub(crate) fn main_input_submit_action(
    input: &str,
    has_session: bool,
    running: bool,
    requires_login: bool,
) -> MainInputSubmitAction {
    if input.trim().is_empty() {
        MainInputSubmitAction::Ignore
    } else if !has_session {
        MainInputSubmitAction::MissingSession
    } else if running {
        MainInputSubmitAction::QueueSteer
    } else if requires_login {
        MainInputSubmitAction::RequireLogin
    } else {
        MainInputSubmitAction::StartRun
    }
}

pub(crate) fn prepare_main_input_run(
    input: &mut String,
    history: &mut InputHistory,
    paste_preview: &mut Option<String>,
    remember_in_history: bool,
) -> String {
    let prompt = std::mem::take(input);
    if remember_in_history {
        history.push(prompt.clone());
    }
    *paste_preview = None;
    prompt
}

pub(crate) fn input_navigation_action(
    input: &str,
    history: &InputHistory,
    older: bool,
) -> InputNavigationAction {
    if (older && !history.is_empty()) || (!older && history.browsing()) {
        InputNavigationAction::BrowseHistory { older }
    } else if input.is_empty() {
        InputNavigationAction::ScrollTranscript { up: older }
    } else {
        InputNavigationAction::Ignore
    }
}

pub(crate) fn navigate_main_input(
    input: &mut String,
    history: &mut InputHistory,
    paste_preview: &mut Option<String>,
    older: bool,
) -> InputNavigationAction {
    let action = input_navigation_action(input, history, older);
    if let InputNavigationAction::BrowseHistory { older } = action {
        browse_main_input(input, history, paste_preview, older);
    }
    action
}

impl InputHistory {
    pub(crate) fn push(&mut self, prompt: String) {
        self.push_bounded(prompt, usize::MAX);
    }

    pub(crate) fn push_bounded(&mut self, prompt: String, limit: usize) {
        if limit == 0 {
            return;
        }
        if self.entries.last() != Some(&prompt) {
            self.entries.push(prompt);
        }
        if self.entries.len() > limit {
            let excess = self.entries.len() - limit;
            self.entries.drain(..excess);
            self.index = self.index.map(|index| index.saturating_sub(excess));
        }
        self.index = None;
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub(crate) fn browsing(&self) -> bool {
        self.index.is_some()
    }

    pub(crate) fn invalidate(&mut self) {
        self.index = None;
    }

    pub(crate) fn browse(&mut self, input: &mut String, older: bool) {
        if self.entries.is_empty() {
            return;
        }
        if older {
            if self.index.is_none() {
                self.draft.clone_from(input);
            }
            let next = self.index.map_or(self.entries.len() - 1, |position| {
                position.saturating_sub(1)
            });
            self.index = Some(next);
            input.clone_from(&self.entries[next]);
        } else if let Some(position) = self.index {
            if position + 1 < self.entries.len() {
                self.index = Some(position + 1);
                input.clone_from(&self.entries[position + 1]);
            } else {
                self.index = None;
                input.clone_from(&self.draft);
            }
        }
    }
}

pub(crate) fn edit_main_input(
    input: &mut String,
    cursor: &mut usize,
    history: &mut InputHistory,
    paste_preview: &mut Option<String>,
    key: crossterm::event::KeyEvent,
) {
    edit_input(input, cursor, key);
    history.invalidate();
    *paste_preview = None;
}

pub(crate) fn insert_main_input(
    input: &mut String,
    cursor: &mut usize,
    history: &mut InputHistory,
    paste_preview: &mut Option<String>,
    text: &str,
) {
    insert_input(input, cursor, text);
    history.invalidate();
    *paste_preview = None;
}

pub(crate) enum MainEditKeyOutcome {
    Consumed,
    Ignored,
}

pub(crate) fn dispatch_main_edit_key(
    top_dialog: Option<crate::dialogs::DialogId>,
    key: crossterm::event::KeyEvent,
    input: &mut String,
    history: &mut InputHistory,
    paste_preview: &mut Option<String>,
) -> MainEditKeyOutcome {
    if top_dialog.is_some() {
        return MainEditKeyOutcome::Ignored;
    }
    let mut cursor = input.len();
    match key.code {
        KeyCode::Backspace => {
            edit_main_input(input, &mut cursor, history, paste_preview, key);
            MainEditKeyOutcome::Consumed
        }
        KeyCode::Char(character) => {
            insert_main_input(
                input,
                &mut cursor,
                history,
                paste_preview,
                &character.to_string(),
            );
            MainEditKeyOutcome::Consumed
        }
        _ => MainEditKeyOutcome::Ignored,
    }
}

pub(crate) fn paste_main_input(
    input: &mut String,
    history: &mut InputHistory,
    paste_preview: &mut Option<String>,
    text: &str,
) {
    let mut cursor = input.len();
    insert_input(input, &mut cursor, text);
    history.invalidate();
    *paste_preview = None;
}

pub(crate) fn browse_main_input(
    input: &mut String,
    history: &mut InputHistory,
    paste_preview: &mut Option<String>,
    older: bool,
) -> bool {
    if (older && history.is_empty()) || (!older && !history.browsing()) {
        return false;
    }
    history.browse(input, older);
    *paste_preview = None;
    true
}

pub(crate) fn insert_input(input: &mut String, cursor: &mut usize, text: &str) {
    input.insert_str(*cursor, text);
    *cursor += text.len();
}

pub(crate) fn edit_input(input: &mut String, cursor: &mut usize, key: crossterm::event::KeyEvent) {
    use crossterm::event::KeyCode;
    let prev = input[..*cursor]
        .char_indices()
        .next_back()
        .map(|(i, _)| i)
        .unwrap_or(0);
    let next = input[*cursor..]
        .chars()
        .next()
        .map(|c| *cursor + c.len_utf8())
        .unwrap_or(*cursor);
    match key.code {
        KeyCode::Left => *cursor = prev,
        KeyCode::Right => *cursor = next,
        KeyCode::Home => *cursor = input[..*cursor].rfind('\n').map(|i| i + 1).unwrap_or(0),
        KeyCode::End => {
            *cursor = input[*cursor..]
                .find('\n')
                .map(|i| *cursor + i)
                .unwrap_or(input.len())
        }
        KeyCode::Backspace if *cursor > 0 => {
            input.replace_range(prev..*cursor, "");
            *cursor = prev;
        }
        KeyCode::Delete => {
            input.replace_range(*cursor..next, "");
        }
        _ => {}
    }
}

pub(crate) fn draft_lines(
    text: &str,
    cursor: usize,
    width: usize,
) -> (Vec<String>, (usize, usize)) {
    let width = width.max(1);
    let mut lines = vec![String::new()];
    let (mut row, mut col) = (0, 0);
    let mut position = (0, 0);
    for (offset, c) in text.char_indices() {
        let w = c.width().unwrap_or(0).min(width);
        if c != '\n' && col + w > width {
            lines.push(String::new());
            row += 1;
            col = 0;
        }
        if offset == cursor {
            position = (row, col);
        }
        if c == '\n' {
            lines.push(String::new());
            row += 1;
            col = 0;
        } else {
            lines[row].push(c);
            col += w;
        }
    }
    if cursor == text.len() {
        if col == width {
            lines.push(String::new());
            row += 1;
            col = 0;
        }
        position = (row, col);
    }
    (lines, position)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn main_edit_key_owner_gates_modal_and_commits_input_side_state() {
        let key = crossterm::event::KeyEvent::new(
            KeyCode::Char('x'),
            crossterm::event::KeyModifiers::NONE,
        );
        let mut input = "draft".to_owned();
        let mut history = InputHistory::default();
        let mut preview = Some("paste preview".to_owned());
        assert!(matches!(
            dispatch_main_edit_key(
                Some(crate::dialogs::DialogId::Git),
                key,
                &mut input,
                &mut history,
                &mut preview,
            ),
            MainEditKeyOutcome::Ignored
        ));
        assert_eq!(input, "draft");
        assert_eq!(preview.as_deref(), Some("paste preview"));

        assert!(matches!(
            dispatch_main_edit_key(None, key, &mut input, &mut history, &mut preview,),
            MainEditKeyOutcome::Consumed
        ));
        assert_eq!(input, "draftx");
        assert_eq!(preview, None);
    }
    use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

    #[test]
    fn notice_pointer_dismisses_only_the_notice_hit() {
        let mut notice = Some("message".to_owned());
        assert!(!dismiss_notice_from_pointer(
            Some(&crate::view::Hit::Composer),
            &mut notice,
        ));
        assert_eq!(notice.as_deref(), Some("message"));
        assert!(dismiss_notice_from_pointer(
            Some(&crate::view::Hit::Notice),
            &mut notice,
        ));
        assert!(notice.is_none());
    }

    #[test]
    fn non_composer_pointer_fallback_prioritizes_slash_clear_then_notice() {
        let mut input = "/help".to_owned();
        let mut selected = 3;
        let mut notice = Some("notice".to_owned());
        assert!(apply_non_composer_pointer_fallback(
            Some(&crate::view::Hit::Notice),
            &mut input,
            &mut selected,
            &mut notice,
        ));
        assert!(input.is_empty());
        assert_eq!(selected, 0);
        assert_eq!(notice.as_deref(), Some("notice"));

        assert!(apply_non_composer_pointer_fallback(
            Some(&crate::view::Hit::ProviderTarget),
            &mut input,
            &mut selected,
            &mut notice,
        ));
        assert!(notice.is_none());

        notice = Some("kept".to_owned());
        assert!(!apply_non_composer_pointer_fallback(
            Some(&crate::view::Hit::Composer),
            &mut input,
            &mut selected,
            &mut notice,
        ));
        assert_eq!(notice.as_deref(), Some("kept"));
    }

    #[test]
    fn composer_hint_pointer_dispatch_commits_each_supported_action() {
        let command = crate::slash::SlashCommand {
            name: "help",
            aliases: &[],
            hint: "",
            about: "",
            group: "",
        };
        let suggestions = [&command];
        let mut input = String::new();
        let mut selected = 0;
        let mut notice = Some("notice".to_owned());
        assert!(matches!(
            dispatch_composer_hint(
                Some(&crate::view::Hit::Hint(crate::view::HintAction::Commands)),
                &mut input,
                &suggestions,
                &mut selected,
                &mut notice,
            ),
            Some(ComposerHintAction::Ignore)
        ));
        assert_eq!(input, "/");
        assert!(matches!(
            dispatch_composer_hint(
                Some(&crate::view::Hit::Hint(crate::view::HintAction::Complete)),
                &mut input,
                &suggestions,
                &mut selected,
                &mut notice,
            ),
            Some(ComposerHintAction::Complete)
        ));
        assert_eq!(input, "/help");
        assert!(matches!(
            dispatch_composer_hint(
                Some(&crate::view::Hit::Hint(crate::view::HintAction::Send)),
                &mut input,
                &suggestions,
                &mut selected,
                &mut notice,
            ),
            Some(ComposerHintAction::Submit)
        ));
        assert!(matches!(
            dispatch_composer_hint(
                Some(&crate::view::Hit::Hint(crate::view::HintAction::Close)),
                &mut input,
                &suggestions,
                &mut selected,
                &mut notice,
            ),
            Some(ComposerHintAction::Ignore)
        ));
        assert!(notice.is_none());
        assert_eq!(input, "");
        assert!(
            dispatch_composer_hint(
                Some(&crate::view::Hit::Notice),
                &mut input,
                &suggestions,
                &mut selected,
                &mut notice,
            )
            .is_none()
        );
    }

    #[test]
    fn tool_details_include_only_indexed_tool_transcript_items() {
        let transcript = vec![
            blora_session::TranscriptItem::Tool {
                name: "shell".to_owned(),
                status: "completed".to_owned(),
                event_id: blora_types::EventId::generate(),
                arguments: Some("{\"cmd\":\"pwd\"}".to_owned()),
                output: Some("/workspace".to_owned()),
                call_id: None,
                attachments: Vec::new(),
            },
            blora_session::TranscriptItem::System {
                summary: "notice".to_owned(),
                event_id: blora_types::EventId::generate(),
            },
        ];

        let details = tool_details_from_transcript(&transcript, &[1, 0, 99]);
        assert_eq!(details.len(), 1);
        assert_eq!(details[0].name, "shell");
        assert_eq!(details[0].arguments.as_deref(), Some("{\"cmd\":\"pwd\"}"));
        assert_eq!(details[0].output.as_deref(), Some("/workspace"));
    }

    #[test]
    fn main_input_navigation_prioritizes_history_then_empty_transcript_scroll() {
        let mut history = InputHistory::default();
        assert_eq!(
            input_navigation_action("", &history, true),
            InputNavigationAction::ScrollTranscript { up: true }
        );
        assert_eq!(
            input_navigation_action("draft", &history, true),
            InputNavigationAction::Ignore
        );
        history.push("previous".to_owned());
        assert_eq!(
            input_navigation_action("draft", &history, true),
            InputNavigationAction::BrowseHistory { older: true }
        );
        assert_eq!(
            input_navigation_action("draft", &history, false),
            InputNavigationAction::Ignore
        );
        history.browse(&mut "draft".to_owned(), true);
        assert_eq!(
            input_navigation_action("previous", &history, false),
            InputNavigationAction::BrowseHistory { older: false }
        );
    }

    #[test]
    fn composer_hints_commit_slash_completion_notice_and_submit_intent() {
        let commands = crate::slash::matches("/");
        let mut input = String::new();
        let mut selected = 4;
        let mut notice = Some("notice".to_owned());
        assert!(matches!(
            apply_composer_hint(
                crate::view::HintAction::Commands,
                &mut input,
                &commands,
                &mut selected,
                &mut notice,
            ),
            ComposerHintAction::Ignore
        ));
        assert_eq!(input, "/");
        assert_eq!(selected, 0);

        selected = 1;
        apply_composer_hint(
            crate::view::HintAction::Complete,
            &mut input,
            &commands,
            &mut selected,
            &mut notice,
        );
        assert_eq!(input, crate::slash::complete(commands[1]));
        assert_eq!(selected, 0);

        assert!(matches!(
            apply_composer_hint(
                crate::view::HintAction::Run,
                &mut input,
                &commands,
                &mut selected,
                &mut notice,
            ),
            ComposerHintAction::Submit
        ));
        input = "/help".to_owned();
        apply_composer_hint(
            crate::view::HintAction::Close,
            &mut input,
            &commands,
            &mut selected,
            &mut notice,
        );
        assert!(input.is_empty());
        assert!(notice.is_none());
        assert_eq!(selected, 0);
    }

    #[test]
    fn unified_navigation_prioritizes_slash_then_history_then_transcript() {
        let commands = crate::slash::matches("/");
        let mut input = "/".to_owned();
        let mut history = InputHistory::default();
        let mut preview = None;
        let mut selected = 0;
        assert_eq!(
            route_main_navigation(
                MainNavigation {
                    input: &mut input,
                    history: &mut history,
                    paste_preview: &mut preview,
                    slash_selected: &mut selected,
                },
                &commands,
                KeyCode::Down,
            ),
            InputNavigationAction::SlashSelection(1)
        );
        assert_eq!(selected, 1);

        input.clear();
        assert_eq!(
            route_main_navigation(
                MainNavigation {
                    input: &mut input,
                    history: &mut history,
                    paste_preview: &mut preview,
                    slash_selected: &mut selected,
                },
                &commands,
                KeyCode::Up,
            ),
            InputNavigationAction::ScrollTranscript { up: true }
        );
        history.push("prior".to_owned());
        input.push_str("draft");
        assert_eq!(
            route_main_navigation(
                MainNavigation {
                    input: &mut input,
                    history: &mut history,
                    paste_preview: &mut preview,
                    slash_selected: &mut selected,
                },
                &commands,
                KeyCode::Up,
            ),
            InputNavigationAction::BrowseHistory { older: true }
        );
        assert_eq!(input, "prior");
    }

    #[test]
    fn navigation_dispatch_commits_history_priority_and_animated_scroll() {
        let commands = crate::slash::matches("/");
        let mut input = String::new();
        let mut history = InputHistory::default();
        let mut preview = None;
        let mut selected = 0;
        let mut scroll = 10;
        let mut animation = crate::interaction_state::ScrollAnimation::default();
        let now = std::time::Instant::now();

        assert!(dispatch_main_navigation(
            MainNavigation {
                input: &mut input,
                history: &mut history,
                paste_preview: &mut preview,
                slash_selected: &mut selected,
            },
            &commands,
            KeyCode::Up,
            &mut scroll,
            &mut animation,
            now,
        ));
        assert_eq!(scroll, 11);
        assert_eq!(animation.to, 11);

        input = "/".to_owned();
        assert!(!dispatch_main_navigation(
            MainNavigation {
                input: &mut input,
                history: &mut history,
                paste_preview: &mut preview,
                slash_selected: &mut selected,
            },
            &commands,
            KeyCode::Down,
            &mut scroll,
            &mut animation,
            now,
        ));
        assert_eq!(scroll, 11);

        history.push("prior".to_owned());
        input = "draft".to_owned();
        assert!(dispatch_main_navigation(
            MainNavigation {
                input: &mut input,
                history: &mut history,
                paste_preview: &mut preview,
                slash_selected: &mut selected,
            },
            &commands,
            KeyCode::Up,
            &mut scroll,
            &mut animation,
            now,
        ));
        assert_eq!(input, "prior");
        assert_eq!(selected, 0);
    }

    #[test]
    fn main_input_submit_prioritizes_empty_session_running_and_auth_gates() {
        assert_eq!(
            main_input_submit_action("  \n", false, true, true),
            MainInputSubmitAction::Ignore
        );
        assert_eq!(
            main_input_submit_action("prompt", false, true, true),
            MainInputSubmitAction::MissingSession
        );
        assert_eq!(
            main_input_submit_action("prompt", true, true, true),
            MainInputSubmitAction::QueueSteer
        );
        assert_eq!(
            main_input_submit_action("prompt", true, false, true),
            MainInputSubmitAction::RequireLogin
        );
        assert_eq!(
            main_input_submit_action("prompt", true, false, false),
            MainInputSubmitAction::StartRun
        );
    }

    #[test]
    fn main_input_run_preparation_clears_input_and_preview_with_mouse_history_policy() {
        let mut input = "keyboard prompt".to_owned();
        let mut history = InputHistory::default();
        let mut preview = Some("paste preview".to_owned());
        assert_eq!(
            prepare_main_input_run(&mut input, &mut history, &mut preview, true),
            "keyboard prompt"
        );
        assert!(input.is_empty());
        assert_eq!(preview, None);
        assert_eq!(history.entries, vec!["keyboard prompt"]);

        input = "mouse prompt".to_owned();
        preview = Some("another preview".to_owned());
        assert_eq!(
            prepare_main_input_run(&mut input, &mut history, &mut preview, false),
            "mouse prompt"
        );
        assert!(input.is_empty());
        assert_eq!(preview, None);
        assert_eq!(history.entries, vec!["keyboard prompt"]);
    }

    #[test]
    fn shared_editor_preserves_unicode_cursor_and_history_draft() {
        let mut input = "中文".to_owned();
        let mut cursor = input.len();
        edit_input(
            &mut input,
            &mut cursor,
            KeyEvent::new(KeyCode::Backspace, KeyModifiers::NONE),
        );
        assert_eq!(input, "中");
        insert_input(&mut input, &mut cursor, "a\n你");
        edit_input(
            &mut input,
            &mut cursor,
            KeyEvent::new(KeyCode::Left, KeyModifiers::NONE),
        );
        edit_input(
            &mut input,
            &mut cursor,
            KeyEvent::new(KeyCode::Delete, KeyModifiers::NONE),
        );
        assert_eq!(input, "中a\n");
        let mut history = InputHistory::default();
        history.push("旧消息".to_owned());
        history.browse(&mut input, true);
        assert_eq!(input, "旧消息");
        history.browse(&mut input, false);
        assert_eq!(input, "中a\n");
        assert!(!history.browsing());
    }

    #[test]
    fn input_history_deduplicates_adjacent_prompts_and_invalidation_stops_browsing() {
        let mut history = InputHistory::default();
        history.push("same".to_owned());
        history.push("same".to_owned());
        let mut input = "draft".to_owned();
        history.browse(&mut input, true);
        assert_eq!(input, "same");
        assert!(history.browsing());
        history.invalidate();
        assert!(!history.browsing());
        history.browse(&mut input, false);
        assert_eq!(input, "same");
    }

    #[test]
    fn main_input_edits_invalidate_history_and_clear_paste_preview() {
        let mut history = InputHistory::default();
        history.push("previous".to_owned());
        let mut input = "draft".to_owned();
        history.browse(&mut input, true);
        assert!(history.browsing());
        let mut cursor = input.len();
        let mut paste_preview = Some("pasted content".to_owned());
        insert_main_input(
            &mut input,
            &mut cursor,
            &mut history,
            &mut paste_preview,
            "!",
        );
        assert_eq!(input, "previous!");
        assert_eq!(cursor, input.len());
        assert!(!history.browsing());
        assert_eq!(paste_preview, None);
    }

    #[test]
    fn main_input_paste_appends_and_invalidates_history_preview_state() {
        let mut history = InputHistory::default();
        history.push("previous".to_owned());
        let mut input = "draft".to_owned();
        history.browse(&mut input, true);
        let mut paste_preview = Some("old paste".to_owned());

        paste_main_input(&mut input, &mut history, &mut paste_preview, "\nnew text");

        assert_eq!(input, "previous\nnew text");
        assert!(!history.browsing());
        assert_eq!(paste_preview, None);
    }
}

pub(crate) fn render_mentions(
    frame: &mut Frame<'_>,
    area: Rect,
    mentions: &crate::session_mentions::SessionMentions,
    theme: &Theme,
) {
    mentions.render(frame, area, theme);
}
