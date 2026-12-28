use crate::context::{AppContext, SharedContext};
use std::sync::{Arc, Mutex};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use url::Url;

pub const DEFAULT_PASSPORT_ORIGIN: &str = "https://passport.bloret.net";
pub const DEFAULT_TIMEOUT_MS: u64 = 5 * 60 * 1000;
const PROVIDER_ORIGINS: [&str; 3] = [
    "https://github.com",
    "https://open.feishu.cn",
    "https://passport.feishu.cn",
];

pub fn passport_origin(raw: &str) -> Result<String, String> {
    let url = Url::parse(raw).map_err(|_| "PassPort origin 配置无效".to_string())?;
    let host = url
        .host_str()
        .unwrap_or("")
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    let loopback = matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1");
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
        || !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
    {
        return Err("PassPort origin 配置无效".to_string());
    }
    Ok(url.origin().ascii_serialization())
}

pub fn third_party_authorization(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && PROVIDER_ORIGINS.contains(&url.origin().ascii_serialization().as_str())
}

pub fn passport_navigation_allowed(
    url: &Url,
    target_origin: &str,
    passport_origin: &str,
    callback_seen: bool,
) -> (bool, bool) {
    if !url.username().is_empty() || url.password().is_some() || !matches!(url.scheme(), "http" | "https") {
        return (false, callback_seen);
    }
    let origin = url.origin().ascii_serialization();
    if origin == passport_origin || third_party_authorization(url) {
        return (true, callback_seen);
    }
    if origin != target_origin {
        return (false, callback_seen);
    }
    if url.path() == "/auth/passport/callback" {
        return (true, true);
    }
    if callback_seen && url.path() == "/console" && url.query().is_none() && url.fragment().is_none() {
        return (true, callback_seen);
    }
    (false, callback_seen)
}

pub(crate) struct FlowInner {
    callback_seen: bool,
    completed: bool,
    closing: bool,
}

pub struct PassportFlow {
    pub target: String,
    pub passport_origin: String,
    pub(crate) inner: Mutex<FlowInner>,
}

pub struct PassportManager {
    current: Mutex<Option<Arc<PassportFlow>>>,
}

impl Default for PassportManager {
    fn default() -> Self {
        Self::new()
    }
}

impl PassportManager {
    pub fn new() -> Self {
        Self {
            current: Mutex::new(None),
        }
    }

    pub fn is_pending(&self) -> bool {
        self.current.lock().unwrap_or_else(|e| e.into_inner()).is_some()
    }

    pub fn local_target(ctx: &AppContext) -> Option<String> {
        if ctx.state.instance_runtime().as_deref() != Some("desktop-local") {
            return None;
        }
        let target = ctx.state.target()?;
        let cur_url = ctx.main_window_url()?;
        let parsed = Url::parse(&cur_url).ok()?;
        if parsed.origin().ascii_serialization() == target {
            Some(target)
        } else {
            None
        }
    }

    /// 主窗口 on_navigation 拦截本地 PassPort 入口：Some(true) 打开子窗口并阻止主窗口跳转。
    pub fn should_intercept_entry(ctx: &AppContext, url: &Url) -> Option<bool> {
        if ctx.state.instance_runtime().as_deref() != Some("desktop-local") {
            return None;
        }
        let target = ctx.state.target()?;
        if url.origin().ascii_serialization() != target || url.path() != "/auth/passport" {
            return None;
        }
        if !url.username().is_empty() || url.password().is_some() {
            return Some(false);
        }
        Some(true)
    }

