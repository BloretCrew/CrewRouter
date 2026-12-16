// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use crate::state_commands::open_store;
use crate::{Runtime, daemon};
use std::path::Path;

pub(super) enum Backend {
    Local(Runtime),
    Daemon(blora_tui::daemon_client::DaemonClient),
}

pub(super) fn resolve_backend(
    home: &Path,
    backend: &str,
) -> Result<Backend, Box<dyn std::error::Error>> {
    match backend {
        "local" => {
            ensure_local(home)?;
            Ok(Backend::Local(crate::state_commands::agent_runtime(
                open_store(Some(home))?,
            )))
        }
        "daemon" => Ok(Backend::Daemon(daemon::connect_required(home)?)),
        _ => Err(format!("unsupported TUI backend: {backend}").into()),
    }
}

pub(super) fn ensure_daemon(
    home: &Path,
    workspace: Option<&Path>,
) -> Result<blora_tui::daemon_client::DaemonClient, Box<dyn std::error::Error>> {
    daemon::ensure_running(home, workspace)
}

pub(super) fn run(
    home: &Path,
    workspace: Option<&Path>,
    backend: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    let workspace_path = workspace.map(Path::to_path_buf);
    let backend = match backend {
        None => Backend::Daemon(ensure_daemon(home, workspace)?),
        Some(backend) => resolve_backend(home, backend)?,
    };
    match backend {
        Backend::Daemon(client) => blora_tui::run_daemon(client)?,
        Backend::Local(runtime) => {
            eprintln!(
                "`blora tui --backend local` is deprecated; use `blora` to attach to the daemon."
            );
            let workspace = workspace_path.unwrap_or(std::env::current_dir()?);
            blora_tui::run(&runtime, &workspace)?;
        }
    }
    Ok(())
}

fn ensure_local(home: &Path) -> Result<(), Box<dyn std::error::Error>> {
    ensure_local_with_discovery(daemon::read_discovery(home)?.is_some())
}

fn ensure_local_with_discovery(discovered: bool) -> Result<(), Box<dyn std::error::Error>> {
    if discovered {
        return Err("local TUI cannot open daemon-owned state; use `blora tui --backend daemon` for the main TUI or `blora daemon attach` for the separate viewer".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_backend_refuses_daemon_owned_home_before_opening_store() {
        let directory = tempfile::tempdir().unwrap();
        let error = ensure_local_with_discovery(true).unwrap_err();
        assert!(
            error
                .to_string()
                .contains("local TUI cannot open daemon-owned state")
        );
        assert!(!directory.path().join("state.sqlite").exists());
    }

    #[test]
    fn local_backend_is_allowed_without_daemon_discovery() {
        let directory = tempfile::tempdir().unwrap();
        ensure_local_with_discovery(false).unwrap();
        assert!(!directory.path().join("state.sqlite").exists());
        let error = ensure_local_with_discovery(true).unwrap_err();
        assert!(error.to_string().contains("blora daemon attach"));
        assert!(error.to_string().contains("blora tui --backend daemon"));
        assert!(!directory.path().join("state.sqlite").exists());
    }

    #[test]
    fn daemon_backend_fails_closed_without_local_store_fallback() {
        let directory = tempfile::tempdir().unwrap();
        let error = match resolve_backend(directory.path(), "daemon") {
            Ok(_) => panic!("daemon backend unexpectedly connected"),
            Err(error) => error,
        };
        assert!(error.to_string().contains("daemon is not running"));
        assert!(!directory.path().join("state.sqlite").exists());
    }
}
