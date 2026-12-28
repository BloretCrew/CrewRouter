use crate::context::{AppContext, SharedContext};
use crate::ipc::{self, Trust};
use crate::menu;
use crate::official_login::validate_ticket_login_path;
use crate::profiles::validate_local_display_name;
use crate::state::default_local_server;
use crate::url_policy::{origin_of, validate_remote_url, ValidateOptions};
use async_trait::async_trait;
use crewrouter_client_config::ConfigPrompter;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;
use url::Url;

pub const LOCAL_TOKEN_HEADER: &str = "x-crewrouter-desktop-token";

pub fn launcher_url_string() -> String {
    if cfg!(target_os = "macos") {
        "tauri://localhost/index.html".to_string()
    } else {
        "http://tauri.localhost/index.html".to_string()
    }
}

pub fn navigate_to_launcher(ctx: &AppContext) -> Result<(), String> {
    let main = ctx.main_window().ok_or_else(|| "主窗口已关闭".to_string())?;
    let url = Url::parse(&launcher_url_string()).map_err(|e| e.to_string())?;
    main.navigate(url).map_err(|e| format!("页面加载失败：{e}"))?;
    let _ = main.show();
    Ok(())
}

pub fn classify_window_sender(window: &tauri::WebviewWindow, ctx: &AppContext) -> Option<Trust> {
    if window.label() != "main" {
        return None;
    }
    let url = window.url().ok()?;
    let target = ctx.state.target();
    let runtime = ctx.state.instance_runtime();
    ipc::classify_url(url.as_str(), target.as_deref(), runtime.as_deref())
}

fn arg_string<'a>(args: &'a [Value], idx: usize) -> Option<&'a str> {
    args.get(idx).and_then(Value::as_str)
}

fn arg_or_empty_str(args: &[Value], idx: usize) -> String {
    args.get(idx)
        .map(|v| match v {
            Value::String(s) => s.clone(),
            Value::Null => String::new(),
            other => other.to_string(),
        })
        .unwrap_or_default()
}

