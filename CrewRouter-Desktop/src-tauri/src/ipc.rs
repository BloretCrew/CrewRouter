use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Trust {
    #[serde(rename = "launcher")]
    Launcher,
    #[serde(rename = "localConsole")]
    LocalConsole,
    #[serde(rename = "remoteConsole")]
    RemoteConsole,
}

impl Trust {
    pub fn as_str(self) -> &'static str {
        match self {
            Trust::Launcher => "launcher",
            Trust::LocalConsole => "localConsole",
            Trust::RemoteConsole => "remoteConsole",
        }
    }

    pub fn audience(self) -> &'static str {
        match self {
            Trust::RemoteConsole => "remoteConsole",
            _ => "launcher",
        }
    }
}

pub const TRUST_LAUNCHER: &[Trust] = &[Trust::Launcher];
pub const TRUST_CONSOLE: &[Trust] = &[Trust::LocalConsole, Trust::RemoteConsole];
pub const TRUST_ALL: &[Trust] = &[Trust::Launcher, Trust::LocalConsole, Trust::RemoteConsole];

// 与 src/app/ipc.js 的 24 个 channel 一致，外加原生确认对话框 desktop:confirm。
pub static ALLOW: &[(&str, &[Trust])] = &[
    ("desktop:get-client-config-target", TRUST_CONSOLE),
    ("desktop:write-client-config", TRUST_CONSOLE),
    ("desktop:get-status", TRUST_ALL),
    ("desktop:open-launcher", TRUST_ALL),
    ("desktop:start-local", TRUST_LAUNCHER),
    ("desktop:connect-custom-remote", TRUST_LAUNCHER),
    ("desktop:open-official-login", TRUST_LAUNCHER),
    ("desktop:reopen-official-login", TRUST_LAUNCHER),
    ("desktop:cancel-pending", TRUST_LAUNCHER),
    ("desktop:clear-error", TRUST_LAUNCHER),
    ("desktop:retry", TRUST_LAUNCHER),
    ("desktop:open-external", TRUST_ALL),
    ("desktop:list-profiles", TRUST_ALL),
    ("desktop:switch-profile", TRUST_ALL),
    ("desktop:rename-profile", TRUST_ALL),
    ("desktop:delete-profile", TRUST_ALL),
    ("desktop:get-settings", TRUST_ALL),
    ("desktop:save-settings", TRUST_ALL),
    ("desktop:restart-local", TRUST_ALL),
    ("desktop:stop-local", TRUST_ALL),
    ("desktop:open-logs", TRUST_ALL),
    ("desktop:get-diagnostics", TRUST_ALL),
    ("desktop:quit", TRUST_ALL),
    ("desktop:restart-app", TRUST_ALL),
    ("desktop:confirm", TRUST_ALL),
    ("desktop:get-update-state", TRUST_ALL),
    ("desktop:set-update-config", TRUST_ALL),
    ("desktop:check-update", TRUST_ALL),
    ("desktop:install-update", TRUST_ALL),
];

pub fn is_channel_allowed(channel: &str, trust: Trust) -> bool {
    ALLOW
        .iter()
        .find(|(name, _)| *name == channel)
        .map(|(_, allowed)| allowed.contains(&trust))
        .unwrap_or(false)
}

pub fn is_known_channel(channel: &str) -> bool {
    ALLOW.iter().any(|(name, _)| *name == channel)
}

pub fn is_launcher_url(url: &Url) -> bool {
    let scheme_ok = url.scheme() == "tauri"
        || url
            .host_str()
            .map(|h| h.trim_start_matches('[').trim_end_matches(']').eq_ignore_ascii_case("tauri.localhost"))
            .unwrap_or(false);
    scheme_ok && matches!(url.path(), "/" | "/index.html")
}

pub fn is_launcher_url_str(raw: &str) -> bool {
    Url::parse(raw).map(|u| is_launcher_url(&u)).unwrap_or(false)
}

