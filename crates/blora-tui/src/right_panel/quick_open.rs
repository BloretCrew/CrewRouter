// SPDX-License-Identifier: GPL-3.0-or-later
use blora_runtime::CancelToken;
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    thread,
};
// Lower scores rank first. Unicode characters are matched without byte slicing.
pub(super) fn score(path: &Path, query: &str) -> Option<usize> {
    let query = query.trim().to_lowercase();
    score_lowered(path, &query)
}

pub(super) fn score_lowered(path: &Path, query: &str) -> Option<usize> {
    if query.is_empty() {
        return Some(0);
    }
    let path = path.to_string_lossy().to_lowercase();
    let name = path.rsplit('/').next().unwrap_or(&path);
    if name == query {
        return Some(0);
    }
    if name.starts_with(query) {
        return Some(10 + name.chars().count() - query.chars().count());
    }
    if let Some(at) = name.find(query) {
        return Some(100 + at + name.chars().count());
    }
    if let Some(at) = path.find(query) {
        return Some(300 + at + path.chars().count());
    }
    let mut wanted = query.chars().peekable();
    let mut penalty = 1000usize;
    let mut last = None;
    let mut boundary = true;
    let mut path_chars = 0usize;
    for (index, ch) in path.chars().enumerate() {
        path_chars = index + 1;
        if wanted.peek() == Some(&ch) {
            wanted.next();
            penalty += if boundary { 0 } else { 12 };
            penalty += last.map_or(index, |previous| index - previous - 1);
            last = Some(index);
            if wanted.peek().is_none() {
                let remaining = path.chars().skip(index + 1).count();
                return Some(penalty + path_chars + remaining);
            }
        }
        boundary = matches!(ch, '/' | '_' | '-' | '.' | ' ');
    }
    let _ = path_chars;
    None
}
pub(super) struct SearchMatch {
    pub(super) path: PathBuf,
    pub(super) line: usize,
    pub(super) text: String,
}
#[derive(Default)]
pub(super) struct SearchReport {
    pub(super) matches: Vec<SearchMatch>,
    pub(super) searched: usize,
    pub(super) skipped: usize,
    pub(super) limited: bool,
    pub(super) error: Option<String>,
}
#[cfg(test)]
pub(super) fn search(
    root: &Path,
    query: &str,
    drafts: std::collections::HashMap<PathBuf, String>,
    cancel: &CancelToken,
) -> SearchReport {
    search_options(root, query, drafts, cancel, SearchOptions::default())
}
#[derive(Clone, Copy, Default)]
pub(super) struct SearchOptions {
    pub(super) ignore_case: bool,
    pub(super) whole_word: bool,
    pub(super) regex: bool,
}
pub(super) fn search_options(
    root: &Path,
    query: &str,
    drafts: std::collections::HashMap<PathBuf, String>,
    cancel: &CancelToken,
    options: SearchOptions,
) -> SearchReport {
    let mut report = SearchReport::default();
    if query.is_empty() {
        return report;
    }
    let escaped = if options.regex {
        query.to_owned()
    } else {
        regex::escape(query)
    };
    let pattern = if options.whole_word {
        format!(r"\b(?:{escaped})\b")
    } else {
        escaped
    };
    let matcher = match regex::RegexBuilder::new(&pattern)
        .case_insensitive(options.ignore_case)
        .build()
    {
        Ok(matcher) => matcher,
        Err(error) => {
            report.error = Some(error.to_string());
            return report;
        }
    };
    let (mut paths, incomplete) = scan_report(root, cancel);
    report.limited = incomplete;
    paths.extend(drafts.keys().cloned());
    paths.sort();
    paths.dedup();
    let canonical_root = root.canonicalize().unwrap_or_default();
    let mut results = Vec::new();
    let mut budget = 32 * 1024 * 1024usize;
    for path in paths {
        if cancel.is_cancelled() || results.len() >= 1000 {
            report.limited = true;
            break;
        }
        let text = if let Some(draft) = drafts.get(&path) {
            draft.clone()
        } else {
            let Ok(canonical) = path.canonicalize() else {
                report.skipped += 1;
                continue;
            };
            if !canonical.starts_with(&canonical_root) {
                report.skipped += 1;
                continue;
            }
            let Ok(file) = fs::File::open(&canonical) else {
                report.skipped += 1;
                continue;
            };
            let Ok(metadata) = file.metadata() else {
                report.skipped += 1;
                continue;
            };
            if !metadata.is_file() || metadata.len() > 65536 || metadata.len() as usize > budget {
                report.skipped += 1;
                if metadata.len() as usize > budget {
                    report.limited = true;
                }
                continue;
            }
            budget -= metadata.len() as usize;
            let mut bytes = Vec::new();
            if file.take(65537).read_to_end(&mut bytes).is_err()
                || bytes.len() > 65536
                || bytes.contains(&0)
            {
                report.skipped += 1;
                continue;
            }
            let Ok(text) = String::from_utf8(bytes) else {
                report.skipped += 1;
                continue;
            };
            text
        };
        report.searched += 1;
        for (line, text) in text.lines().enumerate() {
            if cancel.is_cancelled() || results.len() >= 1000 {
                report.limited = true;
                break;
            }
            if let Some(found) = matcher.find(text) {
                let at = found.start();
                let start = text[..at]
                    .char_indices()
                    .rev()
                    .nth(24)
                    .map_or(0, |(byte, _)| byte);
                let snippet: String = text[start..].chars().take(160).collect();
                results.push(SearchMatch {
                    path: path.clone(),
                    line: line + 1,
                    text: format!("{}{snippet}", if start > 0 { "…" } else { "" }),
                });
            }
        }
    }
    report.matches = results;
    report
}

