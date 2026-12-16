// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! CrewRouter connector RPC method dispatch and event subscription streaming.

use crate::{ApiError, AppState, process_api, session_runs, workbench};
use blora_runtime::{PermissionMode, RunOptions};
use blora_storage::CreateSession;
use blora_types::{ApprovalId, Mode, RunStatus, SessionId};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

pub(crate) const PROTOCOL_VERSION: &str = "1.0";
pub(crate) const MAX_PROMPT_BYTES: usize = 262_144;
pub(crate) const MAX_MODEL_BYTES: usize = 200;
pub(crate) const MAX_EVENT_BATCH: usize = 200;
pub(crate) const HEARTBEAT_MS: u64 = 15_000;
pub(crate) const REQUEST_TIMEOUT_MS: u64 = 30_000;

pub(crate) struct Subscription {
    pub session_id: String,
    pub run_id: Option<String>,
    pub cursor: i64,
    pub seen_approvals: HashSet<String>,
    pub seen_inputs: HashSet<String>,
    pub last_terminal_runs: HashSet<String>,
}

pub(crate) struct RpcContext {
    pub app: AppState,
    pub connector_id: String,
    pub connector_name: String,
    pub subscriptions: HashMap<String, Subscription>,
    next_sub_id: u64,
    #[cfg(unix)]
    pub(super) terminals: Option<super::terminal::Terminals>,
}

impl RpcContext {
    pub(crate) fn new(app: AppState, connector_id: String, connector_name: String) -> Self {
        Self {
            app,
            connector_id,
            connector_name,
            subscriptions: HashMap::new(),
            next_sub_id: 1,
            #[cfg(unix)]
            terminals: (std::env::var_os("BLORA_CONNECTOR_PTY").as_deref()
                == Some(std::ffi::OsStr::new("1")))
            .then(Default::default),
        }
    }

    pub(crate) fn hello_params(&self) -> Value {
        #[allow(unused_mut)]
        let mut hello = json!({
            "protocolVersion": PROTOCOL_VERSION,
            "connector": {
                "id": self.connector_id,
                "name": self.connector_name,
                "version": env!("CARGO_PKG_VERSION"),
            },
            "capabilities": [
                "sessions.read",
                "sessions.create",
                "runs.status",
                "events.history",
                "runs.cancel_by_request",
                "runs.model",
                "sessions.permission",
                "sessions.mode",
                "workspaces",
                "daemon.status",
                "recap.events",
                "runs.recap",
                "files.read", "files.write", "processes.read", "processes.kill",
            ],
            "limits": {
                "maxPromptBytes": MAX_PROMPT_BYTES,
                "maxEventBatch": MAX_EVENT_BATCH,
                "heartbeatMs": HEARTBEAT_MS,
                "requestTimeoutMs": REQUEST_TIMEOUT_MS,
            }
        });
        #[cfg(unix)]
        if self.terminals.is_some() {
            hello["capabilities"]
                .as_array_mut()
                .unwrap()
                .push(json!("terminal.pty"));
        }
        hello
    }

    pub(crate) fn handle_request(
        &mut self,
        id: &str,
        method: &str,
        params: Value,
    ) -> (Value, Vec<Value>) {
        if !is_safe_id(id) {
            return (
                err_response(id, "invalid_request", "Invalid request id"),
                Vec::new(),
            );
        }
        let mut events = Vec::new();
        let res = match method {
            "hello" => Ok(self.hello_params()),
            #[cfg(unix)]
            "terminal.open" | "terminal.input" | "terminal.resize" | "terminal.close" => {
                match self.terminals.as_mut() {
                    Some(terminals) => terminals.request(&self.app, method, &params),
                    None => Err(("unsupported_capability", "Terminal disabled".into())),
                }
            }
            "files.list" | "files.read" | "files.write" | "processes.list" | "processes.output"
            | "processes.kill" => self.workspace_request(method, &params),
            "ping" => Ok(json!({
                "pong": true,
                "ts": chrono::Utc::now().timestamp_millis(),
            })),
            "pong" => Ok(json!({ "ok": true })),
            "sessions.list" => self.sessions_list(),
            "sessions.create" => self.sessions_create(&params),
            "sessions.open" => self.sessions_open(&params),
            "sessions.permission" => self.sessions_permission(&params),
            "sessions.mode" => self.sessions_mode(&params),
            "workspaces.list" => self.workspaces_list(),
            "workspaces.add" => self.workspaces_add(&params),
            "workspaces.browse" => self.workspaces_browse(&params),
            "events.history" => self.events_history(&params),
            "runs.start" => self.runs_start(&params),
            "runs.cancel" => self.runs_cancel(&params),
            "runs.status" => self.runs_status(&params),
            "pending.list" => self.pending_list(&params),
            "approval.resolve" => self.approval_resolve(&params),
            "input.answer" => self.input_answer(&params),
            "inputs.submit" => self.inputs_submit(&params),
            "inputs.list" => self.inputs_list(&params),
            "events.subscribe" => self.events_subscribe(&params, &mut events),
            "events.unsubscribe" => self.events_unsubscribe(&params),
            "daemon.status" => self.daemon_status(),
            _ => Err((
                "unsupported_capability",
                format!("Unsupported method: {method}"),
            )),
        };
        let envelope = match res {
            Ok(result) => ok_response(id, result),
            Err((code, message)) => err_response(id, code, &message),
        };
        (envelope, events)
    }