pub async fn dispatch(
    ctx: &SharedContext,
    channel: &str,
    args: &[Value],
    trust: Trust,
) -> Result<Value, String> {
    if !ipc::is_channel_allowed(channel, trust) {
        return Err("IPC 来源不可信".into());
    }
    let audience = trust.audience();
    match channel {
        "desktop:get-client-config-target" => {
            let tool = arg_string(args, 0).unwrap_or("");
            crewrouter_client_config::get_client_config_target(tool)
        }
        "desktop:write-client-config" => {
            let req_val = args.get(0).cloned().unwrap_or(Value::Null);
            let window = ctx.main_window().ok_or_else(|| "主窗口已关闭".to_string())?;
            let original_url = window.url().map_err(|e| e.to_string())?;
            let prompter = TauriConfigPrompter {
                ctx: ctx.clone(),
                window,
                original_url,
                original_trust: trust,
            };
            crewrouter_client_config::write_client_config(req_val, &prompter).await
        }
        "desktop:get-status" => Ok(ctx.state.snapshot(audience)),
        "desktop:open-launcher" => {
            show_launcher(ctx).await?;
            Ok(ctx.state.snapshot(audience))
        }
        "desktop:start-local" => {
            let dn = arg_string(args, 0).map(str::to_string);
            start_local(ctx, dn, None).await?;
            Ok(ctx.state.snapshot(audience))
        }
        "desktop:connect-custom-remote" => {
            let url = arg_or_empty_str(args, 0);
            connect_custom(ctx, &url).await?;
            Ok(ctx.state.snapshot(audience))
        }
        "desktop:open-official-login" => {
            open_official_login(ctx).await?;
            Ok(ctx.state.snapshot(audience))
        }
        "desktop:reopen-official-login" => {
            ctx.official_login.reopen(&ctx.app_handle()).await?;
            Ok(ctx.state.snapshot(audience))
        }
        "desktop:cancel-pending" => {
            cancel_pending(ctx).await;
            Ok(ctx.state.snapshot(audience))
        }
        "desktop:clear-error" => {
            if ctx.state.mode() == "error" {
                ctx.state.reset();
            }
            Ok(ctx.state.snapshot(audience))
        }
        "desktop:retry" => {
            retry(ctx).await?;
            Ok(ctx.state.snapshot(audience))
        }
        "desktop:open-external" => {
            let url = arg_or_empty_str(args, 0);
            open_safe_external(ctx, &url).await?;
            Ok(Value::Null)
        }
        "desktop:list-profiles" => Ok(Value::Array(ctx.connection.list_profiles())),
        "desktop:switch-profile" => {
            let id = arg_or_empty_str(args, 0);
            switch_profile(ctx, &id).await?;
            Ok(ctx.state.snapshot(audience))
        }
        "desktop:rename-profile" => {
            let id = arg_or_empty_str(args, 0);
            let name = args.get(1).and_then(Value::as_str);
            match name {
                Some(n) => ctx.connection.store.rename(&id, n)?,
                None => return Err("请输入用户名。".into()),
            };
            Ok(Value::Array(ctx.connection.list_profiles()))
        }
        "desktop:delete-profile" => {
            let id = arg_or_empty_str(args, 0);
            delete_profile(ctx, &id).await?;
            Ok(Value::Array(ctx.connection.list_profiles()))
        }
        "desktop:get-settings" => {
            let local = local_status_json(ctx).await;
            Ok(json!({
                "status": ctx.state.snapshot(audience),
                "profiles": ctx.connection.list_profiles(),
                "settings": ctx.connection.store.get_settings(),
                "local": local
            }))
        }
        "desktop:save-settings" => {
            let settings = args.get(0).cloned().unwrap_or(Value::Null);
            save_settings(ctx, &settings).await
        }
        "desktop:get-update-state" => Ok(ctx.update.get_state().await),
        "desktop:set-update-config" => {
            let patch = args.get(0).cloned().unwrap_or(json!({}));
            ctx.update.set_config(&patch, Some(&ctx.app_handle())).await
        }
        "desktop:check-update" => Ok(ctx.update.check(Some(&ctx.app_handle())).await),
        "desktop:install-update" => ctx.update.install(&ctx.app_handle()).await,
        "desktop:restart-local" => {
            restart_local(ctx).await?;
            Ok(ctx.state.snapshot(audience))
        }
        "desktop:stop-local" => {
            stop_local(ctx).await?;
            Ok(ctx.state.snapshot(audience))
        }
        "desktop:open-logs" => open_logs(ctx).await.map(Value::String),
        "desktop:get-diagnostics" => Ok(diagnostics(ctx, audience).await),
        "desktop:quit" => {
            let app = ctx.app_handle();
            // 触发 ExitRequested 统一异步清理本地服务后退出。
            app.exit(0);
            Ok(Value::Null)
        }
        "desktop:restart-app" => {
            let app = ctx.app_handle();
            app.request_restart();
            Ok(Value::Null)
        }
        "desktop:confirm" => {
            let opts = args.get(0).cloned().unwrap_or(Value::Null);
            let message = opts.get("message").and_then(Value::as_str).unwrap_or("").to_string();
            let title = opts.get("title").and_then(Value::as_str).unwrap_or("").to_string();
            let danger = opts.get("danger").and_then(Value::as_bool).unwrap_or(false);
            let zh = ctx.state.language() != "en";
            let ok_label = opts
                .get("okLabel")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| if zh { "确认".into() } else { "OK".into() });
            let cancel_label = if zh { "取消" } else { "Cancel" };
            let window = ctx.main_window().ok_or_else(|| "主窗口已关闭".to_string())?;
            let ok = show_confirm_dialog(
                &window,
                &title,
                &message,
                &ok_label,
                cancel_label,
                if danger { MessageDialogKind::Warning } else { MessageDialogKind::Info },
            )
            .await;
            Ok(Value::Bool(ok))
        }
        _ => Err(format!("IPC channel 未登记：{channel}")),
    }
}

pub async fn show_confirm_dialog(
    window: &tauri::WebviewWindow,
    title: &str,
    message: &str,
    ok_label: &str,
    cancel_label: &str,
    kind: MessageDialogKind,
) -> bool {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut builder = window
        .dialog()
        .message(message.to_string())
        .title(title.to_string())
        .kind(kind)
        .buttons(MessageDialogButtons::OkCancelCustom(
            ok_label.to_string(),
            cancel_label.to_string(),
        ));
    // 回调模式不会阻塞 tokio worker，也不会与主事件循环死锁。
    builder = builder.parent(window);
    builder.show(move |confirmed| {
        let _ = tx.send(confirmed);
    });
    rx.await.unwrap_or(false)
}

struct TauriConfigPrompter {
    ctx: SharedContext,
    window: tauri::WebviewWindow,
    original_url: Url,
    original_trust: Trust,
}

#[async_trait]
impl ConfigPrompter for TauriConfigPrompter {
    async fn confirm(&self, title: &str, message: &str, detail: &str) -> bool {
        let full_message = if detail.is_empty() {
            message.to_string()
        } else {
            format!("{message}\n\n{detail}")
        };
        let zh = self.ctx.state.language() != "en";
        show_confirm_dialog(
            &self.window,
            title,
            &full_message,
            if zh { "确认" } else { "Confirm" },
            if zh { "取消" } else { "Cancel" },
            MessageDialogKind::Warning,
        )
        .await
    }

