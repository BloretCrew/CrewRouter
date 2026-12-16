use crate::{
    Commands, Runtime, SessionCommands, agent_commands, run_commands, session_commands,
    task_commands,
};

pub(crate) fn dispatch(
    runtime: Runtime,
    command: Commands,
    recap: Option<bool>,
) -> Result<(), Box<dyn std::error::Error>> {
    match command {
        Commands::License
        | Commands::Permissions { .. }
        | Commands::Web { .. }
        | Commands::Serve { .. }
        | Commands::Acp
        | Commands::Sdk { .. }
        | Commands::Daemon { .. }
        | Commands::Backup { .. }
        | Commands::Restore { .. }
        | Commands::Usage { .. }
        | Commands::Session {
            command: SessionCommands::DaemonList | SessionCommands::DaemonShow { .. },
        }
        | Commands::Gateway { .. }
        | Commands::User { .. }
        | Commands::Plugin { .. }
        | Commands::Memory { .. }
        | Commands::Github { .. }
        | Commands::Connect { .. } => unreachable!(),
        Commands::Task { command } => task_commands::dispatch(&runtime, command)?,
        Commands::Agent { command } => agent_commands::dispatch(&runtime, command)?,
        Commands::Tui { .. } => {
            unreachable!("TUI backend mode is dispatched before Runtime construction")
        }
        Commands::Session { command } => session_commands::dispatch(&runtime, command)?,
        Commands::Run {
            session,
            prompt,
            yes,
            permission,
            model,
            provider,
            worktree,
        } => run_commands::dispatch(
            &runtime, session, prompt, yes, permission, model, provider, worktree, recap,
        )?,
    }
    Ok(())
}
