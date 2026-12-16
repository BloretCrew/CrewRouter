// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Bounded shell child-process execution with timeout and cancellation.

use std::io::{self, Read};
use std::process::{ExitStatus, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use blora_types::{BloraError, CancelToken, Result};

use crate::Isolation;

const MAX_OUTPUT_BYTES: usize = 200_000;
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);

enum ProcessEvent {
    Stdout(String),
    Stderr(String),
}

pub(super) fn run(
    isolation: &Isolation,
    workspace: &std::path::Path,
    command: &str,
    timeout: Option<Duration>,
    cancel: Option<&CancelToken>,
) -> Result<(String, bool)> {
    let timeout = timeout.unwrap_or(DEFAULT_TIMEOUT);
    if command.trim().is_empty() {
        return Err(BloraError::Exec("empty command".to_owned()));
    }
    if cancel.is_some_and(CancelToken::is_cancelled) {
        return Err(BloraError::Cancelled);
    }
    let mut command_builder = isolation.shell_command(workspace, command)?;
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command_builder.process_group(0);
    }
    command_builder
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut process = spawn(command_builder).map_err(BloraError::exec)?;
    let pid = process.id();
    let stdout = process.stdout();
    let stderr = process.stderr();
    let (tx, rx) = mpsc::channel();
    let stdout_tx = tx.clone();
    let stderr_tx = tx.clone();
    thread::spawn(move || {
        let _ = stdout_tx.send(ProcessEvent::Stdout(
            read_capped(stdout).unwrap_or_default(),
        ));
    });
    thread::spawn(move || {
        let _ = stderr_tx.send(ProcessEvent::Stderr(
            read_capped(stderr).unwrap_or_default(),
        ));
    });
    let process = Arc::new(Mutex::new(process));
    let started = Instant::now();
    let mut status = None;
    let mut stdout = None;
    let mut stderr = None;
    let (status, stdout, stderr) = loop {
        if cancel.is_some_and(CancelToken::is_cancelled) {
            stop_process_tree(&process, pid);
            return Err(BloraError::Cancelled);
        }
        let remaining = timeout.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            stop_process_tree(&process, pid);
            return Err(BloraError::Exec(format!(
                "command timed out after {}s",
                timeout.as_secs()
            )));
        }
        if status.is_none() {
            let observed = process
                .lock()
                .map_err(|_| BloraError::exec("process handle is poisoned"))?
                .try_wait();
            status = observed.map_err(BloraError::exec)?;
        }
        if let (Some(status), Some(stdout), Some(stderr)) = (status, &stdout, &stderr) {
            break (status, stdout, stderr);
        }
        let wait = remaining.min(Duration::from_millis(50));
        match rx.recv_timeout(wait) {
            Ok(ProcessEvent::Stdout(output)) => stdout = Some(output),
            Ok(ProcessEvent::Stderr(output)) => stderr = Some(output),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                stop_process_tree(&process, pid);
                return Err(BloraError::Exec(
                    "command output collection failed".to_owned(),
                ));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
    };
    let mut output = String::new();
    if !stdout.is_empty() {
        output.push_str(stdout);
    }
    if !stderr.is_empty() {
        if !output.is_empty() {
            output.push('\n');
        }
        output.push_str("stderr:\n");
        output.push_str(stderr);
    }
    let success = status.success();
    if !success {
        output.push_str(&format!("\nexit {}", status.code().unwrap_or(-1)));
    }
    if output.is_empty() {
        output = "(no output)".to_owned();
    }
    Ok((output, success))
}

#[cfg(windows)]
struct SpawnedProcess {
    child: Box<dyn process_wrap::std::ChildWrapper>,
}

#[cfg(windows)]
impl SpawnedProcess {
    fn id(&self) -> u32 {
        self.child.id()
    }

    fn stdout(&mut self) -> Option<std::process::ChildStdout> {
        self.child.stdout().take()
    }

    fn stderr(&mut self) -> Option<std::process::ChildStderr> {
        self.child.stderr().take()
    }

    fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.child.try_wait()
    }

    fn kill_tree(&mut self) -> io::Result<()> {
        self.child.start_kill()
    }
}

#[cfg(not(windows))]
struct SpawnedProcess {
    child: std::process::Child,
}

#[cfg(not(windows))]
impl SpawnedProcess {
    fn id(&self) -> u32 {
        self.child.id()
    }

    fn stdout(&mut self) -> Option<std::process::ChildStdout> {
        self.child.stdout.take()
    }

    fn stderr(&mut self) -> Option<std::process::ChildStderr> {
        self.child.stderr.take()
    }

    fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.child.try_wait()
    }
}

#[cfg(not(windows))]
fn spawn(mut command: std::process::Command) -> io::Result<SpawnedProcess> {
    Ok(SpawnedProcess {
        child: command.spawn()?,
    })
}

#[cfg(windows)]
fn spawn(command: std::process::Command) -> io::Result<SpawnedProcess> {
    use process_wrap::std::{CommandWrap, CreationFlags, JobObject};
    use windows::Win32::System::Threading::{CREATE_NO_WINDOW, PROCESS_CREATION_FLAGS};

    let mut wrapped = CommandWrap::from(command);
    wrapped
        .wrap(CreationFlags(PROCESS_CREATION_FLAGS(CREATE_NO_WINDOW.0)))
        .wrap(JobObject);
    let child = wrapped.spawn()?;
    Ok(SpawnedProcess { child })
}

fn stop_process_tree(_process: &Arc<Mutex<SpawnedProcess>>, pid: u32) {
    #[cfg(unix)]
    {
        // The group can still hold the pipes after the shell has exited.
        let _ = crate::host::command("kill")
            .args(["-KILL", "--", &format!("-{pid}")])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(windows)]
    if let Ok(mut process) = _process.lock() {
        let _ = process
            .kill_tree()
            .or_else(|_| crate::host::terminate_pid(pid).map(|_| ()));
    }
}

fn read_capped<R: Read>(reader: Option<R>) -> Result<String> {
    let Some(mut reader) = reader else {
        return Ok(String::new());
    };
    let mut buffer = Vec::new();
    (&mut reader)
        .take((MAX_OUTPUT_BYTES + 1) as u64)
        .read_to_end(&mut buffer)
        .map_err(BloraError::exec)?;
    if buffer.len() > MAX_OUTPUT_BYTES {
        io::copy(&mut reader, &mut io::sink()).map_err(BloraError::exec)?;
        buffer.truncate(MAX_OUTPUT_BYTES);
        buffer.extend_from_slice(b"\n... truncated ...");
    }
    Ok(String::from_utf8_lossy(&buffer).into_owned())
}
