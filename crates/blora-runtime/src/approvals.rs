// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::thread;
use std::time::{Duration, Instant};

use blora_events::{ApprovalRequested, ApprovalResolved, KnownPayload, PolicyDenied};
use blora_storage::ApprovalRecord;
use blora_tools::ToolRegistry;
use blora_types::{ApprovalId, BloraError, CancelToken, Result, RunId, SessionId, TurnId};
use chrono::Utc;

use crate::Runtime;
use crate::config::{ApprovalDecision, ApprovalPolicy, ApprovalRequest};

impl Runtime {
    pub fn pending_approvals(&self, session_id: &SessionId) -> Result<Vec<ApprovalRecord>> {
        self.store.list_pending_approvals(session_id)
    }

    pub fn pending_approvals_all(&self) -> Result<Vec<ApprovalRecord>> {
        self.store.list_all_pending_approvals()
    }

    pub fn resolve_approval(&self, approval_id: &ApprovalId, allow: bool) -> Result<()> {
        let decision = if allow { "allow" } else { "deny" };
        if !self
            .store
            .resolve_approval_row(approval_id, decision, Utc::now())?
        {
            return Err(BloraError::Other(format!(
                "approval {approval_id} is not pending"
            )));
        }
        Ok(())
    }

    pub(crate) fn await_approval(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        capability: &str,
        summary: &str,
        cancel: &CancelToken,
    ) -> Result<bool> {
        self.await_with_policy(
            session_id,
            run_id,
            turn_id,
            capability,
            summary,
            cancel,
            self.config.callbacks.approval.clone(),
        )
    }

