// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::io::stdout;
use std::time::Instant;

use crossterm::event;
use ratatui::Terminal;
use ratatui::backend::CrosstermBackend;

use crate::daemon_client::{ClientLease, DaemonClient, SessionSnapshot};
use crate::terminal_session::TerminalSession;
mod composer;
mod coordinator;
mod editor;
mod exit;
mod git;
mod input_event;
mod presentation;
mod recovery;
mod requests;
mod run_monitor;
mod runtime;
mod sessions;
mod state;
mod usage_view;
mod view;
use coordinator::{Coordinator, EventOutcome};
#[cfg(test)]
use editor::workspace_entry_names;
use exit::{apply_exit_key_result, handle_exit_key};
#[cfg(test)]
use state::session_is_busy;
pub(crate) use state::{AgentDetailsRefresh, AgentDetailsSource, refresh_agent_details};
use state::{ExitDecision, LeaseRenewal, exit_confirmation_decision, renew_lease_if_due};
#[cfg(test)]
use view::run_request_notice;
use view::{draw_page, event_display_line};

pub fn run_daemon_client(client: DaemonClient) -> Result<(), Box<dyn std::error::Error>> {
    let _terminal_session = TerminalSession::enter_daemon()?;
    let mut terminal = Terminal::new(CrosstermBackend::new(stdout()))?;
    let mut ui = Coordinator::load(&client)?;
    loop {
        if let Some(view) = ui.next_frame() {
            terminal.draw(|frame| draw_page(frame, &view))?;
        }
        let width = terminal_width(&terminal);
        ui.tick(&client, Instant::now(), width);
        if !event::poll(ui.poll_delay())? {
            continue;
        }
        if let EventOutcome::ExitRequested(key) =
            ui.handle_event(&client, event::read()?, || terminal_width(&terminal))
        {
            let (lease, message) = ui.exit_context();
            let result =
                handle_exit_key(key, &client, lease, &mut terminal, message, Instant::now())?;
            if apply_exit_key_result(result, message) {
                break;
            }
        }
    }
    ui.leave(&client);
    Ok(())
}

fn terminal_width(terminal: &Terminal<CrosstermBackend<std::io::Stdout>>) -> usize {
    terminal
        .size()
        .map(|size| size.width as usize)
        .unwrap_or(80)
}

#[cfg(test)]
mod tests {
    use super::state::pending_input_fields;
    use super::view::session_projection_lines;
    use super::*;
    use serde_json::Value;