    async fn pick_directory(&self, title: &str) -> Option<PathBuf> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.window
            .dialog()
            .file()
            .set_title(title.to_string())
            .pick_folder(move |picked| {
                let _ = tx.send(picked);
            });
        let picked = rx.await.ok().flatten()?;
        picked.as_path().map(|p| p.to_path_buf())
    }

    async fn is_trusted(&self) -> bool {
        let current_trust = classify_window_sender(&self.window, &self.ctx);
        if current_trust != Some(self.original_trust) {
            return false;
        }
        match self.window.url() {
            Ok(u) => u == self.original_url,
            Err(_) => false,
        }
    }
}

pub async fn open_safe_external(ctx: &AppContext, raw: &str) -> Result<(), String> {
    let url = validate_remote_url(raw, &ValidateOptions::default()).await?;
    ctx.app_handle()
        .opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(|e| format!("打开外部链接失败：{e}"))
}

pub async fn show_launcher(ctx: &SharedContext) -> Result<(), String> {
    if ctx.passport.is_pending() {
        ctx.passport.cancel(ctx, Some("")).await;
    }
    if ctx.official_login.is_pending() {
        ctx.official_login.cancel(&ctx.state);
    }
    let keep_error = ctx.state.mode() == "error";
    ctx.state.detach_target(keep_error);
    navigate_to_launcher(ctx)
}

struct RunGuard {
    ctx: SharedContext,
    kind: String,
    retry: Value,
    seq: u64,
}

impl RunGuard {
    async fn begin(ctx: &SharedContext, kind: &str, retry: Value) -> Result<Self, String> {
        if ctx.state.is_busy() {
            return Err("已有操作正在进行，请稍候。".into());
        }
        if ctx.passport.is_pending() {
            ctx.passport.cancel(ctx, Some("")).await;
        }
        let seq = ctx.next_action_seq();
        ctx.state.begin(kind, json!({ "retry": retry }))?;
        Ok(Self {
            ctx: ctx.clone(),
            kind: kind.to_string(),
            retry,
            seq,
        })
    }

    fn is_cancelled(&self) -> bool {
        self.ctx.current_action_seq() != self.seq
    }

    fn finish_ok(&self) -> Result<Value, String> {
        Ok(self.ctx.state.snapshot("launcher"))
    }

    async fn fail_with(&self, err: String) -> Result<Value, String> {
        if self.is_cancelled() {
            return self.finish_ok();
        }
        // 连接失败后若停留在非启动页，必须先回到启动页再展示错误。
        let on_launcher = self
            .ctx
            .main_window_url()
            .map(|u| ipc::is_launcher_url_str(&u))
            .unwrap_or(true);
        if !on_launcher {
            let _ = navigate_to_launcher(&self.ctx);
        }
        self.ctx
            .state
            .fail(&err, Some(&self.kind), Some(self.retry.clone()));
        Err(err)
    }
}

struct ConnectOptions {
    name: String,
    mode: String,
    allow_localhost: bool,
    display_name: Option<String>,
    local_identity_id: Option<String>,
    profile_id: Option<String>,
    nav_url_override: Option<String>,
}

async fn connect_common(
    ctx: &SharedContext,
    url: &str,
    opts: ConnectOptions,
    guard: &RunGuard,
) -> Result<Value, String> {
    let local = opts.mode == "local";
    let total = if local { 4u32 } else { 2u32 };
    ctx.state.step(
        if local { 4 } else { 1 },
        total,
        if local { "正在读取本地服务信息" } else { "正在检查服务器" },
    );

    let id = opts
        .profile_id
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let profile = ctx
        .connection
        .connect_profile(
            &id,
            &opts.name,
            url,
            &opts.mode,
            opts.allow_localhost,
            opts.display_name.as_deref(),
            opts.local_identity_id.as_deref(),
        )
        .await?;
    if guard.is_cancelled() {
        return guard.finish_ok();
    }

    let parsed_profile_url = Url::parse(
        profile
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or(url),
    )
    .map_err(|_| "profile URL 无效".to_string())?;
    let target = origin_of(&parsed_profile_url);
    let summary = json!({
        "id": profile.get("id").cloned().unwrap_or(Value::Null),
        "name": profile.get("name").cloned().unwrap_or(Value::Null),
        "mode": profile.get("mode").cloned().unwrap_or(Value::Null),
        "lastConnectedAt": profile.get("lastConnectedAt").cloned().unwrap_or(Value::Null)
    });
    ctx.state.set_patch(&json!({
        "target": target,
        "instance": profile,
        "profile": summary,
        "progress": { "step": total, "total": total, "label": "正在打开页面" }
    }))?;

    let nav_str = opts
        .nav_url_override
        .unwrap_or_else(|| if local { format!("{target}/") } else { target.clone() });
    let nav_url = Url::parse(&nav_str).map_err(|e| format!("页面地址无效：{e}"))?;
    if let Err(e) = ctx
        .main_window()
        .ok_or_else(|| "主窗口已关闭".to_string())?
        .navigate(nav_url)
    {
        ctx.state.set_patch(&json!({ "target": null })).ok();
        return Err(format!("页面加载失败：{e}"));
    }
    if guard.is_cancelled() {
        return guard.finish_ok();
    }
    ctx.state.connected(&target, profile, summary);
    guard.finish_ok()
}

