// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Background process tracking with captured output.
//!
//! Every background shell gets a durable log file under
//! `.blora/processes/<id>.log`. The log is the source of truth for
//! `process output`; the in-memory record only keeps live handles.

use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::ChildStdin;
#[cfg(not(windows))]
use std::process::Stdio;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use blora_types::{BloraError, Result, SessionId};

use crate::LocalBackend;
use crate::host::terminate_pid;

#[cfg(windows)]
type WindowsProcess = Arc<Mutex<Box<dyn process_wrap::std::ChildWrapper>>>;

const MAX_OUTPUT_BYTES: usize = 256 * 1024;

/// A read-only view of one tracked process.
#[derive(Clone, Debug)]
pub struct ProcessInfo {
    pub id: String,
    pub pid: u32,
    pub command: String,
    pub status: String,
    pub log_path: String,
}

#[derive(Debug)]
struct ProcessRecord {
    session: Option<SessionId>,
    id: String,
    pid: u32,
    command: String,
    status: String,
    log_path: PathBuf,
    stdin: Option<ChildStdin>,
    exit_code: Option<i32>,
    #[cfg(windows)]
    handle: Option<WindowsProcess>,
}

type SharedRecord = Arc<Mutex<ProcessRecord>>;

fn registry() -> &'static Mutex<BTreeMap<String, SharedRecord>> {
    static REGISTRY: OnceLock<Mutex<BTreeMap<String, SharedRecord>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(BTreeMap::new()))
}

fn lock_registry() -> MutexGuard<'static, BTreeMap<String, SharedRecord>> {
    registry()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn record_for(key: &str) -> Option<SharedRecord> {
    let registry = lock_registry();
    if let Some(record) = registry.get(key) {
        return Some(record.clone());
    }
    registry
        .values()
        .find(|record| {
            record
                .lock()
                .map(|r| r.pid.to_string() == key)
                .unwrap_or(false)
        })
        .cloned()
}

pub fn process_infos() -> Vec<ProcessInfo> {
    filtered_infos(None)
}

pub fn session_process_infos(session: &SessionId) -> Vec<ProcessInfo> {
    filtered_infos(Some(session))
}

fn filtered_infos(owner: Option<&SessionId>) -> Vec<ProcessInfo> {
    let registry = lock_registry();
    registry
        .values()
        .filter_map(|record| {
            let record = record.lock().ok()?;
            owner
                .is_none_or(|id| record.session.as_ref() == Some(id))
                .then(|| format_info(&record))
        })
        .collect()
}

// Scoped callers must use the exact opaque key, never a PID alias. Keep the
// checked Arc through the operation instead of repeating a global lookup.
fn session_record(session: &SessionId, key: &str) -> Option<SharedRecord> {
    let record = lock_registry().get(key)?.clone();
    let owned = record.lock().ok()?.session.as_ref() == Some(session);
    owned.then_some(record)
}

pub fn session_process_info(session: &SessionId, key: &str) -> Option<ProcessInfo> {
    let record = session_record(session, key)?;
    Some(format_info(&*record.lock().ok()?))
}

pub fn kill_session_process(session: &SessionId, key: &str) -> Option<Result<String>> {
    Some(kill_record(key, session_record(session, key)?))
}

pub fn kill_process(key: &str) -> Result<String> {
    let record =
        record_for(key).ok_or_else(|| BloraError::Policy(format!("unknown process: {key}")))?;
    kill_record(key, record)
}

fn kill_record(key: &str, record: SharedRecord) -> Result<String> {
    let mut record_guard = record
        .lock()
        .map_err(|_| BloraError::Exec("process record is poisoned".to_owned()))?;
    if record_guard.status != "running" {
        return Err(BloraError::Exec("process is not running".into()));
    }
    let pid = record_guard.pid;
    #[cfg(windows)]
    let process_handle = record_guard.handle.clone();

    #[cfg(windows)]
    if let Some(handle) = process_handle {
        handle
            .lock()
            .map_err(|_| BloraError::Exec("process handle is poisoned".to_owned()))?
            .start_kill()
            .map_err(BloraError::exec)?;
    } else {
        terminate_pid(pid).map_err(BloraError::exec)?;
    }
    #[cfg(not(windows))]
    let status = terminate_pid(pid).map_err(BloraError::exec)?;

    #[cfg(windows)]
    let killed = true;
    #[cfg(not(windows))]
    let killed = status.success();
    if killed {
        record_guard.status = "killed".to_owned();
        Ok(format!("killed {key} (pid {pid})"))
    } else {
        Err(BloraError::Exec(format!("kill {key} failed")))
    }
}