    fn workspace_request(
        &self,
        method: &str,
        params: &Value,
    ) -> Result<Value, (&'static str, String)> {
        let id = SessionId::parse(req_id(params, "sessionId")?)
            .map_err(|_| ("invalid_request", "Invalid sessionId".into()))?;
        let workspace = workbench::session_workspace(&self.app, &id)
            .map_err(|_| ("session_not_found", "Session not found".into()))?;
        match method {
            "processes.list" => return Ok(process_api::scoped_list(&id)),
            "processes.output" => {
                return process_api::scoped_output(&id, &workspace, req_id(params, "processId")?)
                    .map_err(workspace_error);
            }
            "processes.kill" => {
                return process_api::scoped_kill(&id, req_id(params, "processId")?)
                    .map_err(workspace_error);
            }
            _ => {}
        }
        let path = match params.get("path") {
            None if method == "files.list" => "",
            Some(Value::String(path)) if path.len() <= 4096 && !path.contains('\0') => path,
            _ => return Err(("invalid_request", "Invalid path".into())),
        };
        match method {
            "files.list" => {
                let entries = workbench::read_workspace_directory(&workspace, Path::new(path))
                    .map_err(workspace_error)?;
                Ok(json!({"entries": entries}))
            }
            "files.read" => {
                let contents =
                    workbench::read_editable_file(&workspace, path).map_err(workspace_error)?;
                let revision = format!("{:x}", Sha256::digest(contents.as_bytes()));
                Ok(json!({"contents": contents, "revision": revision}))
            }
            "files.write" => {
                let contents = params
                    .get("contents")
                    .and_then(Value::as_str)
                    .ok_or_else(|| ("invalid_request", "Missing contents".into()))?;
                let expected = params
                    .get("expectedRevision")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty() && s.len() <= 64)
                    .ok_or_else(|| ("invalid_request", "Invalid expectedRevision".into()))?;
                let revision = workbench::write_workspace_file_inner(
                    &self.app, &id, &workspace, path, contents, expected,
                )
                .map_err(workspace_error)?;
                Ok(json!({"written":true,"revision": revision}))
            }
            _ => unreachable!(),
        }
    }

    pub(crate) fn poll_subscriptions(&mut self) -> Vec<Value> {
        let mut out = Vec::new();
        let sub_ids: Vec<String> = self.subscriptions.keys().cloned().collect();
        for sub_id in sub_ids {
            let Some(mut sub) = self.subscriptions.remove(&sub_id) else {
                continue;
            };
            self.collect_subscription_events(&mut sub, &mut out);
            self.subscriptions.insert(sub_id, sub);
        }
        out
    }

    fn collect_subscription_events(&self, sub: &mut Subscription, out: &mut Vec<Value>) {
        let Ok(session_id) = SessionId::parse(&sub.session_id) else {
            return;
        };
        let Ok(events) = self.app.runtime.events(&session_id) else {
            return;
        };
        // Canonical event payloads carry run_id but not request_id; CrewRouter
        // correlates relays back to its run ledger by requestId. Resolve the
        // mapping from run_requests so every run event and terminal status can
        // name the request that started it.
        let request_by_run: HashMap<String, String> = self
            .app
            .runtime
            .list_run_requests(&session_id)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|record| record.run_id.map(|run_id| (run_id, record.request_id)))
            .collect();
        let mut emitted = 0usize;
        for event in &events {
            let seq = i64::try_from(event.sequence).unwrap_or(i64::MAX);
            if seq <= sub.cursor {
                continue;
            }
            if let Some(filter_run) = sub.run_id.as_deref() {
                if event.run_id.as_ref().map(|r| r.as_str()) != Some(filter_run) {
                    sub.cursor = seq;
                    continue;
                }
            }
            let event_run_id = event.run_id.clone();
            let request_id = event_run_id
                .as_ref()
                .and_then(|run_id| request_by_run.get(run_id.as_str()).cloned());
            out.push(json!({
                "type": "event",
                "event": "run.event",
                "payload": {
                    "sessionId": sub.session_id,
                    "runId": event_run_id,
                    "requestId": request_id,
                    "sequence": seq,
                    "event": {
                        "sequence": seq,
                        "type": event.event_type,
                        "payload": event.payload,
                    }
                }
            }));
            sub.cursor = seq;
            emitted += 1;
            if emitted >= MAX_EVENT_BATCH {
                break;
            }
        }

        if let Ok(approvals) = self.app.runtime.pending_approvals(&session_id) {
            for row in approvals {
                let Some(run_id) = row.run_id else {
                    continue;
                };
                if let Some(filter_run) = sub.run_id.as_deref() {
                    if run_id.as_str() != filter_run {
                        continue;
                    }
                }
                let approval_id = row.id.to_string();
                if sub.seen_approvals.insert(approval_id.clone()) {
                    out.push(json!({
                        "type": "event",
                        "event": "approval.requested",
                        "payload": {
                            "sessionId": sub.session_id,
                            "runId": run_id.to_string(),
                            "approvalId": approval_id,
                            "capability": row.capability,
                            "summary": row.summary,
                        }
                    }));
                }
            }
        }

        if let Ok(projection) = self.app.runtime.show_session(&session_id) {
            if let Some(pending) = projection.pending_input {
                let run_ok = sub
                    .run_id
                    .as_deref()
                    .is_none_or(|r| pending.run_id.as_ref().map(|id| id.as_str()) == Some(r));
                if run_ok && sub.seen_inputs.insert(pending.request_id.clone()) {
                    out.push(json!({
                        "type": "event",
                        "event": "input.requested",
                        "payload": {
                            "sessionId": sub.session_id,
                            "runId": pending.run_id,
                            "inputRequestId": pending.request_id,
                            "question": pending.question,
                            "options": pending.options,
                            "questions": pending.questions,
                        }
                    }));
                }
            }

            if let Some(run_id) = sub.run_id.as_deref()
                && !sub.last_terminal_runs.contains(run_id)
                && let Some(run) = projection.runs.iter().find(|r| r.id.as_str() == run_id)
            {
                // Blora's internal run status is `completed`; the connector
                // protocol (and CrewRouter's ledger) uses `succeeded`.
                let status = match run.status {
                    RunStatus::Completed => Some("succeeded"),
                    RunStatus::Failed => Some("failed"),
                    RunStatus::Cancelled => Some("cancelled"),
                    // A paused run parks under the same run id and is resumed by
                    // the next user message. Close the originating request so
                    // CrewRouter's busy check cannot block that resume; the
                    // recap paused notification is the authoritative user signal.
                    RunStatus::Paused => Some("cancelled"),
                    _ => None,
                };
                if let Some(status) = status {
                    sub.last_terminal_runs.insert(run_id.to_owned());
                    let last_seq = events.last().map_or(0, |e| e.sequence);
                    let request_id = request_by_run
                        .get(run_id)
                        .cloned()
                        .map_or(Value::Null, Value::String);
                    out.push(json!({
                        "type": "event",
                        "event": "run.status",
                        "payload": {
                            "sessionId": sub.session_id,
                            "runId": run_id,
                            "requestId": request_id,
                            "status": status,
                            "lastSequence": last_seq,
                        }
                    }));
                }
            }
        }
    }

    fn daemon_status(&self) -> Result<Value, (&'static str, String)> {
        let active_runs = self
            .app
            .cancels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .len();
        let total_sessions = self
            .app
            .runtime
            .list_sessions()
            .map_or(0, |rows| rows.len());
        let snapshot = self.app.connector.snapshot();
        Ok(json!({
            "version": env!("CARGO_PKG_VERSION"),
            "pid": std::process::id(),
            "uptimeMs": self.app.connector.uptime_ms(),
            "binaryReplaced": binary_replaced(),
            "sessions": {
                "total": total_sessions,
                "running": active_runs,
            },
            "connector": {
                "state": snapshot.state,
                "connected": snapshot.connected,
                "name": snapshot.name,
                "connectedAt": snapshot.connected_at,
                "lastHeartbeatAt": snapshot.last_heartbeat_at,
                "reconnectAttempt": snapshot.reconnect_attempt,
                "lastError": snapshot.last_error,
            }
        }))
    }

    fn sessions_list(&self) -> Result<Value, (&'static str, String)> {
        let rows = self
            .app
            .runtime
            .list_sessions()
            .map_err(|e| ("internal_error", e.to_string()))?;
        let mut sessions = Vec::with_capacity(rows.len());
        for row in rows {
            // 子会话（recap 复核、subagent 等）只服务内部流程，
            // 不应出现在连接器的会话列表里，否则 CR 历史会把它们当成可打开的会话。
            if row.parent_session_id.is_some() {
                continue;
            }
            let sid = row.id.to_string();
            let events = self.app.runtime.events(&row.id).unwrap_or_default();
            let last_sequence = events.last().map_or(0, |e| e.sequence);
            let active = self
                .app
                .cancels
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .contains_key(&sid);
            sessions.push(json!({
                "sessionId": sid,
                "title": row.title,
                "mode": row.mode.as_str(),
                "workspace": row.workspace_path,
                "workspaceId": workspace_id(&row.workspace_path),
                "status": if active { "running" } else { "idle" },
                "lastSequence": last_sequence,
                "runStatus": if active { json!("running") } else { Value::Null },
            }));
        }
        Ok(json!({ "sessions": sessions }))
    }

    fn sessions_create(&self, params: &Value) -> Result<Value, (&'static str, String)> {
        let title = match params.get("title") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => {
                if s.len() > 256 {
                    return Err(("invalid_request", "title exceeds 256 bytes".to_owned()));
                }
                Some(s.clone())
            }
            Some(_) => return Err(("invalid_request", "title must be a string".to_owned())),
        };
        let mode = match params.get("mode").and_then(Value::as_str) {
            None => Mode::Code,
            Some(raw) => {
                Mode::parse(raw).map_err(|_| ("invalid_request", "mode is invalid".to_owned()))?
            }
        };
        let workspace_path = if let Some(id) = params.get("workspaceId").and_then(Value::as_str) {
            self.resolve_workspace_id(id)?
        } else if let Some(raw) = params.get("workspace").and_then(Value::as_str) {
            validate_workspace_path(&self.app.workspace, raw)?
        } else {
            self.app.workspace.display().to_string()
        };
        let id = self
            .app
            .runtime
            .create_session(CreateSession {
                title: title.clone(),
                workspace_path: workspace_path.clone(),
                mode,
                parent_session_id: None,
            })
            .map_err(|e| ("internal_error", e.to_string()))?;
        Ok(json!({
            "sessionId": id.to_string(),
            "title": title,
            "mode": mode.as_str(),
            "workspace": workspace_path,
            "workspaceId": workspace_id(&workspace_path),
            "lastSequence": 0,
        }))
    }

    fn resolve_workspace_id(&self, id: &str) -> Result<String, (&'static str, String)> {
        let default_path = self.app.workspace.display().to_string();
        if workspace_id(&default_path) == id {
            return Ok(default_path);
        }
        let workspaces = self
            .app
            .runtime
            .list_workspaces()
            .map_err(|e| ("internal_error", e.to_string()))?;
        workspaces
            .into_iter()
            .find(|record| workspace_id(&record.path) == id)
            .map(|record| record.path)
            .ok_or_else(|| ("invalid_request", "workspace not found".to_owned()))
    }

    fn workspaces_list(&self) -> Result<Value, (&'static str, String)> {
        let mut records = self
            .app
            .runtime
            .list_workspaces()
            .map_err(|e| ("internal_error", e.to_string()))?;
        let default_path = self.app.workspace.display().to_string();
        if !records.iter().any(|record| record.path == default_path) {
            let now = chrono::Utc::now();
            records.push(blora_storage::WorkspaceRecord {
                path: default_path.clone(),
                last_session_id: None,
                created_at: now,
                updated_at: now,
            });
        }
        let workspaces: Vec<Value> = records
            .iter()
            .map(|record| {
                let mut value = workspace_json(record);
                if let Some(object) = value.as_object_mut() {
                    object.insert("default".to_owned(), json!(record.path == default_path));
                }
                value
            })
            .collect();
        Ok(json!({
            "workspaces": workspaces,
            "defaultId": workspace_id(&default_path),
            "roots": allowed_workspace_roots(&self.app.workspace)
                .iter()
                .map(|root| root.display().to_string())
                .collect::<Vec<_>>(),
        }))
    }

    fn workspaces_browse(&self, params: &Value) -> Result<Value, (&'static str, String)> {
        let raw = params.get("path").and_then(Value::as_str).unwrap_or("");
        let start = if raw.trim().is_empty() {
            self.app.workspace.clone()
        } else {
            PathBuf::from(raw.trim())
        };
        let canonical = start.canonicalize().map_err(|_| {
            (
                "invalid_request",
                "workspace path does not exist".to_owned(),
            )
        })?;
        if !canonical.is_dir() {
            return Err((
                "invalid_request",
                "workspace path is not a directory".to_owned(),
            ));
        }
        let roots = allowed_workspace_roots(&self.app.workspace);
        if !within_allowed_roots(&canonical, &roots) {
            return Err((
                "invalid_request",
                "workspace is outside the allowed roots".to_owned(),
            ));
        }
        let parent = canonical
            .parent()
            .filter(|parent| *parent != canonical && within_allowed_roots(parent, &roots))
            .map(|parent| parent.display().to_string());
        let mut entries = Vec::new();
        let read =
            std::fs::read_dir(&canonical).map_err(|error| ("internal_error", error.to_string()))?;
        for entry in read.flatten().take(4096) {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if !kind.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if name.is_empty() {
                continue;
            }
            entries.push(json!({
                "name": name,
                "path": entry.path().display().to_string(),
                "type": "dir",
            }));
        }
        entries.sort_by(|left, right| {
            left["name"]
                .as_str()
                .unwrap_or("")
                .to_lowercase()
                .cmp(&right["name"].as_str().unwrap_or("").to_lowercase())
        });
        Ok(json!({
            "path": canonical.display().to_string(),
            "parent": parent,
            "default": self.app.workspace.display().to_string(),
            "roots": roots.iter().map(|root| root.display().to_string()).collect::<Vec<_>>(),
            "entries": entries,
        }))
    }

    fn workspaces_add(&self, params: &Value) -> Result<Value, (&'static str, String)> {
        let raw = params
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| ("invalid_request", "path is required".to_owned()))?;
        let path = validate_workspace_path(&self.app.workspace, raw)?;
        self.app
            .runtime
            .add_workspace(&path)
            .map_err(|e| ("internal_error", e.to_string()))?;
        let now = chrono::Utc::now();
        Ok(workspace_json(&blora_storage::WorkspaceRecord {
            path,
            last_session_id: None,
            created_at: now,
            updated_at: now,
        }))
    }

    fn sessions_mode(&self, params: &Value) -> Result<Value, (&'static str, String)> {
        let sid = req_id(params, "sessionId")?;
        let session_id = SessionId::parse(sid)
            .map_err(|_| ("session_not_found", "Session not found".to_owned()))?;
        let raw = params
            .get("mode")
            .and_then(Value::as_str)
            .ok_or_else(|| ("invalid_request", "mode is required".to_owned()))?;
        let mode =
            Mode::parse(raw).map_err(|_| ("invalid_request", "mode is invalid".to_owned()))?;
        self.app
            .runtime
            .set_session_mode(&session_id, mode)
            .map_err(|e| ("internal_error", e.to_string()))?;
        Ok(json!({ "sessionId": sid, "mode": mode.as_str() }))
    }

    fn sessions_open(&self, params: &Value) -> Result<Value, (&'static str, String)> {
        let sid_str = req_id(params, "sessionId")?;
        let session_id = SessionId::parse(sid_str)
            .map_err(|_| ("session_not_found", "Session not found".to_owned()))?;
        let projection = self
            .app
            .runtime
            .show_session(&session_id)
            .map_err(|e| ("internal_error", e.to_string()))?;
        let session = projection
            .session
            .ok_or_else(|| ("session_not_found", "Session not found".to_owned()))?;
        let active = self
            .app
            .cancels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(sid_str);
        let permission_mode = self
            .app
            .runtime
            .session_permission_setting(&session_id)
            .ok()
            .flatten()
            .map(|mode| mode.as_str().to_owned())
            .or(projection.permission_mode.clone());
        Ok(json!({
            "sessionId": sid_str,
            "title": session.title,
            "mode": session.mode.as_str(),
            "workspace": session.workspace_path,
            "workspaceId": workspace_id(&session.workspace_path),
            "status": if active { "running" } else { "idle" },
            "lastSequence": projection.last_sequence,
            "pendingInput": projection.pending_input,
            "permissionMode": permission_mode,
            "plan": {
                "steps": projection.plan,
                "note": projection.plan_note,
            },
        }))
    }

    fn sessions_permission(&self, params: &Value) -> Result<Value, (&'static str, String)> {
        let sid_str = req_id(params, "sessionId")?;
        let session_id = SessionId::parse(sid_str)
            .map_err(|_| ("session_not_found", "Session not found".to_owned()))?;
        let mode = opt_permission(params)?
            .ok_or_else(|| ("invalid_request", "permission is required".to_owned()))?;
        let projection = self
            .app
            .runtime
            .show_session(&session_id)
            .map_err(|e| ("internal_error", e.to_string()))?;
        if projection.session.is_none() {
            return Err(("session_not_found", "Session not found".to_owned()));
        }
        self.app
            .runtime
            .set_permission_mode(&session_id, mode, "connector")
            .map_err(|e| ("internal_error", e.to_string()))?;
        Ok(json!({
            "sessionId": sid_str,
            "permissionMode": mode.as_str(),
        }))
    }

    fn events_history(&self, params: &Value) -> Result<Value, (&'static str, String)> {
        let sid_str = req_id(params, "sessionId")?;
        let session_id = SessionId::parse(sid_str)
            .map_err(|_| ("session_not_found", "Session not found".to_owned()))?;
        let after = params.get("after").and_then(Value::as_u64).unwrap_or(0);
        let limit = params
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(MAX_EVENT_BATCH as u64)
            .clamp(1, 2000) as usize;
        let projection = self
            .app
            .runtime
            .show_session(&session_id)
            .map_err(|e| ("internal_error", e.to_string()))?;
        if projection.session.is_none() {
            return Err(("session_not_found", "Session not found".to_owned()));
        }
        let last_sequence = projection.last_sequence;
        let events = self
            .app
            .runtime
            .events_after_limit(&session_id, after, limit)
            .map_err(|e| ("internal_error", e.to_string()))?;
        let next_after = events.last().map_or(after, |event| event.sequence);
        Ok(json!({
            "sessionId": sid_str,
            "events": events
                .iter()
                .map(|event| json!({
                    "sequence": event.sequence,
                    "runId": event.run_id,
                    "type": event.event_type,
                    "payload": event.payload,
                }))
                .collect::<Vec<_>>(),
            "lastSequence": last_sequence,
            "nextAfter": next_after,
            "hasMore": next_after < last_sequence,
        }))
    }

    fn runs_start(&self, params: &Value) -> Result<Value, (&'static str, String)> {
        let sid_str = req_id(params, "sessionId")?;
        let request_id = req_id(params, "requestId")?;
        let prompt = params
            .get("prompt")
            .and_then(Value::as_str)
            .ok_or_else(|| ("invalid_request", "prompt is required".to_owned()))?;
        if prompt.trim().is_empty() || prompt.len() > MAX_PROMPT_BYTES {
            return Err((
                "invalid_request",
                "prompt must be non-empty and within maxPromptBytes".to_owned(),
            ));
        }
        // CrewRouter may pin the run to the model selected for this session.
        // CR model ids only make sense through the CR gateway, so such runs use
        // the locally configured `crewrouter` provider.
        let requested_model = opt_model(params)?;
        let requested_permission = opt_permission(params)?;
        let recap = match params.get("recap") {
            None => None,
            Some(Value::Bool(enabled)) => Some(*enabled),
            _ => return Err(("invalid_request", "recap must be a boolean".to_owned())),
        };
        let session_id = SessionId::parse(sid_str)
            .map_err(|_| ("session_not_found", "Session not found".to_owned()))?;
        let projection = self
            .app
            .runtime
            .show_session(&session_id)
            .map_err(|e| ("internal_error", e.to_string()))?;
        if projection.session.is_none() {
            return Err(("session_not_found", "Session not found".to_owned()));
        }

        let options = RunOptions {
            auto_approve: false,
            interactive: true,
            can_ask: true,
            permission: Some(requested_permission.unwrap_or(PermissionMode::Auto)),
            recap,
            provider: requested_model.map_or_else(String::new, |_| "crewrouter".to_owned()),
            model: requested_model.unwrap_or_default().to_owned(),
            ..RunOptions::default()
        };

        let (_, accepted) = session_runs::submit_run(
            self.app.clone(),
            session_id.clone(),
            prompt.to_owned(),
            Some(request_id.to_owned()),
            options,
            Some("connector"),
        )
        .map_err(|err| {
            let msg = err.0;
            if msg.contains("conflict") || msg.contains("different prompt") {
                ("request_conflict", msg)
            } else if msg.contains("already") || msg.contains("active") || msg.contains("busy") {
                ("session_busy", msg)
            } else {
                ("internal_error", msg)
            }
        })?;

        // Remember the CR-selected model as this session's routing so later
        // local runs and the TUI picker reflect the same binding.
        if let Some(model) = requested_model
            && let Err(error) =
                self.app
                    .runtime
                    .set_session_routing(&session_id, "crewrouter", model)
        {
            tracing::warn!(%error, %session_id, "connector run model routing was not persisted");
        }

        let last_sequence = self
            .app
            .runtime
            .events(&session_id)
            .ok()
            .and_then(|e| e.last().map(|ev| ev.sequence))
            .unwrap_or(0);

        Ok(json!({
            "sessionId": sid_str,
            "requestId": request_id,
            "runId": accepted.0.run_id,
            "status": "running",
            "lastSequence": last_sequence,
        }))
    }

    fn runs_cancel(&self, params: &Value) -> Result<Value, (&'static str, String)> {
        let sid_str = req_id(params, "sessionId")?;
        let request_id = req_id(params, "requestId")?;
        let session_id = SessionId::parse(sid_str)
            .map_err(|_| ("session_not_found", "Session not found".to_owned()))?;
        let _admission = self
            .app
            .run_admission
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let record = self
            .app
            .runtime
            .get_run_request(&session_id, request_id)
            .map_err(|e| ("internal_error", e.to_string()))?
            .ok_or_else(|| ("request_not_found", "Run request not found".to_owned()))?;
        if record.status != "running" {
            return Err(("run_not_active", "Run is not active".to_owned()));
        }
        let token = self
            .app
            .cancels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(sid_str)
            .cloned()
            .ok_or_else(|| ("run_not_active", "Run is not active".to_owned()))?;
        token.cancel();
        Ok(json!({
            "cancelled": true,
            "sessionId": sid_str,
            "requestId": request_id,
            "runId": record.run_id,
        }))
    }

    // CR 端在运行中发送的消息通过会话收件箱排队：steer 在下一次模型请求前
    // 注入当前任务，follow_up 在当前任务结束后作为独立运行执行。
    fn inputs_submit(&self, params: &Value) -> Result<Value, (&'static str, String)> {
        let sid_str = req_id(params, "sessionId")?;
        let text = params
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_owned();
        if text.is_empty() || text.len() > MAX_PROMPT_BYTES {
            return Err((
                "invalid_request",
                "text must be non-empty and within maxPromptBytes".to_owned(),
            ));
        }
        let mode = match params.get("mode").and_then(Value::as_str) {
            Some("steer") | None => "steer",
            Some("follow_up") => "follow_up",
            Some(_) => {
                return Err((
                    "invalid_request",
                    "mode must be steer or follow_up".to_owned(),
                ));
            }
        };
        let key = params
            .get("clientMessageId")
            .and_then(Value::as_str)
            .filter(|value| value.len() <= 256)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("cr-{}", SessionId::generate()));
        let session_id = SessionId::parse(sid_str)
            .map_err(|_| ("session_not_found", "Session not found".to_owned()))?;
        let projection = self
            .app
            .runtime
            .show_session(&session_id)
            .map_err(|e| ("internal_error", e.to_string()))?;
        if projection.session.is_none() {
            return Err(("session_not_found", "Session not found".to_owned()));
        }
        let item = self
            .app
            .runtime
            .submit_input(&session_id, mode, &text, Vec::new(), &key)
            .map_err(|e| ("internal_error", e.to_string()))?;
        Ok(json!({
            "id": item.id,
            "mode": item.mode,
            "status": item.status,
            "clientMessageId": item.client_message_id,
        }))
    }

    fn inputs_list(&self, params: &Value) -> Result<Value, (&'static str, String)> {
        let sid_str = req_id(params, "sessionId")?;
        let session_id = SessionId::parse(sid_str)
            .map_err(|_| ("session_not_found", "Session not found".to_owned()))?;
        let items = self
            .app
            .runtime
            .pending_inputs(&session_id)
            .map_err(|e| ("internal_error", e.to_string()))?;
        Ok(json!({ "inputs": items
            .iter()
            .map(|item| {
                json!({
                    "id": item.id,
                    "mode": item.mode,
                    "text": item.text,
                    "status": item.status,
                    "clientMessageId": item.client_message_id,
                })
            })
            .collect::<Vec<_>>() }))
    }

    fn runs_status(&self, params: &Value) -> Result<Value, (&'static str, String)> {
        let sid_str = req_id(params, "sessionId")?;
        let request_id = req_id(params, "requestId")?;
        let session_id = SessionId::parse(sid_str)
            .map_err(|_| ("session_not_found", "Session not found".to_owned()))?;
        let record = self
            .app
            .runtime
            .get_run_request(&session_id, request_id)
            .map_err(|e| ("internal_error", e.to_string()))?
            .ok_or_else(|| ("request_not_found", "Run request not found".to_owned()))?;
        let last_sequence = self
            .app
            .runtime
            .events(&session_id)
            .ok()
            .and_then(|e| e.last().map(|ev| ev.sequence))
            .unwrap_or(0);
        Ok(json!({
            "sessionId": sid_str,
            "requestId": request_id,
            "runId": record.run_id,
            "status": record.status,
            "lastSequence": last_sequence,
        }))
    }

    fn pending_list(&self, params: &Value) -> Result<Value, (&'static str, String)> {
        let sid_str = req_id(params, "sessionId")?;
        let filter_run = opt_id(params, "runId")?;
        let session_id = SessionId::parse(sid_str)
            .map_err(|_| ("session_not_found", "Session not found".to_owned()))?;
        let projection = self
            .app
            .runtime
            .show_session(&session_id)
            .map_err(|e| ("internal_error", e.to_string()))?;
        if projection.session.is_none() {
            return Err(("session_not_found", "Session not found".to_owned()));
        }
        let approvals: Vec<Value> = self
            .app
            .runtime
            .pending_approvals(&session_id)
            .map_err(|e| ("internal_error", e.to_string()))?
            .into_iter()
            .filter_map(|row| {
                let run_id = row.run_id?;
                if let Some(f) = filter_run {
                    if run_id.as_str() != f {
                        return None;
                    }
                }
                Some(json!({
                    "approvalId": row.id.to_string(),
                    "sessionId": sid_str,
                    "runId": run_id.to_string(),
                    "capability": row.capability,
                    "summary": row.summary,
                }))
            })
            .collect();
        let mut inputs = Vec::new();
        if let Some(pending) = projection.pending_input {
            let run_ok =
                filter_run.is_none_or(|f| pending.run_id.as_ref().map(|id| id.as_str()) == Some(f));
            if run_ok {
                inputs.push(json!({
                    "inputRequestId": pending.request_id,
                    "sessionId": sid_str,
                    "runId": pending.run_id,
                    "question": pending.question,
                    "options": pending.options,
                    "questions": pending.questions,
                }));
            }
        }
        // A paused completion review is also a pending user action. Include it
        // so the console can restore the card after navigation or reload.
        let recap = projection
            .recap
            .as_ref()
            .filter(|recap| recap.status == "paused")
            .filter(|recap| {
                filter_run.is_none_or(|f| recap.run_id.as_ref().map(|id| id.as_str()) == Some(f))
            })
            .map(|recap| {
                json!({
                    "status": recap.status,
                    "summary": recap.summary,
                    "neededFromUser": recap.needed_from_user,
                    "runId": recap.run_id,
                    "cycle": recap.cycle,
                })
            });
        Ok(json!({
            "approvals": approvals,
            "inputs": inputs,
            "recap": recap,
        }))
    }

    fn approval_resolve(&self, params: &Value) -> Result<Value, (&'static str, String)> {
        let sid_str = req_id(params, "sessionId")?;
        let run_id_str = req_id(params, "runId")?;
        let approval_id_str = req_id(params, "approvalId")?;
        let allow = params
            .get("allow")
            .and_then(Value::as_bool)
            .ok_or_else(|| ("invalid_request", "allow boolean is required".to_owned()))?;
        let session_id = SessionId::parse(sid_str)
            .map_err(|_| ("session_not_found", "Session not found".to_owned()))?;
        let approval = self
            .app
            .runtime
            .pending_approvals(&session_id)
            .map_err(|e| ("internal_error", e.to_string()))?
            .into_iter()
            .find(|row| row.id.as_str() == approval_id_str)
            .ok_or_else(|| {
                (
                    "approval_expired",
                    "Approval is no longer pending".to_owned(),
                )
            })?;
        if approval.run_id.as_ref().map(|r| r.as_str()) != Some(run_id_str) {
            return Err(("approval_expired", "Approval runId mismatch".to_owned()));
        }
        let aid = ApprovalId::parse(approval_id_str)
            .map_err(|_| ("approval_expired", "Invalid approvalId".to_owned()))?;
        self.app
            .runtime
            .resolve_approval(&aid, allow)
            .map_err(|e| ("approval_expired", e.to_string()))?;
        Ok(json!({
            "resolved": approval_id_str,
            "allow": allow,
        }))
    }

    fn input_answer(&self, params: &Value) -> Result<Value, (&'static str, String)> {
        let sid_str = req_id(params, "sessionId")?;
        let _run_id_str = req_id(params, "runId")?;
        let input_request_id = req_id(params, "inputRequestId")?;
        let answer = match params.get("answer") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.clone()),
            Some(_) => {
                return Err((
                    "invalid_request",
                    "answer must be string or null".to_owned(),
                ));
            }
        };
        let session_id = SessionId::parse(sid_str)
            .map_err(|_| ("session_not_found", "Session not found".to_owned()))?;
        self.app
            .runtime
            .answer_input(&session_id, input_request_id, answer)
            .map_err(|e| ("approval_expired", e.to_string()))?;
        Ok(json!({
            "answered": true,
            "inputRequestId": input_request_id,
        }))
    }

    fn events_subscribe(
        &mut self,
        params: &Value,
        out_events: &mut Vec<Value>,
    ) -> Result<Value, (&'static str, String)> {
        let sid_str = req_id(params, "sessionId")?;
        let run_id = opt_id(params, "runId")?.map(str::to_owned);
        let after = match params.get("after") {
            None | Some(Value::Null) => 0i64,
            Some(v) => v.as_i64().filter(|n| *n >= 0).ok_or_else(|| {
                (
                    "invalid_request",
                    "after must be a non-negative integer".to_owned(),
                )
            })?,
        };
        let session_id = SessionId::parse(sid_str)
            .map_err(|_| ("session_not_found", "Session not found".to_owned()))?;
        if self
            .app
            .runtime
            .show_session(&session_id)
            .map_err(|e| ("internal_error", e.to_string()))?
            .session
            .is_none()
        {
            return Err(("session_not_found", "Session not found".to_owned()));
        }
        let sub_id = format!("sub_{}", self.next_sub_id);
        self.next_sub_id += 1;
        let mut sub = Subscription {
            session_id: sid_str.to_owned(),
            run_id: run_id.clone(),
            cursor: after,
            seen_approvals: HashSet::new(),
            seen_inputs: HashSet::new(),
            last_terminal_runs: HashSet::new(),
        };
        self.collect_subscription_events(&mut sub, out_events);
        self.subscriptions.insert(sub_id.clone(), sub);
        Ok(json!({
            "subscriptionId": sub_id,
            "sessionId": sid_str,
            "runId": run_id,
            "after": after,
        }))
    }

    fn events_unsubscribe(&mut self, params: &Value) -> Result<Value, (&'static str, String)> {
        let sub_id = req_id(params, "subscriptionId")?;
        self.subscriptions.remove(sub_id);
        Ok(json!({
            "unsubscribed": true,
            "subscriptionId": sub_id,
        }))
    }
}

