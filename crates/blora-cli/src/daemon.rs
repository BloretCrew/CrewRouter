// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::fs::{File, OpenOptions};
use std::io;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

const PROTOCOL_VERSION: u32 = 1;

pub(super) fn supervise(
    home: &Path,
    workspace: Option<&Path>,
    bind: &str,
    max_restarts: u32,
) -> Result<(), Box<dyn std::error::Error>> {
    let address: SocketAddr = bind.parse()?;
    if !address.ip().is_loopback() {
        return Err("daemon supervisor only supports loopback addresses".into());
    }
    let executable = std::env::current_exe()?;
    let mut restarts = 0u32;
    loop {
        let mut command = std::process::Command::new(&executable);
        command.arg("--home").arg(home);
        if let Some(workspace) = workspace {
            command.arg("--workspace").arg(workspace);
        }
        command.args(["daemon", "start", "--bind", bind]);
        let status = command.status()?;
        if status.success() {
            eprintln!("supervised daemon exited normally; supervisor stopping");
            return Ok(());
        }
        let deadline = std::time::Instant::now() + Duration::from_secs(35);
        let owner = loop {
            match acquire_exclusive_home(home) {
                Ok(owner) => break owner,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    if std::time::Instant::now() >= deadline {
                        return Err("daemon exited but did not release its home lock".into());
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                Err(error) => return Err(error.into()),
            }
        };
        for stale in ["daemon.json", "daemon.control"] {
            let path = home.join(stale);
            match std::fs::symlink_metadata(&path) {
                Ok(_) => std::fs::remove_file(path)?,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        drop(owner);

        if max_restarts > 0 && restarts >= max_restarts {
            return Err(format!(
                "daemon exited unexpectedly ({status}); restart limit {max_restarts} reached"
            )
            .into());
        }
        restarts = restarts.saturating_add(1);
        let exponent = restarts.saturating_sub(1).min(6);
        let delay = Duration::from_millis(250u64.saturating_mul(1u64 << exponent))
            .min(Duration::from_secs(10));
        eprintln!("daemon exited unexpectedly ({status}); restart {restarts} in {delay:?}");
        std::thread::sleep(delay);
    }
}

#[cfg(any(unix, windows))]
struct BackgroundChild(Option<std::process::Child>);

#[cfg(any(unix, windows))]
impl BackgroundChild {
    fn terminate(&mut self) -> io::Result<Option<std::process::ExitStatus>> {
        let Some(mut child) = self.0.take() else {
            return Ok(None);
        };
        child.kill()?;
        child.wait().map(Some)
    }
}

#[cfg(any(unix, windows))]
impl Drop for BackgroundChild {
    fn drop(&mut self) {
        let _ = self.terminate();
    }
}

#[cfg(any(unix, windows))]
pub(super) fn start_background(
    home: &Path,
    workspace: Option<&Path>,
    bind: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(unix)]
    use std::os::unix::process::CommandExt;
    #[cfg(windows)]
    use std::os::windows::process::CommandExt;
    let address: SocketAddr = bind.parse()?;
    if !address.ip().is_loopback() {
        return Err("background daemon only supports loopback addresses".into());
    }
    if read_discovery(home)?.is_some() {
        return Err("daemon is already running".into());
    }
    let executable = std::env::current_exe()?;
    let mut command = std::process::Command::new(executable);
    command
        .arg("--home")
        .arg(home)
        .arg("daemon")
        .arg("start")
        .arg("--bind")
        .arg(bind)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    {
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        command.creation_flags(DETACHED_PROCESS);
    }
    if let Some(workspace) = workspace {
        command.arg("--workspace").arg(workspace);
    }
    let mut child = BackgroundChild(Some(command.spawn()?));
    // Database migration and startup-lock recovery can legitimately take
    // longer than ten seconds on a large home; killing the child early would
    // make every following launch fail the same way.
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(status) = child.0.as_mut().unwrap().try_wait()? {
            child.0.take();
            return Err(format!("background daemon exited during startup: {status}").into());
        }
        if let Some((endpoint, pid)) = read_discovery(home)?
            && pid == child.0.as_ref().unwrap().id()
            && verify_health(endpoint).is_ok()
        {
            println!("daemon started in background (pid {pid}) at http://{endpoint}");
            child.0.take();
            return Ok(());
        }
        if std::time::Instant::now() >= deadline {
            return Err("background daemon did not become healthy within 30 seconds".into());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

pub(crate) fn connect_required(
    home: &Path,
) -> Result<blora_tui::daemon_client::DaemonClient, Box<dyn std::error::Error>> {
    if read_discovery(home)?.is_none() {
        return Err(
            "daemon is not running; daemon-only session command will not open local Runtime".into(),
        );
    }
    Ok(blora_tui::daemon_client::DaemonClient::connect_discovered(
        home,
    )?)
}

pub(super) fn status(home: &Path, json: bool) -> Result<(), Box<dyn std::error::Error>> {
    let Some((endpoint, pid)) = read_discovery(home)? else {
        println!("daemon is not running");
        return Err("no daemon discovery record".into());
    };
    let client = connect_required(home)?;
    let mut status = client.daemon_status()?;
    let replaced = running_executable_was_replaced(pid);
    if replaced {
        status["binary_replaced"] = serde_json::json!(true);
    }
    println!("{}", format_status(&status, endpoint, pid, json)?);
    if replaced {
        eprintln!(
            "warning: the running daemon was started from a binary that has since been replaced; \
             stop and restart the daemon to apply the rebuilt code"
        );
    }
    Ok(())
}

fn executable_path_is_replaced(path: &Path) -> bool {
    path.to_string_lossy().ends_with(" (deleted)")
}

#[cfg(unix)]
fn running_executable_was_replaced(pid: u32) -> bool {
    std::fs::read_link(format!("/proc/{pid}/exe"))
        .map(|path| executable_path_is_replaced(&path))
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn running_executable_was_replaced(_pid: u32) -> bool {
    false
}

pub(super) fn ensure_running(
    home: &Path,
    workspace: Option<&Path>,
) -> Result<blora_tui::daemon_client::DaemonClient, Box<dyn std::error::Error>> {
    if read_discovery(home)?.is_some() {
        return connect_required(home);
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    let mut attempts = 0u32;
    let mut last_start_error: Option<String> = None;
    loop {
        // Wait until no daemon or Runtime owns the home lock. Another client
        // may publish discovery meanwhile; adopt it instead of starting a
        // second daemon.
        loop {
            if read_discovery(home)?.is_some() {
                return connect_required(home);
            }
            match ensure_home_unlocked(home) {
                Ok(()) => break,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                Err(error) => return Err(error.into()),
            }
            if std::time::Instant::now() >= deadline {
                return Err(
                    "BLORA_HOME is locked, but its daemon did not publish readiness".into(),
                );
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        if std::time::Instant::now() >= deadline {
            return Err(last_start_error
                .unwrap_or_else(|| "daemon did not publish readiness".to_owned())
                .into());
        }
        if attempts >= 2 {
            return Err(last_start_error
                .unwrap_or_else(|| "daemon exited before clients could connect".to_owned())
                .into());
        }
        attempts += 1;
        if let Err(error) = start_background(home, workspace, "127.0.0.1:0") {
            // A concurrently starting client, or a previous daemon that is
            // still shutting down, can win the home lock after the initial
            // discovery check. Keep watching for its discovery record and
            // retry once the lock frees instead of surfacing a transient race
            // as a startup failure.
            last_start_error = Some(error.to_string());
            continue;
        }
        if read_discovery(home)?.is_some() {
            return connect_required(home);
        }
    }
}

#[cfg(all(test, unix))]
mod background_tests {
    use super::BackgroundChild;

    #[test]
    fn child_guard_kills_and_reaps_unhealthy_child() {
        let child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn test child");
        let mut guard = BackgroundChild(Some(child));
        let status = guard.terminate().unwrap().unwrap();
        assert!(!status.success(), "terminated child unexpectedly succeeded");
        assert!(guard.0.is_none());
    }
}

#[cfg(not(any(unix, windows)))]
pub(super) fn start_background(
    _home: &Path,
    _workspace: Option<&Path>,
    _bind: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    Err("background daemon start requires Unix or Windows".into())
}

pub(super) fn format_status(
    status: &serde_json::Value,
    endpoint: SocketAddr,
    pid: u32,
    json: bool,
) -> Result<String, serde_json::Error> {
    if json {
        let mut status = status.clone();
        status["endpoint"] = serde_json::json!(endpoint.to_string());
        status["pid"] = serde_json::json!(pid);
        serde_json::to_string_pretty(&status)
    } else {
        let mut output = format!("daemon is ready (pid {pid}) at http://{endpoint}");
        for session in status["active_sessions"].as_array().into_iter().flatten() {
            output.push_str(&format!(
                "\n  {}: {}",
                session["session_id"].as_str().unwrap_or_default(),
                session["status"].as_str().unwrap_or_default()
            ));
        }
        for request in status["interrupted_requests"]
            .as_array()
            .into_iter()
            .flatten()
        {
            output.push_str(&format!(
                "\n  {}: interrupted request {}",
                request["session_id"].as_str().unwrap_or_default(),
                request["request_id"].as_str().unwrap_or_default()
            ));
        }
        Ok(output)
    }
}

pub(super) fn verify_health(
    endpoint: SocketAddr,
) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let response = ureq::get(&format!("http://{endpoint}/health"))
        .timeout(Duration::from_secs(1))
        .call()?;
    let health: serde_json::Value = response.into_json()?;
    if health["service"] != "blora-daemon" || health["status"] != "ready" {
        return Err("discovered endpoint is not a ready Blora daemon".into());
    }
    if health["protocol_version"].as_u64() != Some(1) {
        return Err("daemon protocol version mismatch".into());
    }
    Ok(health)
}

pub(super) fn shutdown_complete(home: &Path) -> io::Result<bool> {
    if read_discovery(home)?.is_some() {
        return Ok(false);
    }
    match ensure_home_unlocked(home) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(false),
        Err(error) => Err(error),
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct Discovery {
    pid: u32,
    endpoint: String,
    protocol_version: u32,
    #[serde(default)]
    instance_id: Option<uuid::Uuid>,
}

struct DiscoveryPublishGuard {
    paths: Vec<PathBuf>,
    committed: bool,
}

impl DiscoveryPublishGuard {
    fn new(paths: Vec<PathBuf>) -> Self {
        Self {
            paths,
            committed: false,
        }
    }

    fn commit(&mut self) {
        self.committed = true;
    }
}

impl Drop for DiscoveryPublishGuard {
    fn drop(&mut self) {
        if !self.committed {
            for path in &self.paths {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

#[derive(Debug)]
pub struct DaemonLock {
    _owner: HomeLockGuard,
    discovery_path: PathBuf,
    control_path: PathBuf,
}

impl DaemonLock {
    #[cfg(test)]
    pub fn acquire(home: &Path, endpoint: SocketAddr) -> io::Result<Self> {
        Self::publish(
            acquire_exclusive_home(home)?,
            home,
            endpoint,
            uuid::Uuid::new_v4(),
            &uuid::Uuid::new_v4().to_string(),
        )
    }

    pub fn publish(
        owner: HomeLockGuard,
        home: &Path,
        endpoint: SocketAddr,
        instance_id: uuid::Uuid,
        control_token: &str,
    ) -> io::Result<Self> {
        let control_path = home.join("daemon.control");
        let discovery_path = home.join("daemon.json");
        let publish_id = uuid::Uuid::new_v4();
        let control_temp = home.join(format!("daemon.control.{publish_id}.tmp"));
        let temp_path = home.join(format!("daemon.{publish_id}.tmp"));
        let mut publish_guard = DiscoveryPublishGuard::new(vec![
            control_path.clone(),
            discovery_path.clone(),
            control_temp.clone(),
            temp_path.clone(),
        ]);
        write_private_file(&control_temp, control_token.as_bytes())?;
        std::fs::rename(&control_temp, &control_path)?;
        let _ = std::fs::remove_file(&discovery_path);
        let record = Discovery {
            pid: std::process::id(),
            endpoint: endpoint.to_string(),
            protocol_version: PROTOCOL_VERSION,
            instance_id: Some(instance_id),
        };
        let bytes = serde_json::to_vec(&record).map_err(io::Error::other)?;
        {
            let mut temp = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&temp_path)?;
            restrict_permissions(&temp_path)?;
            use std::io::Write;
            temp.write_all(&bytes)?;
            temp.sync_all()?;
        }
        std::fs::rename(&temp_path, &discovery_path)?;
        publish_guard.commit();
        Ok(Self {
            _owner: owner,
            discovery_path,
            control_path,
        })
    }
}

impl Drop for DaemonLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.discovery_path);
        let _ = std::fs::remove_file(&self.control_path);
    }
}

#[derive(Debug)]
pub struct HomeLockGuard {
    _file: File,
}

impl Drop for HomeLockGuard {
    fn drop(&mut self) {
        let _ = fs4::FileExt::unlock(&self._file);
    }
}

pub fn acquire_exclusive_home(home: &Path) -> io::Result<HomeLockGuard> {
    std::fs::create_dir_all(home)?;
    restrict_permissions(home)?;
    let path = home.join("daemon.lock");
    match std::fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "daemon lock must be a regular non-symlink file",
            ));
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)?;
    restrict_permissions(&home.join("daemon.lock"))?;
    use fs4::FileExt;
    FileExt::try_lock(&file).map_err(|error| match error {
        fs4::TryLockError::WouldBlock => io::Error::new(
            io::ErrorKind::WouldBlock,
            "a daemon or Runtime owns this BLORA_HOME",
        ),
        fs4::TryLockError::Error(error) => error,
    })?;
    Ok(HomeLockGuard { _file: file })
}

pub fn ensure_home_unlocked(home: &Path) -> io::Result<()> {
    let lock_path = home.join("daemon.lock");
    let metadata = match std::fs::symlink_metadata(&lock_path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "daemon lock must be a regular non-symlink file",
        ));
    }
    let file = OpenOptions::new().read(true).write(true).open(lock_path)?;
    use fs4::FileExt;
    match FileExt::try_lock(&file) {
        Ok(()) => Ok(()),
        Err(fs4::TryLockError::WouldBlock) => Err(io::Error::new(
            io::ErrorKind::WouldBlock,
            "the daemon owns this BLORA_HOME; use `blora daemon attach` or `blora daemon stop`",
        )),
        Err(fs4::TryLockError::Error(error)) => Err(error),
    }
}

#[cfg(all(test, windows))]
fn read_control_token(home: &Path) -> io::Result<String> {
    let path = home.join("daemon.control");
    let link_metadata = std::fs::symlink_metadata(&path)?;
    if link_metadata.file_type().is_symlink() || !link_metadata.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "daemon control token must be a regular non-symlink file",
        ));
    }
    let metadata = link_metadata;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o077 != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "daemon control token permissions are too broad",
            ));
        }
    }
    #[cfg(windows)]
    {
        let _ = metadata;
        blora_types::restrict_private_path(home, true)?;
        blora_types::restrict_private_path(&path, false)?;
    }
    std::fs::read_to_string(path)
}

