// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Stdio transport bootstrap and server cleanup.

use super::{Server, validation::validate_line_size};
use std::io::{BufRead, BufWriter};
use std::time::Duration;

/// Run the stdio protocol until EOF or `agent.shutdown`.
pub fn serve_stdio(allow_test_provider: bool) -> Result<(), String> {
    let stdin = std::io::stdin();
    let stdout = BufWriter::new(std::io::stdout());
    let mut server = Server::new(stdout, allow_test_provider);
    for line in stdin.lock().lines() {
        let line = line.map_err(|error| error.to_string())?;
        if line.trim().is_empty() {
            continue;
        }
        let value: serde_json::Value =
            serde_json::from_str(&line).map_err(|error| format!("invalid json: {error}"))?;
        validate_line_size(&value)?;
        if server.handle_line(value)? {
            break;
        }
    }
    if let Err(error) = server.cleanup(Duration::from_secs(5)) {
        eprintln!("SDK shutdown incomplete: {error}");
    }
    Ok(())
}
