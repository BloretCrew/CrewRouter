// SPDX-License-Identifier: GPL-3.0-or-later
#![cfg(unix)]

use std::path::PathBuf;
use std::process::{Child, Command, Output};
use std::time::{Duration, Instant};

struct DaemonHome {
    binary: PathBuf,
    home: PathBuf,
}

impl DaemonHome {
    fn command(&self, args: &[&str]) -> Output {
        Command::new(&self.binary)
            .arg("--home")
            .arg(&self.home)
            .args(args)
            .output()
            .expect("run CLI command")
    }
}

impl Drop for DaemonHome {
    fn drop(&mut self) {
        let _ = self.command(&["daemon", "stop", "--stop-running"]);
    }
}

#[test]
fn concurrent_interactive_cold_starts_share_one_daemon() {
    let temp = tempfile::tempdir().unwrap();
    let daemon = DaemonHome {
        binary: PathBuf::from(env!("CARGO_BIN_EXE_blora")),
        home: temp.path().join("home"),
    };
    let start = |args: &[&str]| {
        Command::new(&daemon.binary)
            .arg("--home")
            .arg(&daemon.home)
            .arg("--workspace")
            .arg(temp.path())
            .args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap()
    };
    let first = start(&[]);
    let second = start(&["daemon", "attach"]);
    let outputs = [
        first.wait_with_output().unwrap(),
        second.wait_with_output().unwrap(),
    ];
    assert_eq!(
        outputs
            .iter()
            .filter(
                |output| String::from_utf8_lossy(&output.stdout).contains("started in background")
            )
            .count(),
        1
    );
    for output in outputs {
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(!stderr.contains("background daemon exited"), "{stderr}");
    }
    let discovery: serde_json::Value =
        serde_json::from_slice(&std::fs::read(daemon.home.join("daemon.json")).unwrap()).unwrap();
    let endpoint = discovery["endpoint"].as_str().unwrap();
    let health: serde_json::Value = ureq::get(&format!("http://{endpoint}/health"))
        .call()
        .unwrap()
        .into_json()
        .unwrap();
    assert_eq!(discovery["instance_id"], health["instance_id"]);
    let status = daemon.command(&["daemon", "status", "--json"]);
    assert!(
        status.status.success(),
        "{}",
        String::from_utf8_lossy(&status.stderr)
    );
    let status: serde_json::Value = serde_json::from_slice(&status.stdout).unwrap();
    assert_eq!(status["pid"], discovery["pid"]);
    assert_eq!(status["endpoint"], discovery["endpoint"]);
    assert!(daemon.home.join("state.sqlite").is_file());
    assert!(daemon.command(&["daemon", "stop"]).status.success());
    assert!(daemon.command(&["session", "list"]).status.success());
}

