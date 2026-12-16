// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Run request decoding and registry-facing RPC actions.

use super::*;
use blora_sdk::{AttachmentRef, PermissionMode, RunRequest, SdkError};
use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

const COMPLETED_RUN_RETENTION: usize = 128;

#[derive(Clone)]
pub(super) struct RunRegistry {
    entries: Arc<Mutex<HashMap<String, RunEntry>>>,
    finished: Arc<Mutex<VecDeque<String>>>,
}

struct RunEntry {
    cancel: CancelToken,
    outcome: Arc<Mutex<Option<Value>>>,
    signal: Arc<(Mutex<bool>, Condvar)>,
    finished: Arc<std::sync::atomic::AtomicBool>,
}

impl Default for RunRegistry {
    fn default() -> Self {
        Self {
            entries: Arc::new(Mutex::new(HashMap::new())),
            finished: Arc::new(Mutex::new(VecDeque::new())),
        }
    }
}

impl RunRegistry {
    fn insert(&self, id: String, cancel: CancelToken) -> RunCompletion {
        let completion = RunCompletion::new();
        self.entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(
                id,
                RunEntry {
                    cancel,
                    outcome: completion.outcome.clone(),
                    signal: completion.signal.clone(),
                    finished: completion.finished.clone(),
                },
            );
        completion
    }

    fn wait_handle(&self, id: &str) -> Option<RunCompletion> {
        self.entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(id)
            .map(|entry| RunCompletion {
                outcome: entry.outcome.clone(),
                signal: entry.signal.clone(),
                finished: entry.finished.clone(),
            })
    }

    fn finish(&self, id: &str, completion: &RunCompletion, outcome: Value) {
        *completion
            .outcome
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(outcome);
        completion
            .finished
            .store(true, std::sync::atomic::Ordering::SeqCst);
        {
            let mut finished = self
                .finished
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            finished.push_back(id.to_owned());
            while finished.len() > COMPLETED_RUN_RETENTION {
                if let Some(expired) = finished.pop_front() {
                    self.entries
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .remove(&expired);
                }
            }
        }
        let (lock, cv) = &*completion.signal;
        *lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = true;
        cv.notify_all();
    }

    fn cancel(&self, id: &str) -> bool {
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(entry) = entries.get(id) else {
            return false;
        };
        entry.cancel.cancel();
        true
    }

    pub(super) fn cancel_all(&self) {
        let entries = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for entry in entries.values() {
            entry.cancel.cancel();
        }
    }

    pub(super) fn has_active(&self) -> bool {
        self.entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .any(|entry| !entry.finished.load(std::sync::atomic::Ordering::SeqCst))
    }
}

struct RunCompletion {
    outcome: Arc<Mutex<Option<Value>>>,
    signal: Arc<(Mutex<bool>, Condvar)>,
    finished: Arc<std::sync::atomic::AtomicBool>,
}

impl RunCompletion {
    fn new() -> Self {
        Self {
            outcome: Arc::new(Mutex::new(None)),
            signal: Arc::new((Mutex::new(false), Condvar::new())),
            finished: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }
    }
}

pub(super) fn parse_request(params: &Value) -> std::result::Result<RunRequest, Value> {
    let prompt = params
        .get("prompt")
        .and_then(Value::as_str)
        .ok_or_else(|| rpc_error(-32001, "invalid_config", "prompt is required"))?;
    if prompt.len() > 1024 * 1024 {
        return Err(rpc_error(-32001, "invalid_config", "prompt exceeds 1 MiB"));
    }
    let mut request = RunRequest::new(prompt);
    if let Some(model) = params.get("model").and_then(Value::as_str) {
        request.model = Some(model.to_owned());
    }
    if let Some(turns) = params.get("maxTurns").and_then(Value::as_u64) {
        request.max_turns = Some(
            u32::try_from(turns)
                .map_err(|_| rpc_error(-32001, "invalid_config", "maxTurns exceeds u32"))?,
        );
    }
    if let Some(schema) = params.get("outputSchema").filter(|value| !value.is_null()) {
        request.output_schema = Some(schema.clone());
    }
    if let Some(permission) = params.get("permission").and_then(Value::as_str) {
        request.permission = Some(
            PermissionMode::parse(permission)
                .ok_or_else(|| rpc_error(-32001, "invalid_config", "invalid permission"))?,
        );
    }
    if let Some(attachments) = params.get("attachments").filter(|value| !value.is_null()) {
        request.attachments = serde_json::from_value::<Vec<AttachmentRef>>(attachments.clone())
            .map_err(|error| rpc_error(-32001, "invalid_config", &error.to_string()))?;
    }
    Ok(request)
}

