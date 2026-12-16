// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::io::{self, Write, stdout};

use crossterm::cursor::{Hide, Show};
use crossterm::event::{DisableMouseCapture, EnableMouseCapture};
use crossterm::execute;
use crossterm::terminal::{
    EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode,
};

pub(super) struct TerminalSession {
    raw_mode_enabled: bool,
    alternate_screen_entered: bool,
}

#[derive(Default)]
pub(super) struct WindowTitle {
    previous: String,
}

impl WindowTitle {
    pub(super) fn update_terminal<W: Write>(
        &mut self,
        output: &mut W,
        running: bool,
        tick: u64,
        projection: Option<&blora_session::SessionProjection>,
        session: Option<&blora_storage::SessionSummary>,
    ) -> io::Result<bool> {
        let Some(title) = self.update_for_session(running, tick, projection, session) else {
            return Ok(false);
        };
        write!(output, "{}", crate::theme::title_osc(&title))?;
        execute!(output, Hide)?;
        Ok(true)
    }

    pub(super) fn update_for_session(
        &mut self,
        running: bool,
        tick: u64,
        projection: Option<&blora_session::SessionProjection>,
        session: Option<&blora_storage::SessionSummary>,
    ) -> Option<String> {
        let mode = projection
            .and_then(|projection| projection.session.as_ref())
            .map(|session| session.mode.as_str())
            .or_else(|| session.map(|session| session.mode.as_str()))
            .unwrap_or("code");
        let session_title = projection
            .and_then(|projection| projection.session.as_ref())
            .and_then(|session| session.title.as_deref())
            .or_else(|| session.and_then(|session| session.title.as_deref()));
        let label = crate::view::title_label(projection, session_title);
        self.update(running, tick, mode, &label)
    }

    pub(super) fn update(
        &mut self,
        running: bool,
        tick: u64,
        mode: &str,
        label: &str,
    ) -> Option<String> {
        let title = crate::view::window_title(running, tick, mode, label);
        if title == self.previous {
            return None;
        }
        self.previous.clone_from(&title);
        Some(title)
    }
}

pub(super) fn request_quit(
    cancel: &blora_types::CancelToken,
    allow_leave: impl FnOnce() -> bool,
) -> bool {
    if !allow_leave() {
        return false;
    }
    cancel.cancel();
    true
}

pub(super) fn request_cancel_from_pointer(
    hit: Option<&crate::view::Hit>,
    cancel: &blora_types::CancelToken,
    status: &mut String,
) -> bool {
    if !matches!(hit, Some(crate::view::Hit::CancelRun)) {
        return false;
    }
    cancel.cancel();
    *status = "cancel requested".to_owned();
    true
}

impl TerminalSession {
    pub(super) fn enter() -> io::Result<(Self, io::Stdout)> {
        enable_raw_mode()?;
        let session = Self {
            raw_mode_enabled: true,
            alternate_screen_entered: true,
        };
        let mut output = stdout();
        execute!(output, EnterAlternateScreen, EnableMouseCapture, Hide)?;
        Ok((session, output))
    }

    pub(super) fn enter_daemon() -> io::Result<Self> {
        enable_raw_mode()?;
        let session = Self {
            raw_mode_enabled: true,
            alternate_screen_entered: true,
        };
        execute!(stdout(), EnterAlternateScreen)?;
        Ok(session)
    }
}

impl Drop for TerminalSession {
    fn drop(&mut self) {
        if self.raw_mode_enabled {
            let _ = disable_raw_mode();
        }
        if self.alternate_screen_entered {
            let mut output = stdout();
            let _ = execute!(output, DisableMouseCapture, LeaveAlternateScreen, Show);
            let _ = output.flush();
        }
        if std::env::var_os("NO_COLOR").is_none() {
            let mut output = stdout();
            let _ = write!(output, "{}", crate::theme::TERMINAL_RESET);
            let _ = output.flush();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{WindowTitle, request_cancel_from_pointer, request_quit};

    #[test]
    fn emits_title_only_when_visible_title_changes() {
        let mut title = WindowTitle::default();
        assert_eq!(
            title.update(false, 0, "code", "workspace").as_deref(),
            Some("Blora Code · workspace")
        );
        assert_eq!(title.update(false, 1, "code", "workspace"), None);
        assert!(title.update(true, 1, "code", "workspace").is_some());
    }

    #[test]
    fn session_summary_supplies_title_and_mode_without_projection() {
        use blora_types::{Mode, SessionId, SessionStatus};

        let summary = blora_storage::SessionSummary {
            id: SessionId::generate(),
            parent_session_id: None,
            title: Some("summary title".to_owned()),
            workspace_path: ".".to_owned(),
            mode: Mode::Work,
            status: SessionStatus::Active,
            updated_at: chrono::Utc::now(),
            last_sequence: 0,
            latest_run_status: None,
        };
        let mut title = WindowTitle::default();
        assert_eq!(
            title
                .update_for_session(false, 0, None, Some(&summary))
                .as_deref(),
            Some("Blora Work · summary title")
        );
    }

    #[test]
    fn terminal_title_owner_writes_only_when_title_changes() {
        let summary = blora_storage::SessionSummary {
            id: blora_types::SessionId::generate(),
            parent_session_id: None,
            title: Some("workspace".to_owned()),
            workspace_path: ".".to_owned(),
            mode: blora_types::Mode::Code,
            status: blora_types::SessionStatus::Active,
            updated_at: chrono::Utc::now(),
            last_sequence: 0,
            latest_run_status: None,
        };
        let mut title = WindowTitle::default();
        let mut output = Vec::new();
        assert!(
            title
                .update_terminal(&mut output, false, 0, None, Some(&summary))
                .unwrap()
        );
        let first = output.len();
        assert!(first > 0);
        assert!(
            !title
                .update_terminal(&mut output, false, 1, None, Some(&summary))
                .unwrap()
        );
        assert_eq!(output.len(), first);
    }

    #[test]
    fn quit_only_cancels_after_leave_guard_accepts() {
        let cancel = blora_types::CancelToken::new();
        assert!(!request_quit(&cancel, || false));
        assert!(!cancel.is_cancelled());
        assert!(request_quit(&cancel, || true));
        assert!(cancel.is_cancelled());
    }

    #[test]
    fn cancel_pointer_only_cancels_on_cancel_run_hit() {
        let cancel = blora_types::CancelToken::new();
        let mut status = "unchanged".to_owned();
        assert!(!request_cancel_from_pointer(
            Some(&crate::view::Hit::Notice),
            &cancel,
            &mut status,
        ));
        assert!(!cancel.is_cancelled());
        assert_eq!(status, "unchanged");
        assert!(request_cancel_from_pointer(
            Some(&crate::view::Hit::CancelRun),
            &cancel,
            &mut status,
        ));
        assert!(cancel.is_cancelled());
        assert_eq!(status, "cancel requested");
    }
}
