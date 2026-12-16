// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Fail-closed workspace policy.
//!
//! A [`PermissionMode`] decides how much the agent may do without asking. Shell
//! commands are additionally classified by [`classify_shell`]. Default confirms all shell commands.

/// Increment when capability defaults change. Recorded on approval events.
pub const POLICY_VERSION: u32 = 7;

use std::path::{Path, PathBuf};

use blora_types::{BloraError, Result};

mod rules;
pub use rules::{
    Action, ActionDecision, PermissionRule, RuleEffect, RuleSet, RuleTarget,
    is_high_impact_command, requires_human_confirmation_command, requires_human_confirmation_tool,
    reviewable_command, sensitive,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    Allow,
    Deny,
    Ask,
}

/// How much the agent may do without a human in the loop.
///
/// `Shift+Tab` cycles auto, acceptEdits, default, plan, and bypassPermissions.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum PermissionMode {
    /// Read-only exploration. The only writable path is `.blora/plan.md`;
    /// every mutating shell command is denied outright.
    Plan,
    /// Confirm every write and every shell command.
    Ask,
    /// Workspace file edits are allowed without asking; shell commands that
    /// mutate anything still confirm.
    AutoEdit,
    /// Allow ordinary workspace edits, independently review scoped local checks,
    /// and require human confirmation for high-impact or uncertain actions.
    #[default]
    Auto,
    /// Skip approvals, including dangerous commands; hard restrictions still apply.
    Yolo,
}

impl PermissionMode {
    pub const ALL: [Self; 5] = [
        Self::Auto,
        Self::AutoEdit,
        Self::Ask,
        Self::Plan,
        Self::Yolo,
    ];

    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Plan => "plan",
            Self::Ask => "default",
            Self::AutoEdit => "acceptEdits",
            Self::Auto => "auto",
            Self::Yolo => "bypassPermissions",
        }
    }

    /// Parse a user-facing name. Accepts the canonical names plus common aliases.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        match text.trim().to_ascii_lowercase().as_str() {
            "plan" | "read-only" | "readonly" | "ro" => Some(Self::Plan),
            "ask" | "default" | "normal" | "confirm" => Some(Self::Ask),
            "acceptedits" | "auto-edit" | "autoedit" | "edit" | "accept-edits" | "edits" => {
                Some(Self::AutoEdit)
            }
            "auto" | "reviewed" => Some(Self::Auto),
            "bypasspermissions" | "full-access" | "yolo" | "always-approve" | "bypass" | "yes" => {
                Some(Self::Yolo)
            }
            _ => None,
        }
    }

    /// Subagents may inherit restrictions, never a broader parent mode.
    #[must_use]
    pub fn restrict(self, parent: Self) -> Self {
        use PermissionMode::*;
        match (self, parent) {
            (Plan, _) | (_, Plan) => Plan,
            (Ask, _) | (_, Ask) => Ask,
            (AutoEdit, _) | (_, AutoEdit) => AutoEdit,
            (Auto, _) | (_, Auto) => Auto,
            _ => Yolo,
        }
    }

    /// The mode after this one in the `Shift+Tab` cycle (wraps around).
    #[must_use]
    pub fn cycle(self) -> Self {
        match self {
            Self::Plan => Self::Yolo,
            Self::Ask => Self::Plan,
            Self::AutoEdit => Self::Ask,
            Self::Auto => Self::AutoEdit,
            Self::Yolo => Self::Auto,
        }
    }

    /// True when non-interactive runs can proceed without approvals for
    /// ordinary writes and shell commands.
    #[must_use]
    pub fn auto_approve(self) -> bool {
        matches!(self, Self::Yolo)
    }

    /// Short human description shown in status lines and help.
    #[must_use]
    pub fn describe(self) -> &'static str {
        match self {
            Self::Plan => "read-only; only .blora/plan.md is writable",
            Self::Ask => "confirm writes and shell commands",
            Self::AutoEdit => "edits allowed; mutating commands confirm",
            Self::Auto => {
                "allow ordinary workspace edits, review scoped local checks, and ask for high-impact or uncertain actions"
            }
            Self::Yolo => "skip approvals; network and sandbox restrictions remain",
        }
    }
}

impl std::fmt::Display for PermissionMode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Coarse risk class of a shell command line.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShellClass {
    /// Every segment is a known inspection command with no redirection.
    ReadOnly,
    /// Something may change files or processes but nothing looks destructive.
    Mutating,
    /// Patterns that are hard to undo: recursive deletes, privilege escalation,
    /// disk-level tools, force pushes, piping downloads into a shell.
    Dangerous,
}

/// The path that stays writable in [`PermissionMode::Plan`].
pub const PLAN_FILE: &str = ".blora/plan.md";

#[derive(Clone, Debug)]
pub struct Policy {
    workspace: PathBuf,
    mode: PermissionMode,
    grant: Option<std::sync::Arc<std::sync::Mutex<Option<String>>>>,
    /// Explicit network permission. `None` falls back to `BLORA_NETWORK`.
    network: Option<bool>,
    rules: RuleSet,
    project_rules: RuleSet,
}

impl Policy {
    /// Compatibility constructor: `auto_approve` maps to [`PermissionMode::Yolo`],
    /// otherwise [`PermissionMode::Auto`].
    pub fn new(workspace: impl Into<PathBuf>, auto_approve: bool) -> Result<Self> {
        Self::with_mode(
            workspace,
            if auto_approve {
                PermissionMode::Yolo
            } else {
                PermissionMode::Auto
            },
        )
    }

    pub fn with_mode(workspace: impl Into<PathBuf>, mode: PermissionMode) -> Result<Self> {
        let workspace = workspace.into();
        let workspace = workspace.canonicalize().unwrap_or(workspace);
        if !workspace.exists() {
            return Err(BloraError::Policy(format!(
                "workspace does not exist: {}",
                workspace.display()
            )));
        }
        Ok(Self {
            workspace,
            mode,
            grant: None,
            network: None,
            rules: RuleSet::default(),
            project_rules: RuleSet::default(),
        })
    }