pub async fn connect_custom(ctx: &SharedContext, raw_url: &str) -> Result<Value, String> {
    let validated = validate_remote_url(raw_url, &ValidateOptions::default()).await?;
    let url = validated.to_string();
    let host = validated.host_str().unwrap_or("CrewRouter").to_string();
    let retry = json!({ "action": "custom", "payload": { "url": url } });
    let guard = RunGuard::begin(ctx, "custom", retry).await?;
    let res = connect_common(
        ctx,
        &url,
        ConnectOptions {
            name: host,
            mode: "remote".into(),
            allow_localhost: false,
            display_name: None,
            local_identity_id: None,
            profile_id: None,
            nav_url_override: None,
        },
        &guard,
    )
    .await;
    match res {
        Ok(v) => Ok(v),
        Err(e) => guard.fail_with(e).await,
    }
}

pub async fn switch_profile(ctx: &SharedContext, id: &str) -> Result<(), String> {
    let profiles = ctx.connection.list_profiles();
    let profile = profiles
        .iter()
        .find(|p| p.get("id").and_then(Value::as_str) == Some(id))
        .cloned()
        .ok_or_else(|| "profile 不存在".to_string())?;
    if profile.get("mode").and_then(Value::as_str) == Some("local") {
        let dn = profile
            .get("displayName")
            .and_then(Value::as_str)
            .map(str::to_string);
        return start_local(ctx, dn, Some(profile)).await.map(|_| ());
    }
    let url = profile.get("url").and_then(Value::as_str).unwrap_or("").to_string();
    let name = profile.get("name").and_then(Value::as_str).unwrap_or("CrewRouter").to_string();
    let retry = json!({ "action": "profile", "payload": { "id": id } });
    let guard = RunGuard::begin(ctx, "profile", retry).await?;
    let res = connect_common(
        ctx,
        &url,
        ConnectOptions {
            name,
            mode: "remote".into(),
            allow_localhost: false,
            display_name: profile.get("displayName").and_then(Value::as_str).map(str::to_string),
            local_identity_id: profile.get("localIdentityId").and_then(Value::as_str).map(str::to_string),
            profile_id: Some(id.to_string()),
            nav_url_override: None,
        },
        &guard,
    )
    .await;
    match res {
        Ok(_) => Ok(()),
        Err(e) => {
            if !guard.is_cancelled() {
                let _ = guard.fail_with(e.clone()).await;
            }
            Err(e)
        }
    }
}

pub async fn open_official_login(ctx: &SharedContext) -> Result<(), String> {
    if ctx.passport.is_pending() {
        ctx.passport.cancel(ctx, Some("")).await;
    }
    if ctx.state.is_busy() {
        return Err("已有操作正在进行，请稍候。".into());
    }
    ctx.next_action_seq();
    match ctx.official_login.start(ctx).await {
        Ok(_) => Ok(()),
        Err(e) => {
            ctx.state.fail(
                &e,
                Some("official-login"),
                Some(json!({ "action": "official-login" })),
            );
            Err(e)
        }
    }
}

