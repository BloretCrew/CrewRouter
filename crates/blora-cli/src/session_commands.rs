use crate::output::format_run_request_status;
use blora_runtime::Runtime;
use blora_storage::CreateSession;
use blora_types::{Mode, SessionId};
use clap::Subcommand;
use std::path::Path;

use crate::daemon;

#[derive(Debug, Subcommand)]
pub(crate) enum SessionCommands {
    Create {
        #[arg(long)]
        workspace: std::path::PathBuf,
        #[arg(long)]
        title: Option<String>,
        /// Session mode: code, work, agent, or imagine.
        #[arg(long, default_value = "code")]
        mode: String,
    },
    List,
    Show {
        id: String,
    },
    /// Read-only session listing from the active daemon (never opens local Runtime).
    DaemonList,
    /// Read-only session snapshot from the active daemon (never opens local Runtime).
    DaemonShow {
        id: String,
    },
    Replay {
        id: String,
    },
    Compact {
        id: String,
    },
    Fork {
        id: String,
    },
    Export {
        id: String,
    },
    Archive {
        id: String,
    },
    Resume {
        id: String,
    },
    Search {
        query: String,
    },
    /// Inspect a durable asynchronous run request without replaying it.
    /// The daemon must be stopped; while it runs, use the daemon viewer.
    RunStatus {
        #[arg(long)]
        session: String,
        #[arg(long)]
        request: String,
    },
}

pub(crate) fn local_command_error(
    home: &Path,
    command: &SessionCommands,
) -> Result<(), Box<dyn std::error::Error>> {
    if daemon::read_discovery(home)?.is_some()
        && matches!(
            command,
            SessionCommands::List | SessionCommands::Show { .. } | SessionCommands::Replay { .. }
        )
    {
        return Err("local session list/show is unavailable while daemon owns this home; use `session daemon-list` or `session daemon-show <id>` for read-only daemon data".into());
    }
    Ok(())
}

pub(super) fn dispatch(
    runtime: &Runtime,
    command: SessionCommands,
) -> Result<(), Box<dyn std::error::Error>> {
    match command {
        SessionCommands::Create {
            workspace,
            title,
            mode,
        } => {
            let id = runtime.create_session(CreateSession {
                title,
                workspace_path: workspace
                    .canonicalize()
                    .unwrap_or(workspace)
                    .display()
                    .to_string(),
                mode: Mode::parse(&mode)?,
                parent_session_id: None,
            })?;
            println!("{id}");
        }
        SessionCommands::DaemonList | SessionCommands::DaemonShow { .. } => {
            unreachable!("daemon-only session commands are handled before Runtime dispatch")
        }
        SessionCommands::List => {
            for session in runtime.list_sessions()? {
                println!(
                    "{}  {}  {}  {}  seq={}",
                    session.id,
                    session.status.as_str(),
                    session.mode.as_str(),
                    session.title.as_deref().unwrap_or("-"),
                    session.last_sequence
                );
            }
        }
        SessionCommands::Show { id } | SessionCommands::Replay { id } => {
            crate::output::print_projection(runtime, &SessionId::parse(&id)?)?;
        }
        SessionCommands::Compact { id } => {
            let summary = runtime.compact(&SessionId::parse(&id)?)?;
            println!("{summary}");
        }
        SessionCommands::Fork { id } => {
            let child = runtime.fork_session(&SessionId::parse(&id)?)?;
            println!("{child}");
        }
        SessionCommands::Export { id } => {
            let value = runtime.export_session(&SessionId::parse(&id)?)?;
            println!("{}", serde_json::to_string_pretty(&value)?);
        }
        SessionCommands::Archive { id } => {
            runtime.archive_session(&SessionId::parse(&id)?)?;
            println!("archived {id}");
        }
        SessionCommands::Resume { id } => {
            runtime.resume_session(&SessionId::parse(&id)?)?;
            println!("resumed {id}");
        }
        SessionCommands::Search { query } => {
            for session in runtime.search_sessions(&query)? {
                println!(
                    "{}  {}  {}",
                    session.id,
                    session.status.as_str(),
                    session.title.as_deref().unwrap_or("-")
                );
            }
        }
        SessionCommands::RunStatus { session, request } => {
            let session_id = SessionId::parse(&session)?;
            let record = runtime
                .get_run_request(&session_id, &request)?
                .ok_or_else(|| {
                    format!("run request {request} was not found for session {session_id}")
                })?;
            println!("{}", format_run_request_status(&record));
        }
    }
    Ok(())
}
