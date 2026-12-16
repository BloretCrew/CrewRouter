// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session projection DTOs and transcript serialization for the HTTP API.

use super::*;

#[derive(Serialize)]
pub(super) struct SessionListItem {
    pub(crate) id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) parent_session_id: Option<String>,
    pub(crate) title: Option<String>,
    pub(crate) workspace_path: String,
    pub(crate) mode: String,
    pub(crate) status: String,
    pub(crate) updated_at: String,
    pub(crate) last_sequence: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) run_status: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct ToolCallDetail {
    pub(crate) name: String,
    pub(crate) status: String,
}

#[derive(Serialize)]
pub(crate) struct SessionJson {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) parent_session_id: Option<String>,
    pub(crate) run_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) interrupted_request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) recovery_replacement_request_id: Option<String>,
    pub(crate) harness: blora_types::HarnessKind,
    pub(crate) provider: Option<String>,
    pub(crate) model: Option<String>,
    pub(crate) external_model: Option<String>,
    pub(crate) external_sessions: serde_json::Value,
    pub(crate) id: String,
    pub(crate) title: Option<String>,
    pub(crate) workspace_path: String,
    pub(crate) mode: String,
    pub(crate) status: String,
    pub(crate) last_sequence: u64,
    pub(crate) input_tokens: u64,
    pub(crate) output_tokens: u64,
    pub(crate) permission_mode: Option<String>,
    pub(crate) shell_cwd: Option<String>,
    pub(crate) plan: Vec<PlanStepJson>,
    pub(crate) plan_note: Option<String>,
    pub(crate) structured_output: Option<Value>,
    pub(crate) compaction_count: u32,
    pub(crate) pending_input: Option<blora_session::PendingInput>,
    pub(crate) recap: Option<blora_session::RecapView>,
    pub(crate) transcript: Vec<TranscriptJson>,
    pub(crate) tasks: Vec<TaskJson>,
    pub(crate) subagents: Vec<SubagentJson>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) role_context: Option<SessionRoleContextJson>,
    pub(crate) duration_ms: Option<u64>,
    pub(crate) tokens: u64,
    pub(crate) turns: u32,
    pub(crate) progress: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct SessionRoleContextJson {
    pub(crate) agent_id: String,
    pub(crate) role: String,
    pub(crate) depth: u32,
}

#[derive(Serialize)]
pub(crate) struct PlanStepJson {
    pub(crate) title: String,
    pub(crate) status: String,
}

#[derive(Serialize)]
pub(crate) struct TranscriptJson {
    pub(crate) kind: String,
    pub(crate) text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) details: Option<TranscriptDetail>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) attachments: Vec<blora_content::AttachmentRef>,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum TranscriptDetail {
    Tools {
        calls: Vec<ToolCallDetail>,
    },
    Question {
        options: Vec<String>,
        status: String,
    },
    Ui {
        document: blora_ui_protocol::UiDocument,
    },
}

#[derive(Serialize)]
pub(crate) struct TaskJson {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) status: String,
    pub(crate) session_id: String,
    pub(crate) attempt: u32,
    pub(crate) cron: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct SubagentJson {
    pub(crate) id: String,
    pub(crate) agent_id: String,
    pub(crate) role: String,
    pub(crate) status: String,
    pub(crate) summary: Option<String>,
    pub(crate) child_session_id: Option<String>,
    pub(crate) parent_session_id: Option<String>,
    pub(crate) depth: Option<u32>,
    pub(crate) duration_ms: Option<u64>,
    pub(crate) input_tokens: Option<u64>,
    pub(crate) output_tokens: Option<u64>,
    pub(crate) turns: Option<u32>,
    pub(crate) progress: Option<String>,
    pub(crate) spawned_at: Option<chrono::DateTime<chrono::Utc>>,
    pub(crate) cancel_requested: bool,
}

pub(super) fn task_json(task: blora_storage::TaskRecord) -> TaskJson {
    TaskJson {
        id: task.id.to_string(),
        title: task.title,
        status: task.status.as_str().to_owned(),
        session_id: task.session_id.to_string(),
        attempt: task.attempt,
        cron: task.cron,
    }
}

/// Imagine gallery reads image paths and failures, not the coding-tool summary.
fn imagine_tool_text(group: &[&blora_session::TranscriptItem]) -> String {
    let mut lines = Vec::new();
    for item in group {
        let blora_session::TranscriptItem::Tool {
            name,
            status,
            output,
            ..
        } = item
        else {
            continue;
        };
        if status == "failed" || status == "error" {
            lines.push(
                output
                    .clone()
                    .filter(|text| !text.trim().is_empty())
                    .unwrap_or_else(|| format!("{name} 失败")),
            );
            continue;
        }
        if let Some(output) = output {
            for line in output.lines() {
                if line.contains(".blora/images/") {
                    lines.push(line.trim().to_owned());
                }
            }
        }
    }
    if lines.is_empty() {
        blora_session::summarize_tool_run(group, false)
    } else {
        lines.join("\n")
    }
}