pub async fn complete_official_ticket_login(
    ctx: &SharedContext,
    origin: &str,
    login_url_path: &str,
    _target_url: &Url,
) -> Result<(), String> {
    validate_ticket_login_path(login_url_path)?;
    // 官方登录回调已处于 connecting，不经过 runAction 忙碌检查（与原 officialConnect 一致）。
    let seq = ctx.next_action_seq();
    let u = Url::parse(origin).map_err(|_| "目标 origin 无效".to_string())?;
    let hostname = u.host_str().unwrap_or("CrewRouter").to_string();
    let id = ctx
        .connection
        .active_profile()
        .and_then(|p| p.get("id").and_then(Value::as_str).map(str::to_string))
        .filter(|old_id| {
            ctx.connection
                .list_profiles()
                .iter()
                .any(|p| p.get("id").and_then(Value::as_str) == Some(old_id.as_str()) && p.get("url").and_then(Value::as_str).map(|s| s.starts_with(origin)).unwrap_or(false))
        })
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let profile = ctx
        .connection
        .connect_profile(&id, &hostname, origin, "remote", false, None, None)
        .await?;
    let summary = json!({
        "id": profile.get("id").cloned().unwrap_or(Value::Null),
        "name": profile.get("name").cloned().unwrap_or(Value::Null),
        "mode": profile.get("mode").cloned().unwrap_or(Value::Null),
        "lastConnectedAt": profile.get("lastConnectedAt").cloned().unwrap_or(Value::Null)
    });
    ctx.state.set_patch(&json!({
        "target": origin,
        "instance": profile,
        "profile": summary,
        "progress": { "step": 3, "total": 3, "label": "正在打开页面" }
    }))?;
    let full_url = format!("{origin}{login_url_path}");
    let nav_url = Url::parse(&full_url).map_err(|e| format!("票据登录地址无效：{e}"))?;
    ctx.main_window()
        .ok_or_else(|| "主窗口已关闭".to_string())?
        .navigate(nav_url)
        .map_err(|e| format!("页面加载失败：{e}"))?;
    if ctx.current_action_seq() != seq {
        return Ok(());
    }
    ctx.state.connected(origin, profile, summary);
    Ok(())
}

pub async fn retry(ctx: &SharedContext) -> Result<(), String> {
    let retry_info = ctx
        .state
        .with(|d| d.error.as_ref().and_then(|e| e.get("retry")).cloned().or_else(|| d.pending.as_ref().and_then(|p| p.get("retry")).cloned()));
    let Some(info) = retry_info.filter(|v| v.is_object()) else {
        return Err("没有可重试的操作".into());
    };
    if ctx.state.mode() == "error" {
        ctx.state.reset();
    }
    let action = info.get("action").and_then(Value::as_str).unwrap_or("");
    let payload = info.get("payload").cloned().unwrap_or(Value::Null);
    match action {
        "local" => {
            let dn = payload.get("displayName").and_then(Value::as_str).map(str::to_string);
            start_local(ctx, dn, None).await.map(|_| ())
        }
        "custom" => connect_custom(ctx, payload.get("url").and_then(Value::as_str).unwrap_or("")).await.map(|_| ()),
        "profile" => switch_profile(ctx, payload.get("id").and_then(Value::as_str).unwrap_or("")).await,
        "official-login" => open_official_login(ctx).await,
        other => Err(format!("未知的重试动作：{other}")),
    }
}

pub async fn cancel_pending(ctx: &SharedContext) {
    if ctx.passport.is_pending() {
        ctx.passport.cancel(ctx, Some("")).await;
    }
    ctx.next_action_seq();
    if ctx.official_login.is_pending() {
        ctx.official_login.cancel(&ctx.state);
    }
    if ctx.state.mode() == "starting-local" {
        let mut guard = ctx.local_manager.lock().await;
        let not_ready = guard.as_ref().map(|m| !m.status().ready).unwrap_or(false);
        if not_ready {
            if let Some(mut mgr) = guard.take() {
                let _ = mgr.stop().await;
            }
            ctx.state.set_patch(&json!({ "localServer": default_local_server() })).ok();
        }
    }
    if ctx.state.is_busy() {
        ctx.state.reset();
    }
}

pub async fn delete_profile(ctx: &SharedContext, id: &str) -> Result<(), String> {
    let current_profile_id = ctx.state.with(|d| d.profile.as_ref().and_then(|p| p.get("id")).and_then(Value::as_str).map(str::to_string));
    if ctx.state.target().is_some() && current_profile_id.as_deref() == Some(id) {
        return Err("不能删除当前连接的 profile".into());
    }
    let local_profile_id = ctx.state.with(|d| d.local_profile.as_ref().and_then(|p| p.get("id")).and_then(Value::as_str).map(str::to_string));
    let local_ready = ctx.local_manager.lock().await.as_ref().map(|m| m.status().ready).unwrap_or(false);
    if local_profile_id.as_deref() == Some(id) && local_ready {
        return Err("本地服务运行中，不能删除本地 profile".into());
    }
    ctx.connection.store.remove(id)?;
    if local_profile_id.as_deref() == Some(id) {
        ctx.state.set_patch(&json!({ "localProfile": null })).ok();
    }
    if current_profile_id.as_deref() == Some(id) {
        ctx.state.set_patch(&json!({ "profile": null })).ok();
    }
    Ok(())
}

