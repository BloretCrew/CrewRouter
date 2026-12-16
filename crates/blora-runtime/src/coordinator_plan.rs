// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

impl Runtime {
    pub(super) fn update_plan_tool(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        arguments: &Value,
    ) -> Result<String> {
        let steps: Vec<PlanStep> = arguments
            .get("steps")
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|error| BloraError::Other(format!("update_plan steps: {error}")))?
            .unwrap_or_default();
        let steps: Vec<PlanStep> = steps
            .into_iter()
            .filter(|step| !step.title.trim().is_empty())
            .take(40)
            .map(|step| PlanStep {
                title: step.title.trim().chars().take(200).collect(),
                status: match step.status.as_str() {
                    "done" | "completed" => "done".to_owned(),
                    "in_progress" | "active" => "in_progress".to_owned(),
                    _ => "pending".to_owned(),
                },
            })
            .collect();
        if steps.is_empty() {
            return Err(BloraError::Other(
                "update_plan needs at least one step".to_owned(),
            ));
        }
        let done = steps.iter().filter(|step| step.status == "done").count();
        let total = steps.len();
        let note = arguments
            .get("note")
            .and_then(Value::as_str)
            .map(|note| note.trim().chars().take(300).collect())
            .filter(|note: &String| !note.is_empty());
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::PlanUpdated(PlanUpdated { steps, note }),
        )?;
        Ok(format!("plan recorded ({done}/{total} done)"))
    }
}
