// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Shared execution backend contract and the local implementation.

use crate::LocalBackend;
use blora_types::Result;

/// Local filesystem/process backend. Future sandbox/container backends
/// should implement the same method set.
pub trait ExecutionBackend {
    fn read_file(&self, path: &str) -> Result<String>;
    fn write_file(&self, path: &str, contents: &str) -> Result<()>;
    fn list_dir(&self, path: &str) -> Result<String>;
    fn search(&self, pattern: &str, path: Option<&str>) -> Result<String>;
    fn shell(&self, command: &str) -> Result<String>;
}

impl ExecutionBackend for LocalBackend {
    fn read_file(&self, path: &str) -> Result<String> {
        LocalBackend::read_file(self, path)
    }

    fn write_file(&self, path: &str, contents: &str) -> Result<()> {
        LocalBackend::write_file(self, path, contents)
    }

    fn list_dir(&self, path: &str) -> Result<String> {
        LocalBackend::list_dir(self, path)
    }

    fn search(&self, pattern: &str, path: Option<&str>) -> Result<String> {
        LocalBackend::search(self, pattern, path)
    }

    fn shell(&self, command: &str) -> Result<String> {
        LocalBackend::shell(self, command)
    }
}