pub fn resolve_language(settings: &Value) -> String {
    if let Some(l @ ("zh" | "en")) = settings.get("language").and_then(Value::as_str) {
        return l.to_string();
    }
    for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(locale) = std::env::var(key) {
            if !locale.trim().is_empty() {
                return if locale.to_ascii_lowercase().starts_with("zh") { "zh" } else { "en" }.to_string();
            }
        }
    }
    "zh".to_string()
}

pub async fn save_settings(ctx: &SharedContext, settings: &Value) -> Result<Value, String> {
    let saved = ctx.connection.store.save_settings(settings)?;
    let theme = saved.get("theme").and_then(Value::as_str).unwrap_or("system").to_string();
    let language = resolve_language(&saved);
    if let Some(window) = ctx.main_window() {
        menu::apply_window_appearance(&window, &theme);
    }
    menu::apply_app_menu(&ctx.app_handle(), &language)?;
    ctx.state.set_patch(&json!({ "theme": theme, "language": language }))?;
    Ok(saved)
}

pub async fn open_logs(ctx: &AppContext) -> Result<String, String> {
    let local_logs = local_logs_dir(ctx).await;
    let dir: PathBuf = local_logs.map(PathBuf::from).unwrap_or_else(|| ctx.user_data.join("logs"));
    let _ = std::fs::create_dir_all(&dir);
    let path_str = dir.to_string_lossy().into_owned();
    ctx.app_handle()
        .opener()
        .open_path(&path_str, None::<&str>)
        .map_err(|e| format!("打开日志目录失败：{e}"))?;
    Ok(path_str)
}

async fn local_logs_dir(ctx: &AppContext) -> Option<String> {
    ctx.local_manager
        .lock()
        .await
        .as_ref()
        .and_then(|m| m.status().logs_dir)
}

async fn local_status_json(ctx: &AppContext) -> Value {
    ctx.local_manager
        .lock()
        .await
        .as_ref()
        .and_then(|m| serde_json::to_value(m.status()).ok())
        .unwrap_or(Value::Null)
}

pub async fn diagnostics(ctx: &AppContext, audience: &str) -> Value {
    let version = ctx
        .app
        .get()
        .map(|a| a.package_info().version.to_string())
        .unwrap_or_else(|| "27.0.0-beta.6".into());
    let snap = ctx.state.snapshot("launcher");
    let mut base = json!({
        "app": "CrewRouter Desktop",
        "version": format!("{version} · 27.0 Beta"),
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "mode": ctx.state.mode(),
        "target": ctx.state.target(),
        "runtime": snap["runtime"],
        "edition": snap["edition"]
    });
    if audience == "remoteConsole" {
        return base;
    }
    let local = ctx.local_manager.lock().await;
    let local_server = match local.as_ref() {
        Some(m) => {
            let st = m.status();
            json!({
                "ready": st.ready,
                "port": st.port,
                "version": st.version,
                "database": st.database
            })
        }
        None => Value::Null,
    };
    let profile_id = snap["profile"]["id"].clone();
    if let Some(obj) = base.as_object_mut() {
        obj.insert("profileId".into(), profile_id);
        obj.insert("localServer".into(), local_server);
        obj.insert("electron".into(), Value::Null);
        obj.insert("node".into(), Value::Null);
    }
    base
}

pub fn handle_protocol_url(ctx: &SharedContext, raw: &str) -> bool {
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    let is_connect = url.scheme() == "crewrouter"
        && (url.host_str() == Some("connect") || (url.host_str().is_none() && url.path() == "connect"));
    if !is_connect {
        return false;
    }
    let mut server_url = String::new();
    for (k, v) in url.query_pairs() {
        if k == "serverUrl" || k == "url" {
            server_url = v.into_owned();
            if k == "serverUrl" {
                break;
            }
        }
    }
    ctx.state
        .set_patch(&json!({
            "prefill": if server_url.is_empty() { Value::Null } else { json!({ "serverUrl": server_url }) }
        }))
        .ok();
    let c = ctx.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = show_launcher(&c).await {
            eprintln!("[deep-link] show launcher failed: {e}");
        }
        if let Some(main) = c.main_window() {
            let _ = main.unminimize();
            let _ = main.show();
            let _ = main.set_focus();
        }
    });
    true
}

pub fn app_quitting_cleanup(app: &AppHandle) {
    let ctx: SharedContext = app.state::<Arc<AppContext>>().inner().clone();
    tauri::async_runtime::spawn(async move {
        cleanup_before_exit(&ctx).await;
    });
}

