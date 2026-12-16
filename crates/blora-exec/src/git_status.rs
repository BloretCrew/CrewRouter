// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Parse machine-readable Git worktree status for the TUI header.

/// Counts the header indicator needs. Parsed from porcelain v2, which stays
/// machine-readable when Git's human status is localized.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct GitIndicator {
    pub branch: String,
    pub added: usize,
    pub removed: usize,
    pub ahead: usize,
    pub behind: usize,
    pub stashes: usize,
    pub clean: bool,
}

/// `status_v2` is `git status --porcelain=v2 --branch`. `numstat` is
/// `git diff --numstat HEAD`. `stashes` is `git stash list --format=%gd`.
#[must_use]
pub fn parse_git_indicator(status_v2: &str, numstat: &str, stashes: &str) -> GitIndicator {
    let mut branch = String::new();
    let mut ahead = 0usize;
    let mut behind = 0usize;
    let mut clean = true;
    for line in status_v2.lines() {
        if line.is_empty() {
            continue;
        }
        if let Some(name) = line.strip_prefix("# branch.head ") {
            branch = name.trim().to_owned();
            continue;
        }
        if let Some(counts) = line.strip_prefix("# branch.ab ") {
            let mut parts = counts.split_whitespace();
            if let (Some(add), Some(sub)) = (parts.next(), parts.next()) {
                ahead = add
                    .strip_prefix('+')
                    .and_then(|value| value.parse().ok())
                    .unwrap_or(0);
                behind = sub
                    .strip_prefix('-')
                    .and_then(|value| value.parse().ok())
                    .unwrap_or(0);
            }
            continue;
        }
        if !line.starts_with('#') {
            clean = false;
        }
    }
    let (added, removed) = numstat_totals(numstat);
    let stashes = stashes
        .lines()
        .filter(|line| line.starts_with("stash@{"))
        .count();
    GitIndicator {
        branch,
        added,
        removed,
        ahead,
        behind,
        stashes,
        clean,
    }
}

fn numstat_totals(numstat: &str) -> (usize, usize) {
    let mut added = 0usize;
    let mut removed = 0usize;
    for line in numstat.lines() {
        let mut columns = line.split('\t');
        let (Some(additions), Some(deletions), Some(_path)) =
            (columns.next(), columns.next(), columns.next())
        else {
            continue;
        };
        added += additions.parse::<usize>().unwrap_or(0);
        removed += deletions.parse::<usize>().unwrap_or(0);
    }
    (added, removed)
}

#[cfg(test)]
mod tests {
    use super::parse_git_indicator;

    #[test]
    fn parses_porcelain_branch_ab_without_localized_status_text() {
        let status = "\
# branch.oid abc
# branch.head main
# branch.upstream origin/main
# branch.ab +154 -0
1 .M N... 100644 100644 100644 a b src/lib.rs
";
        let numstat = "12\t3\tsrc/lib.rs\n-\t-\timage.png\n4\t0\tnew file.rs\n";
        let info = parse_git_indicator(status, numstat, "stash@{0}\nstash@{1}\n");
        assert_eq!(info.branch, "main");
        assert_eq!((info.ahead, info.behind), (154, 0));
        assert_eq!((info.added, info.removed), (16, 3));
        assert_eq!(info.stashes, 2);
        assert!(!info.clean);

        let clean = parse_git_indicator("# branch.head main\n# branch.ab +5 -2\n", "", "");
        assert!(clean.clean);
        assert_eq!((clean.ahead, clean.behind), (5, 2));
    }
}
