use crate::context::AppContext;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::menu::{Menu, MenuEvent, MenuItem, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
#[cfg(target_os = "macos")]
use tauri::menu::IsMenuItem;
use tauri::utils::config::WindowEffectsConfig;
use tauri::window::Color;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use tauri::window::{Effect as WindowEffect, EffectState as WindowEffectState};
use tauri::{AppHandle, Manager, Theme, WebviewWindow};

const ZOOM_RESET_ID: &str = "menu:zoom-reset";
const ZOOM_IN_ID: &str = "menu:zoom-in";
const ZOOM_OUT_ID: &str = "menu:zoom-out";

struct Labels {
    file: &'static str,
    launcher: &'static str,
    logs: &'static str,
    quit: &'static str,
    close: &'static str,
    view: &'static str,
    reload: &'static str,
    zoom_in: &'static str,
    zoom_out: &'static str,
    reset_zoom: &'static str,
    fullscreen: &'static str,
    devtools: &'static str,
    #[allow(dead_code)]
    window: &'static str,
    #[allow(dead_code)]
    minimize: &'static str,
    #[allow(dead_code)]
    about: &'static str,
}

fn labels(language: &str) -> Labels {
    if language == "en" {
        Labels {
            file: "File",
            launcher: "Back to launcher",
            logs: "Open log folder",
            quit: "Quit",
            close: "Close Window",
            view: "View",
            reload: "Reload",
            zoom_in: "Zoom In",
            zoom_out: "Zoom Out",
            reset_zoom: "Actual Size",
            fullscreen: "Toggle Full Screen",
            devtools: "Developer Tools",
            window: "Window",
            minimize: "Minimize",
            about: "About CrewRouter Desktop",
        }
    } else {
        Labels {
            file: "文件",
            launcher: "返回启动页",
            logs: "打开日志目录",
            quit: "退出",
            close: "关闭窗口",
            view: "视图",
            reload: "重新加载",
            zoom_in: "放大",
            zoom_out: "缩小",
            reset_zoom: "实际大小",
            fullscreen: "全屏",
            devtools: "开发者工具",
            window: "窗口",
            minimize: "最小化",
            about: "关于 CrewRouter Desktop",
        }
    }
}

fn item<M: Manager<tauri::Wry>>(
    manager: &M,
    id: &str,
    text: &str,
    accelerator: Option<&str>,
) -> tauri::Result<MenuItem<tauri::Wry>> {
    if let Some(acc) = accelerator {
        if let Ok(i) = MenuItemBuilder::with_id(id, text)
            .accelerator(acc)
            .build(manager)
        {
            return Ok(i);
        }
    }
    MenuItemBuilder::with_id(id, text).build(manager)
}

pub fn build_native_menu(app: &AppHandle, language: &str) -> Result<Menu<tauri::Wry>, String> {
    let t = labels(language);
    let menu = Menu::new(app).map_err(|e| e.to_string())?;

    #[cfg(target_os = "macos")]
    {
        let about = PredefinedMenuItem::about(app, Some(t.about), None).map_err(|e| e.to_string())?;
        let sep = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
        let hide = PredefinedMenuItem::hide(app, Some(if language == "en" { "Hide" } else { "隐藏" })).map_err(|e| e.to_string())?;
        let hide_others = PredefinedMenuItem::hide_others(app, Some(if language == "en" { "Hide Others" } else { "隐藏其他" })).map_err(|e| e.to_string())?;
        let show_all = PredefinedMenuItem::show_all(app, Some(if language == "en" { "Show All" } else { "全部显示" })).map_err(|e| e.to_string())?;
        let quit = PredefinedMenuItem::quit(app, Some(t.quit)).map_err(|e| e.to_string())?;
        let sep_extra = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
        let items: [&dyn IsMenuItem<tauri::Wry>; 7] = [
            &about,
            &sep,
            &hide,
            &hide_others,
            &show_all,
            &sep_extra,
            &quit,
        ];
        let app_menu = SubmenuBuilder::new(app, "CrewRouter Desktop")
            .items(&items)
            .build()
            .map_err(|e| e.to_string())?;
        menu.append_items(&[&app_menu]).map_err(|e| e.to_string())?;
    }

    let launch_item = item(app, "menu:show-launcher", t.launcher, Some("CmdOrCtrl+Shift+H")).map_err(|e| e.to_string())?;
    let logs_item = item(app, "menu:open-logs", t.logs, None).map_err(|e| e.to_string())?;
    let sep1 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;

    let file_menu = if cfg!(target_os = "macos") {
        let close_item = PredefinedMenuItem::close_window(app, Some(t.close)).map_err(|e| e.to_string())?;
        SubmenuBuilder::new(app, t.file)
            .items(&[&launch_item, &logs_item, &sep1, &close_item])
            .build()
            .map_err(|e| e.to_string())?
    } else {
        let quit_item = PredefinedMenuItem::quit(app, Some(t.quit)).map_err(|e| e.to_string())?;
        SubmenuBuilder::new(app, t.file)
            .items(&[&launch_item, &logs_item, &sep1, &quit_item])
            .build()
            .map_err(|e| e.to_string())?
    };

    let reload_item = item(app, "menu:reload", t.reload, Some("CmdOrCtrl+R")).map_err(|e| e.to_string())?;
    let sep2 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let reset_item = item(app, ZOOM_RESET_ID, t.reset_zoom, Some("CmdOrCtrl+0")).map_err(|e| e.to_string())?;
    let zoom_in_item = item(app, ZOOM_IN_ID, t.zoom_in, Some("CmdOrCtrl+=")).map_err(|e| e.to_string())?;
    let zoom_out_item = item(app, ZOOM_OUT_ID, t.zoom_out, Some("CmdOrCtrl+-")).map_err(|e| e.to_string())?;
    let sep3 = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
    let fs_accel = if cfg!(target_os = "macos") { "Ctrl+Cmd+F" } else { "F11" };
    let fs_item = item(app, "menu:fullscreen", t.fullscreen, Some(fs_accel)).map_err(|e| e.to_string())?;

    let view_menu = if cfg!(debug_assertions) {
        let dev_sep = PredefinedMenuItem::separator(app).map_err(|e| e.to_string())?;
        let dev_item = item(app, "menu:devtools", t.devtools, None).map_err(|e| e.to_string())?;
        SubmenuBuilder::new(app, t.view)
            .items(&[
                &reload_item,
                &sep2,
                &reset_item,
                &zoom_in_item,
                &zoom_out_item,
                &sep3,
                &fs_item,
                &dev_sep,
                &dev_item,
            ])
            .build()
            .map_err(|e| e.to_string())?
    } else {
        SubmenuBuilder::new(app, t.view)
            .items(&[
                &reload_item,
                &sep2,
                &reset_item,
                &zoom_in_item,
                &zoom_out_item,
                &sep3,
                &fs_item,
            ])
            .build()
            .map_err(|e| e.to_string())?
    };

    menu.append_items(&[&file_menu, &view_menu]).map_err(|e| e.to_string())?;

    #[cfg(target_os = "macos")]
    {
        let min_item = PredefinedMenuItem::minimize(app, Some(t.minimize)).map_err(|e| e.to_string())?;
        let win_menu = SubmenuBuilder::new(app, t.window)
            .item(&min_item)
            .build()
            .map_err(|e| e.to_string())?;
        menu.append_items(&[&win_menu]).map_err(|e| e.to_string())?;
    }

    Ok(menu)
}

pub fn apply_app_menu(app: &AppHandle, language: &str) -> Result<(), String> {
    let menu = build_native_menu(app, language)?;
    app.set_menu(menu).map(|_| ()).map_err(|e| e.to_string())
}

pub fn handle_menu_event(app: &AppHandle, event: &MenuEvent) {
    let id = event.id().as_ref();
    let ctx: Arc<AppContext> = app.state::<Arc<AppContext>>().inner().clone();
    match id {
        "menu:show-launcher" => {
            let ctx = ctx.clone();
            tauri::async_runtime::spawn(async move {
                let _ = crate::actions::show_launcher(&ctx).await;
            });
        }
        "menu:open-logs" => {
            let ctx = ctx.clone();
            tauri::async_runtime::spawn(async move {
                let _ = crate::actions::open_logs(&ctx).await;
            });
        }
        "menu:reload" => {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.reload();
            }
        }
        ZOOM_RESET_ID => set_zoom_percent(app, &ctx, 100),
        ZOOM_IN_ID => {
            let cur = ctx.zoom_percent.load(Ordering::Relaxed);
            let next = (cur + 10).min(250);
            set_zoom_percent(app, &ctx, next);
        }
        ZOOM_OUT_ID => {
            let cur = ctx.zoom_percent.load(Ordering::Relaxed);
            let next = cur.saturating_sub(10).max(50);
            set_zoom_percent(app, &ctx, next);
        }
        "menu:fullscreen" => {
            if let Some(w) = app.get_webview_window("main") {
                let fs = w.is_fullscreen().unwrap_or(false);
                let _ = w.set_fullscreen(!fs);
            }
        }
        "menu:devtools" => {
            #[cfg(debug_assertions)]
            if let Some(w) = app.get_webview_window("main") {
                if w.is_devtools_open() {
                    w.close_devtools();
                } else {
                    w.open_devtools();
                }
            }
        }
        _ => {}
    }
}

