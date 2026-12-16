// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use crate::attach;
use crate::error::Result;
use crate::event::ParsedEvent;
use crate::http::Http;
use crate::prompt::{self, PromptParts, Trigger};

use super::Config;
use super::context::Loaded;

pub(super) fn build<H: Http>(
    config: &Config,
    http: &H,
    event: &ParsedEvent,
    trigger: &Trigger,
    loaded: &Loaded,
) -> Result<String> {
    let rendered = prompt::render(&PromptParts {
        trigger: &trigger.text,
        review: event.review.as_ref(),
        issue: loaded.issue.as_ref(),
        pull: loaded.pull.as_ref(),
        attachments: &[],
        default_branch: &loaded.default_branch,
    });
    let token = config.token.as_deref().unwrap_or("");
    let (rewritten, _) = attach::rewrite(&rendered, http, token, &config.attachment_dir)?;
    Ok(rewritten)
}

pub(super) fn session_title(event: &ParsedEvent) -> String {
    match event.number {
        Some(number) => format!("GitHub #{number}"),
        None if event.name == "schedule" => "GitHub schedule".into(),
        None if event.name == "workflow_dispatch" => "GitHub dispatch".into(),
        None => "GitHub".into(),
    }
}
