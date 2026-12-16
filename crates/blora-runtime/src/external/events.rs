// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::collections::HashSet;
use std::path::Path;

use blora_events::{AssistantMessageCompleted, ExternalSessionBound, KnownPayload};
use blora_types::{HarnessKind, Result, RunId, SessionId, TurnId};

use crate::Runtime;

pub(crate) fn collect_warning(
    seen: &mut HashSet<String>,
    warnings: &mut Vec<String>,
    message: String,
) {
    if seen.insert(message.clone()) {
        warnings.push(message);
    }
}

impl Runtime {
    pub(super) fn emit_external_warning(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        harness: HarnessKind,
        message: &str,
    ) -> Result<()> {
        let payload = KnownPayload::AssistantMessageCompleted(AssistantMessageCompleted {
            text: format!("[{} 状态提示] {message}", harness.display_name()),
            ..Default::default()
        });
        let mut event = blora_events::NewEvent::new(session_id.clone(), payload)
            .with_run(run_id.clone())
            .with_turn(turn_id.clone());
        event.actor = blora_types::Actor::System;
        event
            .metadata
            .insert("external_warning".into(), serde_json::Value::Bool(true));
        let stored = self.store.append(event)?;
        self.notify(&stored);
        Ok(())
    }

    pub(super) fn emit_external_tool(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        call_id: &str,
        payload: KnownPayload,
    ) -> Result<()> {
        let mut event = blora_events::NewEvent::new(session_id.clone(), payload)
            .with_run(run_id.clone())
            .with_turn(turn_id.clone());
        event.metadata.insert(
            "external_call_id".into(),
            serde_json::Value::String(call_id.to_owned()),
        );
        let stored = self.store.append(event)?;
        self.notify(&stored);
        Ok(())
    }

    pub(super) fn invalidate_external(
        &self,
        session_id: &SessionId,
        harness: HarnessKind,
        cwd: &Path,
    ) -> Result<()> {
        self.emit(
            session_id,
            None,
            None,
            KnownPayload::ExternalSessionBound(ExternalSessionBound {
                harness,
                external_session_id: String::new(),
                cwd: cwd.to_string_lossy().into_owned(),
                synced_sequence: 0,
            }),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::collect_warning;
    use std::collections::HashSet;

    #[test]
    fn warning_collection_keeps_first_occurrence_only() {
        let mut seen = HashSet::new();
        let mut warnings = Vec::new();

        collect_warning(&mut seen, &mut warnings, "permission denied".into());
        collect_warning(&mut seen, &mut warnings, "permission denied".into());
        collect_warning(&mut seen, &mut warnings, "another warning".into());

        assert_eq!(warnings, ["permission denied", "another warning"]);
    }
}
