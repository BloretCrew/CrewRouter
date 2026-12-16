// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::path::Path;

pub(crate) const MAX_GLOB_MATCHES: usize = 200;

pub(crate) fn should_skip(path: &Path) -> bool {
    path.components().any(|component| {
        matches!(
            component.as_os_str().to_str(),
            Some("target" | ".git" | "node_modules" | ".blora")
        )
    })
}

pub(crate) fn relative_slashes(path: &Path, base: &Path) -> String {
    let relative_path = path.strip_prefix(base).unwrap_or(path);
    relative_path
        .components()
        .map(|component| component.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/")
}
