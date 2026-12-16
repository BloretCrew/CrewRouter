// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! User account CLI handlers.

use blora_runtime::Runtime;

use clap::Subcommand;

#[derive(Debug, Subcommand)]
pub(crate) enum UserCommands {
    Add { name: String },
    List,
}

pub(super) fn dispatch(
    runtime: &Runtime,
    command: UserCommands,
) -> Result<(), Box<dyn std::error::Error>> {
    match command {
        UserCommands::Add { name } => {
            let (user, token) = runtime.create_user(&name)?;
            println!("{}  token={token}", user.id);
        }
        UserCommands::List => {
            for user in runtime.list_users()? {
                println!("{}  {}", user.id, user.name);
            }
        }
    }
    Ok(())
}