    /// Override network permission for this policy. `None` keeps the
    /// environment fallback.
    #[must_use]
    pub fn with_network(mut self, allowed: Option<bool>) -> Self {
        self.network = allowed;
        self
    }

    #[must_use]
    pub fn with_rules(mut self, rules: RuleSet) -> Self {
        self.rules = rules;
        self
    }

    #[must_use]
    pub fn with_project_rules(mut self, rules: RuleSet) -> Self {
        self.project_rules = rules;
        self
    }

    pub fn has_rules(&self) -> bool {
        !self.rules.rules.is_empty()
    }

    #[must_use]
    pub fn rules(&self) -> &RuleSet {
        &self.rules
    }

    #[must_use]
    pub fn project_rules(&self) -> &RuleSet {
        &self.project_rules
    }

    pub fn action_paths(&self, requested: &str) -> Result<Vec<String>> {
        let resolved = self.resolve(requested)?;
        let raw = Path::new(requested.trim());
        let raw = raw.strip_prefix(&self.workspace).unwrap_or(raw);
        let relative = resolved.strip_prefix(&self.workspace).unwrap_or(&resolved);
        Ok([raw, relative]
            .into_iter()
            .map(|p| {
                let clean = p
                    .components()
                    .filter(|c| !matches!(c, std::path::Component::CurDir))
                    .collect::<PathBuf>();
                if clean.as_os_str().is_empty() {
                    ".".into()
                } else {
                    clean.to_string_lossy().replace('\\', "/")
                }
            })
            .collect())
    }

    /// Enumeration can include only files that may be read without an extra decision.
    pub fn discoverable(&self, path: &Path) -> bool {
        let Some(path) = path.to_str() else {
            return false;
        };
        self.action_paths(path).is_ok_and(|paths| {
            self.file_read_path(path) == Decision::Allow
                && !matches!(
                    self.rules.effect(&Action {
                        paths: &paths,
                        ..Action::default()
                    }),
                    Some(RuleEffect::Ask | RuleEffect::Deny)
                )
        })
    }

    pub fn protected_path(&self, path: &str, write: bool) -> bool {
        self.action_paths(path).is_ok_and(|paths| {
            paths
                .iter()
                .any(|path| looks_secret(path) || (write && protected(path)))
        })
    }

    #[must_use]
    pub fn tool_decision(&self, tool: &str) -> Option<Decision> {
        let action = Action {
            tool: Some(tool),
            ..Action::default()
        };
        self.rule_decision(&action)
    }

    #[must_use]
    pub fn domain_decision(&self, domain: &str) -> Option<Decision> {
        let action = Action {
            domain: Some(domain),
            ..Action::default()
        };
        self.rule_decision(&action)
    }

    #[must_use]
    pub fn workspace(&self) -> &Path {
        &self.workspace
    }

    #[must_use]
    pub fn mode(&self) -> PermissionMode {
        self.mode
    }

    #[must_use]
    pub fn auto_approve(&self) -> bool {
        self.mode.auto_approve()
    }

    /// One matching check can consume this grant, even across backend clones.
    #[must_use]
    pub fn granting(&self, summary: &str) -> Self {
        Self {
            grant: Some(std::sync::Arc::new(std::sync::Mutex::new(Some(
                summary.into(),
            )))),
            ..self.clone()
        }
    }

    pub fn resolve(&self, requested: &str) -> Result<PathBuf> {
        let requested = requested.trim();
        if requested.is_empty() || requested == "." {
            return Ok(self.workspace.clone());
        }
        let raw = PathBuf::from(requested);
        let candidate = if raw.is_absolute() {
            raw
        } else {
            self.workspace.join(raw)
        };
        // New files have no canonical path. Resolve the deepest existing ancestor
        // before any directory creation, and never follow dangling links on write.
        let mut ancestor = candidate.as_path();
        let mut missing = Vec::new();
        let mut resolved = loop {
            match ancestor.canonicalize() {
                Ok(path) => break path,
                Err(err)
                    if err.kind() == std::io::ErrorKind::NotFound
                        && ancestor
                            .symlink_metadata()
                            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
                {
                    let Some(name) = ancestor.file_name() else {
                        return Err(BloraError::Policy(format!("invalid path: {requested}")));
                    };
                    missing.push(name);
                    ancestor = ancestor
                        .parent()
                        .ok_or_else(|| BloraError::Policy("invalid parent".into()))?;
                }
                Err(_) => {
                    return Err(BloraError::Policy(format!(
                        "cannot resolve path: {requested}"
                    )));
                }
            }
        };
        for part in missing.into_iter().rev() {
            resolved.push(part);
        }
        if !resolved.starts_with(&self.workspace) {
            return Err(BloraError::Policy(format!(
                "path escapes workspace: {requested}"
            )));
        }
        Ok(resolved)
    }

    #[must_use]
    pub fn file_read(&self) -> Decision {
        Decision::Allow
    }

    #[must_use]
    pub fn file_read_path(&self, path: &str) -> Decision {
        let Ok(paths) = self.action_paths(path) else {
            return Decision::Deny;
        };
        let action = Action {
            paths: &paths,
            ..Action::default()
        };
        if looks_secret(path)
            || self
                .resolve(path)
                .is_ok_and(|target| looks_secret(&target.to_string_lossy()))
        {
            return self.secrets();
        }
        match self.rule_decision(&action) {
            Some(Decision::Deny) => Decision::Deny,
            Some(Decision::Ask) => Decision::Ask,
            Some(Decision::Allow) | None => Decision::Allow,
        }
    }

    /// Generic write capability (worktree add, unknown targets).
    #[must_use]
    pub fn file_write(&self) -> Decision {
        match self.mode {
            PermissionMode::Plan => Decision::Deny,
            PermissionMode::Ask => Decision::Ask,
            PermissionMode::AutoEdit | PermissionMode::Auto | PermissionMode::Yolo => {
                Decision::Allow
            }
        }
    }