fn workspace_error(error: ApiError) -> (&'static str, String) {
    let code = match error.0.as_str() {
        message if message.strip_prefix("conflict: ") == Some(workbench::REVISION_CONFLICT) => {
            "revision_conflict"
        }
        "session is running" => "session_busy",
        "not_found: process not found" => "process_not_found",
        _ => "invalid_request",
    };
    (code, error.0)
}

fn workspace_id(path: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(path.as_bytes());
    let digest = hasher.finalize();
    let hex: String = digest
        .iter()
        .take(12)
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("ws_{hex}")
}

fn workspace_json(record: &blora_storage::WorkspaceRecord) -> Value {
    let name = Path::new(&record.path)
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or(&record.path)
        .to_owned();
    json!({
        "id": workspace_id(&record.path),
        "name": name,
        "path": record.path,
        "lastSessionId": record.last_session_id.as_ref().map(ToString::to_string),
        "updatedAt": record.updated_at.to_rfc3339(),
    })
}

fn validate_workspace_path(default: &Path, raw: &str) -> Result<String, (&'static str, String)> {
    let candidate = PathBuf::from(raw);
    let canonical = candidate.canonicalize().map_err(|_| {
        (
            "invalid_request",
            "workspace path does not exist".to_owned(),
        )
    })?;
    if !canonical.is_dir() {
        return Err((
            "invalid_request",
            "workspace path is not a directory".to_owned(),
        ));
    }
    let roots = allowed_workspace_roots(default);
    if !within_allowed_roots(&canonical, &roots) {
        return Err((
            "invalid_request",
            "workspace is outside the allowed roots".to_owned(),
        ));
    }
    Ok(canonical.display().to_string())
}

