// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Composition of the HTTP application routes and shared middleware.

use super::*;
use crate::{
    AppState, agents_api, assets, attachments, auth_api, auth_policy, client_state_api, connector,
    daemon_api, marketplace_api, process_api, run_controls, session_clients, session_collection,
    session_controls, session_events, session_lifecycle_api, session_runs, system_api, tasks_api,
    teams_api, usage_api, websocket, workbench,
};
use axum::Router;

pub(super) fn build(state: AppState, instance_id: Option<String>) -> Router {
    Router::new()
        .merge(workbench::routes())
        .merge(connector::routes())
        .route(
            "/health",
            get(move || system_api::health(instance_id.clone())),
        )
        .route("/daemon/status", get(daemon_api::status))
        .route("/daemon/stop", post(daemon_api::stop))
        .route("/", get(assets::index))
        .route("/app.js", get(assets::app_js))
        .route("/web-access.js", get(assets::web_access_js))
        .route("/imagine.js", get(assets::imagine_js))
        .route("/app.css", get(assets::app_css))
        .route("/liquid.css", get(assets::liquid_css))
        .route("/liquid.js", get(assets::liquid_js))
        .route("/mobile.css", get(assets::mobile_css))
        .route("/mobile.js", get(assets::mobile_js))
        .route("/right-panel.js", get(assets::right_panel_js))
        .route("/thinking-orbs-host.js", get(assets::thinking_orbs_host))
        .route(
            "/vendor/thinking-orbs.engine.js",
            get(assets::thinking_orbs_engine),
        )
        .route("/vendor/{*path}", get(assets::vendor_asset))
        .route("/brand/avatar.jpg", get(assets::favicon))
        .route("/favicon.ico", get(assets::favicon))
        .route("/auth/start", get(auth_api::passport_start))
        .route("/api/auth/url", get(auth_api::passport_url))
        .route("/api/auth/device", get(auth_api::passport_device))
        .route(
            "/api/auth/device/poll",
            post(auth_api::passport_device_poll),
        )
        .route(
            "/api/auth/device/cancel",
            post(auth_api::passport_device_cancel),
        )
        .route("/onboarding.js", get(assets::onboarding_js))
        .route("/auth/callback", get(auth_api::passport_callback))
        .route("/api/auth/me", get(auth_api::auth_me))
        .route("/api/auth/logout", post(auth_api::auth_logout))
        .merge(session_collection::routes())
        .merge(session_controls::routes())
        .merge(teams_api::routes())
        .merge(process_api::routes())
        .route("/api/mcp/servers", get(system_api::mcp_servers))
        .route("/api/mcp/metrics", get(system_api::mcp_metrics))
        .merge(attachments::routes())
        .merge(session_runs::routes())
        .merge(session_clients::routes())
        .merge(session_events::routes())
        .merge(session_lifecycle_api::routes())
        .merge(run_controls::routes())
        .merge(agents_api::routes())
        .route("/api/usage", get(usage_api::usage))
        .route("/api/usage/activity", get(usage_api::usage_activity))
        .route("/api/plugins", get(system_api::plugins))
        .merge(tasks_api::routes())
        .route(
            "/api/workspace/file",
            get(workbench::workspace_file).put(workbench::write_workspace_file),
        )
        .route("/api/settings", get(system_api::settings))
        .route(
            "/api/web-access",
            get(web_access_api::read).put(web_access_api::update),
        )
        .route(
            "/api/tui/preferences",
            get(client_state_api::tui_preferences).post(client_state_api::update_tui_preferences),
        )
        .route(
            "/api/tui/permission-shadow/{candidate_id}",
            post(client_state_api::label_shadow_evaluation),
        )
        .route(
            "/api/sessions/{id}/tui/editor-workspace",
            get(client_state_api::session_editor_workspace)
                .put(client_state_api::update_session_editor_workspace),
        )
        .route("/api/login", post(auth_api::login))
        .route(
            "/api/marketplace",
            get(marketplace_api::marketplace).post(marketplace_api::install_market_plugin),
        )
        .route("/ws", get(websocket::upgrade))
        .layer(CorsLayer::new())
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth_policy::gateway_auth,
        ))
        .with_state(state)
}
