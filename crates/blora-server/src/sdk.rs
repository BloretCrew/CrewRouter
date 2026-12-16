// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Narrow v1 SDK routes for a dedicated, trusted deployment. This is not an OS sandbox.

use super::*;
use crate::run_controls::cancel_session;
use crate::session_controls::show_session;
use axum::extract::DefaultBodyLimit;
use blora_types::HarnessKind;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::watch;

const PREFIX: &str = "/api/sdk/v1";

/// Serve only the SDK v1 API on a loopback HTTP listener. The caller must hold
/// exclusive ownership of a dedicated store for the lifetime of the runtime and
/// use a trusted HTTPS reverse proxy for remote clients.
pub async fn serve_sdk_gateway<F>(
    runtime: Arc<Runtime>,
    listener: TcpListener,
    workspace: PathBuf,
    shutdown: F,
) -> Result<(), String>
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    if !listener
        .local_addr()
        .map_err(|err| err.to_string())?
        .ip()
        .is_loopback()
    {
        return Err(
            "SDK gateway requires a loopback bind address (use a trusted HTTPS reverse proxy)"
                .to_owned(),
        );
    }
    let workspace = workspace.canonicalize().map_err(|err| err.to_string())?;
    if !workspace.is_dir() || workspace.to_str().is_none() {
        return Err("SDK gateway workspace must be a UTF-8 directory path".to_owned());
    }
    // These native runtime settings can start programs, modify the workspace,
    // or enable tool egress regardless of RunOptions. Fail closed instead of
    // modifying the process environment.
    for key in [
        "BLORA_HOOKS_DIR",
        "BLORA_MCP_COMMAND",
        "BLORA_WORKTREE",
        "BLORA_NETWORK",
    ] {
        if std::env::var_os(key).is_some() {
            return Err(format!("unset {key} before running the SDK gateway"));
        }
    }
    runtime
        .recover_interrupted_run_requests()
        .map_err(|err| err.to_string())?;
    runtime
        .recover_agent_follow_up_tasks()
        .map_err(|err| err.to_string())?;
    let (stop, _) = watch::channel(false);
    let state = sdk_state(runtime, workspace, stop.clone());
    let shutdown_state = state.clone();
    axum::serve(listener, sdk_app(state))
        .with_graceful_shutdown(async move {
            shutdown.await;
            let _admission = shutdown_state
                .run_admission
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            shutdown_state.stopping.store(true, Ordering::SeqCst);
            stop.send_replace(true);
            let cancels = shutdown_state
                .cancels
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            for token in cancels.values() {
                token.cancel();
            }
        })
        .await
        .map_err(|err| err.to_string())
}

fn sdk_state(runtime: Arc<Runtime>, workspace: PathBuf, stop: watch::Sender<bool>) -> AppState {
    AppState {
        runtime,
        workspace,
        cancels: Arc::default(),
        require_auth: true,
        passport: None,
        device_attempts: Arc::default(),
        passport_sessions: Arc::default(),
        clients: Arc::default(),
        run_admission: Arc::default(),
        shutdown: Some(stop),
        control_token: None,
        daemon_mode: false,
        stopping: Arc::new(AtomicBool::new(false)),
        connector: crate::connector::ConnectorManager::from_env(false),
    }
}

fn sdk_app(state: AppState) -> Router {
    let routes = Router::new()
        .route("/health", get(sdk_health))
        .route("/sessions", get(list_sessions).post(sdk_create_session))
        .route("/sessions/{id}", get(show_session))
        .route("/sessions/{id}/runs", post(sdk_submit_run))
        .route("/sessions/{id}/runs/{request_id}", get(session_run_status))
        .route("/sessions/{id}/cancel", post(cancel_session))
        .route(
            "/sessions/{id}/events",
            get(crate::session_events::session_events),
        )
        .route("/sessions/{id}/events/history", get(session_event_history));
    // Mount before layering auth: the shared middleware sees the full /api/ path.
    Router::new()
        .nest(PREFIX, routes)
        .layer(DefaultBodyLimit::max(128 * 1024))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth_policy::gateway_auth,
        ))
        .layer(axum::middleware::from_fn(no_store))
        .with_state(state)
}

async fn no_store(request: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn sdk_health() -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "service": "blora-sdk-gateway",
        "protocol_version": 1,
        "status": "ready",
        "capabilities": ["sessions.read", "sessions.create", "runs.status", "events.history"],
    }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SdkCreateBody {
    title: Option<String>,
    workspace: Option<String>,
    mode: Option<String>,
}

