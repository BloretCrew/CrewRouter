// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Blora Agent command-line interface.

mod acp;
mod agent_commands;
mod cli_schema;
mod command_dispatch;
mod connect_commands;
mod daemon;
mod daemon_commands;
mod daemon_session_commands;
mod github;
mod memory_commands;
mod output;
mod permission_commands;
mod plugin_commands;
mod port_conflict;
mod run_commands;
mod session_commands;
mod startup;
mod state_commands;
mod task_commands;
mod tui_commands;
mod usage_commands;
mod user_commands;
mod web_service;
pub(crate) use cli_schema::{Cli, Commands};
pub(crate) use session_commands::SessionCommands;
pub(crate) use state_commands::{open_store, resolve_home};

#[cfg(test)]
use blora_runtime::PermissionMode;
use blora_runtime::Runtime;
#[cfg(test)]
use blora_storage::{CreateSession, SqliteStore};
#[cfg(test)]
use blora_types::{Mode, SessionId};
const LICENSE_NOTICE: &str = "\
Blora Agent  Copyright (C) 2026  Blora Agent contributors
This program comes with ABSOLUTELY NO WARRANTY.
This is free software, and you are welcome to redistribute it
under the terms of the GNU General Public License version 3 or later.
See LICENSE or https://www.gnu.org/licenses/ for details.";

fn main() {
    if let Err(err) = run() {
        let code = err
            .downcast_ref::<run_commands::HeadlessExit>()
            .map(|exit| exit.code)
            .unwrap_or(1);
        if code != 2 || !err.to_string().is_empty() {
            eprintln!("error: {err}");
        }
        std::process::exit(code);
    }
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    startup::run()
}

#[cfg(test)]
fn start_daemon_background(
    home: &std::path::Path,
    workspace: Option<&std::path::Path>,
    bind: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    daemon::start_background(home, workspace, bind)
}

#[cfg(test)]
use daemon::connect_required as connect_required_daemon;

#[cfg(test)]
pub(crate) fn format_run_request_status(record: &blora_storage::RunRequestRecord) -> String {
    output::format_run_request_status(record)
}