fn allowed_workspace_roots(default: &Path) -> Vec<PathBuf> {
    let mut roots = vec![
        default
            .canonicalize()
            .unwrap_or_else(|_| default.to_path_buf()),
    ];
    if let Some(raw_roots) = std::env::var_os("BLORA_WORKSPACE_ROOTS") {
        for root in std::env::split_paths(&raw_roots) {
            if let Ok(root) = root.canonicalize()
                && root.is_dir()
                && !roots.contains(&root)
            {
                roots.push(root);
            }
        }
    }
    roots
}

fn within_allowed_roots(path: &Path, roots: &[PathBuf]) -> bool {
    roots
        .iter()
        .any(|root| path == root || path.starts_with(root))
}

pub(crate) fn is_safe_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

fn req_id<'a>(params: &'a Value, field: &str) -> Result<&'a str, (&'static str, String)> {
    let value = params
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| ("invalid_request", format!("{field} is required")))?;
    if !is_safe_id(value) {
        return Err(("invalid_request", format!("Invalid {field}")));
    }
    Ok(value)
}

fn opt_id<'a>(params: &'a Value, field: &str) -> Result<Option<&'a str>, (&'static str, String)> {
    match params.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            if !is_safe_id(s) {
                return Err(("invalid_request", format!("Invalid {field}")));
            }
            Ok(Some(s.as_str()))
        }
        Some(_) => Err(("invalid_request", format!("{field} must be a string"))),
    }
}

