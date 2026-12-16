// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Pure helpers and bounded artifact utilities for run coordination.

use blora_model::{
    ChatMessage, Completion, CompletionRequest, Provider, StreamEvent, ToolDeclaration,
};
use blora_session::SessionProjection;
use blora_tools::ToolRegistry;
use blora_types::{BloraError, CancelToken, Mode, Result};
use serde_json::{Value, json};

/// Parse model-supplied tool arguments. Empty input means no arguments. A parse
/// failure becomes an explanation the model can act on.
pub(super) fn parse_tool_arguments(raw: &str) -> std::result::Result<Value, String> {
    if raw.trim().is_empty() {
        return Ok(json!({}));
    }
    match serde_json::from_str::<Value>(raw) {
        Ok(value @ Value::Object(_)) => Ok(value),
        Ok(other) => Err(format!(
            "invalid tool arguments: expected a JSON object, got {}. Call the tool again with an object matching its schema.",
            match other {
                Value::Array(_) => "an array",
                Value::String(_) => "a string",
                Value::Number(_) => "a number",
                Value::Bool(_) => "a boolean",
                _ => "null",
            }
        )),
        Err(err) => {
            let excerpt: String = raw.chars().take(300).collect();
            Err(format!(
                "invalid tool arguments: {err}. Received: {excerpt}{}\nCall the tool again with valid JSON. For long file contents, prefer several smaller apply_patch edits.",
                if raw.chars().count() > 300 { "…" } else { "" }
            ))
        }
    }
}

/// Checklist text for the environment fragment, or `None` when there is no plan
/// or every step is done.
pub(super) fn render_plan(projection: &SessionProjection) -> Option<String> {
    if projection.plan.is_empty() || projection.plan.iter().all(|step| step.status == "done") {
        return None;
    }
    let mut out = String::new();
    for step in &projection.plan {
        let mark = match step.status.as_str() {
            "done" => "[x]",
            "in_progress" => "[>]",
            _ => "[ ]",
        };
        out.push_str(&format!("{mark} {}\n", step.title));
    }
    if let Some(note) = &projection.plan_note {
        out.push_str(&format!("Note: {note}\n"));
    }
    Some(out)
}

pub(super) struct SharedProvider(pub(super) std::sync::Arc<dyn Provider>);

impl Provider for SharedProvider {
    fn name(&self) -> &str {
        self.0.name()
    }

    fn default_model(&self) -> Option<&str> {
        self.0.default_model()
    }

    fn complete(
        &self,
        request: &CompletionRequest,
        cancel: &CancelToken,
        on_event: &mut dyn FnMut(StreamEvent) -> Result<()>,
    ) -> Result<Completion> {
        self.0.complete(request, cancel, on_event)
    }
}

pub(super) fn validate_json(schema: &Value, value: &Value) -> Result<()> {
    if let Some(kind) = schema.get("type").and_then(Value::as_str) {
        validate_json_type(kind, value)?;
    }
    if let Some(required) = schema.get("required").and_then(Value::as_array) {
        for key in required.iter().filter_map(Value::as_str) {
            if value.get(key).is_none() {
                return Err(BloraError::Other(format!(
                    "structured output missing required field: {key}"
                )));
            }
        }
    }
    if let Some(properties) = schema.get("properties").and_then(Value::as_object) {
        for (key, property) in properties {
            if let Some(field) = value.get(key) {
                validate_json(property, field)?;
            }
        }
    }
    if let Some(items) = schema.get("items") {
        if let Some(array) = value.as_array() {
            for item in array {
                validate_json(items, item)?;
            }
        }
    }
    Ok(())
}

fn validate_json_type(kind: &str, value: &Value) -> Result<()> {
    let ok = match kind {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "integer" => value.as_i64().is_some() || value.as_u64().is_some(),
        "number" => value.is_number(),
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        _ => true,
    };
    if ok {
        Ok(())
    } else {
        Err(BloraError::Other(format!(
            "structured output field has wrong type: expected {kind}"
        )))
    }
}

pub(super) fn artifact_ext(kind: &str) -> &'static str {
    match kind {
        "markdown" => "md",
        "html" => "html",
        "json" => "json",
        "csv" => "csv",
        "image" => "png",
        _ => "txt",
    }
}

pub(super) fn artifact_mime(kind: &str) -> &'static str {
    match kind {
        "markdown" => "text/markdown",
        "html" => "text/html",
        "json" => "application/json",
        "csv" => "text/csv",
        "image" => "image/png",
        _ => "text/plain",
    }
}

pub(super) fn declared_tools(mode: Mode, read_only: bool, plan_mode: bool) -> Vec<ToolDeclaration> {
    ToolRegistry::specs_for(mode)
        .into_iter()
        .filter(|spec| {
            (!read_only || spec.read_only)
                && (!plan_mode
                    || spec.read_only
                    || matches!(spec.name, "exit_plan_mode" | "ask_user"))
        })
        .map(|spec| ToolDeclaration {
            name: spec.name.to_owned(),
            description: spec.description.to_owned(),
            parameters: spec.parameters,
        })
        .collect()
}

pub(super) fn runtime_handled_tool(name: &str) -> bool {
    matches!(
        name,
        "web_fetch"
            | "web_search"
            | "recall"
            | "update_plan"
            | "shell"
            | "ask_user"
            | "session_search"
            | "tool_search"
            | "mcp_list_resources"
            | "mcp_read_resource"
            | "mcp_list_prompts"
            | "mcp_get_prompt"
            | "enter_plan_mode"
            | "exit_plan_mode"
            | "artifact"
            | "schedule"
            | "subagent"
            | "agent_message"
            | "handoff"
            | "delegate"
            | "structured_output"
            | "present_ui"
            | "goal"
            | "team"
            | "team_task"
            | "workflow"
            | "execute_code"
            | "git_worktree"
    )
}

