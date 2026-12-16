// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use clap::Parser;

use crate::cli_schema::{Cli, Commands};
use crate::session_commands::SessionCommands;
use crate::state_commands::{open_store, resolve_home};
use crate::{
    acp, agent_commands, command_dispatch, connect_commands, daemon, daemon_commands,
    daemon_session_commands, github, memory_commands, permission_commands, plugin_commands,
    run_commands, session_commands, state_commands, tui_commands, usage_commands, user_commands,
    web_service,
};
use blora_runtime::PermissionMode;

pub(super) fn run() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_writer(std::io::stderr)
        .init();

    let cli = Cli::parse();
    let recap = cli.recap_option();
    match cli.command {
        None if cli.web => web_service::serve(cli.home.as_deref(), &cli.bind, cli.workspace, false),
        None if cli.print.is_some() => run_commands::headless(
            &cli,
            crate::state_commands::agent_runtime(open_store(cli.home.as_deref())?),
        ),
        None => {
            let home = resolve_home(cli.home.as_deref())?;
            tui_commands::run(&home, cli.workspace.as_deref(), None)
        }
        Some(Commands::Permissions { command }) => {
            let home = resolve_home(cli.home.as_deref())?;
            permission_commands::dispatch(&home, command)
        }
        Some(Commands::Daemon { command }) => {
            daemon_commands::dispatch(cli.home.as_deref(), cli.workspace.as_deref(), command)
        }
        Some(Commands::License) => {
            println!("{}", crate::LICENSE_NOTICE);
            Ok(())
        }
        Some(Commands::Web { bind, workspace } | Commands::Serve { bind, workspace }) => {
            let workspace = workspace.or(cli.workspace);
            web_service::serve(cli.home.as_deref(), &bind, workspace, false)
        }
        Some(Commands::Gateway {
            bind,
            workspace,
            sdk_only,
        }) => web_service::serve_gateway(
            cli.home.as_deref(),
            bind.as_deref(),
            workspace.or(cli.workspace),
            sdk_only,
        ),
        Some(Commands::Acp) => {
            let runtime = crate::state_commands::agent_runtime(open_store(cli.home.as_deref())?);
            let workspace = cli.workspace.unwrap_or(std::env::current_dir()?);
            acp::serve(&runtime, &workspace)
        }
        Some(Commands::Sdk {
            stdio: _,
            allow_test_provider,
        }) => blora_sdk_protocol::serve_stdio(allow_test_provider).map_err(Into::into),
        Some(Commands::Backup { path }) => state_commands::backup(cli.home.as_deref(), path),
        Some(Commands::Restore { path }) => state_commands::restore(cli.home.as_deref(), &path),
        Some(Commands::User { command }) => {
            let runtime = crate::state_commands::agent_runtime(open_store(cli.home.as_deref())?);
            user_commands::dispatch(&runtime, command)
        }
        Some(Commands::Plugin { command }) => {
            let workspace = cli.workspace.unwrap_or(std::env::current_dir()?);
            plugin_commands::dispatch(&workspace, command)
        }
        Some(Commands::Memory { command }) => {
            let runtime = crate::state_commands::agent_runtime(open_store(cli.home.as_deref())?);
            memory_commands::dispatch(&runtime, command)
        }
        Some(Commands::Github { command }) => {
            github::dispatch(command, cli.home.as_deref(), cli.workspace)
        }
        Some(Commands::Connect { command }) => {
            connect_commands::dispatch(cli.home.as_deref(), &command)
        }
        Some(Commands::Tui { workspace, backend }) => {
            let home = resolve_home(cli.home.as_deref())?;
            let workspace = workspace.or(cli.workspace);
            tui_commands::run(&home, workspace.as_deref(), backend.as_deref())
        }
        Some(Commands::Session {
            command: command @ SessionCommands::DaemonList,
        })
        | Some(Commands::Session {
            command: command @ SessionCommands::DaemonShow { .. },
        })
        | Some(Commands::Session {
            command: command @ SessionCommands::RunStatus { .. },
        }) => {
            let home = resolve_home(cli.home.as_deref())?;
            daemon_session_commands::dispatch(&home, &command)
        }
        Some(Commands::Usage { session }) => {
            let home = resolve_home(cli.home.as_deref())?;
            println!("{}", usage_commands::summary(&home, session.as_deref())?);
            Ok(())
        }
        Some(Commands::Agent {
            command: agent_commands::AgentCommands::TeamBoard { session, command },
        }) => {
            let home = resolve_home(cli.home.as_deref())?;
            let client = daemon::connect_required(&home)?;
            agent_commands::dispatch_team_board(&client, &session, &command)
        }
        Some(other) => {
            if let Commands::Session { command } = &other {
                let home = resolve_home(cli.home.as_deref())?;
                session_commands::local_command_error(&home, command)?;
            }
            let runtime = crate::state_commands::agent_runtime(open_store(cli.home.as_deref())?);
            command_dispatch::dispatch(runtime, other, recap)
        }
    }
}

pub(crate) fn parse_permission(text: &str) -> Result<PermissionMode, String> {
    PermissionMode::parse(text).ok_or_else(|| {
        format!("expected auto, acceptEdits, default, plan, or bypassPermissions (got {text})")
    })
}
