// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Workspace document extraction tools.

use crate::{arguments::required_str, text_output};
use blora_exec::LocalBackend;
use blora_types::Result;
use serde_json::Value;

pub(super) fn read_document(backend: &LocalBackend, arguments: &Value) -> Result<String> {
    let path = required_str(arguments, "path")?;
    backend.policy().require(
        backend.policy().file_read_path(path),
        &format!("read_document {path}"),
    )?;
    let resolved = backend.policy().resolve(path)?;
    let text = blora_web::read_document(&resolved)?;
    Ok(text_output::page_lines(&text, arguments))
}