impl LocalBackend {
    pub fn shell_background(&self, command: &str) -> Result<String> {
        self.policy().require(
            self.policy().shell_command(command),
            &format!("shell {command}"),
        )?;
        self.spawn_background_unchecked(command)
    }

    pub(crate) fn spawn_background_unchecked(&self, command: &str) -> Result<String> {
        if command.trim().is_empty() {
            return Err(BloraError::Exec("empty command".to_owned()));
        }
        let command_builder = self
            .isolation()
            .shell_command(self.policy().workspace(), command)?;
        let log_dir = self.policy().workspace().join(".blora/processes");
        std::fs::create_dir_all(&log_dir).map_err(BloraError::exec)?;
        // PID reuse must not alias earlier jobs or append to another session's log.
        let id = blora_types::ProcessId::generate().to_string();
        let log_path = log_dir.join(format!("{id}.log"));
        let file = OpenOptions::new()
            .create_new(true)
            .append(true)
            .open(&log_path)
            .map_err(BloraError::exec)?;
        let log = Arc::new(Mutex::new(file));
        #[cfg(not(windows))]
        let mut command_builder = command_builder;
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command_builder.process_group(0);
        }
        #[cfg(windows)]
        {
            use process_wrap::std::{CommandWrap, JobObject};
            let mut wrapped = CommandWrap::from(command_builder);
            wrapped
                .wrap(process_wrap::std::CreationFlags(
                    windows::Win32::System::Threading::PROCESS_CREATION_FLAGS(
                        windows::Win32::System::Threading::CREATE_NO_WINDOW.0,
                    ),
                ))
                .wrap(JobObject);
            let mut child = wrapped.spawn().map_err(BloraError::exec)?;
            let pid = child.id();
            let stdin = child.stdin().take();
            let stdout = child.stdout().take();
            let stderr = child.stderr().take();
            let handle = Arc::new(Mutex::new(child));
            let record = Arc::new(Mutex::new(ProcessRecord {
                session: self.process_session.clone(),
                id: id.clone(),
                pid,
                command: command.to_owned(),
                status: "running".to_owned(),
                log_path: log_path.clone(),
                stdin,
                exit_code: None,
                handle: Some(handle.clone()),
            }));
            lock_registry().insert(id.clone(), record.clone());
            if let Some(stdout) = stdout {
                let log = log.clone();
                thread::spawn(move || pump(stdout, log, None));
            }
            if let Some(stderr) = stderr {
                let log = log.clone();
                thread::spawn(move || pump(stderr, log, Some("[stderr] ")));
            }
            let waiter = record.clone();
            thread::spawn(move || {
                let status = loop {
                    let observed = handle
                        .lock()
                        .map_err(|_| std::io::Error::other("process handle is poisoned"))
                        .and_then(|mut child| child.try_wait());
                    match observed {
                        Ok(Some(status)) => break Ok(status),
                        Ok(None) => thread::sleep(Duration::from_millis(50)),
                        Err(error) => break Err(error),
                    }
                };
                if let Ok(mut record) = waiter.lock() {
                    if record.status == "killed" {
                        return;
                    }
                    match status {
                        Ok(code) => {
                            record.exit_code = code.code();
                            record.status = if code.success() {
                                "exited".to_owned()
                            } else {
                                format!("exit {}", code.code().unwrap_or(-1))
                            };
                        }
                        Err(err) => record.status = format!("error {err}"),
                    }
                }
            });
            return Ok(format!(
                "started process {id} (pid {pid}); output: {}",
                log_path.display()
            ));
        }
        #[cfg(not(windows))]
        {
            let mut child = command_builder
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(BloraError::exec)?;
            let pid = child.id();
            let stdin = child.stdin.take();
            let stdout = child.stdout.take();
            let stderr = child.stderr.take();
            let record = Arc::new(Mutex::new(ProcessRecord {
                session: self.process_session.clone(),
                id: id.clone(),
                pid,
                command: command.to_owned(),
                status: "running".to_owned(),
                log_path: log_path.clone(),
                stdin,
                exit_code: None,
            }));
            lock_registry().insert(id.clone(), record.clone());
            if let Some(stdout) = stdout {
                let log = log.clone();
                thread::spawn(move || pump(stdout, log, None));
            }
            if let Some(stderr) = stderr {
                let log = log.clone();
                thread::spawn(move || pump(stderr, log, Some("[stderr] ")));
            }
            let waiter = record.clone();
            thread::spawn(move || {
                // Reaping releases the PID. Serialize it with the running check
                // and signal so a stale record cannot kill a reused PID.
                loop {
                    let Ok(mut record) = waiter.lock() else {
                        return;
                    };
                    match child.try_wait() {
                        Ok(None) => {
                            drop(record);
                            thread::sleep(Duration::from_millis(50));
                            continue;
                        }
                        Ok(Some(_)) if record.status == "killed" => return,
                        Ok(Some(code)) => {
                            record.exit_code = code.code();
                            record.status = if code.success() {
                                "exited".to_owned()
                            } else {
                                format!("exit {}", code.code().unwrap_or(-1))
                            };
                        }
                        Err(err) => record.status = format!("error {err}"),
                    }
                    break;
                }
            });
            Ok(format!(
                "started process {id} (pid {pid}); output: {}",
                log_path.display()
            ))
        }
    }

    fn tracked_record(&self, key: &str) -> Result<SharedRecord> {
        let record = record_for(key).filter(|record| {
            self.process_session
                .as_ref()
                .is_none_or(|id| record.lock().is_ok_and(|r| r.session.as_ref() == Some(id)))
        });
        record.ok_or_else(|| BloraError::Policy(format!("unknown process: {key}")))
    }

    pub fn process_list(&self) -> Result<String> {
        self.policy()
            .require(self.policy().file_read(), "process_list")?;
        let processes = filtered_infos(self.process_session.as_ref());
        if processes.is_empty() {
            return Ok("(no tracked processes)".to_owned());
        }
        Ok(processes
            .into_iter()
            .map(|info| {
                format!(
                    "{}  pid {}  {}  {}\n  log: {}",
                    info.id, info.pid, info.status, info.command, info.log_path
                )
            })
            .collect::<Vec<_>>()
            .join("\n"))
    }

    /// Read output appended after `cursor`. The returned cursor is the next
    /// byte offset.
    pub fn process_output(
        &self,
        key: &str,
        cursor: usize,
        max_bytes: usize,
    ) -> Result<(String, usize, String)> {
        self.policy()
            .require(self.policy().file_read(), "process_output")?;
        let record = self.tracked_record(key)?;
        let (path, status, pid) = {
            let record = record
                .lock()
                .map_err(|_| BloraError::Exec("process record is poisoned".to_owned()))?;
            (record.log_path.clone(), record.status.clone(), record.pid)
        };
        let bytes = std::fs::read(&path).unwrap_or_default();
        let start = cursor.min(bytes.len());
        let end = start
            .saturating_add(max_bytes.clamp(1, MAX_OUTPUT_BYTES))
            .min(bytes.len());
        let text = String::from_utf8_lossy(&bytes[start..end]).into_owned();
        Ok((
            format!("process {key} (pid {pid}) status={status}\n{text}"),
            end,
            status,
        ))
    }

    /// Wait for a process to exit, or return its current status on timeout.
    pub fn process_wait(&self, key: &str, timeout: Duration) -> Result<String> {
        self.policy()
            .require(self.policy().file_read(), "process_wait")?;
        let record = self.tracked_record(key)?;
        let deadline = Instant::now() + timeout;
        loop {
            let status = record
                .lock()
                .map_err(|_| BloraError::Exec("process record is poisoned".to_owned()))?
                .status
                .clone();
            if status != "running" {
                return Ok(format!("process {key} {status}"));
            }
            if Instant::now() >= deadline {
                return Ok(format!("process {key} still running (timeout)"));
            }
            thread::sleep(Duration::from_millis(50));
        }
    }

    /// Write to a process's stdin. `close` drops the pipe after writing.
    pub fn process_stdin(&self, key: &str, data: &str, close: bool) -> Result<String> {
        self.policy()
            .require(self.policy().shell(), &format!("process_stdin {key}"))?;
        let record = self.tracked_record(key)?;
        let mut record = record
            .lock()
            .map_err(|_| BloraError::Exec("process record is poisoned".to_owned()))?;
        let stdin = record
            .stdin
            .as_mut()
            .ok_or_else(|| BloraError::Exec(format!("process {key} stdin is closed")))?;
        stdin.write_all(data.as_bytes()).map_err(BloraError::exec)?;
        stdin.flush().map_err(BloraError::exec)?;
        if close {
            record.stdin.take();
        }
        Ok(format!("wrote {} bytes to {key}", data.len()))
    }

    pub fn process_kill(&self, key: &str) -> Result<String> {
        self.policy()
            .require(self.policy().shell(), &format!("process_kill {key}"))?;
        kill_record(key, self.tracked_record(key)?)
    }
}

