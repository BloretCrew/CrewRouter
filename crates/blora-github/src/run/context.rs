// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use crate::api::GithubApi;
use crate::context::{IssueContext, PullContext};
use crate::error::{GithubError, Result};
use crate::event::ParsedEvent;
use crate::http::Http;

pub(super) struct Loaded {
    pub(super) issue: Option<IssueContext>,
    pub(super) pull: Option<PullContext>,
    pub(super) default_branch: String,
}

pub(super) fn load<H: Http>(api: &GithubApi<'_, H>, event: &ParsedEvent) -> Result<Loaded> {
    let default_branch = api.default_branch(&event.owner, &event.repo)?;
    if event.is_pull_request {
        let number = event
            .number
            .ok_or_else(|| GithubError::new("Pull Request 事件缺少编号。"))?;
        let mut pull = api.load_pull(&event.owner, &event.repo, number)?;
        drop_trigger(&mut pull.comments, event.comment_id);
        pull.review_comments
            .retain(|note| event.comment_id != Some(note.id));
        return Ok(Loaded {
            issue: None,
            pull: Some(pull),
            default_branch,
        });
    }
    if let Some(number) = event.number {
        let mut issue = api.load_issue(&event.owner, &event.repo, number)?;
        drop_trigger(&mut issue.comments, event.comment_id);
        return Ok(Loaded {
            issue: Some(issue),
            pull: None,
            default_branch,
        });
    }
    Ok(Loaded {
        issue: None,
        pull: None,
        default_branch,
    })
}

pub(super) fn from_payload(event: &ParsedEvent) -> Loaded {
    Loaded {
        issue: payload_issue(event),
        pull: payload_pull(event),
        default_branch: String::new(),
    }
}

fn payload_issue(event: &ParsedEvent) -> Option<IssueContext> {
    if event.is_pull_request {
        return None;
    }
    let number = event.number?;
    if event.issue_title.is_empty() && event.issue_body.is_empty() {
        return None;
    }
    Some(IssueContext {
        number,
        title: event.issue_title.clone(),
        body: event.issue_body.clone(),
        author: event.actor.clone().unwrap_or_default(),
        state: String::new(),
        created_at: String::new(),
        comments: Vec::new(),
    })
}

fn payload_pull(event: &ParsedEvent) -> Option<PullContext> {
    if !event.is_pull_request {
        return None;
    }
    Some(PullContext {
        number: event.number.unwrap_or(0),
        title: event.issue_title.clone(),
        body: event.issue_body.clone(),
        author: event.actor.clone().unwrap_or_default(),
        state: String::new(),
        created_at: String::new(),
        base_ref: String::new(),
        head_ref: String::new(),
        base_repo: event.full_name(),
        head_repo: event.full_name(),
        commits: 1,
        files: Vec::new(),
        comments: Vec::new(),
        review_comments: Vec::new(),
        reviews: Vec::new(),
    })
}

fn drop_trigger(notes: &mut Vec<crate::context::Note>, id: Option<u64>) {
    if let Some(id) = id {
        notes.retain(|note| note.id != id);
    }
}
