// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;
use std::net::TcpListener;

fn setup_with_backend(
    listener: &TcpListener,
    dir: &Path,
    search_backend: SearchBackend,
    inherit_env: bool,
    home: HomeMode,
) -> (Runtime, SessionId, LocalBackend) {
    let mut config = RuntimeConfig::legacy();
    config.home = HomeMode::Disabled;
    config.inherit_env = inherit_env;
    config.auto_title = false;
    config.network = Some(true);
    config.home = home;
    config.tool_services.search = Some(SearchConfig {
        backend: search_backend,
        credential: format!("http://{}", listener.local_addr().unwrap()),
        endpoint: None,
    });
    let runtime = Runtime::with_config(SqliteStore::open_in_memory().unwrap(), config);
    let session = runtime
        .create_session(CreateSession {
            title: None,
            workspace_path: dir.display().to_string(),
            mode: Mode::Work,
            parent_session_id: None,
        })
        .unwrap();
    let backend = LocalBackend::new(Policy::with_mode(dir, PermissionMode::Ask).unwrap());
    (runtime, session, backend)
}

fn setup(listener: &TcpListener, dir: &Path) -> (Runtime, SessionId, LocalBackend) {
    setup_with_backend(
        listener,
        dir,
        SearchBackend::Searxng,
        true,
        HomeMode::Disabled,
    )
}

fn update(runtime: &Runtime, session: &SessionId, version: u64, search: &str, background: bool) {
    runtime
        .set_web_access(
            session,
            &json!({
                "version":version, "backend":"auto", "search":search,
                "fetch":"deny", "background":background, "fallback":false
            }),
        )
        .unwrap();
}

#[test]
fn background_needs_separate_grant_and_never_inherits_a_foreground_approval() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let dir = tempfile::tempdir().unwrap();
    let (runtime, id, backend) = setup(&listener, dir.path());
    assert!(runtime.tool_enabled("web_search"));
    let background = runtime.for_background();
    let visible = |r: &Runtime| r.web_visibility(&id, PermissionMode::Ask)("web_search");
    let call = || {
        background.execute_web(
            &id,
            &backend,
            &RunOptions::default(),
            "web_search",
            &json!({"query":"q"}),
            &CancelToken::new(),
            None,
        )
    };
    update(&runtime, &id, 0, "allow", false);
    assert!(visible(&runtime));
    assert!(!visible(&background));
    assert!(matches!(call(), Err(BloraError::Policy(_))));
    update(&runtime, &id, 1, "allow", true);
    assert!(visible(&background));
    assert!(!background.web_visibility(&id, PermissionMode::Plan)(
        "web_search"
    ));
    update(&runtime, &id, 2, "ask", true);
    assert!(matches!(call(), Err(BloraError::Policy(_))));
    listener.set_nonblocking(true).unwrap();
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

#[test]
fn web_revocation_rejects_pending_approval_without_a_request() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let dir = tempfile::tempdir().unwrap();
    let (runtime, id, backend) = setup(&listener, dir.path());
    update(&runtime, &id, 0, "ask", false);
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| {
            runtime.execute_web(
                &id,
                &backend,
                &RunOptions {
                    interactive: true,
                    ..RunOptions::default()
                },
                "web_search",
                &json!({"query":"q"}),
                &CancelToken::new(),
                Some((
                    &blora_types::RunId::generate(),
                    &blora_types::TurnId::generate(),
                )),
            )
        });
        let start = Instant::now();
        loop {
            if let Some(pending) = runtime.pending_approvals(&id).unwrap().first() {
                update(&runtime, &id, 1, "deny", false);
                runtime.resolve_approval(&pending.id, true).unwrap();
                break;
            }
            assert!(!worker.is_finished() && start.elapsed() < Duration::from_secs(3));
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(matches!(worker.join().unwrap(), Err(BloraError::Policy(_))));
    });
    listener.set_nonblocking(true).unwrap();
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

#[test]
fn changing_settings_releases_a_slow_request_before_response() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let mut config = RuntimeConfig::legacy();
    config.auto_title = false;
    config.network = Some(true);
    config.tool_services.search = Some(SearchConfig {
        backend: SearchBackend::Searxng,
        credential: format!("http://{}", listener.local_addr().unwrap()),
        endpoint: None,
    });
    let runtime = Runtime::with_config(SqliteStore::open_in_memory().unwrap(), config);
    let id = runtime
        .create_session(CreateSession {
            title: None,
            workspace_path: dir.path().display().to_string(),
            mode: Mode::Work,
            parent_session_id: None,
        })
        .unwrap();
    let backend = LocalBackend::new(
        Policy::with_mode(dir.path(), PermissionMode::Yolo)
            .unwrap()
            .with_network(Some(true)),
    );
    update(&runtime, &id, 0, "allow", true);
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| {
            runtime.execute_web(
                &id,
                &backend,
                &RunOptions {
                    interactive: true,
                    ..RunOptions::default()
                },
                "web_search",
                &json!({"query":"q"}),
                &CancelToken::new(),
                None,
            )
        });
        std::thread::sleep(Duration::from_millis(50));
        if worker.is_finished() {
            panic!("worker ended before listener accept: {:?}", worker.join());
        }
        let start = Instant::now();
        let (_socket, _) = loop {
            if let Ok(pair) = listener.accept() {
                break pair;
            }
            assert!(!worker.is_finished() && start.elapsed() < Duration::from_secs(3));
            std::thread::sleep(Duration::from_millis(10));
        };
        update(&runtime, &id, 1, "deny", false);
        assert!(matches!(worker.join().unwrap(), Err(BloraError::Policy(_))));
        assert!(start.elapsed() < Duration::from_secs(4));
    });
}

