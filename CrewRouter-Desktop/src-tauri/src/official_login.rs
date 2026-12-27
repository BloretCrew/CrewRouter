use crate::context::SharedContext;
use crate::http_util::{read_http_request, write_http_response, HttpResponse};
use crate::state::now_millis;
use crate::url_policy::{origin_of, validate_remote_url, ValidateOptions};
use base64::engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine as _;
use rand::RngCore;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri_plugin_opener::OpenerExt;
use tokio::net::TcpListener;
use url::Url;

pub const CLIENT_ID: &str = "crewrouter-desktop";
pub const SCOPE: &str = "events:report";
pub const DEFAULT_TTL_MS: u64 = 5 * 60 * 1000;

const PAGE_OK: &str = "<!doctype html><meta charset=\"utf-8\"><title>CrewRouter Desktop</title><p>登录已完成，请回到 CrewRouter Desktop。</p>";
const PAGE_INVALID: &str = "<!doctype html><meta charset=\"utf-8\"><title>CrewRouter Desktop</title><p>登录回调无效，请关闭此页面并在 Desktop 中重试。</p>";

pub fn base64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn pkce_nonce_and_verifier() -> (String, String, String) {
    let mut nonce_bytes = [0u8; 24];
    let mut verifier_bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut nonce_bytes);
    rand::rngs::OsRng.fill_bytes(&mut verifier_bytes);
    let nonce = base64url(&nonce_bytes);
    let verifier = base64url(&verifier_bytes);
    let challenge = base64url(&Sha256::digest(verifier.as_bytes()));
    (nonce, verifier, challenge)
}

pub fn build_login_url(
    demo_origin: &str,
    nonce: &str,
    redirect_uri: &str,
    challenge: &str,
) -> Result<String, String> {
    let mut url = Url::parse(&format!("{}/store", demo_origin.trim_end_matches('/')))
        .map_err(|_| "官方站地址无效".to_string())?;
    url.query_pairs_mut()
        .append_pair("helper_login", "1")
        .append_pair("state", nonce)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("client_id", CLIENT_ID)
        .append_pair("scope", SCOPE)
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256");
    Ok(url.to_string())
}

/// 回调 state 是 base64url(JSON {nonce, router_url})。
pub fn parse_callback_payload(state_param: &str, expected_nonce: &str) -> Result<String, String> {
    let raw = URL_SAFE_NO_PAD
        .decode(state_param)
        .or_else(|_| URL_SAFE.decode(state_param))
        .map_err(|_| "state 解码失败".to_string())?;
    let value: Value = serde_json::from_slice(&raw).map_err(|_| "state JSON 无效".to_string())?;
    if value.get("nonce").and_then(Value::as_str) != Some(expected_nonce) {
        return Err("state nonce 不匹配".to_string());
    }
    let router_url = value
        .get("router_url")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "state 缺少 router_url".to_string())?;
    Ok(router_url.to_string())
}

pub fn validate_ticket_login_path(login_url: &str) -> Result<(), String> {
    if !login_url.starts_with("/oauth/desktop-ticket?") || login_url.contains("://") {
        return Err("服务端返回的 loginUrl 格式无效（必须是 /oauth/desktop-ticket 相对路径）".to_string());
    }
    Ok(())
}

struct ActiveOfficial {
    nonce: String,
    verifier: String,
    login_url: String,
    expires_at: i64,
    port: u16,
    cancel_tx: tokio::sync::watch::Sender<bool>,
}

pub struct OfficialLoginManager {
    current: Mutex<Option<Arc<ActiveOfficial>>>,
}

impl Default for OfficialLoginManager {
    fn default() -> Self {
        Self::new()
    }
}

impl OfficialLoginManager {
    pub fn new() -> Self {
        Self {
            current: Mutex::new(None),
        }
    }

    pub fn is_pending(&self) -> bool {
        self.current.lock().unwrap_or_else(|e| e.into_inner()).is_some()
    }

    fn close_current(&self) -> Option<Arc<ActiveOfficial>> {
        let taken = self
            .current
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(ref cur) = taken {
            let _ = cur.cancel_tx.send(true);
        }
        taken
    }

    pub fn cancel(&self, state: &crate::state::AppState) -> bool {
        let pending = self.close_current().is_some();
        if pending && state.mode() == "awaiting-official-login" {
            state.reset();
        }
        pending
    }

    pub async fn reopen(&self, app: &tauri::AppHandle) -> Result<(), String> {
        let url = {
            let guard = self.current.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().map(|a| a.login_url.clone())
        };
        let Some(url) = url else {
            return Err("当前没有等待中的官方站登录".to_string());
        };
        app.opener()
            .open_url(&url, None::<&str>)
            .map_err(|e| format!("打开浏览器失败：{e}"))
    }