fn opt_model(params: &Value) -> Result<Option<&str>, (&'static str, String)> {
    match params.get("model") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => {
            let model = value.trim();
            if model.is_empty()
                || model.len() > MAX_MODEL_BYTES
                || model.chars().any(char::is_control)
            {
                Err(("invalid_request", "model is invalid".to_owned()))
            } else {
                Ok(Some(model))
            }
        }
        Some(_) => Err(("invalid_request", "model must be a string".to_owned())),
    }
}

fn opt_permission(params: &Value) -> Result<Option<PermissionMode>, (&'static str, String)> {
    match params.get("permission") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => {
            let mode = PermissionMode::parse(value)
                .ok_or_else(|| ("invalid_request", "permission is invalid".to_owned()))?;
            if mode == PermissionMode::Yolo && params.get("confirmed") != Some(&Value::Bool(true)) {
                return Err((
                    "invalid_request",
                    "confirmed: true is required for bypassPermissions".to_owned(),
                ));
            }
            Ok(Some(mode))
        }
        Some(_) => Err(("invalid_request", "permission must be a string".to_owned())),
    }
}

/// True when the running executable was replaced on disk, which means the
/// daemon still holds the old inode until it is restarted.
fn binary_replaced() -> bool {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_link("/proc/self/exe")
            .map(|path| path.to_string_lossy().ends_with(" (deleted)"))
            .unwrap_or(false)
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

fn ok_response(id: &str, result: Value) -> Value {
    json!({
        "type": "response",
        "id": id,
        "ok": true,
        "result": result,
    })
}

pub(super) fn err_response(id: &str, code: &str, message: &str) -> Value {
    json!({
        "type": "response",
        "id": id,
        "ok": false,
        "error": {
            "code": code,
            "message": message,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connector::ConnectorManager;
    use blora_events::{
        AssistantDelta, KnownPayload, RunCompleted, RunCreated, RunStarted, UserInput,
    };
    use blora_runtime::Runtime;
    use blora_storage::SqliteStore;
    use blora_types::{CancelToken, RunId};
    use std::sync::atomic::AtomicBool;
    use std::sync::{Arc, Mutex};

    fn app_state(dir: &std::path::Path) -> AppState {
        AppState {
            runtime: Arc::new(Runtime::new(SqliteStore::open_in_memory().unwrap())),
            workspace: dir.to_path_buf(),
            cancels: Arc::new(Mutex::new(HashMap::new())),
            require_auth: false,
            passport: None,
            device_attempts: Arc::new(Mutex::new(HashMap::new())),
            passport_sessions: Arc::new(Mutex::new(HashMap::new())),
            clients: Arc::new(Mutex::new(HashMap::new())),
            run_admission: Arc::new(Mutex::new(())),
            shutdown: None,
            control_token: None,
            daemon_mode: false,
            stopping: Arc::new(AtomicBool::new(false)),
            connector: ConnectorManager::new(dir.join("connector.json"), false),
        }
    }

    fn running_request(state: &AppState, dir: &std::path::Path) -> SessionId {
        let session_id = state
            .runtime
            .create_session(CreateSession {
                title: Some("connector".to_owned()),
                workspace_path: dir.display().to_string(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        state
            .runtime
            .reserve_run_request(&session_id, "req_connector_1", "hash")
            .unwrap();
        state
            .runtime
            .finish_run_request(
                &session_id,
                "req_connector_1",
                Some("run_connector_1"),
                "running",
            )
            .unwrap();
        let run_id = RunId::parse("run_connector_1").unwrap();
        state
            .runtime
            .append_event(
                &session_id,
                Some(&run_id),
                KnownPayload::RunCreated(RunCreated {
                    mode: Mode::Code,
                    model: None,
                    permission_mode: None,
                }),
            )
            .unwrap();
        state
            .runtime
            .append_event(
                &session_id,
                Some(&run_id),
                KnownPayload::RunStarted(RunStarted { model: None }),
            )
            .unwrap();
        session_id
    }

    fn subscribe(rpc: &mut RpcContext, session_id: &SessionId) -> (Value, Vec<Value>) {
        rpc.handle_request(
            "req_sub_1",
            "events.subscribe",
            json!({
                "sessionId": session_id.to_string(),
                "runId": "run_connector_1",
                "after": 0,
            }),
        )
    }

    #[test]
    fn recap_override_is_advertised_and_rejects_untyped_input() {
        let dir = tempfile::tempdir().unwrap();
        let rpc = RpcContext::new(app_state(dir.path()), "conn_test".into(), "test".into());
        assert!(
            rpc.hello_params()["capabilities"]
                .as_array()
                .unwrap()
                .contains(&json!("runs.recap"))
        );
        let err = rpc.runs_start(&json!({"sessionId":"ses_test", "requestId":"req_test", "prompt":"test", "recap":"false"})).unwrap_err();
        assert_eq!(err.0, "invalid_request");
        assert!(err.1.contains("recap"));
    }

    #[test]
    fn model_param_validates_connector_model_ids() {
        assert_eq!(opt_model(&json!({})).unwrap(), None);
        assert_eq!(
            opt_model(&json!({"model": " db78f3c1-a5e0 "})).unwrap(),
            Some("db78f3c1-a5e0")
        );
        assert!(opt_model(&json!({"model": ""})).is_err());
        assert!(opt_model(&json!({"model": "bad\nmodel"})).is_err());
        assert!(opt_model(&json!({"model": 7})).is_err());
    }

    #[test]
    fn permission_param_accepts_modes_and_aliases() {
        assert_eq!(opt_permission(&json!({})).unwrap(), None);
        assert_eq!(
            opt_permission(&json!({"permission": "plan"})).unwrap(),
            Some(PermissionMode::Plan)
        );
        assert_eq!(
            opt_permission(&json!({"permission": "auto-edit"})).unwrap(),
            Some(PermissionMode::AutoEdit)
        );
        assert_eq!(
            opt_permission(&json!({"permission": "auto"})).unwrap(),
            Some(PermissionMode::Auto)
        );
        assert!(opt_permission(&json!({"permission": "yolo"})).is_err());
        assert!(
            opt_permission(&json!({"permission": "bypassPermissions", "confirmed": "true"}))
                .is_err()
        );
        assert_eq!(
            opt_permission(&json!({"permission": "bypassPermissions", "confirmed": true})).unwrap(),
            Some(PermissionMode::Yolo)
        );
        assert!(opt_permission(&json!({"permission": "nope"})).is_err());
        assert!(opt_permission(&json!({"permission": 1})).is_err());
    }

    #[test]
    fn subscription_events_carry_the_run_request_id() {
        let dir = tempfile::tempdir().unwrap();
        let state = app_state(dir.path());
        let session_id = running_request(&state, dir.path());
        let run_id = RunId::parse("run_connector_1").unwrap();
        state
            .runtime
            .append_event(
                &session_id,
                Some(&run_id),
                KnownPayload::AssistantDelta(AssistantDelta {
                    text: "hello".to_owned(),
                }),
            )
            .unwrap();

        let mut rpc = RpcContext::new(state.clone(), "conn_test".to_owned(), "test".to_owned());
        let (response, events) = subscribe(&mut rpc, &session_id);
        assert_eq!(response["ok"], true, "{response}");

        let event = events
            .iter()
            .find(|event| {
                event["event"] == "run.event"
                    && event["payload"]["event"]["type"] == "assistant.delta"
            })
            .expect("assistant delta must be relayed");
        assert_eq!(event["payload"]["requestId"], "req_connector_1");
        assert_eq!(event["payload"]["runId"], "run_connector_1");
        assert_eq!(event["payload"]["event"]["type"], "assistant.delta");
        assert_eq!(event["payload"]["event"]["payload"]["text"], "hello");
    }

    #[test]
    fn terminal_status_carries_the_run_request_id() {
        let dir = tempfile::tempdir().unwrap();
        let state = app_state(dir.path());
        let session_id = running_request(&state, dir.path());
        let run_id = RunId::parse("run_connector_1").unwrap();

        let mut rpc = RpcContext::new(state.clone(), "conn_test".to_owned(), "test".to_owned());
        let (response, _) = subscribe(&mut rpc, &session_id);
        assert_eq!(response["ok"], true, "{response}");

        state
            .runtime
            .append_event(
                &session_id,
                Some(&run_id),
                KnownPayload::RunCompleted(RunCompleted { summary: None }),
            )
            .unwrap();
        let events = rpc.poll_subscriptions();
        let status = events
            .iter()
            .find(|event| event["event"] == "run.status")
            .expect("terminal status must be relayed");
        assert_eq!(status["payload"]["requestId"], "req_connector_1");
        assert_eq!(status["payload"]["runId"], "run_connector_1");
        assert_eq!(status["payload"]["status"], "succeeded");
    }

    #[test]
    fn daemon_status_reports_runtime_and_connector_state() {
        let dir = tempfile::tempdir().unwrap();
        let state = app_state(dir.path());
        let session_id = running_request(&state, dir.path());
        state
            .cancels
            .lock()
            .unwrap()
            .insert(session_id.to_string(), CancelToken::new().into());

        let mut rpc = RpcContext::new(state.clone(), "conn_test".to_owned(), "test".to_owned());
        let (response, events) = rpc.handle_request("req_daemon", "daemon.status", json!({}));
        assert!(events.is_empty());
        assert_eq!(response["ok"], true, "{response}");

        let result = &response["result"];
        assert_eq!(result["version"], env!("CARGO_PKG_VERSION"));
        assert!(result["pid"].as_u64().unwrap() > 0);
        assert!(result["uptimeMs"].as_u64().is_some());
        assert_eq!(result["sessions"]["total"], 1);
        assert_eq!(result["sessions"]["running"], 1);
        assert_eq!(
            result["connector"]["state"],
            state.connector.snapshot().state
        );
        assert_eq!(
            result["connector"]["name"],
            json!(state.connector.snapshot().name)
        );
    }

    #[test]
    fn events_history_returns_canonical_events_after_cursor() {
        let dir = tempfile::tempdir().unwrap();
        let state = app_state(dir.path());
        let session_id = running_request(&state, dir.path());
        let run_id = RunId::parse("run_connector_1").unwrap();
        state
            .runtime
            .append_event(
                &session_id,
                Some(&run_id),
                KnownPayload::UserInput(UserInput {
                    text: "hi".to_owned(),
                    attachments: Vec::new(),
                }),
            )
            .unwrap();
        state
            .runtime
            .append_event(
                &session_id,
                Some(&run_id),
                KnownPayload::AssistantDelta(AssistantDelta {
                    text: "hello".to_owned(),
                }),
            )
            .unwrap();

        let mut rpc = RpcContext::new(state.clone(), "conn_test".to_owned(), "test".to_owned());
        let (response, _) = rpc.handle_request(
            "req_history",
            "events.history",
            json!({"sessionId": session_id.to_string(), "after": 0, "limit": 10}),
        );
        assert_eq!(response["ok"], true, "{response}");
        let events = response["result"]["events"].as_array().unwrap();
        assert!(events.iter().any(|event| event["type"] == "user.input"));
        assert!(
            events
                .iter()
                .any(|event| event["type"] == "assistant.delta")
        );

        let next_after = response["result"]["nextAfter"].as_u64().unwrap();
        let (rest, _) = rpc.handle_request(
            "req_history_2",
            "events.history",
            json!({"sessionId": session_id.to_string(), "after": next_after, "limit": 10}),
        );
        assert_eq!(rest["ok"], true, "{rest}");
        assert!(rest["result"]["events"].as_array().unwrap().is_empty());
    }

    #[test]
    fn unsubscribe_does_not_cancel_the_run() {
        let dir = tempfile::tempdir().unwrap();
        let state = app_state(dir.path());
        let session_id = running_request(&state, dir.path());
        state
            .cancels
            .lock()
            .unwrap()
            .insert(session_id.to_string(), CancelToken::new().into());

        let mut rpc = RpcContext::new(state.clone(), "conn_test".to_owned(), "test".to_owned());
        let (subscribed, _) = rpc.handle_request(
            "req_sub_once",
            "events.subscribe",
            json!({"sessionId": session_id.to_string(), "runId": "run_connector_1", "after": 0}),
        );
        assert_eq!(subscribed["ok"], true, "{subscribed}");
        let subscription_id = subscribed["result"]["subscriptionId"]
            .as_str()
            .unwrap()
            .to_owned();

        let (unsubscribed, _) = rpc.handle_request(
            "req_unsub_once",
            "events.unsubscribe",
            json!({"subscriptionId": subscription_id}),
        );
        assert_eq!(unsubscribed["ok"], true, "{unsubscribed}");
        assert!(rpc.subscriptions.is_empty());
        assert!(
            state
                .cancels
                .lock()
                .unwrap()
                .contains_key(&session_id.to_string()),
            "closing the event stream must not cancel the active run"
        );
        let record = state
            .runtime
            .get_run_request(&session_id, "req_connector_1")
            .unwrap()
            .unwrap();
        assert_eq!(record.status, "running");
    }

    #[test]
    fn sessions_permission_updates_and_reports_effective_mode() {
        let dir = tempfile::tempdir().unwrap();
        let state = app_state(dir.path());
        let session_id = running_request(&state, dir.path());
        let mut rpc = RpcContext::new(state.clone(), "conn_test".to_owned(), "test".to_owned());

        let (set, _) = rpc.handle_request(
            "req_perm_set",
            "sessions.permission",
            json!({"sessionId": session_id.to_string(), "permission": "bypassPermissions", "confirmed": true}),
        );
        assert_eq!(set["ok"], true, "{set}");
        assert_eq!(set["result"]["permissionMode"], "bypassPermissions");

        let (open, _) = rpc.handle_request(
            "req_perm_open",
            "sessions.open",
            json!({"sessionId": session_id.to_string()}),
        );
        assert_eq!(open["ok"], true, "{open}");
        assert_eq!(open["result"]["permissionMode"], "bypassPermissions");
        assert_eq!(
            state
                .runtime
                .session_permission_setting(&session_id)
                .unwrap()
                .map(blora_runtime::PermissionMode::as_str),
            Some("bypassPermissions")
        );

        let (bad, _) = rpc.handle_request(
            "req_perm_bad",
            "sessions.permission",
            json!({"sessionId": session_id.to_string(), "permission": "nope"}),
        );
        assert_eq!(bad["ok"], false);
    }
}

#[cfg(test)]
mod workspace_tests {
    use super::*;
    use crate::connector::ConnectorManager;
    use blora_runtime::Runtime;
    use blora_storage::SqliteStore;
    use std::sync::atomic::AtomicBool;
    use std::sync::{Arc, Mutex};

    fn state(dir: &std::path::Path) -> AppState {
        AppState {
            runtime: Arc::new(Runtime::new(SqliteStore::open_in_memory().unwrap())),
            workspace: dir.to_path_buf(),
            cancels: Arc::new(Mutex::new(HashMap::new())),
            require_auth: false,
            passport: None,
            device_attempts: Arc::new(Mutex::new(HashMap::new())),
            passport_sessions: Arc::new(Mutex::new(HashMap::new())),
            clients: Arc::new(Mutex::new(HashMap::new())),
            run_admission: Arc::new(Mutex::new(())),
            shutdown: None,
            control_token: None,
            daemon_mode: false,
            stopping: Arc::new(AtomicBool::new(false)),
            connector: ConnectorManager::new(dir.join("connector.json"), false),
        }
    }

    fn result(rpc: &mut RpcContext, method: &str, params: Value) -> Value {
        let (envelope, _) = rpc.handle_request("req_test", method, params);
        assert_eq!(envelope["ok"], true, "{envelope}");
        envelope["result"].clone()
    }

    fn error_code(rpc: &mut RpcContext, method: &str, params: Value) -> Value {
        let (envelope, _) = rpc.handle_request("req_test", method, params);
        assert_eq!(envelope["ok"], false, "{envelope}");
        envelope["error"]["code"].clone()
    }

    #[cfg(unix)]
    #[test]
    fn terminal_loopback_ws_orders_responses_before_events() {
        use crate::connector::transport::{SessionOutcome, run_ws_session};
        use std::net::TcpListener;
        use std::time::Duration;
        use tungstenite::Message;

        let dir = tempfile::tempdir().unwrap();
        let mut rpc = RpcContext::new(state(dir.path()), "conn_test".into(), "test".into());
        rpc.terminals = Some(Default::default());
        let session =
            result(&mut rpc, "sessions.create", json!({"workspace":dir.path()}))["sessionId"]
                .clone();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let client = std::thread::spawn(move || {
            assert!(matches!(
                run_ws_session(
                    &url,
                    "test",
                    &mut rpc,
                    &AtomicBool::new(false),
                    &|| {},
                    &|| {}
                ),
                SessionOutcome::Disconnected(_)
            ));
        });
        let (stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut ws = tungstenite::accept(stream).unwrap();
        let read = |ws: &mut tungstenite::WebSocket<std::net::TcpStream>| -> Value {
            serde_json::from_str(ws.read().unwrap().to_text().unwrap()).unwrap()
        };
        let send = |ws: &mut tungstenite::WebSocket<std::net::TcpStream>, msg: Value| {
            ws.send(Message::Text(msg.to_string().into())).unwrap()
        };
        let hello = read(&mut ws);
        send(
            &mut ws,
            json!({"type":"response","id":hello["id"],"ok":true,"result":{}}),
        );
        send(
            &mut ws,
            json!({"type":"request","id":"req_open","method":"terminal.open","params":{"sessionId":session,"cols":80,"rows":24}}),
        );
        let response = read(&mut ws);
        assert_eq!(response["id"], "req_open");
        let terminal = &response["result"]["terminalId"];
        assert!(terminal.is_string());
        send(
            &mut ws,
            json!({"type":"request","id":"req_close","method":"terminal.close","params":{"sessionId":session,"terminalId":terminal}}),
        );
        let mut acknowledged = false;
        loop {
            let msg = read(&mut ws);
            if msg["id"] == "req_close" {
                assert_eq!(msg["result"], json!({"ok":true}));
                acknowledged = true;
            } else if msg["event"] == "terminal.exit" {
                assert!(acknowledged);
                assert_eq!(msg["payload"]["terminalId"], *terminal);
                break;
            } else {
                assert_eq!(msg["event"], "terminal.output");
            }
        }
        ws.close(None).unwrap();
        client.join().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn terminal_pty_is_opt_in_scoped_and_interactive() {
        use base64::{Engine, engine::general_purpose::STANDARD};
        use std::time::{Duration, Instant};
        let dir = tempfile::tempdir().unwrap();
        let mut rpc = RpcContext::new(state(dir.path()), "conn_test".into(), "test".into());
        rpc.terminals = None;
        let advertises = |rpc: &RpcContext| {
            rpc.hello_params()["capabilities"]
                .as_array()
                .unwrap()
                .contains(&json!("terminal.pty"))
        };
        assert!(!advertises(&rpc));
        assert_eq!(
            error_code(&mut rpc, "terminal.open", json!({})),
            "unsupported_capability"
        );
        rpc.terminals = Some(Default::default());
        assert!(advertises(&rpc));
        let root = dir.path().join("sub");
        std::fs::create_dir(&root).unwrap();
        let session =
            result(&mut rpc, "sessions.create", json!({"workspace":root}))["sessionId"].clone();
        let other =
            result(&mut rpc, "sessions.create", json!({"workspace":root}))["sessionId"].clone();
        let open = json!({"sessionId":session,"cols":80,"rows":24});
        for (key, value) in [
            ("cols", json!(0)),
            ("rows", json!(501)),
            ("cwd", json!("/")),
            ("shell", json!("sh")),
            ("env", json!({})),
        ] {
            let mut bad = open.clone();
            bad[key] = value;
            assert_eq!(
                error_code(&mut rpc, "terminal.open", bad),
                "invalid_request"
            );
        }
        let (response, events) = rpc.handle_request("req_open", "terminal.open", open);
        assert!(events.is_empty());
        assert_eq!(response["ok"], true, "{response}");
        let id = &response["result"]["terminalId"];
        let owner = json!({"sessionId":session,"terminalId":id});
        let mut reconnect = RpcContext::new(rpc.app.clone(), "conn_test".into(), "test".into());
        reconnect.terminals = Some(Default::default());
        assert_eq!(
            error_code(&mut reconnect, "terminal.close", owner.clone()),
            "terminal_not_found"
        );
        assert_eq!(
            error_code(
                &mut rpc,
                "terminal.close",
                json!({"sessionId":other,"terminalId":id})
            ),
            "terminal_not_found"
        );
        let input = |data: &str| json!({"sessionId":session,"terminalId":id,"data":data});
        assert_eq!(
            error_code(&mut rpc, "terminal.input", input(&"x".repeat(16385))),
            "invalid_request"
        );
        assert_eq!(
            result(
                &mut rpc,
                "terminal.resize",
                json!({"sessionId":session,"terminalId":id,"cols":97,"rows":37})
            ),
            json!({"ok":true})
        );
        assert_eq!(
            result(
                &mut rpc,
                "terminal.input",
                input("test -t 0 && pwd && stty size && printf '\\377\\001'; exit 7\n")
            ),
            json!({"ok":true})
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut output = Vec::new();
        'poll: loop {
            assert!(Instant::now() < deadline, "PTY did not exit");
            for event in rpc.terminals.as_mut().unwrap().poll() {
                let payload = &event["payload"];
                assert_eq!(payload["sessionId"], session);
                assert_eq!(payload["terminalId"], *id);
                if event["event"] == "terminal.exit" {
                    assert_eq!(payload["exitCode"], 7);
                    break 'poll;
                }
                assert_eq!(event["event"], "terminal.output");
                output.extend(STANDARD.decode(payload["data"].as_str().unwrap()).unwrap());
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(output.windows(2).any(|w| w == [255, 1]));
        let text = String::from_utf8_lossy(&output);
        assert!(
            text.contains(root.canonicalize().unwrap().to_str().unwrap()) && text.contains("37 97"),
            "{text}"
        );
        assert!(rpc.terminals.as_mut().unwrap().poll().is_empty());
        assert_eq!(
            error_code(&mut rpc, "terminal.close", owner),
            "terminal_not_found"
        );
    }

    #[test]
    fn sidebar_methods_require_a_known_session_and_advertise_capabilities() {
        let dir = tempfile::tempdir().unwrap();
        let mut rpc = RpcContext::new(state(dir.path()), "conn_test".into(), "test".into());
        let hello = result(&mut rpc, "hello", json!({}));
        assert_eq!(hello, rpc.hello_params());
        for capability in [
            "files.read",
            "files.write",
            "processes.read",
            "processes.kill",
        ] {
            assert!(
                hello["capabilities"]
                    .as_array()
                    .unwrap()
                    .contains(&json!(capability))
            );
        }
        for method in [
            "files.list",
            "files.read",
            "files.write",
            "processes.list",
            "processes.output",
            "processes.kill",
        ] {
            assert_eq!(
                error_code(&mut rpc, method, json!({"sessionId":"bad"})),
                "invalid_request"
            );
            assert_eq!(
                error_code(&mut rpc, method, json!({"sessionId":"ses_missing"})),
                "session_not_found"
            );
        }
        assert_eq!(
            error_code(&mut rpc, "processes.spawn", json!({})),
            "unsupported_capability"
        );
        let id = result(&mut rpc, "sessions.create", json!({}))["sessionId"].clone();
        assert_eq!(
            result(&mut rpc, "processes.list", json!({"sessionId":id})),
            json!({"processes":[]})
        );
        for method in ["processes.output", "processes.kill"] {
            assert_eq!(
                error_code(&mut rpc, method, json!({"sessionId":id,"processId":"../1"})),
                "invalid_request"
            );
            assert_eq!(
                error_code(&mut rpc, method, json!({"sessionId":id,"processId":"1"})),
                "process_not_found"
            );
        }
    }

    #[test]
    fn files_are_scoped_and_writes_compare_revisions() {
        let dir = tempfile::tempdir().unwrap();
        let mut rpc = RpcContext::new(state(dir.path()), "conn_test".into(), "test".into());
        let root = dir.path().join("sub");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir(root.join("z")).unwrap();
        std::fs::write(root.join("a"), "hello").unwrap();
        std::fs::write(dir.path().join("outside"), "secret").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(dir.path(), root.join("link")).unwrap();
        let id =
            result(&mut rpc, "sessions.create", json!({"workspace":root}))["sessionId"].clone();
        assert_eq!(
            result(&mut rpc, "files.list", json!({"sessionId":id})),
            json!({"entries":[{"name":"z","directory":true},{"name":"a","directory":false}]})
        );
        for path in [
            "../outside",
            "/outside",
            ".git/config",
            "link/outside",
            ".blora/processes/x.log",
        ] {
            for method in ["files.list", "files.read", "files.write"] {
                assert_eq!(
                    error_code(
                        &mut rpc,
                        method,
                        json!({"sessionId":id,"path":path,"contents":"test","expectedRevision":"absent"})
                    ),
                    "invalid_request",
                    "{method}: {path}"
                );
            }
        }
        let read = result(&mut rpc, "files.read", json!({"sessionId":id,"path":"a"}));
        assert_eq!(read["contents"], "hello");
        let write = json!({"sessionId":id,"path":"a","contents":"changed","expectedRevision":read["revision"]});
        let written = result(&mut rpc, "files.write", write.clone());
        assert_eq!(written["written"], true);
        assert_ne!(written["revision"], read["revision"]);
        assert_eq!(
            error_code(&mut rpc, "files.write", write),
            "revision_conflict"
        );
        assert_eq!(
            error_code(
                &mut rpc,
                "files.write",
                json!({"sessionId":id,"path":"a","contents":""})
            ),
            "invalid_request"
        );
        assert_eq!(std::fs::read_to_string(root.join("a")).unwrap(), "changed");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("outside")).unwrap(),
            "secret"
        );
    }

    #[test]
    fn workspaces_roundtrip_and_session_mode_switch() {
        let dir = tempfile::tempdir().unwrap();
        let app = state(dir.path());
        let mut rpc = RpcContext::new(app.clone(), "conn_test".to_owned(), "test".to_owned());
        let listed = result(&mut rpc, "workspaces.list", json!({}));
        assert!(
            listed["workspaces"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["path"] == dir.path().display().to_string())
        );

        let sub = dir.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        let added = result(
            &mut rpc,
            "workspaces.add",
            json!({"path": sub.display().to_string()}),
        );
        let workspace_id = added["id"].as_str().unwrap().to_owned();
        assert!(workspace_id.starts_with("ws_"));

        let created = result(
            &mut rpc,
            "sessions.create",
            json!({"title": "work", "workspaceId": workspace_id, "mode": "work"}),
        );
        assert_eq!(created["mode"], "work");
        let session_id = SessionId::parse(created["sessionId"].as_str().unwrap()).unwrap();
        let projection = app.runtime.show_session(&session_id).unwrap();
        assert_eq!(projection.session.unwrap().mode, Mode::Work);

        app.runtime
            .append_event(
                &session_id,
                None,
                blora_events::KnownPayload::PlanUpdated(blora_events::PlanUpdated {
                    steps: vec![
                        blora_events::PlanStep {
                            title: "inspect".to_owned(),
                            status: "done".to_owned(),
                        },
                        blora_events::PlanStep {
                            title: "fix".to_owned(),
                            status: "in_progress".to_owned(),
                        },
                    ],
                    note: Some("focus".to_owned()),
                }),
            )
            .unwrap();
        let reopened = result(
            &mut rpc,
            "sessions.open",
            json!({"sessionId": session_id.to_string()}),
        );
        assert_eq!(reopened["plan"]["steps"][1]["title"], "fix");
        assert_eq!(reopened["plan"]["steps"][1]["status"], "in_progress");
        assert_eq!(reopened["plan"]["note"], "focus");

        let switched = result(
            &mut rpc,
            "sessions.mode",
            json!({"sessionId": session_id.to_string(), "mode": "agent"}),
        );
        assert_eq!(switched["mode"], "agent");
        let opened = result(
            &mut rpc,
            "sessions.open",
            json!({"sessionId": session_id.to_string()}),
        );
        assert_eq!(opened["mode"], "agent");
        assert_eq!(opened["workspaceId"].as_str(), Some(workspace_id.as_str()));
    }

    #[test]
    fn workspaces_add_rejects_paths_outside_the_allowed_root() {
        let dir = tempfile::tempdir().unwrap();
        let app = state(dir.path());
        let mut rpc = RpcContext::new(app, "conn_test".to_owned(), "test".to_owned());
        let outside = dir.path().parent().unwrap().display().to_string();
        let (envelope, _) =
            rpc.handle_request("req_test", "workspaces.add", json!({"path": outside}));
        assert_eq!(envelope["ok"], false);
        assert_eq!(envelope["error"]["code"], "invalid_request");
    }

    #[test]
    fn workspaces_browse_lists_directories_and_marks_the_default() {
        let dir = tempfile::tempdir().unwrap();
        let app = state(dir.path());
        let mut rpc = RpcContext::new(app, "conn_test".to_owned(), "test".to_owned());
        let sub = dir.path().join("sub");
        std::fs::create_dir(&sub).unwrap();
        std::fs::write(dir.path().join("notes.txt"), "x").unwrap();

        let browsed = result(&mut rpc, "workspaces.browse", json!({}));
        let canonical = dir.path().canonicalize().unwrap();
        assert_eq!(browsed["path"], canonical.display().to_string());
        assert_eq!(browsed["default"], canonical.display().to_string());
        assert!(browsed["parent"].is_null());
        let entries = browsed["entries"].as_array().unwrap();
        assert!(entries.iter().any(|entry| entry["name"] == "sub"));
        assert!(!entries.iter().any(|entry| entry["name"] == "notes.txt"));

        let nested = result(
            &mut rpc,
            "workspaces.browse",
            json!({"path": sub.display().to_string()}),
        );
        assert_eq!(
            nested["path"],
            sub.canonicalize().unwrap().display().to_string()
        );
        assert_eq!(nested["parent"], canonical.display().to_string());

        let listed = result(&mut rpc, "workspaces.list", json!({}));
        assert_eq!(
            listed["defaultId"],
            workspace_id(&canonical.display().to_string())
        );
        assert!(
            listed["workspaces"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["default"] == true)
        );
    }
}