pub async fn cleanup_before_exit(ctx: &SharedContext) {
    ctx.official_login.cancel(&ctx.state);
    if ctx.passport.is_pending() {
        ctx.passport.cancel(ctx, Some("")).await;
    }
    let mut guard = ctx.local_manager.lock().await;
    if let Some(mut mgr) = guard.take() {
        let _ = mgr.stop().await;
    }
}

// ---------------- Local 接入 ----------------

pub fn pick_local_status(status: &crewrouter_local_runtime::LocalStatus) -> Value {
    json!({
        "ready": status.ready,
        "pid": status.pid,
        "port": status.port,
        "baseUrl": status.base_url,
        "logsDir": status.logs_dir,
        "version": status.version
    })
}

pub async fn start_local(
    ctx: &SharedContext,
    display_name: Option<String>,
    selected_profile: Option<Value>,
) -> Result<Value, String> {
    #[cfg(not(feature = "local"))]
    {
        let _ = (ctx, display_name, selected_profile);
        return Err("当前构建未启用本地运行模式（feature local）。".into());
    }
    #[cfg(feature = "local")]
    {
        let app_id_ok = std::env::var("CREWROUTER_DESKTOP_PASSPORT_APP_ID").map(|v| !v.trim().is_empty()).unwrap_or(false);
        let secret_ok = std::env::var("CREWROUTER_DESKTOP_PASSPORT_APP_SECRET").map(|v| !v.trim().is_empty()).unwrap_or(false);
        if !app_id_ok || !secret_ok {
            return Err("27.0 Beta 暂不支持开箱使用 Desktop Local；请连接远程 CrewRouter。".into());
        }

        let active = ctx.connection.active_profile();
        let state_local = ctx.state.with(|d| d.local_profile.clone());
        let profile = selected_profile
            .filter(|p| p.get("mode").and_then(Value::as_str) == Some("local"))
            .or_else(|| state_local.filter(|p| p.get("mode").and_then(Value::as_str) == Some("local")))
            .or_else(|| active.filter(|p| p.get("mode").and_then(Value::as_str) == Some("local")));

        let mut resolved_name = profile
            .as_ref()
            .and_then(|p| p.get("displayName").and_then(Value::as_str))
            .map(str::to_string)
            .filter(|s| !s.trim().is_empty());
        if let Some(raw) = display_name.as_deref().filter(|s| !s.trim().is_empty()) {
            resolved_name = Some(validate_local_display_name(Some(raw))?);
        }
        let Some(resolved_name) = resolved_name else {
            return Err("首次本地使用需要先设置用户名。".into());
        };
        let local_identity_id = profile
            .as_ref()
            .and_then(|p| p.get("localIdentityId").and_then(Value::as_str))
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let retry = json!({ "action": "local", "payload": { "displayName": resolved_name } });
        let guard = RunGuard::begin(ctx, "local", retry.clone()).await?;
        let res = start_local_inner(
            ctx,
            &resolved_name,
            &local_identity_id,
            profile.as_ref(),
            &guard,
        )
        .await;
        match res {
            Ok(v) => Ok(v),
            Err(e) => {
                if guard.is_cancelled() {
                    return guard.finish_ok();
                }
                let on_launcher = ctx
                    .main_window_url()
                    .map(|u| ipc::is_launcher_url_str(&u))
                    .unwrap_or(true);
                if !on_launcher {
                    let _ = navigate_to_launcher(ctx);
                }
                ctx.state.fail(&e, Some("local"), Some(retry));
                Err(e)
            }
        }
    }
}

