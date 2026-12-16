// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Coordinated OAuth access-token refresh.
//!
//! Refresh tokens rotate with server-side reuse detection, so two refreshes
//! racing on the same token can revoke the whole chain. Every refresh therefore
//! goes through a process-wide single-flight lock plus an exclusive file lock
//! (`crewrouter.json.lock`) and re-reads the credential from disk first.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use blora_types::{BloraError, Result};

use crate::{
    Connection, OAuthCredential, config_path, device_oauth::refresh_oauth_with_timeout,
    load_connection_at, save_connection_at,
};

const LOCK_TIMEOUT: Duration = Duration::from_secs(5);
const LOCK_RETRY: Duration = Duration::from_millis(25);
pub const DEFAULT_REFRESH_SKEW_SECS: i64 = 60;

fn locks() -> &'static Mutex<HashMap<PathBuf, Arc<Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn process_lock(path: &Path) -> Arc<Mutex<()>> {
    let mut map = locks().lock().unwrap_or_else(|error| error.into_inner());
    map.entry(path.to_path_buf()).or_default().clone()
}

fn needs_refresh(oauth: &OAuthCredential, skew_secs: i64) -> bool {
    oauth
        .expires_at
        .is_some_and(|expires| expires - chrono::Utc::now().timestamp() <= skew_secs)
}

fn lock_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".lock");
    PathBuf::from(name)
}

fn acquire_file_lock(path: &Path, deadline: Instant) -> Result<File> {
    use fs4::FileExt;
    let lock_path = lock_path(path);
    if let Some(parent) = lock_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| BloraError::Other(format!("创建配置目录失败：{e}")))?;
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|e| BloraError::Other(format!("打开刷新锁失败：{e}")))?;
    let deadline = deadline.min(Instant::now() + LOCK_TIMEOUT);
    loop {
        match FileExt::try_lock(&file) {
            Ok(()) => return Ok(file),
            Err(fs4::TryLockError::WouldBlock) => {}
            Err(fs4::TryLockError::Error(error)) => {
                return Err(BloraError::Other(format!("锁定刷新锁失败：{error}")));
            }
        }
        if Instant::now() >= deadline {
            return Err(BloraError::Other(
                "CrewRouter 凭据刷新被其他进程占用，请稍后重试".into(),
            ));
        }
        std::thread::sleep(LOCK_RETRY.min(deadline.saturating_duration_since(Instant::now())));
    }
}

/// Ensure `connection` holds a token that stays valid for at least `skew_secs`.
/// Returns the (possibly refreshed and persisted) connection.
pub fn ensure_fresh(connection: &Connection, skew_secs: i64) -> Result<Connection> {
    ensure_fresh_at(&config_path(), connection, skew_secs)
}

/// Refresh the persisted connection if the access token used for a request no
/// longer matches disk, or is close to expiry. Returns `None` when there is no
/// OAuth connection to refresh.
pub fn refresh_connection_if_stale(used_access_token: &str) -> Result<Option<Connection>> {
    refresh_connection_if_stale_at(&config_path(), used_access_token)
}

/// Path-aware variant used by embedders and tests that keep the connection
/// file outside the default config directory.
pub fn refresh_connection_if_stale_at(
    path: &Path,
    used_access_token: &str,
) -> Result<Option<Connection>> {
    refresh_connection_at(path, used_access_token, None, DEFAULT_REFRESH_SKEW_SECS)
}

pub(crate) fn ensure_fresh_at(
    path: &Path,
    connection: &Connection,
    skew_secs: i64,
) -> Result<Connection> {
    ensure_fresh_inner(path, connection, skew_secs, None)
}

/// Like `ensure_fresh`, but require the binding read under the refresh lock to
/// still match the caller's snapshot and bound lock waits and token exchange.
pub fn ensure_fresh_until(
    connection: &Connection,
    deadline: Instant,
    authorize: &dyn Fn() -> Result<()>,
) -> Result<Connection> {
    ensure_fresh_inner(
        &config_path(),
        connection,
        DEFAULT_REFRESH_SKEW_SECS,
        Some((deadline, authorize)),
    )
}

