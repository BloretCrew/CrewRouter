// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

impl Runtime {
    pub fn create_session(&self, spec: CreateSession) -> Result<SessionId> {
        let id = self.store.create_session(spec)?;
        if let Some(created) = self.store.load_events(&id)?.into_iter().next() {
            self.notify(&created);
        }
        hooks::fire_in(
            self.config.hooks_dir().as_deref(),
            hooks::SESSION_START,
            id.as_str(),
        );
        Ok(id)
    }

    /// Persist a mode switch so the next turns use the selected strategy.
    pub fn set_session_mode(&self, session_id: &SessionId, to: Mode) -> Result<()> {
        let projection = self.store.load_projection(session_id)?;
        let from = projection
            .session
            .ok_or_else(|| BloraError::Other("session missing".to_owned()))?
            .mode;
        if from == to {
            return Ok(());
        }
        self.emit(
            session_id,
            None,
            None,
            KnownPayload::ModeChanged(ModeChanged { from, to }),
        )
    }

    pub fn list_workspaces(&self) -> Result<Vec<blora_storage::WorkspaceRecord>> {
        self.store.list_workspaces()
    }

    pub fn add_workspace(&self, path: &str) -> Result<()> {
        self.store.add_workspace(path, chrono::Utc::now())
    }

    /// The permission mode the next run will use for this session.
    pub fn session_permission_setting(
        &self,
        session_id: &SessionId,
    ) -> Result<Option<PermissionMode>> {
        Ok(self
            .store
            .get_session_setting(session_id, "permission_mode")?
            .and_then(|value| PermissionMode::parse(&value)))
    }

    /// Persist a permission-mode switch for the session.
    pub fn set_permission_mode(
        &self,
        session_id: &SessionId,
        to: PermissionMode,
        source: &str,
    ) -> Result<()> {
        let from = self
            .store
            .get_session_setting(session_id, "permission_mode")?
            .and_then(|value| PermissionMode::parse(&value))
            .unwrap_or(PermissionMode::default());
        if from == to {
            return Ok(());
        }
        if to == PermissionMode::Plan {
            self.store
                .set_session_setting(session_id, "permission.before_plan", from.as_str())?;
        }
        self.store
            .set_session_setting(session_id, "permission_mode", to.as_str())?;
        self.emit(
            session_id,
            None,
            None,
            KnownPayload::PermissionChanged(PermissionChanged {
                from: Some(from.as_str().to_owned()),
                to: to.as_str().to_owned(),
                source: Some(source.to_owned()),
            }),
        )?;
        self.emit(
            session_id,
            None,
            None,
            KnownPayload::PlanModeChanged(PlanModeChanged {
                entered: to == PermissionMode::Plan,
                reason: None,
            }),
        )
    }

    pub fn archive_session(&self, session_id: &SessionId) -> Result<()> {
        self.emit(
            session_id,
            None,
            None,
            KnownPayload::SessionArchived(SessionArchived {
                reason: Some("user".to_owned()),
            }),
        )
    }

    /// Persist a generated or explicitly selected session title.
    pub fn set_session_title(
        &self,
        session_id: &SessionId,
        title: impl Into<String>,
        generated: bool,
    ) -> Result<()> {
        let title = title.into();
        let title = title.trim();
        if title.is_empty() {
            return Err(BloraError::Other("session title is empty".to_owned()));
        }
        if generated {
            let projection = self.store.load_projection(session_id)?;
            if !self.session_needs_title(session_id, &projection)? {
                return Ok(());
            }
        }
        self.emit(
            session_id,
            None,
            None,
            KnownPayload::SessionTitleChanged(SessionTitleChanged {
                title: title.to_owned(),
                generated,
            }),
        )
    }

    pub(crate) fn session_needs_title(
        &self,
        session_id: &SessionId,
        projection: &SessionProjection,
    ) -> Result<bool> {
        let Some(session) = projection.session.as_ref() else {
            return Ok(false);
        };
        if session.parent_session_id.is_some() {
            return Ok(false);
        }
        match session.title.as_deref().map(str::trim) {
            None | Some("") => Ok(true),
            Some("tui" | "web" | "侧边对话" | "Side conversation") => Ok(!self
                .store
                .load_events(session_id)?
                .iter()
                .any(|event| event.event_type == "session.title.changed")),
            Some(_) => Ok(false),
        }
    }

    /// Record a provider/model switch on the session. Later runs use this routing until changed.
    pub fn set_session_routing(
        &self,
        session_id: &SessionId,
        to_provider: impl Into<String>,
        to_model: impl Into<String>,
    ) -> Result<()> {
        let to_provider = to_provider.into();
        let to_model = to_model.into();
        if to_provider.trim().is_empty() {
            return Err(BloraError::Other("provider is empty".to_owned()));
        }
        let projection = self.store.load_projection(session_id)?;
        let from_provider = projection.provider;
        let from_model = projection.model;
        if from_provider.as_deref() == Some(to_provider.as_str())
            && from_model.as_deref() == Some(to_model.as_str())
        {
            return Ok(());
        }
        self.emit(
            session_id,
            None,
            None,
            KnownPayload::RoutingChanged(RoutingChanged {
                from_provider,
                to_provider,
                from_model,
                to_model,
            }),
        )
    }

    pub fn resume_session(&self, session_id: &SessionId) -> Result<()> {
        self.emit(
            session_id,
            None,
            None,
            KnownPayload::SessionResumed(SessionResumed {
                reason: Some("user".to_owned()),
            }),
        )
    }

    pub fn fork_session(&self, source: &SessionId) -> Result<SessionId> {
        let projection = self.show_session(source)?;
        let session = projection
            .session
            .ok_or_else(|| BloraError::SessionNotFound(source.to_string()))?;
        let child = self.create_session(CreateSession {
            title: session
                .title
                .map(|title| format!("{title} (fork)"))
                .or_else(|| Some("fork".to_owned())),
            workspace_path: session.workspace_path,
            mode: session.mode,
            parent_session_id: Some(source.clone()),
        })?;
        self.emit(
            &child,
            None,
            None,
            KnownPayload::SessionForked(blora_events::SessionForked {
                source_session_id: source.clone(),
            }),
        )?;
        if projection.harness != blora_types::HarnessKind::Blora {
            self.emit(
                &child,
                None,
                None,
                KnownPayload::HarnessChanged(blora_events::HarnessChanged {
                    harness: projection.harness,
                }),
            )?;
        }
        Ok(child)
    }
}
