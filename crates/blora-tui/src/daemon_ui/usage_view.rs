use crossterm::event::KeyCode;
use std::time::{Duration, Instant};

pub(super) type UsageViewState = (blora_storage::UsageActivity, usize, usize, usize);

#[derive(Default)]
pub(super) struct UsagePage {
    state: Option<UsageViewState>,
    cache: UsageCache,
}

impl UsagePage {
    pub(super) fn view(&self) -> Option<&UsageViewState> {
        self.state.as_ref()
    }

    pub(super) fn expire_cache(&mut self, now: Instant) {
        if self.cache.fresh(now).is_none() {
            self.cache.invalidate();
        }
    }

    pub(super) fn open(
        &mut self,
        backend: &impl crate::usage_backend::UsageActivityBackend,
        now: Instant,
    ) -> String {
        match open_from_backend(backend, &mut self.cache, &mut self.state, now) {
            Ok(true) => {
                "已打开缓存的用量统计。使用 ←/→ 切页、r 切换范围，R 刷新，Esc 返回。".to_owned()
            }
            Ok(false) => "用量统计已加载。使用 ←/→ 切页、r 切换范围，R 刷新，Esc 返回。".to_owned(),
            Err(error) => format!("加载用量统计失败：{error}"),
        }
    }

    pub(super) fn handle_key(
        &mut self,
        backend: &impl crate::usage_backend::UsageActivityBackend,
        key: KeyCode,
        now: Instant,
    ) -> Option<String> {
        match handle_interaction(backend, &mut self.cache, &mut self.state, key, now) {
            UsageInteraction::Handled(notice) => notice,
            UsageInteraction::Inactive => None,
        }
    }
}

#[derive(Default)]
pub(super) struct UsageCache {
    activity: Option<(blora_storage::UsageActivity, Instant)>,
}

impl UsageCache {
    pub(super) fn store(&mut self, activity: blora_storage::UsageActivity, now: Instant) {
        self.activity = Some((activity, now));
    }

    pub(super) fn fresh(&self, now: Instant) -> Option<&blora_storage::UsageActivity> {
        let (activity, stored_at) = self.activity.as_ref()?;
        (now.saturating_duration_since(*stored_at) < Duration::from_secs(30)).then_some(activity)
    }

    pub(super) fn invalidate(&mut self) {
        self.activity = None;
    }
}

pub(super) fn open_view(
    state: &mut Option<UsageViewState>,
    activity: blora_storage::UsageActivity,
) {
    *state = Some((activity, 0, 0, 0));
}

pub(super) fn refresh_view(
    state: &mut Option<UsageViewState>,
    activity: blora_storage::UsageActivity,
) {
    if let Some((current, _, _, scroll)) = state.as_mut() {
        *current = activity;
        *scroll = 0;
    }
}

pub(super) fn refresh_from_backend<B: crate::usage_backend::UsageActivityBackend + ?Sized>(
    backend: &B,
    cache: &mut UsageCache,
    state: &mut Option<UsageViewState>,
    now: Instant,
) -> Result<(), String> {
    let activity = crate::usage_backend::UsageActivityBackend::usage_activity(backend, 100_000)?;
    cache.store(activity.clone(), now);
    refresh_view(state, activity);
    Ok(())
}

pub(super) fn open_from_backend<B: crate::usage_backend::UsageActivityBackend + ?Sized>(
    backend: &B,
    cache: &mut UsageCache,
    state: &mut Option<UsageViewState>,
    now: Instant,
) -> Result<bool, String> {
    if let Some(activity) = cache.fresh(now).cloned() {
        open_view(state, activity);
        return Ok(true);
    }
    let activity = crate::usage_backend::UsageActivityBackend::usage_activity(backend, 100_000)?;
    cache.store(activity.clone(), now);
    open_view(state, activity);
    Ok(false)
}

pub(super) enum UsageKeyResult {
    Inactive,
    Handled,
    Closed,
}

pub(super) enum UsageInteraction {
    Inactive,
    Handled(Option<String>),
}

pub(super) fn handle_interaction<B: crate::usage_backend::UsageActivityBackend + ?Sized>(
    backend: &B,
    cache: &mut UsageCache,
    state: &mut Option<UsageViewState>,
    key: KeyCode,
    now: Instant,
) -> UsageInteraction {
    if key == KeyCode::Char('R') && state.is_some() {
        return UsageInteraction::Handled(Some(
            match refresh_from_backend(backend, cache, state, now) {
                Ok(()) => "用量统计已刷新。".to_owned(),
                Err(error) => format!("刷新用量统计失败：{error}"),
            },
        ));
    }
    match handle_key(state, key) {
        UsageKeyResult::Inactive => UsageInteraction::Inactive,
        UsageKeyResult::Handled => UsageInteraction::Handled(None),
        UsageKeyResult::Closed => UsageInteraction::Handled(Some("已关闭用量统计。".to_owned())),
    }
}