fn pump(mut reader: impl Read, log: Arc<Mutex<File>>, prefix: Option<&'static str>) {
    let mut buffer = [0u8; 8192];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => {
                if let Ok(mut log) = log.lock() {
                    if let Some(prefix) = prefix {
                        let _ = log.write_all(prefix.as_bytes());
                    }
                    let _ = log.write_all(&buffer[..read]);
                    let _ = log.flush();
                }
            }
            Err(_) => break,
        }
    }
}

fn format_info(record: &ProcessRecord) -> ProcessInfo {
    ProcessInfo {
        id: record.id.clone(),
        pid: record.pid,
        command: record.command.clone(),
        status: record.status.clone(),
        log_path: record.log_path.display().to_string(),
    }
}

#[cfg(test)]
mod tests {
    use crate::LocalBackend;
    use blora_policy::Policy;
    use std::time::Duration;

    #[test]
    fn captures_output_and_waits() {
        let dir = tempfile::tempdir().unwrap();
        let policy = Policy::new(dir.path(), true).unwrap();
        let backend = LocalBackend::new(policy);
        let started = backend
            .shell_background("printf 'one'; sleep 0.1; printf 'two'")
            .unwrap();
        let key = started
            .split_whitespace()
            .nth(2)
            .expect("process id")
            .to_owned();
        let waited = backend.process_wait(&key, Duration::from_secs(5)).unwrap();
        assert!(waited.contains("exited"), "{waited}");
        let (output, cursor, _) = backend.process_output(&key, 0, 64 * 1024).unwrap();
        assert!(output.contains("one"), "{output}");
        assert!(output.contains("two"), "{output}");
        let (_, next, _) = backend.process_output(&key, cursor, 64).unwrap();
        assert_eq!(cursor, next);
    }

