// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::assets::{THINKING_ORBS_ENGINE, THINKING_ORBS_HOST, resolve_vendor};
use super::*;
use std::time::Instant;
use tower::ServiceExt;

#[path = "session_inputs_http.rs"]
mod session_inputs_http;

#[test]
fn cancel_map_cleanup_removes_session_after_panic() {
    let map = Arc::new(Mutex::new(HashMap::new()));
    map.lock()
        .unwrap()
        .insert("ses_panic".to_owned(), CancelToken::new().into());
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe({
        let map = map.clone();
        move || {
            let _cleanup = super::session_runs::CancelMapCleanup {
                map,
                id: "ses_panic".to_owned(),
            };
            panic!("simulated run task panic");
        }
    }));
    assert!(result.is_err());
    assert!(!map.lock().unwrap().contains_key("ses_panic"));
}

#[derive(Clone, Default)]
struct MockOAuth {
    issued: Arc<std::sync::atomic::AtomicUsize>,
    calls: Arc<Mutex<Vec<String>>>,
    replies: Arc<Mutex<HashMap<String, Vec<serde_json::Value>>>>,
    gate: Arc<tokio::sync::Notify>,
    entered: Arc<tokio::sync::Notify>,
    blocked: Arc<std::sync::atomic::AtomicBool>,
}

async fn mock_device(State(mock): State<MockOAuth>) -> Json<serde_json::Value> {
    let n = mock
        .issued
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    Json(
        serde_json::json!({"device_code":format!("dc{n}"),"user_code":format!("USER{n}"),
            "verification_uri":"https://passport.example/verify","expires_in":600,"interval":1}),
    )
}

async fn mock_token(State(mock): State<MockOAuth>, body: String) -> Response {
    assert!(body.contains("client_id=test") && body.contains("client_secret=secret"));
    let code = body
        .split('&')
        .find_map(|part| part.strip_prefix("device_code="))
        .unwrap()
        .to_owned();
    mock.calls.lock().unwrap().push(code.clone());
    if mock.blocked.load(std::sync::atomic::Ordering::SeqCst) {
        mock.entered.notify_one();
        mock.gate.notified().await;
    }
    let value = mock
        .replies
        .lock()
        .unwrap()
        .get_mut(&code)
        .and_then(|rows| {
            if rows.is_empty() {
                None
            } else {
                Some(rows.remove(0))
            }
        })
        .unwrap_or_else(|| serde_json::json!({"error":"authorization_pending"}));
    let status = if value.get("error").is_some() {
        StatusCode::BAD_REQUEST
    } else {
        StatusCode::OK
    };
    (status, Json(value)).into_response()
}

async fn mock_user(headers: HttpHeaderMap) -> Json<serde_json::Value> {
    assert_eq!(
        headers.get(header::AUTHORIZATION).unwrap(),
        "Bearer access-test"
    );
    Json(serde_json::json!({"username":"alice","nickname":"Alice","email":"alice@example.test"}))
}

pub(crate) fn test_runtime(store: blora_storage::SqliteStore) -> Runtime {
    let mut config = blora_runtime::RuntimeConfig::legacy();
    config.provider = blora_runtime::ProviderSource::Explicit(std::sync::Arc::new(
        blora_model_test::ScriptedProvider::new(),
    ));
    Runtime::with_config(store, config)
}

pub(crate) fn message_test_state(runtime: Arc<Runtime>, workspace: PathBuf) -> AppState {
    AppState {
        runtime,
        workspace,
        cancels: Arc::new(Mutex::new(HashMap::new())),
        require_auth: false,
        passport: None,
        device_attempts: Arc::new(Mutex::new(HashMap::new())),
        passport_sessions: Arc::new(Mutex::new(HashMap::new())),
        clients: Arc::new(Mutex::new(HashMap::new())),
        run_admission: Arc::new(Mutex::new(())),
        shutdown: None,
        control_token: None,
        daemon_mode: false,
        stopping: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        connector: crate::connector::ConnectorManager::from_env(false),
    }
}

struct OAuthHarness {
    _dir: tempfile::TempDir,
    state: AppState,
    mock: MockOAuth,
    base: String,
    servers: Vec<tokio::task::JoinHandle<()>>,
}

impl Drop for OAuthHarness {
    fn drop(&mut self) {
        for server in &self.servers {
            server.abort();
        }
    }
}

