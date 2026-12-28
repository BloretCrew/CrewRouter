use crate::connection::ConnectionManager;
use crate::local_passport::PassportManager;
use crate::official_login::OfficialLoginManager;
use crate::state::AppState;
use crewrouter_local_runtime::LocalManager;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU32, Ordering};
use std::sync::{Arc, OnceLock};
use tauri::{AppHandle, Manager};

pub struct AppContext {
    pub app: OnceLock<AppHandle>,
    pub user_data: PathBuf,
    pub state: AppState,
    pub connection: ConnectionManager,
    pub http: reqwest::Client,
    pub official_http: reqwest::Client,
    pub local_manager: tokio::sync::Mutex<Option<LocalManager>>,
    pub official_login: Arc<OfficialLoginManager>,
    pub passport: Arc<PassportManager>,
    pub action_seq: AtomicU64,
    pub quitting: AtomicBool,
    pub zoom_percent: AtomicU32,
    pub demo_url: String,
    pub bridge_port: u16,
    pub bridge_script: String,
    pub update: std::sync::Arc<crate::update::UpdateManager>,
}

impl AppContext {
    pub fn app_handle(&self) -> AppHandle {
        self.app.get().expect("AppHandle 尚未初始化").clone()
    }

    pub fn next_action_seq(&self) -> u64 {
        self.action_seq.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn current_action_seq(&self) -> u64 {
        self.action_seq.load(Ordering::SeqCst)
    }

    pub fn main_window(&self) -> Option<tauri::WebviewWindow> {
        self.app.get().and_then(|a| a.get_webview_window("main"))
    }

    pub fn main_window_url(&self) -> Option<String> {
        self.main_window()
            .and_then(|w| w.url().ok())
            .map(|u| u.to_string())
    }

    /// 发送给主窗口的 desktop:status 按当前窗口页面裁剪 audience：
    /// 启动页或本地控制台可收完整快照；远程控制台只收裁剪快照。
    pub fn audience_for_window(&self) -> &'static str {
        let Some(target) = self.state.target() else {
            return "launcher";
        };
        let Some(url) = self.main_window_url() else {
            return "launcher";
        };
        match url::Url::parse(&url) {
            Ok(u) if crate::ipc::is_launcher_url(&u) => "launcher",
            Ok(u) if u.origin().ascii_serialization() == target => {
                if self.state.instance_runtime().as_deref() == Some("desktop-local") {
                    "launcher"
                } else {
                    "remoteConsole"
                }
            }
            _ => "remoteConsole",
        }
    }
}

pub type SharedContext = Arc<AppContext>;