    pub(crate) fn await_human(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        capability: &str,
        summary: &str,
        cancel: &CancelToken,
    ) -> Result<bool> {
        let timeout = match self.config.callbacks.approval {
            ApprovalPolicy::DenyAll | ApprovalPolicy::AllowReadOnly => return Ok(false),
            ApprovalPolicy::Manual { timeout } => timeout,
            _ => Some(Duration::from_secs(300)),
        };
        self.await_with_policy(
            session_id,
            run_id,
            turn_id,
            capability,
            summary,
            cancel,
            ApprovalPolicy::Manual { timeout },
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn await_with_policy(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        capability: &str,
        summary: &str,
        cancel: &CancelToken,
        policy: ApprovalPolicy,
    ) -> Result<bool> {
        let (owner_session, summary) = self.approval_owner(session_id, summary);
        let owned_by_parent = owner_session != *session_id;
        let approval_id = ApprovalId::generate();
        let now = Utc::now();
        self.store.insert_approval(&ApprovalRecord {
            id: approval_id.clone(),
            session_id: owner_session.clone(),
            run_id: (!owned_by_parent).then(|| run_id.clone()),
            capability: capability.to_owned(),
            summary: summary.clone(),
            status: "pending".to_owned(),
            created_at: now,
            updated_at: now,
        })?;
        self.emit(
            &owner_session,
            (!owned_by_parent).then_some(run_id),
            (!owned_by_parent).then_some(turn_id),
            KnownPayload::ApprovalRequested(ApprovalRequested {
                approval_id: approval_id.clone(),
                capability: capability.to_owned(),
                summary: summary.to_owned(),
                policy_version: blora_policy::POLICY_VERSION,
            }),
        )?;
        let immediate = match &policy {
            ApprovalPolicy::DenyAll => Some(false),
            ApprovalPolicy::AllowAll => Some(true),
            ApprovalPolicy::AllowReadOnly => Some(ToolRegistry::is_read_only(capability)),
            ApprovalPolicy::Auto(handler) => {
                let request = ApprovalRequest {
                    approval_id: approval_id.clone(),
                    session_id: session_id.clone(),
                    run_id: run_id.clone(),
                    capability: capability.to_owned(),
                    summary: summary.to_owned(),
                };
                match handler.decide(&request) {
                    ApprovalDecision::Allow => Some(true),
                    ApprovalDecision::Deny => Some(false),
                    ApprovalDecision::AskUser => None,
                }
            }
            ApprovalPolicy::Manual { .. } => None,
        };
        if let Some(allow) = immediate {
            self.store.resolve_approval_row(
                &approval_id,
                if allow { "allow" } else { "deny" },
                Utc::now(),
            )?;
            return self.apply_approval_decision(
                &owner_session,
                (!owned_by_parent).then_some(run_id),
                (!owned_by_parent).then_some(turn_id),
                &approval_id,
                capability,
                &summary,
                allow,
            );
        }

        let deadline = match &policy {
            ApprovalPolicy::Manual { timeout } => *timeout,
            ApprovalPolicy::Auto(_) => Some(Duration::from_secs(300)),
            _ => None,
        };
        if matches!(policy, ApprovalPolicy::Manual { .. }) {
            if let Some(0) = deadline.map(|value| value.as_secs()) {
                self.store
                    .resolve_approval_row(&approval_id, "deny", Utc::now())?;
                return self.apply_approval_decision(
                    &owner_session,
                    (!owned_by_parent).then_some(run_id),
                    (!owned_by_parent).then_some(turn_id),
                    &approval_id,
                    capability,
                    &format!("{summary} (approval timed out)"),
                    false,
                );
            }
        }
        let started = Instant::now();
        loop {
            if cancel.is_cancelled() {
                self.settle_cancelled_approval(&owner_session, &approval_id)?;
                return Err(BloraError::Cancelled);
            }
            if deadline.is_some_and(|limit| started.elapsed() >= limit) {
                self.store
                    .resolve_approval_row(&approval_id, "deny", Utc::now())?;
                return self.apply_approval_decision(
                    &owner_session,
                    (!owned_by_parent).then_some(run_id),
                    (!owned_by_parent).then_some(turn_id),
                    &approval_id,
                    capability,
                    &format!("{summary} (approval timed out)"),
                    false,
                );
            }
            let record = self.store.get_approval(&approval_id)?;
            match record.status.as_str() {
                "allow" => {
                    self.store
                        .resolve_approval_row(&approval_id, "allow", Utc::now())?;
                    self.emit(
                        &owner_session,
                        (!owned_by_parent).then_some(run_id),
                        (!owned_by_parent).then_some(turn_id),
                        KnownPayload::ApprovalResolved(ApprovalResolved {
                            approval_id,
                            decision: "allow".to_owned(),
                        }),
                    )?;
                    return Ok(true);
                }
                "deny" => {
                    self.store
                        .resolve_approval_row(&approval_id, "deny", Utc::now())?;
                    self.emit(
                        &owner_session,
                        (!owned_by_parent).then_some(run_id),
                        (!owned_by_parent).then_some(turn_id),
                        KnownPayload::ApprovalResolved(ApprovalResolved {
                            approval_id,
                            decision: "deny".to_owned(),
                        }),
                    )?;
                    self.emit(
                        session_id,
                        Some(run_id),
                        Some(turn_id),
                        KnownPayload::PolicyDenied(PolicyDenied {
                            capability: capability.to_owned(),
                            reason: summary.to_owned(),
                        }),
                    )?;
                    return Ok(false);
                }
                _ => thread::sleep(Duration::from_millis(80)),
            }
        }
    }

    pub(crate) fn approval_owner(
        &self,
        session_id: &SessionId,
        summary: &str,
    ) -> (SessionId, String) {
        let owners = self
            .subagent_owners
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut current = session_id.clone();
        let mut roles = Vec::new();
        for _ in 0..8 {
            let Some((parent, role)) = owners.get(&current) else {
                break;
            };
            roles.push(role.clone());
            current = parent.clone();
        }
        drop(owners);
        roles.reverse();
        let tagged = if roles.is_empty() {
            summary.to_owned()
        } else {
            format!(
                "[{}] {summary}",
                roles
                    .iter()
                    .map(|r| format!("subagent:{r}"))
                    .collect::<Vec<_>>()
                    .join(" > ")
            )
        };
        (current, tagged)
    }

    fn settle_cancelled_approval(&self, owner: &SessionId, id: &ApprovalId) -> Result<()> {
        if self.store.resolve_approval_row(id, "deny", Utc::now())? {
            self.emit(
                owner,
                None,
                None,
                KnownPayload::ApprovalResolved(ApprovalResolved {
                    approval_id: id.clone(),
                    decision: "deny".to_owned(),
                }),
            )?;
        }
        Ok(())
    }

    fn apply_approval_decision(
        &self,
        session_id: &SessionId,
        run_id: Option<&RunId>,
        turn_id: Option<&TurnId>,
        approval_id: &ApprovalId,
        capability: &str,
        summary: &str,
        allow: bool,
    ) -> Result<bool> {
        let decision = if allow { "allow" } else { "deny" };
        self.store
            .resolve_approval_row(approval_id, decision, Utc::now())?;
        self.emit(
            session_id,
            run_id,
            turn_id,
            KnownPayload::ApprovalResolved(ApprovalResolved {
                approval_id: approval_id.clone(),
                decision: decision.to_owned(),
            }),
        )?;
        if !allow {
            self.emit(
                session_id,
                run_id,
                turn_id,
                KnownPayload::PolicyDenied(PolicyDenied {
                    capability: capability.to_owned(),
                    reason: summary.to_owned(),
                }),
            )?;
        }
        Ok(allow)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use blora_storage::{CreateSession, SqliteStore};
    use blora_types::Mode;

    #[test]
    fn nested_approval_owner_resolves_to_root_with_role_path() {
        let runtime = Runtime::new(SqliteStore::open_in_memory().unwrap());
        let root = runtime
            .create_session(CreateSession {
                title: Some("root".to_owned()),
                workspace_path: ".".to_owned(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        let middle = runtime
            .create_session(CreateSession {
                title: Some("middle".to_owned()),
                workspace_path: ".".to_owned(),
                mode: Mode::Code,
                parent_session_id: Some(root.clone()),
            })
            .unwrap();
        let leaf = runtime
            .create_session(CreateSession {
                title: Some("leaf".to_owned()),
                workspace_path: ".".to_owned(),
                mode: Mode::Code,
                parent_session_id: Some(middle.clone()),
            })
            .unwrap();
        runtime
            .subagent_owners
            .lock()
            .unwrap()
            .insert(middle, (root.clone(), "worker".to_owned()));
        runtime.subagent_owners.lock().unwrap().insert(
            leaf.clone(),
            (
                runtime.store.session_parent(&leaf).unwrap().unwrap(),
                "code".to_owned(),
            ),
        );
        let (owner, summary) = runtime.approval_owner(&leaf, "write file");
        assert_eq!(owner, root);
        assert!(
            summary.contains("subagent:worker > subagent:code"),
            "{summary}"
        );
    }
}
