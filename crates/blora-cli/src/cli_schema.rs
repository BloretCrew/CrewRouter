// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::path::PathBuf;

use blora_runtime::PermissionMode;
use clap::{Parser, Subcommand};

use crate::startup::parse_permission;
use crate::{
    agent_commands::AgentCommands, daemon_commands::DaemonCommands, github::GithubCommands,
    memory_commands::MemoryCommands, plugin_commands::PluginCommands,
    session_commands::SessionCommands, task_commands::TaskCommands, user_commands::UserCommands,
};

#[derive(Parser)]
#[command(
    name = "blora",
    version,
    about = "Blora Agent. Run `blora` for the TUI, `blora -p` for a headless one-shot, `blora --web` for the browser UI.",
    after_help = crate::LICENSE_NOTICE,
    subcommand_precedence_over_arg = true
)]
pub(crate) struct Cli {
    /// Override Blora home directory (default: $BLORA_HOME or ~/.blora).
    /// A non-default home does not auto-connect the shared connector unless
    /// BLORA_CONNECTOR_CONFIG is set explicitly.
    #[arg(long, global = true, env = "BLORA_HOME")]
    pub(crate) home: Option<PathBuf>,
    /// Workspace for TUI or Web (default: current directory).
    #[arg(long, global = true)]
    pub(crate) workspace: Option<PathBuf>,
    /// Open the local Web UI instead of the TUI.
    #[arg(long)]
    pub(crate) web: bool,
    /// Bind address used with `--web` (default: 127.0.0.1:8787). If it is taken, `--web`
    /// asks whether to release the port, use a random port (the default), or open the
    /// existing service.
    #[arg(long, default_value = "127.0.0.1:8787")]
    pub(crate) bind: String,
    /// Headless one-shot. Creates a session, runs the prompt, prints the result, and exits.
    #[arg(short = 'p', long = "print", num_args = 0..=1, default_missing_value = "")]
    pub(crate) print: Option<String>,
    /// Output for `--print`: `text`, `json`, or `stream-json`.
    #[arg(long, default_value = "text", value_parser = ["text", "json", "stream-json"])]
    pub(crate) output_format: String,
    /// Turn budget for `--print` (default 40).
    #[arg(long)]
    pub(crate) max_turns: Option<u32>,
    /// Existing session for `--print` (`ses_…`). Omit to create one.
    #[arg(long)]
    pub(crate) session: Option<String>,
    /// Permission mode for `--print`: auto (default), acceptEdits, default, plan, or bypassPermissions. Overrides --yes.
    #[arg(long, value_parser = parse_permission)]
    pub(crate) permission: Option<PermissionMode>,
    /// Explicitly request full-auto permissions (`--permission bypassPermissions`) for `--print`.
    #[arg(long)]
    pub(crate) yes: bool,
    /// Model override for `--print`.
    #[arg(long)]
    pub(crate) model: Option<String>,
    /// Provider for `--print`: openai, responses, anthropic, or a saved provider.
    #[arg(long)]
    pub(crate) provider: Option<String>,
    /// Enable the completion review for this run.
    #[arg(long, global = true, conflicts_with = "no_recap")]
    pub(crate) recap: bool,
    /// Disable the completion review for this run.
    #[arg(long = "no-recap", global = true, conflicts_with = "recap")]
    pub(crate) no_recap: bool,
    #[command(subcommand)]
    pub(crate) command: Option<Commands>,
}

impl Cli {
    /// Per-run completion-review override from `--recap` / `--no-recap`.
    pub(crate) fn recap_option(&self) -> Option<bool> {
        if self.recap {
            Some(true)
        } else if self.no_recap {
            Some(false)
        } else {
            None
        }
    }
}

