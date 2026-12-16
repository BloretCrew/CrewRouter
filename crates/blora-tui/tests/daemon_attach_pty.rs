// SPDX-License-Identifier: GPL-3.0-or-later
#![cfg(unix)]

use blora_runtime::Runtime;
use blora_storage::{CreateSession, SqliteStore};
use blora_types::Mode;
use portable_pty::{CommandBuilder, PtySize};
use std::io::{Read, Write};
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

struct DaemonChild(Child);

struct PtyChild(Box<dyn portable_pty::Child + Send + Sync>);

impl Drop for PtyChild {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Drop for DaemonChild {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

struct DaemonTestProxy {
    address: std::net::SocketAddr,
    connections: std::sync::Arc<std::sync::Mutex<Option<Vec<std::net::TcpStream>>>>,
    stop: mpsc::Sender<()>,
    listener: Option<std::thread::JoinHandle<()>>,
}

fn http_response(
    stream: &mut std::net::TcpStream,
    status: &str,
    body: &str,
) -> std::io::Result<()> {
    write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n{body}",
        body.len()
    )?;
    stream.flush()
}

fn read_http_request(stream: &mut std::net::TcpStream) -> std::io::Result<String> {
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 1024];
    while !bytes.windows(4).any(|window| window == b"\r\n\r\n") {
        let size = stream.read(&mut buffer)?;
        if size == 0 {
            break;
        }
        bytes.extend_from_slice(&buffer[..size]);
    }
    let headers = String::from_utf8_lossy(&bytes);
    let content_length = headers
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse::<usize>().ok())
                .flatten()
        })
        .unwrap_or(0);
    let header_end = bytes
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .map(|index| index + 4)
        .unwrap_or(bytes.len());
    while bytes.len().saturating_sub(header_end) < content_length {
        let size = stream.read(&mut buffer)?;
        if size == 0 {
            break;
        }
        bytes.extend_from_slice(&buffer[..size]);
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// A minimal OpenAI-compatible SSE endpoint so PTY tests exercise the real
/// provider path instead of a built-in fake.
struct ScriptedModelServer {
    address: std::net::SocketAddr,
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl ScriptedModelServer {
    fn start() -> Self {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = stop.clone();
        let delegated = Arc::new(AtomicBool::new(false));
        let handle = std::thread::spawn(move || {
            while !stop_flag.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                        let request = read_http_request(&mut stream).unwrap_or_default();
                        let body = request
                            .split_once("\r\n\r\n")
                            .map(|(_, body)| body)
                            .unwrap_or_default();
                        let prompt = last_user_prompt(body);
                        let delegate = prompt.to_ascii_lowercase().contains("delegate")
                            && !delegated.swap(true, Ordering::SeqCst);
                        let event = if delegate {
                            delegate_completion(&prompt)
                        } else {
                            text_completion("scripted reply")
                        };
                        let _ = write!(
                            stream,
                            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n{event}"
                        );
                        let _ = stream.flush();
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            address,
            stop,
            handle: Some(handle),
        }
    }

    fn base_url(&self) -> String {
        format!("http://{}/v1", self.address)
    }

    fn configure(&self, command: &mut Command) {
        command
            .env("BLORA_PROVIDER", "openai")
            .env("BLORA_API_BASE", self.base_url())
            .env("BLORA_API_KEY", "pty-test-key")
            .env("BLORA_MODEL", "pty-test-model");
    }
}

impl Drop for ScriptedModelServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = std::net::TcpStream::connect(self.address);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn last_user_prompt(body: &str) -> String {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return String::new();
    };
    value["messages"]
        .as_array()
        .and_then(|messages| {
            messages
                .iter()
                .rev()
                .find(|message| message["role"] == "user")
        })
        .map(|message| match &message["content"] {
            serde_json::Value::String(text) => text.clone(),
            serde_json::Value::Array(parts) => parts
                .iter()
                .filter_map(|part| part["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n"),
            _ => String::new(),
        })
        .unwrap_or_default()
}

fn text_completion(text: &str) -> String {
    let delta = serde_json::json!({"choices":[{"delta":{"content":text}}]});
    let stop = serde_json::json!({
        "choices":[{"delta":{},"finish_reason":"stop"}],
        "usage":{"prompt_tokens":1,"completion_tokens":1}
    });
    format!("data: {delta}\n\ndata: {stop}\n\ndata: [DONE]\n\n")
}

fn delegate_completion(prompt: &str) -> String {
    let arguments = serde_json::json!({"role":"worker","prompt":prompt}).to_string();
    let delta = serde_json::json!({
        "choices":[{"delta":{"tool_calls":[{
            "index":0,
            "id":"call_delegate",
            "type":"function",
            "function":{"name":"delegate","arguments":arguments}
        }]}}]
    });
    let stop = serde_json::json!({
        "choices":[{"delta":{},"finish_reason":"tool_calls"}],
        "usage":{"prompt_tokens":1,"completion_tokens":1}
    });
    format!("data: {delta}\n\ndata: {stop}\n\ndata: [DONE]\n\n")
}

fn forward_http_response(
    upstream: &mut std::net::TcpStream,
    client: &mut std::net::TcpStream,
) -> std::io::Result<bool> {
    use std::net::Shutdown;

    let mut response = Vec::new();
    let mut buffer = [0u8; 1024];
    while !response.windows(4).any(|window| window == b"\r\n\r\n") {
        let size = upstream.read(&mut buffer)?;
        if size == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "upstream closed before response headers",
            ));
        }
        response.extend_from_slice(&buffer[..size]);
    }
    let header_end = response
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .expect("response header terminator checked above")
        + 4;
    let headers = String::from_utf8_lossy(&response[..header_end]);
    let content_length = headers.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.eq_ignore_ascii_case("content-length")
            .then(|| value.trim().parse::<usize>().ok())
            .flatten()
    });
    let streaming = headers.lines().any(|line| {
        let Some((name, value)) = line.split_once(':') else {
            return false;
        };
        name.eq_ignore_ascii_case("content-type") && value.trim().starts_with("text/event-stream")
            || name.eq_ignore_ascii_case("transfer-encoding")
                && value
                    .split(',')
                    .any(|encoding| encoding.trim().eq_ignore_ascii_case("chunked"))
    });
    let close = headers.lines().any(|line| {
        let Some((name, value)) = line.split_once(':') else {
            return false;
        };
        name.eq_ignore_ascii_case("connection")
            && value
                .split(',')
                .any(|option| option.trim().eq_ignore_ascii_case("close"))
    });
    match (content_length, streaming) {
        (Some(length), false) => {
            while response.len().saturating_sub(header_end) < length {
                let size = upstream.read(&mut buffer)?;
                if size == 0 {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        "upstream closed before complete response body",
                    ));
                }
                response.extend_from_slice(&buffer[..size]);
            }
            client.write_all(&response)?;
            client.flush()?;
            Ok(!close)
        }
        _ => {
            client.write_all(&response)?;
            client.flush()?;
            std::io::copy(upstream, client)?;
            client.shutdown(Shutdown::Write)?;
            Ok(false)
        }
    }
}

struct Agents403Proxy {
    address: std::net::SocketAddr,
    deny_details: std::sync::Arc<std::sync::atomic::AtomicBool>,
    deny_resume: std::sync::Arc<std::sync::atomic::AtomicBool>,
    detail_requests: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    resume_requests: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    connections: std::sync::Arc<std::sync::Mutex<Option<Vec<std::net::TcpStream>>>>,
    stop: mpsc::Sender<()>,
    listener: Option<std::thread::JoinHandle<()>>,
}