#[cfg(test)]
fn daemon_shutdown_complete(home: &std::path::Path) -> std::io::Result<bool> {
    daemon::shutdown_complete(home)
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    use std::path::PathBuf;

    use crate::{
        agent_commands::AgentCommands, daemon_commands::DaemonCommands, github::GithubCommands,
        task_commands::TaskCommands,
    };

    #[cfg(any(unix, windows))]
    #[test]
    fn background_start_rejects_non_loopback_before_creating_home() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let error = start_daemon_background(&home, None, "0.0.0.0:0").unwrap_err();
        assert!(error.to_string().contains("only supports loopback"));
        assert!(!home.exists());
    }

    #[cfg(unix)]
    #[test]
    fn background_start_failure_cleans_discovery_and_home_lock() {
        let dir = tempfile::tempdir().unwrap();
        let missing_workspace = dir.path().join("workspace-does-not-exist");
        let error = start_daemon_background(dir.path(), Some(&missing_workspace), "127.0.0.1:0")
            .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("background daemon exited during startup")
        );
        assert!(!dir.path().join("daemon.json").exists());
        assert!(!dir.path().join("daemon.control").exists());
        assert!(daemon::ensure_home_unlocked(dir.path()).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn shutdown_completion_requires_unreachable_endpoint_and_released_home_lock() {
        let dir = tempfile::tempdir().unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let lock = daemon::DaemonLock::acquire(dir.path(), endpoint).unwrap();
        assert!(!daemon_shutdown_complete(dir.path()).unwrap());

        drop(listener);
        assert!(!daemon_shutdown_complete(dir.path()).unwrap());

        drop(lock);
        assert!(daemon_shutdown_complete(dir.path()).unwrap());
    }

    #[test]
    fn usage_query_without_daemon_opens_local_store_and_keeps_output_format() {
        let dir = tempfile::tempdir().unwrap();
        let output = usage_commands::summary(dir.path(), None).unwrap();
        assert_eq!(output, "input=0 output=0 cached=0");
        assert!(dir.path().join("state.sqlite").is_file());
    }

    #[test]
    fn usage_query_with_daemon_reads_remote_totals_without_opening_local_store() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (probe, _) = listener.accept().unwrap();
            drop(probe);
            let health = r#"{"service":"blora-daemon","protocol_version":1,"status":"ready","capabilities":["sessions.read","sessions.create","sessions.search","sessions.previews","events.history","clients.lease","runs.recovery_checklist"]}"#;
            for (expected_path, expected_auth, body) in [
                ("GET /health ", false, health),
                ("GET /health ", true, health),
                (
                    "GET /api/usage?session=ses_usage ",
                    true,
                    r#"{"input_tokens":7,"output_tokens":5,"cached_tokens":2}"#,
                ),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let request = read_usage_http_request(&mut stream);
                assert!(request.starts_with(expected_path), "{request}");
                assert_eq!(
                    request
                        .to_ascii_lowercase()
                        .contains("authorization: bearer usage-token"),
                    expected_auth,
                    "{request}"
                );
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let record = serde_json::json!({
            "pid": std::process::id(),
            "endpoint": endpoint.to_string(),
            "protocol_version": 1
        });
        std::fs::write(
            dir.path().join("daemon.json"),
            serde_json::to_vec(&record).unwrap(),
        )
        .unwrap();
        std::fs::write(dir.path().join("daemon.control"), "usage-token").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(
                dir.path().join("daemon.control"),
                std::fs::Permissions::from_mode(0o600),
            )
            .unwrap();
        }
        let output = usage_commands::summary(dir.path(), Some("ses_usage")).unwrap();
        assert_eq!(output, "input=7 output=5 cached=2");
        assert!(!dir.path().join("state.sqlite").exists());
        server.join().unwrap();
    }

    fn read_usage_http_request(stream: &mut std::net::TcpStream) -> String {
        use std::io::Read;
        let mut bytes = Vec::new();
        while !bytes.ends_with(b"\r\n\r\n") {
            let mut byte = [0u8; 1];
            let read = stream.read(&mut byte).unwrap();
            assert!(
                read > 0,
                "peer closed before completing request headers: {:?}",
                String::from_utf8_lossy(&bytes)
            );
            bytes.push(byte[0]);
        }
        let headers = String::from_utf8_lossy(&bytes);
        let body_len = headers
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        let start = bytes.len();
        bytes.resize(start + body_len, 0);
        stream.read_exact(&mut bytes[start..]).unwrap();
        String::from_utf8(bytes).unwrap()
    }

    #[test]
    fn tui_backend_option_parses_local_and_daemon_modes() {
        for (args, expected) in [
            (vec!["blora", "tui"], None),
            (vec!["blora", "tui", "--backend", "local"], Some("local")),
            (vec!["blora", "tui", "--backend", "daemon"], Some("daemon")),
        ] {
            assert!(matches!(
                Cli::try_parse_from(args).unwrap().command,
                Some(Commands::Tui { backend, .. }) if backend.as_deref() == expected
            ));
        }
        assert!(Cli::try_parse_from(["blora", "tui", "--backend", "remote"]).is_err());
    }

    #[test]
    fn daemon_backend_mode_requires_live_daemon_without_local_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let error = connect_required_daemon(dir.path()).unwrap_err();
        assert!(error.to_string().contains("daemon is not running"));
        assert!(!dir.path().join("state.sqlite").exists());
    }

    #[test]
    fn local_session_list_fails_closed_when_daemon_owns_home() {
        let dir = tempfile::tempdir().unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        std::fs::write(
            dir.path().join("daemon.json"),
            serde_json::to_vec(&serde_json::json!({
                "pid": std::process::id(),
                "endpoint": listener.local_addr().unwrap().to_string(),
                "protocol_version": 1
            }))
            .unwrap(),
        )
        .unwrap();
        for command in [
            SessionCommands::List,
            SessionCommands::Show {
                id: "ses_local".to_owned(),
            },
            SessionCommands::Replay {
                id: "ses_local".to_owned(),
            },
        ] {
            let error = session_commands::local_command_error(dir.path(), &command).unwrap_err();
            assert!(error.to_string().contains("session daemon-list"));
        }
        assert!(!dir.path().join("state.sqlite").exists());
    }

    #[test]
    fn daemon_only_session_commands_fail_closed_without_local_runtime() {
        let dir = tempfile::tempdir().unwrap();
        let error = connect_required_daemon(dir.path()).unwrap_err();
        assert!(error.to_string().contains("daemon is not running"));
        assert!(error.to_string().contains("will not open local Runtime"));
        assert!(!dir.path().join("state.sqlite").exists());
        assert!(matches!(
            Cli::try_parse_from(["blora", "session", "daemon-show", "ses_remote"])
                .unwrap()
                .command,
            Some(Commands::Session {
                command: SessionCommands::DaemonShow { ref id }
            }) if id == "ses_remote"
        ));
        assert!(matches!(
            Cli::try_parse_from(["blora", "session", "daemon-list"])
                .unwrap()
                .command,
            Some(Commands::Session {
                command: SessionCommands::DaemonList
            })
        ));
    }

    #[test]
    fn daemon_session_list_formatter_shows_typed_summary_fields_and_empty_title() {
        let sessions = vec![blora_tui::daemon_client::DaemonSessionSummary {
            id: "ses_list".to_owned(),
            parent_session_id: None,
            title: None,
            workspace_path: "/workspace/project".to_owned(),
            mode: "code".to_owned(),
            status: "active".to_owned(),
            updated_at: "2026-11-26T01:00:00Z".to_owned(),
            last_sequence: 17,
            run_status: Some("waiting_input".to_owned()),
        }];
        let output = output::format_daemon_session_list(&sessions);
        assert_eq!(output, "ses_list  active  code  -  seq=17");
        assert!(!output.contains("waiting_input"));
    }

    #[test]
    fn daemon_session_snapshot_formatter_uses_only_safe_transcript_details() {
        let snapshot: blora_tui::daemon_client::SessionSnapshot = serde_json::from_value(
            serde_json::json!({
                "id":"ses_safe",
                "title":"safe snapshot",
                "workspace_path":"/workspace",
                "mode":"code",
                "status":"active",
                "last_sequence":2,
                "run_status":"succeeded",
                "transcript":[
                    {"kind":"assistant","text":"hello"},
                    {"kind":"tools","text":"read_file completed","details":{"type":"tools","calls":[{"name":"read_file","status":"completed"}]}}
                ]
            })
        ).unwrap();
        let output = output::format_daemon_session_snapshot(&snapshot);
        assert!(output.contains("ses_safe"));
        assert!(output.contains("assistant: hello"));
        assert!(output.contains("read_file (completed)"));
        assert!(!output.contains("arguments"));
        assert!(!output.contains("output"));
    }

    #[test]
    fn session_run_status_command_parses_session_and_request_ids() {
        let cli = Cli::try_parse_from([
            "blora",
            "session",
            "run-status",
            "--session",
            "ses_x",
            "--request",
            "req_1",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Some(Commands::Session {
                command: SessionCommands::RunStatus { ref session, ref request },
            }) if session == "ses_x" && request == "req_1"
        ));
    }

    #[test]
    fn run_status_query_reads_interrupted_ledger_without_mutating_it() {
        let dir = tempfile::tempdir().unwrap();
        let store = SqliteStore::open(dir.path().join("state.sqlite")).unwrap();
        let runtime = Runtime::new(store);
        let workspace = dir.path().to_string_lossy().into_owned();
        let session_id = runtime
            .create_session(CreateSession {
                title: Some("recovery-check".to_owned()),
                workspace_path: workspace,
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        runtime
            .reserve_run_request(&session_id, "req_interrupted", "private-prompt-hash")
            .unwrap();
        runtime
            .finish_run_request(&session_id, "req_interrupted", None, "interrupted")
            .unwrap();

        let record = runtime
            .get_run_request(&session_id, "req_interrupted")
            .unwrap()
            .unwrap();
        let output = format_run_request_status(&record);
        let stored_again = runtime
            .get_run_request(&session_id, "req_interrupted")
            .unwrap()
            .unwrap();

        assert!(output.contains("status: interrupted"));
        assert!(output.contains("side effects are unknown"));
        assert!(!output.contains("private-prompt-hash"));
        assert_eq!(stored_again.status, "interrupted");
        assert_eq!(stored_again.run_id, None);
    }

    #[test]
    fn interrupted_run_status_warns_without_printing_prompt_hash() {
        let record = blora_storage::RunRequestRecord {
            session_id: SessionId::parse("ses_x").unwrap(),
            request_id: "req_1".to_owned(),
            prompt_hash: "must-not-print-this-hash".to_owned(),
            run_id: None,
            status: "interrupted".to_owned(),
            accepted_at: chrono::DateTime::parse_from_rfc3339("2026-11-24T00:00:00Z")
                .unwrap()
                .to_utc(),
            updated_at: chrono::DateTime::parse_from_rfc3339("2026-11-24T00:01:00Z")
                .unwrap()
                .to_utc(),
        };
        let output = format_run_request_status(&record);
        assert!(output.contains("status: interrupted"));
        assert!(output.contains("external side effects are unknown"));
        assert!(output.contains("new request_id"));
        assert!(output.contains("Do not retry the interrupted request_id"));
        assert!(output.contains("run_id: unknown"));
        assert!(!output.contains(&record.prompt_hash));
    }

    #[test]
    fn daemon_run_status_renders_structured_interrupted_recovery_guidance() {
        let status = blora_tui::daemon_client::RunRequestStatus {
            session_id: "ses_x".to_owned(),
            request_id: "req_interrupted".to_owned(),
            run_id: None,
            status: "interrupted".to_owned(),
            recovery_replacement_request_id: None,
            recovery_guidance: Some(blora_tui::daemon_client::RecoveryGuidance {
                outcome: "unknown".to_owned(),
                automatic_replay: false,
                checks: vec![
                    "canonical event history".to_owned(),
                    "workspace changes".to_owned(),
                ],
                next_step: "only after explicit user review, start a new run with a new request_id"
                    .to_owned(),
                recorded_tools: Vec::new(),
            }),
        };
        let output = output::format_daemon_run_request_status(&status);
        assert!(output.contains("status: interrupted"));
        assert!(output.contains("outcome=unknown, automatic_replay=false"));
        assert!(output.contains("canonical event history; workspace changes"));
        assert!(output.contains("only after explicit user review"));
        assert!(!output.contains("exactly-once"));
    }

    #[test]
    fn permission_parser_accepts_canonical_names_and_legacy_aliases() {
        for (name, expected) in [
            ("default", PermissionMode::Ask),
            ("ask", PermissionMode::Ask),
            ("acceptEdits", PermissionMode::AutoEdit),
            ("auto-edit", PermissionMode::AutoEdit),
            ("auto", PermissionMode::Auto),
            ("plan", PermissionMode::Plan),
            ("bypassPermissions", PermissionMode::Yolo),
            ("yolo", PermissionMode::Yolo),
        ] {
            let cli =
                Cli::try_parse_from(["blora", "--permission", name, "--print", "hello"]).unwrap();
            assert_eq!(cli.permission, Some(expected));
        }
        assert_eq!(
            blora_runtime::RunOptions::default().permission_mode(),
            PermissionMode::Auto
        );
    }

    #[test]
    fn auto_is_not_a_bypass_even_with_yes() {
        for args in [
            vec!["blora", "--permission", "auto", "--yes", "--print", "hi"],
            vec![
                "blora",
                "run",
                "--session",
                "ses_x",
                "--permission",
                "auto",
                "--yes",
                "hi",
            ],
        ] {
            let cli = Cli::try_parse_from(args).unwrap();
            let (permission, yes) = match cli.command {
                Some(Commands::Run {
                    permission, yes, ..
                }) => (permission, yes),
                None => (cli.permission, cli.yes),
                _ => unreachable!(),
            };
            assert!(yes);
            assert_eq!(permission, Some(PermissionMode::Auto));
            assert!(!permission.map_or(yes, PermissionMode::auto_approve));
        }
    }

    #[test]
    fn run_accepts_permission_mode() {
        let cli = Cli::try_parse_from([
            "blora",
            "run",
            "--session",
            "ses_x",
            "--permission",
            "auto-edit",
            "hi",
        ])
        .unwrap();
        match cli.command {
            Some(Commands::Run { permission, .. }) => {
                assert_eq!(permission, Some(PermissionMode::AutoEdit));
            }
            other => panic!("unexpected {other:?}"),
        }
        assert!(
            Cli::try_parse_from(["blora", "run", "--session", "s", "--permission", "x", "hi"])
                .is_err()
        );
    }

    #[test]
    fn health_verification_rejects_non_blora_or_unready_service() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 2048];
            let _ = stream.read(&mut request).unwrap();
            let body = r#"{"service":"other-service","protocol_version":1,"status":"ready"}"#;
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        let error = daemon::verify_health(endpoint).unwrap_err();
        assert!(error.to_string().contains("not a ready Blora daemon"));
        server.join().unwrap();
    }

    #[test]
    fn daemon_background_start_flag_parses() {
        let cli = Cli::try_parse_from([
            "blora",
            "--home",
            "/tmp/blora-home",
            "daemon",
            "start",
            "--background",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Some(Commands::Daemon {
                command: DaemonCommands::Start {
                    background: true,
                    ..
                }
            })
        ));
    }

    #[test]
    fn bare_blora_has_no_subcommand() {
        let cli = Cli::try_parse_from(["blora"]).unwrap();
        assert!(cli.command.is_none());
    }

    #[test]
    fn sdk_gateway_cli_is_explicit_loopback_only_and_respects_home_lock() {
        let cli = Cli::try_parse_from([
            "blora",
            "--home",
            "/tmp/sdk-home",
            "gateway",
            "--sdk-only",
            "--workspace",
            "/tmp/sdk-workspace",
        ])
        .unwrap();
        assert_eq!(
            cli.home.as_deref(),
            Some(std::path::Path::new("/tmp/sdk-home"))
        );
        assert!(matches!(
            cli.command,
            Some(Commands::Gateway {
                sdk_only: true,
                bind: None,
                workspace: Some(_)
            })
        ));
        assert!(matches!(
            Cli::try_parse_from(["blora", "gateway"]).unwrap().command,
            Some(Commands::Gateway {
                sdk_only: false,
                ..
            })
        ));

        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let workspace = temp.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        assert!(
            web_service::serve_sdk_gateway(Some(&home), "0.0.0.0:0", Some(workspace.clone()))
                .unwrap_err()
                .to_string()
                .contains("loopback")
        );
        assert!(
            web_service::serve_sdk_gateway(None, "127.0.0.1:0", Some(workspace.clone()))
                .unwrap_err()
                .to_string()
                .contains("dedicated --home")
        );
        assert!(
            web_service::serve_sdk_gateway(Some(&home), "127.0.0.1:0", None)
                .unwrap_err()
                .to_string()
                .contains("isolated --workspace")
        );
        assert!(
            web_service::serve_sdk_gateway(
                Some(&home),
                "127.0.0.1:0",
                Some(temp.path().to_path_buf()),
            )
            .unwrap_err()
            .to_string()
            .contains("non-overlapping")
        );
        let _owner = daemon::acquire_exclusive_home(&home).unwrap();
        assert!(
            web_service::serve_sdk_gateway(Some(&home), "127.0.0.1:0", Some(workspace))
                .unwrap_err()
                .to_string()
                .contains("owns this BLORA_HOME")
        );
    }

    #[test]
    fn web_subcommand_parses() {
        let cli = Cli::try_parse_from(["blora", "web", "--bind", "127.0.0.1:9000"]).unwrap();
        match cli.command {
            Some(Commands::Web { bind, .. }) => assert_eq!(bind, "127.0.0.1:9000"),
            other => panic!("expected web, got {other:?}"),
        }
    }

    #[test]
    fn github_commands_parse() {
        let install = Cli::try_parse_from([
            "blora",
            "github",
            "install",
            "--provider",
            "openai",
            "--force",
        ])
        .unwrap();
        match install.command {
            Some(Commands::Github {
                command:
                    GithubCommands::Install {
                        force,
                        provider,
                        permission,
                        ..
                    },
            }) => {
                assert_eq!(permission, "auto");
                assert!(force);
                assert_eq!(provider.as_deref(), Some("openai"));
            }
            other => panic!("unexpected {other:?}"),
        }
        let run = Cli::try_parse_from([
            "blora",
            "github",
            "run",
            "--dry-run",
            "--event",
            "event.json",
        ])
        .unwrap();
        match run.command {
            Some(Commands::Github {
                command: GithubCommands::Run { dry_run, event, .. },
            }) => {
                assert!(dry_run);
                assert_eq!(event.unwrap(), PathBuf::from("event.json"));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn print_flag_parses_prompt_and_format() {
        let cli = Cli::try_parse_from([
            "blora",
            "-p",
            "fix the tests",
            "--output-format",
            "json",
            "--permission",
            "yolo",
            "--max-turns",
            "4",
        ])
        .unwrap();
        assert_eq!(cli.print.as_deref(), Some("fix the tests"));
        assert!(cli.command.is_none());
        assert_eq!(cli.output_format, "json");
        assert_eq!(cli.max_turns, Some(4));
        assert_eq!(cli.permission, Some(PermissionMode::Yolo));
    }

    #[test]
    fn web_flag_parses() {
        let cli = Cli::try_parse_from(["blora", "--web"]).unwrap();
        assert!(cli.web);
        assert!(cli.print.is_none());
        assert!(cli.command.is_none());
        assert_eq!(cli.bind, "127.0.0.1:8787");
    }

    #[test]
    fn web_flag_accepts_bind() {
        let cli = Cli::try_parse_from(["blora", "--web", "--bind", "127.0.0.1:9000"]).unwrap();
        assert!(cli.web);
        assert_eq!(cli.bind, "127.0.0.1:9000");
    }

    #[cfg(unix)]
    #[test]
    fn cli_cannot_open_second_runtime_while_daemon_lock_is_held() {
        let dir = tempfile::tempdir().unwrap();
        let address = "127.0.0.1:8787".parse().unwrap();
        let _owner = daemon::DaemonLock::acquire(dir.path(), address).unwrap();
        let error = match open_store(Some(dir.path())) {
            Ok(_) => panic!("ordinary CLI command opened a second Runtime"),
            Err(error) => error,
        };
        assert!(error.to_string().contains("daemon owns this BLORA_HOME"));
    }

    #[test]
    fn global_home_before_subcommand_does_not_become_print_prompt() {
        let cli =
            Cli::try_parse_from(["blora", "--home", "/tmp/blora-home", "daemon", "start"]).unwrap();
        assert_eq!(cli.home, Some(PathBuf::from("/tmp/blora-home")));
        assert!(cli.print.is_none());
        assert!(matches!(
            cli.command,
            Some(Commands::Daemon {
                command: DaemonCommands::Start { .. }
            })
        ));
    }

    #[test]
    fn backup_command_parses() {
        let cli = Cli::try_parse_from(["blora", "backup", "/tmp/state.sqlite"]).unwrap();
        match cli.command {
            Some(Commands::Backup { path }) => {
                assert_eq!(path.unwrap(), PathBuf::from("/tmp/state.sqlite"));
            }
            other => panic!("expected backup, got {other:?}"),
        }
    }

    #[test]
    fn agent_resume_command_parses() {
        let cli =
            Cli::try_parse_from(["blora", "agent", "resume", "agt_x", "continue work"]).unwrap();
        match cli.command {
            Some(Commands::Agent {
                command: AgentCommands::Resume { id, prompt, .. },
            }) => {
                assert_eq!(id, "agt_x");
                assert_eq!(prompt, "continue work");
            }
            other => panic!("expected agent resume, got {other:?}"),
        }
    }

    #[test]
    fn agent_cancel_command_parses() {
        let cli = Cli::try_parse_from(["blora", "agent", "cancel", "agt_x"]).unwrap();
        match cli.command {
            Some(Commands::Agent {
                command: AgentCommands::Cancel { id },
            }) => assert_eq!(id, "agt_x"),
            other => panic!("expected agent cancel, got {other:?}"),
        }
    }

    #[test]
    fn agent_message_command_parses_sender_and_delivery() {
        let cli = Cli::try_parse_from([
            "blora",
            "agent",
            "message",
            "agt_x",
            "hello",
            "--from",
            "ses_parent",
            "--delivery",
            "wake",
            "--message-id",
            "msg-1",
        ])
        .unwrap();
        assert!(matches!(cli.command, Some(Commands::Agent {
            command: AgentCommands::Message { delivery, message_id, .. }
        }) if delivery == "wake" && message_id.as_deref() == Some("msg-1")));
    }

    #[test]
    fn agent_follow_up_command_accepts_stable_request_key() {
        let cli = Cli::try_parse_from([
            "blora",
            "agent",
            "follow-up",
            "agt_x",
            "continue",
            "--request-key",
            "retry-1",
        ])
        .unwrap();
        assert!(matches!(cli.command, Some(Commands::Agent {
            command: AgentCommands::FollowUp { request_key, .. }
        }) if request_key.as_deref() == Some("retry-1")));
    }

    #[test]
    fn agent_team_board_command_parses_session_and_action() {
        let cli = Cli::try_parse_from([
            "blora",
            "agent",
            "team-board",
            "ses_owner",
            "team_a retry task_1",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Some(Commands::Agent {
                command: AgentCommands::TeamBoard { session, command }
            }) if session == "ses_owner" && command == "team_a retry task_1"
        ));
    }

    #[test]
    fn task_create_command_parses_owned_options() {
        let cli = Cli::try_parse_from([
            "blora",
            "task",
            "create",
            "--session",
            "ses_example",
            "--title",
            "scheduled",
            "--prompt",
            "run later",
            "--in",
            "5m",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Some(Commands::Task {
                command: TaskCommands::Create {
                    session,
                    title,
                    r#in: Some(delay),
                    ..
                }
            }) if session == "ses_example" && title == "scheduled" && delay == "5m"
        ));
    }

    #[test]
    fn session_run_status_command_parses_named_options() {
        let cli = Cli::try_parse_from([
            "blora",
            "session",
            "run-status",
            "--session",
            "ses_example",
            "--request",
            "req_example",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Some(Commands::Session {
                command: SessionCommands::RunStatus { session, request }
            }) if session == "ses_example" && request == "req_example"
        ));
    }
}