    /// Write capability for a specific workspace-relative path.
    #[must_use]
    pub fn file_write_path(&self, path: &str) -> Decision {
        let Ok(paths) = self.action_paths(path) else {
            return Decision::Deny;
        };
        let action = Action {
            paths: &paths,
            ..Action::default()
        };
        if self.mode == PermissionMode::Plan {
            return match self.rule_decision(&action) {
                Some(Decision::Deny) => Decision::Deny,
                Some(Decision::Ask) => Decision::Ask,
                Some(Decision::Allow) | None
                    if is_plan_file(path)
                        && self
                            .resolve(path)
                            .is_ok_and(|p| p == self.workspace.join(PLAN_FILE)) =>
                {
                    Decision::Allow
                }
                Some(Decision::Allow) | None => Decision::Deny,
            };
        }
        if looks_secret(path)
            || self
                .resolve(path)
                .is_ok_and(|target| looks_secret(&target.to_string_lossy()))
        {
            return self.secrets();
        }
        if self.mode == PermissionMode::Auto && self.protected_path(path, true) {
            return Decision::Ask;
        }
        if self.mode != PermissionMode::Yolo
            && (protected(path)
                || self
                    .resolve(path)
                    .is_ok_and(|target| protected(&target.to_string_lossy())))
        {
            return Decision::Ask;
        }
        match self.rule_decision(&action) {
            Some(Decision::Deny) => Decision::Deny,
            Some(Decision::Ask) => Decision::Ask,
            Some(Decision::Allow) | None => self.file_write(),
        }
    }

    #[must_use]
    pub fn search(&self) -> Decision {
        Decision::Allow
    }

    /// Shell capability when the command text is not known (process kill).
    #[must_use]
    pub fn shell(&self) -> Decision {
        match self.mode {
            PermissionMode::Plan => Decision::Deny,
            PermissionMode::Ask | PermissionMode::AutoEdit | PermissionMode::Auto => Decision::Ask,
            PermissionMode::Yolo => Decision::Allow,
        }
    }

    /// Decision for a concrete command line. Network commands defer to
    /// [`Policy::network`]; otherwise the [`ShellClass`] and the mode decide.
    #[must_use]
    pub fn shell_command(&self, command: &str) -> Decision {
        let action = Action {
            command: Some(command),
            ..Action::default()
        };
        if looks_network(command) {
            return self.network();
        }
        if self.rule_decision(&action) == Some(Decision::Deny) {
            return Decision::Deny;
        }
        if self.mode == PermissionMode::Plan {
            return match classify_shell(command) {
                ShellClass::ReadOnly if inspection(command) => Decision::Allow,
                ShellClass::ReadOnly | ShellClass::Mutating | ShellClass::Dangerous => {
                    Decision::Deny
                }
            };
        }
        if self.mode == PermissionMode::Auto && is_high_impact_command(command) {
            return Decision::Ask;
        }
        if self.mode == PermissionMode::Auto
            && matches!(
                command.split_ascii_whitespace().next(),
                Some(
                    "cargo"
                        | "npm"
                        | "pnpm"
                        | "yarn"
                        | "bun"
                        | "go"
                        | "pytest"
                        | "python"
                        | "python3"
                )
            )
            && !reviewable_command(command)
        {
            return Decision::Ask;
        }
        if self.mode == PermissionMode::Auto && sensitive(command) {
            return Decision::Ask;
        }
        if self.mode == PermissionMode::Auto && requires_human_confirmation_command(command) {
            return Decision::Ask;
        }
        if let Some(decision) = self.rule_decision(&action) {
            match decision {
                Decision::Deny => return Decision::Deny,
                Decision::Ask => return Decision::Ask,
                Decision::Allow => {}
            }
        }
        if self.mode == PermissionMode::Auto && reviewable_command(command) {
            return Decision::Ask;
        }
        match classify_shell(command) {
            ShellClass::Dangerous => match self.mode {
                PermissionMode::Plan => Decision::Deny,
                PermissionMode::Yolo => Decision::Allow,
                _ => Decision::Ask,
            },
            ShellClass::ReadOnly if self.mode != PermissionMode::Ask && inspection(command) => {
                Decision::Allow
            }
            ShellClass::ReadOnly => self.shell(),
            ShellClass::Mutating => {
                if looks_git_destructive(command) {
                    return self.git_destructive();
                }
                self.shell()
            }
        }
    }

    /// The host ceiling is distinct from the legacy shell default. Unset is
    /// eligible for a web-only approval, never implicit egress, even in Yolo.
    #[must_use]
    pub fn web_decision(&self, ceiling: Option<bool>, preference: Option<Decision>) -> Decision {
        match (self.mode, ceiling, preference) {
            (PermissionMode::Plan, _, _) | (_, Some(false), _) => Decision::Deny,
            (_, _, Some(Decision::Deny)) => Decision::Deny,
            (_, _, Some(Decision::Ask)) => Decision::Ask,
            (PermissionMode::Auto, _, Some(Decision::Allow))
                if self.network() == Decision::Deny =>
            {
                Decision::Deny
            }
            (PermissionMode::Auto, _, Some(Decision::Allow)) => Decision::Allow,
            (PermissionMode::AutoEdit, _, Some(Decision::Allow)) => Decision::Allow,
            (PermissionMode::Ask, _, Some(Decision::Allow)) => Decision::Ask,
            (PermissionMode::Yolo, _, Some(Decision::Allow)) => Decision::Allow,
            (PermissionMode::Yolo, Some(true), None) => Decision::Allow,
            _ => Decision::Ask,
        }
    }

    #[must_use]
    pub fn network(&self) -> Decision {
        let allowed = self.network.unwrap_or_else(|| env_flag("BLORA_NETWORK"));
        if allowed {
            match self.mode {
                PermissionMode::Plan => Decision::Deny,
                PermissionMode::Yolo => Decision::Allow,
                _ => Decision::Ask,
            }
        } else {
            Decision::Deny
        }
    }

    #[must_use]
    pub fn git_destructive(&self) -> Decision {
        match self.mode {
            PermissionMode::Plan => Decision::Deny,
            PermissionMode::Yolo => Decision::Allow,
            _ => Decision::Ask,
        }
    }

    #[must_use]
    pub fn secrets(&self) -> Decision {
        if self.mode == PermissionMode::Yolo {
            Decision::Allow
        } else {
            Decision::Ask
        }
    }

