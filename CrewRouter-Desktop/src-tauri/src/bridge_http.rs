use crate::http_util::{self, HttpRequest, HttpResponse};
use crate::ipc::{self, Trust};
use serde_json::{json, Value};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use tokio::net::TcpListener;

pub const MAX_RPC_BODY: usize = 65_536;

#[derive(Clone, Debug, Default)]
pub struct BridgeSecurityContext {
    pub port: u16,
    pub target_origin: Option<String>,
    pub local_runtime: bool,
    pub main_window_origin: Option<String>,
}

#[derive(Debug)]
pub enum PureBridgeOutcome {
    Response(HttpResponse),
    Rpc {
        trust: Trust,
        channel: String,
        args: Vec<Value>,
        cors_origin: String,
    },
}

fn host_header_valid(req: &HttpRequest, port: u16) -> bool {
    let Some(host) = req.headers.get("host") else {
        return false;
    };
    let host_l = host.trim().to_ascii_lowercase();
    host_l == format!("127.0.0.1:{port}") || host_l == format!("localhost:{port}")
}

fn cors_headers(origin: &str, req: &HttpRequest) -> Vec<(String, String)> {
    let mut headers = vec![
        ("Access-Control-Allow-Origin".into(), origin.to_string()),
        ("Access-Control-Allow-Methods".into(), "POST, GET, OPTIONS".into()),
        ("Access-Control-Allow-Headers".into(), "content-type".into()),
        ("Vary".into(), "Origin".into()),
        ("Cache-Control".into(), "no-store".into()),
        ("X-Content-Type-Options".into(), "nosniff".into()),
    ];
    if req
        .headers
        .get("access-control-request-private-network")
        .map(|v| v.trim().eq_ignore_ascii_case("true"))
        .unwrap_or(false)
    {
        headers.push(("Access-Control-Allow-Private-Network".into(), "true".into()));
    }
    headers
}

fn error_response(status: u16, error: &str, cors_origin: Option<&str>, req: &HttpRequest) -> PureBridgeOutcome {
    let mut resp = HttpResponse::json(status, &json!({ "ok": false, "error": error }));
    resp.headers
        .push(("Cache-Control".into(), "no-store".into()));
    if let Some(o) = cors_origin {
        resp.headers.extend(cors_headers(o, req));
    }
    PureBridgeOutcome::Response(resp)
}

fn resolve_origin_trust(origin: &str, ctx: &BridgeSecurityContext) -> Option<Trust> {
    if let Some(target) = ctx.target_origin.as_deref().filter(|t| !t.is_empty()) {
        // 同时要求当前主窗口实际 origin 与 target 一致（与 Electron classifySender 对当前帧的校验一致）。
        let window_matches = ctx.main_window_origin.as_deref().map(|w| w == origin).unwrap_or(false);
        if origin == target && window_matches {
            return Some(if ctx.local_runtime {
                Trust::LocalConsole
            } else {
                Trust::RemoteConsole
            });
        }
    }
    // 启动页 origin（tauri://localhost 或 http://tauri.localhost）由浏览器/ WebView 网络栈写入，
    // 远程网页不能伪造 Origin 头；用于 initialization_script 中 __TAURI__ 尚未就绪时的回退通道。
    if ipc::is_launcher_origin(origin) {
        return Some(Trust::Launcher);
    }
    None
}

