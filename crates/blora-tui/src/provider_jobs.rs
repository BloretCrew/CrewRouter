// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::thread::Scope;

use crate::{add_provider, crewrouter, view};

pub(super) struct ProviderDrain {
    pub saved: Option<blora_catalog::SavedProvider>,
    pub changed: bool,
    /// Status-bar message from the OAuth login / connector enrollment.
    pub status: Option<String>,
}

#[derive(Default)]
pub(super) struct ProviderJobs {
    catalog: add_provider::CatalogLoad,
    oauth: add_provider::OAuthPoll,
    connect: add_provider::ConnectPoll,
    models: crewrouter::ModelLoads,
    /// Daemon handle used to apply connector enrollments to `connector.json`
    /// and the managed WebSocket.
    daemon: Option<crate::daemon_client::DaemonClient>,
}

impl ProviderJobs {
    pub(super) fn attach_daemon(&mut self, daemon: Option<crate::daemon_client::DaemonClient>) {
        self.daemon = daemon;
    }

    /// Start the device-code login from the connection center's primary button.
    pub(super) fn start_oauth<'scope>(
        &mut self,
        dialog: &mut view::AddProviderDialog,
        scope: &'scope Scope<'scope, '_>,
    ) {
        self.oauth.start(dialog, scope);
    }

    pub(super) fn drain<'scope>(
        &mut self,
        scope: &'scope Scope<'scope, '_>,
        mut add_dialog: Option<&mut view::AddProviderDialog>,
        provider_dialog: Option<&mut view::ProviderDialog>,
    ) -> ProviderDrain {
        let mut changed = self.catalog.drain(add_dialog.as_deref_mut());
        let oauth = self
            .oauth
            .drain(add_dialog.as_deref_mut(), self.daemon.as_ref());
        changed |= oauth.changed;
        if let Some(connection) = oauth.connection {
            self.models.load_library(connection, scope);
            changed = true;
        }
        let connect = self.connect.drain(add_dialog);
        changed |= connect.changed;
        changed |= self.models.drain(provider_dialog) > 0;
        ProviderDrain {
            saved: connect.saved,
            changed,
            status: oauth.notice,
        }
    }

    pub(super) fn catalog_loading(&self) -> bool {
        self.catalog.loading()
            || self.models.loading()
            || self.oauth.loading()
            || self.connect.loading()
    }

    pub(super) fn open_catalog<'scope>(
        &mut self,
        scope: &'scope Scope<'scope, '_>,
    ) -> view::AddProviderDialog {
        self.catalog.open(scope)
    }

    pub(super) fn handle_add_key<'scope>(
        &mut self,
        dialog: &mut view::AddProviderDialog,
        key: crossterm::event::KeyCode,
        scope: &'scope Scope<'scope, '_>,
    ) -> add_provider::KeyOutcome {
        add_provider::handle_key(
            dialog,
            &mut self.oauth,
            &mut self.connect,
            self.daemon.as_ref(),
            key,
            scope,
        )
    }

    pub(super) fn handle_add_action<'scope>(
        &mut self,
        dialog: &mut view::AddProviderDialog,
        action: view::AddProviderAction,
        scope: &'scope Scope<'scope, '_>,
    ) -> add_provider::KeyOutcome {
        add_provider::handle_action(
            dialog,
            &mut self.oauth,
            &mut self.connect,
            self.daemon.as_ref(),
            action,
            scope,
        )
    }

    pub(super) fn ensure_library<'scope>(
        &mut self,
        dialog: &mut view::ProviderDialog,
        scope: &'scope Scope<'scope, '_>,
    ) {
        self.models.ensure_library(dialog, scope);
    }

    pub(super) fn load_models<'scope>(
        &mut self,
        dialog: &mut view::ProviderDialog,
        team: usize,
        provider: usize,
        scope: &'scope Scope<'scope, '_>,
    ) {
        self.models.load_models(dialog, team, provider, scope);
    }
}