    pub async fn start(self: &Arc<Self>, ctx: &SharedContext) -> Result<Value, String> {
        let demo_url = validate_remote_url(&ctx.demo_url, &ValidateOptions::default())
            .await
            .map_err(|e| format!("官方站地址无效：{e}"))?;
        let demo_origin = origin_of(&demo_url);

        self.close_current();
        let (nonce, verifier, challenge) = pkce_nonce_and_verifier();

        let std_listener = std::net::TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("回环回调监听失败：{e}"))?;
        std_listener
            .set_nonblocking(true)
            .map_err(|e| format!("设置非阻塞监听失败：{e}"))?;
        let port = std_listener
            .local_addr()
            .map_err(|e| format!("读取回环端口失败：{e}"))?
            .port();
        let listener = TcpListener::from_std(std_listener)
            .map_err(|e| format!("启动回环回调监听失败：{e}"))?;
        let redirect_uri = format!("http://127.0.0.1:{port}/callback");
        let login_url = build_login_url(&demo_origin, &nonce, &redirect_uri, &challenge)?;
        let expires_at = now_millis() + DEFAULT_TTL_MS as i64;
        let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);

        let active = Arc::new(ActiveOfficial {
            nonce: nonce.clone(),
            verifier: verifier.clone(),
            login_url: login_url.clone(),
            expires_at,
            port,
            cancel_tx,
        });
        *self.current.lock().unwrap_or_else(|e| e.into_inner()) = Some(active.clone());

        let retry_info = json!({ "action": "official-login" });
        ctx.state.begin(
            "official-login",
            json!({
                "site": demo_origin,
                "loginUrl": login_url,
                "expiresAt": expires_at,
                "retry": retry_info
            }),
        )?;

        let mgr = self.clone();
        let ctx_loop = ctx.clone();
        let active_loop = active.clone();
        tauri::async_runtime::spawn(async move {
            mgr.run_callback_loop(listener, cancel_rx, ctx_loop, active_loop).await;
        });
        self.spawn_timeout_guard(ctx);

        app_open_browser(&ctx.app_handle(), &login_url).map_err(|e| {
            self.cancel(&ctx.state);
            ctx.state.fail(
                &format!("打开系统浏览器失败：{e}"),
                Some("official-login"),
                Some(json!({"action": "official-login"})),
            );
            format!("打开系统浏览器失败：{e}")
        })?;

        Ok(ctx.state.snapshot("launcher"))
    }

    async fn run_callback_loop(
        self: Arc<Self>,
        listener: TcpListener,
        mut cancel_rx: tokio::sync::watch::Receiver<bool>,
        ctx: SharedContext,
        active: Arc<ActiveOfficial>,
    ) {
        loop {
            tokio::select! {
                _ = cancel_rx.changed() => {
                    break;
                }
                accept = listener.accept() => {
                    let Ok((mut stream, _)) = accept else { break; };
                    let req = match read_http_request(&mut stream, 64 * 1024).await {
                        Ok(r) => r,
                        Err(_) => continue,
                    };
                    if req.method != "GET" || req.path != "/callback" {
                        let _ = write_http_response(&mut stream, &HttpResponse::new(404, "text/html; charset=utf-8", "")).await;
                        continue;
                    }
                    let params: HashMap<String, String> = req
                        .query
                        .as_deref()
                        .map(|q| {
                            url::form_urlencoded::parse(q.as_bytes())
                                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                                .collect()
                        })
                        .unwrap_or_default();
                    let state_param = params.get("state").cloned().unwrap_or_default();
                    let code = params.get("code").cloned().unwrap_or_default();
                    let parsed = parse_callback_payload(&state_param, &active.nonce);
                    let (router_url, valid) = match parsed {
                        Ok(ru) if !code.is_empty() => (ru, true),
                        _ => (String::new(), false),
                    };
                    if !valid {
                        let _ = write_http_response(&mut stream, &HttpResponse::new(400, "text/html; charset=utf-8", PAGE_INVALID)).await;
                        continue;
                    }

                    // 校验 current 仍是本流程再消费。
                    let still_current = {
                        let mut guard = self.current.lock().unwrap_or_else(|e| e.into_inner());
                        if guard.as_ref().map(|c| Arc::ptr_eq(c, &active)).unwrap_or(false) {
                            *guard = None;
                            true
                        } else {
                            false
                        }
                    };
                    let _ = write_http_response(&mut stream, &HttpResponse::new(200, "text/html; charset=utf-8", PAGE_OK)).await;
                    if !still_current {
                        break;
                    }
                    let verifier = active.verifier.clone();
                    let ctx_finish = ctx.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Err(err) = finish_official_login(&ctx_finish, &router_url, &code, &verifier).await {
                            if let Some(main) = ctx_finish.main_window() {
                                if let Ok(lu) = url::Url::parse(&crate::actions::launcher_url_string()) { let _ = main.navigate(lu); }
                            }
                            ctx_finish.state.fail(
                                &format!("官方站登录后打开目标失败：{err}"),
                                Some("official-login"),
                                Some(json!({"action": "official-login"})),
                            );
                        }
                    });
                    break;
                }
            }
        }
    }

    pub fn spawn_timeout_guard(&self, ctx: &SharedContext) {
        // TTL 定时器独立挂起：超时触发时取消监听并落入 error。
        if !self.is_pending() { return; }
        let manager = ctx.official_login.clone();
        let state = ctx.state.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(DEFAULT_TTL_MS)).await;
            let expired = {
                let mut guard = manager.current.lock().unwrap_or_else(|e| e.into_inner());
                if guard.as_ref().map(|a| a.expires_at <= now_millis()).unwrap_or(false) {
                    if let Some(a) = guard.take() {
                        let _ = a.cancel_tx.send(true);
                    }
                    true
                } else {
                    false
                }
            };
            if expired {
                state.fail(
                    "官方站登录等待超时，请重新发起。",
                    Some("official-login"),
                    Some(json!({"action": "official-login"})),
                );
            }
        });
    }

    pub fn debug_port(&self) -> Option<u16> {
        self.current
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|a| a.port)
    }
}