/// 纯函数处理 loopback bridge HTTP 请求：不依赖任何 Tauri 窗口句柄，便于单元测试。
pub fn handle_bridge_request(req: &HttpRequest, ctx: &BridgeSecurityContext) -> PureBridgeOutcome {
    if !host_header_valid(req, ctx.port) {
        return error_response(403, "非法 Host 请求头", None, req);
    }

    let origin_header = req.headers.get("origin").map(|s| s.trim()).filter(|s| !s.is_empty());
    let trusted_origin = match origin_header {
        Some(o) => resolve_origin_trust(o, ctx),
        None => None,
    };

    if req.method == "OPTIONS" {
        return match (origin_header, trusted_origin) {
            (Some(o), Some(_)) => {
                let mut resp = HttpResponse::new(204, "text/plain; charset=utf-8", Vec::<u8>::new());
                // 预检允许跨域读取状态码/无 body
                resp.headers.extend(cors_headers(o, req));
                PureBridgeOutcome::Response(resp)
            }
            (Some(_), None) => error_response(403, "IPC 来源不可信", None, req),
            _ => error_response(403, "缺少 Origin 请求头", None, req),
        };
    }

    let Some(origin) = origin_header else {
        return error_response(403, "缺少 Origin 请求头", None, req);
    };
    let Some(trust) = trusted_origin else {
        return error_response(403, "IPC 来源不可信", None, req);
    };

    if req.method == "POST" && req.path == "/rpc" {
        if req.body.len() > MAX_RPC_BODY {
            return error_response(413, "请求体过大", Some(origin), req);
        }
        let body: Value = match serde_json::from_slice(&req.body) {
            Ok(Value::Object(m)) => Value::Object(m),
            _ => return error_response(400, "请求体必须是 JSON 对象", Some(origin), req),
        };
        let Some(channel) = body.get("channel").and_then(Value::as_str) else {
            return error_response(400, "缺少 channel 字段", Some(origin), req);
        };
        let args = match body.get("args") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(arr)) => arr.clone(),
            Some(_) => return error_response(400, "args 必须是数组", Some(origin), req),
        };
        if !ipc::is_known_channel(channel) {
            return error_response(403, &format!("IPC channel 未登记：{channel}"), Some(origin), req);
        }
        if !ipc::is_channel_allowed(channel, trust) {
            return error_response(403, "IPC 来源不可信", Some(origin), req);
        }
        return PureBridgeOutcome::Rpc {
            trust,
            channel: channel.to_string(),
            args,
            cors_origin: origin.to_string(),
        };
    }

    // 轮询获取当前快照（与 desktop:get-status 同一信任与 audience 规则）。
    if req.method == "GET" && req.path == "/status" {
        return PureBridgeOutcome::Rpc {
            trust,
            channel: "desktop:get-status".to_string(),
            args: Vec::new(),
            cors_origin: origin.to_string(),
        };
    }

    error_response(404, "Not Found", Some(origin), req)
}

pub type RpcFuture = Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;
pub type RpcHandler = Arc<dyn Fn(Trust, String, Vec<Value>) -> RpcFuture + Send + Sync>;
pub type SecurityProvider = Arc<dyn Fn() -> BridgeSecurityContext + Send + Sync>;

