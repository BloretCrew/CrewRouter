// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Memory maintenance CLI handlers.

use blora_runtime::Runtime;
use blora_types::SessionId;

use clap::Subcommand;

#[derive(Debug, Subcommand)]
pub(crate) enum MemoryCommands {
    Distill { session: String },
}

pub(super) fn dispatch(
    runtime: &Runtime,
    command: MemoryCommands,
) -> Result<(), Box<dyn std::error::Error>> {
    match command {
        MemoryCommands::Distill { session } => {
            let count = runtime.distill_memories(&SessionId::parse(&session)?)?;
            println!("stored {count} memories");
        }
    }
    Ok(())
}
