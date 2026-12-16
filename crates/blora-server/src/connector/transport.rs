// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Outbound WebSocket transport (`wss://` / loopback `ws://`) with `hello` handshake and heartbeat.

use super::config::{is_loopback_host, validate_ws_url};
use super::rpc::{HEARTBEAT_MS, REQUEST_TIMEOUT_MS, RpcContext};
use rustls::pki_types::ServerName;
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tungstenite::Message;
use tungstenite::client::IntoClientRequest;
use tungstenite::http::HeaderValue;

const MAX_FRAME_BYTES: usize = 2 * 1024 * 1024;

fn bounded_message(value: &Value) -> Message {
    let text = value.to_string();
    if text.len() <= MAX_FRAME_BYTES {
        return Message::Text(text.into());
    }
    let error = if value["type"] == "response" {
        let id = value["id"]
            .as_str()
            .filter(|id| super::rpc::is_safe_id(id))
            .unwrap_or("");
        super::rpc::err_response(
            id,
            "invalid_request",
            "Result exceeds connector frame limit",
        )
    } else {
        json!({"type":"event", "event":"error", "payload":{"code":"invalid_request", "message":"Event exceeds connector frame limit"}})
    };
    Message::Text(error.to_string().into())
}

pub(crate) enum SessionOutcome {
    Stopped,
    Revoked(String),
    Disconnected(String),
}

enum WsStream {
    Plain(TcpStream),
    Tls(Box<rustls::StreamOwned<rustls::ClientConnection, TcpStream>>),
}

impl Read for WsStream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Self::Plain(s) => s.read(buf),
            Self::Tls(s) => s.read(buf),
        }
    }
}

impl Write for WsStream {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Self::Plain(s) => s.write(buf),
            Self::Tls(s) => s.write(buf),
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Self::Plain(s) => s.flush(),
            Self::Tls(s) => s.flush(),
        }
    }
}

fn connect_stream(ws_url: &str) -> Result<(WsStream, TcpStream), String> {
    validate_ws_url(ws_url)?;
    let parsed = url::Url::parse(ws_url).map_err(|e| format!("WebSocket URL 无效: {e}"))?;
    let host = parsed
        .host_str()
        .ok_or_else(|| "WebSocket URL 缺少主机名".to_owned())?
        .to_owned();
    let is_tls = parsed.scheme() == "wss";
    if !is_tls && !is_loopback_host(&host) {
        return Err("非回环地址必须使用 wss://".to_owned());
    }
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| "WebSocket URL 缺少端口".to_owned())?;
    let bare_host = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(&host)
        .to_owned();
    let addrs: Vec<_> = (bare_host.as_str(), port)
        .to_socket_addrs()
        .map_err(|e| format!("解析主机失败 ({bare_host}:{port}): {e}"))?
        .collect();
    if addrs.is_empty() {
        return Err(format!("无法解析主机地址: {bare_host}:{port}"));
    }
    let mut last_err = None;
    let mut connected = None;
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, Duration::from_secs(15)) {
            Ok(stream) => {
                connected = Some(stream);
                break;
            }
            Err(err) => last_err = Some(err),
        }
    }
    let tcp = connected.ok_or_else(|| {
        format!(
            "连接 {bare_host}:{port} 失败: {}",
            last_err
                .map(|e| e.to_string())
                .unwrap_or_else(|| "unknown".to_owned())
        )
    })?;
    tcp.set_read_timeout(Some(Duration::from_secs(15)))
        .map_err(|e| format!("设置超时失败: {e}"))?;
    tcp.set_write_timeout(Some(Duration::from_secs(15)))
        .map_err(|e| format!("设置超时失败: {e}"))?;

    if !is_tls {
        let clone = tcp.try_clone().map_err(|e| e.to_string())?;
        return Ok((WsStream::Plain(tcp), clone));
    }

    let mut root_store = rustls::RootCertStore::empty();
    root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = rustls::ClientConfig::builder()
        .with_root_certificates(root_store)
        .with_no_client_auth();
    let server_name = ServerName::try_from(bare_host.clone())
        .map_err(|e| format!("无效 TLS 主机名 ({bare_host}): {e}"))?;
    let tls_conn = rustls::ClientConnection::new(Arc::new(config), server_name)
        .map_err(|e| format!("初始化 TLS 失败: {e}"))?;
    let clone = tcp.try_clone().map_err(|e| e.to_string())?;
    Ok((
        WsStream::Tls(Box::new(rustls::StreamOwned::new(tls_conn, tcp))),
        clone,
    ))
}

