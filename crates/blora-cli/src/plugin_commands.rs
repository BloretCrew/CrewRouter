// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Workspace plugin CLI handlers.

use std::path::Path;

use clap::Subcommand;

#[derive(Debug, Subcommand)]
pub(crate) enum PluginCommands {
    List,
    Install { name: String },
    Remove { name: String },
}

pub(super) fn dispatch(
    workspace: &Path,
    command: PluginCommands,
) -> Result<(), Box<dyn std::error::Error>> {
    match command {
        PluginCommands::List => {
            let market = blora_runtime::load_index()?;
            for plugin in market.plugins {
                println!("{}  {}", plugin.name, plugin.description);
            }
        }
        PluginCommands::Install { name } => {
            let path = blora_runtime::install_plugin(workspace, &name)?;
            println!("installed {}", path.display());
        }
        PluginCommands::Remove { name } => {
            blora_runtime::uninstall_plugin(workspace, &name)?;
            println!("removed {name}");
        }
    }
    Ok(())
}
