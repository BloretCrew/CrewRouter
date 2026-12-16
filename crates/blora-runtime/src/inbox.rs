// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use crate::{RunOptions, Runtime};
use blora_content::AttachmentRef;
use blora_storage::InboxItem;
use blora_types::{BloraError, CancelToken, HarnessKind, Result, RunId, RunStatus, SessionId};

impl Runtime {
    pub fn submit_input(
        &self,
        session: &SessionId,
        mode: &str,
        text: &str,
        attachments: Vec<AttachmentRef>,
        key: &str,
    ) -> Result<InboxItem> {
        let text = text.trim();
        if text.is_empty() || !matches!(mode, "steer" | "follow_up") || key.len() > 256 {
            return Err(BloraError::Other(
                "invalid inbox mode, message or client_message_id".into(),
            ));
        }
        if !attachments.is_empty() && self.show_session(session)?.harness != HarnessKind::Blora {
            return Err(BloraError::Other("当前外部内核不支持排队附件".into()));
        }
        let item =
            self.store
                .inbox_push(session, mode, text, &serde_json::json!(attachments), key)?;
        if item.mode == "steer" && item.status == "pending" && !self.inbox_paused(session)? {
            self.signal_steer(session);
        }
        Ok(item)
    }

    pub fn pending_inputs(&self, session: &SessionId) -> Result<Vec<InboxItem>> {
        self.store.inbox_list(session)
    }

    pub fn inbox_paused(&self, session: &SessionId) -> Result<bool> {
        self.store.inbox_paused(session)
    }

    pub fn update_input(
        &self,
        session: &SessionId,
        id: i64,
        action: &str,
        text: Option<&str>,
    ) -> Result<bool> {
        let text = text.map(str::trim);
        if !matches!(
            action,
            "edit" | "cancel" | "promote" | "clear" | "resume" | "pause"
        ) || (action == "edit" && text.is_none_or(str::is_empty))
        {
            return Err(BloraError::Other("invalid inbox operation".into()));
        }
        let changed = self.store.inbox_update(session, id, action, text)?;
        if changed && action == "promote" && !self.inbox_paused(session)? {
            self.signal_steer(session);
        }
        Ok(changed)
    }

    pub(crate) fn has_steer(&self, session: &SessionId) -> Result<bool> {
        Ok(!self.inbox_paused(session)?
            && (self
                .pending_inputs(session)?
                .iter()
                .any(|i| i.mode == "steer" && i.status == "pending")
                || !self.store.pending_agent_messages(session)?.is_empty()))
    }

    pub(crate) fn claim_input(&self, session: &SessionId, id: i64) -> Result<Option<Claim<'_>>> {
        if !self.store.inbox_update(session, id, "claim", None)? {
            return Ok(None);
        }
        let mut claim = Claim {
            runtime: self,
            session: session.clone(),
            id,
            item: None,
        };
        // An edit can win between listing and claiming. Only the claimed snapshot is immutable.
        claim.item = self
            .pending_inputs(session)?
            .into_iter()
            .find(|item| item.id == id && item.status == "claimed");
        Ok(claim.item.is_some().then_some(claim))
    }

    pub(crate) fn pause_remaining(&self, session: &SessionId) -> Result<()> {
        if !self.pending_inputs(session)?.is_empty() {
            self.update_input(session, 0, "pause", None)?;
        }
        Ok(())
    }

    pub(crate) fn settle_run(
        &self,
        session: &SessionId,
        result: Result<RunId>,
        cancel: &CancelToken,
    ) -> Result<RunId> {
        let id = match result {
            Ok(id) => id,
            Err(error) => {
                self.pause_remaining(session)?;
                return Err(error);
            }
        };
        if cancel.is_cancelled()
            || self
                .show_session(session)?
                .runs
                .iter()
                .any(|run| run.id == id && run.status != RunStatus::Completed)
        {
            self.pause_remaining(session)?;
        }
        Ok(id)
    }

    /// SDK requests cannot switch to a bound external harness.
    pub fn run_pending_native_inputs(
        &self,
        session: &SessionId,
        cancel: &CancelToken,
        options: &RunOptions,
    ) -> Result<()> {
        if self.last_paused_run(session)?.is_some() {
            return Err(BloraError::Other("resume the paused run first".into()));
        }
        self.drain_inputs(session, cancel, options, HarnessKind::Blora)
    }

    pub(crate) fn drain_inputs(
        &self,
        session: &SessionId,
        cancel: &CancelToken,
        options: &RunOptions,
        harness: HarnessKind,
    ) -> Result<()> {
        while !self.inbox_paused(session)? {
            if cancel.is_cancelled() {
                self.pause_remaining(session)?;
                return Err(BloraError::Cancelled);
            }
            let next = self
                .pending_inputs(session)?
                .into_iter()
                .min_by_key(|item| (item.mode != "steer", item.id));
            let Some(next) = next else { break };
            if next.status != "pending" {
                break;
            }
            let Some(claim) = self.claim_input(session, next.id)? else {
                continue;
            };
            let item = claim.item();
            let mut next_options = options.clone();
            if let Some(current) = self.session_permission_setting(session)? {
                if options
                    .permission
                    .is_some_and(|permission| permission != current)
                {
                    self.pause_remaining(session)?;
                    break;
                }
                next_options.permission = Some(current);
                next_options.auto_approve = current.auto_approve();
            }
            next_options.attachments = attachments(item)?;
            let run_id = RunId::generate();
            let result = if harness == HarnessKind::Blora {
                self.run_inner(
                    session,
                    run_id,
                    &item.text,
                    cancel,
                    &next_options,
                    false,
                    Some(item.id),
                )
            } else if next_options.attachments.is_empty() {
                self.run_external(
                    session,
                    run_id,
                    &item.text,
                    cancel,
                    &next_options,
                    harness,
                    Some(item.id),
                )
            } else {
                Err(BloraError::Other("当前外部内核不支持排队附件".into()))
            };
            drop(claim);
            self.settle_run(session, result, cancel)?;
        }
        Ok(())
    }

    pub(crate) fn run_native_queue(
        &self,
        session: &SessionId,
        run_id: RunId,
        prompt: &str,
        cancel: &CancelToken,
        options: &RunOptions,
        resume: bool,
    ) -> Result<RunId> {
        let result = self.run_inner(session, run_id, prompt, cancel, options, resume, None);
        if options.internal {
            return result;
        }
        let id = self.settle_run(session, result, cancel)?;
        self.drain_inputs(session, cancel, options, HarnessKind::Blora)?;
        Ok(id)
    }

    pub(crate) fn signal_steer(&self, session: &SessionId) {
        if !self.instant_steer {
            return;
        }
        if let Some(token) = self
            .sampling
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(session)
        {
            token.cancel();
        }
    }
}

pub(crate) fn attachments(item: &InboxItem) -> Result<Vec<AttachmentRef>> {
    serde_json::from_value(item.attachments.clone()).map_err(BloraError::storage)
}

pub(crate) struct Claim<'a> {
    runtime: &'a Runtime,
    session: SessionId,
    id: i64,
    item: Option<InboxItem>,
}
impl Claim<'_> {
    pub(crate) fn item(&self) -> &InboxItem {
        self.item.as_ref().expect("claim snapshot")
    }
}
impl Drop for Claim<'_> {
    fn drop(&mut self) {
        // Committed user.input events already changed the row to delivered in the same transaction.
        let _ = self
            .runtime
            .store
            .inbox_update(&self.session, self.id, "release", None);
    }
}

#[cfg(test)]
mod tests;
