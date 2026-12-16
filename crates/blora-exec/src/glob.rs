// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Minimal glob matching for workspace file lookups.
//!
//! Supported: `*` (within a segment), `?`, and `**` (zero or more segments).
//! Patterns without a `/` match the file name anywhere in the tree, like
//! `find -name`; patterns with a `/` match the path relative to the search root.

/// True when `path` (forward-slash separated, relative) matches `pattern`.
#[must_use]
pub fn glob_match(pattern: &str, path: &str) -> bool {
    let pattern = pattern.trim().trim_start_matches("./");
    let path = path.trim_start_matches("./");
    if pattern.is_empty() {
        return false;
    }
    if !pattern.contains('/') {
        let name = path.rsplit('/').next().unwrap_or(path);
        return wildcard(pattern, name);
    }
    let pat: Vec<&str> = pattern.split('/').filter(|s| !s.is_empty()).collect();
    let segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    match_segments(&pat, &segs)
}

fn match_segments(pat: &[&str], path: &[&str]) -> bool {
    match pat.split_first() {
        None => path.is_empty(),
        Some((&"**", rest)) => (0..=path.len()).any(|skip| match_segments(rest, &path[skip..])),
        Some((first, rest)) => match path.split_first() {
            Some((seg, path_rest)) => wildcard(first, seg) && match_segments(rest, path_rest),
            None => false,
        },
    }
}

/// `*` and `?` wildcard match on a single path segment.
fn wildcard(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    // Classic iterative matcher with backtracking to the last `*`.
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star: Option<(usize, usize)> = None;
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some((pi, ti));
            pi += 1;
        } else if let Some((sp, st)) = star {
            pi = sp + 1;
            ti = st + 1;
            star = Some((sp, st + 1));
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

use blora_types::{BloraError, Result};
use walkdir::WalkDir;

use crate::{LocalBackend, MAX_GLOB_MATCHES, relative_slashes};

impl LocalBackend {
    /// Files under `path` whose relative path matches `pattern`, newest first.
    pub fn glob(&self, pattern: &str, path: Option<&str>) -> Result<String> {
        self.policy().require(self.policy().search(), "glob")?;
        let root = self.policy().resolve(path.unwrap_or("."))?;
        let pattern = pattern.trim();
        if pattern.is_empty() {
            return Err(BloraError::Exec(
                "glob pattern must not be empty".to_owned(),
            ));
        }
        let mut found: Vec<(std::time::SystemTime, String)> = Vec::new();
        for entry in WalkDir::new(&root)
            .into_iter()
            .filter_map(std::result::Result::ok)
        {
            if !entry.file_type().is_file() || crate::should_skip(entry.path()) {
                continue;
            }
            let rel_to_root = relative_slashes(entry.path(), &root);
            if !glob_match(pattern, &rel_to_root) {
                continue;
            }
            let modified = entry
                .metadata()
                .ok()
                .and_then(|metadata| metadata.modified().ok())
                .unwrap_or(std::time::UNIX_EPOCH);
            found.push((
                modified,
                relative_slashes(entry.path(), self.policy().workspace()),
            ));
        }
        if found.is_empty() {
            return Ok("no matches".to_owned());
        }
        found.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(&right.1)));
        let total = found.len();
        let mut lines = found
            .into_iter()
            .take(MAX_GLOB_MATCHES)
            .map(|(_, path)| path)
            .collect::<Vec<_>>();
        if total > MAX_GLOB_MATCHES {
            lines.push(format!(
                "… {} more; narrow the pattern or path …",
                total - MAX_GLOB_MATCHES
            ));
        }
        Ok(lines.join("\n"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bare_patterns_match_file_names_anywhere() {
        assert!(glob_match("*.rs", "src/lib.rs"));
        assert!(glob_match("*.rs", "lib.rs"));
        assert!(!glob_match("*.rs", "src/lib.ts"));
        assert!(glob_match("Cargo.*", "crates/a/Cargo.toml"));
        assert!(glob_match("l?b.rs", "x/lib.rs"));
    }

    #[test]
    fn slashed_patterns_match_relative_paths() {
        assert!(glob_match("src/*.rs", "src/lib.rs"));
        assert!(!glob_match("src/*.rs", "src/a/lib.rs"));
        assert!(glob_match("src/**/*.rs", "src/a/b/lib.rs"));
        assert!(glob_match("src/**/*.rs", "src/lib.rs"));
        assert!(glob_match("**/*.md", "README.md"));
        assert!(glob_match("**/docs/*.md", "a/docs/x.md"));
        assert!(!glob_match("**/docs/*.md", "a/doc/x.md"));
        assert!(glob_match("crates/*/src/**", "crates/x/src/a/b.rs"));
        assert!(!glob_match("", "a"));
    }

    #[test]
    fn wildcard_backtracks() {
        assert!(wildcard("a*b*c", "axxbyyc"));
        assert!(!wildcard("a*b*c", "axxbyy"));
        assert!(wildcard("*", ""));
        assert!(wildcard("**", "anything"));
        assert!(!wildcard("a?", "a"));
    }

    #[test]
    fn backend_globs_within_resolved_root_and_skips_generated_directories() {
        let workspace = tempfile::tempdir().unwrap();
        let backend = LocalBackend::new(blora_policy::Policy::new(workspace.path(), true).unwrap());
        backend.write_file("src/lib.rs", "library").unwrap();
        backend.write_file("src/deep/more.rs", "nested").unwrap();
        backend.write_file("target/skip.rs", "generated").unwrap();
        backend.write_file("notes/readme.md", "notes").unwrap();

        let recursive = backend.glob("**/*.rs", None).unwrap();
        assert!(recursive.contains("src/lib.rs"));
        assert!(recursive.contains("src/deep/more.rs"));
        assert!(!recursive.contains("target/skip.rs"));
        assert!(!recursive.contains("notes/readme.md"));
        assert_eq!(backend.glob("src/*.rs", None).unwrap(), "src/lib.rs");
        assert_eq!(backend.glob("*.py", None).unwrap(), "no matches");
        assert!(backend.glob("", None).is_err());
        assert!(backend.glob("*.rs", Some("../")).is_err());
    }
}
