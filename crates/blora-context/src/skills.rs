// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Workspace and global skill discovery, summaries, and on-demand loading.

use blora_types::{BloraError, Result};
use std::path::{Path, PathBuf};

struct SkillFile {
    name: String,
    path: PathBuf,
}

pub(super) fn blora_home() -> Option<PathBuf> {
    if let Some(home) = std::env::var_os("BLORA_HOME") {
        return Some(PathBuf::from(home));
    }
    dirs::home_dir().map(|home| home.join(".blora"))
}

fn discover_skills(workspace: &str) -> Vec<SkillFile> {
    discover_skills_in(workspace, blora_home().as_deref())
}

fn discover_skills_in(workspace: &str, home: Option<&Path>) -> Vec<SkillFile> {
    let mut found = std::collections::BTreeMap::new();
    collect_skills(&Path::new(workspace).join(".blora/skills"), &mut found);
    if let Some(home) = home {
        collect_skills(&home.join("skills"), &mut found);
    }
    found
        .into_iter()
        .map(|(name, path)| SkillFile { name, path })
        .collect()
}

fn collect_skills(dir: &Path, found: &mut std::collections::BTreeMap<String, PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut local = std::collections::BTreeMap::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() && path.extension().and_then(|ext| ext.to_str()) == Some("md") {
            if let Some(name) = path.file_stem().and_then(|stem| stem.to_str())
                && skill_name_ok(name)
            {
                local.insert(name.to_owned(), path);
            }
        } else if path.is_dir()
            && let Some(name) = path.file_name().and_then(|name| name.to_str())
            && skill_name_ok(name)
        {
            let nested = path.join("SKILL.md");
            if nested.is_file() {
                local.entry(name.to_owned()).or_insert(nested);
            }
        }
    }
    for (name, path) in local {
        found.entry(name).or_insert(path);
    }
}

fn skill_name_ok(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphanumeric() || first == '_')
        && chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
        && name.len() <= 64
}

fn skill_blurb(text: &str) -> String {
    let Some(line) = text.lines().map(str::trim).find(|line| !line.is_empty()) else {
        return "(no description)".to_owned();
    };
    let line = line.trim_start_matches('#').trim();
    let mut blurb: String = line.chars().take(120).collect();
    if line.chars().count() > 120 {
        blurb.push('…');
    }
    if blurb.is_empty() {
        "(no description)".to_owned()
    } else {
        blurb
    }
}

pub(super) fn summaries_with(
    workspace: &str,
    home: Option<&Path>,
    use_env_home: bool,
) -> Option<String> {
    let home = home
        .map(Path::to_path_buf)
        .or_else(|| if use_env_home { blora_home() } else { None });
    let found = discover_skills_in(workspace, home.as_deref());
    if found.is_empty() {
        return None;
    }
    let mut lines =
        vec!["Names only; call the skill tool with the name before following a skill.".to_owned()];
    for skill in found.into_iter().take(32) {
        let blurb = std::fs::read_to_string(&skill.path)
            .ok()
            .map(|text| skill_blurb(&text))
            .unwrap_or_else(|| "(unreadable)".to_owned());
        lines.push(format!("- {}: {blurb}", skill.name));
    }
    Some(lines.join("\n"))
}

pub fn read_skill(workspace: &str, name: &str) -> Result<String> {
    let name = name.trim();
    if !skill_name_ok(name) {
        return Err(BloraError::Other(format!(
            "invalid skill name {name}; use the name shown in the prompt"
        )));
    }
    let found = discover_skills(workspace);
    let Some(skill) = found.iter().find(|skill| skill.name == name) else {
        let names = found
            .iter()
            .map(|skill| skill.name.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        return Err(BloraError::Other(format!(
            "unknown skill {name}; available: {}",
            if names.is_empty() { "(none)" } else { &names }
        )));
    };
    let mut text = std::fs::read_to_string(&skill.path).map_err(BloraError::exec)?;
    const MAX: usize = 16_000;
    if text.len() > MAX {
        let mut cut = MAX;
        while cut > 0 && !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
        text.push('…');
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::discover_skills_in;

    #[test]
    fn global_skills_are_found_and_workspace_skills_win() {
        let workspace = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let local = workspace.path().join(".blora/skills");
        let global = home.path().join("skills");
        std::fs::create_dir_all(&local).unwrap();
        std::fs::create_dir_all(global.join("deploy")).unwrap();
        std::fs::write(local.join("review.md"), "# local review").unwrap();
        std::fs::write(global.join("review.md"), "# global review").unwrap();
        std::fs::write(global.join("deploy/SKILL.md"), "# deploy").unwrap();
        let found = discover_skills_in(workspace.path().to_str().unwrap(), Some(home.path()));
        let names: Vec<&str> = found.iter().map(|skill| skill.name.as_str()).collect();
        assert_eq!(names, vec!["deploy", "review"]);
        let review = found.iter().find(|skill| skill.name == "review").unwrap();
        assert!(review.path.starts_with(workspace.path()));
    }
}