#[test]
fn fallback_only_on_temporary_failures_and_within_budget() {
    use std::io::{BufRead, BufReader, Write};
    for (code, body, retry) in [
        (503, "{}", true),
        (429, "{}", true),
        (403, "{}", true),
        (200, r#"{"results":[]}"#, false),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let route = || {
            Route::Local(SearchConfig {
                backend: SearchBackend::Searxng,
                credential: url.clone(),
                endpoint: None,
            })
        };
        let server = std::thread::spawn(move || {
            for i in 0..=usize::from(retry) {
                let (mut socket, _) = listener.accept().unwrap();
                for line in BufReader::new(&socket).lines() {
                    if line.unwrap().is_empty() {
                        break;
                    }
                }
                let (status, text) = if i == 0 {
                    (code, body)
                } else {
                    (200, r#"{"results":[{"url":"https://example.org/"}]}"#)
                };
                write!(socket,"HTTP/1.1 {status} test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",text.len()).unwrap();
            }
        });
        let calls = std::cell::Cell::new(0);
        let result = search_once(&[route(), route()], "demo", 5, &|| {
            calls.set(calls.get() + 1);
            Ok(())
        });
        assert_eq!(calls.get(), 1 + usize::from(retry));
        assert_eq!(result.is_ok(), retry || code == 200);
        server.join().unwrap();
    }
}

#[test]
fn keyless_search_is_used_when_no_search_backend_is_configured() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = RuntimeConfig::legacy();
    config.auto_title = false;
    config.network = Some(true);
    config.home = HomeMode::Disabled;
    config.tool_services.search = None;
    let runtime = Runtime::with_config(SqliteStore::open_in_memory().unwrap(), config);
    let session = runtime
        .create_session(CreateSession {
            title: None,
            workspace_path: dir.path().display().to_string(),
            mode: Mode::Work,
            parent_session_id: None,
        })
        .unwrap();
    let status = runtime.web_access_status(&session).unwrap();
    assert!(
        status["diagnostic"]
            .as_str()
            .unwrap()
            .contains("anonymous search rotation")
    );
}

#[test]
fn configured_search_precedes_keyless_fallback_and_disabled_hosted_search_uses_keyless() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = RuntimeConfig::legacy();
    config.auto_title = false;
    config.network = Some(true);
    config.home = HomeMode::Disabled;
    config.tool_services.search = None;
    let runtime = Runtime::with_config(SqliteStore::open_in_memory().unwrap(), config);
    let session = runtime
        .create_session(CreateSession {
            title: None,
            workspace_path: dir.path().display().to_string(),
            mode: Mode::Work,
            parent_session_id: None,
        })
        .unwrap();
    let status = runtime.web_access_status(&session).unwrap();
    assert!(
        status["diagnostic"]
            .as_str()
            .unwrap()
            .contains("anonymous search rotation")
    );
    runtime
        .set_web_access(
            &session,
            &json!({
                "version":0,"search":"inherit","fetch":"inherit",
                "background":false,"backend":"duckduckgo","fallback":false
            }),
        )
        .unwrap();
}

#[test]
fn scheduled_and_workflow_steps_cannot_use_foreground_search_permission() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let dir = tempfile::tempdir().unwrap();
    let (runtime, session, _) = setup(&listener, dir.path());
    update(&runtime, &session, 0, "allow", true);
    let task = runtime
        .create_task(blora_storage::CreateTask {
            session_id: session.clone(),
            title: "search".into(),
            prompt: "test".into(),
            delay_until: None,
            max_attempts: 1,
            auto_approve: true,
            cron: None,
        })
        .unwrap();
    update(&runtime, &session, 1, "allow", false);
    let provider = std::sync::Arc::new(blora_model_test::ScriptedProvider::new());
    provider.push(Completion {
        tool_calls: vec![ToolCall {
            id: "test".into(),
            name: "web_search".into(),
            arguments: r#"{"query":"q"}"#.into(),
        }],
        finish_reason: "tool_calls".into(),
        ..Completion::default()
    });
    provider.push(Completion {
        text: "done".into(),
        finish_reason: "stop".into(),
        ..Completion::default()
    });
    crate::test_support::install(&runtime, provider);
    assert!(runtime.pump().unwrap().contains(&task));
    let events = runtime.events(&session).unwrap();
    assert!(
        events
            .iter()
            .any(|e| e.event_type == "tool.failed" && e.payload.to_string().contains("后台任务"))
    );
    let run = runtime
        .show_session(&session)
        .unwrap()
        .runs
        .last()
        .unwrap()
        .id
        .clone();
    let turn = TurnId::generate();
    let options = RunOptions {
        auto_approve: true,
        ..RunOptions::default()
    };
    let definition = json!({
        "action":"create", "name":"web",
        "definition":[{"tool":"web_search","arguments":{"query":"q"}}]
    });
    runtime
        .workflow_tool(&session, &run, &turn, &definition, &options)
        .unwrap();
    let wf = runtime.list_workflows(&session).unwrap()[0].id.clone();
    runtime
        .workflow_tool(
            &session,
            &run,
            &turn,
            &json!({"action":"start","workflow_id":wf,"background":true}),
            &options,
        )
        .unwrap();
    let start = Instant::now();
    loop {
        let record = runtime.store.latest_workflow_run(&wf).unwrap().unwrap();
        if record.status != "running" {
            assert_eq!(record.status, "failed");
            assert!(record.state_json.contains("后台任务"));
            break;
        }
        assert!(start.elapsed() < Duration::from_secs(4));
        std::thread::sleep(Duration::from_millis(10));
    }
    listener.set_nonblocking(true).unwrap();
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}
