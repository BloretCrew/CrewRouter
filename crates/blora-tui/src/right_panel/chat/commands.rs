// SPDX-License-Identifier: GPL-3.0-or-later

use super::*;

impl SideChat {
    pub(in crate::right_panel) fn run_command(&mut self, runtime: &Runtime, command: &str) {
        let trimmed = command.trim();
        let (name, args) = trimmed
            .strip_prefix('/')
            .unwrap_or(trimmed)
            .split_once(' ')
            .map_or((trimmed.trim_start_matches('/'), ""), |(name, args)| {
                (name, args.trim())
            });
        let allowed = matches!(
            name,
            "id" | "status"
                | "context"
                | "compact"
                | "checkpoint"
                | "cancel"
                | "resume"
                | "archive"
                | "usage"
                | "approvals"
                | "steer"
                | "mode"
        );
        self.slash_notice = Some(if !allowed {
            format!("侧聊暂不支持 /{name}")
        } else {
            match name {
                "id" => self.id.to_string(),
                "status" => runtime
                    .show_session(&self.id)
                    .map(|projection| {
                        format!(
                            "{} · seq {} · {}",
                            self.title(),
                            projection.last_sequence,
                            if self.running { "running" } else { "idle" }
                        )
                    })
                    .unwrap_or_else(|error| error.to_string()),
                "context" => runtime
                    .show_session(&self.id)
                    .map(|projection| {
                        format!(
                            "seq={} in={} out={} ws={}",
                            projection.last_sequence,
                            projection.input_tokens,
                            projection.output_tokens,
                            projection
                                .session
                                .map(|session| session.workspace_path)
                                .unwrap_or_default()
                        )
                    })
                    .unwrap_or_else(|error| error.to_string()),
                "compact" => runtime
                    .compact(&self.id)
                    .map(|_| {
                        if args.is_empty() {
                            "compacted".to_owned()
                        } else {
                            format!("compacted ({args})")
                        }
                    })
                    .unwrap_or_else(|error| error.to_string()),
                "checkpoint" => runtime
                    .checkpoint(&self.id, None, Some("manual"))
                    .map(|_| "checkpointed".to_owned())
                    .unwrap_or_else(|error| error.to_string()),
                "cancel" => {
                    self.cancel.cancel();
                    self.queue.clear();
                    "side chat cancelled; queue cleared".to_owned()
                }
                "resume" => runtime
                    .resume_session(&self.id)
                    .map(|_| "resumed".to_owned())
                    .unwrap_or_else(|error| error.to_string()),
                "archive" => runtime
                    .archive_session(&self.id)
                    .map(|_| "archived".to_owned())
                    .unwrap_or_else(|error| error.to_string()),
                "usage" => runtime
                    .usage(Some(&self.id))
                    .map(|usage| {
                        format!(
                            "in={} out={} cached={}",
                            usage.input_tokens, usage.output_tokens, usage.cached_tokens
                        )
                    })
                    .unwrap_or_else(|error| error.to_string()),
                "approvals" => runtime
                    .pending_approvals(&self.id)
                    .map(|rows| {
                        if rows.is_empty() {
                            "no pending approvals".to_owned()
                        } else {
                            rows.into_iter()
                                .map(|row| format!("{} {}", row.id, row.summary))
                                .collect::<Vec<_>>()
                                .join("\n")
                        }
                    })
                    .unwrap_or_else(|error| error.to_string()),
                "steer" if !args.is_empty() => runtime
                    .queue_steer(&self.id, args)
                    .map(|_| "message queued for this side chat".to_owned())
                    .unwrap_or_else(|error| error.to_string()),
                "steer" => "usage: /steer <message>".to_owned(),
                "mode" => runtime
                    .show_session(&self.id)
                    .ok()
                    .and_then(|projection| projection.session)
                    .map(|session| session.mode.as_str().to_owned())
                    .unwrap_or_else(|| "unknown".to_owned()),
                _ => unreachable!("side chat command allowlist must match implementation"),
            }
        });
        self.draft.clear();
        self.cursor = 0;
        self.history.invalidate();
        self.slash_selected = 0;
        self.slash_dismissed = false;
    }
}