    #[cfg(unix)]
    #[test]
    fn session_jobs_are_private_even_in_the_same_directory() {
        let dir = tempfile::tempdir().unwrap();
        let backend = LocalBackend::new(Policy::new(dir.path(), true).unwrap());
        let owner = blora_types::SessionId::generate();
        let other = blora_types::SessionId::generate();
        let started = backend
            .clone()
            .with_process_session(&owner)
            .shell_background("sleep 5")
            .unwrap();
        let key = started.split_whitespace().nth(2).unwrap();
        let info = super::session_process_info(&owner, key).unwrap();
        assert_eq!(super::session_process_infos(&owner).len(), 1);
        assert!(super::session_process_infos(&other).is_empty());
        assert!(super::session_process_info(&owner, &info.pid.to_string()).is_none());
        assert!(super::session_process_info(&other, key).is_none());
        assert!(super::kill_session_process(&other, key).is_none());
        let other_backend = backend.with_process_session(&other);
        assert!(!other_backend.process_list().unwrap().contains(key));
        assert!(other_backend.process_output(key, 0, 32).is_err());
        assert!(other_backend.process_kill(key).is_err());
        assert!(super::kill_session_process(&owner, key).unwrap().is_ok());
        assert!(super::kill_session_process(&owner, key).unwrap().is_err());
    }

    #[test]
    fn lists_and_kills() {
        let dir = tempfile::tempdir().unwrap();
        let policy = Policy::new(dir.path(), true).unwrap();
        let backend = LocalBackend::new(policy);
        let started = backend.shell_background("sleep 5").unwrap();
        assert!(started.contains("started process"));
        let key = started.split_whitespace().nth(2).unwrap().to_owned();
        assert!(backend.process_list().unwrap().contains(&key));
        backend.process_kill(&key).unwrap();
        assert!(
            backend
                .process_wait(&key, Duration::from_secs(2))
                .unwrap()
                .contains("killed")
        );
    }
}
