// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_types::{BloraError, CancelToken, HarnessKind, Result, RunId, SessionId};

use crate::Runtime;
use crate::run_options::RunOptions;

impl Runtime {
    fn enter_foreground<'a>(&'a self, session_id: &'a SessionId) -> Result<ForegroundGuard<'a>> {
        let mut active = self
            .foreground_sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !active.insert(session_id.clone()) {
            return Err(BloraError::Other("当前会话已有前台请求".to_owned()));
        }
        drop(active);
        Ok(ForegroundGuard {
            runtime: self,
            session_id,
        })
    }

    /// TUI foreground entry; external kernels never resolve native providers or models.
    pub fn run_foreground(
        &self,
        session_id: &SessionId,
        prompt: &str,
        cancel: &CancelToken,
        options: &RunOptions,
    ) -> Result<RunId> {
        if let Some(run_id) = self.last_paused_run(session_id)? {
            return self.resume_foreground_run_with_id(session_id, run_id, prompt, cancel, options);
        }
        self.run_foreground_with_id(session_id, RunId::generate(), prompt, cancel, options)
    }

    /// Resume a paused foreground run with an existing run id.
    pub fn resume_foreground_run_with_id(
        &self,
        session_id: &SessionId,
        run_id: RunId,
        prompt: &str,
        cancel: &CancelToken,
        options: &RunOptions,
    ) -> Result<RunId> {
        let _guard = self.enter_foreground(session_id)?;
        let projection = self.show_session(session_id)?;
        if projection.harness != HarnessKind::Blora {
            return Err(BloraError::Other(
                "paused external harness runs cannot be resumed by the native runtime".to_owned(),
            ));
        }
        self.resume_paused_run_with_id(session_id, run_id, prompt, cancel, options)
    }

    pub fn run_foreground_with_id(
        &self,
        session_id: &SessionId,
        run_id: RunId,
        prompt: &str,
        cancel: &CancelToken,
        options: &RunOptions,
    ) -> Result<RunId> {
        let _guard = self.enter_foreground(session_id)?;
        let projection = self.show_session(session_id)?;
        let harness = projection.harness;
        if harness == HarnessKind::Blora {
            return self.run_with_id(session_id, run_id, prompt, cancel, options);
        }
        let result = self.run_external(session_id, run_id, prompt, cancel, options, harness, None);
        let first = self.settle_run(session_id, result, cancel)?;
        self.drain_inputs(session_id, cancel, options, harness)?;
        Ok(first)
    }

    pub fn run_pending_inputs(
        &self,
        session_id: &SessionId,
        cancel: &CancelToken,
        options: &RunOptions,
    ) -> Result<()> {
        let _guard = self.enter_foreground(session_id)?;
        let projection = self.show_session(session_id)?;
        if projection.runs.iter().any(|run| !run.status.is_terminal()) {
            self.pause_remaining(session_id)?;
            return Ok(());
        }
        self.drain_inputs(session_id, cancel, options, projection.harness)
    }
}

struct ForegroundGuard<'a> {
    runtime: &'a Runtime,
    session_id: &'a SessionId,
}

impl Drop for ForegroundGuard<'_> {
    fn drop(&mut self) {
        self.runtime
            .foreground_sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(self.session_id);
    }
}
