// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use crate::state_commands::resolve_home;
use crate::{daemon, tui_commands};
use clap::Subcommand;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Subcommand)]
pub(crate) enum DaemonCommands {
    /// Run the daemon in the foreground or detach on Unix.
    Start {
        #[arg(long, default_value = "127.0.0.1:8787")]
        bind: String,
        /// Detach the daemon into a background process (Unix and Windows).
        #[arg(long)]
        background: bool,
    },
    /// Show the discovered daemon endpoint, active sessions and interrupted runs.
    Status {
        /// Print machine-readable status.
        #[arg(long)]
        json: bool,
    },
    /// Attach a limited terminal session viewer to the daemon.
    Attach,
    /// Supervise a foreground daemon and restart it after unexpected exit.
    Supervise {
        #[arg(long, default_value = "127.0.0.1:8787")]
        bind: String,
        #[arg(long)]
        workspace: Option<PathBuf>,
        /// Maximum automatic restarts; 0 means unlimited with capped backoff.
        #[arg(long, default_value_t = 5)]
        max_restarts: u32,
    },
    /// Stop the discovered daemon and wait for graceful shutdown.
    Stop {
        /// Explicitly cancel active runs before stopping.
        #[arg(long)]
        stop_running: bool,
    },
}

pub(crate) fn dispatch(
    explicit_home: Option<&Path>,
    explicit_workspace: Option<&Path>,
    command: DaemonCommands,
) -> Result<(), Box<dyn std::error::Error>> {
    let home = resolve_home(explicit_home)?;
    match command {
        DaemonCommands::Start { bind, background } => {
            if background {
                return start_background(&home, explicit_workspace, &bind);
            }
            let address: std::net::SocketAddr = bind.parse()?;
            if !address.ip().is_loopback() {
                return Err("daemon only supports loopback addresses".into());
            }
            let owner = daemon::acquire_exclusive_home(&home)?;
            let runtime_handle = tokio::runtime::Runtime::new()?;
            let listener =
                runtime_handle.block_on(async { tokio::net::TcpListener::bind(address).await })?;
            let bound_address = listener.local_addr()?;
            let control_token = uuid::Uuid::new_v4().to_string();
            let instance_id = uuid::Uuid::new_v4();
            let runtime = Arc::new(crate::state_commands::agent_runtime(
                open_store_daemon_owner(&home)?,
            ));
            runtime.recover_interrupted_run_requests()?;
            runtime.reconcile_stale_agents()?;
            let workspace = explicit_workspace
                .map(Path::to_path_buf)
                .unwrap_or(std::env::current_dir()?);
            let workspace = workspace.canonicalize()?;
            let lock = daemon::DaemonLock::publish(
                owner,
                &home,
                bound_address,
                instance_id,
                &control_token,
            )?;
            println!("Blora daemon listening on http://{bound_address}");
            runtime_handle.block_on(blora_server::serve_with_listener_and_control_at(
                runtime,
                listener,
                workspace,
                false,
                shutdown_signal(),
                control_token,
                instance_id.to_string(),
                Some(home.clone()),
            ))?;
            drop(runtime_handle);
            drop(lock);
            Ok(())
        }
        DaemonCommands::Supervise {
            bind,
            workspace,
            max_restarts,
        } => daemon::supervise(
            &home,
            workspace.as_deref().or(explicit_workspace),
            &bind,
            max_restarts,
        ),
        DaemonCommands::Stop { stop_running } => {
            let client = connect_required(&home)?;
            if let Err(error) = client.stop_daemon(stop_running) {
                if !stop_running {
                    return Err(format!("{error}; use `blora daemon status` to inspect work or `blora daemon stop --stop-running` to explicitly cancel active runs").into());
                }
                return Err(error.into());
            }
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(35);
            while std::time::Instant::now() < deadline {
                if daemon::shutdown_complete(&home)? {
                    println!("daemon stopped gracefully; home lock released");
                    return Ok(());
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            Err("daemon accepted stop but did not release its discovery record and home lock within 35 seconds".into())
        }
        DaemonCommands::Attach => {
            let client = tui_commands::ensure_daemon(&home, explicit_workspace)?;
            blora_tui::daemon_ui::run_daemon_client(client)
        }
        DaemonCommands::Status { json } => daemon::status(&home, json),
    }
}

fn start_background(
    home: &Path,
    workspace: Option<&Path>,
    bind: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    daemon::start_background(home, workspace, bind)
}

fn connect_required(
    home: &Path,
) -> Result<blora_tui::daemon_client::DaemonClient, Box<dyn std::error::Error>> {
    daemon::connect_required(home)
}

pub(crate) fn open_store_daemon_owner(
    home: &Path,
) -> Result<blora_storage::SqliteStore, Box<dyn std::error::Error>> {
    Ok(blora_storage::SqliteStore::open(home.join("state.sqlite"))?)
}

pub(crate) async fn shutdown_signal() {
    #[cfg(unix)]
    if let Ok(mut terminate) =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
    {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {},
            _ = terminate.recv() => {},
        }
        return;
    }
    let _ = tokio::signal::ctrl_c().await;
}