impl Agents403Proxy {
    fn start(upstream: std::net::SocketAddr, session_id: String, agent_id: String) -> Self {
        use std::net::{Shutdown, TcpListener, TcpStream};
        let socket = TcpListener::bind("127.0.0.1:0").unwrap();
        socket.set_nonblocking(true).unwrap();
        let address = socket.local_addr().unwrap();
        let deny_details = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let active_deny_details = deny_details.clone();
        let deny_resume = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let active_deny_resume = deny_resume.clone();
        let detail_requests = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let active_detail_requests = detail_requests.clone();
        let resume_requests = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let active_resume_requests = resume_requests.clone();
        let connections = std::sync::Arc::new(std::sync::Mutex::new(Some(Vec::<TcpStream>::new())));
        let active_connections = connections.clone();
        let (stop, stopped) = mpsc::channel();
        let listener = std::thread::spawn(move || {
            let details_path = format!("GET /api/sessions/{session_id}/agents HTTP/1.1");
            let resume_path = format!("POST /api/agents/{agent_id}/resume HTTP/1.1");
            while stopped.recv_timeout(Duration::from_millis(10)).is_err() {
                let Ok((mut client, _)) = socket.accept() else {
                    continue;
                };
                let mut active = active_connections.lock().unwrap();
                let Some(connections) = active.as_mut() else {
                    continue;
                };
                connections.push(client.try_clone().unwrap());
                let deny_details = active_deny_details.clone();
                let deny_resume = active_deny_resume.clone();
                let detail_requests = active_detail_requests.clone();
                let resume_requests = active_resume_requests.clone();
                let details_path = details_path.clone();
                let resume_path = resume_path.clone();
                std::thread::spawn(move || {
                    loop {
                        let Ok(request) = read_http_request(&mut client) else {
                            return;
                        };
                        if request.is_empty() {
                            return;
                        }
                        if request.starts_with(&details_path)
                            && deny_details.load(std::sync::atomic::Ordering::SeqCst)
                        {
                            let _ = http_response(
                                &mut client,
                                "403 Forbidden",
                                r#"{"error":"session access denied"}"#,
                            );
                            continue;
                        }
                        if request.starts_with(&details_path) {
                            detail_requests.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        }
                        if request.starts_with(&resume_path) {
                            resume_requests.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            if deny_resume.load(std::sync::atomic::Ordering::SeqCst) {
                                let _ = http_response(
                                    &mut client,
                                    "403 Forbidden",
                                    r#"{"error":"session access denied"}"#,
                                );
                                continue;
                            }
                        }
                        let Ok(mut upstream) = TcpStream::connect(upstream) else {
                            return;
                        };
                        if upstream.write_all(request.as_bytes()).is_err() {
                            return;
                        }
                        let Ok(can_reuse_client) =
                            forward_http_response(&mut upstream, &mut client)
                        else {
                            let _ = client.shutdown(Shutdown::Both);
                            return;
                        };
                        if !can_reuse_client {
                            let _ = client.shutdown(Shutdown::Both);
                            return;
                        }
                    }
                });
            }
        });
        Self {
            address,
            deny_details,
            deny_resume,
            detail_requests,
            resume_requests,
            connections,
            stop,
            listener: Some(listener),
        }
    }

    fn clear(&self) {
        self.deny_details
            .store(false, std::sync::atomic::Ordering::SeqCst);
        self.deny_resume
            .store(false, std::sync::atomic::Ordering::SeqCst);
    }

    fn deny_details(&self) {
        self.deny_details
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    fn deny_resume(&self) {
        self.deny_resume
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    fn resume_requests(&self) -> usize {
        self.resume_requests
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    fn detail_requests(&self) -> usize {
        self.detail_requests
            .load(std::sync::atomic::Ordering::SeqCst)
    }
}

impl Drop for Agents403Proxy {
    fn drop(&mut self) {
        let _ = self.stop.send(());
        if let Some(listener) = self.listener.take() {
            let _ = listener.join();
        }
        if let Some(connections) = self.connections.lock().unwrap().take() {
            for stream in connections {
                let _ = stream.shutdown(std::net::Shutdown::Both);
            }
        }
    }
}

impl DaemonTestProxy {
    fn start(upstream: std::net::SocketAddr) -> Self {
        use std::net::{Shutdown, TcpListener, TcpStream};
        let socket = TcpListener::bind("127.0.0.1:0").unwrap();
        socket.set_nonblocking(true).unwrap();
        let address = socket.local_addr().unwrap();
        let connections = std::sync::Arc::new(std::sync::Mutex::new(Some(Vec::<TcpStream>::new())));
        let active = connections.clone();
        let (stop, stopped) = mpsc::channel();
        let listener = std::thread::spawn(move || {
            while stopped.recv_timeout(Duration::from_millis(10)).is_err() {
                let Ok((mut client, _)) = socket.accept() else {
                    continue;
                };
                let mut active = active.lock().unwrap();
                let Some(connections) = active.as_mut() else {
                    continue;
                };
                let Ok(mut server) = TcpStream::connect(upstream) else {
                    continue;
                };
                connections.push(client.try_clone().unwrap());
                let mut client_read = client.try_clone().unwrap();
                let mut server_read = server.try_clone().unwrap();
                std::thread::spawn(move || {
                    let _ = std::io::copy(&mut client_read, &mut server);
                    let _ = server.shutdown(Shutdown::Write);
                });
                std::thread::spawn(move || {
                    let _ = std::io::copy(&mut server_read, &mut client);
                    let _ = client.shutdown(Shutdown::Write);
                });
            }
        });
        Self {
            address,
            connections,
            stop,
            listener: Some(listener),
        }
    }

    fn disconnect(&self) {
        for stream in self.connections.lock().unwrap().take().unwrap_or_default() {
            let _ = stream.shutdown(std::net::Shutdown::Both);
        }
    }

    fn reconnect(&self) {
        *self.connections.lock().unwrap() = Some(Vec::new());
    }
}

impl Drop for DaemonTestProxy {
    fn drop(&mut self) {
        let _ = self.stop.send(());
        if let Some(listener) = self.listener.take() {
            let _ = listener.join();
        }
        self.disconnect();
    }
}

#[test]
#[ignore = "requires cargo build -p blora-cli; starts daemon on-demand and runs the viewer in a PTY"]
fn explicit_attach_starts_daemon_on_demand() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let workspace = root.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let binary = std::env::current_exe()
        .unwrap()
        .parent()
        .and_then(std::path::Path::parent)
        .unwrap()
        .join("blora");
    let pair = portable_pty::native_pty_system()
        .openpty(PtySize {
            rows: 24,
            cols: 100,
            pixel_width: 0,
            pixel_height: 0,
        })
        .unwrap();
    let mut command = CommandBuilder::new(&binary);
    command.arg("--home");
    command.arg(&home);
    command.arg("--workspace");
    command.arg(&workspace);
    command.arg("daemon");
    command.arg("attach");
    command.env("TERM", "xterm-256color");
    let mut viewer = PtyChild(pair.slave.spawn_command(command).unwrap());
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().unwrap();
    let mut writer = pair.master.take_writer().unwrap();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        while let Ok(size) = reader.read(&mut buffer) {
            if size == 0 || tx.send(buffer[..size].to_vec()).is_err() {
                break;
            }
        }
    });
    let mut parser = vt100::Parser::new(24, 100, 0);
    let wait_for = |needle: &str, parser: &mut vt100::Parser| {
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            if let Ok(bytes) = rx.recv_timeout(Duration::from_millis(100)) {
                parser.process(&bytes);
            }
            if parser.screen().contents().contains(needle) {
                return;
            }
        }
        panic!("missing {needle:?}: {}", parser.screen().contents());
    };
    wait_for("Blora daemon viewer", &mut parser);
    assert!(home.join("daemon.json").is_file());
    writer.write_all(b"c").unwrap();
    writer.write_all(b"lifecycle viewer session").unwrap();
    writer.write_all(b"\r").unwrap();
    writer.flush().unwrap();
    wait_for("lifecycle viewer session", &mut parser);
    let discovery: serde_json::Value =
        serde_json::from_slice(&std::fs::read(home.join("daemon.json")).unwrap()).unwrap();
    let endpoint = discovery["endpoint"].as_str().unwrap();
    let token = std::fs::read_to_string(home.join("daemon.control")).unwrap();
    let sessions: serde_json::Value = ureq::get(&format!("http://{endpoint}/api/sessions"))
        .set("Authorization", &format!("Bearer {token}"))
        .call()
        .unwrap()
        .into_json()
        .unwrap();
    let session_id = sessions
        .as_array()
        .unwrap()
        .iter()
        .find(|session| session["title"] == "lifecycle viewer session")
        .unwrap()["id"]
        .as_str()
        .unwrap();
    ureq::post(&format!(
        "http://{endpoint}/api/sessions/{session_id}/archive"
    ))
    .set("Authorization", &format!("Bearer {token}"))
    .send_json(serde_json::json!({}))
    .unwrap();
    writer.write_all(b"R").unwrap();
    writer.flush().unwrap();
    wait_for("archived", &mut parser);
    writer.write_all(b"u").unwrap();
    writer.flush().unwrap();
    wait_for("已恢复会话", &mut parser);
    writer.write_all(b"f").unwrap();
    writer.flush().unwrap();
    wait_for("已 fork 并选中新会话", &mut parser);
    let root_sessions: serde_json::Value = ureq::get(&format!("http://{endpoint}/api/sessions"))
        .set("Authorization", &format!("Bearer {token}"))
        .call()
        .unwrap()
        .into_json()
        .unwrap();
    assert_eq!(root_sessions.as_array().unwrap().len(), 1);
    assert_eq!(root_sessions[0]["id"], session_id);

    let sessions: serde_json::Value = ureq::get(&format!(
        "http://{endpoint}/api/sessions?include_children=true"
    ))
    .set("Authorization", &format!("Bearer {token}"))
    .call()
    .unwrap()
    .into_json()
    .unwrap();
    assert!(sessions.as_array().unwrap().len() >= 2);
    assert!(sessions.as_array().unwrap().iter().any(|session| {
        session["parent_session_id"] == session_id
            && session["title"] == "lifecycle viewer session (fork)"
    }));
    writer.write_all(b"q2").unwrap();
    writer.flush().unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(status) = viewer.0.try_wait().unwrap() {
            assert!(status.success(), "viewer exited unsuccessfully: {status}");
            break;
        }
        assert!(
            Instant::now() < deadline,
            "viewer did not exit: {}",
            parser.screen().contents()
        );
        std::thread::sleep(Duration::from_millis(25));
    }
    let status = Command::new(&binary)
        .arg("--home")
        .arg(&home)
        .arg("daemon")
        .arg("status")
        .output()
        .unwrap();
    assert!(
        status.status.success(),
        "on-demand daemon should remain running after viewer exits: {}",
        String::from_utf8_lossy(&status.stderr)
    );
    let stopped = Command::new(&binary)
        .arg("--home")
        .arg(&home)
        .arg("daemon")
        .arg("stop")
        .output()
        .unwrap();
    assert!(
        stopped.status.success(),
        "stop auto-started daemon: {}",
        String::from_utf8_lossy(&stopped.stderr)
    );
    assert!(!home.join("daemon.json").exists());
}