pub async fn serve_bridge(
    listener: TcpListener,
    security: SecurityProvider,
    handler: RpcHandler,
) -> std::io::Result<()> {
    let semaphore = Arc::new(tokio::sync::Semaphore::new(64));
    loop {
        let (mut stream, _) = listener.accept().await?;
        let permit = match semaphore.clone().try_acquire_owned() {
            Ok(p) => p,
            Err(_) => continue, // 并发连接满时直接拒绝新连接
        };
        let security = security.clone();
        let handler = handler.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let req = match http_util::read_http_request(&mut stream, MAX_RPC_BODY).await {
                Ok(r) => r,
                Err(e) => {
                    let status = if e.contains("超过") || e.contains("过大") { 413 } else { 400 };
                    let _ = http_util::write_http_response(
                        &mut stream,
                        &HttpResponse::json(status, &json!({ "ok": false, "error": e })),
                    )
                    .await;
                    return;
                }
            };
            let ctx = security();
            match handle_bridge_request(&req, &ctx) {
                PureBridgeOutcome::Response(resp) => {
                    let _ = http_util::write_http_response(&mut stream, &resp).await;
                }
                PureBridgeOutcome::Rpc {
                    trust,
                    channel,
                    args,
                    cors_origin,
                } => {
                    let result = handler(trust, channel, args).await;
                    let mut resp = match result {
                        Ok(value) => HttpResponse::json(200, &json!({ "ok": true, "value": value })),
                        Err(error) => HttpResponse::json(200, &json!({ "ok": false, "error": error })),
                    };
                    resp.headers.extend(cors_headers(&cors_origin, &req));
                    let _ = http_util::write_http_response(&mut stream, &resp).await;
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn req(method: &str, path: &str, origin: Option<&str>, body: &[u8]) -> HttpRequest {
        let mut headers = BTreeMap::new();
        headers.insert("host".into(), "127.0.0.1:54321".into());
        if let Some(o) = origin {
            headers.insert("origin".into(), o.into());
        }
        if method == "POST" {
            headers.insert("content-type".into(), "application/json".into());
            headers.insert("content-length".into(), body.len().to_string());
        }
        HttpRequest {
            method: method.into(),
            path: path.into(),
            query: None,
            headers,
            body: body.to_vec(),
        }
    }

    fn ctx() -> BridgeSecurityContext {
        BridgeSecurityContext {
            port: 54321,
            target_origin: Some("https://remote.example".into()),
            local_runtime: false,
            main_window_origin: Some("https://remote.example".into()),
        }
    }

    fn as_response(out: PureBridgeOutcome) -> HttpResponse {
        match out {
            PureBridgeOutcome::Response(r) => r,
            PureBridgeOutcome::Rpc { .. } => panic!("expected HTTP response, got RPC dispatch"),
        }
    }

    #[test]
    fn rejects_missing_or_forged_origin() {
        let body = br#"{"channel":"desktop:get-status","args":[]}"#;
        let missing = as_response(handle_bridge_request(&req("POST", "/rpc", None, body), &ctx()));
        assert_eq!(missing.status, 403);

        let forged = as_response(handle_bridge_request(
            &req("POST", "/rpc", Some("https://evil.example"), body),
            &ctx(),
        ));
        assert_eq!(forged.status, 403);
        assert!(!forged
            .headers
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("access-control-allow-origin")));

        // 子域名欺骗、默认端口差异均拒绝
        for bad in ["https://remote.example.evil.com", "https://remote.example:8443", "http://remote.example"] {
            assert_eq!(
                as_response(handle_bridge_request(&req("POST", "/rpc", Some(bad), body), &ctx())).status,
                403
            );
        }
    }

    #[test]
    fn rejects_non_loopback_or_wrong_port_host() {
        let body = br#"{"channel":"desktop:get-status","args":[]}"#;
        for bad_host in ["evil.example", "127.0.0.1:9999", "tauri.localhost"] {
            let mut r = req("POST", "/rpc", Some("https://remote.example"), body);
            r.headers.insert("host".into(), bad_host.into());
            assert_eq!(as_response(handle_bridge_request(&r, &ctx())).status, 403);
        }
        let mut missing = req("POST", "/rpc", Some("https://remote.example"), body);
        missing.headers.remove("host");
        assert_eq!(as_response(handle_bridge_request(&missing, &ctx())).status, 403);

        // localhost:<port> 允许
        let mut local = req("POST", "/rpc", Some("https://remote.example"), body);
        local.headers.insert("host".into(), "localhost:54321".into());
        assert!(matches!(
            handle_bridge_request(&local, &ctx()),
            PureBridgeOutcome::Rpc { .. }
        ));
    }

    #[test]
    fn launcher_only_channels_blocked_for_console_origin() {
        for ch in ["desktop:start-local", "desktop:connect-custom-remote", "desktop:open-official-login", "desktop:cancel-pending"] {
            let body = format!(r#"{{"channel":"{ch}","args":["x"]}}"#);
            let out = handle_bridge_request(&req("POST", "/rpc", Some("https://remote.example"), body.as_bytes()), &ctx());
            match out {
                PureBridgeOutcome::Response(r) => assert_eq!(r.status, 403),
                _ => panic!("{ch} must not pass bridge from console"),
            }
        }
        // 未知 channel 也拒绝
        let unknown = br#"{"channel":"desktop:evil","args":[]}"#;
        assert_eq!(
            as_response(handle_bridge_request(&req("POST", "/rpc", Some("https://remote.example"), unknown), &ctx())).status,
            403
        );
    }

    #[test]
    fn normal_target_origin_allowed_with_correct_trust_and_local_runtime() {
        let body = br#"{"channel":"desktop:list-profiles","args":[]}"#;
        match handle_bridge_request(&req("POST", "/rpc", Some("https://remote.example"), body), &ctx()) {
            PureBridgeOutcome::Rpc { trust, channel, .. } => {
                assert_eq!(trust, Trust::RemoteConsole);
                assert_eq!(channel, "desktop:list-profiles");
            }
            _ => panic!("expected RPC"),
        }
        let mut local_ctx = ctx();
        local_ctx.local_runtime = true;
        local_ctx.target_origin = Some("http://127.0.0.1:4321".into());
        local_ctx.main_window_origin = Some("http://127.0.0.1:4321".into());
        match handle_bridge_request(
            &req("POST", "/rpc", Some("http://127.0.0.1:4321"), br#"{"channel":"desktop:get-settings"}"#),
            &local_ctx,
        ) {
            PureBridgeOutcome::Rpc { trust, args, .. } => {
                assert_eq!(trust, Trust::LocalConsole);
                assert!(args.is_empty());
            }
            _ => panic!("expected RPC"),
        }
        // 本地控制台同样不能调用 launcher-only 的 start-local
        assert_eq!(
            as_response(handle_bridge_request(
                &req("POST", "/rpc", Some("http://127.0.0.1:4321"), br#"{"channel":"desktop:start-local","args":[]}"#),
                &local_ctx
            ))
            .status,
            403
        );
    }

    #[test]
    fn options_preflight_exact_origin_pna_and_vary_headers() {
        let mut r = req("OPTIONS", "/rpc", Some("https://remote.example"), b"");
        r.headers.insert("access-control-request-private-network".into(), "true".into());
        let resp = as_response(handle_bridge_request(&r, &ctx()));
        assert_eq!(resp.status, 204);
        let map: std::collections::HashMap<_, _> = resp
            .headers
            .iter()
            .map(|(k, v)| (k.to_ascii_lowercase(), v.clone()))
            .collect();
        assert_eq!(map.get("access-control-allow-origin").map(String::as_str), Some("https://remote.example"));
        assert_ne!(map.get("access-control-allow-origin").map(String::as_str), Some("*"));
        assert_eq!(map.get("access-control-allow-methods").map(String::as_str), Some("POST, GET, OPTIONS"));
        assert_eq!(map.get("access-control-allow-headers").map(String::as_str), Some("content-type"));
        assert_eq!(map.get("access-control-allow-private-network").map(String::as_str), Some("true"));
        assert_eq!(map.get("vary").map(String::as_str), Some("Origin"));
        assert_eq!(map.get("cache-control").map(String::as_str), Some("no-store"));

        // 伪造 Origin 的预检不放行也不回 Allow-Origin
        let bad = as_response(handle_bridge_request(&req("OPTIONS", "/rpc", Some("https://evil.example"), b""), &ctx()));
        assert_eq!(bad.status, 403);
        assert!(!bad.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("access-control-allow-origin")));
    }

    #[test]
    fn body_limit_and_launcher_origin_enforced() {
        let big = vec![b'x'; MAX_RPC_BODY + 1];
        assert_eq!(
            as_response(handle_bridge_request(&req("POST", "/rpc", Some("https://remote.example"), &big), &ctx())).status,
            413
        );
        let local_start = br#"{"channel":"desktop:start-local","args":["Ada"]}"#;
        match handle_bridge_request(&req("POST", "/rpc", Some("http://tauri.localhost"), local_start), &ctx()) {
            PureBridgeOutcome::Rpc { trust, .. } => assert_eq!(trust, Trust::Launcher),
            _ => panic!("launcher origin should be trusted as launcher"),
        }
    }

    #[tokio::test]
    async fn live_tcp_server_enforces_headers_and_dispatches() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let std_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        std_listener.set_nonblocking(true).unwrap();
        let port = std_listener.local_addr().unwrap().port();
        let listener = TcpListener::from_std(std_listener).unwrap();
        let c = BridgeSecurityContext {
            port,
            target_origin: Some("https://remote.example".into()),
            local_runtime: false,
            main_window_origin: Some("https://remote.example".into()),
        };
        let provider: SecurityProvider = Arc::new(move || c.clone());
        let handler: RpcHandler = Arc::new(|trust, _channel, _args| {
            Box::pin(async move { Ok(json!({ "trust": trust.as_str() })) })
        });
        let server = tokio::spawn(serve_bridge(listener, provider, handler));

        async fn raw(port: u16, request: String) -> String {
            let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            s.write_all(request.as_bytes()).await.unwrap();
            let mut buf = Vec::new();
            s.read_to_end(&mut buf).await.unwrap();
            String::from_utf8_lossy(&buf).into_owned()
        }

        let ok = raw(
            port,
            format!(
                "POST /rpc HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://remote.example\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                r#"{"channel":"desktop:get-status"}"#.len(),
                r#"{"channel":"desktop:get-status"}"#
            ),
        )
        .await;
        assert!(ok.starts_with("HTTP/1.1 200"), "{ok}");
        assert!(ok.contains("access-control-allow-origin: https://remote.example") || ok.contains("Access-Control-Allow-Origin: https://remote.example"));
        assert!(ok.contains("\"ok\":true") && ok.contains("remoteConsole"));

        let forged = raw(
            port,
            format!(
                "POST /rpc HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                r#"{"channel":"desktop:get-status"}"#.len(),
                r#"{"channel":"desktop:get-status"}"#
            ),
        )
        .await;
        assert!(forged.starts_with("HTTP/1.1 403"), "{forged}");

        let body_413 = "a".repeat(MAX_RPC_BODY + 10);
        let too_big = raw(
            port,
            format!(
                "POST /rpc HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://remote.example\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body_413.len(),
                body_413
            ),
        )
        .await;
        assert!(too_big.starts_with("HTTP/1.1 413"), "{}", &too_big[..80.min(too_big.len())]);

        server.abort();
    }

    #[test]
    fn rejects_when_main_window_origin_differs_from_target() {
        let mut c = ctx();
        c.main_window_origin = Some("https://evil.example".into());
        let body = br#"{"channel":"desktop:get-status"}"#;
        assert_eq!(
            as_response(handle_bridge_request(&req("POST", "/rpc", Some("https://remote.example"), body), &c)).status,
            403
        );
        c.main_window_origin = None;
        assert_eq!(
            as_response(handle_bridge_request(&req("POST", "/rpc", Some("https://remote.example"), body), &c)).status,
            403
        );
    }
}
