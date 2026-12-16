// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Session permission overrides and policy-bound execution backends.

use super::*;

impl Runtime {
    pub(super) fn enter_plan_mode(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        arguments: &Value,
        options: &RunOptions,
    ) -> Result<String> {
        let current = self.session_permission_mode(session_id, options.permission_mode())?;
        if current == PermissionMode::Plan {
            return Ok("already in plan mode; only .blora/plan.md is writable".to_owned());
        }
        self.store
            .set_session_setting(session_id, "permission.before_plan", current.as_str())?;
        self.store.set_session_setting(
            session_id,
            "permission_mode",
            PermissionMode::Plan.as_str(),
        )?;
        let reason = arguments.get("reason").and_then(Value::as_str);
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::PermissionChanged(PermissionChanged {
                from: Some(current.as_str().to_owned()),
                to: PermissionMode::Plan.as_str().to_owned(),
                source: Some("tool".to_owned()),
            }),
        )?;
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::PlanModeChanged(PlanModeChanged {
                entered: true,
                reason: reason.map(str::to_owned),
            }),
        )?;
        Ok(format!(
            "plan mode entered. Research only; write the plan to .blora/plan.md, then call exit_plan_mode.{}",
            reason
                .map(|reason| format!(" Reason: {reason}"))
                .unwrap_or_default()
        ))
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn exit_plan_mode(
        &self,
        session_id: &SessionId,
        run_id: &RunId,
        turn_id: &TurnId,
        arguments: &Value,
        backend: &LocalBackend,
        options: &RunOptions,
        cancel: &CancelToken,
    ) -> Result<String> {
        if self.session_permission_mode(session_id, options.permission_mode())?
            != PermissionMode::Plan
        {
            return Err(BloraError::Other(
                "exit_plan_mode is only available in plan mode".to_owned(),
            ));
        }
        let plan = arguments
            .get("plan")
            .and_then(Value::as_str)
            .filter(|plan| !plan.trim().is_empty())
            .ok_or_else(|| BloraError::Other("exit_plan_mode needs a plan".to_owned()))?;
        if plan.chars().count() > 200_000 {
            return Err(BloraError::Other("plan exceeds 200000 characters".into()));
        }
        backend.write_file(".blora/plan.md", plan)?;
        if !options.interactive || options.read_only {
            return Ok(
                "Plan saved. Remain in plan mode until the user changes permissions.".into(),
            );
        }
        let restore = self
            .store
            .get_session_setting(session_id, "permission.before_plan")?
            .and_then(|value| PermissionMode::parse(&value))
            .unwrap_or(PermissionMode::default());
        let summary = format!(
            "Approve .blora/plan.md and restore {}?\n{}",
            restore.as_str(),
            plan
        );
        if !self.await_human(
            session_id,
            run_id,
            turn_id,
            "exit_plan_mode",
            &summary,
            cancel,
        )? {
            return Err(BloraError::Policy("plan not approved".into()));
        }
        if cancel.is_cancelled()
            || self.session_permission_mode(session_id, options.permission_mode())?
                != PermissionMode::Plan
            || backend.read_file(".blora/plan.md")? != plan
        {
            return Err(BloraError::Policy(
                "plan or permission changed during approval".into(),
            ));
        }
        self.store
            .set_session_setting(session_id, "permission_mode", restore.as_str())?;
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::PermissionChanged(PermissionChanged {
                from: Some(PermissionMode::Plan.as_str().to_owned()),
                to: restore.as_str().to_owned(),
                source: Some("tool".to_owned()),
            }),
        )?;
        self.emit(
            session_id,
            Some(run_id),
            Some(turn_id),
            KnownPayload::PlanModeChanged(PlanModeChanged {
                entered: false,
                reason: None,
            }),
        )?;
        Ok(format!(
            "exited plan mode; restored {}; plan saved to .blora/plan.md",
            restore.as_str()
        ))
    }

    pub(super) fn session_permission_mode(
        &self,
        session_id: &SessionId,
        fallback: PermissionMode,
    ) -> Result<PermissionMode> {
        let mut mode = self
            .session_permission_setting(session_id)?
            .unwrap_or(fallback);
        let mut current = session_id.clone();
        for _ in 0..=crate::MAX_SUBAGENT_DEPTH {
            let parent = self
                .subagent_owners
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(&current)
                .map(|(id, _)| id.clone());
            let Some(parent) = parent else {
                break;
            };
            if let Some(limit) = self.session_permission_setting(&parent)? {
                mode = mode.restrict(limit);
            }
            current = parent;
        }
        Ok(mode)
    }

    pub(super) fn backend_for_permission(
        &self,
        session_id: &SessionId,
        backend: &LocalBackend,
    ) -> Result<LocalBackend> {
        let mode = self.session_permission_mode(session_id, backend.policy().mode())?;
        Ok(LocalBackend::new(
            Policy::with_mode(backend.policy().workspace(), mode)?
                .with_network(self.config.network_allowed())
                .with_rules(backend.policy().rules().clone())
                .with_project_rules(backend.policy().project_rules().clone()),
        )
        .with_process_session(session_id)
        .with_isolation(backend.isolation())
        .with_pty_enabled(self.config.tool_services.pty_enabled))
    }
}