pub(crate) fn run_ws_session(
    ws_url: &str,
    token: &str,
    rpc: &mut RpcContext,
    stop_flag: &AtomicBool,
    on_online: &dyn Fn(),
    on_heartbeat: &dyn Fn(),
) -> SessionOutcome {
    let (stream, raw_tcp) = match connect_stream(ws_url) {
        Ok(pair) => pair,
        Err(err) => return SessionOutcome::Disconnected(err),
    };

    let mut request = match ws_url.into_client_request() {
        Ok(req) => req,
        Err(err) => return SessionOutcome::Disconnected(format!("构建握手请求失败: {err}")),
    };
    let auth_value = match HeaderValue::from_str(&format!("Bearer {token}")) {
        Ok(v) => v,
        Err(err) => return SessionOutcome::Disconnected(format!("无效连接器凭据: {err}")),
    };
    request.headers_mut().insert("Authorization", auth_value);

    let config = tungstenite::protocol::WebSocketConfig::default()
        .max_message_size(Some(MAX_FRAME_BYTES))
        .max_frame_size(Some(MAX_FRAME_BYTES));
    let mut ws = match tungstenite::client::client_with_config(request, stream, Some(config)) {
        Ok((ws, _resp)) => ws,
        Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Http(resp))) => {
            let status = resp.status().as_u16();
            if status == 401 || status == 403 {
                return SessionOutcome::Revoked(format!("连接器凭据被拒绝 (HTTP {status})"));
            }
            return SessionOutcome::Disconnected(format!("WebSocket 握手失败 (HTTP {status})"));
        }
        Err(err) => return SessionOutcome::Disconnected(format!("WebSocket 握手失败: {err}")),
    };

    let _ = raw_tcp.set_read_timeout(Some(Duration::from_millis(120)));

    let hello_id = "req_hello_1";
    let hello_msg = json!({
        "type": "request",
        "id": hello_id,
        "method": "hello",
        "params": rpc.hello_params(),
    });
    if let Err(err) = ws.send(bounded_message(&hello_msg)) {
        return SessionOutcome::Disconnected(format!("发送 hello 失败: {err}"));
    }

    let mut hello_acked = false;
    let hello_deadline = Instant::now() + Duration::from_millis(REQUEST_TIMEOUT_MS);
    let mut last_ping_sent = Instant::now();
    let mut pending_ping: Option<(String, Instant)> = None;
    let mut ping_seq: u64 = 1;
    let mut last_poll = Instant::now();

    loop {
        if stop_flag.load(Ordering::Relaxed) {
            let _ = ws.close(None);
            return SessionOutcome::Stopped;
        }

        if !hello_acked && Instant::now() >= hello_deadline {
            let _ = ws.close(None);
            return SessionOutcome::Disconnected("hello 握手超时".to_owned());
        }

        if let Some((_, sent_at)) = &pending_ping
            && sent_at.elapsed() >= Duration::from_millis(REQUEST_TIMEOUT_MS)
        {
            let err_event = json!({
                "type": "event",
                "event": "error",
                "payload": {
                    "code": "heartbeat_timeout",
                    "message": "Connector heartbeat timed out",
                }
            });
            let _ = ws.send(bounded_message(&err_event));
            let _ = ws.close(None);
            return SessionOutcome::Disconnected("心跳超时".to_owned());
        }

        if hello_acked
            && pending_ping.is_none()
            && last_ping_sent.elapsed() >= Duration::from_millis(HEARTBEAT_MS)
        {
            let ping_id = format!("req_ping_{ping_seq}");
            ping_seq += 1;
            let ping_msg = json!({
                "type": "request",
                "id": ping_id,
                "method": "ping",
                "params": { "ts": chrono::Utc::now().timestamp_millis() }
            });
            if let Err(err) = ws.send(bounded_message(&ping_msg)) {
                return SessionOutcome::Disconnected(format!("发送心跳失败: {err}"));
            }
            last_ping_sent = Instant::now();
            pending_ping = Some((ping_id, last_ping_sent));
        }

        if hello_acked && last_poll.elapsed() >= Duration::from_millis(150) {
            last_poll = Instant::now();
            for ev in rpc.poll_subscriptions() {
                if let Err(err) = ws.send(bounded_message(&ev)) {
                    return SessionOutcome::Disconnected(format!("推送事件失败: {err}"));
                }
            }
        }

        #[cfg(unix)]
        if hello_acked && let Some(terminals) = rpc.terminals.as_mut() {
            for ev in terminals.poll() {
                if let Err(err) = ws.send(bounded_message(&ev)) {
                    return SessionOutcome::Disconnected(format!("推送终端事件失败: {err}"));
                }
            }
        }

        match ws.read() {
            Ok(Message::Text(text)) => {
                let Ok(val) = serde_json::from_str::<Value>(&text) else {
                    continue;
                };
                match val.get("type").and_then(Value::as_str) {
                    Some("response") => {
                        let resp_id = val.get("id").and_then(Value::as_str).unwrap_or("");
                        if !hello_acked && resp_id == hello_id {
                            if val.get("ok").and_then(Value::as_bool) == Some(true) {
                                hello_acked = true;
                                last_ping_sent = Instant::now();
                                on_online();
                            } else {
                                let msg = val
                                    .get("error")
                                    .and_then(|e| e.get("message"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("hello 被服务端拒绝");
                                let _ = ws.close(None);
                                return SessionOutcome::Disconnected(msg.to_owned());
                            }
                        } else if let Some((expected_ping, _)) = &pending_ping
                            && resp_id == expected_ping
                        {
                            pending_ping = None;
                            on_heartbeat();
                        }
                    }
                    Some("request") if hello_acked => {
                        if stop_flag.load(Ordering::Relaxed) {
                            return SessionOutcome::Stopped;
                        }
                        let req_id = val.get("id").and_then(Value::as_str).unwrap_or("");
                        let method = val.get("method").and_then(Value::as_str).unwrap_or("");
                        let params = val.get("params").cloned().unwrap_or_else(|| json!({}));
                        let (response, immediate_events) =
                            rpc.handle_request(req_id, method, params);
                        if let Err(err) = ws.send(bounded_message(&response)) {
                            return SessionOutcome::Disconnected(format!("发送响应失败: {err}"));
                        }
                        for ev in immediate_events {
                            if let Err(err) = ws.send(bounded_message(&ev)) {
                                return SessionOutcome::Disconnected(format!(
                                    "推送事件失败: {err}"
                                ));
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(Message::Ping(payload)) => {
                let _ = ws.send(Message::Pong(payload));
            }
            Ok(Message::Pong(_)) => {}
            Ok(Message::Close(frame)) => {
                if let Some(frame) = frame
                    && u16::from(frame.code) == 1008
                {
                    let reason = if frame.reason.is_empty() {
                        "连接器凭据已被吊销 (1008)".to_owned()
                    } else {
                        format!("连接器凭据已被吊销: {}", frame.reason)
                    };
                    return SessionOutcome::Revoked(reason);
                }
                return SessionOutcome::Disconnected("服务端关闭了 WebSocket 连接".to_owned());
            }
            Ok(_) => {}
            Err(tungstenite::Error::Io(err))
                if err.kind() == std::io::ErrorKind::WouldBlock
                    || err.kind() == std::io::ErrorKind::TimedOut =>
            {
                continue;
            }
            Err(err) => {
                return SessionOutcome::Disconnected(format!("WebSocket 读取失败: {err}"));
            }
        }
    }
}

#[test]
fn response_limit_counts_json_escaping_and_envelope() {
    let response = json!({"type":"response", "id":"req_1", "ok":true, "result":{"contents":"\n".repeat(MAX_FRAME_BYTES / 2)}});
    let frame = bounded_message(&response);
    let reply: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
    assert_eq!(reply["id"], "req_1");
    assert_eq!(reply["error"]["code"], "invalid_request");
    assert!(frame.len() < MAX_FRAME_BYTES);
}
