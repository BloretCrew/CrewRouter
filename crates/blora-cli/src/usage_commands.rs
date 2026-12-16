// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use crate::state_commands::open_store;
use crate::{Runtime, daemon};
use blora_types::SessionId;
use std::path::Path;

pub(super) fn summary(
    home: &Path,
    session: Option<&str>,
) -> Result<String, Box<dyn std::error::Error>> {
    let session_id = session.map(SessionId::parse).transpose()?;
    let (input, output, cached) = if daemon::read_discovery(home)?.is_some() {
        let client = blora_tui::daemon_client::DaemonClient::connect_discovered(home)?;
        let totals = client.usage(session_id.as_ref().map(SessionId::as_str))?;
        (
            totals.input_tokens,
            totals.output_tokens,
            totals.cached_tokens,
        )
    } else {
        let runtime = Runtime::new(open_store(Some(home))?);
        let totals = runtime.usage(session_id.as_ref())?;
        (
            totals.input_tokens,
            totals.output_tokens,
            totals.cached_tokens,
        )
    };
    Ok(format!("input={input} output={output} cached={cached}"))
}
