use crate::{Runtime, SessionCommands};
use blora_types::SessionId;
use std::path::Path;

pub(crate) fn dispatch(
    home: &Path,
    command: &SessionCommands,
) -> Result<(), Box<dyn std::error::Error>> {
    match command {
        SessionCommands::DaemonList => {
            let client = crate::daemon::connect_required(home)?;
            println!(
                "{}",
                crate::output::format_daemon_session_list(&client.list_session_summaries()?)
            );
        }
        SessionCommands::DaemonShow { id } => {
            let client = crate::daemon::connect_required(home)?;
            let session_id = SessionId::parse(id)?;
            println!(
                "{}",
                crate::output::format_daemon_session_snapshot(
                    &client.show_session(session_id.as_str())?
                )
            );
        }
        SessionCommands::RunStatus { session, request } => {
            let session_id = SessionId::parse(session)?;
            if crate::daemon::read_discovery(home)?.is_some() {
                let client = blora_tui::daemon_client::DaemonClient::connect_discovered(home)?;
                println!(
                    "{}",
                    crate::output::format_daemon_run_request_status(
                        &client.run_status(session_id.as_str(), request)?
                    )
                );
            } else {
                let runtime = Runtime::new(crate::open_store(Some(home))?);
                let record = runtime
                    .get_run_request(&session_id, request)?
                    .ok_or_else(|| {
                        format!("run request {request} was not found for session {session_id}")
                    })?;
                println!("{}", crate::output::format_run_request_status(&record));
            }
        }
        _ => unreachable!("only daemon session commands are dispatched here"),
    }
    Ok(())
}
