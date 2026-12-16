// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use super::*;

#[cfg(test)]
#[path = "web_access_tests.rs"]
mod tests;
use blora_policy::Decision;
use blora_web::{SearchBackend, SearchConfig};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Access {
    #[default]
    Inherit,
    Deny,
    Ask,
    Allow,
}

impl Access {
    fn decision(self) -> Option<Decision> {
        match self {
            Self::Inherit => None,
            Self::Ask => Some(Decision::Ask),
            Self::Deny => Some(Decision::Deny),
            Self::Allow => Some(Decision::Allow),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Preferences {
    version: u64,
    search: Access,
    fetch: Access,
    background: bool,
    backend: String,
    fallback: bool,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            version: 0,
            search: Access::Inherit,
            fetch: Access::Inherit,
            background: false,
            backend: "auto".into(),
            fallback: false,
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
struct Snapshot {
    owner: String,
    workspace: String,
    settings: Preferences,
}

enum Route {
    Local(SearchConfig),
    Platform(&'static str),
    Keyless,
}
impl Route {
    fn label(&self) -> &'static str {
        match self {
            Self::Local(config) => config.backend.as_str(),
            Self::Platform(name) => name,
            Self::Keyless => "anonymous search rotation",
        }
    }
}

fn denied(message: &str) -> BloraError {
    BloraError::Policy(message.to_owned())
}

impl Runtime {
    pub(crate) fn for_background(&self) -> Self {
        Self {
            background_web: true,
            ..self.clone()
        }
    }

    #[must_use]
    pub fn for_multi_user(&self) -> Self {
        Self {
            multi_user_web: true,
            ..self.clone()
        }
    }

    pub(crate) fn web_ceiling(&self) -> Option<bool> {
        self.config.network.or_else(|| {
            if !self.config.inherit_env {
                Some(false)
            } else if std::env::var_os("BLORA_NETWORK").is_some() {
                self.config.network_allowed()
            } else {
                None
            }
        })
    }

    fn web_snapshot(&self, session: &SessionId) -> Result<Snapshot> {
        let user = self.session_user_id(session)?;
        if self.multi_user_web && user.is_none() {
            return Err(denied("联网操作缺少会话属主"));
        }
        let owner = user.map_or_else(|| "local".to_owned(), |id| format!("user:{id}"));
        let path = self.session_workspace_path(session)?;
        let workspace = Path::new(&path)
            .canonicalize()
            .ok()
            .and_then(|p| p.into_os_string().into_string().ok())
            .ok_or_else(|| denied("无法确定联网授权工作区"))?;
        let settings = if !self.config.inherit_env || self.config.web_profile_lock {
            Preferences::default()
        } else if let Some((version, raw)) = self.store.web_access(&owner, &workspace)? {
            let mut prefs: Preferences =
                serde_json::from_str(&raw).map_err(|_| denied("联网设置无效"))?;
            prefs.version = version;
            prefs
        } else if !self.multi_user_web && self.web_ceiling().is_none() {
            Preferences {
                search: Access::Ask,
                fetch: Access::Ask,
                ..Preferences::default()
            }
        } else {
            Preferences::default()
        };
        Ok(Snapshot {
            owner,
            workspace,
            settings,
        })
    }

    fn search_routes(&self, snapshot: &Snapshot) -> Result<Vec<Route>> {
        let services = &self.config.tool_services;
        let prefs = &snapshot.settings;
        if self.multi_user_web {
            return Err(denied("多用户网关不共享宿主搜索凭据"));
        }
        let env = self.config.inherit_env
            && !self.config.web_profile_lock
            && matches!(self.config.home, HomeMode::EnvironmentDefault);
        let forced = env
            .then(|| std::env::var("BLORA_SEARCH_BACKEND").ok())
            .flatten()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty() && s != "auto");
        let selected = forced.as_deref().unwrap_or(&prefs.backend);
        let unconfigured = || {
            BloraError::Other(
                services
                    .search_diagnostic
                    .clone()
                    .unwrap_or_else(|| "web_search is not configured for this agent".into()),
            )
        };
        let local = services.search.as_ref();
        if selected == "auto" {
            let mut routes = Vec::new();
            let allow_fallback = prefs.fallback || local.is_none();
            if env && allow_fallback && blora_web::route_available("hosted") {
                routes.push(Route::Platform("hosted"));
            }
            if let Some(config) = local {
                routes.push(Route::Local(config.clone()));
            }
            if local.is_none() || prefs.fallback {
                routes.push(Route::Keyless);
            }
            if routes.is_empty() {
                return Err(unconfigured());
            }
            return Ok(routes);
        }
        if !env {
            return Err(unconfigured());
        }
        if let Some(route) = ["hosted", "anthropic", "responses"]
            .into_iter()
            .find(|r| *r == selected)
        {
            if !blora_web::route_available(route) {
                return Err(BloraError::Other(format!("{route} 未配置或地址不受信任")));
            }
            return Ok(vec![Route::Platform(route)]);
        }
        if selected == "duckduckgo" || selected == "ddgs" {
            return Ok(vec![Route::Keyless]);
        }
        let backend = SearchBackend::parse(selected).ok_or_else(unconfigured)?;
        if let Some(config) = local.filter(|c| c.backend == backend) {
            let mut routes = vec![Route::Local(config.clone())];
            if prefs.fallback {
                routes.push(Route::Keyless);
            }
            return Ok(routes);
        }
        // An endpoint override belongs to the startup backend, not to another vendor's key.
        if std::env::var_os("BLORA_SEARCH_ENDPOINT").is_some() {
            return Err(denied("切换供应商前请先移除 BLORA_SEARCH_ENDPOINT"));
        }
        let config = SearchConfig::from_lookup(|key| {
            if key == "BLORA_SEARCH_BACKEND" {
                Some(selected.into())
            } else {
                std::env::var(key)
                    .ok()
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
            }
        })?;
        let mut routes = vec![Route::Local(config)];
        if prefs.fallback {
            routes.push(Route::Keyless);
        }
        Ok(routes)
    }

    pub fn web_access_status(&self, session: &SessionId) -> Result<Value> {
        let snapshot = self.web_snapshot(session)?;
        let mut value = serde_json::to_value(&snapshot.settings).map_err(BloraError::storage)?;
        let ceiling = self.web_ceiling();
        value["network"] = json!(match ceiling {
            None => "ask",
            Some(false) => "deny",
            Some(true) => "enabled",
        });
        value["source"] = json!(
            if !self.config.inherit_env || self.config.network.is_some() {
                "host"
            } else if ceiling == Some(false) {
                "BLORA_NETWORK=0"
            } else if snapshot.settings.version > 0 {
                "workspace"
            } else {
                "environment"
            }
        );
        value["diagnostic"] = json!(if ceiling == Some(false) {
            "宿主已禁止联网，工作区不能覆盖".to_owned()
        } else if self.session_permission_mode(session, PermissionMode::Ask)?
            == PermissionMode::Plan
        {
            "Plan 模式禁止联网".to_owned()
        } else if snapshot.settings.search == Access::Deny {
            "搜索已关闭".to_owned()
        } else {
            match self.search_routes(&snapshot) {
                Ok(routes) => format!(
                    "搜索路径：{}（服务权限在调用时验证）",
                    routes
                        .iter()
                        .map(Route::label)
                        .collect::<Vec<_>>()
                        .join(" → ")
                ),
                Err(err) => err.to_string(),
            }
        });
        Ok(value)
    }

    pub fn set_web_access(&self, session: &SessionId, update: &Value) -> Result<Value> {
        if self.multi_user_web
            || self.config.web_profile_lock
            || !self.config.inherit_env
            || self.session_parent(session)?.is_some()
        {
            return Err(denied("只能由主会话设置联网权限"));
        }
        let prefs: Preferences =
            serde_json::from_value(update.clone()).map_err(|_| denied("联网设置无效"))?;
        if !matches!(
            prefs.backend.as_str(),
            "auto"
                | "hosted"
                | "anthropic"
                | "responses"
                | "duckduckgo"
                | "ddgs"
                | "tavily"
                | "brave"
                | "searxng"
                | "exa"
        ) {
            return Err(denied("搜索服务无效"));
        }
        let snapshot = self.web_snapshot(session)?;
        self.store.set_web_access(
            &snapshot.owner,
            &snapshot.workspace,
            prefs.version,
            &serde_json::to_string(&prefs).map_err(BloraError::storage)?,
        )?;
        self.web_access_status(session)
    }

    pub(super) fn web_visibility(
        &self,
        session: &SessionId,
        mode: PermissionMode,
    ) -> impl Fn(&str) -> bool + use<> {
        let (search, fetch) = if mode == PermissionMode::Plan
            || self.web_ceiling() == Some(false)
            || (self.multi_user_web && self.web_ceiling() != Some(true))
        {
            (false, false)
        } else {
            self.web_snapshot(session)
                .map_or((false, false), |snapshot| {
                    let prefs = &snapshot.settings;
                    let visible = |access: Access| {
                        access != Access::Deny
                            && (!self.background_web
                                || (prefs.background && access == Access::Allow))
                    };
                    (
                        visible(prefs.search) && self.search_routes(&snapshot).is_ok(),
                        visible(prefs.fetch) && self.config.tool_services.fetch.is_some(),
                    )
                })
        };
        move |name| match name {
            "web_search" => search,
            "web_fetch" => fetch,
            _ => true,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn execute_web(
        &self,
        session: &SessionId,
        backend: &LocalBackend,
        options: &RunOptions,
        name: &str,
        args: &Value,
        cancel: &CancelToken,
        approval: Option<(&RunId, &TurnId)>,
    ) -> Result<String> {
        let snapshot = self.web_snapshot(session)?;
        let prefs = &snapshot.settings;
        let search = name == "web_search";
        let access = if search { prefs.search } else { prefs.fetch };
        if options.read_only
            || !self.tool_enabled_for_run(name, options)
            || (self.background_web && !(prefs.background && access == Access::Allow))
        {
            return Err(denied("当前角色或后台任务没有联网授权"));
        }
        let mode = backend.policy().mode();
        if self.multi_user_web && self.web_ceiling() != Some(true) {
            return Err(denied("多用户网关未启用网络"));
        }
        let target = args[if search { "query" } else { "url" }]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| BloraError::Other("缺少查询或网址".into()))?;
        let domain = if search {
            None
        } else {
            url::Url::parse(target)
                .ok()
                .and_then(|url| url.host_str().map(str::to_owned))
        };
        let preference = domain
            .as_deref()
            .and_then(|host| backend.policy().domain_decision(host))
            .or_else(|| access.decision());
        let ceiling = self
            .web_ceiling()
            .or_else(|| (mode == PermissionMode::Ask).then_some(false));
        let decision = backend.policy().web_decision(ceiling, preference);
        if decision == Decision::Deny {
            return Err(denied("当前模式、宿主网络策略或工作区已禁止联网"));
        }
        if target.len() > 8192 || (search && target.chars().count() > 2048) {
            return Err(BloraError::Other("查询或网址过长".into()));
        }
        let routes = if search {
            self.search_routes(&snapshot)?
        } else {
            Vec::new()
        };
        let runtime = self.clone();
        let owned_session = session.clone();
        let token = cancel.child();
        let check = move || {
            if token.is_cancelled() || runtime.subagent_shutdown.is_cancelled() {
                return Err(BloraError::Cancelled);
            }
            if runtime.web_snapshot(&owned_session)? != snapshot
                || runtime.session_permission_mode(&owned_session, mode)? != mode
                || runtime.web_ceiling() == Some(false)
            {
                return Err(denied("联网授权或会话已改变，请重新请求"));
            }
            Ok(())
        };
        check()?;
        if decision == Decision::Ask {
            let via = routes
                .iter()
                .map(Route::label)
                .collect::<Vec<_>>()
                .join(" → ");
            let summary = format!("{name} {via} {target:?}（仅本次）");
            let Some((run, turn)) = approval
                .filter(|_| (options.interactive || options.can_ask) && !self.background_web)
            else {
                return Err(BloraError::ApprovalRequired(summary));
            };
            if !self.await_approval(session, run, turn, name, &summary, cancel)? {
                return Err(denied("用户拒绝联网"));
            }
        }
        check()?;
        let permit = Permit::take()?;
        let mut fetch = self.config.tool_services.fetch.clone();
        if let Some(fetch) = &mut fetch {
            if self.multi_user_web || self.web_ceiling() != Some(true) {
                fetch.allow_private = false;
            }
            fetch.timeout = fetch.timeout.min(Duration::from_secs(20));
        }
        let target = target.to_owned();
        let arguments = args.clone();
        let worker_check = check.clone();
        let (tx, rx) = sync_channel(1);
        std::thread::Builder::new()
            .name("blora-web".into())
            .spawn(move || {
                let _permit = permit;
                let result = if search {
                    let limit = arguments["limit"].as_u64().unwrap_or(8).clamp(1, 20) as usize;
                    search_once(&routes, &target, limit, &worker_check)
                } else if let Some(options) = fetch {
                    blora_web::fetch_checked(&target, &options, &worker_check)
                        .map(|page| blora_tools::format_page(&page, &arguments))
                } else {
                    Err(denied("web_fetch is not configured"))
                };
                let _ = tx.send(result);
            })
            .map_err(BloraError::exec)?;
        // A blocking HTTP exchange cannot be recalled. Release the caller on
        // revocation, but keep its concurrency slot until the socket closes.
        loop {
            let result = rx.recv_timeout(Duration::from_millis(150));
            check()?;
            match result {
                Ok(result) => return result,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                Err(_) => return Err(BloraError::exec("web worker stopped")),
            }
        }
    }
}

fn search_once(
    routes: &[Route],
    query: &str,
    limit: usize,
    check: &dyn Fn() -> Result<()>,
) -> Result<String> {
    let deadline = Instant::now() + Duration::from_secs(20);
    for (index, route) in routes.iter().enumerate() {
        check()?;
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        let timeout = remaining / (routes.len() - index) as u32;
        let result = match route {
            Route::Local(config) => blora_web::search_with_timeout(config, query, limit, timeout),
            Route::Platform(name) => {
                blora_web::search_route_checked(name, query, limit, timeout, check)
            }
            Route::Keyless => blora_web::search_keyless_checked(query, limit, timeout, &check),
        };
        match result {
            Ok(hits) => return Ok(blora_web::format_route_hits(route.label(), query, &hits)),
            Err(err) if index + 1 < routes.len() && blora_web::retryable_search_error(&err) => {
                continue;
            }
            Err(err) => return Err(err),
        }
    }
    Err(BloraError::Other("搜索超时".into()))
}

// Runs already execute off the async server. Bound concurrent blocking web calls
// across sibling runtimes without queueing requests carrying stale approvals.
static ACTIVE: AtomicUsize = AtomicUsize::new(0);
struct Permit;
impl Permit {
    fn take() -> Result<Self> {
        ACTIVE
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| {
                (n < 8).then_some(n + 1)
            })
            .map_err(|_| BloraError::Other("联网请求繁忙，请稍后重试".into()))?;
        Ok(Self)
    }
}
impl Drop for Permit {
    fn drop(&mut self) {
        ACTIVE.fetch_sub(1, Ordering::Relaxed);
    }
}