pub fn is_launcher_origin(origin: &str) -> bool {
    Url::parse(origin)
        .map(|u| {
            let host_ok = u
                .host_str()
                .map(|h| h.trim_start_matches('[').trim_end_matches(']').eq_ignore_ascii_case("tauri.localhost"))
                .unwrap_or(false);
            u.scheme() == "tauri" || host_ok
        })
        .unwrap_or(false)
}

pub fn classify_url(raw: &str, target: Option<&str>, instance_runtime: Option<&str>) -> Option<Trust> {
    let url = Url::parse(raw).ok()?;
    if is_launcher_url(&url) {
        return Some(Trust::Launcher);
    }
    let target = target?;
    if url.origin().ascii_serialization() != target {
        return None;
    }
    if instance_runtime == Some("desktop-local") {
        Some(Trust::LocalConsole)
    } else {
        Some(Trust::RemoteConsole)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allow_matrix_exact_match() {
        assert_eq!(ALLOW.len(), 29);
        for (channel, audiences) in ALLOW {
            assert_eq!(
                audiences.contains(&Trust::Launcher),
                !channel.contains("client-config"),
                "{channel}"
            );
        }
        let mut remote_only: Vec<&str> = ALLOW
            .iter()
            .filter(|(_, a)| a.contains(&Trust::RemoteConsole))
            .map(|(c, _)| *c)
            .collect();
        remote_only.sort();
        assert_eq!(
            remote_only,
            vec![
                "desktop:check-update",
                "desktop:confirm",
                "desktop:delete-profile",
                "desktop:get-client-config-target",
                "desktop:get-diagnostics",
                "desktop:get-settings",
                "desktop:get-status",
                "desktop:get-update-state",
                "desktop:install-update",
                "desktop:list-profiles",
                "desktop:open-external",
                "desktop:open-launcher",
                "desktop:open-logs",
                "desktop:quit",
                "desktop:rename-profile",
                "desktop:restart-app",
                "desktop:restart-local",
                "desktop:save-settings",
                "desktop:set-update-config",
                "desktop:stop-local",
                "desktop:switch-profile",
                "desktop:write-client-config",
            ]
        );
        assert!(!is_channel_allowed("desktop:unknown", Trust::Launcher));
        assert!(!is_channel_allowed("desktop:start-local", Trust::LocalConsole));
        assert!(is_channel_allowed("desktop:start-local", Trust::Launcher));
    }

    #[test]
    fn classify_sender_urls_strict() {
        for l in [
            "http://tauri.localhost/",
            "http://tauri.localhost/index.html?x=1",
            "tauri://localhost/",
            "tauri://localhost/index.html",
        ] {
            assert_eq!(classify_url(l, None, None), Some(Trust::Launcher), "{l}");
        }
        assert_eq!(classify_url("http://tauri.localhost/other.html", None, None), None);
        assert_eq!(classify_url("http://tauri.localhost.evil.com/", None, None), None);
        assert_eq!(classify_url("https://team.example/console", None, Some("server")), None);

        let target = Some("https://team.example");
        assert_eq!(classify_url("https://team.example/console#x", target, Some("server")), Some(Trust::RemoteConsole));
        assert_eq!(classify_url("https://evil.example/console", target, Some("server")), None);
        assert_eq!(classify_url("http://team.example/console", target, Some("server")), None);
        assert_eq!(classify_url("http://tauri.localhost/", target, Some("server")), Some(Trust::Launcher));

        let local_target = Some("http://127.0.0.1:4321");
        assert_eq!(classify_url("http://127.0.0.1:4321/console", local_target, Some("desktop-local")), Some(Trust::LocalConsole));
        assert_eq!(classify_url("http://127.0.0.1:4322/console", local_target, Some("desktop-local")), None);
        assert_eq!(classify_url("http://127.0.0.1:4321/console", local_target, Some("server")), Some(Trust::RemoteConsole));
    }
}
