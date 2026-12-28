pub mod actions;
pub mod bridge_http;
pub mod connection;
pub mod context;
pub mod http_util;
pub mod ipc;
pub mod local_passport;
pub mod menu;
pub mod official_login;
pub mod profiles;
pub mod state;
pub mod update;
pub mod url_policy;

use context::{AppContext, SharedContext};
use serde_json::Value;
use state::AppState;
use std::io::Write as _;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_deep_link::DeepLinkExt;

static SMOKE_FINISHED: AtomicBool = AtomicBool::new(false);
static SMOKE_DEADLINE: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

const CONSOLE_DESKTOP_FIX_JS: &str = "(() => { document.getElementById('desktop-settings')?.remove(); const card = document.getElementById('desktopSettingsCard'); if (card) card.hidden = false; })()";

fn is_smoke_mode() -> bool {
    std::env::var("CREWROUTER_DESKTOP_SMOKE").map(|v| v == "1").unwrap_or(false)
}

fn smoke_deadline() -> std::time::Instant {
    *SMOKE_DEADLINE.get_or_init(|| std::time::Instant::now() + Duration::from_secs(25))
}

fn run_smoke_eval(window: &WebviewWindow) {
    if SMOKE_FINISHED.load(Ordering::SeqCst) {
        return;
    }
    if std::time::Instant::now() > smoke_deadline() {
        if !SMOKE_FINISHED.swap(true, Ordering::SeqCst) {
            eprintln!("CR_TAURI_SMOKE_FAIL (deadline exceeded)");
            let _ = std::io::stderr().flush();
            std::process::exit(2);
        }
        return;
    }
    let w = window.clone();
    let script = r#"(function(){ try { return JSON.stringify({ href: location.href, ready: document.readyState, bridge: typeof window.crewrouterDesktop, launcher: !!document.getElementById('launcher'), err: window.__crBridgeInitError || null }); } catch (e) { return 'eval-ex:' + e; } })()"#;
    let _ = window.eval_with_callback(script, move |result| {
        eprintln!("[smoke] eval result: {}", result.chars().take(600).collect::<String>());
        let normalized = result.replace(r#"\""#, "\"");
        if normalized.contains(r#""bridge":"object""#) && normalized.contains(r#""launcher":true"#) {
            if !SMOKE_FINISHED.swap(true, Ordering::SeqCst) {
                println!("CR_TAURI_SMOKE_OK");
                let _ = std::io::stdout().flush();
                std::process::exit(0);
            }
            return;
        }
        let retry_w = w.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(1));
            run_smoke_eval(&retry_w);
        });
    });
}

#[tauri::command]
async fn desktop_invoke(
    window: tauri::WebviewWindow,
    channel: String,
    args: Vec<Value>,
    state: tauri::State<'_, SharedContext>,
) -> Result<Value, String> {
    let ctx: &SharedContext = state.inner();
    let trust = actions::classify_window_sender(&window, ctx).ok_or_else(|| "IPC 来源不可信".to_string())?;
    if !ipc::is_channel_allowed(&channel, trust) {
        return Err("IPC 来源不可信".into());
    }
    actions::dispatch(ctx, &channel, &args, trust).await
}