#[derive(Debug, Subcommand)]
pub(crate) enum Commands {
    /// Inspect or edit deterministic permission rules in the user config.
    Permissions {
        #[command(subcommand)]
        command: PermissionCommands,
    },
    /// Print license information.
    License,
    /// Session commands.
    Session {
        #[command(subcommand)]
        command: SessionCommands,
    },
    /// Run an agent turn against a session.
    Run {
        /// Session identifier (`ses_…`).
        #[arg(long)]
        session: String,
        /// User prompt.
        prompt: String,
        /// Explicitly request full-auto permissions (same as `--permission bypassPermissions`).
        #[arg(long)]
        yes: bool,
        /// Permission mode: auto (default), acceptEdits, default, plan, or bypassPermissions. Overrides --yes.
        #[arg(long, value_parser = parse_permission)]
        permission: Option<PermissionMode>,
        /// Model name override.
        #[arg(long)]
        model: Option<String>,
        /// Provider: openai, responses, anthropic, or a saved provider.
        #[arg(long)]
        provider: Option<String>,
        /// Run tools in a detached git worktree.
        #[arg(long)]
        worktree: bool,
    },
    /// Run the local daemon in the foreground or detach on Unix.
    Daemon {
        #[command(subcommand)]
        command: DaemonCommands,
    },
    /// Agent Client Protocol over stdin/stdout.
    Acp,
    /// Agent SDK JSON-RPC protocol over stdin/stdout.
    Sdk {
        /// Use newline-delimited JSON-RPC on stdin/stdout.
        #[arg(long, default_value_t = true)]
        stdio: bool,
        /// Enable deterministic scripted providers for offline tests only.
        #[arg(long)]
        allow_test_provider: bool,
    },
    /// Open the local Web UI.
    Web {
        #[arg(long, default_value = "127.0.0.1:8787")]
        bind: String,
        #[arg(long)]
        workspace: Option<PathBuf>,
    },
    /// Alias for the default TUI entry. Prefer `blora`.
    #[command(hide = true)]
    Tui {
        #[arg(long)]
        workspace: Option<PathBuf>,
        /// Explicit backend override. By default, connect to or start the local daemon.
        #[arg(long, value_parser = ["local", "daemon"])]
        backend: Option<String>,
    },
    /// Alias for `blora web`.
    #[command(hide = true)]
    Serve {
        #[arg(long, default_value = "127.0.0.1:8787")]
        bind: String,
        #[arg(long)]
        workspace: Option<PathBuf>,
    },
    /// Durable background tasks.
    Task {
        #[command(subcommand)]
        command: TaskCommands,
    },
    /// Subagent control.
    Agent {
        #[command(subcommand)]
        command: AgentCommands,
    },
    /// Copy the SQLite state file (and WAL) to a backup path.
    Backup { path: Option<PathBuf> },
    /// Restore state from a backup SQLite file.
    Restore { path: PathBuf },
    /// Show recorded token usage.
    Usage {
        #[arg(long)]
        session: Option<String>,
    },
    /// Multi-user gateway (token auth required for /api).
    Gateway {
        /// Bind address (defaults to loopback with --sdk-only).
        #[arg(long)]
        bind: Option<String>,
        #[arg(long)]
        workspace: Option<PathBuf>,
        /// Serve only SDK v1, behind a trusted HTTPS proxy, with a dedicated home and workspace.
        #[arg(long)]
        sdk_only: bool,
    },
    /// Gateway users.
    User {
        #[command(subcommand)]
        command: UserCommands,
    },
    /// Plugin marketplace.
    Plugin {
        #[command(subcommand)]
        command: PluginCommands,
    },
    /// Distill long-term memories from a session.
    Memory {
        #[command(subcommand)]
        command: MemoryCommands,
    },
    /// Run Blora from a GitHub issue or pull request.
    Github {
        #[command(subcommand)]
        command: GithubCommands,
    },
    /// Connect CrewRouter: one login enables model calls and remote access.
    Connect {
        #[command(subcommand)]
        command: ConnectCommands,
    },
}

#[derive(Debug, Subcommand)]
pub(crate) enum PermissionCommands {
    /// List configured rules.
    List,
    /// Add an allow, ask, or deny rule for a tool, command, path, or domain.
    Add {
        effect: String,
        kind: String,
        pattern: String,
    },
    /// Remove a rule by its zero-based list index.
    Remove { index: usize },
}

#[derive(Debug, Subcommand)]
pub(crate) enum ConnectCommands {
    /// Sign in with a device code; configures model calls and the remote connector.
    Login {
        /// CrewRouter origin (default: current connection or https://crewrouter.com).
        #[arg(long)]
        server: Option<String>,
        /// Connector display name (default: hostname).
        #[arg(long)]
        name: Option<String>,
        /// Only authorize model access, without the remote connector.
        #[arg(long)]
        model_only: bool,
    },
    /// Show model and remote connection status.
    Status,
    /// Reconnect the daemon-managed connector.
    Start,
    /// Take the remote connection offline, keeping credentials.
    Stop,
    /// Revoke the connector and delete both local configs.
    Logout,
    /// Pair with a one-time code (deprecated; prefer `login`).
    Pair {
        #[arg(long)]
        server: Option<String>,
        #[arg(long)]
        code: String,
        #[arg(long)]
        name: Option<String>,
    },
}

#[cfg(test)]
mod connect_tests {
    use super::{Cli, Commands, ConnectCommands};
    use clap::Parser;

    #[test]
    fn parses_connect_login_flags() {
        let cli = Cli::try_parse_from([
            "blora",
            "connect",
            "login",
            "--server",
            "https://crew.example.com",
            "--name",
            "box",
            "--model-only",
        ])
        .unwrap();
        let Some(Commands::Connect {
            command:
                ConnectCommands::Login {
                    server,
                    name,
                    model_only,
                },
        }) = cli.command
        else {
            panic!("expected connect login");
        };
        assert_eq!(server.as_deref(), Some("https://crew.example.com"));
        assert_eq!(name.as_deref(), Some("box"));
        assert!(model_only);
    }

    #[test]
    fn parses_connect_lifecycle_commands() {
        for text in ["status", "start", "stop", "logout"] {
            let cli = Cli::try_parse_from(["blora", "connect", text]).unwrap();
            assert!(matches!(cli.command, Some(Commands::Connect { .. })));
        }
        let cli = Cli::try_parse_from([
            "blora",
            "connect",
            "pair",
            "--server",
            "https://crew.example.com",
            "--code",
            "123456",
        ])
        .unwrap();
        let Some(Commands::Connect {
            command: ConnectCommands::Pair { code, .. },
        }) = cli.command
        else {
            panic!("expected connect pair");
        };
        assert_eq!(code, "123456");
    }

    #[test]
    fn connect_pair_requires_code() {
        assert!(Cli::try_parse_from(["blora", "connect", "pair"]).is_err());
    }

    #[test]
    fn recap_flags_are_per_run_overrides() {
        let cli = Cli::try_parse_from(["blora", "--recap"]).unwrap();
        assert_eq!(cli.recap_option(), Some(true));
        let cli = Cli::try_parse_from(["blora", "--no-recap"]).unwrap();
        assert_eq!(cli.recap_option(), Some(false));
        let cli = Cli::try_parse_from(["blora"]).unwrap();
        assert_eq!(cli.recap_option(), None);
        assert!(Cli::try_parse_from(["blora", "--recap", "--no-recap"]).is_err());
    }
}