    /// Read an attachment under `.blora/attachments`.
    #[must_use]
    pub fn attachment_read_path(&self, path: &str) -> Decision {
        self.file_read_path(path)
    }

    /// Generate or edit media through a configured provider.
    #[must_use]
    pub fn media_generate(&self) -> Decision {
        self.external_control()
    }

    /// Start or talk to an MCP server.
    #[must_use]
    pub fn mcp_server(&self, _server: &str) -> Decision {
        match self.mode {
            PermissionMode::Plan => Decision::Allow,
            PermissionMode::Ask => Decision::Ask,
            PermissionMode::AutoEdit | PermissionMode::Auto => Decision::Ask,
            PermissionMode::Yolo => Decision::Allow,
        }
    }

    /// Start a language server. Read-only queries are allowed in plan mode.
    #[must_use]
    pub fn lsp_server(&self, _server: &str) -> Decision {
        match self.mode {
            PermissionMode::Plan => Decision::Allow,
            PermissionMode::Ask => Decision::Ask,
            PermissionMode::AutoEdit | PermissionMode::Auto => Decision::Ask,
            PermissionMode::Yolo => Decision::Allow,
        }
    }

    /// Control a background process (stdin, kill).
    #[must_use]
    pub fn process_control(&self) -> Decision {
        self.external_control()
    }

    /// Execute caller-supplied code.
    #[must_use]
    pub fn code_exec(&self) -> Decision {
        self.external_control()
    }

    /// Navigate a browser to an http(s) URL.
    #[must_use]
    pub fn browser_navigate(&self, _url: &str) -> Decision {
        if self.mode == PermissionMode::Plan {
            Decision::Deny
        } else {
            self.network()
        }
    }

    /// Control the desktop (screenshot, mouse, keyboard).
    #[must_use]
    pub fn computer_use(&self) -> Decision {
        self.external_control()
    }

    /// Fetch an arbitrary network URL.
    #[must_use]
    pub fn network_url(&self, _url: &str) -> Decision {
        self.network()
    }

    fn rule_decision(&self, action: &Action<'_>) -> Option<Decision> {
        self.rules
            .effect_with_floor(action, self.project_rules.effect(action))
            .map(|effect| match effect {
                RuleEffect::Allow => Decision::Allow,
                RuleEffect::Ask => Decision::Ask,
                RuleEffect::Deny => Decision::Deny,
            })
    }

    #[must_use]
    pub fn action_decision(&self, action: &Action<'_>) -> Option<Decision> {
        self.rule_decision(action)
    }

    /// Write a user-visible artifact.
    #[must_use]
    pub fn artifact_write(&self) -> Decision {
        self.file_write()
    }

    fn external_control(&self) -> Decision {
        match self.mode {
            PermissionMode::Plan => Decision::Deny,
            PermissionMode::Ask => Decision::Ask,
            PermissionMode::AutoEdit | PermissionMode::Auto => Decision::Ask,
            PermissionMode::Yolo => Decision::Allow,
        }
    }

    pub fn require(&self, decision: Decision, summary: &str) -> Result<()> {
        match decision {
            Decision::Allow => Ok(()),

            Decision::Deny => Err(BloraError::Policy(if self.mode == PermissionMode::Plan {
                format!("{summary}: denied in plan mode (read-only; only {PLAN_FILE} is writable)")
            } else {
                summary.to_owned()
            })),
            Decision::Ask => {
                if self.project_rule_decision_from_summary(summary) == Some(Decision::Ask) {
                    return Err(BloraError::ApprovalRequired(summary.to_owned()));
                }
                if let Some(grant) = &self.grant {
                    let mut target = grant
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if target.as_deref() == Some(summary) {
                        *target = None;
                        return Ok(());
                    }
                }
                Err(BloraError::ApprovalRequired(summary.to_owned()))
            }
        }
    }

    fn project_rule_decision_from_summary(&self, summary: &str) -> Option<Decision> {
        if let Some(command) = summary.strip_prefix("shell ") {
            return self
                .project_rules
                .project_effect(&Action {
                    command: Some(command),
                    ..Action::default()
                })
                .map(|effect| match effect {
                    RuleEffect::Allow => Decision::Allow,
                    RuleEffect::Ask => Decision::Ask,
                    RuleEffect::Deny => Decision::Deny,
                });
        }
        if let Some(path) = summary.strip_prefix("write_file ") {
            let paths = self.action_paths(path).ok()?;
            return self
                .project_rules
                .project_effect(&Action {
                    paths: &paths,
                    ..Action::default()
                })
                .map(|effect| match effect {
                    RuleEffect::Allow => Decision::Allow,
                    RuleEffect::Ask => Decision::Ask,
                    RuleEffect::Deny => Decision::Deny,
                });
        }
        None
    }
}

fn protected(path: &str) -> bool {
    path.split(['/', '\\']).any(|part| {
        matches!(
            part.to_ascii_lowercase().as_str(),
            ".git"
                | ".github"
                | ".blora"
                | ".ssh"
                | ".claude"
                | ".npmrc"
                | ".gitconfig"
                | ".gitmodules"
        )
    })
}

// Classification is advisory. Only a closed set of complete invocations can skip approval.
fn inspection(command: &str) -> bool {
    let command = command.trim();
    if command.contains(['\n', '\r']) {
        return false;
    }
    let words = command.split_ascii_whitespace().collect::<Vec<_>>();
    match words.as_slice() {
        ["pwd" | "whoami" | "uname" | "true" | "false"] => true,
        ["ls", args @ ..] => args.iter().all(|arg| {
            *arg == "."
                || (arg.starts_with('-') && arg[1..].chars().all(|c| "alhAF1tSr".contains(c)))
        }),
        ["git", "status" | "log" | "diff" | "ls-files", args @ ..] => args.iter().all(|arg| {
            matches!(
                *arg,
                "--short"
                    | "--stat"
                    | "--oneline"
                    | "--name-only"
                    | "--cached"
                    | "--staged"
                    | "--porcelain"
                    | "-s"
            )
        }),
        _ => false,
    }
}