pub fn run() {
    let builder = tauri::Builder::default()
        // 单实例插件要求最先注册。
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.unminimize();
                let _ = main.show();
                let _ = main.set_focus();
            }
            if let Some(protocol_arg) = args.iter().find(|a| a.starts_with("crewrouter://")) {
                if let Some(state) = app.try_state::<SharedContext>() {
                    actions::handle_protocol_url(state.inner(), protocol_arg);
                }
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![desktop_invoke])
        .on_menu_event(|app, event| menu::handle_menu_event(app, &event))
        .setup(|app| {
            let user_data = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("crewrouter-desktop"));
            std::fs::create_dir_all(&user_data).ok();

            // 纯 Rust loopback bridge HTTP：仅绑定 127.0.0.1:0。
            let std_listener = std::net::TcpListener::bind("127.0.0.1:0")?;
            std_listener.set_nonblocking(true)?;
            let bridge_port = std_listener.local_addr()?.port();
            let bridge_script =
                include_str!("bridge_init.js").replace("__CR_BRIDGE_PORT__", &bridge_port.to_string());

            let http = reqwest::Client::builder()
                .timeout(Duration::from_secs(10))
                .cookie_store(true)
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|e| -> Box<dyn std::error::Error> { e.into() })?;
            let official_http = reqwest::Client::builder()
                .timeout(Duration::from_secs(20))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|e| -> Box<dyn std::error::Error> { e.into() })?;

            let store = profiles::ProfileStore::new(user_data.join("profiles.json"));
            let initial_settings = store.get_settings();
            let initial_theme = initial_settings["theme"].as_str().unwrap_or("system").to_string();
            let initial_language = actions::resolve_language(&initial_settings);
            let active_profile = store.get_active();

            let app_state = AppState::new();
            app_state
                .set_patch(&serde_json::json!({ "theme": initial_theme, "language": initial_language }))
                .ok();
            if active_profile
                .as_ref()
                .and_then(|p| p.get("mode").and_then(Value::as_str))
                == Some("local")
                && active_profile
                    .as_ref()
                    .and_then(|p| p.get("displayName").and_then(Value::as_str))
                    .map(|s| !s.is_empty())
                    .unwrap_or(false)
            {
                app_state
                    .set_patch(&serde_json::json!({ "localProfile": active_profile }))
                    .ok();
            }

            let demo_url = std::env::var("CREWROUTER_DEMO_URL")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "https://crewrouter.bloret.net".to_string());

            let connection = connection::ConnectionManager::new(store, http.clone());
            let current_version = app.handle().package_info().version.to_string();
            let update_mgr = std::sync::Arc::new(update::UpdateManager::new(
                user_data.join("updates"),
                current_version,
                std::env::consts::OS.to_string(),
                std::env::consts::ARCH.to_string(),
                std::env::var_os("APPIMAGE").map(std::path::PathBuf::from),
            ));
            let ctx = Arc::new(AppContext {
                app: std::sync::OnceLock::new(),
                user_data,
                state: app_state.clone(),
                connection,
                http,
                official_http,
                local_manager: tokio::sync::Mutex::new(None),
                official_login: Arc::new(official_login::OfficialLoginManager::new()),
                passport: Arc::new(local_passport::PassportManager::new()),
                action_seq: std::sync::atomic::AtomicU64::new(0),
                quitting: AtomicBool::new(false),
                zoom_percent: std::sync::atomic::AtomicU32::new(100),
                demo_url,
                bridge_port,
                bridge_script: bridge_script.clone(),
                update: update_mgr,
            });
            ctx.app.set(app.handle().clone()).ok();
            app.manage(ctx.clone());
            if !is_smoke_mode() {
                ctx.update.clone().start_background(app.handle().clone());
            }

            // 启动 bridge HTTP accept 循环（tokio runtime 内转换 std listener）。
            {
                let provider_ctx = ctx.clone();
                let security: bridge_http::SecurityProvider = Arc::new(move || {
                    bridge_http::BridgeSecurityContext {
                        port: provider_ctx.bridge_port,
                        target_origin: provider_ctx.state.target(),
                        local_runtime: provider_ctx.state.instance_runtime().as_deref()
                            == Some("desktop-local"),
                        main_window_origin: provider_ctx
                            .main_window()
                            .and_then(|w| w.url().ok())
                            .map(|u| u.origin().ascii_serialization()),
                    }
                });
                let handler_ctx = ctx.clone();
                let handler: bridge_http::RpcHandler =
                    Arc::new(move |trust, channel, args| {
                        let ctx = handler_ctx.clone();
                        Box::pin(async move {
                            actions::dispatch(&ctx, &channel, &args, trust).await
                        })
                    });
                tauri::async_runtime::spawn(async move {
                    match tokio::net::TcpListener::from_std(std_listener) {
                        Ok(tokio_listener) => {
                            if let Err(e) = bridge_http::serve_bridge(tokio_listener, security, handler).await {
                                eprintln!("[bridge-http] server exited: {e}");
                            }
                        }
                        Err(e) => eprintln!("[bridge-http] listener init failed: {e}"),
                    }
                });
            }

            // 状态变更订阅：向主窗口推送按当前页面裁剪后的 desktop:status 快照，并同步窗口主题背景。
            {
                let mut changes = app_state.subscribe();
                let handle = app.handle().clone();
                let ctx_state = ctx.clone();
                tauri::async_runtime::spawn(async move {
                    let mut last_theme = ctx_state.state.theme();
                    loop {
                        match changes.recv().await {
                            Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                let audience = ctx_state.audience_for_window();
                                let snapshot = ctx_state.state.snapshot(audience);
                                let _ = handle.emit_to("main", "desktop:status", snapshot);
                                let theme = ctx_state.state.theme();
                                if theme != last_theme {
                                    last_theme = theme.clone();
                                    if let Some(w) = handle.get_webview_window("main") {
                                        menu::apply_window_appearance(&w, &theme);
                                    }
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        }
                    }
                });
            }

            // 主窗口：使用 tauri.conf.json 中的 main 窗口配置，并挂载桥脚本与原生导航策略。
            let window_config = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "main")
                .cloned()
                .ok_or_else(|| -> Box<dyn std::error::Error> { "tauri.conf.json 缺少 main 窗口配置".into() })?;
            let app_handle_for_builder = app.handle().clone();
            let mut wb = WebviewWindowBuilder::from_config(&app_handle_for_builder, &window_config)?
                .initialization_script(bridge_script.clone());
            if let Some(width) = std::env::var("CREWROUTER_WINDOW_WIDTH").ok().and_then(|s| s.parse::<f64>().ok()) {
                if let Ok(height) = std::env::var("CREWROUTER_WINDOW_HEIGHT") {
                    if let Ok(h) = height.parse::<f64>() {
                        wb = wb.inner_size(width, h);
                    }
                }
            }

            let ctx_nav = ctx.clone();
            wb = wb.on_navigation(move |url| {
                if let Some(allow_entry) =
                    local_passport::PassportManager::should_intercept_entry(&ctx_nav, url)
                {
                    if allow_entry {
                        let entry = url.to_string();
                        let pm = ctx_nav.passport.clone();
                        let c = ctx_nav.clone();
                        tauri::async_runtime::spawn(async move {
                            pm.start(&c, entry).await;
                        });
                    }
                    return false;
                }
                let allowed = ipc::is_launcher_url(url)
                    || ctx_nav
                        .state
                        .target()
                        .map(|t| url.origin().ascii_serialization() == t)
                        .unwrap_or(false);
                if allowed {
                    return true;
                }
                let raw = url.to_string();
                if url.scheme() == "http" || url.scheme() == "https" {
                    let c = ctx_nav.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = actions::open_safe_external(&c, &raw).await;
                    });
                }
                false
            });

            let ctx_open = ctx.clone();
            wb = wb.on_new_window(move |url, _features| {
                if let Some(allow_entry) =
                    local_passport::PassportManager::should_intercept_entry(&ctx_open, &url)
                {
                    if allow_entry {
                        let entry = url.to_string();
                        let pm = ctx_open.passport.clone();
                        let c = ctx_open.clone();
                        tauri::async_runtime::spawn(async move {
                            pm.start(&c, entry).await;
                        });
                    }
                    return tauri::webview::NewWindowResponse::Deny;
                }
                if (url.scheme() == "http" || url.scheme() == "https") && url.host_str().is_some() {
                    let raw = url.to_string();
                    let c = ctx_open.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = actions::open_safe_external(&c, &raw).await;
                    });
                }
                tauri::webview::NewWindowResponse::Deny
            });

            let ctx_load = ctx.clone();
            let bridge_for_eval = bridge_script.clone();
            let smoke_scheduled = Arc::new(AtomicBool::new(false));
            let smoke_scheduled_in_cb = smoke_scheduled.clone();
            wb = wb.on_page_load(move |webview, payload| {
                if payload.event() != tauri::webview::PageLoadEvent::Finished {
                    return;
                }
                let _ = webview.show();
                // 幂等补注入：确保 isolated world / 主 world 均具备 window.crewrouterDesktop。
                let _ = webview.eval(&bridge_for_eval);
                let url = payload.url();
                if let Some(target) = ctx_load.state.target() {
                    if url.origin().ascii_serialization() == target {
                        let _ = webview.eval(CONSOLE_DESKTOP_FIX_JS);
                    }
                }
                if is_smoke_mode()
                    && ipc::is_launcher_url(url)
                    && !smoke_scheduled_in_cb.swap(true, Ordering::SeqCst)
                {
                    let w = webview.clone();
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(2500)).await;
                        run_smoke_eval(&w);
                    });
                }
            });

            let main_window = wb.build()?;
            menu::apply_window_appearance(&main_window, &initial_theme);
            menu::apply_app_menu(&app.handle(), &initial_language).map_err(|e| -> Box<dyn std::error::Error> { e.into() })?;
            main_window.set_theme(match initial_theme.as_str() {
                "dark" => Some(tauri::Theme::Dark),
                "light" => Some(tauri::Theme::Light),
                _ => None,
            })
            .ok();

            // 兜底显示主窗口（首帧未触发 Finished 时也不会一直隐藏）。
            {
                let w = main_window.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(4000)).await;
                    let _ = w.show();
                });
            }

            // 冒烟测试模式：15 秒总超时兜底。
            if is_smoke_mode() {
                let smoke_kick_window = main_window.clone();
                let smoke_fallback_window = main_window.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(4)).await;
                    if !SMOKE_FINISHED.load(Ordering::SeqCst) && !smoke_scheduled.swap(true, Ordering::SeqCst) {
                        run_smoke_eval(&smoke_fallback_window);
                    }
                });
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(15)).await;
                    if !SMOKE_FINISHED.load(Ordering::SeqCst) {
                        run_smoke_eval(&smoke_kick_window);
                    }
                });
            }

            // 深链注册与回调监听。
            let ctx_deep = ctx.clone();
            let handle_deep = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for u in event.urls() {
                    actions::handle_protocol_url(&ctx_deep, u.as_str());
                }
            });
            let _ = app.deep_link().register("crewrouter");
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                for u in urls {
                    actions::handle_protocol_url(&ctx, u.as_str());
                }
            }
            for arg in std::env::args() {
                if arg.starts_with("crewrouter://") {
                    actions::handle_protocol_url(&ctx, &arg);
                }
            }
            let _ = handle_deep;

            // 自动连接（autoConnect 开启且存在 activeProfile）。
            {
                let ctx_auto = ctx.clone();
                tauri::async_runtime::spawn(async move {
                    let settings = ctx_auto.connection.store.get_settings();
                    if settings.get("autoConnect").and_then(Value::as_bool) != Some(true) {
                        return;
                    }
                    if let Some(active) = ctx_auto.connection.active_profile() {
                        let mode = active.get("mode").and_then(Value::as_str).unwrap_or("remote");
                        let result = if mode == "local" {
                            if let Some(dn) = active.get("displayName").and_then(Value::as_str) {
                                Some(actions::start_local(&ctx_auto, Some(dn.to_string()), Some(active)).await)
                            } else {
                                None
                            }
                        } else {
                            let id = active.get("id").and_then(Value::as_str).unwrap_or("");
                            Some(actions::switch_profile(&ctx_auto, id).await.map(|_| serde_json::Value::Null))
                        };
                        if let Some(Err(e)) = result {
                            eprintln!("[desktop] auto connect failed: {e}");
                        }
                    }
                });
            }

            Ok(())
        });

    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building CrewRouter Desktop Tauri application");

    app.run(|app_handle: &AppHandle, event| match event {
        tauri::RunEvent::ExitRequested { api, code, .. } => {
            let ctx: Option<SharedContext> = app_handle
                .try_state::<SharedContext>()
                .map(|s| s.inner().clone());
            if let Some(ctx) = ctx {
                if ctx.quitting.swap(true, Ordering::SeqCst) {
                    return;
                }
                api.prevent_exit();
                let exit_app = app_handle.clone();
                tauri::async_runtime::spawn(async move {
                    actions::cleanup_before_exit(&ctx).await;
                    exit_app.exit(code.unwrap_or(0));
                });
            }
        }
        tauri::RunEvent::WindowEvent { label, event, .. } => {
            if label == "local-passport" {
                if let tauri::WindowEvent::Destroyed = event {
                    if let Some(state) = app_handle.try_state::<SharedContext>() {
                        let ctx: SharedContext = state.inner().clone();
                        if ctx.passport.is_pending() {
                            tauri::async_runtime::spawn(async move {
                                ctx.passport.handle_user_close(&ctx).await;
                            });
                        }
                    }
                }
            }
        }
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => {
            if let Some(main) = app_handle.get_webview_window("main") {
                let _ = main.show();
                let _ = main.set_focus();
            }
        }
        _ => {}
    });
}