type RefreshGuard<'a> = (Instant, &'a dyn Fn() -> Result<()>);

fn ensure_fresh_inner(
    path: &Path,
    connection: &Connection,
    skew_secs: i64,
    guard: Option<RefreshGuard<'_>>,
) -> Result<Connection> {
    let Some(oauth) = connection.oauth.as_ref() else {
        return Ok(connection.clone());
    };
    if !needs_refresh(oauth, skew_secs) {
        return Ok(connection.clone());
    }
    refresh_inner(
        path,
        &oauth.access_token,
        Some(connection),
        skew_secs,
        guard,
    )?
    .ok_or_else(|| BloraError::Other("CrewRouter 登录已过期，请重新登录".into()))
}

pub(crate) fn refresh_connection_at(
    path: &Path,
    used_access_token: &str,
    fallback: Option<&Connection>,
    skew_secs: i64,
) -> Result<Option<Connection>> {
    refresh_inner(path, used_access_token, fallback, skew_secs, None)
}

fn refresh_inner(
    path: &Path,
    used_access_token: &str,
    fallback: Option<&Connection>,
    skew_secs: i64,
    guard: Option<RefreshGuard<'_>>,
) -> Result<Option<Connection>> {
    let deadline = guard.map(|(deadline, _)| deadline);
    let timeout_error = || BloraError::Other("CrewRouter 凭据刷新超时".into());
    let process = process_lock(path);
    let _process_guard = if let Some(deadline) = deadline {
        loop {
            match process.try_lock() {
                Ok(lock) => break lock,
                Err(std::sync::TryLockError::Poisoned(error)) => break error.into_inner(),
                Err(std::sync::TryLockError::WouldBlock) => {
                    let left = deadline
                        .checked_duration_since(Instant::now())
                        .ok_or_else(timeout_error)?;
                    std::thread::sleep(LOCK_RETRY.min(left));
                }
            }
        }
    } else {
        process.lock().unwrap_or_else(|error| error.into_inner())
    };
    let _file_guard = acquire_file_lock(
        path,
        deadline.unwrap_or_else(|| Instant::now() + LOCK_TIMEOUT),
    )?;
    let disk = load_connection_at(path)?;
    if deadline.is_some() && disk.as_ref() != fallback {
        return Err(BloraError::Other("CrewRouter 连接已更改，请重试".into()));
    }
    let base_url = disk
        .as_ref()
        .map(|connection| connection.base_url.clone())
        .or_else(|| fallback.map(|connection| connection.base_url.clone()));
    let credential = match disk
        .as_ref()
        .and_then(|connection| connection.oauth.as_ref())
    {
        Some(oauth) => {
            if oauth.access_token != used_access_token {
                // Another process refreshed this chain while we waited.
                return Ok(disk);
            }
            if !needs_refresh(oauth, skew_secs) {
                return Ok(disk);
            }
            oauth.clone()
        }
        None => match fallback.and_then(|connection| connection.oauth.as_ref()) {
            Some(oauth) => oauth.clone(),
            None => return Ok(disk),
        },
    };
    let base_url = base_url
        .ok_or_else(|| BloraError::Other("没有可用的 CrewRouter 连接配置，无法刷新登录".into()))?;

    // On failure the existing file is left untouched on purpose: the caller
    // decides whether to prompt for a fresh login.
    let mut timeout = Duration::from_secs(10);
    if let Some((deadline, authorize)) = guard {
        authorize()?;
        timeout = timeout.min(
            deadline
                .checked_duration_since(Instant::now())
                .filter(|d| !d.is_zero())
                .ok_or_else(timeout_error)?,
        );
    }
    let refreshed =
        refresh_oauth_with_timeout(&base_url, &credential, timeout).map_err(|error| match error
            .code
            .as_deref()
        {
            // Refresh tokens are single-use; a rejected grant means the chain is
            // dead and the user has to sign in again.
            Some("invalid_grant") | Some("invalid_token") => {
                BloraError::Other("CrewRouter 登录已过期，请重新登录".into())
            }
            _ => BloraError::Other(error.to_string()),
        })?;
    let mut connection = disk
        .or_else(|| fallback.cloned())
        .unwrap_or_else(|| Connection {
            base_url: base_url.clone(),
            api_key: String::new(),
            key_id: None,
            oauth: None,
        });
    connection.base_url = base_url;
    connection.oauth = Some(refreshed);
    if guard.is_some() && load_connection_at(path)?.as_ref() != fallback {
        return Err(BloraError::Other("CrewRouter 连接已更改，请重试".into()));
    }
    save_connection_at(path, &connection)?;
    Ok(Some(connection))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    fn connection(base: &str, access: &str, refresh: &str, expires_in: i64) -> Connection {
        Connection {
            base_url: base.into(),
            api_key: String::new(),
            key_id: None,
            oauth: Some(OAuthCredential {
                client_id: "blora-agent".into(),
                access_token: access.into(),
                refresh_token: Some(refresh.into()),
                expires_at: Some(chrono::Utc::now().timestamp() + expires_in),
                scope: crate::DEFAULT_SCOPE.into(),
                api_key_id: None,
            }),
        }
    }

    fn read_full(stream: &mut std::net::TcpStream) -> String {
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match stream.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    buffer.extend_from_slice(&chunk[..n]);
                    if let Some(end) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&buffer[..end]).to_ascii_lowercase();
                        let length = head
                            .lines()
                            .find_map(|line| line.strip_prefix("content-length:"))
                            .and_then(|value| value.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        if buffer.len() >= end + 4 + length {
                            break;
                        }
                    } else if buffer.len() > 64 * 1024 {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        String::from_utf8_lossy(&buffer).into_owned()
    }

    fn respond(stream: &mut std::net::TcpStream, status: &str, body: &str) {
        let _ = write!(
            stream,
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
    }

    /// Counts refresh requests and answers all of them; keeps listening for a
    /// short grace period so a second (buggy) refresh would be observed.
    fn refresh_server(listener: TcpListener) -> thread::JoinHandle<usize> {
        listener.set_nonblocking(true).unwrap();
        thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(3);
            let mut count = 0;
            let mut first_at: Option<Instant> = None;
            let mut held = Vec::new();
            while Instant::now() < deadline {
                if let Some(first) = first_at
                    && first.elapsed() >= Duration::from_millis(400)
                {
                    break;
                }
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        stream
                            .set_read_timeout(Some(Duration::from_secs(1)))
                            .unwrap();
                        let head = read_full(&mut stream);
                        if head.contains("grant_type=refresh_token") {
                            count += 1;
                            first_at.get_or_insert_with(Instant::now);
                        }
                        respond(
                            &mut stream,
                            "200 OK",
                            r#"{"access_token":"new-access","refresh_token":"new-refresh","token_type":"Bearer","expires_in":900,"scope":"gateway:invoke console:read keys:manage connector:manage","api_key_id":1}"#,
                        );
                        held.push(stream);
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
            count
        })
    }

    #[test]
    fn concurrent_refresh_is_single_flight_and_shares_new_token() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = refresh_server(listener);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("crewrouter.json");
        save_connection_at(&path, &connection(&base, "old-access", "old-refresh", 0)).unwrap();

        let mut handles = Vec::new();
        for _ in 0..2 {
            let path = path.clone();
            handles.push(thread::spawn(move || {
                refresh_connection_at(&path, "old-access", None, 60)
                    .unwrap()
                    .unwrap()
            }));
        }
        let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let requests = server.join().unwrap();
        assert_eq!(requests, 1, "refresh must happen exactly once");
        for result in &results {
            assert_eq!(result.oauth.as_ref().unwrap().access_token, "new-access");
            assert_eq!(
                result.oauth.as_ref().unwrap().refresh_token.as_deref(),
                Some("new-refresh")
            );
        }
        let disk = load_connection_at(&path).unwrap().unwrap();
        assert_eq!(disk.oauth.unwrap().access_token, "new-access");
    }

    #[test]
    fn token_refreshed_by_another_process_is_reused_without_network() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("crewrouter.json");
        // Port 9 (discard) is not listening; any network attempt would fail.
        let current = connection("http://127.0.0.1:9", "new-access", "new-refresh", 3600);
        save_connection_at(&path, &current).unwrap();
        let reused = refresh_connection_at(&path, "old-access", None, 60)
            .unwrap()
            .unwrap();
        assert_eq!(reused.oauth.unwrap().access_token, "new-access");
    }

    #[test]
    fn refresh_failure_keeps_existing_file() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = read_full(&mut stream);
            respond(
                &mut stream,
                "400 Bad Request",
                r#"{"error":"invalid_grant","error_description":"refresh token revoked"}"#,
            );
        });
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("crewrouter.json");
        let original = connection(&base, "old-access", "old-refresh", 0);
        save_connection_at(&path, &original).unwrap();
        let error = refresh_connection_at(&path, "old-access", None, 60).unwrap_err();
        server.join().unwrap();
        assert!(format!("{error}").contains("重新登录"));
        let disk = load_connection_at(&path).unwrap().unwrap();
        assert_eq!(disk.oauth.unwrap().access_token, "old-access");
    }

    #[test]
    fn ensure_fresh_refreshes_expiring_connection_and_persists() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = refresh_server(listener);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("crewrouter.json");
        let expiring = connection(&base, "old-access", "old-refresh", 10);
        save_connection_at(&path, &expiring).unwrap();
        let fresh = ensure_fresh_at(&path, &expiring, 60).unwrap();
        assert_eq!(server.join().unwrap(), 1);
        assert_eq!(fresh.oauth.unwrap().access_token, "new-access");
        let disk = load_connection_at(&path).unwrap().unwrap();
        assert_eq!(disk.oauth.unwrap().access_token, "new-access");
    }

    #[test]
    fn bounded_refresh_rejects_changed_binding_expired_budget_and_redirects() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("crewrouter.json");
        let bound = connection(&base, "access", "refresh", 0);
        let mut changed = bound.clone();
        changed.base_url = "https://router.example.org".into();
        save_connection_at(&path, &bound).unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        assert!(ensure_fresh_inner(&path, &changed, 60, Some((deadline, &|| Ok(())))).is_err());
        assert!(ensure_fresh_inner(&path, &bound, 60, Some((Instant::now(), &|| Ok(())))).is_err());
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            assert!(read_full(&mut stream).contains("grant_type=refresh_token"));
            write!(stream, "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://127.0.0.1:1/secret\r\nContent-Length: 0\r\n\r\n").unwrap();
        });
        let err = ensure_fresh_inner(&path, &bound, 60, Some((deadline, &|| Ok(())))).unwrap_err();
        assert!(err.to_string().contains("redirected"));
        assert_eq!(load_connection_at(&path).unwrap(), Some(bound));
        server.join().unwrap();
    }

    #[test]
    fn ensure_fresh_passes_through_valid_and_api_key_only_connections() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("crewrouter.json");
        let valid = connection("http://127.0.0.1:9", "access", "refresh", 3600);
        assert_eq!(ensure_fresh_at(&path, &valid, 60).unwrap(), valid);
        let key_only = Connection::new("https://router.example.com", "sk-key").unwrap();
        assert_eq!(ensure_fresh_at(&path, &key_only, 60).unwrap(), key_only);
    }
}