impl Server {
    pub(super) fn run_start(&mut self, params: Value) -> std::result::Result<Value, Value> {
        let id = session_id(&params)?;
        let session = self.agent()?.open_session(&id).map_err(sdk_error)?;
        let request = parse_request(&params)?;
        let handle = session.run_with(request).map_err(sdk_error)?;
        let run_id = handle.id().to_string();
        let start_sequence = handle.start_sequence();
        let cancel = handle.cancel_token();
        let events = handle.events();
        let event_session = session.clone();
        let completion = self.runs.insert(run_id.clone(), cancel);
        let rpc = self.rpc.clone();
        let runs = self.runs.clone();
        let run_key = run_id.clone();
        let manual_approval = self.manual_approval;
        let manual_input = self.manual_input;
        std::thread::spawn(move || {
            let mut stream = events;
            let mut cursor = start_sequence;
            loop {
                match stream.next_event() {
                    Ok(Some(event)) => {
                        cursor = cursor.max(event.sequence);
                        rpc.write(
                            json!({"jsonrpc":"2.0","method":"event","params":{"event":event}}),
                        );
                        write_decision(&rpc, &event, manual_approval, manual_input);
                    }
                    Ok(None) => break,
                    Err(_) => {
                        let latest = event_session.last_sequence().unwrap_or(cursor);
                        let mut missed = event_session.events_from(cursor);
                        while let Ok(Some(event)) = missed.next_timeout(Duration::from_millis(0)) {
                            cursor = cursor.max(event.sequence);
                            rpc.write(
                                json!({"jsonrpc":"2.0","method":"event","params":{"event":event}}),
                            );
                            write_decision(&rpc, &event, manual_approval, manual_input);
                        }
                        rpc.write(json!({"jsonrpc":"2.0","method":"stream.lagged","params":{"sessionId":event_session.id().to_string(),"lastDeliveredSequence":cursor,"latestSequence":latest}}));
                        break;
                    }
                }
            }
            let final_result = handle.wait();
            let payload = match final_result {
                Ok(outcome) => outcome_json(&outcome),
                Err(error) => {
                    json!({"runId":run_key,"status":if matches!(error,SdkError::Kernel(blora_types::BloraError::Cancelled)){"cancelled"}else{"failed"},"error":error.to_string()})
                }
            };
            rpc.write(json!({"jsonrpc":"2.0","method":"run.finished","params":payload}));
            runs.finish(&run_key, &completion, payload);
        });
        Ok(json!({"runId":run_id,"startSequence":start_sequence}))
    }