#[test]
#[ignore = "requires cargo build -p blora-cli; verifies interrupted recovery through the viewer in a PTY"]
fn viewer_requires_history_review_before_ack_and_replacement_run() {
    recovery_pty(false);
}

#[test]
#[ignore = "requires cargo build -p blora-cli; verifies interrupted recovery in the main TUI"]
fn main_daemon_tui_requires_recovery_review() {
    recovery_pty(true);
}

fn recovery_pty(main_tui: bool) {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let workspace = root.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let session_id = {
        let runtime = Runtime::new(SqliteStore::open(home.join("state.sqlite")).unwrap());
        let session = runtime
            .create_session(CreateSession {
                title: Some("interrupted-recovery-pty".to_owned()),
                workspace_path: workspace.display().to_string(),
                mode: Mode::Code,
                parent_session_id: None,
            })
            .unwrap();
        runtime
            .reserve_run_request(&session, "req_interrupted_pty", "prompt-hash")
            .unwrap();
        session.to_string()
    };
    let server = ScriptedModelServer::start();
    let binary = std::env::current_exe()
        .unwrap()
        .parent()
        .and_then(std::path::Path::parent)
        .unwrap()
        .join("blora");
    let mut daemon_command = Command::new(&binary);
    server.configure(&mut daemon_command);
    let daemon = daemon_command
        .arg("--home")
        .arg(&home)
        .arg("--workspace")
        .arg(&workspace)
        .args(["daemon", "start", "--bind", "127.0.0.1:0"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let mut daemon = DaemonChild(daemon);
    let discovery = home.join("daemon.json");
    let deadline = Instant::now() + Duration::from_secs(15);
    while !discovery.is_file() {
        assert!(
            Instant::now() < deadline,
            "daemon did not publish discovery"
        );
        assert!(
            daemon.0.try_wait().unwrap().is_none(),
            "daemon exited before ready"
        );
        std::thread::sleep(Duration::from_millis(25));
    }
    let record: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&discovery).unwrap()).unwrap();
    let endpoint = record["endpoint"].as_str().unwrap();
    let token = std::fs::read_to_string(home.join("daemon.control")).unwrap();
    let recovered: serde_json::Value = ureq::get(&format!(
        "http://{endpoint}/api/sessions/{session_id}/runs/req_interrupted_pty"
    ))
    .set("Authorization", &format!("Bearer {token}"))
    .call()
    .unwrap()
    .into_json()
    .unwrap();
    assert_eq!(recovered["status"], "interrupted");

    let pair = portable_pty::native_pty_system()
        .openpty(PtySize {
            rows: 24,
            cols: 100,
            pixel_width: 0,
            pixel_height: 0,
        })
        .unwrap();
    let mut command = CommandBuilder::new(&binary);
    command.arg("--home");
    command.arg(&home);
    if main_tui {
        for arg in ["tui", "--backend", "daemon"] {
            command.arg(arg);
        }
    } else {
        command.arg("daemon");
        command.arg("attach");
    }
    command.env("TERM", "xterm-256color");
    command.env("BLORA_PROVIDER", "openai");
    command.env("BLORA_API_BASE", server.base_url());
    command.env("BLORA_API_KEY", "pty-test-key");
    command.env("BLORA_MODEL", "pty-test-model");
    let mut viewer = pair.slave.spawn_command(command).unwrap();
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().unwrap();
    let mut writer = pair.master.take_writer().unwrap();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        while let Ok(size) = reader.read(&mut buffer) {
            if size == 0 || tx.send(buffer[..size].to_vec()).is_err() {
                break;
            }
        }
    });
    let mut parser = vt100::Parser::new(24, 100, 0);
    let wait_for = |needle: &str, parser: &mut vt100::Parser| {
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            if let Ok(bytes) = rx.recv_timeout(Duration::from_millis(100)) {
                parser.process(&bytes);
            }
            if parser.screen().contents().contains(needle) {
                return;
            }
        }
        panic!("missing {needle:?}: {}", parser.screen().contents());
    };
    if main_tui {
        wait_for("中断结果未知", &mut parser);
        send_to_pty(&mut writer, b"must not run\r");
        wait_for("必须先用 /recovery", &mut parser);
        send_to_pty(&mut writer, &[127; 12]);
        send_to_pty(&mut writer, b"/recovery confirm\r");
        wait_for("打开核对清单", &mut parser);
        send_to_pty(&mut writer, b"/recovery\r");
        wait_for("/recovery confirm", &mut parser);
        send_to_pty(&mut writer, b"/recovery confirm\r");
        wait_for("已记录人工核对声明", &mut parser);
        send_to_pty(&mut writer, b"reviewed replacement run\r");
    } else {
        wait_for("Blora daemon viewer", &mut parser);
        writer.write_all(b"\r").unwrap();
        writer.flush().unwrap();
        wait_for("interrupted run", &mut parser);
        writer.write_all(b"!").unwrap();
        writer.flush().unwrap();
        wait_for("请先按 h", &mut parser);
        writer.write_all(b"h").unwrap();
        writer.flush().unwrap();
        wait_for("canonical history", &mut parser);
        writer.write_all(b"!").unwrap();
        writer.flush().unwrap();
        wait_for("请确认已逐项检查", &mut parser);
        writer.write_all(b"y").unwrap();
        writer.flush().unwrap();
        wait_for("已记录你声明检查过", &mut parser);
        writer.write_all(b"r").unwrap();
        writer.write_all(b"reviewed replacement run").unwrap();
        writer.write_all(b"\r").unwrap();
        writer.flush().unwrap();
    }
    wait_for("succeeded", &mut parser);

    let old_status: serde_json::Value = ureq::get(&format!(
        "http://{endpoint}/api/sessions/{session_id}/runs/req_interrupted_pty"
    ))
    .set("Authorization", &format!("Bearer {token}"))
    .call()
    .unwrap()
    .into_json()
    .unwrap();
    let replacement_id = old_status["recovery_replacement_request_id"]
        .as_str()
        .expect("the recovery event binds a replacement request ID");
    let replacement: serde_json::Value = ureq::get(&format!(
        "http://{endpoint}/api/sessions/{session_id}/runs/{replacement_id}"
    ))
    .set("Authorization", &format!("Bearer {token}"))
    .call()
    .unwrap()
    .into_json()
    .unwrap();
    assert_eq!(replacement["status"], "succeeded");
    let history: serde_json::Value = ureq::get(&format!(
        "http://{endpoint}/api/sessions/{session_id}/events/history?after=0&limit=200"
    ))
    .set("Authorization", &format!("Bearer {token}"))
    .call()
    .unwrap()
    .into_json()
    .unwrap();
    let audit = history["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|event| event["type"] == "run.recovery.acknowledged")
        .expect("canonical recovery audit event");
    assert_eq!(audit["payload"]["request_id"], "req_interrupted_pty");
    assert_eq!(audit["payload"]["replacement_request_id"], replacement_id);
    assert_eq!(audit["payload"]["side_effects_verified"], false);
    assert_eq!(audit["payload"]["history_reviewed"], true);
    assert_eq!(audit["payload"]["tool_evidence_reviewed"], true);
    assert_eq!(audit["payload"]["workspace_reviewed"], true);
    assert_eq!(audit["payload"]["external_systems_reviewed"], true);

    send_to_pty(&mut writer, if main_tui { b"/quit\r" } else { b"q2" });
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(status) = viewer.try_wait().unwrap() {
            assert!(status.success(), "viewer exited unsuccessfully: {status}");
            break;
        }
        assert!(
            Instant::now() < deadline,
            "viewer did not exit: {}",
            parser.screen().contents()
        );
        std::thread::sleep(Duration::from_millis(25));
    }
    ureq::post(&format!("http://{endpoint}/daemon/stop"))
        .set("X-Blora-Daemon-Control", &token)
        .send_json(serde_json::json!({"stop_running":false}))
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while daemon.0.try_wait().unwrap().is_none() {
        assert!(Instant::now() < deadline, "daemon did not stop");
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[test]
#[ignore = "requires cargo build -p blora-cli; runs the default main daemon TUI in a PTY"]
fn default_entry_attaches_to_existing_daemon_and_runs_a_session() {
    existing_daemon_viewer_uses_session_backend(&[], true, false);
}

#[test]
#[ignore = "requires cargo build -p blora-cli; runs the main daemon TUI in a PTY"]
fn explicit_tui_daemon_backend_runs_a_session() {
    existing_daemon_viewer_uses_session_backend(&["tui", "--backend", "daemon"], true, false);
}

#[test]
#[ignore = "requires cargo build -p blora-cli; navigates a daemon child session in a PTY"]
fn main_daemon_tui_navigates_subagent_sessions() {
    existing_daemon_viewer_uses_session_backend(&["tui", "--backend", "daemon"], true, true);
}

#[test]
#[ignore = "requires cargo build -p blora-cli; verifies daemon agent 403 stays visible and blocks fallback"]
fn main_daemon_tui_agent_403_preserves_state_and_blocks_resume() {
    agent_403_pty();
}

#[test]
#[ignore = "requires cargo build -p blora-cli; runs the compatibility viewer in a PTY"]
fn explicit_daemon_attach_runs_the_compatibility_viewer() {
    existing_daemon_viewer_uses_session_backend(&["daemon", "attach"], false, false);
}

fn existing_daemon_viewer_uses_session_backend(args: &[&str], main_tui: bool, agents_only: bool) {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let workspace = root.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let edit_file = workspace.join("edit.txt");
    std::fs::write(&edit_file, "base").unwrap();
    let git = |args: &[&str]| {
        let output = Command::new("git")
            .args(args)
            .current_dir(&workspace)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    };
    if main_tui {
        git(&["init"]);
        git(&["config", "user.name", "PTY Test"]);
        git(&["config", "user.email", "pty@example.invalid"]);
        git(&["add", "edit.txt"]);
        git(&["commit", "-m", "pty git base"]);
        std::fs::write(workspace.join(".git/info/exclude"), "/.blora/\n").unwrap();
    }

    let server = ScriptedModelServer::start();
    let binary = std::env::current_exe()
        .unwrap()
        .parent()
        .and_then(std::path::Path::parent)
        .unwrap()
        .join("blora");

    let mut daemon_command = Command::new(&binary);
    server.configure(&mut daemon_command);
    if agents_only {
        use std::os::unix::fs::PermissionsExt;
        let hooks = root.path().join("hooks");
        std::fs::create_dir(&hooks).unwrap();
        let hook = hooks.join("user-prompt-submit");
        std::fs::write(
            &hook,
            include_str!("../../../scripts/fixtures/subagent-test-hook.sh"),
        )
        .unwrap();
        std::fs::set_permissions(hook, std::fs::Permissions::from_mode(0o700)).unwrap();
        daemon_command
            .env("BLORA_HOOKS_DIR", hooks)
            .env("BLORA_TEST_AGENT_GATE", root.path());
    }
    let daemon = daemon_command
        .arg("--home")
        .arg(&home)
        .arg("--workspace")
        .arg(&workspace)
        .args(["daemon", "start", "--bind", "127.0.0.1:0"])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut daemon = DaemonChild(daemon);
    let stderr = daemon.0.stderr.take().unwrap();
    let stderr_text = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    let captured = stderr_text.clone();
    std::thread::spawn(move || {
        let mut reader = std::io::BufReader::new(stderr);
        let mut text = String::new();
        let _ = reader.read_to_string(&mut text);
        *captured.lock().unwrap() = text;
    });
    let discovery = home.join("daemon.json");
    let deadline = Instant::now() + Duration::from_secs(15);
    while !discovery.exists() {
        assert!(Instant::now() < deadline, "daemon did not start");
        if let Some(status) = daemon.0.try_wait().unwrap() {
            panic!(
                "daemon exited during startup: {status}; {}",
                stderr_text.lock().unwrap()
            );
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let record: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&discovery).unwrap()).unwrap();
    let endpoint = record["endpoint"].as_str().unwrap();
    let token = std::fs::read_to_string(home.join("daemon.control")).unwrap();
    let created: serde_json::Value = ureq::post(&format!("http://{endpoint}/api/sessions"))
        .set("Authorization", &format!("Bearer {token}"))
        .send_json(serde_json::json!({
            "title":"default-viewer-pty",
            "workspace":workspace.display().to_string()
        }))
        .unwrap()
        .into_json()
        .unwrap();
    let session_id = created["id"].as_str().unwrap();

    let proxy = agents_only.then(|| {
        let proxy = DaemonTestProxy::start(endpoint.parse().unwrap());
        let mut proxied = record.clone();
        proxied["endpoint"] = serde_json::json!(proxy.address.to_string());
        std::fs::write(&discovery, serde_json::to_vec(&proxied).unwrap()).unwrap();
        proxy
    });

    let pair = portable_pty::native_pty_system()
        .openpty(PtySize {
            rows: 24,
            cols: 100,
            pixel_width: 0,
            pixel_height: 0,
        })
        .unwrap();
    let mut command = CommandBuilder::new(&binary);
    command.arg("--home");
    command.arg(&home);
    for arg in args {
        command.arg(arg);
    }
    command.env("TERM", "xterm-256color");
    command.env("BLORA_PROVIDER", "openai");
    command.env("BLORA_API_BASE", server.base_url());
    command.env("BLORA_API_KEY", "pty-test-key");
    command.env("BLORA_MODEL", "pty-test-model");
    let mut viewer = pair.slave.spawn_command(command).unwrap();
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().unwrap();
    let mut writer = pair.master.take_writer().unwrap();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        while let Ok(size) = reader.read(&mut buffer) {
            if size == 0 || tx.send(buffer[..size].to_vec()).is_err() {
                break;
            }
        }
    });
    let mut parser = vt100::Parser::new(24, 100, 0);
    let wait_for = |needle: &str, parser: &mut vt100::Parser| {
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            if let Ok(bytes) = rx.recv_timeout(Duration::from_millis(100)) {
                parser.process(&bytes);
            }
            if parser.screen().contents().contains(needle) {
                return;
            }
        }
        panic!("missing {needle:?}: {}", parser.screen().contents());
    };
    if main_tui {
        wait_for("已附着 daemon 会话", &mut parser);
        assert!(!parser.screen().contents().contains("Blora daemon viewer"));
        let client = blora_tui::daemon_client::DaemonClient::connect_with_token(
            endpoint.parse().unwrap(),
            Some(token.clone()),
        )
        .unwrap();
        if agents_only {
            client
                .submit_run(session_id, "req_agents_pty", "delegate a PTY test")
                .unwrap();
            let deadline = Instant::now() + Duration::from_secs(15);
            loop {
                if client
                    .list_agent_details(session_id)
                    .unwrap()
                    .into_iter()
                    .any(|agent| agent.status == "completed")
                {
                    break;
                }
                assert!(Instant::now() < deadline, "PTY delegate did not complete");
                std::thread::sleep(Duration::from_millis(50));
            }
            send_to_pty(&mut writer, b"/agents all\r");
            wait_for("completed", &mut parser);
            send_to_pty(&mut writer, b"\r");
            wait_for(&format!("父会话 {session_id}"), &mut parser);
            send_to_pty(&mut writer, b"p");
            wait_for("0 running · 1 total", &mut parser);
            send_to_pty(&mut writer, b"r");
            wait_for("恢复 prompt", &mut parser);
            send_to_pty(&mut writer, b"continue from the PTY\r");
            wait_for("恢复请求已提交", &mut parser);
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let events: serde_json::Value = ureq::get(&format!(
                    "http://{endpoint}/api/sessions/{session_id}/events/history"
                ))
                .set("Authorization", &format!("Bearer {token}"))
                .call()
                .unwrap()
                .into_json()
                .unwrap();
                let mut events = events["events"].as_array().unwrap().iter();
                if events.any(|event| event["type"] == "subagent.resumed")
                    && events.any(|event| event["type"] == "subagent.completed")
                {
                    break;
                }
                assert!(Instant::now() < deadline, "PTY resume did not complete");
                std::thread::sleep(Duration::from_millis(50));
            }
            let agent = client.list_agent_details(session_id).unwrap().remove(0);
            let ready = root.path().join("ready");
            let release = root.path().join("release");
            for action in ["steer", "cancel"] {
                for path in [&ready, &release] {
                    if path.exists() {
                        std::fs::remove_file(path).unwrap();
                    }
                }
                client
                    .resume_agent(&agent.agent_id, "hold for subagent controls")
                    .unwrap();
                let deadline = Instant::now() + Duration::from_secs(5);
                while !ready.exists() {
                    assert!(
                        Instant::now() < deadline,
                        "child did not reach the test hook"
                    );
                    std::thread::sleep(Duration::from_millis(25));
                }
                wait_for("1 running · 1 total", &mut parser);
                if action == "steer" {
                    send_to_pty(&mut writer, b"s");
                    wait_for("引导消息", &mut parser);
                    send_to_pty(&mut writer, b"steer from the PTY\r");
                    wait_for("引导消息已提交", &mut parser);
                    std::fs::write(&release, "").unwrap();
                    wait_for("0 running · 1 total", &mut parser);
                    assert!(
                        client
                            .show_session(&agent.child_session_id)
                            .unwrap()
                            .transcript
                            .iter()
                            .any(|item| item.text == "steer from the PTY")
                    );
                } else {
                    send_to_pty(&mut writer, b"x");
                    wait_for("确认发送取消请求", &mut parser);
                    send_to_pty(&mut writer, b"y");
                    wait_for("取消请求已发", &mut parser);
                    std::fs::write(&release, "").unwrap();
                    wait_for("worker  cancelled", &mut parser);
                    assert_eq!(
                        client.list_agent_details(session_id).unwrap()[0].status,
                        "cancelled"
                    );
                }
            }
            let proxy = proxy.as_ref().unwrap();
            proxy.disconnect();
            assert!(!parser.screen().contents().contains("worker  completed"));
            client
                .resume_agent(&agent.agent_id, "catch up after the PTY disconnects")
                .unwrap();
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let snapshot = client.show_session(&agent.child_session_id).unwrap();
                if snapshot
                    .transcript
                    .iter()
                    .any(|item| item.text.contains("catch up after the PTY disconnects"))
                    && client.list_agent_details(session_id).unwrap()[0].status == "completed"
                {
                    break;
                }
                assert!(
                    Instant::now() < deadline,
                    "offline child attempt did not complete"
                );
                std::thread::sleep(Duration::from_millis(25));
            }
            proxy.reconnect();
            wait_for("worker  completed", &mut parser);
            viewer.kill().unwrap();
            viewer.wait().unwrap();
            return;
        }
        send_to_pty(&mut writer, b"main daemon transcript\r");
        wait_for("succeeded", &mut parser);
        let snapshot = client.show_session(session_id).unwrap();
        assert!(
            snapshot
                .transcript
                .iter()
                .any(|item| item.text.contains("main daemon transcript"))
        );
        client
            .submit_run(session_id, "req_other_client", "other client event")
            .unwrap();
        wait_for("other client event", &mut parser);
        send_to_pty(&mut writer, b"/edit edit.txt\r");
        wait_for("edit.txt", &mut parser);
        for _ in 0..6 {
            send_to_pty(&mut writer, b"\x1b[C");
        }
        send_to_pty(&mut writer, b"-saved\x13");
        wait_for("已保存 edit.txt", &mut parser);
        assert_eq!(std::fs::read_to_string(&edit_file).unwrap(), "base-saved");
        std::fs::write(&edit_file, "outside change").unwrap();
        send_to_pty(&mut writer, b"-draft\x13");
        wait_for("草稿仍保留", &mut parser);
        assert_eq!(
            std::fs::read_to_string(&edit_file).unwrap(),
            "outside change"
        );
        for _ in 0..6 {
            send_to_pty(&mut writer, b"\x7f");
        }
        send_to_pty(&mut writer, b"\x1b");
        std::thread::sleep(Duration::from_millis(150));
        let nested = workspace.join("nested");
        std::fs::create_dir(&nested).unwrap();
        std::fs::write(nested.join("nested-file.txt"), "nested file text").unwrap();
        send_to_pty(&mut writer, b"/files\r");
        wait_for("nested/", &mut parser);
        assert!(
            !parser
                .screen()
                .contents()
                .lines()
                .any(|line| line.trim().starts_with("› .git/") || line.trim().starts_with(".git/")),
            "{}",
            parser.screen().contents()
        );
        // .blora is the first directory and nested is the second.
        send_to_pty(&mut writer, b"\x1b[B");
        send_to_pty(&mut writer, b"\r");
        wait_for("nested-file.txt", &mut parser);
        send_to_pty(&mut writer, b"\r");
        wait_for("nested file text", &mut parser);
        send_to_pty(&mut writer, b"\x06file\r");
        wait_for("1/1 Enter", &mut parser);
        send_to_pty(&mut writer, b"\x1b");
        wait_for("^S保存", &mut parser);
        send_to_pty(&mut writer, b"\x1b[17~");
        wait_for("文件 /nested", &mut parser);
        send_to_pty(&mut writer, b"\x7f");
        wait_for("nested/", &mut parser);
        send_to_pty(&mut writer, b"\x1b");
        wait_for("已返回会话", &mut parser);
        std::fs::remove_file(nested.join("nested-file.txt")).unwrap();
        std::fs::remove_dir(nested).unwrap();
        std::fs::write(workspace.join("excluded.txt"), "leave this file out").unwrap();
        send_to_pty(&mut writer, b"/git\r");
        wait_for("提交 2 个更改", &mut parser);
        send_to_pty(&mut writer, b"d");
        wait_for("outside change", &mut parser);
        send_to_pty(&mut writer, b"\x1b[C");
        wait_for("pty git base", &mut parser);
        send_to_pty(&mut writer, b"\x1b[D");
        send_to_pty(&mut writer, b"\x1b[B");
        wait_for("leave this file out", &mut parser);
        send_to_pty(&mut writer, b" ");
        wait_for("提交 1 个更改", &mut parser);
        send_to_pty(&mut writer, b"mselected daemon file\r\r");
        wait_for("确认操作？y 确认", &mut parser);
        send_to_pty(&mut writer, b"n");
        wait_for("未执行 Git 操作", &mut parser);
        assert_eq!(git(&["log", "-1", "--format=%s"]).trim(), "pty git base");
        send_to_pty(&mut writer, b"\x1b[D");
        send_to_pty(&mut writer, b"\x1b[D");
        send_to_pty(&mut writer, b"\r");
        wait_for("确认操作？y 确认", &mut parser);
        send_to_pty(&mut writer, b"y");
        wait_for("1 file changed", &mut parser);
        let deadline = Instant::now() + Duration::from_secs(10);
        while git(&["log", "-1", "--format=%s"]).trim() != "selected daemon file" {
            assert!(
                Instant::now() < deadline,
                "confirmed Git commit was not recorded"
            );
            std::thread::sleep(Duration::from_millis(25));
        }
        assert_eq!(
            git(&["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]),
            "edit.txt\n"
        );
        assert_eq!(git(&["status", "--porcelain"]), "?? excluded.txt\n");
        send_to_pty(&mut writer, b"\x1b");
        std::thread::sleep(Duration::from_millis(300));
        send_to_pty(&mut writer, b"/new\r");
        wait_for("已附着 daemon 会话", &mut parser);
        let deadline = Instant::now() + Duration::from_secs(10);
        let new_id = loop {
            let sessions = client.list_session_summaries().unwrap();
            if let Some(new) = sessions.iter().find(|row| row.id != session_id) {
                break new.id.clone();
            }
            assert!(
                Instant::now() < deadline,
                "main TUI did not create a daemon session"
            );
            std::thread::sleep(Duration::from_millis(50));
        };
        wait_for(&new_id, &mut parser);
        send_to_pty(&mut writer, b"/quit\r");
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(status) = viewer.try_wait().unwrap() {
                assert!(status.success());
                break;
            }
            assert!(Instant::now() < deadline, "main daemon TUI did not exit");
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(client.show_session(&new_id).is_ok());
        ureq::post(&format!("http://{endpoint}/daemon/stop"))
            .set("X-Blora-Daemon-Control", &token)
            .send_json(serde_json::json!({"stop_running":false}))
            .unwrap();
        return;
    }
    wait_for("Blora daemon viewer", &mut parser);
    send_to_pty(&mut writer, b"\r");
    wait_for("SSE cursor", &mut parser);
    send_to_pty(&mut writer, b"f");
    wait_for("Workspace ·", &mut parser);
    send_to_pty(&mut writer, b"\r");
    wait_for("文件预览：edit.txt", &mut parser);
    send_to_pty(&mut writer, b"e");
    for _ in 0..4 {
        send_to_pty(&mut writer, b"\x1b[C");
    }
    send_to_pty(&mut writer, b"-saved");
    send_to_pty(&mut writer, b"\x13");
    wait_for("已保存 edit.txt", &mut parser);
    assert_eq!(std::fs::read_to_string(&edit_file).unwrap(), "base-saved");
    std::fs::write(&edit_file, "external change").unwrap();
    send_to_pty(&mut writer, b"-draft");
    send_to_pty(&mut writer, b"\x13");
    wait_for("草稿仍保留", &mut parser);
    assert_eq!(
        std::fs::read_to_string(&edit_file).unwrap(),
        "external change"
    );
    send_to_pty(&mut writer, b"\x11");
    send_to_pty(&mut writer, b"\r");
    wait_for("Workspace ·", &mut parser);
    send_to_pty(&mut writer, b"\x1b");
    wait_for("Session ·", &mut parser);
    let editor_state: serde_json::Value = ureq::get(&format!(
        "http://{endpoint}/api/sessions/{session_id}/tui/editor-workspace"
    ))
    .set("Authorization", &format!("Bearer {token}"))
    .call()
    .unwrap()
    .into_json()
    .unwrap();
    let editor_state: serde_json::Value =
        serde_json::from_str(editor_state["state"].as_str().unwrap()).unwrap();
    assert_eq!(editor_state["active"], "edit.txt");
    assert_eq!(editor_state["documents"][0]["path"], "edit.txt");
    send_to_pty(&mut writer, b"M");
    wait_for("Session mode", &mut parser);
    send_to_pty(&mut writer, b"\x1b[B\x1b[B");
    send_to_pty(&mut writer, b"\r");
    wait_for("session mode 已切换为 Agent", &mut parser);
    let changed_mode = ureq::get(&format!("http://{endpoint}/api/sessions/{session_id}"))
        .set("Authorization", &format!("Bearer {token}"))
        .call()
        .unwrap()
        .into_json::<serde_json::Value>()
        .unwrap();
    assert_eq!(changed_mode["mode"], "agent");
    send_to_pty(&mut writer, b"U");
    wait_for("Usage activity", &mut parser);
    wait_for("总 token  0", &mut parser);
    send_to_pty(&mut writer, b"\x1b[C");
    wait_for("暂无模型用量", &mut parser);
    send_to_pty(&mut writer, b"\x1b");
    wait_for("Session ·", &mut parser);
    send_to_pty(&mut writer, b"r");
    send_to_pty(&mut writer, b"default viewer run");
    send_to_pty(&mut writer, b"\r");
    wait_for("succeeded", &mut parser);
    let transcript = ureq::get(&format!("http://{endpoint}/api/sessions/{session_id}"))
        .set("Authorization", &format!("Bearer {token}"))
        .call()
        .unwrap()
        .into_json::<serde_json::Value>()
        .unwrap();
    assert!(
        transcript["transcript"]
            .to_string()
            .contains("default viewer run")
    );
    let client = blora_tui::daemon_client::DaemonClient::connect_with_token(
        endpoint.parse().unwrap(),
        Some(token.clone()),
    )
    .unwrap();
    let typed_id = blora_types::SessionId::parse(session_id).unwrap();
    let watermark = transcript["last_sequence"].as_u64().unwrap();
    let projection = client
        .load_canonical_projection(&typed_id, watermark)
        .unwrap();
    assert_eq!(projection.last_sequence, watermark);
    assert_eq!(projection.session.unwrap().id, typed_id);
    assert!(projection.runs.last().unwrap().status.is_terminal());
    send_to_pty(&mut writer, b"q2");
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(status) = viewer.try_wait().unwrap() {
            assert!(status.success(), "viewer exited unsuccessfully: {status}");
            break;
        }
        assert!(
            Instant::now() < deadline,
            "viewer did not exit: {}",
            parser.screen().contents()
        );
        std::thread::sleep(Duration::from_millis(25));
    }
    ureq::post(&format!("http://{endpoint}/daemon/stop"))
        .set("X-Blora-Daemon-Control", &token)
        .send_json(serde_json::json!({"stop_running":false}))
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while daemon.0.try_wait().unwrap().is_none() {
        assert!(Instant::now() < deadline, "daemon did not stop");
        std::thread::sleep(Duration::from_millis(25));
    }
}

