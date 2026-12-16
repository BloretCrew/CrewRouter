// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Stable plain-text formatters for daemon session and run status output.

use blora_session::{SessionProjection, TranscriptItem};

pub(crate) fn format_projection(projection: &SessionProjection) -> String {
    let mut lines = Vec::new();
    if let Some(session) = &projection.session {
        lines.push(format!(
            "session {}  mode={}  workspace={}  seq={}",
            session.id,
            session.mode.as_str(),
            session.workspace_path,
            projection.last_sequence
        ));
    }
    for task in &projection.tasks {
        lines.push(format!(
            "  task {}  {}  {}",
            task.id,
            task.status.as_str(),
            task.title
        ));
    }
    for agent in &projection.subagents {
        lines.push(format!(
            "  subagent {}  {}  {}",
            agent.id, agent.role, agent.status
        ));
    }
    for run in &projection.runs {
        lines.push(format!(
            "  run {}  status={}  cancel={}",
            run.id,
            run.status.as_str(),
            run.cancel_requested
        ));
    }
    for item in &projection.transcript {
        match item {
            TranscriptItem::User { text, .. } => lines.push(format!("  user: {text}")),
            TranscriptItem::Assistant { text, .. } => lines.push(format!("  assistant: {text}")),
            TranscriptItem::Tool {
                name,
                status,
                arguments,
                output,
                ..
            } => {
                lines.push(format!("  tool {name}: {status}"));
                if let Some(arguments) = arguments {
                    lines.push(format!("    {arguments}"));
                }
                if let Some(output) = output {
                    lines.extend(output.lines().take(12).map(|line| format!("    {line}")));
                }
            }
            TranscriptItem::System { summary, .. } => lines.push(format!("  system: {summary}")),
            TranscriptItem::Reasoning { text, .. } => lines.push(format!(
                "  reasoning: {}",
                text.lines().next().unwrap_or("")
            )),
            TranscriptItem::Question {
                question,
                answer,
                status,
                ..
            } => {
                lines.push(format!("  question [{status}]: {question}"));
                if let Some(answer) = answer {
                    lines.push(format!("    answer: {answer}"));
                }
            }
            TranscriptItem::Ui { document, .. } => {
                lines.push(format!("  ui: {}", document.summary));
            }
            TranscriptItem::Routing {
                from_provider,
                to_provider,
                from_model,
                to_model,
                ..
            } => lines.push(format!(
                "  routing: provider {} -> {to_provider}, model {} -> {to_model}",
                from_provider.as_deref().unwrap_or("-"),
                from_model.as_deref().unwrap_or("-"),
            )),
        }
    }
    if !projection.plan.is_empty() {
        lines.push("  plan:".to_owned());
        for step in &projection.plan {
            let mark = match step.status.as_str() {
                "done" => "x",
                "in_progress" => ">",
                _ => " ",
            };
            lines.push(format!("    [{mark}] {}", step.title));
        }
    }
    lines.join("\n")
}

pub(crate) fn print_projection(
    runtime: &blora_runtime::Runtime,
    session_id: &blora_types::SessionId,
) -> Result<(), Box<dyn std::error::Error>> {
    let projection = runtime.show_session(session_id)?;
    println!("{}", format_projection(&projection));
    Ok(())
}

pub(super) fn format_daemon_session_list(
    sessions: &[blora_tui::daemon_client::DaemonSessionSummary],
) -> String {
    sessions
        .iter()
        .map(|session| {
            format!(
                "{}  {}  {}  {}  seq={}",
                session.id,
                session.status,
                session.mode,
                session.title.as_deref().unwrap_or("-"),
                session.last_sequence
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub(super) fn format_daemon_session_snapshot(
    snapshot: &blora_tui::daemon_client::SessionSnapshot,
) -> String {
    let mut lines = vec![format!(
        "{}  {}  {}  {}  seq={}",
        snapshot.id,
        snapshot.status,
        snapshot.mode,
        snapshot.title.as_deref().unwrap_or("-"),
        snapshot.last_sequence
    )];
    lines.extend(snapshot.transcript.iter().map(|item| {
        let detail = match item.details.as_ref() {
            Some(blora_tui::daemon_client::SessionTranscriptDetails::Tools { calls }) => calls
                .iter()
                .map(|call| format!("{} ({})", call.name, call.status))
                .collect::<Vec<_>>()
                .join(", "),
            Some(blora_tui::daemon_client::SessionTranscriptDetails::Question {
                status, ..
            }) => format!("({status})"),
            None => String::new(),
        };
        if detail.is_empty() {
            format!("{}: {}", item.kind, item.text)
        } else {
            format!("{} {}: {}", item.kind, detail, item.text)
        }
    }));
    lines.join("\n")
}

pub(super) fn format_daemon_run_request_status(
    status: &blora_tui::daemon_client::RunRequestStatus,
) -> String {
    let mut output = format!(
        "session_id: {}\nrequest_id: {}\nstatus: {}\nrun_id: {}",
        status.session_id,
        status.request_id,
        status.status,
        status.run_id.as_deref().unwrap_or("unknown")
    );
    if status.status == "interrupted" {
        if let Some(guidance) = &status.recovery_guidance {
            output.push_str(&format!(
                "\nrecovery guidance: outcome={}, automatic_replay={}; checks: {}; next step: {}",
                guidance.outcome,
                guidance.automatic_replay,
                guidance.checks.join("; "),
                guidance.next_step
            ));
            if !guidance.recorded_tools.is_empty() {
                let tools = guidance
                    .recorded_tools
                    .iter()
                    .map(|tool| {
                        format!(
                            "#{} {} {} — {}",
                            tool.sequence,
                            tool.tool.as_deref().unwrap_or("unknown tool"),
                            tool.event,
                            tool.verification_focus
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("; ");
                output.push_str(&format!(
                    "\nrecorded tool events (not proof of side effects): {tools}"
                ));
            }
        } else {
            output.push_str("\nrecovery guidance: outcome and external side effects are unknown; inspect canonical session history, tools, workspace changes, and affected external systems, then only proceed with a new request_id after explicit user decision.");
        }
    }
    output
}

pub(crate) fn format_run_request_status(record: &blora_storage::RunRequestRecord) -> String {
    let mut output = format!(
        "session_id: {}\nrequest_id: {}\nstatus: {}\nrun_id: {}\naccepted_at: {}\nupdated_at: {}",
        record.session_id,
        record.request_id,
        record.status,
        record.run_id.as_deref().unwrap_or("unknown"),
        record.accepted_at,
        record.updated_at,
    );
    if record.status == "interrupted" {
        output.push_str("\nrecovery guidance: outcome and external side effects are unknown; (1) inspect canonical session history and each tool request/completion; (2) inspect workspace changes and affected external systems; (3) only after the user decides how to proceed, submit a new request with a new request_id. Do not retry the interrupted request_id or claim exactly-once recovery.");
    }
    output
}