// Never follow directory symlinks: avoids cycles and project-boundary escapes.
// Bound both enumeration and depth so opening the picker cannot scan forever.
pub(super) fn scan(root: &Path, cancel: &CancelToken) -> Vec<PathBuf> {
    scan_report(root, cancel).0
}
fn scan_report(root: &Path, cancel: &CancelToken) -> (Vec<PathBuf>, bool) {
    let Ok(root) = root.canonicalize() else {
        return (vec![], true);
    };
    let git_root = root.clone();
    let use_git = git_output(
        std::process::Command::new("git")
            .args(["rev-parse", "--is-inside-work-tree"])
            .current_dir(&root),
        cancel,
    )
    .is_some_and(|output| output.starts_with(b"true"));
    let mut pending = vec![(root, 0)];
    let mut paths = Vec::new();
    let mut visited = 0;
    let mut incomplete = false;
    while let Some((directory, depth)) = pending.pop() {
        if cancel.is_cancelled() || visited >= 50000 {
            incomplete = true;
            break;
        }
        let Ok(entries) = fs::read_dir(directory) else {
            incomplete = true;
            continue;
        };
        let remaining = 50000usize.saturating_sub(visited);
        let entries: Vec<_> = entries.flatten().take(remaining + 1).collect();
        let ignored = if use_git {
            match git_ignored(&git_root, &entries, cancel) {
                Some(ignored) => ignored,
                None => {
                    incomplete = true;
                    continue;
                }
            }
        } else {
            Default::default()
        };
        for entry in entries {
            visited += 1;
            if cancel.is_cancelled() || visited > 50000 {
                incomplete = true;
                break;
            }
            if ignored.contains(&entry.path()) {
                continue;
            }
            let Ok(kind) = entry.file_type() else {
                incomplete = true;
                continue;
            };
            if kind.is_file() {
                paths.push(entry.path());
            } else if kind.is_dir()
                && depth < 32
                && !matches!(
                    entry.file_name().to_str(),
                    Some(".git" | "node_modules" | "target")
                )
            {
                pending.push((entry.path(), depth + 1));
            } else if kind.is_dir() && depth >= 32 {
                incomplete = true;
            }
        }
    }
    paths.sort();
    (paths, incomplete)
}

// Let Git interpret nested rules, negation, and escaped paths. A file-backed
// input avoids pipe deadlocks when a directory has many ignored entries.
fn git_ignored(
    root: &Path,
    entries: &[fs::DirEntry],
    cancel: &CancelToken,
) -> Option<std::collections::HashSet<PathBuf>> {
    use std::io::{Seek, Write};
    let mut ignored = std::collections::HashSet::new();
    let Ok(mut input) = tempfile::tempfile() else {
        return None;
    };
    for entry in entries {
        let path = entry.path();
        let relative = path.strip_prefix(root).unwrap_or(&path);
        if input
            .write_all(relative.as_os_str().as_encoded_bytes())
            .is_err()
            || input.write_all(&[0]).is_err()
        {
            return None;
        }
    }
    if input.rewind().is_err() {
        return None;
    }
    let Some(output) = git_output(
        std::process::Command::new("git")
            .args(["check-ignore", "--no-index", "-z", "--stdin"])
            .current_dir(root)
            .stdin(input),
        cancel,
    ) else {
        return None;
    };
    let names: std::collections::HashSet<_> = output
        .split(|byte| *byte == 0)
        .filter(|path| !path.is_empty())
        .collect();
    for entry in entries {
        if entry
            .path()
            .strip_prefix(root)
            .is_ok_and(|relative| names.contains(relative.as_os_str().as_encoded_bytes()))
        {
            ignored.insert(entry.path());
        }
    }
    Some(ignored)
}

