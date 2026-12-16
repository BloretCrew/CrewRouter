// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Policy and workspace-cwd orchestration for shell execution.

use std::time::Duration;

use blora_types::{BloraError, CancelToken, Result};

use crate::{CdTarget, Isolation, LocalBackend, host, join_cwd, plain_cd_target, shell_process};

/// How [`LocalBackend::shell_prepared`] waits for the command.
#[derive(Clone, Copy, Debug)]
pub enum ShellKind {
    Foreground(Option<Duration>),
    Background,
    Pty,
}

/// Captured shell output plus whether the process exited zero.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShellOutput {
    pub text: String,
    pub success: bool,
}

impl LocalBackend {
    pub fn shell(&self, command: &str) -> Result<String> {
        self.shell_with_timeout(command, None)
    }

    pub fn shell_with_timeout(&self, command: &str, timeout: Option<Duration>) -> Result<String> {
        Ok(self
            .shell_prepared(command, ".", ShellKind::Foreground(timeout))?
            .text)
    }

    /// Run `command` with the workspace-relative directory `cwd` as its start
    /// directory. A bare `cd` is rewritten so `~` stays at the workspace root
    /// and the destination must already be a directory inside the workspace.
    /// Policy is applied to the caller's command, not to the directory prefix.
    pub fn shell_prepared(&self, command: &str, cwd: &str, kind: ShellKind) -> Result<ShellOutput> {
        self.run_prepared(command, cwd, kind, None)
    }

    /// Run a prepared shell command cooperatively cancellable by the enclosing run.
    pub fn shell_prepared_cancellable(
        &self,
        command: &str,
        cwd: &str,
        kind: ShellKind,
        cancel: &CancelToken,
    ) -> Result<ShellOutput> {
        self.run_prepared(command, cwd, kind, Some(cancel))
    }

    fn run_prepared(
        &self,
        command: &str,
        cwd: &str,
        kind: ShellKind,
        cancel: Option<&CancelToken>,
    ) -> Result<ShellOutput> {
        self.policy().require(
            self.policy().shell_command(command),
            &format!("shell {command}"),
        )?;
        if command.trim().is_empty() {
            return Err(BloraError::Exec("empty command".to_owned()));
        }
        let effective = self.normalize_cwd(cwd)?;
        let (prepared, at) = if let Some(target) = plain_cd_target(command) {
            let raw = match target {
                CdTarget::Root => ".".to_owned(),
                CdTarget::Path(path) => join_cwd(&effective, &path),
            };
            let destination = self.normalize_cwd(&raw)?;
            (host::cd_into(&destination), ".".to_owned())
        } else {
            (command.to_owned(), effective)
        };
        let prepared = host::chain(&at, &prepared);
        match kind {
            ShellKind::Foreground(timeout) => {
                let (text, success) = shell_process::run(
                    &self.isolation(),
                    self.policy().workspace(),
                    &prepared,
                    timeout,
                    cancel,
                )?;
                Ok(ShellOutput { text, success })
            }
            ShellKind::Background => Ok(ShellOutput {
                text: self.spawn_background_unchecked(&prepared)?,
                success: true,
            }),
            ShellKind::Pty => {
                if !self.pty_enabled {
                    return Err(BloraError::Policy(
                        "PTY is disabled for this backend".to_owned(),
                    ));
                }
                if !self.isolation().supports_host_code() {
                    return Err(BloraError::Policy(format!(
                        "host PTY cannot preserve {:?} isolation",
                        self.isolation()
                    )));
                }
                let (text, success) = shell_process::run(
                    &Isolation::Pty,
                    self.policy().workspace(),
                    &prepared,
                    None,
                    cancel,
                )?;
                Ok(ShellOutput { text, success })
            }
        }
    }

    /// Workspace-relative directory, or `.` for the workspace root.
    /// The path must exist, be a directory, and stay inside the workspace.
    pub fn normalize_cwd(&self, cwd: &str) -> Result<String> {
        let path = self.policy().resolve(cwd)?;
        if !path.is_dir() {
            return Err(BloraError::Exec(format!("cwd is not a directory: {cwd}")));
        }
        let rel = path
            .strip_prefix(self.policy().workspace())
            .map_err(|_| BloraError::Policy(format!("path escapes workspace: {cwd}")))?;
        let text = rel
            .components()
            .map(|component| component.as_os_str().to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("/");
        if text.is_empty() {
            Ok(".".to_owned())
        } else {
            Ok(text)
        }
    }

    pub fn shell_pty(&self, command: &str) -> Result<String> {
        Ok(self.shell_prepared(command, ".", ShellKind::Pty)?.text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use blora_policy::Policy;

    #[test]
    fn pty_entry_points_require_enablement_and_preserve_isolation() {
        let dir = tempfile::tempdir().unwrap();
        let backend = LocalBackend::new(Policy::new(dir.path(), true).unwrap());
        assert!(matches!(
            backend.shell_pty("echo hi"),
            Err(BloraError::Policy(msg)) if msg.contains("disabled")
        ));
        for mode in [
            Isolation::Sandbox,
            Isolation::Bwrap,
            Isolation::Container,
            Isolation::Remote,
        ] {
            let isolated = backend.clone().with_isolation(mode).with_pty_enabled(true);
            for result in [
                isolated.shell_pty("echo hi"),
                isolated
                    .shell_prepared("echo hi", ".", ShellKind::Pty)
                    .map(|out| out.text),
            ] {
                assert!(matches!(result, Err(BloraError::Policy(msg)) if msg.contains("host PTY")));
            }
        }
    }
}