pub(super) fn handle_key(state: &mut Option<UsageViewState>, key: KeyCode) -> UsageKeyResult {
    let Some((_, page, range, scroll)) = state.as_mut() else {
        return UsageKeyResult::Inactive;
    };
    match key {
        KeyCode::Esc => {
            *state = None;
            UsageKeyResult::Closed
        }
        KeyCode::Left => {
            *page = page.saturating_sub(1);
            UsageKeyResult::Handled
        }
        KeyCode::Right => {
            *page = (*page + 1).min(1);
            UsageKeyResult::Handled
        }
        KeyCode::Char('r') => {
            *range = (*range + 1) % 3;
            *scroll = 0;
            UsageKeyResult::Handled
        }
        KeyCode::Up => {
            *scroll = scroll.saturating_sub(1);
            UsageKeyResult::Handled
        }
        KeyCode::Down => {
            *scroll = (*scroll + 1).min(1_000_000);
            UsageKeyResult::Handled
        }
        _ => UsageKeyResult::Handled,
    }
}

pub(super) fn daemon_usage_lines(
    activity: &blora_storage::UsageActivity,
    page: usize,
    range: usize,
    width: u16,
    height: u16,
    scroll: usize,
) -> Vec<String> {
    let summary = crate::usage_stats::summarize(activity, range, chrono::Utc::now().date_naive());
    let theme = crate::theme::Theme::current();
    let rendered = if page == 0 {
        crate::usage_stats::overview(&summary, width as usize, &theme)
    } else {
        crate::usage_stats::models(&summary, width as usize, &theme)
    };
    let mut lines = rendered
        .lines
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    let footer = format!(
        "{} · {} · ←/→ 切页 · r 切换范围 · Esc 返回",
        if page == 0 { "总览" } else { "模型" },
        ["全量", "近 30 天", "近 7 天"][range % 3]
    );
    lines.push(String::new());
    lines.push(footer);
    if lines.is_empty() {
        lines.push("暂无用量统计。".to_owned());
    }
    let max_start = lines.len().saturating_sub(height.max(1) as usize);
    let start = scroll.min(max_start);
    lines
        .into_iter()
        .skip(start)
        .take(height.max(1) as usize)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{
        UsageCache, UsageInteraction, UsageKeyResult, UsagePage, handle_interaction, handle_key,
        open_from_backend, open_view, refresh_from_backend, refresh_view,
    };
    use crate::usage_backend::UsageActivityBackend;
    use crossterm::event::KeyCode;
    use std::cell::Cell;
    use std::time::{Duration, Instant};

    struct Backend {
        calls: Cell<usize>,
        failure: bool,
    }

    impl UsageActivityBackend for Backend {
        fn usage_activity(&self, _limit: usize) -> Result<blora_storage::UsageActivity, String> {
            self.calls.set(self.calls.get() + 1);
            if self.failure {
                Err("unavailable".to_owned())
            } else {
                Ok(blora_storage::UsageActivity::default())
            }
        }
    }

    #[test]
    fn reopening_usage_page_reuses_fresh_cache_but_resets_navigation() {
        let backend = Backend {
            calls: Cell::new(0),
            failure: false,
        };
        let now = Instant::now();
        let mut page = UsagePage::default();
        assert!(page.open(&backend, now).contains("已加载"));
        page.handle_key(&backend, KeyCode::Right, now);
        assert_eq!(page.view().map(|state| state.1), Some(1));
        assert!(page.handle_key(&backend, KeyCode::Esc, now).is_some());
        assert!(page.view().is_none());

        assert!(page.open(&backend, now).contains("缓存"));
        assert_eq!(backend.calls.get(), 1);
        assert_eq!(page.view().map(|state| state.1), Some(0));
    }

    #[test]
    fn usage_keys_update_page_range_scroll_and_close() {
        let mut state = Some((blora_storage::UsageActivity::default(), 0, 0, 3));
        assert!(matches!(
            handle_key(&mut state, KeyCode::Right),
            UsageKeyResult::Handled
        ));
        assert_eq!(state.as_ref().map(|(_, page, _, _)| *page), Some(1));
        handle_key(&mut state, KeyCode::Right);
        assert_eq!(state.as_ref().map(|(_, page, _, _)| *page), Some(1));
        handle_key(&mut state, KeyCode::Char('r'));
        assert_eq!(
            state
                .as_ref()
                .map(|(_, _, range, scroll)| (*range, *scroll)),
            Some((1, 0))
        );
        handle_key(&mut state, KeyCode::Up);
        assert_eq!(state.as_ref().map(|(_, _, _, scroll)| *scroll), Some(0));
        handle_key(&mut state, KeyCode::Down);
        assert_eq!(state.as_ref().map(|(_, _, _, scroll)| *scroll), Some(1));
        assert!(matches!(
            handle_key(&mut state, KeyCode::Esc),
            UsageKeyResult::Closed
        ));
        assert!(state.is_none());
        assert!(matches!(
            handle_key(&mut state, KeyCode::Left),
            UsageKeyResult::Inactive
        ));
    }

    #[test]
    fn usage_cache_expires_at_thirty_seconds_and_can_be_invalidated() {
        let now = Instant::now();
        let mut cache = UsageCache::default();
        let activity = blora_storage::UsageActivity::default();
        cache.store(activity, now);
        assert!(cache.fresh(now + Duration::from_secs(29)).is_some());
        assert!(cache.fresh(now + Duration::from_secs(30)).is_none());
        cache.invalidate();
        assert!(cache.fresh(now).is_none());
    }

    #[test]
    fn usage_view_open_resets_navigation_and_refresh_preserves_page_and_range() {
        let mut state = Some((blora_storage::UsageActivity::default(), 1, 2, 8));
        refresh_view(&mut state, blora_storage::UsageActivity::default());
        assert_eq!(
            state
                .as_ref()
                .map(|(_, page, range, scroll)| (*page, *range, *scroll)),
            Some((1, 2, 0))
        );
        open_view(&mut state, blora_storage::UsageActivity::default());
        assert_eq!(
            state
                .as_ref()
                .map(|(_, page, range, scroll)| (*page, *range, *scroll)),
            Some((0, 0, 0))
        );
    }

    #[test]
    fn usage_backend_coordinator_uses_fresh_cache_then_fetches_after_expiry() {
        let now = Instant::now();
        let backend = Backend {
            calls: Cell::new(0),
            failure: false,
        };
        let mut cache = UsageCache::default();
        let mut state = None;
        assert!(!open_from_backend(&backend, &mut cache, &mut state, now).unwrap());
        assert!(
            open_from_backend(
                &backend,
                &mut cache,
                &mut state,
                now + Duration::from_secs(1),
            )
            .unwrap()
        );
        assert_eq!(backend.calls.get(), 1);
        assert!(
            refresh_from_backend(
                &backend,
                &mut cache,
                &mut state,
                now + Duration::from_secs(31),
            )
            .is_ok()
        );
        assert_eq!(backend.calls.get(), 2);
    }

    #[test]
    fn usage_backend_failure_preserves_open_view_and_does_not_cache() {
        let now = Instant::now();
        let backend = Backend {
            calls: Cell::new(0),
            failure: true,
        };
        let mut cache = UsageCache::default();
        let original = blora_storage::UsageActivity::default();
        let mut state = Some((original.clone(), 1, 2, 9));
        assert_eq!(
            refresh_from_backend(&backend, &mut cache, &mut state, now),
            Err("unavailable".to_owned())
        );
        assert_eq!(backend.calls.get(), 1);
        assert!(cache.fresh(now).is_none());
        assert_eq!(
            state
                .as_ref()
                .map(|(_, page, range, scroll)| (*page, *range, *scroll)),
            Some((1, 2, 9))
        );
        assert!(open_from_backend(&backend, &mut cache, &mut state, now).is_err());
        assert_eq!(backend.calls.get(), 2);
    }

    #[test]
    fn usage_interaction_owns_refresh_and_close_notices() {
        let now = Instant::now();
        let backend = Backend {
            calls: Cell::new(0),
            failure: false,
        };
        let mut cache = UsageCache::default();
        let mut state = Some((blora_storage::UsageActivity::default(), 1, 2, 9));
        assert!(matches!(
            handle_interaction(
                &backend,
                &mut cache,
                &mut state,
                KeyCode::Char('R'),
                now,
            ),
            UsageInteraction::Handled(Some(notice)) if notice == "用量统计已刷新。"
        ));
        assert_eq!(backend.calls.get(), 1);
        assert_eq!(
            state
                .as_ref()
                .map(|(_, page, range, scroll)| (*page, *range, *scroll)),
            Some((1, 2, 0))
        );
        assert!(matches!(
            handle_interaction(
                &backend,
                &mut cache,
                &mut state,
                KeyCode::Esc,
                now,
            ),
            UsageInteraction::Handled(Some(notice)) if notice == "已关闭用量统计。"
        ));
        assert!(state.is_none());
    }
}