#[test]
fn daemon_startup_recovers_crash_left_request_and_survives_process_sigkill_restart() {
    use blora_runtime::Runtime;
    use blora_storage::{AgentRecord, CreateSession, SqliteStore};
    use blora_types::Mode;

    let temp = tempfile::tempdir().expect("temporary root");
    let home = temp.path().join("home");
    let workspace = temp.path().join("workspace");
    std::fs::create_dir(&workspace).expect("create workspace");
    let daemon = DaemonHome {
        binary: PathBuf::from(env!("CARGO_BIN_EXE_blora")),
        home: home.clone(),
    };
    let (session_id, agent_id) = {
        let store = std::sync::Arc::new(SqliteStore::open(home.join("state.sqlite")).unwrap());
        let runtime = Runtime::from_store(store.clone(), blora_runtime::RuntimeConfig::legacy());
        let session = runtime
            .create_session(CreateSession {
                title: Some("daemon-crash-recovery".to_owned()),
                workspace_path: workspace.display().to_string(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        runtime
            .reserve_run_request(&session, "req_crash_recovery", "prompt-hash")
            .unwrap();
        let child = runtime
            .create_session(CreateSession {
                title: Some("orphaned subagent".to_owned()),
                workspace_path: workspace.display().to_string(),
                mode: Mode::Code,
                parent_session_id: Some(session.clone()),
            })
            .unwrap();
        let agent = blora_types::AgentId::generate();
        let now = chrono::Utc::now();
        store
            .insert_agent(&AgentRecord {
                id: agent.clone(),
                parent_session_id: session.clone(),
                child_session_id: child,
                role: "worker".into(),
                depth: 1,
                status: "running".into(),
                budget_turns: 1,
                workspace_read_only: false,
                summary: None,
                summary_delivered: false,
                owner_pid: Some(0),
                cancel_requested: false,
                created_at: now,
                updated_at: now,
            })
            .unwrap();
        (session.to_string(), agent.to_string())
    };

    let start_daemon = || {
        let output = Command::new(&daemon.binary)
            .arg("--home")
            .arg(&home)
            .arg("--workspace")
            .arg(&workspace)
            .args(["daemon", "start", "--background", "--bind", "127.0.0.1:0"])
            .output()
            .expect("start background daemon");
        assert!(
            output.status.success(),
            "background daemon start failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    let wait_for_discovery = || {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let path = home.join("daemon.json");
            if path.is_file() {
                let record: serde_json::Value =
                    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
                let endpoint = record["endpoint"].as_str().unwrap();
                let token = std::fs::read_to_string(home.join("daemon.control")).unwrap();
                let pid = record["pid"].as_u64().unwrap() as u32;
                return (endpoint.to_owned(), token, pid);
            }
            assert!(
                Instant::now() < deadline,
                "daemon did not publish discovery"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    };

    start_daemon();
    let (endpoint, token, daemon_pid) = wait_for_discovery();
    let session: serde_json::Value =
        ureq::get(&format!("http://{endpoint}/api/sessions/{session_id}"))
            .set("Authorization", &format!("Bearer {token}"))
            .call()
            .unwrap()
            .into_json()
            .unwrap();
    assert_eq!(session["run_status"], "interrupted");
    assert_eq!(session["interrupted_request_id"], "req_crash_recovery");
    let agents: serde_json::Value = ureq::get(&format!(
        "http://{endpoint}/api/sessions/{session_id}/agents"
    ))
    .set("Authorization", &format!("Bearer {token}"))
    .call()
    .unwrap()
    .into_json()
    .unwrap();
    assert_eq!(agents["agents"][0]["agent_id"], agent_id);
    assert_eq!(agents["agents"][0]["status"], "interrupted");
    assert!(
        agents["agents"][0]["summary"]
            .as_str()
            .unwrap()
            .starts_with("interrupted")
    );
    let killed = Command::new("kill")
        .args(["-9", &daemon_pid.to_string()])
        .status()
        .expect("send SIGKILL to this test's daemon PID");
    assert!(killed.success(), "SIGKILL daemon PID {daemon_pid} failed");

    let lock_path = home.join("daemon.lock");
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match fs4::FileExt::try_lock_shared(
            &std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&lock_path)
                .unwrap(),
        ) {
            Ok(()) => break,
            Err(fs4::TryLockError::WouldBlock) => {}
            Err(fs4::TryLockError::Error(error)) => panic!("probe released daemon lock: {error}"),
        }
        assert!(
            Instant::now() < deadline,
            "crashed daemon did not release home lock"
        );
        std::thread::sleep(Duration::from_millis(20));
    }

    start_daemon();
    let (endpoint, token, _restarted_pid) = wait_for_discovery();
    let status: serde_json::Value = ureq::get(&format!(
        "http://{endpoint}/api/sessions/{session_id}/runs/req_crash_recovery"
    ))
    .set("Authorization", &format!("Bearer {token}"))
    .call()
    .unwrap()
    .into_json()
    .unwrap();
    assert_eq!(status["status"], "interrupted");
    let snapshot: serde_json::Value =
        ureq::get(&format!("http://{endpoint}/api/sessions/{session_id}"))
            .set("Authorization", &format!("Bearer {token}"))
            .call()
            .unwrap()
            .into_json()
            .unwrap();
    assert_eq!(snapshot["interrupted_request_id"], "req_crash_recovery");
    assert_eq!(
        snapshot["transcript"].as_array().unwrap().len(),
        session["transcript"].as_array().unwrap().len()
    );
    let stopped = daemon.command(&["daemon", "stop"]);
    assert!(
        stopped.status.success(),
        "restarted daemon stop failed: {}",
        String::from_utf8_lossy(&stopped.stderr)
    );
    let deadline = Instant::now() + Duration::from_secs(10);
    while home.join("daemon.json").exists() {
        assert!(Instant::now() < deadline, "restarted daemon did not stop");
        std::thread::sleep(Duration::from_millis(20));
    }
}

struct SupervisorChild(Child);

impl Drop for SupervisorChild {
    fn drop(&mut self) {
        if self.0.try_wait().ok().flatten().is_none() {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

#[test]
fn supervisor_restarts_crashed_daemon_and_stops_after_controlled_stop() {
    let temp = tempfile::tempdir().expect("temporary root");
    let home = temp.path().join("home");
    let workspace = temp.path().join("workspace");
    std::fs::create_dir(&workspace).expect("create workspace");
    let daemon = DaemonHome {
        binary: PathBuf::from(env!("CARGO_BIN_EXE_blora")),
        home: home.clone(),
    };
    let supervisor = Command::new(&daemon.binary)
        .arg("--home")
        .arg(&home)
        .arg("--workspace")
        .arg(&workspace)
        .args([
            "daemon",
            "supervise",
            "--bind",
            "127.0.0.1:0",
            "--max-restarts",
            "1",
        ])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn daemon supervisor");
    let mut supervisor = SupervisorChild(supervisor);

    let read_discovery = || -> Option<(u32, String)> {
        let value: serde_json::Value =
            serde_json::from_slice(&std::fs::read(home.join("daemon.json")).ok()?).ok()?;
        Some((
            value["pid"].as_u64()? as u32,
            value["endpoint"].as_str()?.to_owned(),
        ))
    };
    let deadline = Instant::now() + Duration::from_secs(15);
    let first = loop {
        if let Some((pid, endpoint)) = read_discovery() {
            if ureq::get(&format!("http://{endpoint}/health"))
                .call()
                .is_ok()
            {
                break pid;
            }
        }
        assert!(
            Instant::now() < deadline,
            "supervisor did not start its first daemon"
        );
        std::thread::sleep(Duration::from_millis(25));
    };
    assert_ne!(first, supervisor.0.id());
    let killed = Command::new("kill")
        .args(["-9", &first.to_string()])
        .status()
        .expect("kill supervised daemon child");
    assert!(killed.success());

    let deadline = Instant::now() + Duration::from_secs(20);
    let second = loop {
        if let Some((pid, endpoint)) = read_discovery()
            && pid != first
            && ureq::get(&format!("http://{endpoint}/health"))
                .call()
                .is_ok()
        {
            break (pid, endpoint);
        }
        assert!(
            supervisor.0.try_wait().unwrap().is_none(),
            "supervisor exited before restarting daemon"
        );
        assert!(
            Instant::now() < deadline,
            "supervisor did not restart daemon after SIGKILL"
        );
        std::thread::sleep(Duration::from_millis(25));
    };
    assert_ne!(second.0, first);
    let stopped = daemon.command(&["daemon", "stop"]);
    assert!(
        stopped.status.success(),
        "controlled daemon stop failed: {}",
        String::from_utf8_lossy(&stopped.stderr)
    );
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if let Some(status) = supervisor.0.try_wait().unwrap() {
            assert!(
                status.success(),
                "supervisor should exit after controlled stop: {status}"
            );
            break;
        }
        assert!(
            Instant::now() < deadline,
            "supervisor did not exit after controlled stop"
        );
        std::thread::sleep(Duration::from_millis(25));
    }
    assert!(!home.join("daemon.json").exists());
}

#[test]
fn supervisor_stops_after_configured_restart_limit() {
    let temp = tempfile::tempdir().expect("temporary root");
    let home = temp.path().join("home");
    let workspace = temp.path().join("workspace");
    std::fs::create_dir(&workspace).expect("create workspace");
    let daemon = DaemonHome {
        binary: PathBuf::from(env!("CARGO_BIN_EXE_blora")),
        home: home.clone(),
    };
    let supervisor = Command::new(&daemon.binary)
        .arg("--home")
        .arg(&home)
        .arg("--workspace")
        .arg(&workspace)
        .args([
            "daemon",
            "supervise",
            "--bind",
            "127.0.0.1:0",
            "--max-restarts",
            "1",
        ])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn daemon supervisor");
    let mut supervisor = SupervisorChild(supervisor);
    let mut wait_pid = || {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let record = std::fs::read(home.join("daemon.json"))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok());
            if let Some(record) = record
                && let (Some(pid), Some(endpoint)) =
                    (record["pid"].as_u64(), record["endpoint"].as_str())
                && ureq::get(&format!("http://{endpoint}/health"))
                    .call()
                    .is_ok()
            {
                return pid as u32;
            }
            assert!(
                Instant::now() < deadline,
                "supervisor did not publish daemon discovery"
            );
            assert!(
                supervisor.0.try_wait().unwrap().is_none(),
                "supervisor exited before daemon start"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let first = wait_pid();
    assert!(
        Command::new("kill")
            .args(["-9", &first.to_string()])
            .status()
            .unwrap()
            .success()
    );
    let second_deadline = Instant::now() + Duration::from_secs(15);
    let second = loop {
        if let Some(record) = std::fs::read(home.join("daemon.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
            && let (Some(pid), Some(endpoint)) = (
                record["pid"].as_u64().map(|pid| pid as u32),
                record["endpoint"].as_str(),
            )
            && pid != first
            && ureq::get(&format!("http://{endpoint}/health"))
                .call()
                .is_ok()
        {
            break pid;
        }
        assert!(
            Instant::now() < second_deadline,
            "supervisor did not perform its one allowed restart"
        );
        assert!(
            supervisor.0.try_wait().unwrap().is_none(),
            "supervisor exited before its allowed restart"
        );
        std::thread::sleep(Duration::from_millis(20));
    };
    assert!(
        Command::new("kill")
            .args(["-9", &second.to_string()])
            .status()
            .unwrap()
            .success()
    );
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if let Some(status) = supervisor.0.try_wait().unwrap() {
            assert!(
                !status.success(),
                "supervisor must report exhausted restart budget"
            );
            break;
        }
        assert!(
            Instant::now() < deadline,
            "supervisor ignored restart limit"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(!home.join("daemon.json").exists());
    assert!(!home.join("daemon.control").exists());
}

#[test]
fn background_start_status_stop_releases_home_for_cli_runtime() {
    let temp = tempfile::tempdir().expect("temporary root");
    let home = temp.path().join("home");
    let workspace = temp.path().join("workspace");
    std::fs::create_dir(&workspace).expect("create workspace");
    let daemon = DaemonHome {
        binary: PathBuf::from(env!("CARGO_BIN_EXE_blora")),
        home,
    };

    let mut starter = Command::new(&daemon.binary)
        .arg("--home")
        .arg(&daemon.home)
        .arg("--workspace")
        .arg(&workspace)
        .args(["daemon", "start", "--background", "--bind", "127.0.0.1:0"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("spawn background daemon starter");
    let discovery = daemon.home.join("daemon.json");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if discovery.is_file() {
            break;
        }
        if let Some(status) = starter.try_wait().expect("check starter process") {
            panic!("starter exited before discovery was published: {status}");
        }
        assert!(
            Instant::now() < deadline,
            "daemon did not publish discovery"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
    starter.kill().expect("SIGKILL starter after daemon spawn");
    let starter_status = starter.wait().expect("reap killed starter");
    assert!(!starter_status.success(), "starter should have been killed");

    let status_deadline = Instant::now() + Duration::from_secs(5);
    let status = loop {
        let status = daemon.command(&["daemon", "status"]);
        if status.status.success() {
            break status;
        }
        assert!(
            Instant::now() < status_deadline,
            "daemon did not survive starter death: {}",
            String::from_utf8_lossy(&status.stderr)
        );
        std::thread::sleep(Duration::from_millis(25));
    };
    assert!(
        status.status.success(),
        "daemon status failed: {}",
        String::from_utf8_lossy(&status.stderr)
    );
    assert!(String::from_utf8_lossy(&status.stdout).contains("daemon is ready"));

    let stopped = daemon.command(&["daemon", "stop"]);
    assert!(
        stopped.status.success(),
        "daemon stop failed: {}",
        String::from_utf8_lossy(&stopped.stderr)
    );
    assert!(
        !daemon.home.join("daemon.json").exists(),
        "graceful stop must remove daemon discovery"
    );

    let list = daemon.command(&["session", "list"]);
    assert!(
        list.status.success(),
        "a regular CLI Runtime must acquire the released home: {}",
        String::from_utf8_lossy(&list.stderr)
    );
}

#[test]
fn live_client_follows_daemon_restart_to_a_new_endpoint() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let daemon = DaemonHome {
        binary: PathBuf::from(env!("CARGO_BIN_EXE_blora")),
        home: temp.path().join("home"),
    };
    let start = || {
        let output = Command::new(&daemon.binary)
            .arg("--home")
            .arg(&daemon.home)
            .arg("--workspace")
            .arg(&workspace)
            .args(["daemon", "start", "--background", "--bind", "127.0.0.1:0"])
            .output()
            .expect("start daemon");
        assert!(
            output.status.success(),
            "daemon start failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    };

    start();
    let client = blora_tui::daemon_client::DaemonClient::connect_discovered(&daemon.home)
        .expect("attach to the running daemon");
    assert!(client.list_sessions().is_ok());

    let stopped = daemon.command(&["daemon", "stop"]);
    assert!(
        stopped.status.success(),
        "daemon stop failed: {}",
        String::from_utf8_lossy(&stopped.stderr)
    );
    start();

    // The replacement daemon binds a new ephemeral port and rotates the
    // control token; the long-lived client must follow discovery instead of
    // pinning the endpoint it first connected to.
    let sessions = client
        .list_sessions()
        .expect("client should reconnect after the daemon restart");
    assert!(sessions.is_empty());
    let discovery: serde_json::Value =
        serde_json::from_slice(&std::fs::read(daemon.home.join("daemon.json")).unwrap()).unwrap();
    assert_eq!(
        client.endpoint(),
        discovery["endpoint"].as_str().unwrap(),
        "client endpoint must match the restarted daemon's discovery record"
    );

    let stopped = daemon.command(&["daemon", "stop"]);
    assert!(stopped.status.success());
}