fn app_open_browser(app: &tauri::AppHandle, url: &str) -> Result<(), String> {
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

async fn finish_official_login(
    ctx: &SharedContext,
    router_url: &str,
    code: &str,
    verifier: &str,
) -> Result<(), String> {
    let target_url = validate_remote_url(router_url, &ValidateOptions::default()).await?;
    let origin = origin_of(&target_url);
    ctx.state.set_patch(&json!({
        "mode": "connecting",
        "pending": {
            "kind": "official-login",
            "startedAt": now_millis(),
            "retry": { "action": "official-login" }
        },
        "progress": { "step": 1, "total": 3, "label": "正在交换登录会话" },
        "error": null
    }))?;

    // 注意：不附带 Origin/Referer 头（服务端 csrf.js 对此有豁免）。
    let exchange = ctx
        .official_http
        .post(format!("{origin}/oauth/desktop-session"))
        .timeout(std::time::Duration::from_secs(15))
        .json(&json!({
            "code": code,
            "client_id": CLIENT_ID,
            "code_verifier": verifier
        }))
        .send()
        .await
        .map_err(|e| format!("登录票据交换请求失败：{e}"))?;
    if !exchange.status().is_success() {
        return Err(format!("登录会话交换失败（HTTP {}）", exchange.status().as_u16()));
    }
    let body: Value = exchange
        .json()
        .await
        .map_err(|_| "登录票据交换返回无效 JSON".to_string())?;
    let Some(login_url) = body.get("loginUrl").and_then(Value::as_str) else {
        return Err("服务端未返回 loginUrl 票据登录地址：当前服务端版本不支持原生票据登录，请升级服务端后重试".into());
    };
    validate_ticket_login_path(login_url)?;

    ctx.state.step(2, 3, "正在打开目标 CrewRouter");
    crate::actions::complete_official_ticket_login(ctx, &origin, login_url, &target_url).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_and_login_url_parameters_match_original() {
        let (nonce, verifier, challenge) = pkce_nonce_and_verifier();
        assert_eq!(nonce.len(), 32); // 24 字节 base64url 无填充 = 32 字符
        assert_eq!(verifier.len(), 43); // 32 字节 = 43 字符
        assert_eq!(URL_SAFE_NO_PAD.decode(&challenge).unwrap().len(), 32);
        let login = build_login_url(
            "https://demo.example",
            &nonce,
            "http://127.0.0.1:12345/callback",
            &challenge,
        )
        .unwrap();
        let u = Url::parse(&login).unwrap();
        assert_eq!(u.path(), "/store");
        let q: HashMap<_, _> = u.query_pairs().into_owned().collect();
        assert_eq!(q.get("helper_login").map(String::as_str), Some("1"));
        assert_eq!(q.get("state").map(String::as_str), Some(nonce.as_str()));
        assert_eq!(q.get("client_id").map(String::as_str), Some("crewrouter-desktop"));
        assert_eq!(q.get("scope").map(String::as_str), Some("events:report"));
        assert_eq!(q.get("code_challenge_method").map(String::as_str), Some("S256"));
        assert_eq!(q.get("redirect_uri").map(String::as_str), Some("http://127.0.0.1:12345/callback"));
    }

    #[test]
    fn callback_state_and_ticket_path_validation() {
        let (nonce, _, _) = pkce_nonce_and_verifier();
        let payload = base64url(json!({"nonce": nonce, "router_url": "https://router.example"}).to_string().as_bytes());
        let ru = parse_callback_payload(&payload, &nonce).unwrap();
        assert_eq!(ru, "https://router.example");

        let bad = base64url(json!({"nonce": "other", "router_url": "https://router.example"}).to_string().as_bytes());
        assert!(parse_callback_payload(&bad, &nonce).is_err());
        assert!(parse_callback_payload("!!!not-base64", &nonce).is_err());

        assert!(validate_ticket_login_path("/oauth/desktop-ticket?ticket=t1").is_ok());
        assert!(validate_ticket_login_path("/oauth/desktop-ticket?").is_ok());
        assert!(validate_ticket_login_path("https://evil.example/oauth/desktop-ticket?ticket=t").is_err());
        assert!(validate_ticket_login_path("/oauth/desktop-ticket://evil").is_err());
        assert!(validate_ticket_login_path("//evil.example/oauth/desktop-ticket?ticket=1").is_err());
    }
}
