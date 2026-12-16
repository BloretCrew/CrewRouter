// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! HTTP server binding, runtime pump, shared state initialization, and shutdown.

use crate::{AppState, app_routes, auth_api, connector, daemon_api};
use blora_runtime::Runtime;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;

pub(super) async fn serve_with_shutdown<F>(
    runtime: Arc<Runtime>,
    bind: SocketAddr,
    workspace: PathBuf,
    require_auth: bool,
    shutdown: F,
    connector_home: Option<PathBuf>,
) -> Result<(), String>
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let listener = TcpListener::bind(bind)
        .await
        .map_err(|err| err.to_string())?;
    serve_with_listener_and_control(
        runtime,
        listener,
        workspace,
        require_auth,
        shutdown,
        None,
        None,
        connector_home,
    )
    .await
}

pub(super) async fn serve_with_listener_and_control<F>(
    runtime: Arc<Runtime>,
    listener: TcpListener,
    workspace: PathBuf,
    require_auth: bool,
    shutdown: F,
    control_token: impl Into<Option<String>>,
    instance_id: impl Into<Option<String>>,
    connector_home: Option<PathBuf>,
) -> Result<(), String>
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let control_token = control_token.into();
    let instance_id = instance_id.into();
    let bind = listener.local_addr().map_err(|err| err.to_string())?;
    if control_token.is_some() && !bind.ip().is_loopback() {
        return Err("daemon control endpoint requires a loopback bind address".to_owned());
    }
    let runtime = if require_auth {
        Arc::new(runtime.for_multi_user())
    } else {
        runtime
    };
    let recovery_runtime = runtime.clone();
    tokio::task::spawn_blocking(move || recovery_runtime.reconcile_stale_agents())
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
    let task_recovery_runtime = runtime.clone();
    tokio::task::spawn_blocking(move || task_recovery_runtime.recover_agent_follow_up_tasks())
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
    let wakeup_runtime = runtime.clone();
    tokio::task::spawn_blocking(move || wakeup_runtime.recover_agent_message_wakeups())
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
    let (shutdown_tx, mut shutdown_rx) = tokio::sync::watch::channel(false);
    let tick_runtime = runtime.clone();
    let pump = tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(1));
        loop {
            interval.tick().await;
            let runtime = tick_runtime.clone();
            if tokio::task::spawn_blocking(move || runtime.pump())
                .await
                .is_err()
            {
                tracing::error!("runtime pump task panicked");
            }
        }
    });
    let runtime_for_shutdown = runtime.clone();
    let daemon_mode = control_token.is_some();
    let state = AppState {
        runtime,
        workspace,
        cancels: Arc::new(Mutex::new(HashMap::new())),
        require_auth,
        passport: auth_api::passport_config(),
        device_attempts: Arc::new(Mutex::new(HashMap::new())),
        passport_sessions: Arc::new(Mutex::new(HashMap::new())),
        clients: Arc::new(Mutex::new(HashMap::new())),
        run_admission: Arc::new(Mutex::new(())),
        shutdown: control_token.as_ref().map(|_| shutdown_tx.clone()),
        daemon_mode,
        stopping: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        control_token,
        connector: connector::ConnectorManager::from_env_for_home(true, connector_home.as_deref()),
    };
    let connector_task = connector::spawn_connector_task(state.clone(), shutdown_rx.clone());
    tracing::info!(
        "listening on {}",
        listener.local_addr().map_err(|err| err.to_string())?
    );
    let signal_state = state.clone();
    let signal_shutdown = shutdown_tx.clone();
    let combined_shutdown = async move {
        tokio::select! {
            _ = shutdown => {
                if signal_state.daemon_mode {
                    match daemon_api::drain(&signal_state, true).await {
                        Ok(()) => {}
                        Err(error) => {
                            tracing::error!(message = %error.0, "daemon signal drain did not complete");
                            if signal_state.stopping.load(std::sync::atomic::Ordering::SeqCst) {
                                let _ = tokio::time::timeout(
                                    Duration::from_secs(30),
                                    shutdown_rx.wait_for(|stopping| *stopping),
                                ).await;
                            }
                        }
                    }
                }
                signal_shutdown.send_replace(true);
            },
            _ = async { let _ = shutdown_rx.wait_for(|stopping| *stopping).await; } => {},
        }
    };
    let router = app_routes::build(state.clone(), instance_id);
    let result = axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(combined_shutdown)
    .await
    .map_err(|err| err.to_string());
    pump.abort();
    let _ = pump.await;
    state.connector.stop_active();
    let _ = connector_task.await;
    if !daemon_mode {
        runtime_for_shutdown.request_subagent_shutdown();
        let stopped = tokio::time::timeout(Duration::from_secs(30), async {
            while runtime_for_shutdown.subagent_shutdown_pending()? {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            Ok::<_, blora_types::BloraError>(())
        })
        .await;
        match stopped {
            Ok(Ok(())) => {}
            Ok(Err(error)) => return Err(error.to_string()),
            Err(_) => return Err("subagents did not stop within 30 seconds".to_owned()),
        }
    }
    runtime_for_shutdown.shutdown_mcp_managers();
    result
}
