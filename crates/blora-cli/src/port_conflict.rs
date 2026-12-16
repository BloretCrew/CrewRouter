// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Interactive handling for a Web port that is already in use.

use std::io::{IsTerminal, Write};
use std::net::SocketAddr;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Choice {
    Release,
    Random,
    OpenExisting,
}

/// Ask the operator what to do about `addr`. Non-interactive sessions keep the
/// documented default and use a random port.
pub(super) fn choose(addr: SocketAddr) -> Choice {
    if !std::io::stdin().is_terminal() {
        return Choice::Random;
    }
    let holder = listener_holder(addr.port());
    loop {
        eprintln!("Blora Agent web: {addr} 已被占用。");
        match &holder {
            Some(holder) => eprintln!("  占用进程：{} ({})", holder.pid, holder.name),
            None => eprintln!("  占用进程：无法识别（可能需要更高权限）"),
        }
        eprintln!("  1) 释放端口（结束占用进程）");
        eprintln!("  2) 随机端口（默认）");
        eprintln!("  3) 强行打开 http://{addr}");
        eprint!("请选择 [1/2/3，默认 2]: ");
        let _ = std::io::stderr().flush();

        let mut input = String::new();
        match std::io::stdin().read_line(&mut input) {
            Ok(0) | Err(_) => return Choice::Random,
            Ok(_) => match interpret(&input) {
                Some(choice) => return choice,
                None => eprintln!("无效选择，请输入 1、2 或 3。"),
            },
        }
    }
}

fn interpret(input: &str) -> Option<Choice> {
    match input.trim() {
        "" | "2" => Some(Choice::Random),
        "1" => Some(Choice::Release),
        "3" => Some(Choice::OpenExisting),
        _ => None,
    }
}

/// Terminate the process listening on `addr` and wait for it to exit.
pub(super) fn release(addr: SocketAddr) -> Result<u32, String> {
    let holder =
        listener_holder(addr.port()).ok_or_else(|| format!("无法识别占用 {addr} 的进程"))?;
    if holder.pid == std::process::id() {
        return Err("占用该端口的是当前进程".to_owned());
    }
    terminate(holder.pid).map_err(|error| format!("结束进程 {} 失败：{error}", holder.pid))?;
    if wait_for_exit(holder.pid, Duration::from_secs(2)) {
        return Ok(holder.pid);
    }
    force_terminate(holder.pid)
        .map_err(|error| format!("强制结束进程 {} 失败：{error}", holder.pid))?;
    if wait_for_exit(holder.pid, Duration::from_secs(2)) {
        Ok(holder.pid)
    } else {
        Err(format!("进程 {} 退出后端口仍被占用", holder.pid))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Holder {
    pub pid: u32,
    pub name: String,
}

fn wait_for_exit(pid: u32, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if !process_alive(pid) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    !process_alive(pid)
}

#[cfg(target_os = "linux")]
mod platform {
    use super::Holder;
    use std::collections::HashSet;
    use std::path::Path;

    pub(super) fn listener_holder(port: u16) -> Option<Holder> {
        let inodes = socket_inodes(port);
        if inodes.is_empty() {
            return None;
        }
        for entry in std::fs::read_dir("/proc").ok()?.flatten() {
            let Some(pid) = entry
                .file_name()
                .to_str()
                .and_then(|name| name.parse::<u32>().ok())
            else {
                continue;
            };
            let Ok(fds) = std::fs::read_dir(format!("/proc/{pid}/fd")) else {
                continue;
            };
            for fd in fds.flatten() {
                let Ok(target) = std::fs::read_link(fd.path()) else {
                    continue;
                };
                if let Some(inode) = socket_inode(&target) {
                    if inodes.contains(&inode) {
                        return Some(Holder {
                            pid,
                            name: process_name(pid),
                        });
                    }
                }
            }
        }
        None
    }

    fn socket_inodes(port: u16) -> HashSet<u64> {
        let mut inodes = HashSet::new();
        for table in ["/proc/net/tcp", "/proc/net/tcp6"] {
            let Ok(content) = std::fs::read_to_string(table) else {
                continue;
            };
            for line in content.lines().skip(1) {
                let fields: Vec<&str> = line.split_whitespace().collect();
                if fields.len() < 10 || fields[3] != "0A" {
                    continue;
                }
                let Some(port_hex) = fields[1].rsplit(':').next() else {
                    continue;
                };
                if u16::from_str_radix(port_hex, 16).ok() != Some(port) {
                    continue;
                }
                if let Ok(inode) = fields[9].parse::<u64>() {
                    inodes.insert(inode);
                }
            }
        }
        inodes
    }

    fn socket_inode(target: &Path) -> Option<u64> {
        target
            .to_str()?
            .strip_prefix("socket:[")?
            .strip_suffix(']')?
            .parse()
            .ok()
    }

    pub(super) fn process_name(pid: u32) -> String {
        std::fs::read_to_string(format!("/proc/{pid}/comm"))
            .map(|name| name.trim().to_owned())
            .ok()
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| "未知进程".to_owned())
    }

    pub(super) fn terminate(pid: u32) -> std::io::Result<()> {
        signal(pid, "-TERM")
    }

    pub(super) fn force_terminate(pid: u32) -> std::io::Result<()> {
        signal(pid, "-KILL")
    }

    fn signal(pid: u32, option: &str) -> std::io::Result<()> {
        let status = std::process::Command::new("kill")
            .arg(option)
            .arg(pid.to_string())
            .status()?;
        if status.success() {
            Ok(())
        } else {
            Err(std::io::Error::other(format!("kill {option} {pid} 失败")))
        }
    }

    pub(super) fn process_alive(pid: u32) -> bool {
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
            return false;
        };
        // A zombie has released its file descriptors and the port.
        let state = stat
            .rsplit(')')
            .next()
            .and_then(|rest| rest.split_whitespace().next());
        state != Some("Z")
    }
}

