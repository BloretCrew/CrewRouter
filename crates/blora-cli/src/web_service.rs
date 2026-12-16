// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use std::io::ErrorKind;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::port_conflict::{self, Choice};
use blora_runtime::Runtime;
use tokio::net::TcpListener;

pub(super) fn check_bind(addr: SocketAddr, require_auth: bool) -> Result<(), std::io::Error> {
    if !require_auth && !addr.ip().is_loopback() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!(
                "single-user web only binds loopback addresses (got {addr}); \
                 use `blora gateway` with a token for network access"
            ),
        ));
    }
    Ok(())
}

pub(super) fn serve(
    home: Option<&Path>,
    bind: &str,
    workspace: Option<PathBuf>,
    require_auth: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let connector_home = crate::resolve_home(home)?;
    let runtime = Arc::new(crate::state_commands::agent_runtime(crate::open_store(
        home,
    )?));
    let workspace = workspace.unwrap_or(std::env::current_dir()?);
    let addr: SocketAddr = bind.parse()?;
    check_bind(addr, require_auth)?;
    let rt = tokio::runtime::Runtime::new()?;
    let listener = if require_auth {
        rt.block_on(TcpListener::bind(addr))?
    } else {
        match bind_web_listener(addr, &rt)? {
            BoundWeb::Listener(listener) => listener,
            BoundWeb::Existing => {
                let url = format!("http://{addr}");
                println!("Blora Agent web: {url}  (已有服务)");
                blora_runtime::open_url(&url);
                return Ok(());
            }
        }
    };
    let bound_addr = listener.local_addr()?;
    let url = format!("http://{bound_addr}");
    if require_auth {
        println!("Blora Agent gateway: {url}  (token auth required)");
    } else {
        println!("Blora Agent web: {url}");
        blora_runtime::open_url(&url);
    }
    rt.block_on(blora_server::serve_with_listener_at(
        runtime,
        listener,
        workspace,
        require_auth,
        Some(connector_home),
    ))?;
    Ok(())
}

pub(super) enum BoundWeb {
    Listener(TcpListener),
    Existing,
}

/// Bind the single-user web address. If it is taken, ask what to do: release
/// the port, pick an OS-assigned port (the default), or open the existing
/// service.
fn bind_web_listener(
    addr: SocketAddr,
    rt: &tokio::runtime::Runtime,
) -> Result<BoundWeb, Box<dyn std::error::Error>> {
    bind_web_listener_with(addr, rt, || port_conflict::choose(addr))
}

fn bind_web_listener_with<F>(
    addr: SocketAddr,
    rt: &tokio::runtime::Runtime,
    mut choose: F,
) -> Result<BoundWeb, Box<dyn std::error::Error>>
where
    F: FnMut() -> Choice,
{
    loop {
        match rt.block_on(TcpListener::bind(addr)) {
            Ok(listener) => return Ok(BoundWeb::Listener(listener)),
            Err(error) if addr.port() != 0 && error.kind() == ErrorKind::AddrInUse => {
                match choose() {
                    Choice::Release => match port_conflict::release(addr) {
                        Ok(pid) => {
                            eprintln!("Blora Agent web: 已结束进程 {pid}，正在重试 {addr}");
                        }
                        Err(error) => eprintln!("Blora Agent web: 释放端口失败：{error}"),
                    },
                    Choice::Random => {
                        let listener =
                            rt.block_on(TcpListener::bind(SocketAddr::new(addr.ip(), 0)))?;
                        eprintln!(
                            "Blora Agent web: {addr} 已被占用；改用 {}",
                            listener.local_addr()?
                        );
                        return Ok(BoundWeb::Listener(listener));
                    }
                    Choice::OpenExisting => return Ok(BoundWeb::Existing),
                }
            }
            Err(error) => return Err(error.into()),
        }
    }
}

pub(super) fn serve_sdk_gateway(
    home: Option<&Path>,
    bind: &str,
    workspace: Option<PathBuf>,
) -> Result<(), Box<dyn std::error::Error>> {
    let addr: SocketAddr = bind.parse()?;
    if !addr.ip().is_loopback() {
        return Err(
            "SDK gateway requires a loopback bind address (use a trusted HTTPS reverse proxy)"
                .into(),
        );
    }
    let home = home.ok_or("SDK gateway requires a dedicated --home (or BLORA_HOME)")?;
    let workspace = workspace
        .ok_or("SDK gateway requires an explicit isolated --workspace")?
        .canonicalize()?;
    if !workspace.is_dir() || workspace.to_str().is_none() {
        return Err("SDK gateway workspace must be a UTF-8 directory path".into());
    }
    std::fs::create_dir_all(home)?;
    let home = home.canonicalize()?;
    if home.starts_with(&workspace) || workspace.starts_with(&home) {
        return Err(
            "SDK gateway home and workspace must be separate, non-overlapping directories".into(),
        );
    }
    let _owner = crate::daemon::acquire_exclusive_home(&home)?;
    let rt = tokio::runtime::Runtime::new()?;
    let listener = rt.block_on(async { tokio::net::TcpListener::bind(addr).await })?;
    let bound_addr = listener.local_addr()?;
    let runtime = Arc::new(Runtime::new(
        crate::daemon_commands::open_store_daemon_owner(&home)?,
    ));
    println!(
        "Blora SDK gateway listening on http://{bound_addr} (trusted HTTPS proxy required for remote SDK clients)"
    );
    rt.block_on(blora_server::serve_sdk_gateway(
        runtime,
        listener,
        workspace,
        crate::daemon_commands::shutdown_signal(),
    ))?;
    Ok(())
}

pub(super) fn serve_gateway(
    home: Option<&Path>,
    bind: Option<&str>,
    workspace: Option<PathBuf>,
    sdk_only: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    if sdk_only {
        serve_sdk_gateway(home, bind.unwrap_or("127.0.0.1:8787"), workspace)
    } else {
        serve(home, bind.unwrap_or("0.0.0.0:8787"), workspace, true)
    }
}

#[cfg(test)]
mod tests {
    use super::{BoundWeb, bind_web_listener_with, check_bind};
    use crate::port_conflict::Choice;
    use std::net::SocketAddr;

    #[test]
    fn occupied_web_port_uses_an_os_assigned_port_by_default() {
        let occupied = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = occupied.local_addr().unwrap();
        let rt = tokio::runtime::Runtime::new().unwrap();

        let BoundWeb::Listener(listener) =
            bind_web_listener_with(addr, &rt, || Choice::Random).unwrap()
        else {
            panic!("expected a new listener");
        };
        let bound = listener.local_addr().unwrap();

        assert_eq!(bound.ip(), addr.ip());
        assert_ne!(bound.port(), addr.port());
    }

    #[test]
    fn force_open_leaves_the_existing_service_alone() {
        let occupied = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = occupied.local_addr().unwrap();
        let rt = tokio::runtime::Runtime::new().unwrap();

        assert!(matches!(
            bind_web_listener_with(addr, &rt, || Choice::OpenExisting).unwrap(),
            BoundWeb::Existing
        ));
    }

    #[test]
    fn single_user_web_rejects_non_loopback_binds_but_gateway_allows_authentication() {
        let public: SocketAddr = "0.0.0.0:8787".parse().unwrap();
        let error = check_bind(public, false).unwrap_err();
        assert!(error.to_string().contains("loopback"));
        assert!(check_bind(public, true).is_ok());

        for address in ["127.0.0.1:8787", "[::1]:8787"] {
            assert!(check_bind(address.parse().unwrap(), false).is_ok());
        }
    }
}