    fn is_current(&self, flow: &Arc<PassportFlow>) -> bool {
        self.current
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|cur| Arc::ptr_eq(cur, flow))
            .unwrap_or(false)
    }

    pub async fn start(self: &Arc<Self>, ctx: &SharedContext, entry: String) {
        if self.is_pending() {
            if let Some(w) = ctx.app_handle().get_webview_window("local-passport") {
                let _ = w.set_focus();
            }
            return;
        }
        let Some(target) = Self::local_target(ctx) else {
            return;
        };

        let status_url = format!("{target}/auth/status");
        let resp = ctx
            .http
            .get(&status_url)
            .timeout(std::time::Duration::from_secs(8))
            .send()
            .await;
        let flow = match resp {
            Ok(r) if r.status().is_success() => {
                let body: serde_json::Value = r.json().await.unwrap_or_default();
                if body.get("passportConfigured").and_then(|v| v.as_bool()) == Some(false) {
                    alert_local(
                        ctx,
                        &target,
                        "本地 PassPort 登录尚未配置，请按 Desktop 部署说明配置应用后重启",
                    );
                    return;
                }
                let raw_origin = body
                    .get("passportOrigin")
                    .and_then(|v| v.as_str())
                    .unwrap_or(DEFAULT_PASSPORT_ORIGIN);
                match passport_origin(raw_origin) {
                    Ok(o) => Arc::new(PassportFlow {
                        target: target.clone(),
                        passport_origin: o,
                        inner: Mutex::new(FlowInner {
                            callback_seen: false,
                            completed: false,
                            closing: false,
                        }),
                    }),
                    Err(e) => {
                        alert_local(ctx, &target, &e);
                        return;
                    }
                }
            }
            Ok(r) => {
                alert_local(ctx, &target, &format!("认证状态返回 HTTP {}", r.status().as_u16()));
                return;
            }
            Err(e) => {
                alert_local(ctx, &target, &format!("授权失败：{e}"));
                return;
            }
        };

        // 元数据返回后再次检查未取消、目标未变、无并发新流程。
        if Self::local_target(ctx).as_deref() != Some(target.as_str()) {
            return;
        }
        {
            let mut slot = self.current.lock().unwrap_or_else(|e| e.into_inner());
            if slot.is_some() {
                return;
            }
            *slot = Some(flow.clone());
        }

        alert_local(ctx, &target, "");
        let app = ctx.app_handle();
        let entry_url = match Url::parse(&entry) {
            Ok(u) => u,
            Err(e) => {
                self.finish_and_close(ctx, &flow).await;
                alert_local(ctx, &target, &format!("授权地址无效：{e}"));
                return;
            }
        };

        let make_base = || {
            WebviewWindowBuilder::new(
                &app,
                "local-passport",
                WebviewUrl::External(entry_url.clone()),
            )
        };
        let base = if let Some(main) = app.get_webview_window("main") {
            match make_base().parent(&main) {
                Ok(b) => b,
                Err(_) => make_base(),
            }
        } else {
            make_base()
        };

        // 子窗口不挂载任何 initialization_script，因此不会携带 window.crewrouterDesktop。
        let flow_for_nav = flow.clone();
        let flow_for_page = flow.clone();
        let flow_for_timeout = flow.clone();
        let ctx_for_page = ctx.clone();

        let builder = base
            .title("Bloret PassPort 登录")
            .inner_size(600.0, 760.0)
            .visible(false)
            .on_navigation(move |url| {
                let cb_seen = {
                    let g = flow_for_nav.inner.lock().unwrap_or_else(|e| e.into_inner());
                    if g.completed || g.closing {
                        return false;
                    }
                    g.callback_seen
                };
                let (allowed, next_cb) = passport_navigation_allowed(
                    url,
                    &flow_for_nav.target,
                    &flow_for_nav.passport_origin,
                    cb_seen,
                );
                if allowed {
                    flow_for_nav
                        .inner
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .callback_seen = next_cb;
                }
                allowed
            })
            .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny)
            .on_page_load(move |webview, payload| {
                if payload.event() != tauri::webview::PageLoadEvent::Finished {
                    return;
                }
                let _ = webview.show();
                let url = payload.url();
                if url.origin().ascii_serialization() != flow_for_page.target {
                    return;
                }
                let path = url.path().to_string();
                if path == "/" {
                    let flow_ref = flow_for_page.clone();
                    let ctx_ref = ctx_for_page.clone();
                    tauri::async_runtime::spawn(async move {
                        if ctx_ref.passport.is_current(&flow_ref) {
                            let _ = flow_ref.cancel_via_server(&ctx_ref, "授权失败，请重新登录。").await;
                            ctx_ref.passport.finish_and_close(&ctx_ref, &flow_ref).await;
                        }
                    });
                    return;
                }
                if path != "/console" || url.query().map(|q| !q.is_empty()).unwrap_or(false) {
                    return;
                }
                {
                    let mut g = flow_for_page.inner.lock().unwrap_or_else(|e| e.into_inner());
                    if g.completed || g.closing {
                        return;
                    }
                    g.completed = true;
                }
                let flow_ref = flow_for_page.clone();
                let ctx_ref = ctx_for_page.clone();
                tauri::async_runtime::spawn(async move {
                    ctx_ref.passport.complete_success(&ctx_ref, &flow_ref).await;
                });
            });

        match builder.build() {
            Ok(win) => {
                let _ = win.set_focus();
                let manager = ctx.passport.clone();
                let ctx_timeout = ctx.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(DEFAULT_TIMEOUT_MS)).await;
                    if manager.is_current(&flow_for_timeout) {
                        manager
                            .cancel(&ctx_timeout, Some("登录等待超时，请重新登录。"))
                            .await;
                    }
                });
            }
            Err(e) => {
                let _ = self.current.lock().unwrap_or_else(|e| e.into_inner()).take();
                alert_local(ctx, &target, &format!("授权窗口创建失败：{e}"));
            }
        }
    }

    pub async fn finish_and_close(&self, ctx: &AppContext, flow: &Arc<PassportFlow>) {
        {
            let mut slot = self.current.lock().unwrap_or_else(|e| e.into_inner());
            if slot.as_ref().map(|cur| Arc::ptr_eq(cur, flow)).unwrap_or(false) {
                slot.take();
            }
        }
        flow.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .completed = true;
        if let Some(w) = ctx.app_handle().get_webview_window("local-passport") {
            let _ = w.close();
        }
    }

    pub async fn complete_success(&self, ctx: &SharedContext, flow: &Arc<PassportFlow>) {
        self.finish_and_close(ctx, flow).await;
        let console_url = format!("{}/console", flow.target);
        if let Some(main) = ctx.main_window() {
            if let Ok(u) = Url::parse(&console_url) {
                let _ = main.navigate(u);
            }
            let _ = main.show();
            let _ = main.set_focus();
        }
    }

    pub async fn cancel(&self, ctx: &SharedContext, message: Option<&str>) -> bool {
        let taken = self
            .current
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        let Some(flow) = taken else {
            return false;
        };
        flow.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .closing = true;
        if let Some(w) = ctx.app_handle().get_webview_window("local-passport") {
            let _ = w.close();
        }
        flow.cancel_via_server(ctx, message.unwrap_or("已取消登录，可重新登录。"))
            .await;
        true
    }

    pub async fn handle_user_close(&self, ctx: &SharedContext) {
        self.cancel(ctx, Some("已取消登录，可重新登录。")).await;
    }
}