fn write_private_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    use std::io::Write;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    restrict_permissions(path)
}

pub fn read_discovery(home: &Path) -> io::Result<Option<(SocketAddr, u32)>> {
    let path = home.join("daemon.json");
    let metadata = match std::fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "daemon discovery must be a regular non-symlink file",
        ));
    }
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let record: Discovery = serde_json::from_slice(&bytes).map_err(|error| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid daemon discovery: {error}"),
        )
    })?;
    if record.protocol_version != PROTOCOL_VERSION {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "daemon protocol version {} is unsupported",
                record.protocol_version
            ),
        ));
    }
    let endpoint: SocketAddr = record.endpoint.parse().map_err(io::Error::other)?;
    if !endpoint.ip().is_loopback() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "daemon discovery endpoint is not loopback",
        ));
    }
    if TcpStream::connect_timeout(&endpoint, Duration::from_millis(250)).is_err() {
        return Ok(None);
    }
    Ok(Some((endpoint, record.pid)))
}

fn restrict_permissions(path: &Path) -> io::Result<()> {
    let metadata = std::fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "private path must not be a symlink",
        ));
    }
    blora_types::restrict_private_path(path, metadata.is_dir())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    #[cfg(unix)]
    #[test]
    fn private_path_modes_are_restricted_by_kind() {
        let dir = tempfile::tempdir().unwrap();
        let private_dir = dir.path().join("private");
        std::fs::create_dir(&private_dir).unwrap();
        restrict_permissions(&private_dir).unwrap();
        let private_file = private_dir.join("token");
        write_private_file(&private_file, b"secret").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&private_dir)
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
            assert_eq!(
                std::fs::metadata(&private_file)
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn discovery_rejects_symlink() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("target.json");
        std::fs::write(
            &target,
            br#"{"pid":1,"endpoint":"127.0.0.1:8787","protocol_version":1}"#,
        )
        .unwrap();
        symlink(&target, dir.path().join("daemon.json")).unwrap();
        assert_eq!(
            read_discovery(dir.path()).unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
    }

    #[cfg(unix)]
    #[test]
    fn failed_discovery_publish_removes_control_token_and_releases_lock() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("daemon.json")).unwrap();
        let endpoint = "127.0.0.1:8787".parse().unwrap();
        assert!(DaemonLock::acquire(dir.path(), endpoint).is_err());
        assert!(dir.path().join("daemon.json").is_dir());
        assert!(!dir.path().join("daemon.control").exists());
        assert!(std::fs::read_dir(dir.path()).unwrap().all(|entry| {
            !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .ends_with(".tmp")
        }));
        assert!(acquire_exclusive_home(dir.path()).is_ok());
    }

    #[test]
    fn discovery_treats_unreachable_endpoint_as_stale() {
        let dir = tempfile::tempdir().unwrap();
        let endpoint: SocketAddr = "127.0.0.1:0".parse().unwrap();
        std::fs::write(
            dir.path().join("daemon.json"),
            serde_json::to_vec(&Discovery {
                pid: 123,
                endpoint: endpoint.to_string(),
                protocol_version: PROTOCOL_VERSION,
                instance_id: None,
            })
            .unwrap(),
        )
        .unwrap();
        assert!(read_discovery(dir.path()).unwrap().is_none());
        assert!(dir.path().join("daemon.json").exists());
    }

    #[test]
    fn discovery_rejects_non_loopback_and_wrong_protocol() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("daemon.json");
        std::fs::write(
            &path,
            br#"{"pid":1,"endpoint":"192.0.2.1:8787","protocol_version":1}"#,
        )
        .unwrap();
        assert_eq!(
            read_discovery(dir.path()).unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
        std::fs::write(
            &path,
            br#"{"pid":1,"endpoint":"127.0.0.1:8787","protocol_version":99}"#,
        )
        .unwrap();
        assert_eq!(
            read_discovery(dir.path()).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }

    #[cfg(windows)]
    #[test]
    fn daemon_home_and_control_token_have_protected_current_user_only_acl() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("daemon-home");
        std::fs::create_dir(&home).unwrap();
        restrict_permissions(&home).unwrap();
        let token = home.join("daemon.control");
        write_private_file(&token, b"private-token").unwrap();
        restrict_permissions(&token).unwrap();
        assert_eq!(read_control_token(&home).unwrap(), "private-token");

        let script = r#"$ErrorActionPreference = 'Stop'
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
foreach ($path in @($env:BLORA_TEST_HOME, $env:BLORA_TEST_TOKEN)) {
    $acl = Get-Acl -LiteralPath $path
    if (-not $acl.AreAccessRulesProtected) { exit 2 }
    $sids = @($acl.Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique)
    if ($sids.Count -ne 1 -or $sids[0] -ne $identity) { exit 3 }
}
"#;
        let result = std::process::Command::new("powershell.exe")
            .args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                script,
            ])
            .env("BLORA_TEST_HOME", &home)
            .env("BLORA_TEST_TOKEN", &token)
            .status()
            .unwrap();
        assert!(
            result.success(),
            "home or token ACL is not current-user-only"
        );
    }

    #[cfg(unix)]
    #[test]
    fn daemon_lock_rejects_symlinked_lock_file() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("target");
        std::fs::write(&target, "do not lock this file").unwrap();
        symlink(&target, dir.path().join("daemon.lock")).unwrap();
        let address = "127.0.0.1:8787".parse().unwrap();
        assert_eq!(
            DaemonLock::acquire(dir.path(), address).unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
        assert_eq!(
            std::fs::read_to_string(target).unwrap(),
            "do not lock this file"
        );
    }

    #[cfg(unix)]
    #[test]
    fn regular_cli_runtime_is_refused_while_daemon_holds_home_lock() {
        let dir = tempfile::tempdir().unwrap();
        let address = "127.0.0.1:8787".parse().unwrap();
        let lock = DaemonLock::acquire(dir.path(), address).unwrap();
        let open_runtime_store = || {
            blora_storage::SqliteStore::open_shared(
                dir.path().join("state.sqlite"),
                dir.path().join("daemon.lock"),
            )
        };
        match open_runtime_store() {
            Ok(_) => panic!("Runtime unexpectedly opened while daemon owns the home lock"),
            Err(error) => assert!(
                error.to_string().contains("operation would block"),
                "unexpected shared-lock error: {error}"
            ),
        }
        drop(lock);
        if let Err(error) = open_runtime_store() {
            panic!("Runtime could not acquire released daemon lock: {error}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn daemon_lock_serializes_instances_and_cleans_private_files() {
        let dir = tempfile::tempdir().unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let first = DaemonLock::acquire(dir.path(), address).unwrap();
        assert_eq!(
            DaemonLock::acquire(dir.path(), address).unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        assert_eq!(
            std::fs::metadata(dir.path().join("daemon.control"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(read_discovery(dir.path()).unwrap().unwrap().0, address);
        drop(first);
        assert!(read_discovery(dir.path()).unwrap().is_none());
        assert!(!dir.path().join("daemon.control").exists());
    }
}

#[cfg(test)]
mod status_tests {
    use super::format_status;
    use std::net::SocketAddr;

    #[test]
    fn formats_daemon_status_as_text_and_json() {
        let endpoint: SocketAddr = "127.0.0.1:8787".parse().unwrap();
        let status = serde_json::json!({
            "active_sessions": [{"session_id":"ses_one","status":"running"}],
            "interrupted_requests": [{"session_id":"ses_two","request_id":"req_one"}]
        });
        let text = format_status(&status, endpoint, 42, false).unwrap();
        assert!(text.contains("daemon is ready (pid 42) at http://127.0.0.1:8787"));
        assert!(text.contains("ses_one: running"));
        assert!(text.contains("ses_two: interrupted request req_one"));

        let json: serde_json::Value =
            serde_json::from_str(&format_status(&status, endpoint, 42, true).unwrap()).unwrap();
        assert_eq!(json["endpoint"], "127.0.0.1:8787");
        assert_eq!(json["pid"], 42);
        assert_eq!(json["active_sessions"], status["active_sessions"]);
    }

    #[test]
    fn detects_replaced_executable_paths() {
        assert!(super::executable_path_is_replaced(std::path::Path::new(
            "/opt/blora (deleted)"
        )));
        assert!(!super::executable_path_is_replaced(std::path::Path::new(
            "/opt/blora"
        )));
    }

    #[test]
    fn formats_missing_status_lists_as_empty() {
        let output = format_status(
            &serde_json::json!({}),
            "127.0.0.1:0".parse().unwrap(),
            1,
            false,
        )
        .unwrap();
        assert_eq!(output, "daemon is ready (pid 1) at http://127.0.0.1:0");
    }
}
