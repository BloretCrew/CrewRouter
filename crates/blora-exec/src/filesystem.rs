// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Policy-bound local and remote workspace file operations.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use blora_types::{BloraError, Result};

use crate::{Isolation, LocalBackend, isolation, media, relative_slashes};

const MAX_FILE_BYTES: usize = 1_000_000;
const MAX_MEDIA_BYTES: usize = 20 * 1024 * 1024;

impl LocalBackend {
    pub fn read_file(&self, path: &str) -> Result<String> {
        self.policy.require(
            self.policy.file_read_path(path),
            &format!("read_file {path}"),
        )?;
        let path = self.policy.resolve(path)?;
        if self.isolation == Isolation::Remote {
            return self.remote_capture(&format!("cat {}", path.display()));
        }
        let bytes = std::fs::read(&path).map_err(BloraError::exec)?;
        if bytes.len() > MAX_FILE_BYTES {
            return Err(BloraError::Exec(format!(
                "file exceeds {MAX_FILE_BYTES} bytes: {}",
                path.display()
            )));
        }
        let label = relative_slashes(&path, self.policy.workspace());
        match String::from_utf8(bytes) {
            Ok(text) => Ok(text),
            Err(err) => Ok(media::describe_bytes(&label, &err.into_bytes())),
        }
    }

    /// Read bytes for media tools. Images may be larger than text files.
    pub fn read_media_bytes(&self, path: &str) -> Result<Vec<u8>> {
        self.policy.require(
            self.policy.file_read_path(path),
            &format!("read_media {path}"),
        )?;
        let path = self.policy.resolve(path)?;
        if self.isolation == Isolation::Remote {
            return Err(BloraError::Exec(
                "remote isolation cannot read media inline".to_owned(),
            ));
        }
        let bytes = std::fs::read(&path).map_err(BloraError::exec)?;
        if bytes.len() > MAX_MEDIA_BYTES {
            return Err(BloraError::Exec(format!(
                "media exceeds {MAX_MEDIA_BYTES} bytes: {}",
                path.display()
            )));
        }
        Ok(bytes)
    }

    pub fn write_file(&self, path: &str, contents: &str) -> Result<()> {
        self.policy.require(
            self.policy.file_write_path(path),
            &format!("write_file {path}"),
        )?;
        let path = self.resolve_for_write(path)?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(BloraError::exec)?;
        }
        if self.isolation == Isolation::Remote {
            return self.remote_write(&path, contents);
        }
        std::fs::write(&path, contents).map_err(BloraError::exec)
    }

    pub fn list_dir(&self, path: &str) -> Result<String> {
        self.policy.require(self.policy.file_read(), "list_dir")?;
        let path = self.policy.resolve(path)?;
        if self.isolation == Isolation::Remote {
            return self.remote_capture(&format!("ls -1a {}", path.display()));
        }
        let mut names = Vec::new();
        let entries = std::fs::read_dir(&path).map_err(BloraError::exec)?;
        for entry in entries {
            let entry = entry.map_err(BloraError::exec)?;
            let file_type = entry.file_type().map_err(BloraError::exec)?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if file_type.is_dir() {
                names.push(format!("{name}/"));
            } else {
                names.push(name);
            }
        }
        names.sort();
        Ok(names.join("\n"))
    }

    /// Replace `old` with `new` in `path`. Without `replace_all` the match must be
    /// unique so an ambiguous edit cannot land in the wrong place. Returns the
    /// number of replacements made.
    pub fn apply_patch(
        &self,
        path: &str,
        old: &str,
        new: &str,
        replace_all: bool,
    ) -> Result<usize> {
        if old.is_empty() {
            return Err(BloraError::Exec("old_string must not be empty".to_owned()));
        }
        if old == new {
            return Err(BloraError::Exec(
                "old_string and new_string are identical".to_owned(),
            ));
        }
        let contents = self.read_file(path)?;
        let count = contents.matches(old).count();
        if count == 0 {
            return Err(BloraError::Exec(format!(
                "patch target not found in {path}; re-read the file and copy the exact text"
            )));
        }
        if count > 1 && !replace_all {
            return Err(BloraError::Exec(format!(
                "old_string matches {count} places in {path}; add surrounding lines to make it unique or set replace_all"
            )));
        }
        let updated = if replace_all {
            contents.replace(old, new)
        } else {
            contents.replacen(old, new, 1)
        };
        self.write_file(path, &updated)?;
        Ok(if replace_all { count } else { 1 })
    }

    fn remote_capture(&self, command: &str) -> Result<String> {
        let output = isolation::remote_command(self.policy.workspace(), command)?
            .output()
            .map_err(BloraError::exec)?;
        let mut out = String::from_utf8_lossy(&output.stdout).into_owned();
        if !output.stderr.is_empty() {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(&String::from_utf8_lossy(&output.stderr));
        }
        if !output.status.success() && out.is_empty() {
            return Err(BloraError::Exec(format!(
                "remote command failed: {command}"
            )));
        }
        Ok(out)
    }

    fn remote_write(&self, path: &Path, contents: &str) -> Result<()> {
        let mut child = isolation::remote_command(
            self.policy.workspace(),
            &format!("cat > {}", path.display()),
        )?
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(BloraError::exec)?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(contents.as_bytes())
                .map_err(BloraError::exec)?;
        }
        let status = child.wait().map_err(BloraError::exec)?;
        if status.success() {
            Ok(())
        } else {
            Err(BloraError::Exec(format!(
                "remote write failed: {}",
                path.display()
            )))
        }
    }

    pub(crate) fn resolve_for_write(&self, path: &str) -> Result<PathBuf> {
        self.policy.resolve(path)
    }
}
