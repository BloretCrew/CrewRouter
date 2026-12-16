// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

impl Runtime {
    pub(super) fn structured_output_tool(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        arguments: &Value,
        options: &RunOptions,
    ) -> Result<String> {
        let schema = arguments
            .get("schema")
            .cloned()
            .or_else(|| options.output_schema.clone())
            .ok_or_else(|| BloraError::Other("structured_output needs a schema".to_owned()))?;
        let value = arguments
            .get("data")
            .cloned()
            .ok_or_else(|| BloraError::Other("structured_output needs data".to_owned()))?;
        validate_json(&schema, &value)?;
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::StructuredOutput(StructuredOutput { schema, value }),
        )?;
        Ok("structured output recorded".to_owned())
    }
}