impl PassportFlow {
    pub async fn cancel_via_server(&self, ctx: &AppContext, message: &str) {
        let url = format!("{}/auth/passport/cancel", self.target);
        let mut req = ctx
            .http
            .get(&url)
            .timeout(std::time::Duration::from_secs(8));
        if let Some(t) = current_local_token(ctx).await {
            req = req.header("x-crewrouter-desktop-token", t);
        }
        match req.send().await {
            Ok(r) if r.status().is_success() => {
                alert_local(ctx, &self.target, message);
            }
            Ok(r) => {
                alert_local(ctx, &self.target, &format!("取消授权失败，请重试：HTTP {}", r.status().as_u16()));
            }
            Err(e) => {
                alert_local(ctx, &self.target, &format!("取消授权失败，请重试：{e}"));
            }
        }
    }
}

async fn current_local_token(ctx: &AppContext) -> Option<String> {
    #[cfg(feature = "local")]
    {
        let guard = ctx.local_manager.lock().await;
        guard.as_ref().and_then(|m| m.local_token())
    }
    #[cfg(not(feature = "local"))]
    {
        None
    }
}

fn alert_local(ctx: &AppContext, target: &str, message: &str) {
    let Some(main) = ctx.main_window() else {
        return;
    };
    let Ok(cur) = main.url() else {
        return;
    };
    if cur.origin().ascii_serialization() != target {
        return;
    }
    let js = format!(
        "(() => {{ const el = document.getElementById('errorMessage'); if (el) {{ el.textContent = {}; el.hidden = !el.textContent; el.classList.toggle('show', Boolean(el.textContent)); }} }})()",
        serde_json::to_string(message).unwrap_or_else(|_| "\"\"".into())
    );
    let _ = main.eval(js);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passport_origin_validation_matches_js() {
        assert_eq!(passport_origin(DEFAULT_PASSPORT_ORIGIN).unwrap(), DEFAULT_PASSPORT_ORIGIN);
        assert_eq!(passport_origin("http://127.0.0.1:9876").unwrap(), "http://127.0.0.1:9876");
        for bad in [
            "http://example.com",
            "https://user:pw@example.com",
            "https://example.com/path",
            "https://example.com/?token=x",
            "file:///tmp",
            "https://example.com?a=1",
            "https://example.com/#x",
        ] {
            assert!(passport_origin(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn navigation_whitelist_allows_third_party_and_callback_only_after_flow() {
        let local = "http://127.0.0.1:43210";
        let pp = "https://passport.bloret.net";
        let allowed = [
            "https://passport.bloret.net/oauth/authorize?client_id=x",
            "https://github.com/login/oauth/authorize?client_id=x",
            "https://github.com/session",
            "https://github.com/sessions/two-factor",
            "https://github.com/login/device#verify",
            "https://open.feishu.cn/open-apis/authen/v1/authorize?app_id=mock",
            "https://passport.feishu.cn/accounts/page/login?app_id=mock",
            "https://passport.feishu.cn/suite/passport/auth",
        ];
        for u in allowed {
            let url = Url::parse(u).unwrap();
            assert!(passport_navigation_allowed(&url, local, pp, false).0, "{u}");
        }
        let blocked = [
            "http://github.com/login",
            "http://passport.feishu.cn/login",
            "https://github.com.evil.example/login",
            "https://evil.github.com/login",
            "https://github.com:444/login",
            "https://user:pw@github.com/login",
            "https://github.com@evil.example/login",
            "https://api.github.com/user",
            "https://accounts.feishu.cn/login",
            "https://feishu.cn/login",
            "https://passport.feishu.cn.evil.example/login",
            "https://passport.feishu.cn:444/login",
            "https://user@passport.feishu.cn/login",
            "javascript:alert(1)",
            "data:text/html,evil",
        ];
        for u in blocked {
            let url = Url::parse(u).unwrap();
            assert!(!passport_navigation_allowed(&url, local, pp, false).0, "{u}");
        }

        let cancel_url = Url::parse(&format!("{local}/auth/passport/cancel")).unwrap();
        assert!(!passport_navigation_allowed(&cancel_url, local, pp, true).0);
        let console_url = Url::parse(&format!("{local}/console")).unwrap();
        assert!(!passport_navigation_allowed(&console_url, local, pp, false).0, "回调前不允许 console");
        assert!(passport_navigation_allowed(&console_url, local, pp, true).0, "回调后允许 console");
        let console_q = Url::parse(&format!("{local}/console?x=1")).unwrap();
        assert!(!passport_navigation_allowed(&console_q, local, pp, true).0);
        let cb = Url::parse(&format!("{local}/auth/passport/callback?code=a")).unwrap();
        let (ok_cb, next_cb) = passport_navigation_allowed(&cb, local, pp, false);
        assert!(ok_cb && next_cb);
    }
}
