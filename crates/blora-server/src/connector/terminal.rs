// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Unix PTYs owned exclusively by one authenticated connector socket.

use super::rpc::is_safe_id;
use crate::{AppState, workbench};
use base64::{Engine, engine::general_purpose::STANDARD};
use blora_types::SessionId;
use nix::fcntl::{FcntlArg, OFlag, fcntl};
use nix::sys::signal::{Signal, killpg};
use nix::unistd::Pid;
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use uuid::Uuid;

const MAX_TERMINALS: usize = 4;
const MAX_INPUT: usize = 16 * 1024;
const MAX_PENDING: usize = 64 * 1024;
const IDLE: Duration = Duration::from_secs(15 * 60);
const LIFETIME: Duration = Duration::from_secs(4 * 3600);
type Failure = (&'static str, String);

fn invalid() -> Failure {
    ("invalid_request", "Invalid terminal parameters".into())
}
fn unavailable() -> Failure {
    ("terminal_unavailable", "Terminal unavailable".into())
}
fn size(params: &Value) -> Result<PtySize, Failure> {
    let dimension = |key: &str| {
        params[key]
            .as_u64()
            .filter(|v| (1..=500).contains(v))
            .map(|v| v as u16)
            .ok_or_else(invalid)
    };
    Ok(PtySize {
        cols: dimension("cols")?,
        rows: dimension("rows")?,
        ..Default::default()
    })
}

#[derive(Default)]
pub(super) struct Terminals(HashMap<String, Terminal>);

impl Terminals {
    pub(super) fn request(
        &mut self,
        app: &AppState,
        method: &str,
        params: &Value,
    ) -> Result<Value, Failure> {
        let fields = match method {
            "terminal.open" => 3,
            "terminal.input" => 3,
            "terminal.resize" => 4,
            "terminal.close" => 2,
            _ => return Err(invalid()),
        };
        if params.as_object().map(|obj| obj.len()) != Some(fields) {
            return Err(invalid());
        }
        let id = |key: &str| {
            params[key]
                .as_str()
                .filter(|v| is_safe_id(v))
                .ok_or_else(invalid)
        };
        let session = id("sessionId")?;
        let sid = SessionId::parse(session).map_err(|_| invalid())?;
        let workspace = workbench::session_workspace(app, &sid)
            .map_err(|_| ("session_not_found", "Session not found".into()))?;
        if method == "terminal.open" {
            let dimensions = size(params)?;
            if self.0.len() >= MAX_TERMINALS {
                return Err(("terminal_limit", "Terminal limit reached".into()));
            }
            let terminal_id = format!("pty_{}", Uuid::new_v4().simple());
            let terminal = Terminal::spawn(session, workspace, dimensions)?;
            tracing::info!(session, terminal_id, "connector terminal opened");
            self.0.insert(terminal_id.clone(), terminal);
            return Ok(json!({"terminalId":terminal_id}));
        }
        let terminal_id = id("terminalId")?;
        let term = self
            .0
            .get_mut(terminal_id)
            .filter(|t| {
                t.session == session
                    && t.workspace == workspace
                    && t.status.is_none()
                    && !t.expired()
            })
            .ok_or_else(|| ("terminal_not_found", "Terminal not found".into()))?;
        match method {
            "terminal.input" => {
                let data = params["data"]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= MAX_INPUT)
                    .ok_or_else(invalid)?;
                if term.pending.len() + data.len() > MAX_PENDING {
                    return Err(("terminal_busy", "Input queue full".into()));
                }
                term.pending.extend(data.as_bytes());
            }
            "terminal.resize" => term
                .master
                .resize(size(params)?)
                .map_err(|_| unavailable())?,
            "terminal.close" => term.stop(),
            _ => unreachable!(),
        }
        term.last_activity = Instant::now();
        Ok(json!({"ok":true}))
    }

    pub(super) fn poll(&mut self) -> Vec<Value> {
        let mut events = Vec::new();
        self.0.retain(|id, term| {
            if term.expired() { term.stop(); }
            if let Some(exit_code) = term.pump(id, &mut events) {
                tracing::info!(session = %term.session, terminal_id = %id, exit_code, "connector terminal exited");
                events.push(json!({"type":"event","event":"terminal.exit","payload":{"sessionId":term.session,"terminalId":id,"exitCode":exit_code}}));
                return false;
            }
            true
        });
        events
    }
}

struct Terminal {
    session: String,
    workspace: PathBuf,
    master: Box<dyn MasterPty + Send>,
    reader: Box<dyn Read + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
    pending: VecDeque<u8>,
    status: Option<u32>,
    opened: Instant,
    last_activity: Instant,
}

