// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Parsing and resolving a standalone shell `cd` command.

use crate::path_is_absolute;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CdTarget {
    Root,
    Path(String),
}

#[must_use]
pub fn shell_cwd_after(effective: &str, command: &str, success: bool) -> String {
    if success && let Some(target) = plain_cd_target(command) {
        return match target {
            CdTarget::Root => ".".to_owned(),
            CdTarget::Path(path) => join_cwd(effective, &path),
        };
    }
    effective.to_owned()
}

#[must_use]
pub fn join_cwd(current: &str, target: &str) -> String {
    let target = target.trim();
    if let Some(rest) = target
        .strip_prefix("~/")
        .or_else(|| target.strip_prefix("~\\"))
    {
        return rest.trim_start_matches(['/', '\\']).to_owned();
    }
    if path_is_absolute(target) {
        return target.to_owned();
    }
    let base = current.trim().trim_end_matches('/');
    if base.is_empty() || base == "." {
        target.to_owned()
    } else {
        format!("{base}/{target}")
    }
}

#[must_use]
pub fn plain_cd_target(command: &str) -> Option<CdTarget> {
    let trimmed = command.trim();
    let rest = trimmed.strip_prefix("cd")?;
    if !rest.is_empty() && !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let rest = rest.trim();
    if rest.chars().any(|ch| {
        matches!(
            ch,
            '&' | '|' | ';' | '\n' | '`' | '$' | '>' | '<' | '(' | ')'
        )
    }) {
        return None;
    }
    let quoted = rest.len() >= 2
        && ((rest.starts_with('"') && rest.ends_with('"'))
            || (rest.starts_with('\'') && rest.ends_with('\'')));
    let target = if quoted {
        &rest[1..rest.len() - 1]
    } else {
        rest
    };
    if target.is_empty() || target == "~" || target == "~/" {
        return Some(CdTarget::Root);
    }
    if !quoted && target.split_whitespace().nth(1).is_some() {
        return None;
    }
    if let Some(rest) = target
        .strip_prefix("~/")
        .or_else(|| target.strip_prefix("~\\"))
    {
        return Some(CdTarget::Path(
            rest.trim_start_matches(['/', '\\']).to_owned(),
        ));
    }
    Some(CdTarget::Path(target.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bare_cd_stays_inside_the_workspace() {
        assert_eq!(shell_cwd_after(".", "cd sub", true), "sub");
        assert_eq!(shell_cwd_after("sub", "cd ~", true), ".");
        assert_eq!(shell_cwd_after("sub", "pwd", true), "sub");
        assert_eq!(shell_cwd_after("sub", "cd ..", false), "sub");
        assert!(plain_cd_target("cd sub && ls").is_none());
        assert_eq!(join_cwd("src", r"C:\Windows"), r"C:\Windows");
        assert_eq!(join_cwd("src", r"\\server\share"), r"\\server\share");
        assert_eq!(join_cwd("src", "lib.rs"), "src/lib.rs");
    }
}
