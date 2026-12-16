// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Decoder for NUL-delimited Git porcelain status output.

use super::*;

pub(super) fn changed_files(path: &FsPath) -> Result<Vec<Value>, ApiError> {
    let output = blora_runtime::command("git")
        .args([
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--",
            ".",
        ])
        .current_dir(path)
        .env("LC_ALL", "C")
        .output()
        .map_err(|_| ApiError("Git status failed".to_owned()))?;
    if !output.status.success() {
        return Err(ApiError(
            String::from_utf8_lossy(&output.stderr).into_owned(),
        ));
    }
    let files = parse(&output.stdout)?;
    let output = blora_runtime::command("git")
        .args(["rev-parse", "--show-prefix"])
        .current_dir(path)
        .output()
        .map_err(|_| ApiError("Git prefix failed".to_owned()))?;
    if !output.status.success() {
        return Err(ApiError("Git prefix failed".to_owned()));
    }
    let prefix = std::str::from_utf8(&output.stdout)
        .map_err(|_| ApiError("Git prefix is not UTF-8".to_owned()))?
        .strip_suffix('\n')
        .ok_or_else(|| ApiError("invalid Git prefix".to_owned()))?;
    files
        .into_iter()
        .filter(|file| {
            // Git reports an untracked directory that contains another
            // repository (an embedded repository or worktree) as one entry
            // with a trailing slash. It is not a file that can be diffed or
            // committed, so it does not belong in the changed-file list.
            !file["path"]
                .as_str()
                .is_some_and(|path| path.ends_with('/'))
        })
        .map(|mut file| {
            for key in ["path", "old_path"] {
                if let Some(value) = file[key].as_str() {
                    file[key] = json!(value.strip_prefix(prefix).ok_or_else(ApiError::forbidden)?);
                }
            }
            Ok(file)
        })
        .collect()
}

pub(super) fn parse(raw: &[u8]) -> Result<Vec<Value>, ApiError> {
    let mut records = raw
        .split(|byte| *byte == 0)
        .filter(|record| !record.is_empty());
    let mut files = Vec::new();
    while let Some(record) = records.next() {
        if record.len() < 4 || record[2] != b' ' {
            return Err(ApiError("invalid Git status".to_owned()));
        }
        let text = |bytes: &[u8]| {
            std::str::from_utf8(bytes)
                .map(str::to_owned)
                .map_err(|_| ApiError("Git file name is not UTF-8".to_owned()))
        };
        let status = text(&record[..2])?;
        let path = text(&record[3..])?;
        let renamed = record[..2].iter().any(|byte| matches!(byte, b'R' | b'C'));
        let old_path = if renamed {
            Some(text(
                records
                    .next()
                    .ok_or_else(|| ApiError("invalid Git rename".to_owned()))?,
            )?)
        } else {
            None
        };
        files.push(json!({"path": path, "old_path": old_path, "status": status}));
    }
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::parse;
    use serde_json::json;

    #[test]
    fn preserves_unicode_rename_and_special_names() {
        let raw = "R  新 文件.txt\0旧 文件.txt\0?? quote\"\nfile.txt\0 M src/a.rs\0";
        let files = match parse(raw.as_bytes()) {
            Ok(files) => files,
            Err(_) => panic!("valid porcelain status should parse"),
        };
        assert_eq!(files.len(), 3);
        assert_eq!(
            files[0],
            json!({"path":"新 文件.txt", "old_path":"旧 文件.txt", "status":"R "})
        );
        assert_eq!(files[1]["path"], "quote\"\nfile.txt");
        assert!(files[2]["old_path"].is_null());
        assert!(parse(b"R  new\0").is_err());
        assert!(parse(b"?? \xff\0").is_err());
    }
}