fn git_output(command: &mut std::process::Command, cancel: &CancelToken) -> Option<Vec<u8>> {
    use std::io::Seek;
    if cancel.is_cancelled() {
        return None;
    }
    let mut output = tempfile::tempfile().ok()?;
    let mut child = command
        .stdout(output.try_clone().ok()?)
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !matches!(status.code(), Some(0 | 1)) {
                    return None;
                }
                output.rewind().ok()?;
                let mut bytes = Vec::new();
                output.take(16 * 1024 * 1024).read_to_end(&mut bytes).ok()?;
                return Some(bytes);
            }
            Ok(None) if !cancel.is_cancelled() && std::time::Instant::now() < deadline => {
                thread::sleep(std::time::Duration::from_millis(5));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::sync::mpsc;
    #[test]
    fn regex_search_reports_invalid_patterns_and_matches_each_line() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("text"), "alpha12\nALPHA34\nalphaX\n中文42").unwrap();
        let options = SearchOptions {
            regex: true,
            ignore_case: true,
            whole_word: false,
        };
        let report = search_options(
            root.path(),
            r"^alpha[0-9]+$",
            Default::default(),
            &CancelToken::new(),
            options,
        );
        assert!(report.error.is_none());
        assert_eq!(report.matches.len(), 2);
        let invalid = search_options(
            root.path(),
            "[",
            Default::default(),
            &CancelToken::new(),
            options,
        );
        assert!(invalid.error.is_some());
        assert_eq!(invalid.searched, 0);
        assert!(!invalid.limited);
        let unicode = search_options(
            root.path(),
            r"中文\d+",
            Default::default(),
            &CancelToken::new(),
            options,
        );
        assert_eq!(unicode.matches[0].line, 4);
    }
    #[test]
    fn search_options_match_unicode_words_and_literal_punctuation() {
        let root = tempfile::tempdir().unwrap();
        fs::write(
            root.path().join("text"),
            "Needle\nneedless\nneedle_case\n(needle)\nÄPFEL\n中文词\n中文\na.b\naxb",
        )
        .unwrap();
        let run = |query, ignore_case, whole_word| {
            search_options(
                root.path(),
                query,
                Default::default(),
                &CancelToken::new(),
                SearchOptions {
                    ignore_case,
                    whole_word,
                    ..Default::default()
                },
            )
        };
        let report = run("needle", true, true);
        assert_eq!(
            report
                .matches
                .iter()
                .map(|result| result.line)
                .collect::<Vec<_>>(),
            vec![1, 4]
        );
        assert_eq!(run("needle", false, false).matches.len(), 3);
        assert_eq!(run("äpfel", true, true).matches[0].line, 5);
        assert_eq!(run("中文", false, true).matches[0].line, 7);
        assert_eq!(run("a.b", false, false).matches.len(), 1);
    }
    #[test]
    #[cfg(unix)]
    fn cancelled_git_check_reaps_the_running_process() {
        let cancel = CancelToken::new();
        let worker_cancel = cancel.clone();
        let (tx, rx) = mpsc::channel();
        let started = std::time::Instant::now();
        let handle = thread::spawn(move || {
            let mut command = std::process::Command::new("sleep");
            command.arg("30");
            tx.send(()).unwrap();
            git_output(&mut command, &worker_cancel)
        });
        rx.recv().unwrap();
        thread::sleep(std::time::Duration::from_millis(30));
        cancel.cancel();
        assert!(handle.join().unwrap().is_none());
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
    }
    #[test]
    fn git_rules_prune_directories_and_respect_nested_negation() {
        let root = tempfile::tempdir().unwrap();
        assert!(
            std::process::Command::new("git")
                .args(["init", "-q"])
                .current_dir(root.path())
                .status()
                .unwrap()
                .success()
        );
        fs::create_dir(root.path().join("generated")).unwrap();
        fs::create_dir(root.path().join("src")).unwrap();
        fs::write(
            root.path().join(".gitignore"),
            "generated/\n*.log\n!keep.log\n",
        )
        .unwrap();
        fs::write(
            root.path().join("src/.gitignore"),
            "secret*\n!secret-keep\n",
        )
        .unwrap();
        for name in [
            "generated/output",
            "error.log",
            "keep.log",
            "src/secret-key",
            "src/secret-keep",
            "src/main.rs",
        ] {
            fs::write(root.path().join(name), "needle").unwrap();
        }
        let paths = scan(root.path(), &CancelToken::new());
        for excluded in ["generated/output", "error.log", "src/secret-key"] {
            assert!(!paths.contains(&root.path().join(excluded)), "{excluded}");
        }
        for included in ["keep.log", "src/secret-keep", "src/main.rs"] {
            assert!(paths.contains(&root.path().join(included)), "{included}");
        }
        let report = search(
            root.path(),
            "needle",
            Default::default(),
            &CancelToken::new(),
        );
        assert_eq!(report.matches.len(), 3);
        // Explicitly opened drafts remain searchable, even when ignored on disk.
        let drafts = [(root.path().join("error.log"), "needle draft".into())].into();
        let report = search(root.path(), "needle", drafts, &CancelToken::new());
        assert_eq!(report.matches.len(), 4);
    }
    #[test]
    fn report_marks_result_limit_and_keeps_long_line_match_in_snippet() {
        let root = tempfile::tempdir().unwrap();
        fs::write(
            root.path().join("long"),
            format!("{}needle", "中文".repeat(200)),
        )
        .unwrap();
        let report = search(
            root.path(),
            "needle",
            Default::default(),
            &CancelToken::new(),
        );
        assert_eq!(report.searched, 1);
        assert!(report.matches[0].text.starts_with('…'));
        assert!(report.matches[0].text.contains("needle"));
        fs::write(root.path().join("many"), "needle\n".repeat(1002)).unwrap();
        let report = search(
            root.path(),
            "needle",
            Default::default(),
            &CancelToken::new(),
        );
        assert_eq!(report.matches.len(), 1000);
        assert!(report.limited);
    }
    #[test]
    fn quick_open_ranks_names_and_accepts_unicode_subsequences() {
        assert!(
            score(Path::new("src/editor.rs"), "editor.rs").unwrap()
                < score(Path::new("src/editor.rs.bak"), "editor.rs").unwrap()
        );
        assert!(
            score(Path::new("src/editor.rs"), "edi").unwrap()
                < score(Path::new("src/old_editor.rs"), "edi").unwrap()
        );
        assert!(score(Path::new("right_panel/files.rs"), "rpf").is_some());
        assert!(score(Path::new("src/中文/编辑器.rs"), "中编器").is_some());
        assert!(score(Path::new("src/Editor.rs"), "EDITOR").is_some());
        assert!(score(Path::new("src/editor.rs"), "zzzz").is_none());
    }
    #[test]
    fn search_uses_drafts_and_returns_utf8_lines_without_binary_files() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("code.rs");
        fs::write(&path, "disk only").unwrap();
        fs::write(root.path().join("binary"), b"query\0").unwrap();
        let drafts = [(path.clone(), "first\n中文 query\nquery again".to_owned())]
            .into_iter()
            .collect();
        let report = search(root.path(), "query", drafts, &CancelToken::new());
        assert_eq!(report.searched, 1);
        assert_eq!(report.skipped, 1);
        let results = report.matches;
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].path, path);
        assert_eq!(results[0].line, 2);
        assert_eq!(results[0].text, "中文 query");
        assert_eq!(results[1].line, 3);
        assert!(
            search(root.path(), "", Default::default(), &CancelToken::new())
                .matches
                .is_empty()
        );
    }
    #[test]
    fn index_nested_unicode_files_without_symlink_cycles_or_build_output() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("src/中文")).unwrap();
        fs::create_dir(root.path().join("target")).unwrap();
        let path = root.path().join("src/中文/example.rs");
        fs::write(&path, "test").unwrap();
        fs::write(root.path().join("target/ignored"), "test").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.path(), root.path().join("cycle")).unwrap();
        assert_eq!(scan(root.path(), &CancelToken::new()), vec![path]);
        let cancel = CancelToken::new();
        cancel.cancel();
        assert!(scan(root.path(), &cancel).is_empty());
    }
}
