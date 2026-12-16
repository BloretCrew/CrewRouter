// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

#![cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64"),
    target_pointer_width = "64"
))]

#[path = "../src/sandbox.rs"]
mod sandbox;

use std::io::Write;
use std::process::{Command, Stdio};

use serde_json::{Value, json};

fn worker() -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_blora-agent-worker"));
    cmd.env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd
}

fn exchange(input: &[u8]) -> (bool, Vec<Value>) {
    let mut child = worker().spawn().unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let input = input.to_vec();
    // Drain stdout concurrently for large input or output.
    let sender = std::thread::spawn(move || stdin.write_all(&input));
    let output = child.wait_with_output().unwrap();
    let _ = sender.join().unwrap();
    assert!(
        output.stderr.is_empty(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let frames: Vec<Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(frames[0], json!({"type":"ready","protocol":1}));
    (output.status.success(), frames)
}

fn encoded(frames: &[Value]) -> Vec<u8> {
    frames
        .iter()
        .map(|frame| format!("{frame}\n"))
        .collect::<String>()
        .into_bytes()
}

fn start() -> Value {
    json!({"type":"start","protocol":1,"model":"fixture","systemPrompt":"private instruction","prompt":"question","maxTurns":2,
           "tools":[{"name":"declared","description":"example","inputSchema":{"type":"object"}}]})
}

#[test]
fn declared_tool_results_and_prior_turns_in_transcript() {
    let mut config = start();
    config["messages"] = json!([{"role":"user","content":"earlier question"},{"role":"assistant","content":"earlier answer"}]);
    let (ok, frames) = exchange(&encoded(&[
        config,
        json!({"type":"model_result","id":1,"toolCalls":[{"id":"test-call","name":"declared","input":{"a":1}}]}),
        json!({"type":"tool_result","id":2,"output":"result","isError":false}),
        json!({"type":"model_result","id":3,"text":"answer"}),
    ]));
    assert!(ok);
    let models: Vec<_> = frames
        .iter()
        .filter(|frame| frame["type"] == "model_request")
        .collect();
    assert_eq!(
        models[0]["messages"][0],
        json!({"role":"system","content":"private instruction"})
    );
    assert_eq!(models[1]["tools"], json!([]));
    assert_eq!(
        frames
            .iter()
            .find(|frame| frame["type"] == "tool_request")
            .unwrap(),
        &json!({"type":"tool_request","id":2,"name":"declared","input":{"a":1},"toolCallId":"test-call"})
    );
    let mut transcript = models[1]["messages"].as_array().unwrap()[1..].to_vec();
    assert_eq!(
        transcript.last().unwrap(),
        &json!({"role":"tool","content":"result","toolCallId":"test-call"})
    );
    transcript.push(json!({"role":"assistant","content":"answer"}));
    assert_eq!(
        frames.last().unwrap(),
        &json!({"type":"done","text":"answer","messages":transcript})
    );
}

#[test]
fn undeclared_call_rejects_entire_batch() {
    let (ok, frames) = exchange(&encoded(&[
        start(),
        json!({"type":"model_result","id":1,"toolCalls":[{"id":"one","name":"declared","input":{}},{"id":"two","name":"unknown","input":{}}]}),
    ]));
    assert!(!ok);
    assert!(frames.iter().all(|frame| frame["type"] != "tool_request"));
    assert_eq!(
        frames.last().unwrap()["message"],
        "model requested an undeclared tool"
    );
}

#[test]
fn rejects_invalid_history_and_oversized_input() {
    let mut config = start();
    config["messages"] = json!([{"role":"system","content":"unexpected"}]);
    let (ok, frames) = exchange(&encoded(&[config]));
    assert!(!ok);
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[1]["message"], "invalid prior transcript");
    let (ok, frames) = exchange(&vec![b'x'; 1024 * 1024 + 1]);
    assert!(!ok);
    assert_eq!(frames[1]["message"], "IPC frame exceeds 1 MiB");
}

#[test]
fn ambient_environment_prevents_readiness() {
    let output = worker()
        .env("SHOULD_NOT_BE_IN_WORKER", "fixture")
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
}

#[test]
#[allow(unsafe_code)]
fn sandbox_rejects_files_network_and_process_creation() {
    const PROBE: &str = "BLORA_WORKER_TEST_SANDBOX_PROBE";
    if std::env::var_os(PROBE).is_some() {
        sandbox::enter().unwrap();
        // SAFETY: this disposable subprocess owns its stdio, invokes only these
        // controlled kernel probes, and terminates immediately without teardown.
        unsafe {
            let denied = |retval: libc::c_int| {
                retval == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
            };
            let files = denied(libc::open(c"/dev/null".as_ptr(), libc::O_RDONLY));
            let net = denied(libc::socket(libc::AF_INET, libc::SOCK_STREAM, 0));
            let process = denied(libc::execve(
                c"/dev/null".as_ptr(),
                [std::ptr::null()].as_ptr(),
                [std::ptr::null()].as_ptr(),
            ));
            let fd = denied(libc::dup(1));
            libc::_exit(if files && net && process && fd { 0 } else { 19 });
        }
    }
    let output = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "sandbox_rejects_files_network_and_process_creation",
            "--nocapture",
        ])
        .env_clear()
        .env(PROBE, "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "status: {}; stdout: {}; stderr: {}",
        output.status,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}
