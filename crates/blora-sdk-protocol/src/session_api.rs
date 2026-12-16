// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session lifecycle and canonical event-history RPC operations.

use super::*;
use blora_sdk::{Mode, PermissionMode};

impl Server {
    pub(super) fn next_sequence(&self, session: &SessionId) -> u64 {
        self.agent
            .as_ref()
            .and_then(|agent| agent.runtime().last_sequence(session).ok())
            .unwrap_or(0)
    }

    pub(super) fn session_archive(&mut self, params: Value) -> std::result::Result<Value, Value> {
        let session = self.session_from(&params)?;
        session.archive().map_err(sdk_error)?;
        Ok(json!({"archived":true}))
    }

    pub(super) fn session_create(&mut self, params: Value) -> std::result::Result<Value, Value> {
        let agent = self.agent()?;
        let mut spec = blora_sdk::SessionSpec {
            title: params
                .get("title")
                .and_then(Value::as_str)
                .map(str::to_owned),
            ..Default::default()
        };
        if let Some(mode) = params.get("mode").and_then(Value::as_str) {
            spec.mode = Some(Mode::parse(mode).map_err(|error| sdk_error(error.into()))?);
        }
        if let Some(permission) = params.get("permission").and_then(Value::as_str) {
            spec.permission = Some(
                PermissionMode::parse(permission)
                    .ok_or_else(|| rpc_error(-32001, "invalid_config", "invalid permission"))?,
            );
        }
        if let Some(workspace) = params.get("workspace").and_then(Value::as_str) {
            spec.workspace = Some(workspace.into());
        }
        let session = agent.create_session_with(spec).map_err(sdk_error)?;
        Ok(
            json!({"sessionId":session.id().to_string(),"sequence":agent.runtime().last_sequence(session.id()).unwrap_or(0)}),
        )
    }

    pub(super) fn session_resume(&mut self, params: Value) -> std::result::Result<Value, Value> {
        let id = session_id(&params)?;
        let session = self.agent()?.resume_session(&id).map_err(sdk_error)?;
        Ok(json!({"sessionId":session.id().to_string()}))
    }

    pub(super) fn session_fork(&mut self, params: Value) -> std::result::Result<Value, Value> {
        let id = session_id(&params)?;
        let session = self.agent()?.fork_session(&id).map_err(sdk_error)?;
        Ok(json!({"sessionId":session.id().to_string()}))
    }

    pub(super) fn session_list(&mut self) -> std::result::Result<Value, Value> {
        let sessions = self
            .agent()?
            .list_sessions()
            .map_err(sdk_error)?
            .into_iter()
            .map(|session| {
                json!({"sessionId":session.id.to_string(),"title":session.title,"workspace":session.workspace_path,"mode":session.mode.as_str(),"status":session.status.as_str(),"updatedAt":session.updated_at.to_rfc3339(),"lastSequence":session.last_sequence})
            })
            .collect::<Vec<_>>();
        Ok(json!({"sessions":sessions}))
    }

    pub(super) fn session_project(&mut self, params: Value) -> std::result::Result<Value, Value> {
        let session = self.session_from(&params)?;
        serde_json::to_value(session.projection().map_err(sdk_error)?)
            .map_err(|error| rpc_error(-32012, "storage_error", &error.to_string()))
    }

    pub(super) fn session_events(&mut self, params: Value) -> std::result::Result<Value, Value> {
        let id = session_id(&params)?;
        let after = params
            .get("afterSequence")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let session = self.agent()?.open_session(&id).map_err(sdk_error)?;
        let events = if let Some(limit) = params.get("limit").and_then(Value::as_u64) {
            session
                .event_page(after, limit.clamp(1, 500) as usize)
                .map_err(sdk_error)?
        } else {
            let mut stream = session.events_from(after);
            let mut events = Vec::new();
            while let Some(event) = stream.next_event().map_err(sdk_error)? {
                events.push(event);
            }
            events
        };
        let next = events.last().map_or(after, |event| event.sequence);
        Ok(json!({"events":events,"nextSequence":next}))
    }
}
