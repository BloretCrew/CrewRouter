// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::requests::lease_renewal_failure_message;
use super::sessions::{ExitSessionResult, session_may_exit, submit_exit_decision};
use super::{ClientLease, DaemonClient, ExitDecision, LeaseRenewal, exit_confirmation_decision};
use crossterm::event::{self, Event, KeyCode, KeyEventKind};
use ratatui::Terminal;
use ratatui::backend::CrosstermBackend;
use ratatui::style::{Color, Style};
use ratatui::widgets::{Block, Borders, Paragraph};
use std::io::Stdout;
use std::time::{Duration, Instant};

pub(super) struct ExitProjection {
    pub(super) exited: bool,
    pub(super) notice: Option<String>,
}

pub(super) struct ExitRequest<'a> {
    pub(super) session_id: &'a str,
    pub(super) client_id: &'a str,
    pub(super) decision: ExitDecision,
    pub(super) confirmed: bool,
}

pub(super) enum ExitRequestResult {
    NeedsConfirmation,
    Finished(ExitProjection),
}

pub(super) enum ExitKeyResult {
    Ignore,
    Continue,
    Finished(ExitProjection),
}

pub(super) fn apply_exit_key_result(result: ExitKeyResult, message: &mut String) -> bool {
    match result {
        ExitKeyResult::Ignore | ExitKeyResult::Continue => false,
        ExitKeyResult::Finished(projection) => {
            if let Some(notice) = projection.notice {
                *message = notice;
            }
            projection.exited
        }
    }
}

pub(super) fn is_exit_key(key: KeyCode) -> bool {
    matches!(key, KeyCode::Esc | KeyCode::Char('q'))
}

pub(super) fn handle_exit_key(
    key: KeyCode,
    client: &DaemonClient,
    lease: &mut Option<(String, ClientLease, Instant)>,
    terminal: &mut Terminal<CrosstermBackend<Stdout>>,
    message: &mut String,
    now: Instant,
) -> std::result::Result<ExitKeyResult, Box<dyn std::error::Error>> {
    if !is_exit_key(key) {
        return Ok(ExitKeyResult::Ignore);
    }
    let Some((session_id, active, _)) = lease.as_ref() else {
        return Ok(ExitKeyResult::Finished(ExitProjection {
            exited: true,
            notice: None,
        }));
    };
    let session_id = session_id.clone();
    let client_id = active.client_id.clone();
    let active_work = !session_may_exit(client, &session_id);
    let decision = if active_work {
        *message = "正在退出：1 停止工作并退出  2 继续后台工作并退出  3 取消退出".to_owned();
        confirm_exit(client, lease, terminal, message)?
    } else {
        Some(ExitDecision::Continue)
    };
    let Some(decision) = decision else {
        return Ok(ExitKeyResult::Continue);
    };
    match request_exit(
        client,
        lease,
        ExitRequest {
            session_id: &session_id,
            client_id: &client_id,
            decision,
            confirmed: active_work,
        },
        now,
    ) {
        ExitRequestResult::NeedsConfirmation => Ok(ExitKeyResult::Continue),
        ExitRequestResult::Finished(projection) => Ok(ExitKeyResult::Finished(projection)),
    }
}

pub(super) fn request_exit(
    client: &DaemonClient,
    lease: &mut Option<(String, ClientLease, Instant)>,
    request: ExitRequest<'_>,
    now: Instant,
) -> ExitRequestResult {
    if !request.confirmed
        && !session_may_exit(client, request.session_id)
        && request.decision == ExitDecision::Continue
    {
        return ExitRequestResult::NeedsConfirmation;
    }
    ExitRequestResult::Finished(project_exit_result(submit_exit_decision(
        client,
        request.session_id,
        request.client_id,
        request.decision,
        lease,
        now,
    )))
}