fn agent_403_pty() {
    use std::os::unix::fs::PermissionsExt;

    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let workspace = root.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let hooks = root.path().join("hooks");
    std::fs::create_dir(&hooks).unwrap();
    let hook = hooks.join("user-prompt-submit");
    std::fs::write(
        &hook,
        include_str!("../../../scripts/fixtures/subagent-test-hook.sh"),
    )
    .unwrap();
    std::fs::set_permissions(hook, std::fs::Permissions::from_mode(0o700)).unwrap();

    let binary = std::env::current_exe()
        .unwrap()
        .parent()
        .and_then(std::path::Path::parent)
        .unwrap()
        .join("blora");
    let daemon = Command::new(&binary)
        .arg("--home")
        .arg(&home)
        .arg("--workspace")
        .arg(&workspace)
        .args(["daemon", "start", "--bind", "127.0.0.1:0"])
        .env("BLORA_HOOKS_DIR", &hooks)
        .env("BLORA_TEST_AGENT_GATE", root.path())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut daemon = DaemonChild(daemon);
    let stderr = daemon.0.stderr.take().unwrap();
    let stderr_text = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    let captured = stderr_text.clone();
    std::thread::spawn(move || {
        let mut reader = std::io::BufReader::new(stderr);
        let mut text = String::new();
        let _ = reader.read_to_string(&mut text);
        *captured.lock().unwrap() = text;
    });

    let discovery = home.join("daemon.json");
    let deadline = Instant::now() + Duration::from_secs(15);
    while !discovery.exists() {
        assert!(Instant::now() < deadline, "daemon did not start");
        if let Some(status) = daemon.0.try_wait().unwrap() {
            panic!(
                "daemon exited during startup: {status}; {}",
                stderr_text.lock().unwrap()
            );
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let record: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&discovery).unwrap()).unwrap();
    let endpoint = record["endpoint"].as_str().unwrap().to_owned();
    let token = std::fs::read_to_string(home.join("daemon.control")).unwrap();
    let created: serde_json::Value = ureq::post(&format!("http://{endpoint}/api/sessions"))
        .set("Authorization", &format!("Bearer {token}"))
        .send_json(serde_json::json!({
            "title":"agent-403-pty",
            "workspace":workspace.display().to_string()
        }))
        .unwrap()
        .into_json()
        .unwrap();
    let session_id = created["id"].as_str().unwrap().to_owned();
    let client = blora_tui::daemon_client::DaemonClient::connect_with_token(
        endpoint.parse().unwrap(),
        Some(token.clone()),
    )
    .unwrap();
    client
        .submit_run(&session_id, "req_agent_403", "delegate a PTY test")
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(15);
    let agent = loop {
        if let Some(agent) = client
            .list_agent_details(&session_id)
            .unwrap()
            .into_iter()
            .find(|agent| agent.status == "completed")
        {
            break agent;
        }
        assert!(Instant::now() < deadline, "PTY delegate did not complete");
        std::thread::sleep(Duration::from_millis(50));
    };

    let mut proxied = record;

    let pair = portable_pty::native_pty_system()
        .openpty(PtySize {
            rows: 24,
            cols: 100,
            pixel_width: 0,
            pixel_height: 0,
        })
        .unwrap();
    let mut command = CommandBuilder::new(&binary);
    command.arg("--home");
    command.arg(&home);
    command.arg("--workspace");
    command.arg(&workspace);
    command.args(["tui", "--backend", "daemon"]);
    command.env("TERM", "xterm-256color");
    let mut viewer = PtyChild(pair.slave.spawn_command(command).unwrap());
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().unwrap();
    let mut writer = pair.master.take_writer().unwrap();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        while let Ok(size) = reader.read(&mut buffer) {
            if size == 0 || tx.send(buffer[..size].to_vec()).is_err() {
                break;
            }
        }
    });
    let mut parser = vt100::Parser::new(24, 100, 0);
    let wait_for = |needle: &str, parser: &mut vt100::Parser| {
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            if let Ok(bytes) = rx.recv_timeout(Duration::from_millis(100)) {
                parser.process(&bytes);
            }
            if parser.screen().contents().contains(needle) {
                return;
            }
        }
        panic!("missing {needle:?}: {}", parser.screen().contents());
    };
    wait_for("agent-403-pty", &mut parser);
    wait_for("subagent:worker", &mut parser);

    let proxy = Agents403Proxy::start(
        endpoint.parse().unwrap(),
        session_id.clone(),
        agent.agent_id.clone(),
    );
    proxied["endpoint"] = serde_json::json!(proxy.address.to_string());
    std::fs::write(&discovery, serde_json::to_vec(&proxied).unwrap()).unwrap();
    proxy.deny_details();
    let probe = blora_tui::daemon_client::DaemonClient::connect_with_token(
        proxy.address,
        Some(token.clone()),
    );
    assert!(
        matches!(
            probe.and_then(|client| client.list_agent_details(&session_id)),
            Err(blora_tui::daemon_client::DaemonClientError::Http { status: 403, .. })
        ),
        "the 403 proxy must reject the session agent details request"
    );
    send_to_pty(&mut writer, b"\x03");
    viewer.0.kill().unwrap();
    viewer.0.wait().unwrap();

    let pair = portable_pty::native_pty_system()
        .openpty(PtySize {
            rows: 24,
            cols: 100,
            pixel_width: 0,
            pixel_height: 0,
        })
        .unwrap();
    let mut command = CommandBuilder::new(&binary);
    command.arg("--home");
    command.arg(&home);
    command.arg("--workspace");
    command.arg(&workspace);
    command.args(["tui", "--backend", "daemon"]);
    command.env("TERM", "xterm-256color");
    viewer = PtyChild(pair.slave.spawn_command(command).unwrap());
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().unwrap();
    writer = pair.master.take_writer().unwrap();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        while let Ok(size) = reader.read(&mut buffer) {
            if size == 0 || tx.send(buffer[..size].to_vec()).is_err() {
                break;
            }
        }
    });
    let mut parser = vt100::Parser::new(24, 100, 0);
    let wait_for = |needle: &str, parser: &mut vt100::Parser| {
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            if let Ok(bytes) = rx.recv_timeout(Duration::from_millis(100)) {
                parser.process(&bytes);
            }
            if parser.screen().contents().contains(needle) {
                return;
            }
        }
        panic!("missing {needle:?}: {}", parser.screen().contents());
    };
    wait_for("agent-403-pty", &mut parser);
    wait_for("subagent:worker", &mut parser);
    std::thread::sleep(Duration::from_millis(250));
    send_to_pty(&mut writer, b"/agents all\r");
    wait_for("子代理 · 共享工作区", &mut parser);
    wait_for("HTTP 403", &mut parser);
    wait_for("worker  completed", &mut parser);
    wait_for("错误：Agents API 权限不足（HTTP 403）", &mut parser);
    proxy.deny_resume();
    send_to_pty(&mut writer, b"r");
    wait_for("错误：Agents API 权限不足（HTTP 403）", &mut parser);
    assert_eq!(proxy.resume_requests(), 0);
    let events: serde_json::Value = ureq::get(&format!(
        "http://{endpoint}/api/sessions/{session_id}/events/history"
    ))
    .set("Authorization", &format!("Bearer {token}"))
    .call()
    .unwrap()
    .into_json()
    .unwrap();
    assert!(
        !events["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|event| event["type"] == "subagent.resumed")
    );

    let detail_requests_before_retry = proxy.detail_requests();
    proxy.clear();
    let deadline = Instant::now() + Duration::from_secs(15);
    while proxy.detail_requests() <= detail_requests_before_retry {
        assert!(
            Instant::now() < deadline,
            "Agents panel did not refresh details after authorization recovered"
        );
        std::thread::sleep(Duration::from_millis(25));
    }
    wait_for("worker  completed", &mut parser);
    wait_for("Agents API 权限已恢复，可重试控制", &mut parser);
    send_to_pty(&mut writer, b"r");
    wait_for("恢复 prompt", &mut parser);
    send_to_pty(&mut writer, b"retry from the PTY\r");
    wait_for("恢复请求已提交", &mut parser);
    assert_eq!(proxy.resume_requests(), 1);
    let deadline = Instant::now() + Duration::from_secs(10);
    while !client
        .list_agent_details(&session_id)
        .unwrap()
        .iter()
        .any(|agent| agent.status == "completed")
    {
        assert!(Instant::now() < deadline, "retry resume did not complete");
        std::thread::sleep(Duration::from_millis(50));
    }

    viewer.0.kill().unwrap();
    viewer.0.wait().unwrap();
    drop(proxy);
    ureq::post(&format!("http://{endpoint}/daemon/stop"))
        .set("X-Blora-Daemon-Control", &token)
        .send_json(serde_json::json!({"stop_running":false}))
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while daemon.0.try_wait().unwrap().is_none() {
        assert!(Instant::now() < deadline, "daemon did not stop");
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[test]
#[ignore = "requires cargo build -p blora-cli; clicks the active sidebar row before another session"]
fn sidebar_click_after_active_row_still_switches_session() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let workspace = root.path().join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let binary = std::env::current_exe()
        .unwrap()
        .parent()
        .and_then(std::path::Path::parent)
        .unwrap()
        .join("blora");
    let mut daemon = DaemonChild(
        Command::new(&binary)
            .arg("--home")
            .arg(&home)
            .arg("--workspace")
            .arg(&workspace)
            .args(["daemon", "start", "--bind", "127.0.0.1:0"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap(),
    );
    let discovery = home.join("daemon.json");
    let deadline = Instant::now() + Duration::from_secs(15);
    while !discovery.is_file() {
        assert!(
            Instant::now() < deadline,
            "daemon did not publish discovery"
        );
        std::thread::sleep(Duration::from_millis(25));
    }
    let record: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&discovery).unwrap()).unwrap();
    let endpoint = record["endpoint"].as_str().unwrap().to_owned();
    let token = std::fs::read_to_string(home.join("daemon.control")).unwrap();
    for title in ["alpha-session", "beta-session"] {
        ureq::post(&format!("http://{endpoint}/api/sessions"))
            .set("Authorization", &format!("Bearer {token}"))
            .send_json(serde_json::json!({
                "title": title,
                "workspace": workspace.display().to_string()
            }))
            .unwrap();
    }

    let pair = portable_pty::native_pty_system()
        .openpty(PtySize {
            rows: 30,
            cols: 100,
            pixel_width: 0,
            pixel_height: 0,
        })
        .unwrap();
    let mut command = CommandBuilder::new(&binary);
    command.arg("--home");
    command.arg(&home);
    command.arg("--workspace");
    command.arg(&workspace);
    command.env("TERM", "xterm-256color");
    let mut viewer = pair.slave.spawn_command(command).unwrap();
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().unwrap();
    let mut writer = pair.master.take_writer().unwrap();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        while let Ok(size) = reader.read(&mut buffer) {
            if size == 0 || tx.send(buffer[..size].to_vec()).is_err() {
                break;
            }
        }
    });
    let mut parser = vt100::Parser::new(30, 100, 0);
    let drain = |parser: &mut vt100::Parser, duration: Duration| {
        let until = Instant::now() + duration;
        while let Some(left) = until.checked_duration_since(Instant::now()) {
            match rx.recv_timeout(left) {
                Ok(bytes) => parser.process(&bytes),
                Err(_) => break,
            }
        }
    };
    let wait_for = |needle: &str, parser: &mut vt100::Parser| {
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            drain(parser, Duration::from_millis(100));
            if parser.screen().contents().contains(needle) {
                return;
            }
        }
        panic!("missing {needle:?}:\n{}", parser.screen().contents());
    };
    let header = |parser: &vt100::Parser| {
        parser
            .screen()
            .contents()
            .lines()
            .next()
            .unwrap_or_default()
            .to_owned()
    };
    fn position(parser: &vt100::Parser, text: &str, nth: usize) -> (u16, u16) {
        let screen = parser.screen();
        let (rows, cols) = screen.size();
        let mut seen = 0usize;
        for row in 0..rows {
            for col in 0..cols {
                if screen
                    .contents_between(row, col, row, cols)
                    .starts_with(text)
                {
                    if seen == nth {
                        return (col, row);
                    }
                    seen += 1;
                }
            }
        }
        panic!("missing click target {text} #{nth}:\n{}", screen.contents());
    }
    let click = |writer: &mut Box<dyn Write + Send>, col: u16, row: u16| {
        let escape = format!(
            "\x1b[<0;{};{}M\x1b[<0;{};{}m",
            col + 1,
            row + 1,
            col + 1,
            row + 1
        );
        writer.write_all(escape.as_bytes()).unwrap();
        writer.flush().unwrap();
    };

    wait_for("beta-session", &mut parser);
    let title_deadline = Instant::now() + Duration::from_secs(15);
    loop {
        drain(&mut parser, Duration::from_millis(100));
        if header(&parser).contains("beta-session") {
            break;
        }
        assert!(
            Instant::now() < title_deadline,
            "header never showed beta-session:\n{}",
            parser.screen().contents()
        );
    }
    let before = header(&parser);
    // Click the already-active session first. This used to leave the UI in a
    // permanent switching state because the worker sent no reply at all.
    let (col, row) = position(&parser, "▸ beta-session", 0);
    click(&mut writer, col, row);
    drain(&mut parser, Duration::from_millis(800));
    // The next click must still switch sessions.
    let (col, row) = position(&parser, "alpha-session", 0);
    click(&mut writer, col, row);
    drain(&mut parser, Duration::from_secs(2));
    let after = header(&parser);
    eprintln!(
        "BEFORE: {before}\nAFTER: {after}\n{}",
        parser.screen().contents()
    );
    assert!(
        after.contains("alpha-session"),
        "sidebar click was ignored after selecting the active row: {after}"
    );
    viewer.kill().unwrap();
    ureq::post(&format!("http://{endpoint}/daemon/stop"))
        .set("X-Blora-Daemon-Control", &token)
        .send_json(serde_json::json!({"stop_running":false}))
        .ok();
    let _ = daemon.0.wait();
}

fn send_to_pty(writer: &mut Box<dyn Write + Send>, bytes: &[u8]) {
    writer.write_all(bytes).unwrap();
    writer.flush().unwrap();
}