#[cfg(feature = "local")]
async fn start_local_inner(
    ctx: &SharedContext,
    resolved_name: &str,
    local_identity_id: &str,
    profile: Option<&Value>,
    guard: &RunGuard,
) -> Result<Value, String> {
    let (base_url, ticket_full_url) = {
        let mut lm = ctx.local_manager.lock().await;
        let reusable = lm
            .as_ref()
            .map(|m| {
                m.status().ready
                    && m.options.display_name == resolved_name
                    && m.options.local_identity_id == local_identity_id
            })
            .unwrap_or(false);
        if !reusable {
            if let Some(mut old) = lm.take() {
                let _ = old.stop().await;
            }
            let options = build_local_options(ctx, resolved_name, local_identity_id);
            let mut manager = crewrouter_local_runtime::LocalManager::new(options);
            let state_for_progress = ctx.state.clone();
            let progress: Arc<dyn Fn(u32, u32, &str) + Send + Sync> =
                Arc::new(move |step, total, label| {
                    state_for_progress.step(step, total, label);
                });
            if let Err(e) = manager.start(Some(progress)).await {
                let _ = manager.stop().await;
                ctx.state.set_patch(&json!({ "localServer": default_local_server() })).ok();
                return Err(e);
            }
            *lm = Some(manager);
        }
        let mgr = lm.as_ref().expect("local manager just set");
        let status = mgr.status();
        ctx.state
            .set_patch(&json!({ "localServer": pick_local_status(&status) }))
            .ok();
        if guard.is_cancelled() {
            return guard.finish_ok();
        }
        let base = status
            .base_url
            .clone()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "本地服务启动成功但未返回 baseUrl".to_string())?
            .trim_end_matches('/')
            .to_string();
        // 用本地一次性会话票据登录并跳转控制台首页，避免把 token 暴露在 URL。
        let ticket = mgr.issue_session_ticket(&ctx.http).await?;
        let full_ticket = if ticket.starts_with("http://") || ticket.starts_with("https://") {
            ticket
        } else if ticket.starts_with('/') {
            format!("{base}{ticket}")
        } else {
            format!("{base}/{ticket}")
        };
        (base, Some(full_ticket))
    };

    let profile_id = profile
        .and_then(|p| p.get("id").and_then(Value::as_str))
        .map(str::to_string);
    let result = connect_common(
        ctx,
        &base_url,
        ConnectOptions {
            name: resolved_name.to_string(),
            mode: "local".into(),
            allow_localhost: true,
            display_name: Some(resolved_name.to_string()),
            local_identity_id: Some(local_identity_id.to_string()),
            profile_id,
            nav_url_override: ticket_full_url,
        },
        guard,
    )
    .await?;
    ctx.state
        .set_patch(&json!({ "localProfile": ctx.connection.store.get_active() }))
        .ok();
    Ok(result)
}

#[cfg(feature = "local")]
fn build_local_options(
    ctx: &AppContext,
    display_name: &str,
    local_identity_id: &str,
) -> crewrouter_local_runtime::LocalOptions {
    let app = ctx.app_handle();
    let resource_dir = app.path().resource_dir().ok();
    let server_root = resource_dir
        .as_ref()
        .map(|r| r.join("server"))
        .filter(|p| p.is_dir());
    let postgres_native_dir = resource_dir
        .as_ref()
        .map(|r| r.join("postgres"))
        .filter(|p| p.is_dir())
        .or_else(|| {
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("resources/postgres")
                .is_dir()
                .then(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/postgres"))
                .filter(|p| p.is_dir())
        });

    // 主协调者约定：优先 CREWROUTER_NODE_BINARY，其次打包态主程序同目录 node/node.exe。
    let node_binary = std::env::var("CREWROUTER_NODE_BINARY")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            if !cfg!(debug_assertions) {
                std::env::current_exe()
                    .ok()
                    .and_then(|exe| exe.parent().map(|d| d.to_path_buf()))
                    .map(|dir| dir.join(if cfg!(target_os = "windows") { "node.exe" } else { "node" }))
                    .filter(|p| p.is_file())
            } else {
                None
            }
        });

    let packaged = !cfg!(debug_assertions);
    let mut env_map = std::env::vars().collect::<std::collections::BTreeMap<String, String>>();
    env_map.insert("CREWROUTER_DESKTOP_LOCAL".into(), "1".into());

    crewrouter_local_runtime::LocalOptions {
        user_data: ctx.user_data.clone(),
        server_root,
        postgres_native_dir,
        node_binary,
        mode: if packaged { "packaged".into() } else { "development".into() },
        host: "127.0.0.1".into(),
        display_name: display_name.to_string(),
        local_identity_id: local_identity_id.to_string(),
        env: env_map,
        startup_timeout_ms: 120_000,
    }
}

pub async fn stop_local(ctx: &SharedContext) -> Result<(), String> {
    if ctx.passport.is_pending() {
        ctx.passport.cancel(ctx, Some("")).await;
    }
    let on_local = ctx.state.instance_runtime().as_deref() == Some("desktop-local");
    if on_local {
        show_launcher(ctx).await.ok();
    }
    let mut guard = ctx.local_manager.lock().await;
    if let Some(mut mgr) = guard.take() {
        mgr.stop().await?;
    }
    ctx.state
        .set_patch(&json!({ "localServer": default_local_server() }))
        .ok();
    Ok(())
}

pub async fn restart_local(ctx: &SharedContext) -> Result<Value, String> {
    let display_name = {
        let guard = ctx.local_manager.lock().await;
        guard.as_ref().map(|m| m.options.display_name.clone())
    }
    .or_else(|| {
        ctx.state
            .with(|d| d.local_profile.as_ref().and_then(|p| p.get("displayName")).and_then(Value::as_str).map(str::to_string))
    });
    stop_local(ctx).await?;
    start_local(ctx, display_name, None).await
}