pub(super) fn project_exit_result(result: ExitSessionResult) -> ExitProjection {
    match result {
        ExitSessionResult::Cancelled => ExitProjection {
            exited: false,
            notice: Some("已取消退出；lease 仍然有效。".to_owned()),
        },
        ExitSessionResult::Exited => ExitProjection {
            exited: true,
            notice: None,
        },
        ExitSessionResult::Failed(error) => ExitProjection {
            exited: false,
            notice: Some(format!("退出裁定失败，lease 保留：{error}")),
        },
    }
}

pub(super) fn confirm_exit(
    client: &DaemonClient,
    lease: &mut Option<(String, ClientLease, Instant)>,
    terminal: &mut Terminal<CrosstermBackend<Stdout>>,
    message: &mut String,
) -> std::result::Result<Option<ExitDecision>, Box<dyn std::error::Error>> {
    terminal.draw(|frame| {
        frame.render_widget(
            Paragraph::new(message.clone())
                .style(Style::default().fg(Color::Yellow))
                .block(Block::default().title("确认退出").borders(Borders::ALL)),
            frame.area(),
        );
    })?;
    loop {
        if let Some(renewal) = super::renew_lease_if_due(client, lease, Instant::now()) {
            match renewal {
                LeaseRenewal::Renewed => {}
                LeaseRenewal::Expired(error) => {
                    *message = format!("退出确认期间 {}", lease_renewal_failure_message(&error));
                    return Ok(None);
                }
            }
        }
        if event::poll(Duration::from_millis(250))?
            && let Event::Key(choice) = event::read()?
        {
            if choice.kind != KeyEventKind::Press {
                continue;
            }
            if let Some(decision) = exit_confirmation_decision(choice.code) {
                return Ok(Some(decision));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exit_result_projection_preserves_lease_outcomes() {
        let cancelled = project_exit_result(ExitSessionResult::Cancelled);
        assert!(!cancelled.exited);
        assert_eq!(
            cancelled.notice.as_deref(),
            Some("已取消退出；lease 仍然有效。")
        );

        let exited = project_exit_result(ExitSessionResult::Exited);
        assert!(exited.exited);
        assert!(exited.notice.is_none());

        let failed = project_exit_result(ExitSessionResult::Failed("offline".to_owned()));
        assert!(!failed.exited);
        assert_eq!(
            failed.notice.as_deref(),
            Some("退出裁定失败，lease 保留：offline")
        );
    }

    #[test]
    fn exit_projection_maps_cancel_exit_and_failure() {
        assert_eq!(
            project_exit_result(ExitSessionResult::Cancelled)
                .notice
                .as_deref(),
            Some("已取消退出；lease 仍然有效。")
        );
        let exited = project_exit_result(ExitSessionResult::Exited);
        assert!(exited.exited);
        assert!(exited.notice.is_none());
        assert_eq!(
            project_exit_result(ExitSessionResult::Failed("offline".to_owned()))
                .notice
                .as_deref(),
            Some("退出裁定失败，lease 保留：offline")
        );
    }

    #[test]
    fn exit_key_recognition_is_limited_to_escape_and_q() {
        assert!(is_exit_key(KeyCode::Esc));
        assert!(is_exit_key(KeyCode::Char('q')));
        assert!(!is_exit_key(KeyCode::Char('Q')));
        assert!(!is_exit_key(KeyCode::Enter));
    }

    #[test]
    fn applying_exit_key_result_updates_notice_and_exit_state() {
        let mut message = "current".to_owned();
        assert!(!apply_exit_key_result(
            ExitKeyResult::Continue,
            &mut message
        ));
        assert_eq!(message, "current");
        assert!(!apply_exit_key_result(
            ExitKeyResult::Finished(ExitProjection {
                exited: false,
                notice: Some("cancelled".to_owned()),
            }),
            &mut message,
        ));
        assert_eq!(message, "cancelled");
        assert!(apply_exit_key_result(
            ExitKeyResult::Finished(ExitProjection {
                exited: true,
                notice: None,
            }),
            &mut message,
        ));
        assert_eq!(message, "cancelled");
    }
}
