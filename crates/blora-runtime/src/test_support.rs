// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Test-only helpers that drive the real run loop with scripted completions.

use std::sync::Arc;

use blora_model::{Completion, Provider};
use blora_model_test::ScriptedProvider;
use blora_types::{Result, SessionId};

use crate::{CancelToken, RunOptions, Runtime};
use blora_types::RunId;

pub(crate) fn scripted(texts: &[&str]) -> Arc<ScriptedProvider> {
    let provider = Arc::new(ScriptedProvider::new());
    for text in texts {
        provider.push(Completion {
            text: (*text).to_owned(),
            finish_reason: "stop".to_owned(),
            ..Completion::default()
        });
    }
    provider
}

pub(crate) fn install(runtime: &Runtime, provider: Arc<dyn Provider>) {
    *runtime.test_provider.lock().unwrap() = Some(provider);
}

pub(crate) fn run_text(
    runtime: &Runtime,
    session: &SessionId,
    prompt: &str,
    texts: &[&str],
) -> Result<RunId> {
    install(runtime, scripted(texts));
    runtime.run(session, prompt, &CancelToken::new(), &RunOptions::default())
}

pub(crate) fn run_text_cancelled(
    runtime: &Runtime,
    session: &SessionId,
    prompt: &str,
    texts: &[&str],
    cancel: &CancelToken,
) -> Result<RunId> {
    install(runtime, scripted(texts));
    runtime.run(session, prompt, cancel, &RunOptions::default())
}