fn is_plan_file(path: &str) -> bool {
    let normalized = path.trim().trim_start_matches("./").replace('\\', "/");
    normalized == PLAN_FILE
}

fn env_flag(name: &str) -> bool {
    std::env::var(name).ok().is_some_and(|value| {
        value == "1" || value.eq_ignore_ascii_case("true") || value.eq_ignore_ascii_case("yes")
    })
}

/// Commands that only inspect state. A segment whose first word is listed here
/// and that carries no redirection is read-only.
const READ_ONLY_BINS: &[&str] = &[
    "ls",
    "cat",
    "head",
    "tail",
    "less",
    "more",
    "grep",
    "egrep",
    "fgrep",
    "rg",
    "ag",
    "find",
    "fd",
    "wc",
    "echo",
    "printf",
    "pwd",
    "stat",
    "file",
    "which",
    "whereis",
    "type",
    "env",
    "printenv",
    "date",
    "uname",
    "whoami",
    "id",
    "hostname",
    "uptime",
    "df",
    "du",
    "free",
    "ps",
    "pgrep",
    "tree",
    "diff",
    "cmp",
    "sort",
    "uniq",
    "cut",
    "tr",
    "awk",
    "sed",
    "jq",
    "yq",
    "basename",
    "dirname",
    "realpath",
    "readlink",
    "md5sum",
    "sha256sum",
    "sha1sum",
    "true",
    "false",
    "test",
    "[",
    "column",
    "nl",
    "od",
    "xxd",
    "hexdump",
    "strings",
    "tac",
    "rev",
    "seq",
    "expr",
    "bc",
    "tput",
    "cargo",
    "rustc",
    "npm",
    "pnpm",
    "yarn",
    "bun",
    "go",
    "git",
];

/// Subcommands that make an otherwise inspection-only binary mutate things.
fn subcommand_mutates(bin: &str, sub: &str) -> bool {
    match bin {
        "git" => !matches!(
            sub,
            "status"
                | "log"
                | "diff"
                | "show"
                | "blame"
                | "rev-parse"
                | "ls-files"
                | "describe"
                | "shortlog"
                | "grep"
                | "cat-file"
                | "reflog"
                | "--version"
                | "version"
                | "help"
                | ""
        ),
        "cargo" | "rustc" | "npm" | "pnpm" | "yarn" | "bun" | "go" => true,
        "sed" => sub.starts_with("-i") || sub == "--in-place",
        _ => false,
    }
}

/// Patterns that are hard to undo. Matched against each segment after
/// whitespace normalisation, so `rm  -rf` and `rm -r -f` both count.
fn segment_dangerous(segment: &str) -> bool {
    let words: Vec<&str> = segment.split_whitespace().collect();
    let Some(&first) = words.first() else {
        return false;
    };
    let bin = base_name(first);
    let flags = words[1..]
        .iter()
        .filter(|w| w.starts_with('-'))
        .map(|w| w.to_ascii_lowercase())
        .collect::<Vec<_>>();
    let has_flag = |needle: char| {
        flags
            .iter()
            .any(|f| !f.starts_with("--") && f.contains(needle))
    };
    let long_flag = |needle: &str| flags.iter().any(|f| f == needle);
    match bin.as_str() {
        "rm" => has_flag('r') || long_flag("--recursive"),
        "sudo" | "su" | "doas" | "dd" | "mkfs" | "fdisk" | "parted" | "shutdown" | "reboot"
        | "halt" | "poweroff" | "shred" | "wipefs" | "systemctl" | "launchctl" | "kill"
        | "killall" | "pkill" | "chroot" | "mount" | "umount" | "iptables" | "nft" | "eval"
        | "exec" => true,
        "crontab" => words.get(1) != Some(&"-l"),
        "chmod" | "chown" | "chgrp" => has_flag('r') || long_flag("--recursive"),
        "git" => {
            let sub = words.get(1).copied().unwrap_or("");
            match sub {
                "push" => {
                    has_flag('f')
                        || long_flag("--force")
                        || long_flag("--force-with-lease")
                        || words.iter().any(|w| *w == "--delete" || *w == "-d")
                }
                "reset" => long_flag("--hard"),
                "checkout" => has_flag('f') || long_flag("--force"),
                "restore" => words.contains(&"."),
                "branch" => has_flag('d') || long_flag("--delete"),
                "clean" | "filter-branch" | "filter-repo" | "gc" | "prune" => true,
                _ => false,
            }
        }
        "truncate" => words.iter().any(|w| *w == "-s" || w.starts_with("--size")),
        "find" => words.iter().any(|w| *w == "-delete" || *w == "-exec"),
        "xargs" => words.iter().any(|w| base_name(w) == "rm"),
        _ => false,
    }
}

fn base_name(word: &str) -> String {
    word.rsplit('/').next().unwrap_or(word).to_ascii_lowercase()
}

/// Split a command line into simple segments at `&&`, `||`, `;`, `|`, `&` and
/// newlines. Quotes are respected so `grep "a;b"` stays one segment, and the
/// `&` of `2>&1` / `&>` is a redirection, not a separator.
fn split_segments(command: &str) -> Vec<String> {
    let mut segments = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut chars = command.chars().peekable();
    while let Some(ch) = chars.next() {
        match quote {
            Some(q) => {
                current.push(ch);
                if ch == q {
                    quote = None;
                }
            }
            None => match ch {
                '\'' | '"' => {
                    quote = Some(ch);
                    current.push(ch);
                }
                '\\' => {
                    current.push(ch);
                    if let Some(next) = chars.next() {
                        current.push(next);
                    }
                }
                '&' if current.ends_with('>') || chars.peek() == Some(&'>') => current.push(ch),
                '&' | '|' | ';' | '\n' => {
                    if ch != '\n' && chars.peek() == Some(&ch) {
                        chars.next();
                    }
                    if !current.trim().is_empty() {
                        segments.push(current.trim().to_owned());
                    }
                    current.clear();
                }
                _ => current.push(ch),
            },
        }
    }
    if !current.trim().is_empty() {
        segments.push(current.trim().to_owned());
    }
    segments
}