async fn sdk_create_session(
    state: State<AppState>,
    headers: HttpHeaderMap,
    Json(body): Json<SdkCreateBody>,
) -> Result<Json<SessionJson>, ApiError> {
    if body.workspace.as_deref().is_some_and(|path| path != ".")
        || body.mode.as_deref().is_some_and(|mode| mode != "code")
    {
        return Err(ApiError::forbidden());
    }
    create_session(
        state,
        headers,
        Json(CreateBody {
            title: body.title,
            workspace: None,
            mode: None,
        }),
    )
    .await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SdkRunBody {
    prompt: String,
    request_id: Option<String>,
}

async fn sdk_submit_run(
    State(state): State<AppState>,
    headers: HttpHeaderMap,
    Path(id): Path<String>,
    Json(body): Json<SdkRunBody>,
) -> Result<(StatusCode, Json<RunAccepted>), ApiError> {
    let session_id = SessionId::parse(&id)?;
    ensure_session(&state, &headers, &session_id)?;
    let session = state.runtime.show_session(&session_id)?;
    if session.harness != HarnessKind::Blora
        || !session.session.as_ref().is_some_and(|meta| {
            meta.mode == Mode::Code && FsPath::new(&meta.workspace_path) == state.workspace
        })
    {
        return Err(ApiError::forbidden());
    }
    if body.prompt.trim().is_empty() {
        return Err(ApiError("prompt is empty".to_owned()));
    }
    if body.request_id.as_deref().is_some_and(|id| {
        id.is_empty()
            || id.len() > 200
            || matches!(id, "." | "..")
            || id
                .chars()
                .any(|ch| ch == '/' || ch == '\\' || ch.is_control())
    }) {
        return Err(ApiError("invalid request_id".to_owned()));
    }
    // Explicit server settings avoid inheriting a provider/model choice from an
    // existing session. No client-controlled provider, model, permission or harness.
    let provider = std::env::var("BLORA_PROVIDER")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_default();
    let model = std::env::var("BLORA_MODEL")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_default();
    let options = RunOptions {
        provider,
        model,
        read_only: true,
        permission: Some(PermissionMode::Plan),
        ..RunOptions::default()
    };
    session_runs::submit_run(
        state,
        session_id,
        body.prompt,
        body.request_id,
        options,
        None,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    async fn request(base: &str, path: &str, token: &str, body: Option<Value>) -> (u16, String) {
        let url = format!("{base}{path}");
        let token = token.to_owned();
        tokio::task::spawn_blocking(move || {
            let request = ureq::request(if body.is_some() { "POST" } else { "GET" }, &url)
                .timeout(Duration::from_secs(5));
            let request = if token.is_empty() {
                request
            } else {
                request.set("Authorization", &format!("Bearer {token}"))
            };
            let response = match body {
                Some(body) => request.send_json(body),
                None => request.call(),
            };
            let response = match response {
                Ok(response) | Err(ureq::Error::Status(_, response)) => response,
                Err(error) => panic!("{error}"),
            };
            (response.status(), response.into_string().unwrap())
        })
        .await
        .unwrap()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sdk_api_auth_admission_history_and_restart_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().canonicalize().unwrap();
        let config = blora_runtime::RuntimeConfig {
            provider: blora_runtime::ProviderSource::Explicit(Arc::new(
                blora_model_test::ScriptedProvider::new(),
            )),
            ..blora_runtime::RuntimeConfig::legacy()
        };
        let runtime = Arc::new(Runtime::with_config(
            blora_storage::SqliteStore::open_in_memory().unwrap(),
            config,
        ));
        let (owner, token) = runtime.create_user("sdk-owner").unwrap();
        let (_, other) = runtime.create_user("sdk-other").unwrap();
        let existing = runtime
            .create_session(CreateSession {
                title: Some("previous session".to_owned()),
                workspace_path: workspace.display().to_string(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        runtime.set_session_user(&existing, &owner.id).unwrap();
        runtime
            .reserve_run_request(&existing, "old-request", "hash")
            .unwrap();
        let before_recovery = runtime.last_sequence(&existing).unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(serve_sdk_gateway(
            runtime.clone(),
            listener,
            workspace,
            async {
                let _ = stopped.await;
            },
        ));
        let health = format!("{PREFIX}/health");
        assert_eq!(request(&base, &health, "", None).await.0, 401);
        assert_eq!(request(&base, &health, "blt_wrong", None).await.0, 401);
        let (status, body) = request(&base, &health, &token, None).await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap(),
            json!({
                "service": "blora-sdk-gateway", "protocol_version": 1, "status": "ready",
                "capabilities": ["sessions.read", "sessions.create", "runs.status", "events.history"],
            })
        );
        for path in [
            "/",
            "/health",
            "/api/sessions",
            "/api/login",
            "/daemon/status",
            "/api/sdk/v1/tasks",
        ] {
            assert_eq!(request(&base, path, &token, None).await.0, 404, "{path}");
        }

        let recovery_path = format!("{PREFIX}/sessions/{existing}/runs/old-request");
        let (status, body) = request(&base, &recovery_path, &token, None).await;
        assert_eq!(status, 200, "{body}");
        let recovered: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(recovered["status"], "interrupted");
        assert_eq!(recovered["recovery_guidance"]["automatic_replay"], false);
        assert_eq!(runtime.last_sequence(&existing).unwrap(), before_recovery);

        let sessions = format!("{PREFIX}/sessions");
        for forbidden in [json!({"workspace":".."}), json!({"mode":"imagine"})] {
            assert_eq!(
                request(&base, &sessions, &token, Some(forbidden)).await.0,
                403
            );
        }
        assert_eq!(
            request(
                &base,
                &sessions,
                &token,
                Some(json!({"harness":"external"}))
            )
            .await
            .0,
            422
        );
        let (status, body) = request(
            &base,
            &sessions,
            &token,
            Some(json!({"title":"SDK test","mode":"code","workspace":"."})),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let created: Value = serde_json::from_str(&body).unwrap();
        let id = created["id"].as_str().unwrap();
        let session = format!("{sessions}/{id}");
        let runs = format!("{session}/runs");
        let run = format!("{runs}/sdk-request");
        let history = format!("{session}/events/history");
        let events = format!("{session}/events?after=0");
        assert_eq!(
            request(&base, &sessions, &other, None).await,
            (200, "[]".to_owned())
        );
        for path in [&session, &run, &history, &events] {
            assert_eq!(request(&base, path, &other, None).await.0, 403, "{path}");
        }
        assert_eq!(
            request(&base, &format!("{session}/cancel"), &other, Some(json!({})))
                .await
                .0,
            403
        );
        let submit = json!({"prompt":"hello","request_id":"sdk-request"});
        assert_eq!(
            request(&base, &runs, &other, Some(submit.clone())).await.0,
            403
        );
        for forbidden in [
            "permission_mode",
            "auto_approve",
            "confirmed",
            "harness",
            "provider",
            "model",
            "worktree",
            "mock",
        ] {
            let mut input = submit.clone();
            input[forbidden] = json!("not allowed");
            assert_eq!(
                request(&base, &runs, &token, Some(input)).await.0,
                422,
                "{forbidden}"
            );
        }
        assert_eq!(request(&base, &run, &token, None).await.0, 404);
        assert_eq!(
            request(&base, &runs, &token, Some(submit.clone())).await.0,
            202
        );
        let done = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let (status, body) = request(&base, &run, &token, None).await;
                assert_eq!(status, 200, "{body}");
                let result: Value = serde_json::from_str(&body).unwrap();
                if result["status"] != "running" {
                    break result;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(done["status"], "succeeded", "{done}");
        assert_eq!(
            request(&base, &runs, &token, Some(submit.clone())).await.0,
            202
        );
        let mut changed = submit;
        changed["prompt"] = json!("different prompt");
        assert_eq!(request(&base, &runs, &token, Some(changed)).await.0, 409);
        let (status, body) =
            request(&base, &format!("{history}?after=0&limit=1"), &token, None).await;
        assert_eq!(status, 200, "{body}");
        let page: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(page["events"][0]["type"], "session.created");
        assert_eq!(page["next_after"], 1);
        assert_eq!(page["has_more"], true);
        assert!(
            runtime
                .events(&SessionId::parse(id).unwrap())
                .unwrap()
                .iter()
                .any(|event| {
                    event.event_type == "run.created" && event.payload["permission_mode"] == "plan"
                })
        );

        let (connected, wait_connected) = tokio::sync::oneshot::channel::<()>();
        let stream = tokio::task::spawn_blocking(move || {
            use std::io::{BufRead, BufReader};
            let response = ureq::get(&format!("{base}{events}"))
                .timeout(Duration::from_secs(5))
                .set("Authorization", &format!("Bearer {token}"))
                .call()
                .unwrap();
            assert!(
                response
                    .header("content-type")
                    .unwrap()
                    .starts_with("text/event-stream")
            );
            assert_eq!(response.header("cache-control"), Some("no-store"));
            let mut reader = BufReader::new(response.into_reader());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert!(line.contains("snapshot"), "{line}");
            connected.send(()).unwrap();
            loop {
                line.clear();
                if reader.read_line(&mut line).unwrap() == 0 {
                    break;
                }
            }
        });
        wait_connected.await.unwrap();
        stop.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(3), server)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        stream.await.unwrap();
    }
}
