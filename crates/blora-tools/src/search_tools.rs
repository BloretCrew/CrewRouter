// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_exec::{GrepOptions, LocalBackend, OutputMode};
use blora_types::Result;
use serde_json::Value;

use crate::arguments::{optional_bool, optional_str, required_str};

pub(super) fn execute(backend: &LocalBackend, name: &str, arguments: &Value) -> Result<String> {
    match name {
        "search" => backend.search_with(
            required_str(arguments, "pattern")?,
            optional_str(arguments, "path"),
            optional_str(arguments, "include"),
            arguments
                .get("max_results")
                .and_then(Value::as_u64)
                .map_or(80, |count| count as usize),
        ),
        "grep" => {
            let output_mode = match optional_str(arguments, "output_mode").unwrap_or("content") {
                "files_with_matches" => OutputMode::FilesWithMatches,
                "count" => OutputMode::Count,
                _ => OutputMode::Content,
            };
            backend.grep(&GrepOptions {
                pattern: required_str(arguments, "pattern")?.to_owned(),
                path: optional_str(arguments, "path").unwrap_or(".").to_owned(),
                include: optional_str(arguments, "include").map(str::to_owned),
                exclude: optional_str(arguments, "exclude").map(str::to_owned),
                case_sensitive: arguments.get("case_sensitive").and_then(Value::as_bool),
                smart_case: arguments
                    .get("smart_case")
                    .and_then(Value::as_bool)
                    .unwrap_or(true),
                fixed_strings: optional_bool(arguments, "fixed_strings"),
                multiline: optional_bool(arguments, "multiline"),
                context: arguments
                    .get("context")
                    .and_then(Value::as_u64)
                    .map(|value| value as usize),
                before: arguments
                    .get("before")
                    .and_then(Value::as_u64)
                    .map(|value| value as usize),
                after: arguments
                    .get("after")
                    .and_then(Value::as_u64)
                    .map(|value| value as usize),
                output_mode,
                file_type: optional_str(arguments, "type").map(str::to_owned),
                max_results: arguments
                    .get("max_results")
                    .and_then(Value::as_u64)
                    .map_or(200, |value| value as usize),
                hidden: optional_bool(arguments, "hidden"),
                no_ignore: optional_bool(arguments, "no_ignore"),
            })
        }
        "glob" => backend.glob(
            required_str(arguments, "pattern")?,
            optional_str(arguments, "path"),
        ),
        _ => unreachable!("unsupported search tool: {name}"),
    }
}