fn set_zoom_percent(app: &AppHandle, ctx: &AppContext, percent: u32) {
    ctx.zoom_percent.store(percent, Ordering::Relaxed);
    if let Some(w) = app.get_webview_window("main") {
        if w.set_zoom(percent as f64 / 100.0).is_err() {
            let scale = percent as f64 / 100.0;
            let _ = w.eval(format!("document.documentElement.style.zoom = '{scale}';"));
        }
    }
}

pub fn background_rgb_for(theme: &str, system_dark: bool) -> (u8, u8, u8) {
    let dark = theme == "dark" || (theme != "light" && system_dark);
    if dark {
        (0x21, 0x29, 0x2A)
    } else {
        (0xDC, 0xE6, 0xE7)
    }
}

pub fn apply_window_appearance(window: &WebviewWindow, theme: &str) {
    let tauri_theme = match theme {
        "dark" => Some(Theme::Dark),
        "light" => Some(Theme::Light),
        _ => None,
    };
    let _ = window.set_theme(tauri_theme);
    let system_dark = window
        .theme()
        .map(|t| matches!(t, Theme::Dark))
        .unwrap_or(false);
    let (r, g, b) = background_rgb_for(theme, system_dark);
    let _ = window.set_background_color(Some(Color(r, g, b, 255)));
    apply_window_effects(window, &tauri_theme);
}

