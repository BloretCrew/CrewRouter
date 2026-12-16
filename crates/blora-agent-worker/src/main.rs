// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! A bounded Agent loop, not an alternate configuration of the local harness.
//! Runtime's provider discovery, workspace/storage, hooks, and tool registry
//! all carry ambient authority; this worker shares only its model/event types.

mod sandbox;

use std::collections::HashSet;
use std::io::{self, BufRead, Write};
use std::process::ExitCode;

use blora_events::{
    AssistantDelta, AssistantMessageCompleted, KnownPayload, ModelRequested,
    ModelResponseCompleted, ToolCompleted, ToolOutput, ToolRequested, ToolStarted,
};
use blora_model::{ChatMessage, ToolCall};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const PROTOCOL: u32 = 1;
const MAX_FRAME: usize = 1024 * 1024;
const MAX_TURNS: u32 = 32;
const MAX_TOOLS: usize = 64;
const MAX_CALLS: usize = 16;
type Result<T> = std::result::Result<T, &'static str>;

const fn default_turns() -> u32 {
    8
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum HostFrame {
    Start {
        protocol: u32,
        model: String,
        #[serde(default)]
        system_prompt: String,
        prompt: String,
        #[serde(default = "default_turns")]
        max_turns: u32,
        #[serde(default)]
        tools: Vec<Tool>,
        #[serde(default)]
        messages: Vec<Message>,
    },
    ModelResult {
        id: u32,
        #[serde(default)]
        text: String,
        #[serde(default)]
        tool_calls: Vec<Call>,
    },
    ToolResult {
        id: u32,
        output: String,
        #[serde(default)]
        is_error: bool,
    },
    CallbackError {
        id: u32,
        #[serde(rename = "message")]
        _message: String,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Tool {
    name: String,
    description: String,
    input_schema: Value,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Call {
    id: String,
    name: String,
    input: Value,
}

impl Call {
    fn validate(&self) -> Result<()> {
        if self.id.is_empty()
            || self.id.len() > 128
            || !valid_name(&self.name)
            || !self.input.is_object()
        {
            return Err("invalid tool call");
        }
        Ok(())
    }

    fn canonical(&self) -> ToolCall {
        ToolCall {
            id: self.id.clone(),
            name: self.name.clone(),
            arguments: self.input.to_string(),
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Message {
    role: String,
    #[serde(default)]
    content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    tool_calls: Vec<Call>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tool_call_id: Option<String>,
}

impl Message {
    fn into_canonical(self) -> ChatMessage {
        match self.role.as_str() {
            "assistant" => ChatMessage::assistant(
                Some(self.content),
                self.tool_calls.iter().map(Call::canonical).collect(),
            ),
            "tool" => ChatMessage::tool_result(
                self.tool_call_id.expect("validated tool message"),
                self.content,
            ),
            _ => ChatMessage::text(&self.role, self.content),
        }
    }

    fn from_canonical(message: &ChatMessage) -> Result<Self> {
        Ok(Self {
            role: message.role.clone(),
            content: message.content.clone().unwrap_or_default(),
            tool_calls: message
                .tool_calls
                .iter()
                .flatten()
                .map(|call| {
                    Ok(Call {
                        id: call.id.clone(),
                        name: call.name.clone(),
                        input: serde_json::from_str(&call.arguments)
                            .map_err(|_| "invalid stored tool call")?,
                    })
                })
                .collect::<Result<_>>()?,
            tool_call_id: message.tool_call_id.clone(),
        })
    }
}

#[derive(Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum WorkerFrame<'a> {
    Ready {
        protocol: u32,
    },
    Event {
        event: Value,
    },
    ModelRequest {
        id: u32,
        model: &'a str,
        messages: &'a [Message],
        tools: &'a [Tool],
    },
    ToolRequest {
        id: u32,
        name: &'a str,
        input: &'a Value,
        tool_call_id: &'a str,
    },
    Done {
        text: &'a str,
        messages: &'a [Message],
    },
    Error {
        message: &'static str,
    },
}

struct Ipc<R, W> {
    input: R,
    output: W,
    id: u32,
}

impl<R: BufRead, W: Write> Ipc<R, W> {
    fn next_id(&mut self) -> u32 {
        self.id += 1;
        self.id
    }

    fn read(&mut self) -> Result<HostFrame> {
        let mut frame = Vec::new();
        loop {
            let chunk = self.input.fill_buf().map_err(|_| "IPC read failed")?;
            if chunk.is_empty() {
                return Err("IPC input closed before a complete frame");
            }
            let end = chunk.iter().position(|&byte| byte == b'\n');
            let n = end.unwrap_or(chunk.len());
            if frame.len() + n >= MAX_FRAME {
                return Err("IPC frame exceeds 1 MiB");
            }
            frame.extend_from_slice(&chunk[..n]);
            self.input.consume(n + usize::from(end.is_some()));
            if end.is_some() {
                return serde_json::from_slice(&frame).map_err(|_| "invalid IPC frame");
            }
        }
    }

    fn send(&mut self, frame: WorkerFrame<'_>) -> Result<()> {
        let mut bytes = serde_json::to_vec(&frame).map_err(|_| "IPC serialization failed")?;
        if bytes.len() >= MAX_FRAME {
            return Err("IPC frame exceeds 1 MiB");
        }
        bytes.push(b'\n');
        self.output
            .write_all(&bytes)
            .and_then(|()| self.output.flush())
            .map_err(|_| "IPC write failed")
    }

    fn event(&mut self, payload: KnownPayload) -> Result<()> {
        self.send(WorkerFrame::Event {
            event: json!({
                "type": payload.event_type(),
                "payload": payload.to_value().map_err(|_| "invalid event payload")?,
            }),
        })
    }
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

/// Accept only completed turns and already-resolved, correctly ordered tool
/// calls. Historical calls are inert; they are never dispatched by the worker.
fn validate_history(messages: &[Message]) -> Result<()> {
    let mut remaining = messages.iter();
    while let Some(user) = remaining.next() {
        if user.role != "user" || !user.tool_calls.is_empty() || user.tool_call_id.is_some() {
            return Err("invalid prior transcript");
        }
        loop {
            let assistant = remaining.next().ok_or("incomplete prior transcript")?;
            if assistant.role != "assistant"
                || assistant.tool_call_id.is_some()
                || assistant.tool_calls.len() > MAX_CALLS
            {
                return Err("invalid prior transcript");
            }
            if assistant.tool_calls.is_empty() {
                break;
            }
            let mut ids = HashSet::new();
            for call in &assistant.tool_calls {
                call.validate()?;
                if !ids.insert(&call.id) {
                    return Err("duplicate tool call ID");
                }
                let result = remaining.next().ok_or("incomplete prior transcript")?;
                if result.role != "tool"
                    || !result.tool_calls.is_empty()
                    || result.tool_call_id.as_ref() != Some(&call.id)
                {
                    return Err("invalid prior tool result");
                }
            }
        }
    }
    Ok(())
}

fn run<R: BufRead, W: Write>(ipc: &mut Ipc<R, W>) -> Result<()> {
    let HostFrame::Start {
        protocol,
        model,
        system_prompt,
        prompt,
        max_turns,
        tools,
        messages,
    } = ipc.read()?
    else {
        return Err("expected start frame");
    };
    if protocol != PROTOCOL
        || model.trim().is_empty()
        || prompt.trim().is_empty()
        || !(1..=MAX_TURNS).contains(&max_turns)
    {
        return Err("invalid worker configuration");
    }
    if tools.len() > MAX_TOOLS {
        return Err("too many tool declarations");
    }
    let mut allowed = HashSet::new();
    for tool in &tools {
        if !valid_name(&tool.name)
            || !tool.input_schema.is_object()
            || !allowed.insert(tool.name.as_str())
        {
            return Err("invalid or duplicate tool declaration");
        }
    }
    validate_history(&messages)?;
    let mut messages: Vec<_> = messages.into_iter().map(Message::into_canonical).collect();
    let system = (!system_prompt.is_empty()).then(|| ChatMessage::text("system", system_prompt));
    messages.push(ChatMessage::text("user", prompt));

    for turn in 1..=max_turns {
        let wire_messages = system
            .iter()
            .chain(&messages)
            .map(Message::from_canonical)
            .collect::<Result<Vec<_>>>()?;
        ipc.event(KnownPayload::ModelRequested(ModelRequested {
            provider: "host".into(),
            model: model.clone(),
        }))?;
        let id = ipc.next_id();
        // No tools are offered on the final model turn: never begin a side-effecting
        // batch when there is no model budget left to consume the results.
        let offered = if turn < max_turns { &tools[..] } else { &[] };
        ipc.send(WorkerFrame::ModelRequest {
            id,
            model: &model,
            messages: &wire_messages,
            tools: offered,
        })?;
        let (text, calls) = match ipc.read()? {
            HostFrame::ModelResult {
                id: reply,
                text,
                tool_calls,
            } if reply == id => (text, tool_calls),
            HostFrame::CallbackError { id: reply, .. } if reply == id => {
                return Err("host model callback failed");
            }
            _ => return Err("unexpected IPC response to model request"),
        };
        if calls.len() > MAX_CALLS {
            return Err("too many tool calls");
        }
        let mut ids = HashSet::new();
        for call in &calls {
            call.validate()?;
            if !ids.insert(&call.id) {
                return Err("duplicate tool call ID");
            }
            if !allowed.contains(call.name.as_str()) {
                return Err("model requested an undeclared tool");
            }
        }
        if turn == max_turns && !calls.is_empty() {
            return Err("maximum model turns reached");
        }
        ipc.event(KnownPayload::ModelResponseCompleted(
            ModelResponseCompleted {
                finish_reason: Some(
                    if calls.is_empty() {
                        "stop"
                    } else {
                        "tool_calls"
                    }
                    .into(),
                ),
            },
        ))?;
        if !text.is_empty() {
            ipc.event(KnownPayload::AssistantDelta(AssistantDelta {
                text: text.clone(),
            }))?;
            ipc.event(KnownPayload::AssistantMessageCompleted(
                AssistantMessageCompleted {
                    text: text.clone(),
                    ..AssistantMessageCompleted::default()
                },
            ))?;
        }
        messages.push(ChatMessage::assistant(
            Some(text.clone()),
            calls.iter().map(Call::canonical).collect(),
        ));
        if calls.is_empty() {
            let transcript = messages
                .iter()
                .map(Message::from_canonical)
                .collect::<Result<Vec<_>>>()?;
            return ipc.send(WorkerFrame::Done {
                text: &text,
                messages: &transcript,
            });
        }
        for call in calls {
            ipc.event(KnownPayload::ToolRequested(ToolRequested {
                tool: call.name.clone(),
                arguments: call.input.clone(),
                call_id: Some(call.id.clone()),
            }))?;
            ipc.event(KnownPayload::ToolStarted(ToolStarted {
                tool: call.name.clone(),
                call_id: Some(call.id.clone()),
            }))?;
            let id = ipc.next_id();
            ipc.send(WorkerFrame::ToolRequest {
                id,
                name: &call.name,
                input: &call.input,
                tool_call_id: &call.id,
            })?;
            let (output, is_error) = match ipc.read()? {
                HostFrame::ToolResult {
                    id: reply,
                    output,
                    is_error,
                } if reply == id => (output, is_error),
                HostFrame::CallbackError { id: reply, .. } if reply == id => {
                    return Err("host tool callback failed");
                }
                _ => return Err("unexpected IPC response to tool request"),
            };
            ipc.event(KnownPayload::ToolOutput(ToolOutput {
                text: output.clone(),
                call_id: Some(call.id.clone()),
                truncated: false,
                ..ToolOutput::default()
            }))?;
            ipc.event(KnownPayload::ToolCompleted(ToolCompleted {
                tool: call.name,
                ok: !is_error,
                call_id: Some(call.id.clone()),
            }))?;
            messages.push(ChatMessage::tool_result(call.id, output));
        }
    }
    Err("maximum model turns reached")
}

fn main() -> ExitCode {
    if std::env::args_os().len() != 1 || std::env::vars_os().next().is_some() {
        eprintln!("worker requires no arguments and an empty environment");
        return ExitCode::FAILURE;
    }
    if let Err(error) = sandbox::enter() {
        eprintln!("worker sandbox unavailable: {error}");
        return ExitCode::FAILURE;
    }
    let mut ipc = Ipc {
        input: io::stdin().lock(),
        output: io::stdout().lock(),
        id: 0,
    };
    if ipc.send(WorkerFrame::Ready { protocol: PROTOCOL }).is_err() {
        return ExitCode::FAILURE;
    }
    if let Err(message) = run(&mut ipc) {
        let _ = ipc.send(WorkerFrame::Error { message });
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}
