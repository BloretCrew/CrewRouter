// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use chrono::{DateTime, Utc};

use crate::context::PullContext;
use crate::error::{GithubError, Result};
use crate::event::ParsedEvent;
use crate::git::Repo;

use super::Config;

pub(super) struct PreparedBranch {
    pub(super) branch: String,
    pub(super) remote: String,
}

pub(super) fn prepare<R: Repo>(
    repo: &R,
    event: &ParsedEvent,
    pull: Option<&PullContext>,
    config: &Config,
    token: &str,
) -> Result<PreparedBranch> {
    if let Some(pull) = pull {
        if pull.head_ref.is_empty() {
            return Err(GithubError::new("Pull Request 没有 head 分支。"));
        }
        let base_repo = if pull.base_repo.is_empty() {
            event.full_name()
        } else {
            pull.base_repo.clone()
        };
        let head_repo = if pull.head_repo.is_empty() {
            base_repo.clone()
        } else {
            pull.head_repo.clone()
        };
        let depth = u32::try_from(pull.commits.max(20)).unwrap_or(20);
        if head_repo == base_repo {
            repo.checkout_local(&pull.head_ref, depth, token)?;
            return Ok(PreparedBranch {
                branch: pull.head_ref.clone(),
                remote: base_repo,
            });
        }
        let local = branch_name("pr", event.number, &config.run_id, config.now);
        repo.checkout_fork(&head_repo, &pull.head_ref, &local, depth, token)?;
        return Ok(PreparedBranch {
            branch: local,
            remote: head_repo,
        });
    }
    let kind = if event.name == "schedule" {
        "schedule"
    } else if event.name == "workflow_dispatch" {
        "dispatch"
    } else {
        "issue"
    };
    let branch = branch_name(kind, event.number, &config.run_id, config.now);
    repo.checkout_new(&branch)?;
    Ok(PreparedBranch {
        branch,
        remote: event.full_name(),
    })
}

fn branch_name(kind: &str, number: Option<u64>, run_id: &str, now: DateTime<Utc>) -> String {
    let stamp = now.format("%Y%m%d%H%M%S");
    let nonce = run_id
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .take(6)
        .collect::<String>();
    let nonce = if nonce.is_empty() {
        "run".to_string()
    } else {
        nonce
    };
    match kind {
        "pr" => format!("blora/pr{}-{stamp}", number.unwrap_or(0)),
        "schedule" => format!("blora/schedule-{nonce}-{stamp}"),
        "dispatch" => format!("blora/dispatch-{nonce}-{stamp}"),
        _ => format!("blora/issue{}-{stamp}", number.unwrap_or(0)),
    }
}

#[cfg(test)]
mod tests {
    use super::branch_name;
    use chrono::{TimeZone, Utc};

    #[test]
    fn generated_names_are_stable_and_sanitize_run_nonce() {
        let now = Utc.with_ymd_and_hms(2026, 11, 30, 12, 34, 56).unwrap();
        assert_eq!(
            branch_name("issue", Some(8), "run/AB-123", now),
            "blora/issue8-20261130123456"
        );
        assert_eq!(
            branch_name("pr", Some(8), "run-1", now),
            "blora/pr8-20261130123456"
        );
        assert_eq!(
            branch_name("schedule", None, "!", now),
            "blora/schedule-run-20261130123456"
        );
        assert_eq!(
            branch_name("dispatch", None, "abcdefghi", now),
            "blora/dispatch-abcdef-20261130123456"
        );
    }
}
