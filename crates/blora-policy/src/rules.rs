// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Deterministic, user-authored permission rules.

use globset::Glob;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleEffect {
    Allow,
    Ask,
    Deny,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "pattern", rename_all = "snake_case")]
pub enum RuleTarget {
    Tool(String),
    Command(String),
    Path(String),
    Domain(String),
}

impl RuleTarget {
    #[must_use]
    pub fn as_kind(&self) -> &'static str {
        match self {
            Self::Tool(_) => "tool",
            Self::Command(_) => "command",
            Self::Path(_) => "path",
            Self::Domain(_) => "domain",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PermissionRule {
    pub effect: RuleEffect,
    pub target: RuleTarget,
}

impl<'de> Deserialize<'de> for PermissionRule {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Rule {
            effect: RuleEffect,
            target: RuleTarget,
        }
        let rule = Rule::deserialize(deserializer)?;
        Ok(Self {
            effect: rule.effect,
            target: rule.target,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuleSet {
    #[serde(default = "version_one")]
    pub version: u32,
    #[serde(default)]
    pub rules: Vec<PermissionRule>,
}

impl RuleSet {
    pub fn add_rule(&mut self, rule: PermissionRule) -> Result<(), String> {
        let mut candidate = self.clone();
        candidate.rules.push(rule);
        candidate.validate()?;
        *self = candidate;
        Ok(())
    }

    pub fn load_files(paths: &[std::path::PathBuf]) -> Result<Self, String> {
        let mut combined = Self {
            version: 1,
            rules: Vec::new(),
        };
        for path in paths {
            match std::fs::symlink_metadata(path) {
                Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {}
                Ok(_) => {
                    return Err(format!(
                        "{} must be a regular, non-symlink file",
                        path.display()
                    ));
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => return Err(format!("{}: {error}", path.display())),
            }
            let loaded = Self::load_file(path)?;
            combined.rules.extend(loaded.rules);
        }
        combined.validate()?;
        Ok(combined)
    }

    pub fn load_file(path: &std::path::Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            ensure_existing_non_symlink_directories(parent)?;
        }
        let metadata = std::fs::symlink_metadata(path)
            .map_err(|error| format!("{}: {error}", path.display()))?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err(format!(
                "{} must be a regular, non-symlink file",
                path.display()
            ));
        }
        let contents = std::fs::read_to_string(path)
            .map_err(|error| format!("{}: {error}", path.display()))?;
        let rules: Self = serde_json::from_str(&contents)
            .map_err(|error| format!("{}: {error}", path.display()))?;
        rules
            .validate()
            .map_err(|error| format!("{}: {error}", path.display()))?;
        Ok(rules)
    }

    pub fn save_file(&self, path: &std::path::Path) -> Result<(), String> {
        self.validate()?;
        let parent = path
            .parent()
            .ok_or_else(|| "permission rules path has no parent".to_owned())?;
        ensure_non_symlink_directory(parent)?;
        match std::fs::symlink_metadata(path) {
            Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {}
            Ok(_) => {
                return Err(format!(
                    "{} must be a regular, non-symlink file",
                    path.display()
                ));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("{}: {error}", path.display())),
        }
        let contents = serde_json::to_vec_pretty(self).map_err(|error| error.to_string())?;
        let temporary = parent.join(format!(
            ".permissions-{}.tmp",
            blora_types::EventId::generate()
        ));
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|error| format!("{}: {error}", temporary.display()))?;
        use std::io::Write;
        file.write_all(&contents)
            .map_err(|error| format!("{}: {error}", temporary.display()))?;
        file.sync_all()
            .map_err(|error| format!("{}: {error}", temporary.display()))?;
        drop(file);
        let result = std::fs::rename(&temporary, path)
            .map_err(|error| format!("{}: {error}", path.display()));
        if result.is_err() {
            let _ = std::fs::remove_file(&temporary);
        }
        result
    }

    pub fn push(&mut self, rule: PermissionRule) -> Result<(), String> {
        self.rules.push(rule);
        if let Err(error) = self.validate() {
            self.rules.pop();
            return Err(error);
        }
        Ok(())
    }
}

fn ensure_existing_non_symlink_directories(path: &std::path::Path) -> Result<(), String> {
    let mut current = Some(path);
    while let Some(directory) = current {
        match std::fs::symlink_metadata(directory) {
            Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {}
            Ok(_) => {
                return Err(format!(
                    "{} must be a non-symlink directory",
                    directory.display()
                ));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("{}: {error}", directory.display())),
        }
        current = directory.parent();
    }
    Ok(())
}

fn ensure_non_symlink_directory(path: &std::path::Path) -> Result<(), String> {
    let mut missing = Vec::new();
    let mut ancestor = path;
    loop {
        match std::fs::symlink_metadata(ancestor) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err(format!(
                        "{} must be a non-symlink directory",
                        ancestor.display()
                    ));
                }
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                missing.push(ancestor.to_path_buf());
                ancestor = ancestor.parent().ok_or_else(|| {
                    format!("{} has no existing directory ancestor", path.display())
                })?;
            }
            Err(error) => return Err(format!("{}: {error}", ancestor.display())),
        }
    }
    std::fs::create_dir_all(path).map_err(|error| format!("{}: {error}", path.display()))?;
    for directory in missing.iter().rev() {
        let metadata = std::fs::symlink_metadata(directory)
            .map_err(|error| format!("{}: {error}", directory.display()))?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(format!(
                "{} must be a non-symlink directory",
                directory.display()
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod persistence_tests {
    use super::*;

    #[test]
    fn rules_round_trip_and_corrupt_files_fail_closed() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("permissions.json");
        let mut rules = RuleSet::default();
        rules
            .add_rule(PermissionRule {
                effect: RuleEffect::Deny,
                target: RuleTarget::Path(".env*".into()),
            })
            .unwrap();
        rules.save_file(&path).unwrap();
        assert_eq!(RuleSet::load_file(&path).unwrap(), rules);
        std::fs::write(&path, "{broken").unwrap();
        assert!(RuleSet::load_file(&path).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_rule_file_is_rejected() {
        use std::os::unix::fs::symlink;
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("source.json");
        let link = directory.path().join("permissions.json");
        std::fs::write(&source, r#"{"version":1,"rules":[]}"#).unwrap();
        symlink(&source, &link).unwrap();
        assert!(RuleSet::load_file(&link).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn load_rejects_rules_beneath_symlinked_ancestor() {
        use std::os::unix::fs::symlink;
        let directory = tempfile::tempdir().unwrap();
        let real = directory.path().join("real");
        let linked = directory.path().join("linked");
        std::fs::create_dir(&real).unwrap();
        let rules_path = real.join("permissions.json");
        std::fs::write(&rules_path, r#"{\"version\":1,\"rules\":[]}"#).unwrap();
        symlink(&real, &linked).unwrap();
        assert!(RuleSet::load_file(&linked.join("permissions.json")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn save_rejects_symlinked_ancestor_directories() {
        use std::os::unix::fs::symlink;
        let directory = tempfile::tempdir().unwrap();
        let real = directory.path().join("real");
        let linked = directory.path().join("linked");
        std::fs::create_dir(&real).unwrap();
        symlink(&real, &linked).unwrap();
        let path = linked.join("nested").join("permissions.json");
        assert!(RuleSet::default().save_file(&path).is_err());
        assert!(!real.join("nested").exists());
    }

    #[test]
    fn user_files_cannot_inject_managed_rule_metadata() {
        let error = serde_json::from_str::<RuleSet>(
            r#"{"version":1,"rules":[{"effect":"deny","target":{"kind":"tool","pattern":"shell"},"managed":true}]}"#,
        )
        .unwrap_err();
        assert!(error.to_string().contains("unknown field"));
    }
}

impl Default for RuleSet {
    fn default() -> Self {
        Self {
            version: 1,
            rules: Vec::new(),
        }
    }
}

fn version_one() -> u32 {
    1
}

#[derive(Default)]
pub struct Action<'a> {
    pub tool: Option<&'a str>,
    pub command: Option<&'a str>,
    pub paths: &'a [String],
    pub domain: Option<&'a str>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActionDecision {
    Allow,
    Ask,
    Deny,
}

impl RuleSet {
    pub fn validate(&self) -> Result<(), String> {
        if self.version != 1 {
            return Err(format!(
                "unsupported permission rules version {}",
                self.version
            ));
        }
        for rule in &self.rules {
            let pattern = match &rule.target {
                RuleTarget::Tool(value)
                | RuleTarget::Command(value)
                | RuleTarget::Path(value)
                | RuleTarget::Domain(value) => value,
            };
            if pattern.trim().is_empty() || pattern.len() > 512 {
                return Err("permission rule patterns must be 1..=512 bytes".into());
            }
            Glob::new(pattern).map_err(|error| format!("invalid permission rule glob: {error}"))?;
        }
        Ok(())
    }

    /// Return the highest-priority effect among rules that match this action.
    pub fn matching_effect(&self, action: &Action<'_>) -> Option<RuleEffect> {
        let mut asks = false;
        let mut allows = false;
        for rule in &self.rules {
            let matches = match &rule.target {
                RuleTarget::Tool(pattern) => {
                    action.tool.is_some_and(|value| glob_match(pattern, value))
                }
                RuleTarget::Command(pattern) => action
                    .command
                    .is_some_and(|value| glob_match(pattern, value)),
                RuleTarget::Path(pattern) => {
                    action.paths.iter().any(|value| glob_match(pattern, value))
                }
                RuleTarget::Domain(pattern) => action
                    .domain
                    .is_some_and(|value| domain_match(pattern, value)),
            };
            if matches {
                match rule.effect {
                    RuleEffect::Deny => return Some(RuleEffect::Deny),
                    RuleEffect::Ask => asks = true,
                    RuleEffect::Allow => allows = true,
                }
            }
        }
        if asks {
            Some(RuleEffect::Ask)
        } else if allows {
            Some(RuleEffect::Allow)
        } else {
            None
        }
    }

    pub fn effect(&self, action: &Action<'_>) -> Option<RuleEffect> {
        self.effect_with_floor(action, None)
    }

    pub fn project_effect(&self, action: &Action<'_>) -> Option<RuleEffect> {
        let mut asks = false;
        let mut allows = false;
        for rule in &self.rules {
            let matches = match &rule.target {
                RuleTarget::Tool(pattern) => {
                    action.tool.is_some_and(|value| glob_match(pattern, value))
                }
                RuleTarget::Command(pattern) => action
                    .command
                    .is_some_and(|value| glob_match(pattern, value)),
                RuleTarget::Path(pattern) => {
                    action.paths.iter().any(|value| glob_match(pattern, value))
                }
                RuleTarget::Domain(pattern) => action
                    .domain
                    .is_some_and(|value| domain_match(pattern, value)),
            };
            if matches {
                match rule.effect {
                    RuleEffect::Deny => return Some(RuleEffect::Deny),
                    RuleEffect::Ask => asks = true,
                    RuleEffect::Allow => allows = true,
                }
            }
        }
        if asks {
            Some(RuleEffect::Ask)
        } else if allows {
            Some(RuleEffect::Allow)
        } else {
            None
        }
    }

    /// Resolve matching rules while ensuring a stricter rule source cannot be
    /// overridden by an Allow in a broader source.
    pub fn effect_with_floor(
        &self,
        action: &Action<'_>,
        floor: Option<RuleEffect>,
    ) -> Option<RuleEffect> {
        let mut user_deny = false;
        let mut asks = false;
        let mut allows = false;
        for rule in &self.rules {
            let target = match &rule.target {
                RuleTarget::Tool(pattern) => {
                    action.tool.is_some_and(|value| glob_match(pattern, value))
                }
                RuleTarget::Command(pattern) => action
                    .command
                    .is_some_and(|value| glob_match(pattern, value)),
                RuleTarget::Path(pattern) => {
                    action.paths.iter().any(|value| glob_match(pattern, value))
                }
                RuleTarget::Domain(pattern) => action
                    .domain
                    .is_some_and(|value| domain_match(pattern, value)),
            };
            if target {
                match rule.effect {
                    RuleEffect::Deny => user_deny = true,
                    RuleEffect::Ask => asks = true,
                    RuleEffect::Allow => allows = true,
                }
            }
        }
        if user_deny || floor == Some(RuleEffect::Deny) {
            Some(RuleEffect::Deny)
        } else if asks || floor == Some(RuleEffect::Ask) {
            Some(RuleEffect::Ask)
        } else if allows {
            Some(RuleEffect::Allow)
        } else {
            None
        }
    }
}

fn glob_match(pattern: &str, value: &str) -> bool {
    Glob::new(pattern)
        .ok()
        .is_some_and(|glob| glob.compile_matcher().is_match(value))
}

fn domain_match(pattern: &str, value: &str) -> bool {
    let pattern = pattern.trim_end_matches('.').to_ascii_lowercase();
    let value = value.trim_end_matches('.').to_ascii_lowercase();
    pattern == value
        || (pattern.starts_with("*.") && value.ends_with(&pattern[1..]) && value != &pattern[2..])
}

pub fn requires_human_confirmation_command(command: &str) -> bool {
    is_high_impact_command(command)
        || [
            "git commit",
            "git merge",
            "git rebase",
            "git reset",
            "git clean",
            "gh issue create",
            "gh pr create",
            "gh release upload",
            "curl",
            "wget",
            "scp",
            "rsync",
        ]
        .iter()
        .any(|prefix| command.trim_start().starts_with(prefix))
}

pub fn requires_human_confirmation_tool(tool: &str, arguments: &serde_json::Value) -> bool {
    match tool {
        "shell" => {
            let command = arguments["command"].as_str().unwrap_or_default();
            sensitive(command) || requires_human_confirmation_command(command)
        }
        "web_fetch" => arguments["url"].as_str().is_some_and(sensitive),
        "read_file" | "search" | "grep" | "glob" | "list_dir" | "git_status" | "git_diff"
        | "git_log" => false,
        "agent_message" | "ask_user" | "recall" | "remember" | "update_plan" => false,
        "git_worktree" => matches!(arguments["action"].as_str().unwrap_or_default(), "remove"),
        "schedule" | "schedule_task" | "workflow" => true,
        "git_branch" => matches!(arguments["action"].as_str().unwrap_or_default(), "delete"),
        "artifact" => matches!(
            arguments["action"].as_str().unwrap_or_default(),
            "delete" | "publish"
        ),
        "team" | "team_task" => matches!(
            arguments["action"].as_str().unwrap_or_default(),
            "delete" | "archive" | "complete"
        ),
        name if name.starts_with("mcp__") || name.starts_with("plugin__") => true,
        _ => false,
    }
}

pub fn reviewable_command(command: &str) -> bool {
    if command.len() > 1024
        || !command
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b" _-.".contains(&byte))
        || command
            .split_ascii_whitespace()
            .any(|word| word.contains(".."))
        || sensitive(command)
    {
        return false;
    }
    let words: Vec<_> = command.split_ascii_whitespace().collect();
    matches!(
        words.as_slice(),
        [
            "cargo",
            "test" | "check" | "build" | "clippy" | "fmt" | "bench",
            ..
        ] | [
            "npm" | "pnpm" | "yarn" | "bun",
            "test" | "build" | "lint",
            ..
        ] | [
            "npm" | "pnpm" | "yarn" | "bun",
            "run",
            "test" | "build" | "lint",
            ..
        ] | ["go", "test" | "build" | "vet", ..]
            | ["pytest", ..]
            | ["python" | "python3", "-m", "pytest", ..]
    )
}

pub fn sensitive(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    [
        "password",
        "secret",
        "token",
        "api_key",
        "api-key",
        "bearer ",
        "private key",
        "sk-",
        ".env",
        "credential",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

pub fn is_high_impact_command(command: &str) -> bool {
    let words = command.split_ascii_whitespace().collect::<Vec<_>>();
    matches!(
        words.as_slice(),
        ["git", "push", ..]
            | ["gh", "pr", "merge", ..]
            | ["gh", "release", "create", ..]
            | ["npm", "publish", ..]
            | ["cargo", "publish", ..]
            | ["docker", "push", ..]
            | ["kubectl", "apply", ..]
            | ["terraform", "apply", ..]
            | ["terraform", "destroy", ..]
            | ["aws", "cloudformation", "deploy", ..]
            | ["fly", "deploy", ..]
            | ["vercel", "deploy", ..]
            | ["netlify", "deploy", ..]
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rules_resolve_independently_of_order() {
        let rules = RuleSet {
            version: 1,
            rules: vec![
                PermissionRule {
                    effect: RuleEffect::Allow,
                    target: RuleTarget::Path("src/**".into()),
                },
                PermissionRule {
                    effect: RuleEffect::Ask,
                    target: RuleTarget::Path("src/generated/**".into()),
                },
                PermissionRule {
                    effect: RuleEffect::Deny,
                    target: RuleTarget::Path("src/generated/**".into()),
                },
            ],
        };
        let paths = vec!["src/generated/a.rs".into()];
        assert_eq!(
            rules.effect(&Action {
                paths: &paths,
                ..Action::default()
            }),
            Some(RuleEffect::Deny)
        );
    }

    #[test]
    fn matching_effect_reports_explicit_rule_priority() {
        let rules = RuleSet {
            version: 1,
            rules: vec![
                PermissionRule {
                    effect: RuleEffect::Allow,
                    target: RuleTarget::Command("cargo *".into()),
                },
                PermissionRule {
                    effect: RuleEffect::Ask,
                    target: RuleTarget::Command("cargo test *".into()),
                },
            ],
        };
        assert_eq!(
            rules.matching_effect(&Action {
                command: Some("cargo test -p crate"),
                ..Action::default()
            }),
            Some(RuleEffect::Ask)
        );
    }

    #[test]
    fn domain_rules_require_exact_host_or_subdomain_pattern() {
        let rules = RuleSet {
            version: 1,
            rules: vec![PermissionRule {
                effect: RuleEffect::Allow,
                target: RuleTarget::Domain("*.example.com".into()),
            }],
        };
        assert_eq!(
            rules.effect(&Action {
                domain: Some("api.example.com"),
                ..Action::default()
            }),
            Some(RuleEffect::Allow)
        );
        assert_eq!(
            rules.effect(&Action {
                domain: Some("badexample.com"),
                ..Action::default()
            }),
            None
        );
        assert_eq!(
            rules.effect(&Action {
                domain: Some("example.com"),
                ..Action::default()
            }),
            None
        );
    }

    #[test]
    fn reviewable_command_rejects_shell_syntax_and_sensitive_values() {
        assert!(reviewable_command("cargo test -p blora-policy"));
        assert!(!reviewable_command("cargo test && echo hi"));
        assert!(!reviewable_command("cargo test .env"));
    }

    #[test]
    fn human_confirmation_covers_high_impact_commands() {
        assert!(requires_human_confirmation_tool(
            "shell",
            &serde_json::json!({"command":"git push origin main"})
        ));
        assert!(!requires_human_confirmation_tool(
            "shell",
            &serde_json::json!({"command":"cargo test -p crate"})
        ));
    }

    #[test]
    fn auto_review_allowlist_rejects_commands_with_unreviewed_arguments() {
        assert!(reviewable_command("cargo test -p blora-policy"));
        assert!(reviewable_command("npm run test"));
        assert!(!reviewable_command("cargo run"));
        assert!(!reviewable_command(
            "cargo test --manifest-path ../other/Cargo.toml"
        ));
        assert!(!reviewable_command("python -c print(1)"));
        assert!(!reviewable_command("pytest --ignore=tests"));
        assert!(!reviewable_command("cargo test > output.txt"));
    }
}