    pub(super) fn run_api_wait_async(&self, id: Value, params: Value) {
        let Some(run_id) = params
            .get("runId")
            .and_then(Value::as_str)
            .map(str::to_owned)
        else {
            self.write(json!({"jsonrpc":"2.0","id":id,"error":rpc_error(-32001,"invalid_config","runId is required")}));
            return;
        };
        let timeout = params
            .get("timeoutMs")
            .and_then(Value::as_u64)
            .map_or(Duration::from_secs(300), Duration::from_millis);
        let Some(completion) = self.runs.wait_handle(&run_id) else {
            self.write(
                json!({"jsonrpc":"2.0","id":id,"error":rpc_error(-32003,"run_not_found",&run_id)}),
            );
            return;
        };
        let rpc = self.rpc.clone();
        std::thread::spawn(move || {
            let RunCompletion {
                outcome, signal, ..
            } = completion;
            let (lock, cv) = &*signal;
            let mut done = lock
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let started = Instant::now();
            let mut timeouted = false;
            while !*done {
                let remaining = timeout.saturating_sub(started.elapsed());
                if remaining.is_zero() {
                    timeouted = true;
                    break;
                }
                let (next, result) = cv
                    .wait_timeout(done, remaining)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                done = next;
                if result.timed_out() && !*done {
                    timeouted = true;
                    break;
                }
            }
            drop(done);
            let result = if timeouted {
                Err(rpc_error(-32014, "invalid_state", "run.wait timed out"))
            } else {
                outcome
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .as_ref()
                    .cloned()
                    .ok_or_else(|| rpc_error(-32003, "run_not_found", "run outcome unavailable"))
            };
            let response = match result {
                Ok(value) => json!({"jsonrpc":"2.0","id":id,"result":value}),
                Err(error) => json!({"jsonrpc":"2.0","id":id,"error":error}),
            };
            rpc.write(response);
        });
    }

    pub(super) fn run_steer_request(&mut self, params: Value) -> std::result::Result<Value, Value> {
        let session = self.session_from(&params)?;
        let message = params
            .get("message")
            .and_then(Value::as_str)
            .ok_or_else(|| rpc_error(-32001, "invalid_config", "message is required"))?;
        session.steer(message).map_err(sdk_error)?;
        Ok(json!({}))
    }

    pub(super) fn cancel_run(&mut self, run_id: &str) -> std::result::Result<Value, Value> {
        if !self.runs.cancel(run_id) {
            return Err(rpc_error(-32003, "run_not_found", run_id));
        }
        Ok(json!({"cancelled":true}))
    }
}

fn write_decision(
    rpc: &RpcHost,
    event: &blora_sdk::EventEnvelope,
    manual_approval: bool,
    manual_input: bool,
) {
    let params = match event.event_type.as_str() {
        "approval.requested" if manual_approval => json!({
            "approvalId": event.payload["approval_id"], "capability": event.payload["capability"],
            "summary": event.payload["summary"], "policyVersion": event.payload["policy_version"],
            "sessionId": event.session_id, "runId": event.run_id, "timeoutMs": 300_000,
        }),
        "input.requested" if manual_input => json!({
            "requestId": event.payload["request_id"], "question": event.payload["question"],
            "options": event.payload["options"], "questions": event.payload.get("questions").cloned().unwrap_or_else(|| json!([])),
            "sessionId": event.session_id, "runId": event.run_id, "timeoutMs": 300_000,
        }),
        _ => return,
    };
    rpc.write(json!({"jsonrpc":"2.0", "method":event.event_type, "params":params}));
}

#[cfg(test)]
mod tests {
    use super::parse_request;
    use serde_json::json;

    #[test]
    fn parses_run_options_and_rejects_invalid_bounds() {
        let request = parse_request(&json!({
            "prompt":"hello",
            "model":"model-x",
            "maxTurns":12,
            "outputSchema":{"type":"object"},
            "permission":"read-only",
            "attachments":[]
        }))
        .unwrap();
        assert_eq!(request.prompt, "hello");
        assert_eq!(request.model.as_deref(), Some("model-x"));
        assert_eq!(request.max_turns, Some(12));
        assert!(request.output_schema.is_some());
        assert!(request.attachments.is_empty());

        assert_eq!(
            parse_request(&json!({})).unwrap_err()["message"],
            "prompt is required"
        );
        assert_eq!(
            parse_request(&json!({"prompt":"x","maxTurns":4294967296_u64})).unwrap_err()["message"],
            "maxTurns exceeds u32"
        );
        assert_eq!(
            parse_request(&json!({"prompt":"x","permission":"invalid"})).unwrap_err()["message"],
            "invalid permission"
        );
    }
}
