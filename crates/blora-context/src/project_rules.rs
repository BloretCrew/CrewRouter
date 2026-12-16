// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::path::{Path, PathBuf};

pub(super) fn read_capped(path: &Path, max: usize) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    if text.len() > max {
        let mut cut = max;
        while cut > 0 && !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
        text.push('…');
    }
    Some(text)
}

/// Project rules, most general first; the walk stops at `.git` or six levels.
pub(super) fn project_rules_with(
    workspace: &str,
    home: Option<&Path>,
    use_env_home: bool,
) -> Option<String> {
    let root = Path::new(workspace);
    let mut chunks = Vec::new();
    let home = home.map(Path::to_path_buf).or_else(|| {
        if use_env_home {
            super::skills::blora_home()
        } else {
            None
        }
    });
    if let Some(home) = home
        && let Some(text) = read_capped(&home.join("rules.md"), 4000)
    {
        chunks.push(format!("# ~/.blora/rules.md (global)\n{text}"));
    }
    for dir in rule_dirs(root) {
        let is_workspace = dir == root;
        for name in ["AGENTS.md", "CLAUDE.md"] {
            if let Some(text) = read_capped(&dir.join(name), 4000) {
                let label = if is_workspace {
                    name.to_owned()
                } else {
                    dir.join(name).display().to_string()
                };
                chunks.push(format!("# {label}\n{text}"));
            }
        }
        if is_workspace && let Some(text) = read_capped(&dir.join(".blora/rules.md"), 4000) {
            chunks.push(format!("# .blora/rules.md\n{text}"));
        }
    }
    if chunks.is_empty() {
        None
    } else {
        chunks.truncate(10);
        Some(chunks.join("\n\n"))
    }
}

fn rule_dirs(workspace: &Path) -> Vec<PathBuf> {
    let mut dirs = vec![workspace.to_path_buf()];
    let mut current = workspace;
    while dirs.len() < 6 && !current.join(".git").exists() {
        let Some(parent) = current.parent() else {
            break;
        };
        if parent == current || parent.as_os_str().is_empty() {
            break;
        }
        dirs.push(parent.to_path_buf());
        current = parent;
    }
    dirs.reverse();
    dirs
}