impl OAuthHarness {
    async fn with_state(state: AppState) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let router = app(state.clone());
        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        Self {
            _dir: dir,
            state,
            mock: MockOAuth::default(),
            base,
            servers: vec![server],
        }
    }

    async fn new(require_auth: bool) -> Self {
        let mock = MockOAuth::default();
        let oauth = Router::new()
            .route("/oauth/device/code", post(mock_device))
            .route("/oauth/token", post(mock_token))
            .route("/oauth/userinfo", get(mock_user))
            .with_state(mock.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let oauth_base = format!("http://{}", listener.local_addr().unwrap());
        let oauth_server = tokio::spawn(async move {
            axum::serve(listener, oauth).await.unwrap();
        });
        let dir = tempfile::tempdir().unwrap();
        let runtime = Arc::new(test_runtime(
            blora_storage::SqliteStore::open(dir.path().join("state.sqlite")).unwrap(),
        ));
        let state = AppState {
            runtime,
            workspace: dir.path().to_path_buf(),
            cancels: Arc::new(Mutex::new(HashMap::new())),
            require_auth,
            passport: Some(PassportConfig::new("test", "secret", oauth_base).unwrap()),
            device_attempts: Arc::new(Mutex::new(HashMap::new())),
            passport_sessions: Arc::new(Mutex::new(HashMap::new())),
            clients: Arc::new(Mutex::new(HashMap::new())),
            run_admission: Arc::new(Mutex::new(())),
            shutdown: None,
            control_token: None,
            daemon_mode: false,
            stopping: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            connector: crate::connector::ConnectorManager::from_env(false),
        };
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let router = app(state.clone());
        let server = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        Self {
            _dir: dir,
            state,
            mock,
            base,
            servers: vec![oauth_server, server],
        }
    }

    async fn control_json_request(
        &self,
        path: &str,
        token: &str,
        body: serde_json::Value,
    ) -> (u16, String) {
        let url = format!("{}{path}", self.base);
        let token = token.to_owned();
        tokio::task::spawn_blocking(move || {
            let response = match ureq::post(&url)
                .set("X-Blora-Daemon-Control", &token)
                .send_json(body)
            {
                Ok(response) | Err(ureq::Error::Status(_, response)) => response,
                Err(error) => panic!("{error}"),
            };
            (response.status(), response.into_string().unwrap())
        })
        .await
        .unwrap()
    }

    async fn control_request(&self, path: &str, token: &str, post: bool) -> (u16, String) {
        let url = format!("{}{path}", self.base);
        let token = token.to_owned();
        tokio::task::spawn_blocking(move || {
            let request = if post {
                ureq::post(&url)
            } else {
                ureq::get(&url)
            }
            .set("X-Blora-Daemon-Control", &token);
            let response = match request.call() {
                Ok(response) | Err(ureq::Error::Status(_, response)) => response,
                Err(error) => panic!("{error}"),
            };
            (response.status(), response.into_string().unwrap())
        })
        .await
        .unwrap()
    }

    async fn request(
        &self,
        path: &str,
        cookie: &str,
        body: Option<serde_json::Value>,
        bearer: &str,
    ) -> (u16, String, String) {
        let url = format!("{}{path}", self.base);
        let cookie = cookie.to_owned();
        let bearer = bearer.to_owned();
        tokio::task::spawn_blocking(move || {
            let mut request = if body.is_some() {
                ureq::post(&url)
            } else {
                ureq::get(&url)
            };
            if !cookie.is_empty() {
                request = request.set("Cookie", &cookie);
            }
            if !bearer.is_empty() {
                request = request.set("Authorization", &format!("Bearer {bearer}"));
            }
            let result = match body {
                Some(body) => request
                    .set("Content-Type", "application/json")
                    .send_string(&body.to_string()),
                None => request.call(),
            };
            let response = match result {
                Ok(response) | Err(ureq::Error::Status(_, response)) => response,
                Err(err) => panic!("{err}"),
            };
            let status = response.status();
            let cookie = response.header("Set-Cookie").unwrap_or("").to_owned();
            (status, cookie, response.into_string().unwrap())
        })
        .await
        .unwrap()
    }

    async fn put_json(&self, path: &str, body: serde_json::Value, bearer: &str) -> (u16, String) {
        let url = format!("{}{path}", self.base);
        let bearer = bearer.to_owned();
        tokio::task::spawn_blocking(move || {
            let response = match ureq::put(&url)
                .set("Content-Type", "application/json")
                .set("Authorization", &format!("Bearer {bearer}"))
                .send_string(&body.to_string())
            {
                Ok(response) | Err(ureq::Error::Status(_, response)) => response,
                Err(error) => panic!("{error}"),
            };
            (response.status(), response.into_string().unwrap())
        })
        .await
        .unwrap()
    }

    async fn delete(&self, path: &str) -> (u16, String) {
        let url = format!("{}{path}", self.base);
        tokio::task::spawn_blocking(move || {
            let response = match ureq::request("DELETE", &url).call() {
                Ok(response) | Err(ureq::Error::Status(_, response)) => response,
                Err(err) => panic!("{err}"),
            };
            let status = response.status();
            (status, response.into_string().unwrap())
        })
        .await
        .unwrap()
    }

    async fn start(&self, cookie: &str) -> (String, String) {
        let (status, cookie, body) = self.request("/api/auth/device", cookie, None, "").await;
        assert_eq!(status, 200, "{body}");
        assert!(cookie.contains("HttpOnly; SameSite=Strict"));
        let body: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert!(body.get("device_code").is_none());
        (
            body["attempt_id"].as_str().unwrap().to_owned(),
            cookie.split(';').next().unwrap().to_owned(),
        )
    }

    fn ready(&self, id: &str) {
        self.state
            .device_attempts
            .lock()
            .unwrap()
            .get_mut(id)
            .unwrap()
            .next_poll = std::time::Instant::now();
    }

    fn reply(&self, id: &str, value: serde_json::Value) {
        let attempts = self.state.device_attempts.lock().unwrap();
        let device = &attempts[id].device;
        let code = self
            .state
            .passport
            .as_ref()
            .unwrap()
            .device_code(device)
            .to_owned();
        self.mock
            .replies
            .lock()
            .unwrap()
            .entry(code)
            .or_default()
            .push(value);
    }

    async fn poll(&self, id: &str, cookie: &str) -> (u16, String, String) {
        self.request(
            "/api/auth/device/poll",
            cookie,
            Some(serde_json::json!({"attempt_id":id})),
            "",
        )
        .await
    }

    fn addr(&self) -> String {
        self.base
            .strip_prefix("http://")
            .expect("harness base is http")
            .to_owned()
    }

    /// Send a raw HTTP/1.1 request so tests control `Host` and `Origin`
    /// exactly; `ureq` always derives `Host` from the URL.
    async fn raw(&self, request: String) -> (u16, String) {
        let addr = self.addr();
        let text = tokio::task::spawn_blocking(move || {
            use std::io::{Read, Write};
            let mut stream = std::net::TcpStream::connect(&addr).unwrap();
            stream
                .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                .unwrap();
            stream.write_all(request.as_bytes()).unwrap();
            stream.flush().unwrap();
            let mut buf = Vec::new();
            let _ = stream.read_to_end(&mut buf);
            String::from_utf8_lossy(&buf).into_owned()
        })
        .await
        .unwrap();
        let status = text
            .split_whitespace()
            .nth(1)
            .and_then(|code| code.parse().ok())
            .unwrap_or(0);
        (status, text)
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn single_user_rejects_dns_rebinding_host() {
    let h = OAuthHarness::new(false).await;
    let port = h.addr().rsplit(':').next().unwrap().to_owned();
    let (status, body) = h
        .raw(format!(
            "GET /api/sessions HTTP/1.1\r\nHost: evil.example:{port}\r\n\
                 Origin: http://evil.example:{port}\r\nConnection: close\r\n\r\n"
        ))
        .await;
    assert_eq!(status, 403, "{body}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn single_user_rejects_missing_host() {
    let h = OAuthHarness::new(false).await;
    // HTTP/1.0 permits an absent Host header; HTTP/1.1 would be rejected by
    // hyper before the middleware runs.
    let (status, body) = h
        .raw("GET /api/sessions HTTP/1.0\r\nConnection: close\r\n\r\n".to_owned())
        .await;
    assert_eq!(status, 403, "{body}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn single_user_accepts_loopback_hosts() {
    let h = OAuthHarness::new(false).await;
    let port = h.addr().rsplit(':').next().unwrap().to_owned();
    for host in [
        format!("127.0.0.1:{port}"),
        format!("localhost:{port}"),
        format!("[::1]:{port}"),
    ] {
        let (status, body) = h
            .raw(format!(
                "GET /api/sessions HTTP/1.1\r\nHost: {host}\r\n\
                     Connection: close\r\n\r\n"
            ))
            .await;
        assert_eq!(status, 200, "{host}: {body}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn single_user_rejects_cross_origin_requests() {
    let h = OAuthHarness::new(false).await;
    let port = h.addr().rsplit(':').next().unwrap().to_owned();
    let (status, body) = h
        .raw(format!(
            "GET /api/sessions HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\
                 Origin: http://evil.example\r\nConnection: close\r\n\r\n"
        ))
        .await;
    assert_eq!(status, 403, "{body}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_control_server_rejects_non_loopback_listener() {
    let Some(address) = std::net::UdpSocket::bind("0.0.0.0:0")
        .ok()
        .and_then(|socket| socket.local_addr().ok())
        .filter(|address| !address.ip().is_loopback())
    else {
        return;
    };
    let listener = match TcpListener::bind(address).await {
        Ok(listener) => listener,
        Err(_) => return,
    };
    let dir = tempfile::tempdir().unwrap();
    let runtime = Arc::new(test_runtime(
        blora_storage::SqliteStore::open(dir.path().join("state.sqlite")).unwrap(),
    ));
    let error = serve_with_listener_and_control(
        runtime,
        listener,
        dir.path().to_path_buf(),
        false,
        std::future::pending(),
        "control-token".to_owned(),
        "test-instance".to_owned(),
    )
    .await
    .unwrap_err();
    assert!(error.contains("requires a loopback bind address"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_control_routes_require_token_and_stop_gracefully() {
    let h = OAuthHarness::new(false).await;
    let (status, _) = h.control_request("/daemon/status", "wrong", false).await;
    assert_eq!(status, 401);

    let (shutdown, mut shutdown_rx) = tokio::sync::watch::channel(false);
    let state = AppState {
        runtime: h.state.runtime.clone(),
        workspace: h.state.workspace.clone(),
        cancels: Arc::new(Mutex::new(HashMap::new())),
        require_auth: false,
        passport: None,
        device_attempts: Arc::new(Mutex::new(HashMap::new())),
        passport_sessions: Arc::new(Mutex::new(HashMap::new())),
        clients: Arc::new(Mutex::new(HashMap::new())),
        run_admission: Arc::new(Mutex::new(())),
        shutdown: Some(shutdown.clone()),
        control_token: Some("private-test-token".to_owned()),
        daemon_mode: true,
        stopping: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        connector: crate::connector::ConnectorManager::from_env(false),
    };
    let router = app(state);
    let response = daemon_status(State(h.state.clone()), HttpHeaderMap::new()).await;
    assert!(response.is_err());
    let unauthorized_stop = daemon_stop(
        State(h.state.clone()),
        HttpHeaderMap::new(),
        Json(DaemonStopBody {
            stop_running: false,
        }),
    )
    .await;
    assert!(unauthorized_stop.is_err());
    let authorized = HttpHeaderMap::from_iter([(
        "x-blora-daemon-control".parse().unwrap(),
        "private-test-token".parse().unwrap(),
    )]);
    let authorized_state = shutdown_test_state(
        h.state.runtime.clone(),
        &h.state.workspace,
        shutdown.clone(),
    );
    let active_cancel = CancelToken::new();
    authorized_state
        .cancels
        .lock()
        .unwrap()
        .insert("ses_active".to_owned(), active_cancel.clone().into());
    let rejected = daemon_stop(
        State(authorized_state.clone()),
        authorized.clone(),
        Json(DaemonStopBody {
            stop_running: false,
        }),
    )
    .await;
    assert!(rejected.is_err());
    assert!(!*shutdown_rx.borrow());
    let cleanup_cancels = authorized_state.cancels.clone();
    let cleanup_token = active_cancel.clone();
    tokio::spawn(async move {
        while !cleanup_token.is_cancelled() {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        cleanup_cancels.lock().unwrap().remove("ses_active");
    });
    let accepted = daemon_stop(
        State(authorized_state.clone()),
        authorized,
        Json(DaemonStopBody { stop_running: true }),
    )
    .await;
    assert!(accepted.is_ok());
    assert!(active_cancel.is_cancelled());
    assert!(
        authorized_state
            .stopping
            .load(std::sync::atomic::Ordering::SeqCst)
    );
    assert!(*shutdown_rx.borrow_and_update());
    let _ = router;
}

fn shutdown_test_state(
    runtime: Arc<Runtime>,
    workspace: &FsPath,
    shutdown: tokio::sync::watch::Sender<bool>,
) -> AppState {
    AppState {
        runtime,
        workspace: workspace.to_path_buf(),
        cancels: Arc::new(Mutex::new(HashMap::new())),
        require_auth: false,
        passport: None,
        device_attempts: Arc::new(Mutex::new(HashMap::new())),
        passport_sessions: Arc::new(Mutex::new(HashMap::new())),
        clients: Arc::new(Mutex::new(HashMap::new())),
        run_admission: Arc::new(Mutex::new(())),
        shutdown: Some(shutdown),
        control_token: Some("private-test-token".to_owned()),
        daemon_mode: true,
        stopping: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        connector: crate::connector::ConnectorManager::from_env(false),
    }
}

#[tokio::test]
async fn daemon_stop_times_out_with_unfinished_subagents_and_can_be_retried() {
    let store = Arc::new(blora_storage::SqliteStore::open_in_memory().unwrap());
    let runtime = Arc::new(Runtime::from_store(
        store.clone(),
        blora_runtime::RuntimeConfig::legacy(),
    ));
    let (shutdown, receiver) = tokio::sync::watch::channel(false);
    let workspace = tempfile::tempdir().unwrap();
    let state = shutdown_test_state(runtime, workspace.path(), shutdown);
    let create_session = |parent_session_id| {
        state
            .runtime
            .create_session(blora_storage::CreateSession {
                title: None,
                workspace_path: workspace.path().display().to_string(),
                mode: Mode::Code,
                parent_session_id,
            })
            .unwrap()
    };
    let parent = create_session(None);
    let child = create_session(Some(parent.clone()));
    let id = blora_types::AgentId::generate();
    let now = chrono::Utc::now();
    store
        .insert_agent(&blora_storage::AgentRecord {
            id: id.clone(),
            parent_session_id: parent,
            child_session_id: child,
            role: "worker".into(),
            depth: 1,
            status: "running".into(),
            budget_turns: 1,
            workspace_read_only: false,
            summary: None,
            summary_delivered: false,
            owner_pid: Some(std::process::id()),
            cancel_requested: false,
            created_at: now,
            updated_at: now,
        })
        .unwrap();

    let rejected = crate::daemon_api::drain(&state, false).await.unwrap_err();
    assert!(rejected.0.contains("active subagents"));
    let timeout = Duration::from_millis(10);
    let expired = crate::daemon_api::drain_with_timeout(&state, true, timeout)
        .await
        .unwrap_err();
    assert!(expired.0.contains("did not stop"));
    assert!(!*receiver.borrow());
    assert_eq!(store.get_agent(&id).unwrap().status, "running");

    store
        .finish_agent_with_event(
            &id,
            "cancelled",
            None,
            blora_events::KnownPayload::SubagentFailed(blora_events::SubagentFailed {
                agent_id: id.clone(),
                error: "cancelled".into(),
                status: Some("cancelled".into()),
            }),
            chrono::Utc::now(),
            None,
        )
        .unwrap();
    crate::daemon_api::drain_with_timeout(&state, true, timeout)
        .await
        .unwrap_or_else(|error| panic!("{}", error.0));
    assert!(*receiver.borrow());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn agent_cancel_route_distinguishes_requested_and_terminal() {
    let dir = tempfile::tempdir().unwrap();
    let state = AppState {
        runtime: Arc::new(test_runtime(
            blora_storage::SqliteStore::open_in_memory().unwrap(),
        )),
        workspace: dir.path().to_path_buf(),
        cancels: Arc::new(Mutex::new(HashMap::new())),
        require_auth: false,
        passport: None,
        device_attempts: Arc::new(Mutex::new(HashMap::new())),
        passport_sessions: Arc::new(Mutex::new(HashMap::new())),
        clients: Arc::new(Mutex::new(HashMap::new())),
        run_admission: Arc::new(Mutex::new(())),
        shutdown: None,
        control_token: None,
        daemon_mode: false,
        stopping: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        connector: crate::connector::ConnectorManager::from_env(false),
    };
    let workspace = state.workspace.to_string_lossy().into_owned();
    let parent = state
        .runtime
        .create_session(blora_storage::CreateSession {
            title: Some("parent".to_owned()),
            workspace_path: workspace,
            mode: Mode::Code,
            parent_session_id: None,
        })
        .unwrap();
    let id = blora_types::AgentId::parse(
        &state
            .runtime
            .spawn_subagent_background(
                &parent,
                "code",
                "wait",
                &RunOptions {
                    auto_approve: true,
                    ..RunOptions::default()
                },
            )
            .unwrap(),
    )
    .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while state.runtime.get_subagent(&id).unwrap().status != "running" {
        assert!(Instant::now() < deadline, "agent did not start");
        std::thread::sleep(Duration::from_millis(5));
    }
    let path = format!("/api/agents/{id}/cancel");
    let response = app(state.clone())
        .oneshot(
            axum::http::Request::builder()
                .method("POST")
                .uri(&path)
                .header("content-type", "application/json")
                .header("host", "localhost")
                .body(axum::body::Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), axum::http::StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["outcome"]["status"], "requested");
    assert_eq!(body["outcome"]["cancel_requested"], true);
    assert_eq!(body["owner_online"], true);
    let deadline = Instant::now() + Duration::from_secs(5);
    while state.runtime.get_subagent(&id).unwrap().status == "running" {
        assert!(Instant::now() < deadline, "agent did not stop");
        std::thread::sleep(Duration::from_millis(5));
    }
    let response = app(state)
        .oneshot(
            axum::http::Request::builder()
                .method("POST")
                .uri(&path)
                .header("content-type", "application/json")
                .header("host", "localhost")
                .body(axum::body::Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), axum::http::StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["outcome"]["status"], "already_terminal");
    assert_eq!(body["outcome"]["cancel_requested"], false);
    assert_eq!(body["owner_online"], false);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn agent_resume_route_returns_run_id_and_maps_transition_errors() {
    let store = Arc::new(blora_storage::SqliteStore::open_in_memory().unwrap());
    let runtime = Arc::new(Runtime::from_store(
        store.clone(),
        blora_runtime::RuntimeConfig::legacy(),
    ));
    let workspace = tempfile::tempdir().unwrap();
    let state = shutdown_test_state(
        runtime,
        workspace.path(),
        tokio::sync::watch::channel(false).0,
    );
    let mut state = state;
    state.shutdown = None;
    state.control_token = None;
    state.daemon_mode = false;
    let h = OAuthHarness::with_state(state).await;
    let workspace = h.state.workspace.display().to_string();
    let create_session = |parent_session_id, title: &str| {
        h.state
            .runtime
            .create_session(CreateSession {
                title: Some(title.to_owned()),
                workspace_path: workspace.clone(),
                mode: Mode::Code,
                parent_session_id,
            })
            .unwrap()
    };
    let parent = create_session(None, "resume parent");
    let child = create_session(Some(parent.clone()), "resume child");
    let completed = blora_storage::AgentRecord {
        id: blora_types::AgentId::generate(),
        parent_session_id: parent.clone(),
        child_session_id: child,
        role: "worker".to_owned(),
        depth: 1,
        status: "completed".to_owned(),
        budget_turns: 1,
        workspace_read_only: true,
        summary: Some("completed".to_owned()),
        summary_delivered: false,
        owner_pid: None,
        cancel_requested: false,
        created_at: chrono::Utc::now(),
        updated_at: chrono::Utc::now(),
    };
    store.insert_agent(&completed).unwrap();

    let (status, _, body) = h
        .request(
            &format!("/api/agents/{}/resume", completed.id),
            "",
            Some(serde_json::json!({
                "prompt": "continue",
                "auto_approve": true
            })),
            "",
        )
        .await;
    assert_eq!(status, 400, "{body}");
    assert!(body.contains("confirmed: true"));

    let resume_body = serde_json::json!({"prompt":"continue"});
    let (status, _, body) = h
        .request(
            &format!("/api/agents/{}/resume", completed.id),
            "",
            Some(resume_body.clone()),
            "",
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let body: serde_json::Value = serde_json::from_str(&body).unwrap();
    let run_id = body["run_id"].as_str().expect("resume returns a run id");
    blora_types::RunId::parse(run_id).unwrap();

    let (status, _, body) = h
        .request(
            &format!("/api/agents/{}/resume", completed.id),
            "",
            Some(resume_body),
            "",
        )
        .await;
    assert_eq!(status, 409, "{body}");

    let missing = blora_types::AgentId::generate();
    let (status, _, body) = h
        .request(
            &format!("/api/agents/{missing}/resume"),
            "",
            Some(serde_json::json!({"prompt":"continue"})),
            "",
        )
        .await;
    assert_eq!(status, 404, "{body}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_agents_route_is_owned_filtered_and_returns_safe_metadata() {
    let h = OAuthHarness::new(true).await;
    let (owner, owner_token) = h.state.runtime.create_user("agent-list-owner").unwrap();
    let (_, other_token) = h.state.runtime.create_user("agent-list-other").unwrap();
    let parent = h
        .state
        .runtime
        .create_session(CreateSession {
            title: Some("agent list parent".into()),
            workspace_path: h.state.workspace.display().to_string(),
            mode: Mode::Code,
            parent_session_id: None,
        })
        .unwrap();
    h.state
        .runtime
        .set_session_user(&parent, &owner.id)
        .unwrap();
    let agent_id = blora_types::AgentId::parse(
        &h.state
            .runtime
            .spawn_subagent_background(&parent, "worker", "safe progress", &RunOptions::default())
            .unwrap(),
    )
    .unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        let status = h.state.runtime.get_subagent(&agent_id).unwrap().status;
        if status != "running" {
            break;
        }
        assert!(std::time::Instant::now() < deadline, "agent did not finish");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let path = format!("/api/sessions/{parent}/agents?status=completed");
    let (status, _, body) = h.request(&path, "", None, &owner_token).await;
    assert_eq!(status, 200, "{body}");
    let body: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["include_descendants"], false);
    assert_eq!(body["agents"].as_array().unwrap().len(), 1);
    assert_eq!(body["agents"][0]["agent_id"], agent_id.as_str());
    assert!(body["agents"][0]["duration_ms"].as_u64().is_some());
    assert!(body["agents"][0].get("prompt").is_none());
    assert_eq!(h.request(&path, "", None, &other_token).await.0, 403);
    assert_eq!(
        h.request(
            &format!("/api/sessions/{parent}/agents?status=unknown"),
            "",
            None,
            &owner_token,
        )
        .await
        .0,
        400
    );
    let child = h
        .state
        .runtime
        .get_subagent(&agent_id)
        .unwrap()
        .child_session_id;
    for (action, body) in [
        ("steer", json!({"message": "out of scope"})),
        ("cancel", json!({})),
        ("resume", json!({"prompt": "out of scope"})),
    ] {
        assert_eq!(
            h.request(
                &format!("/api/agents/{agent_id}/{action}"),
                "",
                Some(body),
                &other_token
            )
            .await
            .0,
            403
        );
    }
    assert_eq!(
        h.request(&format!("/api/sessions/{child}"), "", None, &other_token)
            .await
            .0,
        403
    );
    let snapshot = h
        .request(&format!("/api/sessions/{child}"), "", None, &owner_token)
        .await;
    assert_eq!(snapshot.0, 200, "{}", snapshot.2);
    let snapshot: serde_json::Value = serde_json::from_str(&snapshot.2).unwrap();
    assert_eq!(snapshot["parent_session_id"], parent.as_str());
    assert_eq!(snapshot["role_context"]["agent_id"], agent_id.as_str());
    assert_eq!(snapshot["role_context"]["role"], "worker");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_stop_route_rejects_new_run_after_stopping_is_latched() {
    let h = OAuthHarness::new(false).await;
    let (status, _, created) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"stop-admission"})),
            "",
        )
        .await;
    assert_eq!(status, 200, "{created}");
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let session_id = created["id"].as_str().unwrap();
    let (shutdown, shutdown_rx) = tokio::sync::watch::channel(false);
    let mut state = shutdown_test_state(h.state.runtime.clone(), &h.state.workspace, shutdown);
    state.control_token = Some("stop-route-token".to_owned());
    let daemon_harness = OAuthHarness::with_state(state).await;
    let url = format!("{}/api/sessions/{session_id}/events", daemon_harness.base);
    let (ready, ready_rx) = tokio::sync::oneshot::channel();
    let stream = tokio::task::spawn_blocking(move || {
        use std::io::{BufRead, BufReader};
        let response = ureq::get(&url)
            .timeout(Duration::from_secs(10))
            .set("Authorization", "Bearer stop-route-token")
            .call()
            .unwrap();
        let mut reader = BufReader::new(response.into_reader());
        let mut line = String::new();
        assert!(reader.read_line(&mut line).unwrap() > 0);
        assert!(line.contains("snapshot"));
        ready.send(()).unwrap();
        while reader.read_line(&mut line).unwrap() > 0 {
            line.clear();
        }
    });
    tokio::time::timeout(Duration::from_secs(3), ready_rx)
        .await
        .unwrap()
        .unwrap();
    let (stop_status, stop_body) = daemon_harness
        .control_json_request(
            "/daemon/stop",
            "stop-route-token",
            serde_json::json!({"stop_running":false}),
        )
        .await;
    assert_eq!(stop_status, 200, "{stop_body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&stop_body).unwrap()["stopping"],
        true
    );
    assert!(*shutdown_rx.borrow());
    tokio::time::timeout(Duration::from_secs(3), stream)
        .await
        .unwrap()
        .unwrap();
    let (run_status, _, run_body) = daemon_harness
        .request(
            &format!("/api/sessions/{session_id}/runs"),
            "",
            Some(serde_json::json!({
                "request_id":"late-run",
                "prompt":"must be rejected",
            })),
            "stop-route-token",
        )
        .await;
    assert_eq!(run_status, 409, "{run_body}");
    assert!(run_body.contains("daemon is stopping"));
    assert!(
        h.state
            .runtime
            .get_run_request(&SessionId::parse(session_id).unwrap(), "late-run")
            .unwrap()
            .is_none()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_picker_search_and_preview_http_endpoints_are_bounded_and_authorized() {
    let h = OAuthHarness::new(false).await;
    let (status, _, created) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"picker-session"})),
            "",
        )
        .await;
    assert_eq!(status, 200, "{created}");
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let id = created["id"].as_str().unwrap();
    let session_id = SessionId::parse(id).unwrap();
    for text in [
        "needle first result",
        "needle second result",
        "latest preview",
    ] {
        h.state
            .runtime
            .append_event(
                &session_id,
                None,
                blora_events::KnownPayload::UserInput(blora_events::UserInput {
                    text: text.to_owned(),
                    ..blora_events::UserInput::default()
                }),
            )
            .unwrap();
    }
    let (status, _, first_body) = h
        .request("/api/sessions/search?q=needle&limit=1", "", None, "")
        .await;
    assert_eq!(status, 200, "{first_body}");
    let first: serde_json::Value = serde_json::from_str(&first_body).unwrap();
    assert_eq!(first["hits"].as_array().unwrap().len(), 1);
    assert_eq!(first["hits"][0]["session_id"], id);
    assert!(first["next_cursor"].is_string());
    let cursor = first["next_cursor"].as_str().unwrap();
    let (status, _, second_body) = h
        .request(
            &format!("/api/sessions/search?q=needle&limit=1&cursor={cursor}"),
            "",
            None,
            "",
        )
        .await;
    assert_eq!(status, 200, "{second_body}");
    let second: serde_json::Value = serde_json::from_str(&second_body).unwrap();
    assert_eq!(second["hits"].as_array().unwrap().len(), 1);
    assert_ne!(first["hits"][0]["snippet"], second["hits"][0]["snippet"]);
    assert_eq!(
        h.request(
            &format!("/api/sessions/search?q=other&cursor={cursor}"),
            "",
            None,
            "",
        )
        .await
        .0,
        400
    );
    let (status, _, preview_body) = h
        .request(
            "/api/sessions/previews",
            "",
            Some(serde_json::json!({"ids":[id]})),
            "",
        )
        .await;
    assert_eq!(status, 200, "{preview_body}");
    let previews: serde_json::Value = serde_json::from_str(&preview_body).unwrap();
    assert_eq!(previews["previews"][0]["id"], id);
    assert!(
        previews["previews"][0]["preview"]
            .as_str()
            .unwrap()
            .contains("latest preview")
    );
    assert_eq!(
        h.request(
            "/api/sessions/previews",
            "",
            Some(serde_json::json!({"ids":vec![id; 51]})),
            "",
        )
        .await
        .0,
        400
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_picker_search_and_previews_hide_other_users_sessions() {
    let h = OAuthHarness::new(true).await;
    let (owner, owner_token) = h.state.runtime.create_user("picker-owner").unwrap();
    let (other, other_token) = h.state.runtime.create_user("picker-other").unwrap();
    let hidden_session = h
        .state
        .runtime
        .create_session(CreateSession {
            title: Some("private picker hit".to_owned()),
            workspace_path: h.state.workspace.display().to_string(),
            mode: Mode::Code,
            parent_session_id: None,
        })
        .unwrap();
    h.state
        .runtime
        .set_session_user(&hidden_session, &other.id)
        .unwrap();
    h.state
        .runtime
        .append_event(
            &hidden_session,
            None,
            blora_events::KnownPayload::UserInput(blora_events::UserInput {
                text: "private-only-picker-marker".to_owned(),
                ..blora_events::UserInput::default()
            }),
        )
        .unwrap();
    let visible_session = h
        .state
        .runtime
        .create_session(CreateSession {
            title: Some("visible picker hit".to_owned()),
            workspace_path: h.state.workspace.display().to_string(),
            mode: Mode::Code,
            parent_session_id: None,
        })
        .unwrap();
    h.state
        .runtime
        .set_session_user(&visible_session, &owner.id)
        .unwrap();
    h.state
        .runtime
        .append_event(
            &visible_session,
            None,
            blora_events::KnownPayload::UserInput(blora_events::UserInput {
                text: "visible-picker-marker".to_owned(),
                ..blora_events::UserInput::default()
            }),
        )
        .unwrap();

    let (owner_status, _, owner_search) = h
        .request(
            "/api/sessions/search?q=picker-marker",
            "",
            None,
            &owner_token,
        )
        .await;
    assert_eq!(owner_status, 200, "{owner_search}");
    let owner_search: serde_json::Value = serde_json::from_str(&owner_search).unwrap();
    assert_eq!(owner_search["hits"].as_array().unwrap().len(), 1);
    assert_eq!(
        owner_search["hits"][0]["session_id"],
        visible_session.to_string()
    );

    let (other_status, _, other_search) = h
        .request(
            "/api/sessions/search?q=picker-marker",
            "",
            None,
            &other_token,
        )
        .await;
    assert_eq!(other_status, 200, "{other_search}");
    let other_search: serde_json::Value = serde_json::from_str(&other_search).unwrap();
    assert_eq!(other_search["hits"].as_array().unwrap().len(), 1);
    assert_eq!(
        other_search["hits"][0]["session_id"],
        hidden_session.to_string()
    );

    let (preview_status, _, previews_body) = h
        .request(
            "/api/sessions/previews",
            "",
            Some(serde_json::json!({"ids":[hidden_session]})),
            &owner_token,
        )
        .await;
    assert_eq!(preview_status, 200, "{previews_body}");
    let previews: serde_json::Value = serde_json::from_str(&previews_body).unwrap();
    assert!(previews["previews"].as_array().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_projection_marks_interrupted_ledger_run_without_rewriting_events() {
    let h = OAuthHarness::new(false).await;
    let (status, _, created) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"recovery-test"})),
            "",
        )
        .await;
    assert_eq!(status, 200, "{created}");
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let session_id = SessionId::parse(created["id"].as_str().unwrap()).unwrap();
    let run_id = h
        .state
        .runtime
        .run(
            &session_id,
            "recovery probe",
            &CancelToken::new(),
            &blora_runtime::RunOptions::default(),
        )
        .unwrap();
    h.state
        .runtime
        .reserve_run_request(&session_id, "recover-req", "prompt-hash")
        .unwrap();
    h.state
        .runtime
        .append_event(
            &session_id,
            Some(&run_id),
            blora_events::KnownPayload::InputRequested(blora_events::InputRequested {
                request_id: "pending-after-restart".to_owned(),
                question: "Continue deployment?".to_owned(),
                options: Vec::new(),
                call_id: None,
                questions: Vec::new(),
            }),
        )
        .unwrap();
    h.state
        .runtime
        .finish_run_request(
            &session_id,
            "recover-req",
            Some(run_id.as_str()),
            "interrupted",
        )
        .unwrap();

    let daemon_state = AppState {
        runtime: h.state.runtime.clone(),
        workspace: h.state.workspace.clone(),
        cancels: Arc::new(Mutex::new(HashMap::new())),
        require_auth: false,
        passport: None,
        device_attempts: Arc::new(Mutex::new(HashMap::new())),
        passport_sessions: Arc::new(Mutex::new(HashMap::new())),
        clients: Arc::new(Mutex::new(HashMap::new())),
        run_admission: Arc::new(Mutex::new(())),
        shutdown: None,
        control_token: Some("recovery-token".to_owned()),
        daemon_mode: true,
        stopping: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        connector: crate::connector::ConnectorManager::from_env(false),
    };
    let daemon_json = to_json(&daemon_state, &session_id).unwrap_or_else(|err| panic!("{}", err.0));
    assert_eq!(daemon_json.run_status.as_deref(), Some("interrupted"));
    assert_eq!(
        daemon_json
            .pending_input
            .as_ref()
            .map(|input| input.request_id.as_str()),
        Some("pending-after-restart")
    );
    let daemon_harness = OAuthHarness::with_state(daemon_state).await;
    let (list_status, _, list_body) = daemon_harness
        .request("/api/sessions", "", None, "recovery-token")
        .await;
    assert_eq!(list_status, 200, "{list_body}");
    let listed: serde_json::Value = serde_json::from_str(&list_body).unwrap();
    assert_eq!(listed[0]["run_status"], "interrupted");
    let (answer_status, _, answer_body) = daemon_harness
        .request(
            &format!("/api/sessions/{session_id}/input"),
            "",
            Some(serde_json::json!({
                "request_id":"pending-after-restart",
                "answer":"yes"
            })),
            "recovery-token",
        )
        .await;
    assert_eq!(answer_status, 409, "{answer_body}");
    assert!(answer_body.contains("interrupted question cannot be answered"));
    let web_json = to_json(&h.state, &session_id).unwrap_or_else(|err| panic!("{}", err.0));
    assert_eq!(web_json.run_status.as_deref(), Some("completed"));
    assert!(h.state.runtime.last_sequence(&session_id).unwrap() > 0);

    let (status, _, created) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"recovery-before-run-created"})),
            "",
        )
        .await;
    assert_eq!(status, 200, "{created}");
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let pre_run_id = SessionId::parse(created["id"].as_str().unwrap()).unwrap();
    let old_run_id = h
        .state
        .runtime
        .run(
            &pre_run_id,
            "completed before crash window",
            &CancelToken::new(),
            &blora_runtime::RunOptions::default(),
        )
        .unwrap();
    h.state
        .runtime
        .reserve_run_request(&pre_run_id, "old-completed-request", "old-hash")
        .unwrap();
    h.state
        .runtime
        .finish_run_request(
            &pre_run_id,
            "old-completed-request",
            Some(old_run_id.as_str()),
            "succeeded",
        )
        .unwrap();
    let sequence_before = h.state.runtime.last_sequence(&pre_run_id).unwrap();
    h.state
        .runtime
        .reserve_run_request(&pre_run_id, "registered-no-run-id", "private-hash")
        .unwrap();
    h.state.runtime.recover_interrupted_run_requests().unwrap();
    let pre_run_json =
        to_json(&daemon_harness.state, &pre_run_id).unwrap_or_else(|err| panic!("{}", err.0));
    assert_eq!(pre_run_json.run_status.as_deref(), Some("interrupted"));
    assert_eq!(
        h.state.runtime.last_sequence(&pre_run_id).unwrap(),
        sequence_before,
        "recovery must not append a synthetic run event"
    );
    let canonical_projection = h.state.runtime.show_session(&pre_run_id).unwrap();
    assert_eq!(canonical_projection.runs.len(), 1);
    assert_eq!(canonical_projection.runs[0].status.as_str(), "completed");
    let ledger = h
        .state
        .runtime
        .get_run_request(&pre_run_id, "registered-no-run-id")
        .unwrap()
        .unwrap();
    assert_eq!(ledger.status, "interrupted");
    assert_eq!(ledger.run_id, None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn interrupted_pending_approval_is_visible_but_cannot_be_resolved() {
    let h = OAuthHarness::new(false).await;
    let (status, _, created) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"approval-recovery"})),
            "",
        )
        .await;
    assert_eq!(status, 200, "{created}");
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let session_id = created["id"].as_str().unwrap().to_owned();
    h.state
        .runtime
        .set_permission_mode(
            &SessionId::parse(&session_id).unwrap(),
            blora_runtime::PermissionMode::Ask,
            "test",
        )
        .unwrap();
    let (accepted_status, _, accepted_body) = h
        .request(
            &format!("/api/sessions/{session_id}/runs"),
            "",
            Some(serde_json::json!({
                "request_id":"approval-recovery-request",
                "prompt":"WRITE_FILE please",
            })),
            "",
        )
        .await;
    assert_eq!(accepted_status, 202, "{accepted_body}");

    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let approval = loop {
        let pending = h
            .state
            .runtime
            .pending_approvals(&SessionId::parse(&session_id).unwrap())
            .unwrap();
        if let Some(approval) = pending.into_iter().next() {
            break approval;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "approval was not requested"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    assert_eq!(approval.status, "pending");
    h.state.runtime.recover_interrupted_run_requests().unwrap();
    let run_id = h
        .state
        .runtime
        .show_session(&approval.session_id)
        .unwrap()
        .runs
        .last()
        .unwrap()
        .id
        .to_string();
    h.state
        .runtime
        .finish_run_request(
            &approval.session_id,
            "approval-recovery-request",
            Some(&run_id),
            "interrupted",
        )
        .unwrap();

    let daemon_state = AppState {
        runtime: h.state.runtime.clone(),
        workspace: h.state.workspace.clone(),
        cancels: Arc::new(Mutex::new(HashMap::new())),
        require_auth: false,
        passport: None,
        device_attempts: Arc::new(Mutex::new(HashMap::new())),
        passport_sessions: Arc::new(Mutex::new(HashMap::new())),
        clients: Arc::new(Mutex::new(HashMap::new())),
        run_admission: Arc::new(Mutex::new(())),
        shutdown: None,
        control_token: Some("approval-recovery-token".to_owned()),
        daemon_mode: true,
        stopping: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        connector: crate::connector::ConnectorManager::from_env(false),
    };
    let daemon_harness = OAuthHarness::with_state(daemon_state).await;
    let (list_status, _, list_body) = daemon_harness
        .request(
            &format!("/api/approvals?session={session_id}"),
            "",
            None,
            "approval-recovery-token",
        )
        .await;
    assert_eq!(list_status, 200, "{list_body}");
    let approvals: serde_json::Value = serde_json::from_str(&list_body).unwrap();
    assert_eq!(approvals.as_array().unwrap().len(), 1);
    assert_eq!(approvals[0]["status"], "pending");
    assert_eq!(
        approvals[0]["run_id"].as_str(),
        approval.run_id.as_ref().map(|run_id| run_id.as_str())
    );
    assert_eq!(
        approvals[0]["capability"].as_str(),
        Some(approval.capability.as_str())
    );

    let (resolve_status, _, resolve_body) = daemon_harness
        .request(
            &format!("/api/approvals/{}/resolve", approval.id),
            "",
            Some(serde_json::json!({"allow":true})),
            "approval-recovery-token",
        )
        .await;
    assert_eq!(resolve_status, 409, "{resolve_body}");
    assert!(resolve_body.contains("cannot resume an interrupted run"));
    assert_eq!(
        h.state
            .runtime
            .pending_approvals(&approval.session_id)
            .unwrap()[0]
            .status,
        "pending"
    );
    let _ = h
        .request(
            &format!("/api/sessions/{session_id}/cancel"),
            "",
            Some(serde_json::json!({})),
            "",
        )
        .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_api_rejects_cross_origin_requests_even_with_bearer() {
    let h = OAuthHarness::new(false).await;
    let mut state = h.state.clone();
    state.daemon_mode = true;
    state.control_token = Some("origin-test-token".to_owned());
    let daemon_harness = OAuthHarness::with_state(state).await;
    let url = format!("{}/api/sessions", daemon_harness.base);
    let host = daemon_harness.base.trim_start_matches("http://").to_owned();
    let origin_request = |origin: String| {
        let url = url.clone();
        std::thread::spawn(move || {
            let response = match ureq::get(&url)
                .set("Authorization", "Bearer origin-test-token")
                .set("Origin", &origin)
                .call()
            {
                Ok(response) | Err(ureq::Error::Status(_, response)) => response,
                Err(error) => panic!("{error}"),
            };
            response.status()
        })
    };
    assert_eq!(
        tokio::task::spawn_blocking({
            let evil = origin_request("https://attacker.example".to_owned());
            move || evil.join().unwrap()
        })
        .await
        .unwrap(),
        403
    );
    assert_eq!(
        tokio::task::spawn_blocking({
            let same = origin_request(format!("http://{host}"));
            move || same.join().unwrap()
        })
        .await
        .unwrap(),
        200
    );
    let post_url = url.clone();
    let cross_origin_post = tokio::task::spawn_blocking(move || {
        match ureq::post(&post_url)
            .set("Authorization", "Bearer origin-test-token")
            .set("Origin", "https://attacker.example")
            .send_json(serde_json::json!({"title":"must-not-be-created"}))
        {
            Ok(response) => response.status(),
            Err(ureq::Error::Status(status, _)) => status,
            Err(error) => panic!("{error}"),
        }
    })
    .await
    .unwrap();
    assert_eq!(cross_origin_post, 403);
    assert!(h.state.runtime.list_sessions().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_cors_preflight_does_not_allow_cross_origin_api_access() {
    let h = OAuthHarness::new(false).await;
    let mut state = h.state.clone();
    state.daemon_mode = true;
    state.control_token = Some("cors-test-token".to_owned());
    let harness = OAuthHarness::with_state(state).await;
    let url = format!("{}/api/sessions", harness.base);
    let response = tokio::task::spawn_blocking(move || {
        let response = match ureq::request("OPTIONS", &url)
            .set("Origin", "https://attacker.example")
            .set("Access-Control-Request-Method", "GET")
            .set("Access-Control-Request-Headers", "authorization")
            .call()
        {
            Ok(response) | Err(ureq::Error::Status(_, response)) => response,
            Err(error) => panic!("{error}"),
        };
        (
            response.status(),
            response
                .header("Access-Control-Allow-Origin")
                .map(str::to_owned),
            response
                .header("Access-Control-Allow-Credentials")
                .map(str::to_owned),
        )
    })
    .await
    .unwrap();
    assert_ne!(response.0, 200);
    assert!(response.1.is_none());
    assert!(response.2.is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn interrupted_pending_input_remains_visible_but_cannot_be_answered() {
    let h = OAuthHarness::new(false).await;
    let (_, _, body) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"question-recovery"})),
            "",
        )
        .await;
    let created: serde_json::Value = serde_json::from_str(&body).unwrap();
    let session_id = SessionId::parse(created["id"].as_str().unwrap()).unwrap();
    let run_id = RunId::generate();
    h.state
        .runtime
        .reserve_run_request(&session_id, "req_question_interrupted", "prompt-hash")
        .unwrap();
    h.state
        .runtime
        .append_event(
            &session_id,
            Some(&run_id),
            blora_events::KnownPayload::RunCreated(blora_events::RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: None,
            }),
        )
        .unwrap();
    h.state
        .runtime
        .append_event(
            &session_id,
            Some(&run_id),
            blora_events::KnownPayload::InputRequested(blora_events::InputRequested {
                request_id: "ask_interrupted".to_owned(),
                question: "Continue deployment?".to_owned(),
                options: vec!["yes".to_owned(), "no".to_owned()],
                call_id: Some("call-question".to_owned()),
                questions: Vec::new(),
            }),
        )
        .unwrap();
    h.state
        .runtime
        .finish_run_request(
            &session_id,
            "req_question_interrupted",
            Some(run_id.as_str()),
            "interrupted",
        )
        .unwrap();

    let mut daemon_state = h.state.clone();
    daemon_state.daemon_mode = true;
    daemon_state.control_token = Some("question-recovery-token".to_owned());
    let daemon_harness = OAuthHarness::with_state(daemon_state).await;
    let route = format!("/api/sessions/{session_id}");
    let (snapshot_status, _, snapshot_body) = daemon_harness
        .request(&route, "", None, "question-recovery-token")
        .await;
    assert_eq!(snapshot_status, 200, "{snapshot_body}");
    let snapshot: serde_json::Value = serde_json::from_str(&snapshot_body).unwrap();
    assert_eq!(snapshot["run_status"], "interrupted");
    assert_eq!(snapshot["pending_input"]["request_id"], "ask_interrupted");
    assert_eq!(snapshot["pending_input"]["run_id"], run_id.to_string());

    let (answer_status, _, answer_body) = daemon_harness
        .request(
            &format!("/api/sessions/{session_id}/input"),
            "",
            Some(serde_json::json!({
                "request_id":"ask_interrupted",
                "answer":"yes"
            })),
            "question-recovery-token",
        )
        .await;
    assert_eq!(answer_status, 409, "{answer_body}");
    assert!(answer_body.contains("interrupted question cannot be answered"));
    assert_eq!(
        h.state
            .runtime
            .show_session(&session_id)
            .unwrap()
            .pending_input
            .unwrap()
            .request_id,
        "ask_interrupted"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn interrupted_run_guidance_lists_only_safe_tool_lifecycle_evidence() {
    let h = OAuthHarness::new(false).await;
    let (_, _, body) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"recovery-tool-evidence"})),
            "",
        )
        .await;
    let created: serde_json::Value = serde_json::from_str(&body).unwrap();
    let session_id = SessionId::parse(created["id"].as_str().unwrap()).unwrap();
    let run_id = RunId::generate();
    h.state
        .runtime
        .reserve_run_request(&session_id, "req_tool_evidence", "prompt-hash")
        .unwrap();
    h.state
        .runtime
        .append_event(
            &session_id,
            Some(&run_id),
            blora_events::KnownPayload::RunCreated(blora_events::RunCreated {
                mode: Mode::Code,
                model: Some("test-model".to_owned()),
                permission_mode: None,
            }),
        )
        .unwrap();
    h.state
        .runtime
        .append_event(
            &session_id,
            Some(&run_id),
            blora_events::KnownPayload::ToolRequested(blora_events::ToolRequested {
                tool: "write_file".to_owned(),
                arguments: serde_json::json!({"path":"secret-path","content":"secret-args"}),
                call_id: Some("call-1".to_owned()),
            }),
        )
        .unwrap();
    h.state
        .runtime
        .append_event(
            &session_id,
            Some(&run_id),
            blora_events::KnownPayload::ToolStarted(blora_events::ToolStarted {
                tool: "write_file".to_owned(),
                call_id: Some("call-1".to_owned()),
            }),
        )
        .unwrap();
    h.state
        .runtime
        .append_event(
            &session_id,
            Some(&run_id),
            blora_events::KnownPayload::ToolOutput(blora_events::ToolOutput {
                text: "secret-output".to_owned(),
                call_id: Some("call-1".to_owned()),
                truncated: false,
                ..blora_events::ToolOutput::default()
            }),
        )
        .unwrap();
    h.state
        .runtime
        .finish_run_request(
            &session_id,
            "req_tool_evidence",
            Some(run_id.as_str()),
            "interrupted",
        )
        .unwrap();

    let (status, _, body) = h
        .request(
            &format!("/api/sessions/{session_id}/runs/req_tool_evidence"),
            "",
            None,
            "",
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let status: serde_json::Value = serde_json::from_str(&body).unwrap();
    let records = status["recovery_guidance"]["recorded_tools"]
        .as_array()
        .unwrap();
    assert_eq!(records.len(), 3);
    assert_eq!(records[0]["event"], "requested");
    assert_eq!(records[1]["event"], "started");
    assert_eq!(records[2]["event"], "output_recorded");
    assert!(records.iter().all(|record| record["tool"] == "write_file"));
    assert!(records[0]["sequence"].as_u64().unwrap() < records[1]["sequence"].as_u64().unwrap());
    assert!(records[1]["sequence"].as_u64().unwrap() < records[2]["sequence"].as_u64().unwrap());
    assert!(
        records[0]["verification_focus"]
            .as_str()
            .unwrap()
            .contains("workspace file")
    );
    assert!(!body.contains("secret-path"));
    assert!(!body.contains("secret-args"));
    assert!(!body.contains("secret-output"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn recovery_ack_requires_live_session_lease_and_persists_user_audit_event() {
    let h = OAuthHarness::new(false).await;
    let (status, _, created) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"recovery-audit"})),
            "",
        )
        .await;
    assert_eq!(status, 200, "{created}");
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let session_id = SessionId::parse(created["id"].as_str().unwrap()).unwrap();
    h.state
        .runtime
        .reserve_run_request(&session_id, "req_interrupted", "private-hash")
        .unwrap();
    h.state
        .runtime
        .finish_run_request(&session_id, "req_interrupted", None, "interrupted")
        .unwrap();
    let client_id = "client-recovery-review";
    let started_sequence = h.state.runtime.last_sequence(&session_id).unwrap();

    let (status, _, _) = h
        .request(
            &format!("/api/sessions/{session_id}/runs/req_interrupted/recovery-ack"),
            "",
            Some(serde_json::json!({
                "client_id": client_id,
                "replacement_request_id":"req_replacement",
                "history_reviewed":true,
                "tool_evidence_reviewed":true,
                "workspace_reviewed":true,
                "external_systems_reviewed":true
            })),
            "",
        )
        .await;
    assert_eq!(status, 404, "ack without a live lease must fail closed");

    h.state.clients.lock().unwrap().insert(
        client_id.to_owned(),
        session_clients::ClientLease {
            session_id: session_id.to_string(),
            expires_at: std::time::Instant::now() + session_clients::CLIENT_LEASE_TTL,
        },
    );
    let (partial_status, _, partial_body) = h
        .request(
            &format!("/api/sessions/{session_id}/runs/req_interrupted/recovery-ack"),
            "",
            Some(serde_json::json!({
                "client_id":client_id,
                "replacement_request_id":"req_replacement",
                "history_reviewed":true,
                "tool_evidence_reviewed":true,
                "workspace_reviewed":true,
                "external_systems_reviewed":false
            })),
            "",
        )
        .await;
    assert_eq!(partial_status, 400, "{partial_body}");
    assert!(partial_body.contains("all recovery review checklist items"));
    assert_eq!(
        h.state.runtime.last_sequence(&session_id).unwrap(),
        started_sequence
    );

    let (long_id_status, _, _) = h
        .request(
            &format!("/api/sessions/{session_id}/runs/req_interrupted/recovery-ack"),
            "",
            Some(serde_json::json!({
                "client_id": client_id,
                "replacement_request_id":"x".repeat(251),
                "history_reviewed":true,
                "tool_evidence_reviewed":true,
                "workspace_reviewed":true,
                "external_systems_reviewed":true
            })),
            "",
        )
        .await;
    assert_eq!(
        long_id_status, 400,
        "replacement ID must fit run submission limit"
    );
    assert_eq!(
        h.state.runtime.last_sequence(&session_id).unwrap(),
        started_sequence
    );

    let (status, _, body) = h
        .request(
            &format!("/api/sessions/{session_id}/runs/req_interrupted/recovery-ack"),
            "",
            Some(serde_json::json!({
                "client_id": client_id,
                "replacement_request_id":"req_replacement",
                "history_reviewed":true,
                "tool_evidence_reviewed":true,
                "workspace_reviewed":true,
                "external_systems_reviewed":true
            })),
            "",
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let receipt: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(receipt["acknowledged"], true);
    assert_eq!(receipt["side_effects_verified"], false);
    assert_eq!(receipt["sequence"], started_sequence + 1);
    assert_eq!(receipt["history_reviewed"], true);
    assert_eq!(receipt["tool_evidence_reviewed"], true);
    assert_eq!(receipt["workspace_reviewed"], true);
    assert_eq!(receipt["external_systems_reviewed"], true);
    let events = h.state.runtime.events(&session_id).unwrap();
    let event = events.last().unwrap();
    assert_eq!(event.event_type, "run.recovery.acknowledged");
    assert_eq!(event.actor, blora_types::Actor::User);
    assert_eq!(event.payload["request_id"], "req_interrupted");
    assert_eq!(event.payload["replacement_request_id"], "req_replacement");
    assert_eq!(event.payload["side_effects_verified"], false);
    assert_eq!(event.payload["history_reviewed"], true);
    assert_eq!(event.payload["tool_evidence_reviewed"], true);
    assert_eq!(event.payload["workspace_reviewed"], true);
    assert_eq!(event.payload["external_systems_reviewed"], true);
    assert_eq!(event.payload.as_object().unwrap().len(), 7);
    assert!(
        event.metadata.is_empty(),
        "lease client ID must not enter canonical audit history"
    );
    let (history_status, _, history_body) = h
        .request(
            &format!(
                "/api/sessions/{session_id}/events/history?after={}&limit=10",
                started_sequence
            ),
            "",
            None,
            "",
        )
        .await;
    assert_eq!(history_status, 200, "{history_body}");
    let history: serde_json::Value = serde_json::from_str(&history_body).unwrap();
    let audit = history["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["type"] == "run.recovery.acknowledged")
        .expect("recovery acknowledgment must be visible in canonical history");
    assert_eq!(audit["payload"]["request_id"], "req_interrupted");
    assert_eq!(
        audit["payload"]["replacement_request_id"],
        "req_replacement"
    );
    assert_eq!(audit["payload"]["side_effects_verified"], false);
    let mut daemon_state = h.state.clone();
    daemon_state.daemon_mode = true;
    daemon_state.control_token = Some("recovery-audit-token".to_owned());
    let daemon_harness = OAuthHarness::with_state(daemon_state).await;
    let (snapshot_status, _, snapshot_body) = daemon_harness
        .request(
            &format!("/api/sessions/{session_id}"),
            "",
            None,
            "recovery-audit-token",
        )
        .await;
    assert_eq!(snapshot_status, 200, "{snapshot_body}");
    let snapshot: serde_json::Value = serde_json::from_str(&snapshot_body).unwrap();
    assert_eq!(snapshot["interrupted_request_id"], "req_interrupted");
    assert_eq!(
        snapshot["recovery_replacement_request_id"],
        "req_replacement"
    );
    let (status_code, _, status_body) = daemon_harness
        .request(
            &format!("/api/sessions/{session_id}/runs/req_interrupted"),
            "",
            None,
            "recovery-audit-token",
        )
        .await;
    assert_eq!(status_code, 200, "{status_body}");
    let status: serde_json::Value = serde_json::from_str(&status_body).unwrap();
    assert_eq!(status["recovery_guidance"]["outcome"], "unknown");
    assert_eq!(status["recovery_guidance"]["automatic_replay"], false);
    assert_eq!(
        status["recovery_guidance"]["recorded_tools"],
        serde_json::json!([])
    );
    assert_eq!(
        status["recovery_guidance"]["checks"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert_eq!(
        status["recovery_guidance"]["next_step"],
        "only after explicit user review, start a new run with a new request_id"
    );
    h.state
        .runtime
        .reserve_run_request(&session_id, "req_replacement", "another-hash")
        .unwrap();
    h.state
        .runtime
        .finish_run_request(&session_id, "req_replacement", None, "succeeded")
        .unwrap();
    h.state
        .runtime
        .reserve_run_request(&session_id, "req_already_used", "old-hash")
        .unwrap();
    h.state
        .runtime
        .finish_run_request(&session_id, "req_already_used", None, "interrupted")
        .unwrap();
    let (reused_status, _, _) = h
        .request(
            &format!("/api/sessions/{session_id}/runs/req_already_used/recovery-ack"),
            "",
            Some(serde_json::json!({
                "client_id": client_id,
                "replacement_request_id":"req_replacement",
                "history_reviewed":true,
                "tool_evidence_reviewed":true,
                "workspace_reviewed":true,
                "external_systems_reviewed":true
            })),
            "",
        )
        .await;
    assert_eq!(reused_status, 400, "replacement request IDs must be unused");

    let (retry_status, _, retry_body) = h
        .request(
            &format!("/api/sessions/{session_id}/runs/req_interrupted/recovery-ack"),
            "",
            Some(serde_json::json!({
                "client_id": client_id,
                "replacement_request_id":"req_replacement",
                "history_reviewed":true,
                "tool_evidence_reviewed":true,
                "workspace_reviewed":true,
                "external_systems_reviewed":true
            })),
            "",
        )
        .await;
    assert_eq!(retry_status, 200, "{retry_body}");
    let retry: serde_json::Value = serde_json::from_str(&retry_body).unwrap();
    assert_eq!(retry["sequence"], receipt["sequence"]);
    assert_eq!(
        h.state.runtime.last_sequence(&session_id).unwrap(),
        receipt["sequence"]
    );
    let (changed_checklist_status, _, changed_checklist_body) = h
        .request(
            &format!("/api/sessions/{session_id}/runs/req_interrupted/recovery-ack"),
            "",
            Some(serde_json::json!({
                "client_id": client_id,
                "replacement_request_id":"req_replacement",
                "history_reviewed":true,
                "tool_evidence_reviewed":true,
                "workspace_reviewed":true,
                "external_systems_reviewed":false
            })),
            "",
        )
        .await;
    assert_eq!(changed_checklist_status, 400, "{changed_checklist_body}");

    let (conflict_status, _, _) = h
        .request(
            &format!("/api/sessions/{session_id}/runs/req_interrupted/recovery-ack"),
            "",
            Some(serde_json::json!({
                "client_id": client_id,
                "replacement_request_id":"req_other",
                "history_reviewed":true,
                "tool_evidence_reviewed":true,
                "workspace_reviewed":true,
                "external_systems_reviewed":true
            })),
            "",
        )
        .await;
    assert_eq!(conflict_status, 400);
    assert_eq!(
        h.state.runtime.last_sequence(&session_id).unwrap(),
        receipt["sequence"]
    );

    for request_id in ["req_shared_a", "req_shared_b"] {
        h.state
            .runtime
            .reserve_run_request(&session_id, request_id, "unused-hash")
            .unwrap();
        h.state
            .runtime
            .finish_run_request(&session_id, request_id, None, "interrupted")
            .unwrap();
    }
    let (first_binding_status, _, first_binding_body) = h
        .request(
            &format!("/api/sessions/{session_id}/runs/req_shared_a/recovery-ack"),
            "",
            Some(serde_json::json!({
                "client_id": client_id,
                "replacement_request_id":"req_shared_replacement",
                "history_reviewed":true,
                "tool_evidence_reviewed":true,
                "workspace_reviewed":true,
                "external_systems_reviewed":true
            })),
            "",
        )
        .await;
    assert_eq!(first_binding_status, 200, "{first_binding_body}");
    let before_collision = h.state.runtime.last_sequence(&session_id).unwrap();
    let (collision_status, _, collision_body) = h
        .request(
            &format!("/api/sessions/{session_id}/runs/req_shared_b/recovery-ack"),
            "",
            Some(serde_json::json!({
                "client_id": client_id,
                "replacement_request_id":"req_shared_replacement",
                "history_reviewed":true,
                "tool_evidence_reviewed":true,
                "workspace_reviewed":true,
                "external_systems_reviewed":true
            })),
            "",
        )
        .await;
    assert_eq!(collision_status, 400, "replacement ID is already bound");
    assert!(collision_body.contains("already bound"));
    assert_eq!(
        h.state.runtime.last_sequence(&session_id).unwrap(),
        before_collision
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn client_exit_atomically_preserves_work_for_other_clients() {
    let h = OAuthHarness::new(false).await;
    let (status, _, created) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"atomic-exit"})),
            "",
        )
        .await;
    assert_eq!(status, 200, "{created}");
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let session_id = created["id"].as_str().unwrap();
    let lease1: serde_json::Value = serde_json::from_str(
        &h.request(
            &format!("/api/sessions/{session_id}/clients"),
            "",
            Some(serde_json::json!({})),
            "",
        )
        .await
        .2,
    )
    .unwrap();
    let lease2: serde_json::Value = serde_json::from_str(
        &h.request(
            &format!("/api/sessions/{session_id}/clients"),
            "",
            Some(serde_json::json!({})),
            "",
        )
        .await
        .2,
    )
    .unwrap();
    let cancel = CancelToken::new();
    h.state
        .cancels
        .lock()
        .unwrap()
        .insert(session_id.to_owned(), cancel.clone().into());
    let (first_status, _, first_body) = h
        .request(
            &format!(
                "/api/sessions/{session_id}/clients/{}/exit",
                lease1["client_id"].as_str().unwrap()
            ),
            "",
            Some(serde_json::json!({"decision":"stop"})),
            "",
        )
        .await;
    assert_eq!(first_status, 200, "{first_body}");
    let first: serde_json::Value = serde_json::from_str(&first_body).unwrap();
    assert_eq!(first["remaining_clients"], 1);
    assert_eq!(first["work_cancelled"], false);
    assert!(!cancel.is_cancelled());
    let lease3: serde_json::Value = serde_json::from_str(
        &h.request(
            &format!("/api/sessions/{session_id}/clients"),
            "",
            Some(serde_json::json!({})),
            "",
        )
        .await
        .2,
    )
    .unwrap();
    let (cancel_exit_status, _, cancel_exit_body) = h
        .request(
            &format!(
                "/api/sessions/{session_id}/clients/{}/exit",
                lease3["client_id"].as_str().unwrap()
            ),
            "",
            Some(serde_json::json!({"decision":"cancel"})),
            "",
        )
        .await;
    assert_eq!(cancel_exit_status, 200, "{cancel_exit_body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&cancel_exit_body).unwrap()["exit_cancelled"],
        true
    );
    assert!(!cancel.is_cancelled());

    let (middle_status, _, middle_body) = h
        .request(
            &format!(
                "/api/sessions/{session_id}/clients/{}/exit",
                lease2["client_id"].as_str().unwrap()
            ),
            "",
            Some(serde_json::json!({"decision":"stop"})),
            "",
        )
        .await;
    assert_eq!(middle_status, 200, "{middle_body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&middle_body).unwrap()["work_cancelled"],
        false
    );
    assert!(!cancel.is_cancelled());

    let (last_status, _, last_body) = h
        .request(
            &format!(
                "/api/sessions/{session_id}/clients/{}/exit",
                lease3["client_id"].as_str().unwrap()
            ),
            "",
            Some(serde_json::json!({"decision":"stop"})),
            "",
        )
        .await;
    assert_eq!(last_status, 200, "{last_body}");
    let last: serde_json::Value = serde_json::from_str(&last_body).unwrap();
    assert_eq!(last["remaining_clients"], 0);
    assert_eq!(last["work_cancelled"], true);
    assert!(cancel.is_cancelled());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_mode_requires_bearer_token_for_session_api() {
    let h = OAuthHarness::new(false).await;
    let state = AppState {
        runtime: h.state.runtime.clone(),
        workspace: h.state.workspace.clone(),
        cancels: Arc::new(Mutex::new(HashMap::new())),
        require_auth: false,
        passport: None,
        device_attempts: Arc::new(Mutex::new(HashMap::new())),
        passport_sessions: Arc::new(Mutex::new(HashMap::new())),
        clients: Arc::new(Mutex::new(HashMap::new())),
        run_admission: Arc::new(Mutex::new(())),
        shutdown: None,
        control_token: Some("daemon-test-token".to_owned()),
        daemon_mode: true,
        stopping: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        connector: crate::connector::ConnectorManager::from_env(false),
    };
    let harness = OAuthHarness::with_state(state).await;
    assert_eq!(harness.request("/api/sessions", "", None, "").await.0, 401);
    assert_eq!(
        harness
            .request("/api/sessions", "", None, "daemon-test-token")
            .await
            .0,
        200
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_usage_activity_is_bearer_protected_user_scoped_and_bounded() {
    use blora_events::{KnownPayload, RunCreated, UsageRecorded};

    let h = OAuthHarness::new(true).await;
    let (owner, owner_token) = h.state.runtime.create_user("usage-owner").unwrap();
    let (other, _other_token) = h.state.runtime.create_user("usage-other").unwrap();
    let make_usage_session = |title: &str, user_id: &str, tokens: u64| {
        let session = h
            .state
            .runtime
            .create_session(CreateSession {
                title: Some(title.to_owned()),
                workspace_path: h.state.workspace.display().to_string(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        h.state.runtime.set_session_user(&session, user_id).unwrap();
        let run = blora_types::RunId::generate();
        h.state
            .runtime
            .append_event(
                &session,
                Some(&run),
                KnownPayload::RunCreated(RunCreated {
                    mode: Mode::Code,
                    model: Some(title.to_owned()),
                    permission_mode: None,
                }),
            )
            .unwrap();
        h.state
            .runtime
            .append_event(
                &session,
                Some(&run),
                KnownPayload::UsageRecorded(UsageRecorded {
                    input_tokens: tokens,
                    output_tokens: 1,
                    cached_tokens: 0,
                }),
            )
            .unwrap();
        session
    };
    let own = make_usage_session("private-model-own", &owner.id, 7);
    let second_own = make_usage_session("private-model-own-second", &owner.id, 11);
    let _other = make_usage_session("private-model-other", &other.id, 99);
    assert_eq!(h.request("/api/usage/activity", "", None, "").await.0, 401);
    let (status, _, body) = h
        .request("/api/usage/activity?limit=10", "", None, &owner_token)
        .await;
    assert_eq!(status, 200, "{body}");
    let activity: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(activity["truncated"], false);
    assert_eq!(activity["samples"].as_array().unwrap().len(), 2);
    assert_eq!(activity["samples"][0]["session_id"], own.as_str());
    assert_eq!(activity["samples"][0]["model"], "private-model-own");
    assert_eq!(activity["samples"][1]["session_id"], second_own.as_str());
    assert_eq!(activity["sessions"].as_array().unwrap().len(), 2);
    assert_eq!(activity["sessions"][0]["id"], own.as_str());
    assert_eq!(activity["sessions"][1]["id"], second_own.as_str());
    let (status, _, body) = h
        .request("/api/usage/activity?limit=1", "", None, &owner_token)
        .await;
    assert_eq!(status, 413, "{body}");
    assert!(body.contains("usage activity exceeds the requested 1 row limit"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_tui_preferences_are_bearer_protected_and_persistent() {
    let h = OAuthHarness::new(false).await;
    let state = AppState {
        runtime: h.state.runtime.clone(),
        workspace: h.state.workspace.clone(),
        cancels: Arc::new(Mutex::new(HashMap::new())),
        require_auth: false,
        passport: None,
        device_attempts: Arc::new(Mutex::new(HashMap::new())),
        passport_sessions: Arc::new(Mutex::new(HashMap::new())),
        clients: Arc::new(Mutex::new(HashMap::new())),
        run_admission: Arc::new(Mutex::new(())),
        shutdown: None,
        control_token: Some("prefs-test-token".to_owned()),
        daemon_mode: true,
        stopping: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        connector: crate::connector::ConnectorManager::from_env(false),
    };
    let harness = OAuthHarness::with_state(state).await;
    assert_eq!(
        harness
            .request("/api/tui/preferences", "", None, "")
            .await
            .0,
        401
    );
    let (status, _, body) = harness
        .request("/api/tui/preferences", "", None, "prefs-test-token")
        .await;
    assert_eq!(status, 200, "{body}");
    let initial: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(initial["reduce_motion"], false);
    assert_eq!(initial["message_roles"], true);
    assert_eq!(initial["onboarding_version"], 0);
    assert_eq!(initial["permission_mode"], serde_json::Value::Null);

    let (status, _, body) = harness
        .request(
            "/api/tui/preferences",
            "",
            Some(serde_json::json!({
                "reduce_motion":true,
                "message_roles":false,
                "onboarding_version":2,
                "permission_mode":"acceptEdits"
            })),
            "prefs-test-token",
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let updated: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(updated["reduce_motion"], true);
    assert_eq!(updated["message_roles"], false);
    assert_eq!(updated["onboarding_version"], 2);
    assert_eq!(updated["permission_mode"], "acceptEdits");

    let (status, _, body) = harness
        .request(
            "/api/tui/preferences",
            "",
            Some(serde_json::json!({"onboarding_version":1})),
            "prefs-test-token",
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let unchanged: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(unchanged["onboarding_version"], 2);
    assert_eq!(unchanged["reduce_motion"], true);
    assert_eq!(unchanged["message_roles"], false);
    assert_eq!(unchanged["permission_mode"], "acceptEdits");
    let (status, _, body) = harness
        .request(
            "/api/tui/preferences",
            "",
            Some(serde_json::json!({"reduce_motion":false})),
            "prefs-test-token",
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let legacy_update: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(legacy_update["permission_mode"], "acceptEdits");
    let (status, _, _) = harness
        .request(
            "/api/tui/preferences",
            "",
            Some(serde_json::json!({"permission_mode":"not-a-mode"})),
            "prefs-test-token",
        )
        .await;
    assert_eq!(status, 400);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn workspace_defaults_round_trip_through_tui_preferences() {
    let h = OAuthHarness::new(false).await;
    let state = AppState {
        runtime: h.state.runtime.clone(),
        workspace: h.state.workspace.clone(),
        cancels: Arc::new(Mutex::new(HashMap::new())),
        require_auth: false,
        passport: None,
        device_attempts: Arc::new(Mutex::new(HashMap::new())),
        passport_sessions: Arc::new(Mutex::new(HashMap::new())),
        clients: Arc::new(Mutex::new(HashMap::new())),
        run_admission: Arc::new(Mutex::new(())),
        shutdown: None,
        control_token: Some("workspace-defaults-token".to_owned()),
        daemon_mode: true,
        stopping: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        connector: crate::connector::ConnectorManager::from_env(false),
    };
    let harness = OAuthHarness::with_state(state).await;

    // No workspace: the route fields stay absent instead of inventing a model.
    let (status, _, body) = harness
        .request("/api/tui/preferences", "", None, "workspace-defaults-token")
        .await;
    assert_eq!(status, 200, "{body}");
    let initial: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert!(initial["workspace_provider"].is_null());
    assert!(initial["workspace_model"].is_null());

    // Unknown workspace reads as empty.
    let (status, _, body) = harness
        .request(
            "/api/tui/preferences?workspace=%2Fwork%2Fmissing",
            "",
            None,
            "workspace-defaults-token",
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let missing: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert!(missing["workspace_provider"].is_null());

    // Writing the pair persists it and echoes it back.
    let (status, _, body) = harness
        .request(
            "/api/tui/preferences",
            "",
            Some(serde_json::json!({
                "workspace":"/work/project",
                "provider":"crewrouter",
                "model":"model-one"
            })),
            "workspace-defaults-token",
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let saved: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(saved["workspace_provider"], "crewrouter");
    assert_eq!(saved["workspace_model"], "model-one");

    let (status, _, body) = harness
        .request(
            "/api/tui/preferences?workspace=%2Fwork%2Fproject",
            "",
            None,
            "workspace-defaults-token",
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let read_back: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(read_back["workspace_provider"], "crewrouter");
    assert_eq!(read_back["workspace_model"], "model-one");

    // Partial pairs are rejected instead of silently ignored.
    for body in [
        serde_json::json!({"workspace":"/work/project","provider":"openai"}),
        serde_json::json!({"workspace":"/work/project","model":"gpt-x"}),
        serde_json::json!({"provider":"openai","model":"gpt-x"}),
    ] {
        let (status, _, response) = harness
            .request(
                "/api/tui/preferences",
                "",
                Some(body),
                "workspace-defaults-token",
            )
            .await;
        assert_eq!(status, 400, "{response}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn web_access_requires_private_transport_owner_and_current_version() {
    use axum::{body::Body, extract::ConnectInfo, http::Request};
    let h = OAuthHarness::new(false).await;
    let id = h
        .state
        .runtime
        .create_session(CreateSession {
            title: None,
            workspace_path: h.state.workspace.display().to_string(),
            mode: Mode::Code,
            parent_session_id: None,
        })
        .unwrap();
    let path = format!("/api/web-access?session={id}");
    let payload = json!({"version":0,"search":"deny","fetch":"ask","backend":"auto","background":false,"fallback":false});
    let request = |method: &str, peer: &str| {
        Request::builder()
            .method(method)
            .uri(&path)
            .header("host", "localhost")
            .header("content-type", "application/json")
            .extension(ConnectInfo(peer.parse::<SocketAddr>().unwrap()))
            .body(Body::from(payload.to_string()))
            .unwrap()
    };
    for method in ["GET", "PUT"] {
        let response = app(h.state.clone())
            .oneshot(request(method, "192.0.2.1:8000"))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }
    let local = app(h.state.clone())
        .oneshot(request("GET", "127.0.0.1:8000"))
        .await
        .unwrap();
    assert_eq!(local.status(), StatusCode::OK);
    let mut state = h.state.clone();
    state.daemon_mode = true;
    state.control_token = Some("private".into());
    let daemon = OAuthHarness::with_state(state).await;
    assert_eq!(daemon.request(&path, "", None, "").await.0, 401);
    assert_eq!(
        daemon.put_json(&path, payload.clone(), "wrong").await.0,
        401
    );
    let (code, body) = daemon.put_json(&path, payload.clone(), "private").await;
    assert_eq!(code, 200, "{body}");
    let saved: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(saved["version"], 1);
    assert_eq!(saved["search"], "deny");
    assert_eq!(
        daemon.put_json(&path, payload.clone(), "private").await.0,
        409
    );
    let (owner, token) = h.state.runtime.create_user("web-owner").unwrap();
    h.state.runtime.set_session_user(&id, &owner.id).unwrap();
    assert_eq!(daemon.request(&path, "", None, "private").await.0, 403);
    assert_eq!(
        daemon.put_json(&path, payload.clone(), "private").await.0,
        403
    );
    let mut gateway = h.state.clone();
    gateway.require_auth = true;
    let gateway = OAuthHarness::with_state(gateway).await;
    assert_eq!(gateway.request(&path, "", None, "").await.0, 401);
    assert_eq!(gateway.request(&path, "", None, &token).await.0, 403);
    assert_eq!(gateway.put_json(&path, payload, &token).await.0, 403);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_editor_workspace_state_is_bearer_protected_session_scoped_and_bounded() {
    let h = OAuthHarness::new(false).await;
    let (_, _, first_body) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"editor-state-first"})),
            "",
        )
        .await;
    let (_, _, second_body) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"editor-state-second"})),
            "",
        )
        .await;
    let first: serde_json::Value = serde_json::from_str(&first_body).unwrap();
    let second: serde_json::Value = serde_json::from_str(&second_body).unwrap();
    let first_id = first["id"].as_str().unwrap();
    let second_id = second["id"].as_str().unwrap();

    let mut state = h.state.clone();
    state.daemon_mode = true;
    state.control_token = Some("editor-state-token".to_owned());
    let daemon_harness = OAuthHarness::with_state(state).await;
    let first_route = format!("/api/sessions/{first_id}/tui/editor-workspace");
    let second_route = format!("/api/sessions/{second_id}/tui/editor-workspace");
    assert_eq!(
        daemon_harness.request(&first_route, "", None, "").await.0,
        401
    );
    let (initial_status, _, initial_body) = daemon_harness
        .request(&first_route, "", None, "editor-state-token")
        .await;
    assert_eq!(initial_status, 200, "{initial_body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&initial_body).unwrap()["state"],
        serde_json::Value::Null
    );

    let state = serde_json::json!({"version":1,"documents":[{"path":"src/main.rs","row":4,"column":2,"scroll":1,"horizontal":0}],"active":"src/main.rs"}).to_string();
    let (save_status, save_body) = daemon_harness
        .put_json(
            &first_route,
            serde_json::json!({"state":state}),
            "editor-state-token",
        )
        .await;
    assert_eq!(save_status, 200, "{save_body}");
    assert_eq!(
        h.state
            .runtime
            .tui_editor_workspace(&format!("daemon-session:{first_id}"))
            .unwrap()
            .as_deref(),
        Some(state.as_str())
    );
    let (_, _, reread_body) = daemon_harness
        .request(&first_route, "", None, "editor-state-token")
        .await;
    let reread: serde_json::Value = serde_json::from_str(&reread_body).unwrap();
    let reread_state: serde_json::Value =
        serde_json::from_str(reread["state"].as_str().unwrap()).unwrap();
    assert_eq!(reread_state["active"], "src/main.rs");
    let (_, _, isolated_body) = daemon_harness
        .request(&second_route, "", None, "editor-state-token")
        .await;
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&isolated_body).unwrap()["state"],
        serde_json::Value::Null
    );

    let traversal = serde_json::json!({"version":1,"documents":[{"path":"../outside.rs"}],"active":"../outside.rs"}).to_string();
    let (traversal_status, traversal_body) = daemon_harness
        .put_json(
            &first_route,
            serde_json::json!({"state":traversal}),
            "editor-state-token",
        )
        .await;
    assert_eq!(traversal_status, 400, "{traversal_body}");
    let oversized = "x".repeat(128 * 1024 + 1);
    let (oversized_status, oversized_body) = daemon_harness
        .put_json(
            &first_route,
            serde_json::json!({"state":oversized}),
            "editor-state-token",
        )
        .await;
    assert_eq!(oversized_status, 400, "{oversized_body}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn workbench_git_sync_requires_confirmation_clean_pull_and_uses_upstream() {
    let h = OAuthHarness::new(false).await;
    let workspace = h.state.workspace.join("project");
    std::fs::create_dir(&workspace).unwrap();
    let git_root = tempfile::tempdir().unwrap();
    let root = git_root.path();
    let remote = root.join("origin.git");
    let other = root.join("other");
    let git = |path: &FsPath, args: &[&str]| {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(path)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?} in {} failed: {}",
            path.display(),
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).into_owned()
    };
    git(&root, &["init", "--bare", "origin.git"]);
    git(&workspace, &["init", "--initial-branch=main"]);
    git(&workspace, &["config", "user.name", "Git Sync Test"]);
    git(
        &workspace,
        &["config", "user.email", "sync@example.invalid"],
    );
    std::fs::write(workspace.join("README.md"), "base\n").unwrap();
    git(&workspace, &["add", "README.md"]);
    git(&workspace, &["commit", "-m", "base"]);
    git(
        &workspace,
        &["remote", "add", "origin", remote.to_str().unwrap()],
    );
    git(&workspace, &["push", "-u", "origin", "main"]);

    let (_, _, created) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"workspace":"project"})),
            "",
        )
        .await;
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let id = created["id"].as_str().unwrap();
    let route = format!("/api/sessions/{id}/git/sync");
    let unconfirmed = h
        .request(
            &route,
            "",
            Some(serde_json::json!({"direction":"pull"})),
            "",
        )
        .await;
    assert_eq!(unconfirmed.0, 400, "{}", unconfirmed.2);

    std::fs::write(workspace.join("README.md"), "local dirty\n").unwrap();
    let dirty_pull = h
        .request(
            &route,
            "",
            Some(serde_json::json!({"confirmed":true,"direction":"pull"})),
            "",
        )
        .await;
    assert_eq!(dirty_pull.0, 400, "{}", dirty_pull.2);
    assert_eq!(
        std::fs::read_to_string(workspace.join("README.md")).unwrap(),
        "local dirty\n"
    );
    std::fs::write(workspace.join("README.md"), "base\n").unwrap();

    git(&root, &["clone", "--branch", "main", "origin.git", "other"]);
    git(&other, &["config", "user.name", "Git Sync Test"]);
    git(&other, &["config", "user.email", "sync@example.invalid"]);
    std::fs::write(other.join("README.md"), "remote fast-forward\n").unwrap();
    git(&other, &["commit", "-am", "remote change"]);
    git(&other, &["push", "origin", "main"]);
    assert!(
        git(&workspace, &["status", "--porcelain"]).is_empty(),
        "worktree must be clean before pull"
    );
    let pulled = h
        .request(
            &route,
            "",
            Some(serde_json::json!({"confirmed":true,"direction":"pull"})),
            "",
        )
        .await;
    assert_eq!(pulled.0, 200, "{}", pulled.2);
    assert_eq!(
        std::fs::read_to_string(workspace.join("README.md")).unwrap(),
        "remote fast-forward\n"
    );

    std::fs::write(workspace.join("README.md"), "local push\n").unwrap();
    git(&workspace, &["commit", "-am", "local change"]);
    let pushed = h
        .request(
            &route,
            "",
            Some(serde_json::json!({"confirmed":true,"direction":"push"})),
            "",
        )
        .await;
    assert_eq!(pushed.0, 200, "{}", pushed.2);
    assert_eq!(git(&remote, &["show", "main:README.md"]), "local push\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn workbench_api_rejects_unsafe_paths_and_unconfirmed_mutations() {
    let h = OAuthHarness::new(false).await;
    let (status, _, created) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"api-test"})),
            "",
        )
        .await;
    assert_eq!(status, 200, "{created}");
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let id = created["id"].as_str().unwrap();
    assert_eq!(created["harness"], "blora");
    for route in ["context", "diagnostics", "extensions", "memory"] {
        assert_eq!(
            h.request(&format!("/api/sessions/{id}/{route}"), "", None, "")
                .await
                .0,
            200
        );
    }
    assert_eq!(
        h.request("/api/directories?path=..", "", None, "").await.0,
        403
    );
    assert_eq!(
        h.request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"workspace":"/"})),
            ""
        )
        .await
        .0,
        403
    );
    assert_eq!(
        h.request(
            &format!("/api/sessions/{id}/run"),
            "",
            Some(serde_json::json!({"prompt":"hello", "permission_mode":"bypassPermissions"})),
            ""
        )
        .await
        .0,
        400
    );
    assert!(h.state.cancels.lock().unwrap().is_empty());
    assert_eq!(
        h.request(
            &format!("/api/sessions/{id}/memory"),
            "",
            Some(serde_json::json!({"action":"remember", "key":"test", "value":"value"})),
            ""
        )
        .await
        .0,
        200
    );
    assert_eq!(
        h.request(
            &format!("/api/sessions/{id}/checkpoint"),
            "",
            Some(serde_json::json!({})),
            ""
        )
        .await
        .0,
        200
    );
    h.state
        .cancels
        .lock()
        .unwrap()
        .insert(id.to_owned(), CancelToken::new().into());
    assert_eq!(
        h.request(
            &format!("/api/sessions/{id}/harness"),
            "",
            Some(serde_json::json!({"harness":"blora"})),
            ""
        )
        .await
        .0,
        400
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_permission_separates_auto_from_confirmed_bypass() {
    let h = OAuthHarness::new(false).await;
    let (status, _, created) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"api-test"})),
            "",
        )
        .await;
    assert_eq!(status, 200, "{created}");
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let id = created["id"].as_str().unwrap();
    for endpoint in ["run", "runs"] {
        let (status, _, body) = h
            .request(
                &format!("/api/sessions/{id}/{endpoint}"),
                "",
                Some(json!({"prompt": "default permission mode"})),
                "",
            )
            .await;
        assert_ne!(
            status, 400,
            "Auto is the default and needs no bypass confirmation: {body}"
        );
    }
    let (status, _, body) = h
        .request(
            &format!("/api/sessions/{id}/run"),
            "",
            Some(json!({"prompt": "unconfirmed bypass", "permission_mode": "bypassPermissions"})),
            "",
        )
        .await;
    assert_eq!(status, 400, "{body}");
    assert!(body.contains("confirmed"), "{body}");
    let path = format!("/api/sessions/{id}/permission");
    for mode in ["default", "acceptEdits", "auto", "plan"] {
        let (status, _, body) = h
            .request(&path, "", Some(json!({"permission_mode": mode})), "")
            .await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap()["permission_mode"],
            mode
        );
    }
    for mode in ["bypassPermissions", "yolo"] {
        let (status, _, body) = h
            .request(&path, "", Some(json!({"permission_mode": mode})), "")
            .await;
        assert_eq!(status, 400, "{body}");
    }
    let (status, _, body) = h
        .request(
            &path,
            "",
            Some(json!({"permission_mode": "bypassPermissions", "confirmed": true})),
            "",
        )
        .await;
    assert_eq!(status, 200, "{body}");
    for endpoint in ["run", "runs"] {
        let (status, _, body) = h
            .request(
                &format!("/api/sessions/{id}/{endpoint}"),
                "",
                Some(json!({"prompt": "do not inherit unconfirmed bypass"})),
                "",
            )
            .await;
        assert_eq!(status, 400, "{body}");
        assert!(body.contains("confirmed"), "{body}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn workbench_gateway_requires_authentication() {
    let h = OAuthHarness::new(true).await;
    for path in [
        "/api/providers",
        "/api/providers/catalog",
        "/api/harnesses",
        "/api/directories",
        "/api/projects",
    ] {
        assert_eq!(h.request(path, "", None, "").await.0, 401, "{path}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_mode_rejects_stale_sequence_without_overwriting_the_winner() {
    let harness = OAuthHarness::new(false).await;
    let (status, _, body) = harness
        .request("/api/sessions", "", Some(json!({})), "")
        .await;
    assert_eq!(status, 200, "{body}");
    let initial: Value = serde_json::from_str(&body).unwrap();
    let id = initial["id"].as_str().unwrap();
    let sequence = initial["last_sequence"].as_u64().unwrap();
    let path = format!("/api/sessions/{id}/mode");
    let first = harness.request(
        &path,
        "",
        Some(json!({"mode":"agent", "expected_sequence":sequence})),
        "",
    );
    let second = harness.request(
        &path,
        "",
        Some(json!({"mode":"work", "expected_sequence":sequence})),
        "",
    );
    let (first, second) = tokio::join!(first, second);
    let (winner, stale) = if first.0 == 200 {
        (first, second)
    } else {
        (second, first)
    };
    assert_eq!(winner.0, 200, "{}", winner.2);
    assert_eq!(stale.0, 409, "{}", stale.2);
    let winner: Value = serde_json::from_str(&winner.2).unwrap();
    let conflict: Value = serde_json::from_str(&stale.2).unwrap();
    assert_eq!(conflict["code"], "stale_session_sequence");
    assert_eq!(conflict["session_id"], id);
    assert_eq!(conflict["current_sequence"], winner["last_sequence"]);
    assert_eq!(conflict["current_state"], winner["status"]);
    let (_, _, body) = harness
        .request(&format!("/api/sessions/{id}"), "", None, "")
        .await;
    let current: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(current["mode"], winner["mode"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_fork_archive_resume_routes_persist_expected_events() {
    let h = OAuthHarness::new(false).await;
    let (status, _, body) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"lifecycle-source"})),
            "",
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let source: serde_json::Value = serde_json::from_str(&body).unwrap();
    let source_id = source["id"].as_str().unwrap();

    let (fork_status, _, fork_body) = h
        .request(
            &format!("/api/sessions/{source_id}/fork"),
            "",
            Some(serde_json::json!({})),
            "",
        )
        .await;
    assert_eq!(fork_status, 200, "{fork_body}");
    let fork: serde_json::Value = serde_json::from_str(&fork_body).unwrap();
    let fork_id = fork["id"].as_str().unwrap();
    assert_ne!(fork_id, source_id);

    let (archive_status, _, archive_body) = h
        .request(
            &format!("/api/sessions/{fork_id}/archive"),
            "",
            Some(serde_json::json!({})),
            "",
        )
        .await;
    assert_eq!(archive_status, 200, "{archive_body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&archive_body).unwrap()["archived"],
        fork_id
    );
    let (resume_status, _, resume_body) = h
        .request(
            &format!("/api/sessions/{fork_id}/resume"),
            "",
            Some(serde_json::json!({})),
            "",
        )
        .await;
    assert_eq!(resume_status, 200, "{resume_body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&resume_body).unwrap()["resumed"],
        fork_id
    );

    let events = h
        .state
        .runtime
        .events(&SessionId::parse(fork_id).unwrap())
        .unwrap();
    let event_types = events
        .iter()
        .map(|event| event.event_type.as_str())
        .collect::<Vec<_>>();
    assert!(event_types.contains(&"session.archived"));
    assert!(event_types.contains(&"session.resumed"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn workbench_git_requires_confirmation_and_commits_only_selected_files() {
    let h = OAuthHarness::new(false).await;
    let git = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(&h.state.workspace)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).into_owned()
    };
    git(&["init"]);
    git(&["config", "user.name", "API Test"]);
    git(&["config", "user.email", "api@example.invalid"]);
    std::fs::write(h.state.workspace.join("中文 文件.txt"), "selected").unwrap();
    std::fs::write(h.state.workspace.join("unselected.txt"), "not selected").unwrap();
    let (_, _, created) = h
        .request("/api/sessions", "", Some(serde_json::json!({})), "")
        .await;
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let id = created["id"].as_str().unwrap();
    let route = format!("/api/sessions/{id}/git/commit");
    let body = serde_json::json!({"message":"selected", "files":["中文 文件.txt"]});
    assert_eq!(h.request(&route, "", Some(body), "").await.0, 400);
    assert_eq!(
        h.request(
            &route,
            "",
            Some(serde_json::json!({"confirmed":true,"message":"selected", "files":["../secret"]})),
            ""
        )
        .await
        .0,
        400
    );
    assert_eq!(
        h.request(
            &route,
            "",
            Some(
                serde_json::json!({"confirmed":true,"message":"selected", "files":[".git/config"]})
            ),
            ""
        )
        .await
        .0,
        400
    );
    let result = h.request(&route, "", Some(serde_json::json!({"confirmed":true,"message":"selected", "files":["中文 文件.txt"]})), "").await;
    assert_eq!(result.0, 200, "{}", result.2);
    assert_eq!(
        git(&[
            "-c",
            "core.quotepath=false",
            "ls-tree",
            "--name-only",
            "HEAD"
        ]),
        "中文 文件.txt\n"
    );
    assert!(git(&["status", "--porcelain"]).contains("unselected.txt"));
    git(&["mv", "中文 文件.txt", "重命名 文件.txt"]);
    let files = h
        .request(&format!("/api/sessions/{id}/git/files"), "", None, "")
        .await;
    assert_eq!(files.0, 200, "{}", files.2);
    let files: serde_json::Value = serde_json::from_str(&files.2).unwrap();
    assert!(
        files["files"]
            .as_array()
            .unwrap()
            .iter()
            .any(|file| file["path"] == "重命名 文件.txt" && file["old_path"] == "中文 文件.txt")
    );
    assert!(
        files["files"]
            .as_array()
            .unwrap()
            .iter()
            .any(|file| file["path"] == "unselected.txt" && file["status"] == "??")
    );

    for action in ["status", "files", "diff", "log", "panel"] {
        assert_eq!(
            h.request(&format!("/api/sessions/{id}/git/{action}"), "", None, "")
                .await
                .0,
            200
        );
    }
    assert_eq!(
        h.request(
            &format!("/api/sessions/{id}/git/sync"),
            "",
            Some(serde_json::json!({"confirmed":true,"direction":"pull"})),
            ""
        )
        .await
        .0,
        400
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_snapshot_transcript_details_omit_tool_arguments_and_output() {
    let h = OAuthHarness::new(false).await;
    let (_, _, created) = h
        .request("/api/sessions", "", Some(serde_json::json!({})), "")
        .await;
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let id = SessionId::parse(created["id"].as_str().unwrap()).unwrap();
    let run = blora_types::RunId::generate();
    let runtime = h.state.runtime.clone();
    let emit = |payload: blora_events::KnownPayload| {
        runtime.append_event(&id, Some(&run), payload).unwrap();
    };
    emit(blora_events::KnownPayload::RunCreated(
        blora_events::RunCreated {
            mode: Mode::Code,
            model: None,
            permission_mode: None,
        },
    ));
    emit(blora_events::KnownPayload::ToolRequested(
        blora_events::ToolRequested {
            tool: "read_file".to_owned(),
            arguments: serde_json::json!({"path":"/private/secret.txt"}),
            call_id: Some("call_safe_meta".to_owned()),
        },
    ));
    emit(blora_events::KnownPayload::ToolCompleted(
        blora_events::ToolCompleted {
            tool: "read_file".to_owned(),
            ok: true,
            call_id: Some("call_safe_meta".to_owned()),
        },
    ));

    let snapshot = match to_json(&h.state, &id) {
        Ok(snapshot) => serde_json::to_value(snapshot).unwrap(),
        Err(error) => panic!("failed to serialize test session snapshot: {}", error.0),
    };
    let tool_entry = snapshot["transcript"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "tools")
        .expect("tool transcript entry");
    assert_eq!(
        tool_entry["details"]["calls"],
        serde_json::json!([{"name":"read_file","status":"completed"}])
    );
    let encoded = tool_entry.to_string();
    assert!(!encoded.contains("/private/secret.txt"));
    assert!(!encoded.contains("output"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn input_endpoint_answers_open_question_and_exposes_state() {
    let h = OAuthHarness::new(false).await;
    let (_, _, created) = h
        .request("/api/sessions", "", Some(serde_json::json!({})), "")
        .await;
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    assert_eq!(created["compaction_count"], 0);
    assert!(created["pending_input"].is_null());
    let id = created["id"].as_str().unwrap().to_owned();
    let session = SessionId::parse(&id).unwrap();
    let run = blora_types::RunId::generate();
    let runtime = h.state.runtime.clone();
    let emit = |payload: blora_events::KnownPayload| {
        runtime.append_event(&session, Some(&run), payload).unwrap();
    };
    emit(blora_events::KnownPayload::RunCreated(
        blora_events::RunCreated {
            mode: Mode::Code,
            model: None,
            permission_mode: None,
        },
    ));
    emit(blora_events::KnownPayload::RunStarted(
        blora_events::RunStarted { model: None },
    ));
    emit(blora_events::KnownPayload::InputRequested(
        blora_events::InputRequested {
            request_id: "ask_1".to_owned(),
            question: "Ship it?".to_owned(),
            options: vec!["Yes".to_owned(), "No".to_owned()],
            call_id: None,
            questions: Vec::new(),
        },
    ));
    let (_, _, body) = h
        .request(&format!("/api/sessions/{id}"), "", None, "")
        .await;
    let json: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(json["pending_input"]["question"], "Ship it?");
    assert_eq!(json["pending_input"]["run_id"], run.to_string());
    assert_eq!(json["run_status"], "waiting_input");
    let transcript = json["transcript"].as_array().unwrap();
    let question = transcript
        .iter()
        .find(|item| item["kind"] == "question.pending")
        .expect("question transcript entry");
    assert_eq!(question["details"]["type"], "question");
    assert_eq!(
        question["details"]["options"],
        serde_json::json!(["Yes", "No"])
    );
    assert_eq!(question["details"]["status"], "pending");
    let route = format!("/api/sessions/{id}/input");
    let wrong = h
        .request(
            &route,
            "",
            Some(serde_json::json!({"request_id":"nope","answer":"x"})),
            "",
        )
        .await;
    assert_eq!(wrong.0, 400, "{}", wrong.2);
    let ok = h
        .request(
            &route,
            "",
            Some(serde_json::json!({"request_id":"ask_1","answer":"Yes"})),
            "",
        )
        .await;
    assert_eq!(ok.0, 200, "{}", ok.2);
    let (_, _, body) = h
        .request(&format!("/api/sessions/{id}"), "", None, "")
        .await;
    let json: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert!(json["pending_input"].is_null());
    assert_eq!(json["run_status"], "running");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn workspace_file_put_requires_matching_revision_and_stays_in_session_root() {
    let h = OAuthHarness::new(false).await;
    let project = h.state.workspace.join("project");
    std::fs::create_dir(&project).unwrap();
    std::fs::write(project.join("edit.txt"), "before").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(
            project.join("edit.txt"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
    }
    let (_, _, created) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"workspace":"project"})),
            "",
        )
        .await;
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let id = created["id"].as_str().unwrap();

    let read = h
        .request(
            &format!("/api/workspace/file?session={id}&path=edit.txt"),
            "",
            None,
            "",
        )
        .await;
    assert_eq!(read.0, 200, "{}", read.2);
    let read: serde_json::Value = serde_json::from_str(&read.2).unwrap();
    assert_eq!(read["contents"], "before");
    let revision = read["revision"].as_str().unwrap();

    let (write_status, write_body) = h
        .put_json(
            "/api/workspace/file",
            serde_json::json!({
                "session":id,
                "path":"edit.txt",
                "contents":"after",
                "expected_revision":revision
            }),
            "",
        )
        .await;
    assert_eq!(write_status, 200, "{write_body}");
    let receipt: serde_json::Value = serde_json::from_str(&write_body).unwrap();
    assert_eq!(receipt["written"], true);
    assert_eq!(
        std::fs::read_to_string(project.join("edit.txt")).unwrap(),
        "after"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(project.join("edit.txt"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o755
        );
    }

    let (stale_status, stale_body) = h
        .put_json(
            "/api/workspace/file",
            serde_json::json!({
                "session":id,
                "path":"edit.txt",
                "contents":"stale overwrite",
                "expected_revision":revision
            }),
            "",
        )
        .await;
    assert_eq!(stale_status, 409, "{stale_body}");
    assert_eq!(
        std::fs::read_to_string(project.join("edit.txt")).unwrap(),
        "after"
    );

    let (escape_status, escape_body) = h
        .put_json(
            "/api/workspace/file",
            serde_json::json!({
                "session":id,
                "path":"../outside.txt",
                "contents":"escape",
                "expected_revision":"absent"
            }),
            "",
        )
        .await;
    assert_eq!(escape_status, 403, "{escape_body}");
    assert!(!h.state.workspace.join("outside.txt").exists());

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let outside = h.state.workspace.join("outside-sentinel.txt");
        std::fs::write(&outside, "unchanged").unwrap();
        symlink(&outside, project.join("link.txt")).unwrap();
        let (symlink_status, symlink_body) = h
            .put_json(
                "/api/workspace/file",
                serde_json::json!({
                    "session":id,
                    "path":"link.txt",
                    "contents":"overwrite",
                    "expected_revision":"absent"
                }),
                "",
            )
            .await;
        assert_eq!(symlink_status, 403, "{symlink_body}");
        assert_eq!(std::fs::read_to_string(outside).unwrap(), "unchanged");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn workspace_file_put_serializes_concurrent_writers_at_the_expected_revision() {
    let h = OAuthHarness::new(false).await;
    let project = h.state.workspace.join("project");
    std::fs::create_dir(&project).unwrap();
    std::fs::write(project.join("race.txt"), "base").unwrap();
    let (_, _, created) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"workspace":"project"})),
            "",
        )
        .await;
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let session_id = created["id"].as_str().unwrap().to_owned();
    let (_, _, read_body) = h
        .request(
            &format!("/api/workspace/file?session={session_id}&path=race.txt"),
            "",
            None,
            "",
        )
        .await;
    let revision = serde_json::from_str::<serde_json::Value>(&read_body).unwrap()["revision"]
        .as_str()
        .unwrap()
        .to_owned();
    let a = h.put_json(
        "/api/workspace/file",
        serde_json::json!({
            "session":session_id,
            "path":"race.txt",
            "contents":"writer-a",
            "expected_revision":revision
        }),
        "",
    );
    let b = h.put_json(
        "/api/workspace/file",
        serde_json::json!({
            "session":session_id,
            "path":"race.txt",
            "contents":"writer-b",
            "expected_revision":revision
        }),
        "",
    );
    let (a, b) = tokio::join!(a, b);
    let statuses = [a.0, b.0];
    assert_eq!(
        statuses.iter().filter(|status| **status == 200).count(),
        1,
        "{statuses:?}"
    );
    assert_eq!(
        statuses.iter().filter(|status| **status == 409).count(),
        1,
        "{statuses:?}"
    );
    let final_text = std::fs::read_to_string(project.join("race.txt")).unwrap();
    assert!(final_text == "writer-a" || final_text == "writer-b");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn workbench_session_workspace_and_actions_protocol() {
    let h = OAuthHarness::new(false).await;
    let sub = h.state.workspace.join("project");
    std::fs::create_dir(&sub).unwrap();
    // Runtime paths are canonicalized; /var is a symlink to /private/var on macOS.
    let sub = sub.canonicalize().unwrap();
    std::fs::write(sub.join("文件.txt"), "project contents").unwrap();
    let (_, _, created) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"workspace":"project"})),
            "",
        )
        .await;
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    assert!(created["run_status"].is_null());
    let id = created["id"].as_str().unwrap();
    let snapshot = h
        .request(&format!("/api/workspace?session={id}"), "", None, "")
        .await;
    assert_eq!(snapshot.0, 200, "{}", snapshot.2);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&snapshot.2).unwrap()["path"],
        sub.to_string_lossy().as_ref()
    );
    let file = h
        .request(
            &format!("/api/workspace/file?session={id}&path=%E6%96%87%E4%BB%B6.txt"),
            "",
            None,
            "",
        )
        .await;
    assert_eq!(file.0, 200, "{}", file.2);
    assert!(file.2.contains("project contents"));
    std::fs::create_dir(sub.join(".git")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&h.state.workspace, sub.join("linked")).unwrap();
    let directory = format!("/api/sessions/{id}/workspace/directory");
    let (status, _, body) = h.request(&directory, "", None, "").await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap()["entries"],
        serde_json::json!([{"name":"文件.txt", "directory":false}])
    );
    for path in ["%2E%2E", "%2F", ".git"] {
        assert_eq!(
            h.request(&format!("{directory}?path={path}"), "", None, "")
                .await
                .0,
            403,
            "{path}"
        );
    }
    #[cfg(unix)]
    assert_eq!(
        h.request(&format!("{directory}?path=linked"), "", None, "")
            .await
            .0,
        403
    );
    std::fs::remove_dir(sub.join(".git")).unwrap();
    #[cfg(unix)]
    std::fs::remove_file(sub.join("linked")).unwrap();
    let outside = h.state.workspace.join("outside-secret.txt");
    std::fs::write(&outside, "must not be exposed").unwrap();
    for path in ["../outside-secret.txt", "%2E%2E%2Foutside-secret.txt"] {
        let response = h
            .request(
                &format!("/api/workspace/file?session={id}&path={path}"),
                "",
                None,
                "",
            )
            .await;
        assert!(
            (400..500).contains(&response.0),
            "path={path}: {}",
            response.2
        );
    }
    let absolute = h
        .request(
            &format!(
                "/api/workspace/file?session={id}&path={}",
                outside.display()
            ),
            "",
            None,
            "",
        )
        .await;
    assert!((400..500).contains(&absolute.0), "{}", absolute.2);
    let list_escape = h
        .request(
            &format!("/api/workspace/list?session={id}&path=%2E%2E"),
            "",
            None,
            "",
        )
        .await;
    assert!((400..500).contains(&list_escape.0), "{}", list_escape.2);
    assert_eq!(
        std::fs::read_to_string(&outside).unwrap(),
        "must not be exposed"
    );
    let dirs = h
        .request("/api/directories?path=project", "", None, "")
        .await;
    let dirs: serde_json::Value = serde_json::from_str(&dirs.2).unwrap();
    assert_eq!(dirs["files"][0]["name"], "文件.txt");
    let action_route = format!("/api/sessions/{id}/actions");
    assert_eq!(
        h.request(
            &action_route,
            "",
            Some(serde_json::json!({"action":"init"})),
            ""
        )
        .await
        .0,
        400
    );
    for action in ["init", "distill", "users"] {
        let result = h
            .request(
                &action_route,
                "",
                Some(serde_json::json!({"action":action,"confirmed":true})),
                "",
            )
            .await;
        assert_eq!(result.0, 200, "{}", result.2);
    }
    std::fs::create_dir_all(sub.join(".blora/plugins")).unwrap();
    std::fs::write(sub.join(".blora/plugins/test.json"), "{}").unwrap();
    assert_eq!(
        h.request(
            &action_route,
            "",
            Some(serde_json::json!({"action":"uninstall","name":"test","confirmed":true})),
            ""
        )
        .await
        .0,
        200
    );
    assert!(!sub.join(".blora/plugins/test.json").exists());
    assert_eq!(
        h.request(
            &action_route,
            "",
            Some(serde_json::json!({"action":"uninstall","name":"../secret","confirmed":true})),
            ""
        )
        .await
        .0,
        400
    );
    let extensions = h
        .request(&format!("/api/sessions/{id}/extensions"), "", None, "")
        .await;
    let extensions: serde_json::Value = serde_json::from_str(&extensions.2).unwrap();
    assert!(
        extensions["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["name"] == "read_file")
    );
    let mode_result = h
        .request(
            &format!("/api/sessions/{id}/mode"),
            "",
            Some(serde_json::json!({"mode":"imagine"})),
            "",
        )
        .await;
    assert_eq!(mode_result.0, 200);
    let imagine = h
        .request(&format!("/api/sessions/{id}/extensions"), "", None, "")
        .await;
    let imagine: serde_json::Value = serde_json::from_str(&imagine.2).unwrap();
    assert_eq!(imagine["tools"].as_array().unwrap().len(), 4);
    let imagine_names = imagine["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect::<Vec<_>>();
    assert!(imagine_names.contains(&"generate_image"));
    assert!(imagine_names.contains(&"edit_image"));
    assert!(imagine_names.contains(&"generate_video"));
    assert!(imagine_names.contains(&"text_to_speech"));
    assert_eq!(
        h.request(
            &format!("/api/sessions/{id}/mode"),
            "",
            Some(serde_json::json!({"mode":"code"})),
            ""
        )
        .await
        .0,
        200
    );
    let (user, token) = h.state.runtime.create_user("safe-list").unwrap();
    let users = h
        .request(
            &action_route,
            "",
            Some(serde_json::json!({"action":"users","confirmed":true})),
            "",
        )
        .await;
    assert!(!users.2.contains(&token) && !users.2.contains(&user.token_hash));
    assert!(!users.2.contains("token") && !users.2.contains("passport"));
    let run = h
        .request(
            &format!("/api/sessions/{id}/run"),
            "",
            Some(serde_json::json!({"prompt":"hello"})),
            "",
        )
        .await;
    assert_eq!(run.0, 200, "{}", run.2);
    let run: serde_json::Value = serde_json::from_str(&run.2).unwrap();
    let projection = h
        .state
        .runtime
        .show_session(&SessionId::parse(id).unwrap())
        .unwrap();
    assert_eq!(
        run["run_status"],
        projection.runs.last().unwrap().status.as_str()
    );
    let tools = h
        .request(&format!("/api/sessions/{id}/tool-details"), "", None, "")
        .await;
    assert_eq!(tools.0, 200);
    let tools: serde_json::Value = serde_json::from_str(&tools.2).unwrap();
    assert_eq!(
        tools["tools"],
        serde_json::to_value(
            projection
                .transcript
                .iter()
                .filter(|item| matches!(item, TranscriptItem::Tool { .. }))
                .collect::<Vec<_>>()
        )
        .unwrap()
    );
    h.state
        .cancels
        .lock()
        .unwrap()
        .insert(id.to_owned(), CancelToken::new().into());
    for action in ["init", "distill", "uninstall"] {
        assert_eq!(
            h.request(
                &action_route,
                "",
                Some(serde_json::json!({"action":action,"name":"test","confirmed":true})),
                ""
            )
            .await
            .0,
            400
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn workspace_gateway_checks_session_owner_and_restricts_actions() {
    let h = OAuthHarness::new(true).await;
    let (_, token) = h.state.runtime.create_user("owner").unwrap();
    let (_, other) = h.state.runtime.create_user("other").unwrap();
    let (_, _, created) = h
        .request("/api/sessions", "", Some(serde_json::json!({})), &token)
        .await;
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let id = created["id"].as_str().unwrap();
    for route in [
        format!("/api/workspace?session={id}"),
        format!("/api/workspace/file?path=missing&session={id}"),
        format!("/api/sessions/{id}/tool-details"),
    ] {
        assert_eq!(h.request(&route, "", None, &other).await.0, 403, "{route}");
    }
    assert_eq!(h.request("/api/workspace", "", None, &token).await.0, 400);
    for action in ["init", "uninstall", "users"] {
        assert_eq!(
            h.request(
                &format!("/api/sessions/{id}/actions"),
                "",
                Some(serde_json::json!({"action":action,"name":"test","confirmed":true})),
                &token
            )
            .await
            .0,
            403
        );
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn actions_and_file_browser_reject_outside_symlinks() {
    use std::os::unix::fs::symlink;
    let h = OAuthHarness::new(false).await;
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret"), "outside sentinel").unwrap();
    symlink(outside.path(), h.state.workspace.join(".blora")).unwrap();
    symlink(
        outside.path().join("secret"),
        h.state.workspace.join("external-file"),
    )
    .unwrap();
    let (_, _, created) = h
        .request("/api/sessions", "", Some(serde_json::json!({})), "")
        .await;
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let id = created["id"].as_str().unwrap();
    for action in ["init", "distill", "uninstall"] {
        assert_eq!(
            h.request(
                &format!("/api/sessions/{id}/actions"),
                "",
                Some(serde_json::json!({"action":action,"name":"test","confirmed":true})),
                ""
            )
            .await
            .0,
            403
        );
    }
    assert!(!outside.path().join("memory.md").exists());
    let dirs = h.request("/api/directories", "", None, "").await;
    assert!(!dirs.2.contains("external-file"));
}

fn success_token() -> serde_json::Value {
    serde_json::json!({"access_token":"access-test","refresh_token":"refresh-test","expires_in":3600})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn device_owners_are_isolated_and_cancel_is_idempotent() {
    let h = OAuthHarness::new(false).await;
    let (a, ca) = h.start("blora_device_owner=attacker-chosen").await;
    let (b, cb) = h.start("").await;
    assert_ne!(ca, "blora_device_owner=attacker-chosen");
    assert_ne!(ca, cb);
    assert_eq!(h.poll(&a, "").await.0, 401);
    assert_eq!(h.poll(&a, &cb).await.0, 401);
    assert_eq!(
        h.request(
            "/api/auth/device/cancel",
            &cb,
            Some(serde_json::json!({"attempt_id":a})),
            ""
        )
        .await
        .0,
        204
    );
    assert!(h.state.device_attempts.lock().unwrap().contains_key(&a));
    let (replacement, _) = h.start(&ca).await;
    assert_eq!(h.poll(&a, &ca).await.0, 401);
    assert!(h.state.device_attempts.lock().unwrap().contains_key(&b));
    for _ in 0..2 {
        assert_eq!(
            h.request(
                "/api/auth/device/cancel",
                &ca,
                Some(serde_json::json!({"attempt_id":replacement})),
                ""
            )
            .await
            .0,
            204
        );
    }
    assert_eq!(h.poll(&replacement, &ca).await.0, 401);
    assert!(h.mock.calls.lock().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn device_pending_slowdown_expiry_and_terminal_error() {
    let h = OAuthHarness::new(false).await;
    let (id, cookie) = h.start("").await;
    assert!(h.poll(&id, &cookie).await.2.contains("pending"));
    assert!(h.mock.calls.lock().unwrap().is_empty());
    h.ready(&id);
    assert!(h.poll(&id, &cookie).await.2.contains("pending"));
    h.reply(&id, serde_json::json!({"error":"slow_down"}));
    h.ready(&id);
    let (_, _, body) = h.poll(&id, &cookie).await;
    let body: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["status"], "slow_down");
    assert_eq!(body["interval"], 6);
    h.poll(&id, &cookie).await;
    assert_eq!(h.mock.calls.lock().unwrap().len(), 2);
    h.state
        .device_attempts
        .lock()
        .unwrap()
        .get_mut(&id)
        .unwrap()
        .deadline = std::time::Instant::now();
    let expired = h.poll(&id, &cookie).await;
    assert_eq!(expired.0, 400);
    assert_eq!(expired.2, "expired_token");
    assert_eq!(h.poll(&id, &cookie).await.0, 401);
    let (id, cookie) = h.start("").await;
    h.reply(&id, serde_json::json!({"error":"access_denied"}));
    h.ready(&id);
    assert_eq!(h.poll(&id, &cookie).await.0, 400);
    assert_eq!(h.poll(&id, &cookie).await.0, 401);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn device_success_persists_credentials_and_gateway_requires_bearer() {
    for require_auth in [false, true] {
        let h = OAuthHarness::new(require_auth).await;
        let (id, owner) = h.start("").await;
        h.reply(&id, success_token());
        h.ready(&id);
        let (status, cookie, body) = h.poll(&id, &owner).await;
        assert_eq!(status, 200, "{body}");
        assert!(cookie.contains("HttpOnly; SameSite=Lax"));
        assert!(!cookie.contains("alice"));
        assert!(!body.contains("access-test") && !body.contains("refresh-test"));
        let user = h
            .state
            .runtime
            .user_by_passport_username("alice")
            .unwrap()
            .unwrap();
        assert_eq!(user.passport_app_token.as_deref(), Some("access-test"));
        assert_eq!(user.passport_refresh_token.as_deref(), Some("refresh-test"));
        assert!(user.passport_token_expires_at.unwrap() > chrono::Utc::now());
        assert_eq!(h.poll(&id, &owner).await.0, 401);
        let cookie = cookie.split(';').next().unwrap();
        let me = h.request("/api/auth/me", cookie, None, "").await;
        assert_eq!(me.0, 200);
        assert!(me.2.contains("\"credentials_valid\":true"));
        assert_eq!(
            h.request("/api/auth/me", "blora_passport_user=alice", None, "")
                .await
                .0,
            401
        );
        assert_eq!(
            h.request("/api/sessions", cookie, None, "").await.0,
            if require_auth { 401 } else { 200 }
        );
        if require_auth {
            assert_eq!(h.request("/api/sessions", "", None, "invalid").await.0, 401);
            for path in [
                "/api/workspace",
                "/api/workspace/file?path=secret",
                "/api/tasks",
                "/api/usage",
                "/api/artifacts",
                "/api/plugins",
                "/ws",
            ] {
                assert_eq!(h.request(path, cookie, None, "").await.0, 401, "{path}");
            }
            assert_eq!(h.request("/api/settings", "", None, "").await.0, 200);
            let (_, token) = h.state.runtime.create_user("gateway").unwrap();
            assert_eq!(
                h.request("/api/sessions", cookie, None, &token).await.0,
                200
            );
        }
        h.state
            .runtime
            .upsert_passport_user(
                "alice",
                Some("Alice"),
                None,
                None,
                None,
                None,
                Some(chrono::Utc::now() - chrono::Duration::minutes(5)),
            )
            .unwrap();
        let invalid = h.request("/api/auth/me", cookie, None, "").await;
        assert_eq!(invalid.0, 200);
        assert!(invalid.2.contains("\"credentials_valid\":false"));
        assert_eq!(
            h.request("/api/auth/logout", cookie, Some(serde_json::json!({})), "")
                .await
                .0,
            204
        );
        assert_eq!(h.request("/api/auth/me", cookie, None, "").await.0, 401);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_and_expiry_discard_inflight_success() {
    for cancel in [true, false] {
        let h = OAuthHarness::new(false).await;
        let (id, cookie) = h.start("").await;
        h.reply(&id, success_token());
        h.ready(&id);
        h.mock
            .blocked
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let poll = h.poll(&id, &cookie);
        let intervene = async {
            tokio::time::timeout(Duration::from_secs(5), h.mock.entered.notified())
                .await
                .unwrap();
            assert!(h.poll(&id, &cookie).await.2.contains("pending"));
            if cancel {
                assert_eq!(
                    h.request(
                        "/api/auth/device/cancel",
                        &cookie,
                        Some(serde_json::json!({"attempt_id":id})),
                        ""
                    )
                    .await
                    .0,
                    204
                );
            } else {
                h.state
                    .device_attempts
                    .lock()
                    .unwrap()
                    .get_mut(&id)
                    .unwrap()
                    .deadline = std::time::Instant::now();
            }
            h.mock.gate.notify_one();
        };
        let ((status, cookie, _), ()) = tokio::join!(poll, intervene);
        assert_eq!(status, 400);
        assert!(cookie.is_empty());
        assert!(
            h.state
                .runtime
                .user_by_passport_username("alice")
                .unwrap()
                .is_none()
        );
        assert_eq!(h.mock.calls.lock().unwrap().len(), 1);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn logout_revokes_pending_attempt_and_invalid_token_expiry_cannot_persist() {
    let h = OAuthHarness::new(false).await;
    let (id, owner) = h.start("").await;
    assert_eq!(
        h.request("/api/auth/logout", &owner, Some(serde_json::json!({})), "")
            .await
            .0,
        204
    );
    assert_eq!(h.poll(&id, &owner).await.0, 401);
    let (id, owner) = h.start(&owner).await;
    h.reply(
        &id,
        serde_json::json!({"access_token":"access-test","expires_in":u64::MAX}),
    );
    h.ready(&id);
    let (status, cookie, body) = h.poll(&id, &owner).await;
    assert_eq!(status, 400);
    assert!(body.contains("invalid token expiry"));
    assert!(cookie.is_empty());
    assert!(!h.state.device_attempts.lock().unwrap().contains_key(&id));
    assert!(
        h.state
            .runtime
            .user_by_passport_username("alice")
            .unwrap()
            .is_none()
    );
}

#[test]
fn oauth_expiry_rejects_overflow() {
    assert!(auth_api::passport_token_expiry(Some(u64::MAX)).is_err());
    assert!(auth_api::passport_token_expiry(Some(i64::MAX as u64)).is_err());
    assert!(auth_api::passport_token_expiry(None).is_ok_and(|expiry| expiry > chrono::Utc::now()));
}

#[test]
fn serves_nested_component_css() {
    let css = resolve_vendor("components/alert/alert.css").expect("embedded alert stylesheet");
    assert!(css.contains("blora"));
}

#[test]
fn serves_foundation_imports_and_addons() {
    assert!(resolve_vendor("../secret.css").is_none());
    assert!(resolve_vendor("components/alert/alert.rs").is_none());
    assert!(resolve_vendor("tokens.css").is_some());
    assert!(resolve_vendor("foundations/reset.css").is_some());
    assert!(resolve_vendor("foundations/base.css").is_some());
    assert!(resolve_vendor("foundations/layout.css").is_some());
    assert!(!resolve_vendor("layout.css").unwrap().is_empty());
    assert!(!resolve_vendor("markdown.css").unwrap().is_empty());
    assert!(resolve_vendor("markdown.global.js").is_some());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn session_client_leases_cover_two_clients_and_atomic_last_leave() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Arc::new(test_runtime(
        blora_storage::SqliteStore::open(dir.path().join("state.sqlite")).unwrap(),
    ));
    let id = runtime
        .create_session(CreateSession {
            title: Some("leases".into()),
            workspace_path: dir.path().display().to_string(),
            mode: Mode::Code,
            parent_session_id: None,
        })
        .unwrap();
    let state = AppState {
        runtime,
        workspace: dir.path().to_path_buf(),
        cancels: Arc::new(Mutex::new(HashMap::new())),
        require_auth: false,
        passport: None,
        device_attempts: Arc::new(Mutex::new(HashMap::new())),
        passport_sessions: Arc::new(Mutex::new(HashMap::new())),
        clients: Arc::new(Mutex::new(HashMap::new())),
        run_admission: Arc::new(Mutex::new(())),
        shutdown: None,
        control_token: None,
        daemon_mode: false,
        stopping: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        connector: crate::connector::ConnectorManager::from_env(false),
    };
    let h = OAuthHarness::with_state(state).await;
    let (s1, _, c1) = h
        .request(
            &format!("/api/sessions/{id}/clients"),
            "",
            Some(serde_json::json!({})),
            "",
        )
        .await;
    let (s2, _, c2) = h
        .request(
            &format!("/api/sessions/{id}/clients"),
            "",
            Some(serde_json::json!({})),
            "",
        )
        .await;
    assert_eq!(s1, 200, "{c1}");
    assert_eq!(s2, 200, "{c2}");
    let c1: serde_json::Value = serde_json::from_str(&c1).unwrap();
    let c2: serde_json::Value = serde_json::from_str(&c2).unwrap();
    let id1 = c1["client_id"].as_str().unwrap();
    let id2 = c2["client_id"].as_str().unwrap();
    assert_ne!(id1, id2);
    let (count_status, _, count_body) = h
        .request(&format!("/api/sessions/{id}/clients"), "", None, "")
        .await;
    assert_eq!(count_status, 200, "{count_body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&count_body).unwrap()["clients"],
        2
    );

    let (wrong_session_status, _, _) = h
        .request(
            &format!("/api/sessions/ses_other/clients/{id1}"),
            "",
            Some(serde_json::json!({})),
            "",
        )
        .await;
    assert_eq!(wrong_session_status, 400);
    let (wrong_client_status, _, _) = h
        .request(
            &format!("/api/sessions/{id}/clients/not-a-client"),
            "",
            Some(serde_json::json!({})),
            "",
        )
        .await;
    assert_eq!(wrong_client_status, 400);
    let (wrong_disconnect_status, wrong_disconnect) = h
        .delete(&format!("/api/sessions/ses_other/clients/{id1}/leave"))
        .await;
    assert_eq!(wrong_disconnect_status, 400, "{wrong_disconnect}");
    assert!(wrong_disconnect.contains("session not found"));

    let (status, _, heartbeat) = h
        .request(
            &format!("/api/sessions/{id}/clients/{id1}"),
            "",
            Some(serde_json::json!({})),
            "",
        )
        .await;
    assert_eq!(status, 200, "{heartbeat}");
    let (status, remaining) = h
        .delete(&format!("/api/sessions/{id}/clients/{id1}/leave"))
        .await;
    assert_eq!(status, 200, "{remaining}");
    let remaining: serde_json::Value = serde_json::from_str(&remaining).unwrap();
    assert_eq!(remaining["disconnected"], true);
    assert_eq!(remaining["remaining_clients"], 1);
    assert_eq!(remaining["last_client"], false);
    let (count_status, _, count_body) = h
        .request(&format!("/api/sessions/{id}/clients"), "", None, "")
        .await;
    assert_eq!(count_status, 200, "{count_body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&count_body).unwrap()["clients"],
        1
    );

    let (status, remaining) = h
        .delete(&format!("/api/sessions/{id}/clients/{id2}/leave"))
        .await;
    assert_eq!(status, 200, "{remaining}");
    let remaining: serde_json::Value = serde_json::from_str(&remaining).unwrap();
    assert_eq!(remaining["disconnected"], true);
    assert_eq!(remaining["remaining_clients"], 0);
    assert_eq!(remaining["last_client"], true);
    let (count_status, _, count_body) = h
        .request(&format!("/api/sessions/{id}/clients"), "", None, "")
        .await;
    assert_eq!(count_status, 200, "{count_body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&count_body).unwrap()["clients"],
        0
    );

    let (status, repeat) = h
        .delete(&format!("/api/sessions/{id}/clients/{id2}/leave"))
        .await;
    assert_eq!(status, 200, "{repeat}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&repeat).unwrap()["disconnected"],
        false
    );

    let (expired_status, _, expired_body) = h
        .request(
            &format!("/api/sessions/{id}/clients"),
            "",
            Some(serde_json::json!({})),
            "",
        )
        .await;
    assert_eq!(expired_status, 200, "{expired_body}");
    let expired: serde_json::Value = serde_json::from_str(&expired_body).unwrap();
    let expired_client = expired["client_id"].as_str().unwrap().to_owned();
    h.state
        .clients
        .lock()
        .unwrap()
        .get_mut(&expired_client)
        .unwrap()
        .expires_at = std::time::Instant::now() - Duration::from_secs(1);
    let (expired_heartbeat, _, _) = h
        .request(
            &format!("/api/sessions/{id}/clients/{expired_client}"),
            "",
            Some(serde_json::json!({})),
            "",
        )
        .await;
    assert_eq!(expired_heartbeat, 400);
    let (expired_exit, _, _) = h
        .request(
            &format!("/api/sessions/{id}/clients/{expired_client}/exit"),
            "",
            Some(serde_json::json!({"decision":"stop"})),
            "",
        )
        .await;
    assert_eq!(expired_exit, 404);
    let (count_status, _, count_body) = h
        .request(&format!("/api/sessions/{id}/clients"), "", None, "")
        .await;
    assert_eq!(count_status, 200, "{count_body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&count_body).unwrap()["clients"],
        0
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn event_history_is_bounded_and_ordered() {
    let dir = tempfile::tempdir().unwrap();
    let runtime =
        test_runtime(blora_storage::SqliteStore::open(dir.path().join("state.sqlite")).unwrap());
    let id = runtime
        .create_session(CreateSession {
            title: Some("history".into()),
            workspace_path: dir.path().display().to_string(),
            mode: Mode::Code,
            parent_session_id: None,
        })
        .unwrap();
    for n in 0..5 {
        runtime
            .append_event(
                &id,
                None,
                blora_events::KnownPayload::UserInput(blora_events::UserInput {
                    text: format!("m{n}"),
                    ..blora_events::UserInput::default()
                }),
            )
            .unwrap();
    }
    let events = runtime.events_after_limit(&id, 2, 2).unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0].sequence, 3);
    assert_eq!(events[1].sequence, 4);
    assert!(runtime.events_after_limit(&id, 99, 3).unwrap().is_empty());

    let state = AppState {
        runtime: Arc::new(runtime),
        workspace: dir.path().to_path_buf(),
        cancels: Arc::new(Mutex::new(HashMap::new())),
        require_auth: false,
        passport: None,
        device_attempts: Arc::new(Mutex::new(HashMap::new())),
        passport_sessions: Arc::new(Mutex::new(HashMap::new())),
        clients: Arc::new(Mutex::new(HashMap::new())),
        run_admission: Arc::new(Mutex::new(())),
        shutdown: None,
        control_token: None,
        daemon_mode: false,
        stopping: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        connector: crate::connector::ConnectorManager::from_env(false),
    };
    let h = OAuthHarness::with_state(state).await;
    let (status, _, page) = h
        .request(
            &format!("/api/sessions/{id}/events/history?after=2&limit=2"),
            "",
            None,
            "",
        )
        .await;
    assert_eq!(status, 200, "{page}");
    let page: serde_json::Value = serde_json::from_str(&page).unwrap();
    assert_eq!(page["events"].as_array().unwrap().len(), 2);
    assert_eq!(page["events"][0]["sequence"], 3);
    assert_eq!(page["events"][1]["sequence"], 4);
    assert_eq!(page["next_after"], 4);
    assert_eq!(page["has_more"], true);
    let (status, _, page) = h
        .request(
            &format!("/api/sessions/{id}/events/history?after=999&limit=2"),
            "",
            None,
            "",
        )
        .await;
    assert_eq!(status, 200, "{page}");
    let page: serde_json::Value = serde_json::from_str(&page).unwrap();
    assert!(page["events"].as_array().unwrap().is_empty());
    assert_eq!(page["next_after"], 999);
    let after = u64::MAX;
    let (status, _, page) = h
        .request(
            &format!("/api/sessions/{id}/events/history?after={after}&limit=2"),
            "",
            None,
            "",
        )
        .await;
    assert_eq!(status, 200, "{page}");
    let page: serde_json::Value = serde_json::from_str(&page).unwrap();
    assert!(page["events"].as_array().unwrap().is_empty());
    assert_eq!(page["next_after"], after);
    assert_eq!(page["has_more"], false);

    for n in 5..210 {
        h.state
            .runtime
            .append_event(
                &id,
                None,
                blora_events::KnownPayload::UserInput(blora_events::UserInput {
                    text: format!("paged-{n}"),
                    ..blora_events::UserInput::default()
                }),
            )
            .unwrap();
    }
    let mut cursor = 0u64;
    let mut sequences = Vec::new();
    loop {
        let (status, _, body) = h
            .request(
                &format!("/api/sessions/{id}/events/history?after={cursor}&limit=100"),
                "",
                None,
                "",
            )
            .await;
        assert_eq!(status, 200, "{body}");
        let page: serde_json::Value = serde_json::from_str(&body).unwrap();
        for event in page["events"].as_array().unwrap() {
            sequences.push(event["sequence"].as_u64().unwrap());
        }
        let next_after = page["next_after"].as_u64().unwrap();
        if !page["has_more"].as_bool().unwrap() {
            break;
        }
        assert!(next_after > cursor, "history cursor did not advance");
        cursor = next_after;
    }
    assert_eq!(sequences.len(), 211);
    assert!(sequences.windows(2).all(|pair| pair[1] == pair[0] + 1));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sse_cursor_replays_history_then_continues_live_without_gaps() {
    use std::io::{BufRead, BufReader};
    let h = OAuthHarness::new(false).await;
    let (status, _, created) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"sse-cursor"})),
            "",
        )
        .await;
    assert_eq!(status, 200, "{created}");
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let id = created["id"].as_str().unwrap().to_owned();
    for number in 0..3 {
        h.state
            .runtime
            .append_event(
                &SessionId::parse(&id).unwrap(),
                None,
                blora_events::KnownPayload::UserInput(blora_events::UserInput {
                    text: format!("history-{number}"),
                    ..blora_events::UserInput::default()
                }),
            )
            .unwrap();
    }
    let start_after = 1u64;
    let (history_seen_tx, history_seen_rx) = std::sync::mpsc::channel();
    let stream_base = h.base.clone();
    let stream_id = id.clone();
    let stream = std::thread::spawn(move || {
        let response = ureq::get(&format!(
            "{stream_base}/api/sessions/{stream_id}/events?after={start_after}"
        ))
        .timeout(Duration::from_secs(10))
        .call()
        .unwrap();
        let mut reader = BufReader::new(response.into_reader());
        let mut sequences = Vec::new();
        let mut history_signalled = false;
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap() == 0 {
                break;
            }
            let Some(json) = line.strip_prefix("data: ") else {
                continue;
            };
            let event: serde_json::Value = serde_json::from_str(json.trim()).unwrap();
            let sequence = event["sequence"].as_u64().unwrap();
            if event["type"] == "snapshot"
                || event["type"] == "heartbeat"
                || event["type"] == "resync_required"
            {
                continue;
            }
            sequences.push(sequence);
            if sequence == 4 && !history_signalled {
                history_signalled = true;
                history_seen_tx.send(()).unwrap();
            }
            if sequence == 8 {
                break;
            }
        }
        sequences
    });
    history_seen_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("history replay did not reach sequence 4");
    let live_started = std::time::Instant::now();
    h.state
        .runtime
        .append_event(
            &SessionId::parse(&id).unwrap(),
            None,
            blora_events::KnownPayload::UserInput(blora_events::UserInput {
                text: "live-after-replay".to_owned(),
                ..blora_events::UserInput::default()
            }),
        )
        .unwrap();
    let store = blora_storage::SqliteStore::open(h.state.workspace.join("state.sqlite")).unwrap();
    let session_id = SessionId::parse(&id).unwrap();
    store
        .append(blora_events::NewEvent::new(
            session_id.clone(),
            blora_events::KnownPayload::UserInput(blora_events::UserInput {
                text: "missing-live-notification".to_owned(),
                ..blora_events::UserInput::default()
            }),
        ))
        .unwrap();
    h.state
        .runtime
        .append_event(
            &session_id,
            None,
            blora_events::KnownPayload::UserInput(blora_events::UserInput {
                text: "notified-after-gap".to_owned(),
                ..blora_events::UserInput::default()
            }),
        )
        .unwrap();
    store
        .append(blora_events::NewEvent::new(
            session_id,
            blora_events::KnownPayload::UserInput(blora_events::UserInput {
                text: "missing-tail-notification".to_owned(),
                ..blora_events::UserInput::default()
            }),
        ))
        .unwrap();
    let sequences = stream.join().unwrap();
    assert!(live_started.elapsed() < Duration::from_secs(5));
    assert_eq!(sequences, vec![2, 3, 4, 5, 6, 7, 8]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn sse_cursor_reset_is_explicit_when_requested_cursor_is_in_the_future() {
    use std::io::{BufRead, BufReader};
    let h = OAuthHarness::new(false).await;
    let (_, _, created) = h
        .request("/api/sessions", "", Some(serde_json::json!({})), "")
        .await;
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let id = created["id"].as_str().unwrap().to_owned();
    let stream_base = h.base.clone();
    let stream_id = id.clone();
    let snapshot = tokio::task::spawn_blocking(move || {
        let response = ureq::get(&format!(
            "{stream_base}/api/sessions/{stream_id}/events?after=999"
        ))
        .timeout(Duration::from_secs(5))
        .call()
        .unwrap();
        let mut reader = BufReader::new(response.into_reader());
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap() == 0 {
                panic!("stream ended before snapshot");
            }
            let Some(json) = line.strip_prefix("data: ") else {
                continue;
            };
            let event: serde_json::Value = serde_json::from_str(json.trim()).unwrap();
            if event["type"] == "snapshot" {
                return event;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(snapshot["payload"]["cursor_reset"], true);
    assert_eq!(snapshot["payload"]["after"], 1);
    assert_eq!(snapshot["payload"]["latest_sequence"], 1);
    assert_eq!(snapshot["payload"]["replaying"], false);
}

#[test]
fn late_message_event_does_not_roll_back_a_terminal_projection() {
    let session = SessionId::generate();
    let run_id = RunId::generate();
    let clock = blora_types::SystemClock {};
    let first = blora_events::NewEvent::new(
        session.clone(),
        blora_events::KnownPayload::SessionCreated(blora_events::SessionCreated {
            title: Some("terminal guard".into()),
            workspace_path: "/tmp".into(),
            mode: Mode::Code,
            parent_session_id: None,
        }),
    );
    let first = blora_events::EventEnvelope::from_new(first, 1, &clock).unwrap();
    let second = blora_events::NewEvent::new(
        session.clone(),
        blora_events::KnownPayload::RunCreated(blora_events::RunCreated {
            mode: Mode::Code,
            model: None,
            permission_mode: None,
        }),
    )
    .with_run(run_id.clone());
    let second = blora_events::EventEnvelope::from_new(second, 2, &clock).unwrap();
    let third = blora_events::NewEvent::new(
        session.clone(),
        blora_events::KnownPayload::RunStarted(blora_events::RunStarted { model: None }),
    )
    .with_run(run_id.clone());
    let third = blora_events::EventEnvelope::from_new(third, 3, &clock).unwrap();
    let fourth = blora_events::NewEvent::new(
        session.clone(),
        blora_events::KnownPayload::RunCompleted(blora_events::RunCompleted::default()),
    )
    .with_run(run_id.clone());
    let fourth = blora_events::EventEnvelope::from_new(fourth, 4, &clock).unwrap();
    let fifth = blora_events::NewEvent::new(
        session,
        blora_events::KnownPayload::AssistantMessageCompleted(
            blora_events::AssistantMessageCompleted {
                text: "late".into(),
                attachments: Vec::new(),
            },
        ),
    )
    .with_run(run_id);
    let fifth = blora_events::EventEnvelope::from_new(fifth, 5, &clock).unwrap();
    let events = [first, second, third, fourth, fifth];
    let projection = blora_session::rebuild(&events).unwrap();
    assert_eq!(
        projection.runs.last().unwrap().status,
        blora_types::RunStatus::Completed
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn async_run_submission_returns_accepted_and_rejects_duplicate_active_run() {
    let h = OAuthHarness::new(false).await;
    let (missing_session_status, _, _) = h
        .request(
            "/api/sessions/ses_missing/runs",
            "",
            Some(serde_json::json!({"prompt":"must not run"})),
            "",
        )
        .await;
    assert_eq!(missing_session_status, 400);
    let (invalid_id_status, _, _) = h
        .request(
            "/api/sessions/not-a-session/runs",
            "",
            Some(serde_json::json!({"prompt":"must not run"})),
            "",
        )
        .await;
    assert_eq!(invalid_id_status, 400);
    let (removed_option_status, _, _) = h
        .request(
            "/api/sessions/not-a-session/runs",
            "",
            Some(serde_json::json!({"prompt":"must not run", "mock":true})),
            "",
        )
        .await;
    assert_eq!(removed_option_status, 422);
    let (status, _, created) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"async-run"})),
            "",
        )
        .await;
    assert_eq!(status, 200, "{created}");
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let id = created["id"].as_str().unwrap();
    let (task_mock_status, _, _) = h
        .request(
            "/api/tasks",
            "",
            Some(serde_json::json!({
                "session_id": id,
                "title": "must not queue",
                "prompt": "must not run",
                "mock": true
            })),
            "",
        )
        .await;
    assert_eq!(task_mock_status, 422);
    let (permission_status, _, permission_body) = h
        .request(
            &format!("/api/sessions/{id}/runs"),
            "",
            Some(serde_json::json!({
                "prompt":"must not run",
                "auto_approve":true,
                "confirmed":false,
                "request_id":"unconfirmed-request"
            })),
            "",
        )
        .await;
    assert_eq!(permission_status, 400, "{permission_body}");
    assert!(h.state.cancels.lock().unwrap().is_empty());
    assert!(
        h.state
            .runtime
            .get_run_request(&SessionId::parse(id).unwrap(), "unconfirmed-request")
            .unwrap()
            .is_none()
    );
    let (status, _, body) = h
        .request(
            &format!("/api/sessions/{id}/runs"),
            "",
            Some(serde_json::json!({"prompt":"hello", "auto_approve":true, "confirmed":true})),
            "",
        )
        .await;
    assert_eq!(status, 202, "{body}");
    let body: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["status"], "accepted");
    let request_id = body["request_id"].as_str().unwrap();
    let (run_status_code, _, run_status_body) = h
        .request(
            &format!("/api/sessions/{id}/runs/{request_id}"),
            "",
            None,
            "",
        )
        .await;
    assert_eq!(run_status_code, 200, "{run_status_body}");
    let run_status: serde_json::Value = serde_json::from_str(&run_status_body).unwrap();
    assert!(matches!(
        run_status["status"].as_str(),
        Some("running" | "succeeded")
    ));
    assert!(
        body["request_id"]
            .as_str()
            .is_some_and(|value| !value.is_empty())
    );
    let (second_status, _, second_body) = h
        .request(
            &format!("/api/sessions/{id}/runs"),
            "",
            Some(serde_json::json!({"prompt":"again", "auto_approve":true, "confirmed":true})),
            "",
        )
        .await;
    assert_eq!(second_status, 409, "{second_body}");
    for _ in 0..100 {
        if !h.state.cancels.lock().unwrap().contains_key(id) {
            let projection = h
                .state
                .runtime
                .show_session(&SessionId::parse(id).unwrap())
                .unwrap();
            if projection
                .runs
                .last()
                .is_some_and(|run| run.status.is_terminal())
            {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let request_id = "retry-req-1";
    let request = serde_json::json!({"prompt":"idempotent", "auto_approve":true, "confirmed":true, "request_id":request_id});
    let (first_status, _, first_body) = h
        .request(
            &format!("/api/sessions/{id}/runs"),
            "",
            Some(request.clone()),
            "",
        )
        .await;
    assert_eq!(first_status, 202, "{first_body}");
    let first: serde_json::Value = serde_json::from_str(&first_body).unwrap();
    let first_run_id = first["run_id"]
        .as_str()
        .expect("run id is reserved before acceptance");
    assert!(!first_run_id.is_empty());
    let ledger = h
        .state
        .runtime
        .get_run_request(&SessionId::parse(id).unwrap(), request_id)
        .unwrap()
        .unwrap();
    assert_eq!(ledger.run_id.as_deref(), Some(first_run_id));
    for (field, value) in [
        ("worktree", json!(true)),
        ("model", json!("other-model")),
        ("permission_mode", json!("plan")),
    ] {
        let mut changed = request.clone();
        changed[field] = value;
        let (status, _, body) = h
            .request(&format!("/api/sessions/{id}/runs"), "", Some(changed), "")
            .await;
        assert_eq!(status, 409, "{field}: {body}");
    }
    let (retry_status, _, retry_body) = h
        .request(
            &format!("/api/sessions/{id}/runs"),
            "",
            Some(request.clone()),
            "",
        )
        .await;
    assert_eq!(retry_status, 202, "{retry_body}");
    let retry: serde_json::Value = serde_json::from_str(&retry_body).unwrap();
    assert_eq!(retry["request_id"], first["request_id"]);
    for _ in 0..100 {
        if !h.state.cancels.lock().unwrap().contains_key(id) {
            let projection = h
                .state
                .runtime
                .show_session(&SessionId::parse(id).unwrap())
                .unwrap();
            if projection
                .runs
                .last()
                .is_some_and(|run| run.status.is_terminal())
            {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let (replay_status, _, replay_body) = h
        .request(&format!("/api/sessions/{id}/runs"), "", Some(request), "")
        .await;
    assert_eq!(replay_status, 202, "{replay_body}");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&replay_body).unwrap()["request_id"],
        first["request_id"]
    );
    let (persisted_status_code, _, persisted_body) = h
        .request(
            &format!("/api/sessions/{id}/runs/{request_id}"),
            "",
            None,
            "",
        )
        .await;
    assert_eq!(persisted_status_code, 200, "{persisted_body}");
    let persisted: serde_json::Value = serde_json::from_str(&persisted_body).unwrap();
    assert!(matches!(
        persisted["status"].as_str(),
        Some("running" | "succeeded")
    ));
    let (mismatch_status, _, mismatch_body) = h.request(&format!("/api/sessions/{id}/runs"), "", Some(serde_json::json!({"prompt":"different", "auto_approve":true, "confirmed":true, "request_id":request_id})), "").await;
    assert_eq!(mismatch_status, 409, "{mismatch_body}");
    for _ in 0..100 {
        let (status_code, _, body) = h
            .request(
                &format!("/api/sessions/{id}/runs/{request_id}"),
                "",
                None,
                "",
            )
            .await;
        if status_code == 200 {
            let status: serde_json::Value = serde_json::from_str(&body).unwrap();
            if status["status"] == "succeeded"
                && status["run_id"]
                    .as_str()
                    .is_some_and(|run_id| run_id.starts_with("run_"))
            {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let (persisted_status_code, _, persisted_body) = h
        .request(
            &format!("/api/sessions/{id}/runs/{request_id}"),
            "",
            None,
            "",
        )
        .await;
    assert_eq!(persisted_status_code, 200, "{persisted_body}");
    let persisted: serde_json::Value = serde_json::from_str(&persisted_body).unwrap();
    assert_eq!(persisted["status"], "succeeded");
    let run_id = persisted["run_id"].as_str().unwrap();
    h.state
        .runtime
        .finish_run_request(
            &SessionId::parse(id).unwrap(),
            request_id,
            Some(run_id),
            "interrupted",
        )
        .unwrap();
    let mut daemon_state = h.state.clone();
    daemon_state.daemon_mode = true;
    daemon_state.cancels = Arc::new(Mutex::new(HashMap::new()));
    let daemon_harness = OAuthHarness::with_state(daemon_state).await;
    let (interrupted_retry, _, interrupted_body) = daemon_harness
        .request(
            &format!("/api/sessions/{id}/runs"),
            "",
            Some(serde_json::json!({
                "prompt":"idempotent",
                "auto_approve":true,
                "confirmed":true,
                "request_id":request_id
            })),
            "",
        )
        .await;
    assert_eq!(interrupted_retry, 409, "{interrupted_body}");
    assert!(interrupted_body.contains("inspect session before retrying"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn http_serves_css_and_sessions() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("README.md"), "hello").unwrap();
    let store = blora_storage::SqliteStore::open(dir.path().join("state.sqlite")).unwrap();
    let runtime = Arc::new(test_runtime(store));
    let state = AppState {
        runtime,
        workspace: dir.path().to_path_buf(),
        cancels: Arc::new(Mutex::new(HashMap::new())),
        require_auth: false,
        passport: None,
        device_attempts: Arc::new(Mutex::new(HashMap::new())),
        passport_sessions: Arc::new(Mutex::new(HashMap::new())),
        clients: Arc::new(Mutex::new(HashMap::new())),
        run_admission: Arc::new(Mutex::new(())),
        shutdown: None,
        control_token: None,
        daemon_mode: false,
        stopping: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        connector: crate::connector::ConnectorManager::from_env(false),
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app(state)).await.ok();
    });
    let (css_status, session_id, contents, listed) = tokio::task::spawn_blocking(move || {
        let css_url = format!("http://{addr}/vendor/components/button/button.css");
        let mut css_status = 0;
        for _ in 0..40 {
            match ureq::get(&css_url).call() {
                Ok(ok) => {
                    css_status = ok.status();
                    break;
                }
                Err(_) => std::thread::sleep(Duration::from_millis(25)),
            }
        }
        let created: serde_json::Value = ureq::post(&format!("http://{addr}/api/sessions"))
            .set("Content-Type", "application/json")
            .send_string(r#"{"title":"it"}"#)
            .unwrap()
            .into_json()
            .unwrap();
        let listed: serde_json::Value = ureq::get(&format!("http://{addr}/api/sessions"))
            .call()
            .unwrap()
            .into_json()
            .unwrap();
        let file: serde_json::Value =
            ureq::get(&format!("http://{addr}/api/workspace/file?path=README.md"))
                .call()
                .unwrap()
                .into_json()
                .unwrap();
        (
            css_status,
            created["id"].as_str().unwrap_or_default().to_owned(),
            file["contents"].as_str().unwrap_or_default().to_owned(),
            listed,
        )
    })
    .await
    .unwrap();
    if resolve_vendor("components/button/button.css").is_some() {
        assert_eq!(css_status, 200);
    }
    assert!(session_id.starts_with("ses_"));
    assert!(listed.as_array().is_some_and(|rows| {
        rows.iter()
            .any(|row| row["id"].as_str() == Some(session_id.as_str()))
            && rows.iter().all(|row| row.get("transcript").is_none())
    }));
    assert_eq!(contents, "hello");
    assert!(THINKING_ORBS_ENGINE.contains("resolvePreset"));
    assert!(THINKING_ORBS_HOST.contains("attachThinkingOrb"));
}

#[test]
fn blora_css_imports_are_embedded() {
    let css = resolve_vendor("blora.css").expect("embedded design stylesheet");
    for line in css.lines() {
        let Some(rest) = line.trim().strip_prefix("@import \"") else {
            continue;
        };
        let href = rest.split('"').next().unwrap_or_default();
        let href = href.trim_start_matches("./");
        assert!(
            resolve_vendor(href).is_some(),
            "missing vendor file for @import {href}"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn request_scoped_run_cancel_targets_only_the_admitted_request() {
    let h = OAuthHarness::new(false).await;
    let (status, _, created) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"cancel-scope"})),
            "",
        )
        .await;
    assert_eq!(status, 200, "{created}");
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let id = created["id"].as_str().unwrap().to_owned();
    let session_id = SessionId::parse(&id).unwrap();

    h.state
        .runtime
        .reserve_run_request(&session_id, "req-a", "hash-a")
        .unwrap();
    let active = CancelToken::new();
    h.state
        .cancels
        .lock()
        .unwrap()
        .insert(id.clone(), active.clone().into());
    let path = format!("/api/sessions/{id}/runs/req-a/cancel");
    let (status, _, body) = h.request(&path, "", Some(serde_json::json!({})), "").await;
    assert_eq!(status, 200, "{body}");
    assert!(active.is_cancelled());
    let body: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["cancelled"], true);
    assert_eq!(body["session_id"], id);
    assert_eq!(body["request_id"], "req-a");
    assert_eq!(body["run_id"], serde_json::Value::Null);

    // Repeating while the ledger is still running is idempotent.
    let (status, _, body) = h.request(&path, "", Some(serde_json::json!({})), "").await;
    assert_eq!(status, 200, "{body}");
    assert!(active.is_cancelled());

    // A terminal request must never cancel the run admitted after it.
    h.state
        .runtime
        .finish_run_request(&session_id, "req-a", Some("run-a"), "cancelled")
        .unwrap();
    let newer = CancelToken::new();
    h.state
        .cancels
        .lock()
        .unwrap()
        .insert(id.clone(), newer.clone().into());
    let (status, _, body) = h.request(&path, "", Some(serde_json::json!({})), "").await;
    assert_eq!(status, 409, "{body}");
    assert!(body.contains("run_not_active"), "{body}");
    assert!(!newer.is_cancelled(), "stale cancel hit the newer run");

    let (status, _, body) = h
        .request(
            &format!("/api/sessions/{id}/runs/req-missing/cancel"),
            "",
            Some(serde_json::json!({})),
            "",
        )
        .await;
    assert_eq!(status, 404, "{body}");
    assert!(body.contains("run_request_not_found"), "{body}");

    // Concurrent cancellation of one active request is idempotent and scoped.
    h.state
        .runtime
        .reserve_run_request(&session_id, "req-c", "hash-c")
        .unwrap();
    let concurrent = CancelToken::new();
    h.state
        .cancels
        .lock()
        .unwrap()
        .insert(id.clone(), concurrent.clone().into());
    let path = format!("/api/sessions/{id}/runs/req-c/cancel");
    let (first, second) = tokio::join!(
        h.request(&path, "", Some(serde_json::json!({})), ""),
        h.request(&path, "", Some(serde_json::json!({})), ""),
    );
    assert_eq!(first.0, 200, "{}", first.2);
    assert_eq!(second.0, 200, "{}", second.2);
    assert!(concurrent.is_cancelled());
    assert!(!newer.is_cancelled());
}

#[tokio::test]
async fn session_process_routes_enforce_ownership_before_lookup() {
    let h = OAuthHarness::new(true).await;
    let (_, owner) = h.state.runtime.create_user("process-owner").unwrap();
    let (_, other) = h.state.runtime.create_user("process-other").unwrap();
    assert_eq!(h.request("/api/processes", "", None, &owner).await.0, 403);
    let (status, _, body) = h
        .request("/api/sessions", "", Some(json!({})), &owner)
        .await;
    assert_eq!(status, 200, "{body}");
    let session: Value = serde_json::from_str(&body).unwrap();
    let base = format!(
        "/api/sessions/{}/processes",
        session["id"].as_str().unwrap()
    );
    for (suffix, params, expected) in [
        ("", None, 200),
        ("/proc_missing/output", None, 404),
        ("/proc_missing/kill", Some(json!({})), 404),
    ] {
        let path = format!("{base}{suffix}");
        assert_eq!(h.request(&path, "", params.clone(), &other).await.0, 403);
        let (status, _, body) = h.request(&path, "", params, &owner).await;
        assert_eq!(status, expected, "{body}");
        if suffix.is_empty() {
            assert_eq!(
                serde_json::from_str::<Value>(&body).unwrap(),
                json!({"processes":[]})
            );
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn request_scoped_run_cancel_requires_session_ownership() {
    let h = OAuthHarness::new(true).await;
    let (_, owner) = h.state.runtime.create_user("cancel-owner").unwrap();
    let (_, other) = h.state.runtime.create_user("cancel-other").unwrap();
    let (status, _, created) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"owned-cancel"})),
            &owner,
        )
        .await;
    assert_eq!(status, 200, "{created}");
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let id = created["id"].as_str().unwrap().to_owned();
    let session_id = SessionId::parse(&id).unwrap();
    h.state
        .runtime
        .reserve_run_request(&session_id, "owned-req", "hash")
        .unwrap();
    let token = CancelToken::new();
    h.state
        .cancels
        .lock()
        .unwrap()
        .insert(id.clone(), token.clone().into());
    let path = format!("/api/sessions/{id}/runs/owned-req/cancel");
    let (status, _, body) = h
        .request(&path, "", Some(serde_json::json!({})), &other)
        .await;
    assert_eq!(status, 403, "{body}");
    assert!(!token.is_cancelled());

    // The request key is session-scoped: another owned session cannot see it.
    let (status, _, created) = h
        .request(
            "/api/sessions",
            "",
            Some(serde_json::json!({"title":"owned-cancel-other"})),
            &owner,
        )
        .await;
    assert_eq!(status, 200, "{created}");
    let created: serde_json::Value = serde_json::from_str(&created).unwrap();
    let other_id = created["id"].as_str().unwrap();
    let (status, _, body) = h
        .request(
            &format!("/api/sessions/{other_id}/runs/owned-req/cancel"),
            "",
            Some(serde_json::json!({})),
            &owner,
        )
        .await;
    assert_eq!(status, 404, "{body}");
    assert!(!token.is_cancelled());

    let (status, _, body) = h
        .request(&path, "", Some(serde_json::json!({})), &owner)
        .await;
    assert_eq!(status, 200, "{body}");
    assert!(token.is_cancelled());
}

#[tokio::test]
async fn health_advertises_request_scoped_run_cancel() {
    let h = OAuthHarness::new(false).await;
    let (status, _, body) = h.request("/health", "", None, "").await;
    assert_eq!(status, 200, "{body}");
    let body: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert!(
        body["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item == "runs.cancel_by_request")
    );
}

#[tokio::test]
async fn submit_run_resumes_a_paused_run_under_the_same_id() {
    use blora_model::{Completion, ToolCall};

    fn text(value: &str) -> Completion {
        Completion {
            text: value.to_owned(),
            finish_reason: "stop".to_owned(),
            ..Completion::default()
        }
    }
    fn tool() -> Completion {
        Completion {
            tool_calls: vec![ToolCall {
                id: "recap-work".to_owned(),
                name: "list_dir".to_owned(),
                arguments: r#"{"path":"."}"#.to_owned(),
            }],
            finish_reason: "tool_calls".to_owned(),
            ..Completion::default()
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let provider = Arc::new(blora_model_test::ScriptedProvider::new());
    let mut config = blora_runtime::RuntimeConfig::legacy();
    config.provider = blora_runtime::ProviderSource::Explicit(provider.clone());
    let runtime = Arc::new(blora_runtime::Runtime::with_config(
        blora_storage::SqliteStore::open(dir.path().join("state.sqlite")).unwrap(),
        config,
    ));
    let state = AppState {
        runtime: runtime.clone(),
        workspace: dir.path().to_path_buf(),
        cancels: Arc::new(Mutex::new(HashMap::new())),
        require_auth: false,
        passport: None,
        device_attempts: Arc::new(Mutex::new(HashMap::new())),
        passport_sessions: Arc::new(Mutex::new(HashMap::new())),
        clients: Arc::new(Mutex::new(HashMap::new())),
        run_admission: Arc::new(Mutex::new(())),
        shutdown: None,
        control_token: None,
        daemon_mode: false,
        stopping: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        connector: crate::connector::ConnectorManager::from_env(false),
    };
    let session = runtime
        .create_session(blora_storage::CreateSession {
            title: Some("resume".to_owned()),
            workspace_path: dir.path().to_str().unwrap().to_owned(),
            mode: blora_types::Mode::Code,
            parent_session_id: None,
        })
        .unwrap();
    let options = blora_runtime::RunOptions {
        auto_approve: true,
        recap: Some(true),
        ..blora_runtime::RunOptions::default()
    };
    provider.push(tool());
    provider.push(text("paused for input"));
    provider.push(text(
        r#"{"status":"paused","summary":"需要你提供 key","needed_from_user":"提供 key"}"#,
    ));
    let paused_run = runtime
        .run(&session, "use the API", &CancelToken::new(), &options)
        .unwrap();
    assert_eq!(
        runtime
            .show_session(&session)
            .unwrap()
            .runs
            .last()
            .unwrap()
            .status,
        blora_types::RunStatus::Paused
    );

    provider.push(text("finished after resume"));
    provider.push(text(r#"{"status":"completed","summary":"任务完成"}"#));
    let (status, Json(accepted)) = super::session_runs::submit_run(
        state,
        session.clone(),
        "here is the key".to_owned(),
        Some("resume-request".to_owned()),
        options,
        Some("test"),
    )
    .unwrap_or_else(|error| panic!("{}", error.0));
    assert_eq!(status, StatusCode::ACCEPTED);
    assert_eq!(accepted.run_id.as_deref(), Some(paused_run.as_str()));

    let mut completed = false;
    for _ in 0..200 {
        let projection = runtime.show_session(&session).unwrap();
        if projection
            .runs
            .last()
            .is_some_and(|run| run.status == blora_types::RunStatus::Completed)
        {
            completed = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert!(completed, "the resumed run must complete");
    let projection = runtime.show_session(&session).unwrap();
    assert_eq!(projection.runs.last().unwrap().id, paused_run);
    assert_eq!(projection.recap.unwrap().status, "completed");
}