#[cfg(test)]
mod runtime_handled_tests {
    #[test]
    fn agent_message_is_dispatched_by_runtime() {
        assert!(super::runtime_handled_tool("agent_message"));
    }
}

/// Keep at most this many spilled tool outputs per workspace.
const MAX_SPILLED_OUTPUTS: usize = 50;

/// Persist an oversized tool result under `.blora/tool-output/` so the model
/// can page through it with `read_file`. Returns the workspace-relative path.
/// Best-effort: any IO failure just means the result stays truncated.
pub(super) fn spill_tool_output(workspace: &str, call_id: &str, text: &str) -> Option<String> {
    let safe: String = call_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(80)
        .collect();
    if safe.is_empty() {
        return None;
    }
    let dir = std::path::Path::new(workspace).join(".blora/tool-output");
    std::fs::create_dir_all(&dir).ok()?;
    let name = format!("{safe}.txt");
    std::fs::write(dir.join(&name), text).ok()?;
    prune_spilled_outputs(&dir);
    Some(format!(".blora/tool-output/{name}"))
}

fn prune_spilled_outputs(dir: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(std::time::SystemTime, std::path::PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let meta = entry.metadata().ok()?;
            meta.is_file().then(|| {
                (
                    meta.modified().unwrap_or(std::time::UNIX_EPOCH),
                    entry.path(),
                )
            })
        })
        .collect();
    if files.len() <= MAX_SPILLED_OUTPUTS {
        return;
    }
    let excess = files.len() - MAX_SPILLED_OUTPUTS;
    files.sort();
    for (_, path) in files.into_iter().take(excess) {
        let _ = std::fs::remove_file(path);
    }
}

/// Sleep in small slices so a cancel request interrupts a long backoff.
/// Returns true when cancelled.
pub(super) fn sleep_cancellable(total: std::time::Duration, cancel: &CancelToken) -> bool {
    let started = std::time::Instant::now();
    while started.elapsed() < total {
        if cancel.is_cancelled() {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    cancel.is_cancelled()
}

pub(super) fn wall_clock_exceeded(started: std::time::Instant, max_secs: Option<u64>) -> bool {
    let max = max_secs.unwrap_or(900);
    max > 0 && started.elapsed().as_secs() > max
}

const SESSION_TITLE_PROMPT: &str = "You generate conversation titles. Output only one concise title on a single line, no quotes or explanation. Use the user's language. Keep it under 50 characters. Focus on the user's main goal or question. Never mention tools, summarization, or title generation. Always return a meaningful title, even for a short greeting.";

pub(super) fn generate_session_title(
    provider: &dyn Provider,
    model: &str,
    prompt: &str,
    cancel: &CancelToken,
) -> Result<String> {
    let request = CompletionRequest {
        model: model.to_owned(),
        messages: vec![
            ChatMessage::text("system", SESSION_TITLE_PROMPT),
            ChatMessage::text("user", prompt),
        ],
        max_output_tokens: Some(32),
        ..CompletionRequest::default()
    };
    let mut stream = String::new();
    let completion = provider.complete(&request, cancel, &mut |event| {
        if let StreamEvent::TextDelta(text) = event {
            stream.push_str(&text);
        }
        Ok(())
    })?;
    let raw = if completion.text.trim().is_empty() {
        stream
    } else {
        completion.text
    };
    Ok(clean_generated_title(&raw))
}

pub(super) fn clean_generated_title(raw: &str) -> String {
    let title = raw
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default()
        .trim_matches(|ch: char| ch == '"' || ch == '\'' || ch == '`' || ch == '#')
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    truncate_title(&title, 50)
}

pub(super) fn derive_session_title(prompt: &str) -> String {
    let title = prompt
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default()
        .trim_start_matches(|ch: char| ch == '#' || ch == '-' || ch == '*' || ch.is_whitespace())
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    truncate_title(&title, 80)
}

fn truncate_title(title: &str, max_bytes: usize) -> String {
    if title.len() <= max_bytes {
        return title.to_owned();
    }
    let mut end = max_bytes.saturating_sub("…".len());
    while !title.is_char_boundary(end) {
        end = end.saturating_sub(1);
    }
    format!("{}…", title[..end].trim_end())
}

/// Tool results larger than this are head/tail truncated before entering the log.
pub(super) const MAX_TOOL_RESULT_CHARS: usize = 24_000;
/// Identical tool calls in a row: nudge at this count, abort at twice this count.
pub(super) const DOOM_LOOP_NUDGE: u32 = 3;
/// Automatic continuations when a reply stops at the output-token limit.
pub(super) const MAX_LENGTH_CONTINUATIONS: u32 = 2;
/// Cap on reasoning text recorded per model call.
pub(super) const MAX_REASONING_CHARS: usize = 32_000;
pub(super) const CONTINUE_PROMPT: &str = "[auto-continue] Your previous reply hit the output limit. Continue exactly where it stopped, without repeating earlier text.";
/// Tool output for calls whose arguments JSON was cut off by the output limit.
pub(super) const TRUNCATED_TOOL_ARGUMENTS_PROMPT: &str = "[truncated] The tool arguments above were cut off before the JSON finished, so the call did not run. Re-issue the call with much shorter arguments: for long file contents, make several small apply_patch edits or write the file in pieces instead of one write_file.";
