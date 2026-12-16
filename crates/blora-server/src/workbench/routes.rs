// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;
use crate::assets::js;
use axum::routing::{get, post};

pub(super) fn build() -> Router<AppState> {
    Router::new()
        .route(
            "/dialogs.js",
            get(|| async { js(include_str!("../../../../web/dialogs.js")) }),
        )
        .route(
            "/workbench.js",
            get(|| async { js(include_str!("../../../../web/workbench.js")) }),
        )
        .route(
            "/commands.js",
            get(|| async { js(include_str!("../../../../web/commands.js")) }),
        )
        .merge(workspace::routes())
        .route("/api/harnesses", get(harnesses::harnesses))
        .route(
            "/api/providers",
            get(providers::providers).post(providers::save_provider),
        )
        .route("/api/providers/catalog", get(providers::catalog))
        .route("/api/providers/{provider}/models", get(providers::models))
        .route(
            "/api/crewrouter/connection",
            get(crewrouter::connection)
                .post(crewrouter::save_connection)
                .delete(crewrouter::delete_connection),
        )
        .route(
            "/api/crewrouter/oauth/device",
            post(crewrouter::oauth_device),
        )
        .route("/api/crewrouter/oauth/poll", post(crewrouter::oauth_poll))
        .route("/api/crewrouter/instance", get(crewrouter::instance))
        .route("/api/crewrouter/models", get(crewrouter::models))
        .route("/api/crewrouter/keys", get(crewrouter::keys))
        .route(
            "/api/crewrouter/keys/{id}/models",
            axum::routing::put(crewrouter::set_key_models),
        )
        .route(
            "/api/crewrouter/keys/{id}/harness-models",
            axum::routing::put(crewrouter::set_key_harness_model),
        )
        .route("/api/directories", get(projects::directories))
        .route("/api/projects", get(projects::directories))
        .route(
            "/api/sessions/{id}/workspace/directory",
            get(workspace_directory::workspace_directory),
        )
        .route("/api/sessions/{id}/harness", post(harnesses::set_harness))
        .route("/api/sessions/{id}/routing", post(harnesses::set_routing))
        .route(
            "/api/sessions/{id}/git/{action}",
            get(git_api::git_read).post(git_api::git_write),
        )
        .route(
            "/api/sessions/{id}/memory",
            get(session_diagnostics::memories).post(session_diagnostics::memory_write),
        )
        .route(
            "/api/sessions/{id}/checkpoint",
            post(crate::session_lifecycle_api::checkpoint),
        )
        .route(
            "/api/sessions/{id}/context",
            get(session_diagnostics::context),
        )
        .route(
            "/api/sessions/{id}/tool-details",
            get(actions::tool_details),
        )
        .route("/api/sessions/{id}/actions", post(actions::actions))
        .route(
            "/api/sessions/{id}/extensions",
            get(session_diagnostics::extensions),
        )
        .route(
            "/api/sessions/{id}/diagnostics",
            get(session_diagnostics::diagnostics),
        )
}
