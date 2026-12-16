// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! `present_ui`: the agent publishes a generated interface.
//!
//! The document is validated here, before any client sees it. A rejected
//! request returns an error the model can act on, and publishes nothing.

use super::*;

impl Runtime {
    pub(super) fn present_ui_tool(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        call_id: &str,
        arguments: &Value,
    ) -> Result<String> {
        if !self.config.features.intelligent_ui {
            return Err(BloraError::Policy(
                "generated interfaces are disabled for this agent".to_owned(),
            ));
        }
        let component = arguments
            .get("component")
            .ok_or_else(|| BloraError::Other("present_ui needs a component".to_owned()))?;
        let request: UiRequest = serde_json::from_value(component.clone()).map_err(|error| {
            BloraError::Other(format!("present_ui could not read the component: {error}"))
        })?;
        let ui_id = format!("ui_{}", ui_call_key(call_id));
        let document = request
            .validate(&ui_id)
            .map_err(|error| BloraError::Other(error.message))?;
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::UiPresented(UiPresented {
                document,
                call_id: Some(call_id.to_owned()),
            }),
        )?;
        Ok("interface presented to the user".to_owned())
    }
}

/// A stable, collision-resistant key derived from the tool call id.
fn ui_call_key(call_id: &str) -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    let safe: String = call_id
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .take(24)
        .collect();
    format!("{safe}_{nanos:x}")
}