fn shell(workspace: &Path) -> CommandBuilder {
    let mut cmd = CommandBuilder::new("/bin/sh");
    cmd.arg("-i");
    cmd.env_clear();
    // portable-pty falls back to HOME if cwd disappears. Never use the daemon home.
    cmd.cwd(workspace);
    cmd.env("HOME", workspace);
    cmd.env("SHELL", "/bin/sh");
    cmd.env("PATH", "/usr/bin:/bin");
    cmd.env("TERM", "xterm-256color");
    cmd.env("LANG", "C.UTF-8");
    cmd.env("HISTFILE", "/dev/null");
    cmd
}

impl Terminal {
    fn spawn(session: &str, workspace: PathBuf, size: PtySize) -> Result<Self, Failure> {
        if !workspace.is_absolute() || !workspace.is_dir() || workspace.to_str().is_none() {
            return Err(unavailable());
        }
        let pair = native_pty_system()
            .openpty(size)
            .map_err(|_| unavailable())?;
        let master = pair.master;
        // Unix master clones share file status flags. Neither a silent shell nor a
        // blocked stdin can stall the socket heartbeat, shutdown or other sessions.
        let fd = master.as_raw_fd().ok_or_else(unavailable)?;
        let flags = fcntl(fd, FcntlArg::F_GETFL).map_err(|_| unavailable())?;
        fcntl(
            fd,
            FcntlArg::F_SETFL(OFlag::from_bits_retain(flags) | OFlag::O_NONBLOCK),
        )
        .map_err(|_| unavailable())?;
        let reader = master.try_clone_reader().map_err(|_| unavailable())?;
        let writer = master.take_writer().map_err(|_| unavailable())?;
        let child = pair
            .slave
            .spawn_command(shell(&workspace))
            .map_err(|_| unavailable())?;
        let opened = Instant::now();
        Ok(Self {
            session: session.to_owned(),
            workspace,
            master,
            reader,
            writer,
            child,
            pending: VecDeque::new(),
            status: None,
            opened,
            last_activity: opened,
        })
    }

    fn expired(&self) -> bool {
        self.last_activity.elapsed() >= IDLE || self.opened.elapsed() >= LIFETIME
    }

    fn stop(&mut self) {
        if self.status.is_some() {
            return;
        }
        // portable-pty creates a new session. The foreground job can be in a
        // different process group from its interactive shell.
        if let Some(group) = self.master.process_group_leader().filter(|&g| g > 1) {
            let _ = killpg(Pid::from_raw(group), Signal::SIGKILL);
        }
        let _ = self.child.kill();
        self.status = Some(self.child.wait().map_or(1, |s| s.exit_code()));
    }

    fn pump(&mut self, id: &str, events: &mut Vec<Value>) -> Option<u32> {
        if self.status.is_none() {
            match self.child.try_wait() {
                Ok(Some(s)) => self.status = Some(s.exit_code()),
                Err(_) => self.stop(),
                Ok(None) if !self.pending.is_empty() => match self
                    .writer
                    .write(self.pending.as_slices().0)
                {
                    Ok(0) => self.stop(),
                    Ok(n) => {
                        self.pending.drain(..n);
                    }
                    Err(e)
                        if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) =>
                    {
                        ()
                    }
                    Err(_) => self.stop(),
                },
                Ok(None) => (),
            }
        }
        // Leave excess output in the kernel PTY buffer for backpressure. Bound
        // even the final drain in case a background job keeps the slave open.
        let mut buf = [0; 8192];
        for _ in 0..8 {
            match self.reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => events.push(json!({"type":"event","event":"terminal.output","payload":{"sessionId":self.session,"terminalId":id,"data":STANDARD.encode(&buf[..n])}})),
                Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(_) => { self.stop(); break; }
            }
        }
        self.status
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        if self.status.is_none() {
            self.stop();
            tracing::info!(session = %self.session, "connector terminal disconnected");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_environment_is_allowlisted() {
        let cmd = shell(Path::new("/tmp"));
        let mut names: Vec<_> = cmd.iter_full_env_as_str().map(|(k, _)| k).collect();
        names.sort_unstable();
        assert_eq!(names, ["HISTFILE", "HOME", "LANG", "PATH", "SHELL", "TERM"]);
    }

    #[test]
    fn terminal_timeout_and_disconnect_reap_the_shell() {
        use nix::errno::Errno;
        use nix::sys::wait::{WaitPidFlag, waitpid};
        let dir = tempfile::tempdir().unwrap();
        for timeout in [true, false] {
            let mut terminals = Terminals::default();
            let mut terminal =
                Terminal::spawn("session", dir.path().to_owned(), PtySize::default()).unwrap();
            let pid = Pid::from_raw(terminal.child.process_id().unwrap() as i32);
            terminal.last_activity -= IDLE;
            terminals.0.insert("test".into(), terminal);
            if timeout {
                let events = terminals.poll();
                assert_eq!(events.last().unwrap()["event"], "terminal.exit");
                assert!(terminals.0.is_empty());
            }
            drop(terminals);
            assert_eq!(waitpid(pid, Some(WaitPidFlag::WNOHANG)), Err(Errno::ECHILD));
        }
    }
}