#[cfg(all(unix, not(target_os = "linux")))]
mod platform {
    use super::Holder;

    pub(super) fn listener_holder(port: u16) -> Option<Holder> {
        let output = std::process::Command::new("lsof")
            .args(["-nP", "-t", &format!("-iTCP:{port}"), "-sTCP:LISTEN"])
            .output()
            .ok()?;
        let pid = String::from_utf8_lossy(&output.stdout)
            .lines()
            .find_map(|line| line.trim().parse::<u32>().ok())?;
        let name = std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "comm="])
            .output()
            .ok()
            .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| "未知进程".to_owned());
        Some(Holder { pid, name })
    }

    pub(super) fn terminate(pid: u32) -> std::io::Result<()> {
        signal(pid, "-TERM")
    }

    pub(super) fn force_terminate(pid: u32) -> std::io::Result<()> {
        signal(pid, "-KILL")
    }

    fn signal(pid: u32, option: &str) -> std::io::Result<()> {
        let status = std::process::Command::new("kill")
            .arg(option)
            .arg(pid.to_string())
            .status()?;
        if status.success() {
            Ok(())
        } else {
            Err(std::io::Error::other(format!("kill {option} {pid} 失败")))
        }
    }

    pub(super) fn process_alive(pid: u32) -> bool {
        std::process::Command::new("kill")
            .arg("-0")
            .arg(pid.to_string())
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }
}

#[cfg(windows)]
mod platform {
    use super::Holder;

    pub(super) fn listener_holder(port: u16) -> Option<Holder> {
        let output = std::process::Command::new("netstat")
            .args(["-ano", "-p", "tcp"])
            .output()
            .ok()?;
        for line in String::from_utf8_lossy(&output.stdout).lines() {
            let fields: Vec<&str> = line.split_whitespace().collect();
            if fields.len() < 5
                || !fields[0].eq_ignore_ascii_case("TCP")
                || fields[3] != "LISTENING"
            {
                continue;
            }
            let local_port = fields[1]
                .rsplit(':')
                .next()
                .and_then(|value| value.parse::<u16>().ok());
            if local_port == Some(port) {
                if let Ok(pid) = fields[4].parse::<u32>() {
                    return Some(Holder {
                        pid,
                        name: process_name(pid),
                    });
                }
            }
        }
        None
    }

    fn process_name(pid: u32) -> String {
        std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
            .output()
            .ok()
            .map(|output| String::from_utf8_lossy(&output.stdout).to_string())
            .and_then(|text| {
                text.lines().next().and_then(|line| {
                    line.split(',')
                        .next()
                        .map(|name| name.trim_matches('"').to_owned())
                })
            })
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| "未知进程".to_owned())
    }

    pub(super) fn terminate(pid: u32) -> std::io::Result<()> {
        taskkill(pid, false)
    }

    pub(super) fn force_terminate(pid: u32) -> std::io::Result<()> {
        taskkill(pid, true)
    }

    fn taskkill(pid: u32, force: bool) -> std::io::Result<()> {
        let mut command = std::process::Command::new("taskkill");
        command.args(["/PID", &pid.to_string()]);
        if force {
            command.arg("/F");
        }
        let status = command.status()?;
        if status.success() {
            Ok(())
        } else {
            Err(std::io::Error::other(format!("taskkill {pid} 失败")))
        }
    }

    pub(super) fn process_alive(pid: u32) -> bool {
        std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
            .output()
            .map(|output| {
                String::from_utf8_lossy(&output.stdout)
                    .to_ascii_lowercase()
                    .contains(&pid.to_string())
            })
            .unwrap_or(false)
    }
}

use platform::{force_terminate, listener_holder, process_alive, terminate};

#[cfg(test)]
mod tests {
    use super::{Choice, Holder, interpret};

    #[test]
    fn choice_defaults_to_a_random_port() {
        assert_eq!(interpret(""), Some(Choice::Random));
        assert_eq!(interpret(" 2 \n"), Some(Choice::Random));
        assert_eq!(interpret("1"), Some(Choice::Release));
        assert_eq!(interpret("3"), Some(Choice::OpenExisting));
        assert_eq!(interpret("9"), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn finds_the_process_listening_on_a_port() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        assert_eq!(
            super::listener_holder(port),
            Some(Holder {
                pid: std::process::id(),
                name: super::platform::process_name(std::process::id()),
            })
        );
    }
}