fn apply_window_effects(window: &WebviewWindow, tauri_theme: &Option<Theme>) {
    let _ = tauri_theme;
    #[cfg(target_os = "macos")]
    {
        let mut config = WindowEffectsConfig::default();
        config.effects = vec![WindowEffect::UnderWindowBackground];
        config.state = Some(WindowEffectState::Active);
        let _ = window.set_effects(config);
    }
    #[cfg(target_os = "windows")]
    {
        let _ = tauri_theme;
        let mut config = WindowEffectsConfig::default();
        config.effects = vec![WindowEffect::Mica];
        let _ = window.set_effects(config);
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        // Linux WebKitGTK 不支持桌面合成材质效果：保持原生不透明窗口并忽略 set_effects 错误。
        let _ = tauri_theme;
        let config = WindowEffectsConfig::default();
        let _ = window.set_effects(config);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn background_colors_follow_theme_rule() {
        assert_eq!(background_rgb_for("dark", false), (0x21, 0x29, 0x2A));
        assert_eq!(background_rgb_for("light", true), (0xDC, 0xE6, 0xE7));
        assert_eq!(background_rgb_for("system", true), (0x21, 0x29, 0x2A));
        assert_eq!(background_rgb_for("system", false), (0xDC, 0xE6, 0xE7));
    }

    #[test]
    fn all_labels_defined_for_both_languages() {
        for lang in ["zh", "en"] {
            let l = labels(lang);
            assert!(!l.launcher.is_empty() && !l.zoom_out.is_empty());
        }
    }
}
