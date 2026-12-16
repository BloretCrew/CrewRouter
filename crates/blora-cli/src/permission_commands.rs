// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use crate::cli_schema::PermissionCommands;
use blora_policy::{PermissionRule, RuleEffect, RuleSet, RuleTarget};
use std::path::Path;

pub(super) fn dispatch(
    home: &Path,
    command: PermissionCommands,
) -> Result<(), Box<dyn std::error::Error>> {
    let path = home.join("permissions.json");
    let mut rules =
        RuleSet::load_files(std::slice::from_ref(&path)).map_err(std::io::Error::other)?;
    match command {
        PermissionCommands::List => {
            for (index, rule) in rules.rules.iter().enumerate() {
                let (kind, pattern) = match &rule.target {
                    RuleTarget::Tool(value) => ("tool", value),
                    RuleTarget::Command(value) => ("command", value),
                    RuleTarget::Path(value) => ("path", value),
                    RuleTarget::Domain(value) => ("domain", value),
                };
                println!("{index}	{:?}	{kind}	{pattern}", rule.effect);
            }
        }
        PermissionCommands::Add {
            effect,
            kind,
            pattern,
        } => {
            let effect = match effect.to_ascii_lowercase().as_str() {
                "allow" => RuleEffect::Allow,
                "ask" => RuleEffect::Ask,
                "deny" => RuleEffect::Deny,
                _ => return Err("effect must be allow, ask, or deny".into()),
            };
            let target = match kind.to_ascii_lowercase().as_str() {
                "tool" => RuleTarget::Tool(pattern),
                "command" => RuleTarget::Command(pattern),
                "path" => RuleTarget::Path(pattern),
                "domain" => RuleTarget::Domain(pattern),
                _ => return Err("kind must be tool, command, path, or domain".into()),
            };
            rules
                .add_rule(PermissionRule { effect, target })
                .map_err(std::io::Error::other)?;
            rules.save_file(&path).map_err(std::io::Error::other)?;
        }
        PermissionCommands::Remove { index } => {
            if index >= rules.rules.len() {
                return Err(format!("no permission rule at index {index}").into());
            }
            rules.rules.remove(index);
            rules.save_file(&path).map_err(std::io::Error::other)?;
        }
    }
    Ok(())
}