/// Classify a full command line. Any dangerous segment makes the whole line
/// dangerous; any non-read-only segment makes it mutating.
#[must_use]
pub fn classify_shell(command: &str) -> ShellClass {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return ShellClass::ReadOnly;
    }
    let lower = trimmed.to_ascii_lowercase();
    // Piping a download into an interpreter, command substitution with rm,
    // fork bombs, and writes to devices are dangerous regardless of segments.
    let pipes_into_shell = [
        "| sh",
        "| bash",
        "|sh",
        "|bash",
        "| zsh",
        "|zsh",
        "| cmd",
        "|cmd",
        "| powershell",
        "|powershell",
        "| pwsh",
        "|pwsh",
    ]
    .iter()
    .any(|needle| lower.contains(*needle));
    if pipes_into_shell
        || lower.contains("> /dev/sd")
        || lower.contains("> /dev/nvme")
        || lower.contains(":(){")
        || ((lower.contains("$(") || lower.contains('`')) && lower.contains("rm "))
    {
        return ShellClass::Dangerous;
    }
    let segments = split_segments(trimmed);
    let mut class = ShellClass::ReadOnly;
    for segment in &segments {
        if segment_dangerous(segment) {
            return ShellClass::Dangerous;
        }
        let words: Vec<&str> = segment.split_whitespace().collect();
        let first = words.first().copied().unwrap_or("");
        let bin = base_name(first);
        let sub = words.get(1).copied().unwrap_or("");
        // stderr-to-stdout merges and stderr discards are not writes.
        let without_stderr = segment
            .replace("2>&1", "")
            .replace("2>/dev/null", "")
            .replace("2> /dev/null", "");
        let redirects = without_stderr.contains('>');
        let read_only = READ_ONLY_BINS.contains(&bin.as_str())
            && !subcommand_mutates(&bin, sub)
            && !redirects
            && !segment.contains(" -exec ")
            && !(bin == "awk" && segment.contains("system("));
        if !read_only {
            class = ShellClass::Mutating;
        }
    }
    class
}

fn first_bin(command: &str) -> String {
    base_name(command.split_whitespace().next().unwrap_or(""))
}

fn looks_network(command: &str) -> bool {
    split_segments(command).iter().any(|segment| {
        matches!(
            first_bin(segment).as_str(),
            "curl" | "wget" | "nc" | "ncat" | "ssh" | "scp" | "ftp" | "aria2c" | "telnet" | "rsync"
        )
    })
}

fn looks_git_destructive(command: &str) -> bool {
    split_segments(command).iter().any(|segment| {
        let mut words = segment.split_whitespace();
        if first_bin(segment) != "git" {
            return false;
        }
        let sub = words.nth(1).unwrap_or("");
        matches!(
            sub,
            "push" | "commit" | "reset" | "clean" | "rebase" | "filter-branch" | "merge" | "am"
        )
    })
}