    fn decode_snapshot(value: Value) -> SessionSnapshot {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn session_snapshot_and_pending_input_fail_closed_on_malformed_fields() {
        assert!(pending_input_fields(None).is_none());
        assert!(pending_input_fields(Some(&serde_json::json!({"request_id":"ask_1"}))).is_none());
        assert_eq!(
            pending_input_fields(Some(&serde_json::json!({
                "request_id":"ask_1",
                "question":"Ship it?"
            }))),
            Some(("ask_1", "Ship it?"))
        );
        assert!(
            serde_json::from_value::<SessionSnapshot>(serde_json::json!({
                "id":"ses_test",
                "workspace_path":"/workspace",
                "mode":"code",
                "last_sequence":0
            }))
            .is_err()
        );
    }

    #[test]
    fn workspace_browser_hides_git_metadata_entries() {
        let response = serde_json::json!({"entries":[".git/", "src/", "README.md"]});
        assert_eq!(workspace_entry_names(&response), vec!["src/", "README.md"]);
    }

    #[test]
    fn transcript_projection_shows_safe_tool_and_question_details() {
        let snapshot = decode_snapshot(serde_json::json!({
            "id":"ses_test",
            "title":"test",
            "workspace_path":"/workspace",
            "mode":"code",
            "status":"active",
            "last_sequence":2,
            "run_status":"idle",
            "transcript": [
                {
                    "kind": "tools",
                    "text": "read_file completed",
                    "details": {
                        "type": "tools",
                        "calls": [{"name":"read_file","status":"completed","arguments":"secret path","output":"secret content"}]
                    }
                },
                {
                    "kind": "question.pending",
                    "text": "Ship it?",
                    "details": {"type":"question","options":["Yes","No"],"status":"pending"}
                }
            ]
        }));
        let lines = session_projection_lines(&snapshot, 80)
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>();
        assert!(lines.join("\n").contains("read_file (completed)"));
        assert!(
            lines
                .join("\n")
                .contains("question (pending; Yes / No): Ship it?")
        );
        assert!(lines.iter().all(|line| !line.contains("secret")));
    }

    #[test]
    fn recovery_ack_event_is_rendered_as_a_persistent_review_record() {
        let event = serde_json::json!({
            "type":"run.recovery.acknowledged",
            "payload":{
                "request_id":"req_interrupted",
                "replacement_request_id":"req_new",
                "side_effects_verified":false,
                "history_reviewed":true,
                "tool_evidence_reviewed":true,
                "workspace_reviewed":true,
                "external_systems_reviewed":true
            }
        });
        let line = event_display_line(42, &event);
        assert!(line.contains("history=true tools=true workspace=true external_systems=true"));
        assert!(line.contains("req_interrupted → req_new"));
        assert!(line.contains("side_effects_verified=false"));
        assert!(line.contains("不证明副作用安全"));
    }

    #[test]
    fn run_request_notice_distinguishes_interrupted_from_terminal_status() {
        let interrupted = crate::daemon_client::RunRequestStatus {
            session_id: "ses_x".to_owned(),
            request_id: "req_old".to_owned(),
            status: "interrupted".to_owned(),
            run_id: None,
            recovery_replacement_request_id: None,
            recovery_guidance: Some(crate::daemon_client::RecoveryGuidance {
                outcome: "unknown".to_owned(),
                automatic_replay: false,
                checks: vec![
                    "history and tools".to_owned(),
                    "workspace changes".to_owned(),
                ],
                next_step: "only after user decision, submit a new request ID".to_owned(),
                recorded_tools: Vec::new(),
            }),
        };
        let notice = run_request_notice(&interrupted);
        assert!(notice.contains("结果及副作用未知"));
        assert!(notice.contains("RunId: unknown"));
        assert!(notice.contains("history and tools"));
        assert!(notice.contains("automatic_replay=false"));
        assert!(notice.contains("only after user decision"));

        let completed = crate::daemon_client::RunRequestStatus {
            session_id: "ses_x".to_owned(),
            request_id: "req_done".to_owned(),
            status: "succeeded".to_owned(),
            run_id: Some("run_x".to_owned()),
            recovery_replacement_request_id: None,
            recovery_guidance: None,
        };
        assert_eq!(
            run_request_notice(&completed),
            "request req_done: succeeded (RunId: run_x)."
        );
    }

    #[test]
    fn interrupted_run_notice_warns_about_unknown_side_effects() {
        let notice = view::interrupted_run_notice(&decode_snapshot(serde_json::json!({
            "id":"ses_test",
            "title":"test",
            "workspace_path":"/workspace",
            "mode":"code",
            "status":"active",
            "last_sequence":0,
            "run_status":"interrupted"
        })))
        .expect("interrupted run notice");
        assert!(notice.contains("副作用结果未知"));
        assert!(notice.contains("不会自动恢复"));
        assert!(
            view::interrupted_run_notice(&decode_snapshot(serde_json::json!({
                "id":"ses_test",
                "title":"test",
                "workspace_path":"/workspace",
                "mode":"code",
                "status":"active",
                "last_sequence":0,
                "run_status":"succeeded"
            })))
            .is_none()
        );
    }

    #[test]
    fn unknown_session_status_is_treated_as_busy_for_switching() {
        let make = |status: Option<&str>| {
            let mut value = serde_json::json!({
                "id":"ses_test",
                "title":"test",
                "workspace_path":"/workspace",
                "mode":"code",
                "status":"active",
                "last_sequence":0
            });
            if let Some(status) = status {
                value["run_status"] = serde_json::json!(status);
            }
            decode_snapshot(value)
        };
        assert!(!session_is_busy(&make(Some("idle"))));
        assert!(session_is_busy(&make(Some("running"))));
        assert!(session_is_busy(&make(Some("waiting_approval"))));
        assert!(!session_is_busy(&make(None)));
        assert!(session_is_busy(&make(Some("future_unknown_status"))));
    }

    #[test]
    fn malformed_session_snapshot_is_rejected_by_typed_decoder() {
        let missing_lifecycle_status = serde_json::json!({
            "id":"ses_test",
            "title":"test",
            "workspace_path":"/workspace",
            "mode":"code",
            "last_sequence":0,
            "run_status":"idle"
        });
        assert!(serde_json::from_value::<SessionSnapshot>(missing_lifecycle_status).is_err());

        let missing_workspace = serde_json::json!({
            "id":"ses_test",
            "title":"test",
            "mode":"code",
            "status":"active",
            "last_sequence":0,
            "run_status":"idle"
        });
        assert!(serde_json::from_value::<SessionSnapshot>(missing_workspace).is_err());

        let malformed_transcript = serde_json::json!({
            "id":"ses_test",
            "title":"test",
            "workspace_path":"/workspace",
            "mode":"code",
            "status":"active",
            "last_sequence":1,
            "run_status":"idle",
            "transcript":[{"text":"message"}]
        });
        assert!(serde_json::from_value::<SessionSnapshot>(malformed_transcript).is_err());
    }
}