pub(super) fn to_json(state: &AppState, id: &SessionId) -> Result<SessionJson, ApiError> {
    let projection = state.runtime.show_session(id).map_err(ApiError::from)?;
    let session = projection
        .session
        .ok_or_else(|| ApiError("session missing".to_owned()))?;
    let requests = state
        .daemon_mode
        .then(|| state.runtime.list_run_requests(id))
        .transpose()
        .map_err(ApiError::from)?;
    let latest_request = requests.as_ref().and_then(|items| items.last());
    let interrupted_request_id = if let Some(requests) = requests.as_ref() {
        let latest_unassociated = latest_request
            .filter(|request| request.status == "interrupted" && request.run_id.is_none());
        latest_unassociated
            .or_else(|| {
                projection.runs.last().and_then(|run| {
                    requests.iter().find(|request| {
                        request.status == "interrupted"
                            && request.run_id.as_deref() == Some(run.id.as_str())
                    })
                })
            })
            .or_else(|| latest_request.filter(|request| request.status == "interrupted"))
            .map(|request| request.request_id.clone())
    } else {
        None
    };
    let recovery_replacement_request_id = if let Some(request_id) = interrupted_request_id.as_ref()
    {
        state
            .runtime
            .events(id)
            .map_err(ApiError::from)?
            .into_iter()
            .rev()
            .find(|event| {
                event.event_type == "run.recovery.acknowledged"
                    && event.payload["request_id"] == *request_id
            })
            .and_then(|event| {
                event.payload["replacement_request_id"]
                    .as_str()
                    .map(str::to_owned)
            })
    } else {
        None
    };
    let run_status = if interrupted_request_id.is_some() {
        Some("interrupted".to_owned())
    } else {
        projection
            .runs
            .last()
            .map(|run| run.status.as_str().to_owned())
    };
    let agent_context = state.runtime.session_id_as_agent(id).ok().flatten();
    let parent_session_id = session.parent_session_id.as_ref().map(ToString::to_string);
    let duration_ms = agent_context.as_ref().map(agent_duration_ms).or_else(|| {
        projection
            .runs
            .last()
            .map(|run| (run.updated_at - run.created_at).num_milliseconds().max(0) as u64)
    });
    let turns = u32::try_from(
        projection
            .transcript
            .iter()
            .filter(|item| matches!(item, TranscriptItem::Assistant { .. }))
            .count(),
    )
    .unwrap_or(u32::MAX);
    let progress = projection
        .transcript
        .iter()
        .rev()
        .find_map(|item| match item {
            TranscriptItem::Assistant { text, .. } => Some(text.chars().take(400).collect()),
            _ => None,
        });
    let subagent_details = state
        .runtime
        .list_subagent_details(id, None, false)
        .map_err(ApiError::from)?
        .into_iter()
        .map(|agent| (agent.agent_id.to_string(), agent))
        .collect::<std::collections::HashMap<_, _>>();
    Ok(SessionJson {
        parent_session_id,
        run_status,
        interrupted_request_id,
        recovery_replacement_request_id,
        harness: projection.harness,
        provider: projection.provider.clone(),
        model: projection.model.clone(),
        external_model: projection.external_model.clone(),
        external_sessions: serde_json::to_value(&projection.external_sessions)
            .map_err(|err| ApiError(err.to_string()))?,
        id: session.id.to_string(),
        title: session.title,
        workspace_path: session.workspace_path,
        mode: session.mode.as_str().to_owned(),
        status: session.status.as_str().to_owned(),
        last_sequence: projection.last_sequence,
        input_tokens: projection.input_tokens,
        output_tokens: projection.output_tokens,
        permission_mode: projection.permission_mode.clone(),
        shell_cwd: projection.shell_cwd.clone(),
        plan: projection
            .plan
            .iter()
            .map(|step| PlanStepJson {
                title: step.title.clone(),
                status: step.status.clone(),
            })
            .collect(),
        plan_note: projection.plan_note.clone(),
        structured_output: projection.structured_output.clone(),
        compaction_count: projection.compaction_count,
        pending_input: projection.pending_input.clone(),
        recap: projection.recap.clone(),
        transcript: {
            let items = projection.transcript;
            let mut out = Vec::new();
            let mut index = 0usize;
            while index < items.len() {
                if matches!(items[index], TranscriptItem::Tool { .. }) {
                    let start = index;
                    index += 1;
                    while index < items.len() && matches!(items[index], TranscriptItem::Tool { .. })
                    {
                        index += 1;
                    }
                    let group: Vec<&TranscriptItem> = items[start..index].iter().collect();
                    let calls = group
                        .iter()
                        .filter_map(|item| match item {
                            TranscriptItem::Tool { name, status, .. } => Some(ToolCallDetail {
                                name: name.clone(),
                                status: status.clone(),
                            }),
                            _ => None,
                        })
                        .collect();
                    out.push(TranscriptJson {
                        kind: "tools".to_owned(),
                        text: if session.mode == Mode::Imagine {
                            imagine_tool_text(&group)
                        } else {
                            blora_session::summarize_tool_run(&group, false)
                        },
                        details: Some(TranscriptDetail::Tools { calls }),
                        attachments: group
                            .iter()
                            .filter_map(|item| match item {
                                TranscriptItem::Tool { attachments, .. } => {
                                    Some(attachments.clone())
                                }
                                _ => None,
                            })
                            .flatten()
                            .collect(),
                    });
                    continue;
                }
                out.push(match &items[index] {
                    TranscriptItem::User {
                        text, attachments, ..
                    } => TranscriptJson {
                        kind: "user".to_owned(),
                        text: text.clone(),
                        attachments: attachments.clone(),
                        details: None,
                    },
                    TranscriptItem::Assistant { text, .. } => TranscriptJson {
                        kind: "assistant".to_owned(),
                        text: text.clone(),
                        attachments: Vec::new(),
                        details: None,
                    },
                    TranscriptItem::Tool { .. } => unreachable!(),
                    TranscriptItem::System { summary, .. } => TranscriptJson {
                        kind: "system".to_owned(),
                        text: summary.clone(),
                        attachments: Vec::new(),
                        details: None,
                    },
                    TranscriptItem::Reasoning { text, .. } => TranscriptJson {
                        kind: "reasoning".to_owned(),
                        text: text.clone(),
                        attachments: Vec::new(),
                        details: None,
                    },
                    TranscriptItem::Question {
                        question,
                        answer,
                        options,
                        status,
                        ..
                    } => TranscriptJson {
                        kind: format!("question.{status}"),
                        text: match answer {
                            Some(answer) => format!("{question}\n→ {answer}"),
                            None => question.clone(),
                        },
                        attachments: Vec::new(),
                        details: Some(TranscriptDetail::Question {
                            options: options.clone(),
                            status: status.clone(),
                        }),
                    },
                    TranscriptItem::Ui { document, .. } => TranscriptJson {
                        kind: "ui".to_owned(),
                        text: blora_ui_protocol::plain_text(document),
                        attachments: Vec::new(),
                        details: Some(TranscriptDetail::Ui {
                            document: document.clone(),
                        }),
                    },
                    TranscriptItem::Routing {
                        from_provider,
                        to_provider,
                        from_model,
                        to_model,
                        at,
                        ..
                    } => TranscriptJson {
                        kind: "routing".to_owned(),
                        text: format_routing_notice(
                            from_provider.as_deref(),
                            to_provider,
                            from_model.as_deref(),
                            to_model,
                            *at,
                        ),
                        attachments: Vec::new(),
                        details: None,
                    },
                });
                index += 1;
            }
            out
        },
        tasks: projection
            .tasks
            .into_iter()
            .map(|task| TaskJson {
                id: task.id.to_string(),
                title: task.title,
                status: task.status.as_str().to_owned(),
                session_id: id.to_string(),
                attempt: 0,
                cron: None,
            })
            .collect(),
        subagents: projection
            .subagents
            .into_iter()
            .map(|agent| {
                let details = subagent_details.get(&agent.id.to_string());
                SubagentJson {
                    id: agent.id.to_string(),
                    agent_id: agent.id.to_string(),
                    role: agent.role,
                    status: agent.status,
                    summary: agent.summary,
                    child_session_id: agent.child_session_id.map(|value| value.to_string()),
                    parent_session_id: details.map(|row| row.parent_session_id.to_string()),
                    depth: details.map(|row| row.depth),
                    duration_ms: details.map(|row| row.duration_ms),
                    input_tokens: details.map(|row| row.input_tokens),
                    output_tokens: details.map(|row| row.output_tokens),
                    turns: details.map(|row| row.turns),
                    progress: agent.progress,
                    spawned_at: agent.spawned_at,
                    cancel_requested: details.is_some_and(|row| row.cancel_requested),
                }
            })
            .collect(),
        role_context: agent_context.as_ref().map(|agent| SessionRoleContextJson {
            agent_id: agent.id.to_string(),
            role: agent.role.clone(),
            depth: agent.depth,
        }),
        duration_ms,
        tokens: projection
            .input_tokens
            .saturating_add(projection.output_tokens),
        turns,
        progress,
    })
}

fn agent_duration_ms(agent: &blora_storage::AgentRecord) -> u64 {
    let end = if agent.status == "running" {
        chrono::Utc::now()
    } else {
        agent.updated_at
    };
    (end - agent.created_at).num_milliseconds().max(0) as u64
}

fn format_routing_notice(
    from_provider: Option<&str>,
    to_provider: &str,
    from_model: Option<&str>,
    to_model: &str,
    at: chrono::DateTime<chrono::Utc>,
) -> String {
    format!(
        "{}  {}",
        relative_zh(at, chrono::Utc::now()),
        format_routing_switch(from_provider, to_provider, from_model, to_model)
    )
}