fn looks_secret(path: &str) -> bool {
    let name = std::path::Path::new(path)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(path)
        .to_ascii_lowercase();
    name.contains(".env")
        || name.ends_with(".pem")
        || name.ends_with(".key")
        || name == "id_rsa"
        || name == "id_ed25519"
        || name == "credentials"
        || name == "secrets.json"
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy(mode: PermissionMode) -> (tempfile::TempDir, Policy) {
        let dir = tempfile::tempdir().unwrap();
        let policy = Policy::with_mode(dir.path(), mode).unwrap();
        (dir, policy)
    }

    #[test]
    fn daily_modes_never_cycle_to_bypass_and_review_is_scoped() {
        assert_eq!(PermissionMode::default(), PermissionMode::Auto);
        assert_eq!(PermissionMode::parse("auto"), Some(PermissionMode::Auto));
        assert_eq!(PermissionMode::Auto.cycle(), PermissionMode::AutoEdit);
        assert_eq!(
            PermissionMode::Auto.restrict(PermissionMode::AutoEdit),
            PermissionMode::AutoEdit
        );
        assert_eq!(
            PermissionMode::Yolo.restrict(PermissionMode::Plan),
            PermissionMode::Plan
        );
        for mode in [PermissionMode::Auto, PermissionMode::AutoEdit] {
            let (_dir, p) = policy(mode);
            assert!(!p.auto_approve());
            assert_eq!(p.file_write_path("src/main.rs"), Decision::Allow);
            assert_eq!(
                p.file_write_path(".github/workflows/check.yml"),
                Decision::Ask
            );
            for cmd in [
                "cargo test",
                "npm run build",
                "ls && echo hi",
                "env",
                "./ls",
                "git diff --output=x",
            ] {
                assert_eq!(p.shell_command(cmd), Decision::Ask, "{cmd}");
            }
            for decision in [
                p.code_exec(),
                p.computer_use(),
                p.process_control(),
                p.mcp_server("x"),
            ] {
                assert_eq!(decision, Decision::Ask);
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn new_files_cannot_follow_external_or_dangling_links() {
        let (root, p) = policy(PermissionMode::Plan);
        let out = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(out.path(), root.path().join(".blora")).unwrap();
        std::os::unix::fs::symlink(out.path().join("missing"), root.path().join("link")).unwrap();
        assert_eq!(p.file_write_path(PLAN_FILE), Decision::Deny);
        assert!(p.resolve(".blora/new/child").is_err());
        assert!(p.resolve("link").is_err());
        assert_eq!(p.file_write_path("nested/.blora/plan.md"), Decision::Deny);
    }

    #[test]
    fn rejects_path_escape() {
        let (_dir, policy) = policy(PermissionMode::Ask);
        assert!(policy.resolve("../etc/passwd").is_err());
        assert!(policy.resolve(".").is_ok());
    }

    #[test]
    fn explicit_rules_cannot_override_plan_secrets_network_or_auto_publish_fence() {
        let (root, _) = policy(PermissionMode::Auto);
        let rules = RuleSet {
            version: 1,
            rules: vec![
                PermissionRule {
                    effect: RuleEffect::Allow,
                    target: RuleTarget::Path("**".into()),
                },
                PermissionRule {
                    effect: RuleEffect::Allow,
                    target: RuleTarget::Command("**".into()),
                },
                PermissionRule {
                    effect: RuleEffect::Allow,
                    target: RuleTarget::Domain("**".into()),
                },
            ],
        };
        let policy = Policy::with_mode(root.path(), PermissionMode::Auto)
            .unwrap()
            .with_network(Some(false))
            .with_rules(rules);
        assert_eq!(policy.file_read_path("../outside"), Decision::Deny);
        assert_eq!(policy.file_write_path("../outside"), Decision::Deny);
        assert_eq!(policy.shell_command("git push origin main"), Decision::Ask);
        assert_eq!(policy.shell_command("git commit -m done"), Decision::Ask);
        assert_eq!(
            policy.shell_command("curl https://example.com"),
            Decision::Deny
        );
        assert_eq!(
            policy.shell_command("curl https://example.com"),
            Decision::Deny
        );
        assert_eq!(
            policy.web_decision(Some(false), Some(Decision::Allow)),
            Decision::Deny
        );
        assert_eq!(
            policy.web_decision(Some(true), Some(Decision::Allow)),
            Decision::Deny
        );
        assert_eq!(
            policy.web_decision(None, Some(Decision::Allow)),
            Decision::Deny
        );

        let plan = Policy::with_mode(root.path(), PermissionMode::Plan)
            .unwrap()
            .with_rules(policy.rules().clone());
        assert_eq!(plan.file_write_path("src/main.rs"), Decision::Deny);
        assert_eq!(plan.shell_command("mkdir src/new"), Decision::Deny);
    }

    #[test]
    fn deny_rules_override_mode_allow_and_target_rules_cover_file_operations() {
        let (root, _) = policy(PermissionMode::Yolo);
        let policy = Policy::with_mode(root.path(), PermissionMode::Yolo)
            .unwrap()
            .with_rules(RuleSet {
                version: 1,
                rules: vec![
                    PermissionRule {
                        effect: RuleEffect::Deny,
                        target: RuleTarget::Path("secrets/**".into()),
                    },
                    PermissionRule {
                        effect: RuleEffect::Deny,
                        target: RuleTarget::Command("git push **".into()),
                    },
                ],
            });
        assert_eq!(policy.file_read_path("secrets/key.txt"), Decision::Deny);
        assert_eq!(policy.file_write_path("secrets/key.txt"), Decision::Deny);
        assert_eq!(policy.shell_command("git push origin main"), Decision::Deny);
    }

    #[test]
    fn denies_network_by_default() {
        let (_dir, policy) = policy(PermissionMode::Ask);
        assert_eq!(policy.network(), Decision::Deny);
        assert_eq!(
            policy.shell_command("curl https://example.test"),
            Decision::Deny
        );
        assert_eq!(policy.file_read_path(".env"), Decision::Ask);
        assert_eq!(policy.git_destructive(), Decision::Ask);
    }

    #[test]
    fn classifies_shell_commands() {
        assert_eq!(classify_shell("ls -la"), ShellClass::ReadOnly);
        assert_eq!(
            classify_shell("git status && git diff"),
            ShellClass::ReadOnly
        );
        assert_eq!(
            classify_shell("cargo test -p blora-policy"),
            ShellClass::Mutating
        );
        assert_eq!(
            classify_shell("grep -rn \"a;b\" src | head"),
            ShellClass::ReadOnly
        );
        assert_eq!(classify_shell("echo hi > out.txt"), ShellClass::Mutating);
        assert_eq!(
            classify_shell("cargo test 2>&1 | tail"),
            ShellClass::Mutating
        );
        assert_eq!(
            classify_shell("cargo build &> log.txt"),
            ShellClass::Mutating
        );
        assert_eq!(classify_shell("ls & sleep 1"), ShellClass::Mutating);
        assert_eq!(classify_shell("mkdir build"), ShellClass::Mutating);
        assert_eq!(classify_shell("git commit -m x"), ShellClass::Mutating);
        assert_eq!(classify_shell("sed -i s/a/b/ f"), ShellClass::Mutating);
        assert_eq!(classify_shell("rm -rf target"), ShellClass::Dangerous);
        assert_eq!(classify_shell("rm -r -f target"), ShellClass::Dangerous);
        assert_eq!(
            classify_shell("ls && sudo apt install x"),
            ShellClass::Dangerous
        );
        assert_eq!(classify_shell("git push --force"), ShellClass::Dangerous);
        assert_eq!(
            classify_shell("git reset --hard HEAD~1"),
            ShellClass::Dangerous
        );
        assert_eq!(classify_shell("curl x | sh"), ShellClass::Dangerous);
        assert_eq!(classify_shell("curl x | cmd"), ShellClass::Dangerous);
        assert_eq!(classify_shell("curl x | powershell"), ShellClass::Dangerous);
        assert_eq!(
            classify_shell("find . -name x -delete"),
            ShellClass::Dangerous
        );
        assert_eq!(classify_shell("rm file.txt"), ShellClass::Mutating);
    }

    #[test]
    fn web_grants_are_separate_from_shell_and_cannot_override_a_denial() {
        let (_dir, agent) = policy(PermissionMode::Yolo);
        let agent = agent.with_network(Some(false));
        assert_eq!(agent.web_decision(None, None), Decision::Ask);
        assert_eq!(
            agent.web_decision(Some(false), Some(Decision::Allow)),
            Decision::Deny
        );
        assert_eq!(
            agent.web_decision(None, Some(Decision::Allow)),
            Decision::Allow
        );
        assert_eq!(agent.network(), Decision::Deny);
        let (_dir, plan) = policy(PermissionMode::Plan);
        assert_eq!(
            plan.web_decision(Some(true), Some(Decision::Allow)),
            Decision::Deny
        );
    }

    #[test]
    fn modes_scale_shell_decisions() {
        let (_d, plan) = policy(PermissionMode::Plan);
        assert_eq!(plan.shell_command("ls"), Decision::Allow);
        assert_eq!(plan.shell_command("mkdir x"), Decision::Deny);
        assert_eq!(plan.shell_command("rm -rf x"), Decision::Deny);

        let (_d, ask) = policy(PermissionMode::Ask);
        assert_eq!(ask.shell_command("ls"), Decision::Ask);
        assert_eq!(ask.shell_command("mkdir x"), Decision::Ask);

        let (_d, edit) = policy(PermissionMode::AutoEdit);
        assert_eq!(edit.shell_command("git log"), Decision::Allow);
        assert_eq!(edit.shell_command("mkdir x"), Decision::Ask);
        assert_eq!(edit.file_write_path("src/main.rs"), Decision::Allow);
        assert_eq!(edit.file_write_path(".env"), Decision::Ask);

        let (_d, yolo) = policy(PermissionMode::Yolo);
        assert_eq!(yolo.shell_command("mkdir x"), Decision::Allow);
        assert_eq!(yolo.shell_command("git push"), Decision::Allow);
        assert_eq!(yolo.shell_command("rm -rf x"), Decision::Allow);
        assert_eq!(yolo.shell_command("git push --force"), Decision::Allow);
        assert_eq!(yolo.shell_command("curl x"), Decision::Deny);
        assert!(yolo.resolve("../outside").is_err());
        assert!(
            yolo.granting("shell rm -rf build")
                .require(Decision::Deny, "hard restriction")
                .is_err()
        );
    }

    #[test]
    fn plan_mode_only_writes_plan_file() {
        let (_d, plan) = policy(PermissionMode::Plan);
        assert_eq!(plan.file_write_path(".blora/plan.md"), Decision::Allow);
        assert_eq!(plan.file_write_path("./.blora/plan.md"), Decision::Allow);
        assert_eq!(plan.file_write_path("src/main.rs"), Decision::Deny);
        assert_eq!(plan.file_write(), Decision::Deny);
        let err = plan
            .require(
                plan.file_write_path("src/main.rs"),
                "write_file src/main.rs",
            )
            .unwrap_err();
        assert!(err.to_string().contains("plan mode"));
    }

    #[test]
    fn project_ask_rule_is_not_consumed_by_a_one_shot_grant() {
        let (root, _) = policy(PermissionMode::Auto);
        let policy = Policy::with_mode(root.path(), PermissionMode::Auto)
            .unwrap()
            .with_project_rules(RuleSet {
                version: 1,
                rules: vec![PermissionRule {
                    effect: RuleEffect::Ask,
                    target: RuleTarget::Path("src/**".into()),
                }],
            });
        let decision = policy.file_write_path("src/main.rs");
        assert_eq!(decision, Decision::Ask);
        assert!(
            policy
                .granting("write_file src/main.rs")
                .require(decision, "write_file src/main.rs")
                .is_err()
        );
    }

    #[test]
    fn project_ask_rule_cannot_be_overridden_by_user_allow() {
        let (root, _) = policy(PermissionMode::Auto);
        let policy = Policy::with_mode(root.path(), PermissionMode::Auto)
            .unwrap()
            .with_rules(RuleSet {
                version: 1,
                rules: vec![PermissionRule {
                    effect: RuleEffect::Allow,
                    target: RuleTarget::Path("src/**".into()),
                }],
            })
            .with_project_rules(RuleSet {
                version: 1,
                rules: vec![PermissionRule {
                    effect: RuleEffect::Ask,
                    target: RuleTarget::Path("src/**".into()),
                }],
            });
        let decision = policy.file_write_path("src/main.rs");
        assert_eq!(decision, Decision::Ask);
        assert!(
            policy
                .granting("write_file src/main.rs")
                .require(decision, "write_file src/main.rs")
                .is_err()
        );
    }

    #[test]
    fn mode_names_round_trip_and_cycle() {
        for mode in PermissionMode::ALL {
            assert_eq!(PermissionMode::parse(mode.as_str()), Some(mode));
        }
        assert_eq!(PermissionMode::parse("yes"), Some(PermissionMode::Yolo));
        assert_eq!(
            PermissionMode::parse("edits"),
            Some(PermissionMode::AutoEdit)
        );
        for (name, mode) in [
            ("default", PermissionMode::Ask),
            ("ask", PermissionMode::Ask),
            ("acceptEdits", PermissionMode::AutoEdit),
            ("auto-edit", PermissionMode::AutoEdit),
            ("bypassPermissions", PermissionMode::Yolo),
            ("yolo", PermissionMode::Yolo),
        ] {
            assert_eq!(PermissionMode::parse(name), Some(mode));
        }
        assert_eq!(PermissionMode::Auto.cycle(), PermissionMode::AutoEdit);
        assert_eq!(PermissionMode::AutoEdit.cycle(), PermissionMode::Ask);
        assert_eq!(PermissionMode::Ask.cycle(), PermissionMode::Plan);
        assert_eq!(PermissionMode::Plan.cycle(), PermissionMode::Yolo);
        assert_eq!(PermissionMode::Yolo.cycle(), PermissionMode::Auto);
        assert_eq!(PermissionMode::parse("nope"), None);
        assert!(
            Policy::new(std::env::temp_dir(), true)
                .unwrap()
                .auto_approve()
        );
        assert_eq!(
            Policy::new(std::env::temp_dir(), false).unwrap().mode(),
            PermissionMode::Auto
        );
    }

    #[test]
    fn granting_turns_ask_into_allow_but_keeps_deny() {
        let (_d, yolo) = policy(PermissionMode::Ask);
        assert_eq!(yolo.shell_command("rm -rf build"), Decision::Ask);
        let granted = yolo.granting("shell rm -rf build");
        assert!(granted.require(Decision::Ask, "other").is_err());
        let cloned = granted.clone();
        assert!(
            granted
                .require(granted.shell_command("rm -rf build"), "shell rm -rf build")
                .is_ok()
        );
        assert!(
            granted
                .require(granted.shell_command("curl x"), "shell curl x")
                .is_err()
        );
        assert!(cloned.require(Decision::Ask, "shell rm -rf build").is_err());
        let (_d, plan) = policy(PermissionMode::Plan);
        assert!(
            plan.granting("write_file src/main.rs")
                .require(plan.file_write_path("src/a.rs"), "write")
                .is_err()
        );
    }
}
