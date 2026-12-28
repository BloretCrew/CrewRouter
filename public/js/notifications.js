/* CrewRouter 通知中心：顶栏角标、筛选、实时连接与新通知提示 */
(function (root) {
  'use strict';

  const state = {
    unread: 0,
    source: null,
    started: false,
    retryTimer: null,
    retryDelay: 2000,
    pollTimer: null,
    notifiedIds: new Set()
  };

  function $(id) {
    return document.getElementById(id);
  }

  function t(key) {
    if (typeof root.t === 'function') return root.t(key);
    return key;
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function activeApp() {
    if (root.CrewShell && root.CrewShell.scope === 'team') {
      return root.adminApp || root.CrewShell.controller || null;
    }
    return root.app || (root.CrewShell && root.CrewShell.controller) || null;
  }

  function triggerButtons() {
    return Array.from(document.querySelectorAll('#notificationsButton, #notificationsButtonMobile, .cr-notification-trigger'));
  }

  function syncModalSummary() {
    const summary = $('notificationsUnreadSummary');
    if (summary) summary.textContent = state.unread > 0 ? t('有') + state.unread + t('条未读') : t('暂无未读');
    const allCount = $('notificationsFilterAllCount');
    const unreadCount = $('notificationsFilterUnreadCount');
    if (unreadCount) unreadCount.textContent = String(state.unread || 0);
    const readAll = $('notificationsReadAllBtn');
    if (readAll) readAll.disabled = state.unread <= 0;
    const app = activeApp();
    if (allCount) {
      const total = app && Array.isArray(app._notificationItems) ? app._notificationItems.length : state.unread;
      allCount.textContent = String(total || 0);
    }
  }

  function syncSettingsPill() {
    const pill = $('settingsNotificationUnreadPill');
    if (!pill) return;
    const hasUnread = state.unread > 0;
    pill.hidden = !hasUnread;
    pill.classList.toggle('is-on', hasUnread);
    pill.classList.toggle('is-off', !hasUnread);
    const label = pill.querySelector('span:last-child');
    if (label) label.textContent = hasUnread ? `${t('有')}${state.unread}${t('条未读')}` : t('暂无未读');
  }

  function setUnread(count) {
    const value = Number.isFinite(Number(count)) ? Math.max(0, Math.floor(Number(count))) : 0;
    state.unread = value;
    syncSettingsPill();
    const badgeText = value > 99 ? '99+' : String(value);
    triggerButtons().forEach((button) => {
      const badge = button.querySelector('[data-notification-badge]');
      if (!badge) return;
      if (value > 0) {
        badge.textContent = badgeText;
        badge.hidden = false;
        button.classList.add('has-unread');
        button.setAttribute('aria-label', t('通知记录') + '（' + value + ' 条未读）');
        button.setAttribute('title', t('通知记录') + '（' + value + ' 条未读）');
      } else {
        badge.textContent = '0';
        badge.hidden = true;
        button.classList.remove('has-unread');
        button.setAttribute('aria-label', t('通知记录'));
        button.setAttribute('title', t('通知记录'));
      }
    });
    syncModalSummary();
    document.dispatchEvent(new CustomEvent('crewrouter:notifications-unread', { detail: { unread: value } }));
  }

  function playPing() {
    try {
      const AudioCtor = root.AudioContext || root.webkitAudioContext;
      if (!AudioCtor) return;
      const ctx = new AudioCtor();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(1320, ctx.currentTime + 0.12);
      gain.gain.setValueAtTime(0.0001, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.06, ctx.currentTime + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.22);
      osc.connect(gain).connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.24);
      osc.onended = () => { try { ctx.close(); } catch (_) {} };
    } catch (_) { /* 浏览器拦截音频时静默忽略 */ }
  }

  function notificationKind(item) {
    const meta = item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
    const category = String(item.category || meta.category || '').toLowerCase();
    if (category === 'error' || item.type === 'request_error' || /出错|异常/.test(String(item.title || ''))) return 'error';
    if (category === 'attention' || /需要你处理|待处理/.test(String(item.title || ''))) return 'warning';
    if (category === 'completed' || /任务完成|已完成/.test(String(item.title || ''))) return 'success';
    return 'info';
  }

  function toastNewNotification(item) {
    if (!item || !item.title) return;
    const title = String(item.title || '').trim();
    const firstLine = String(item.body || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
    const message = firstLine ? `${title} · ${firstLine}` : title;
    const kind = notificationKind(item);
    if (root.CrewRouterLiquid && typeof root.CrewRouterLiquid.toast === 'function') {
      root.CrewRouterLiquid.toast(message, kind, { title: t('新通知') });
      return;
    }
    if (activeApp() && typeof activeApp().showToast === 'function') {
      activeApp().showToast(message, 'info');
      return;
    }
    let stack = $('lg-toast-stack');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'lg-toast-stack';
      stack.className = 'toast-stack';
      stack.setAttribute('aria-live', 'polite');
      document.body.appendChild(stack);
    }
    const node = document.createElement('div');
    node.className = 'app-toast cr-notification-toast';
    node.setAttribute('role', 'status');
    node.innerHTML = '<div class="toast-body"><strong>' + esc(t('新通知')) + '</strong><p>' + esc(message) + '</p></div>';
    node.addEventListener('click', () => node.remove());
    stack.appendChild(node);
    setTimeout(() => node.remove(), 6000);
  }

  function openNotificationCenter() {
    const app = activeApp();
    if (app && typeof app.openNotificationsModal === 'function') app.openNotificationsModal();
  }

  function refresh() {
    return fetch('/api/user/notifications/unread-count', { credentials: 'same-origin' })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (data && typeof data.unread === 'number') setUnread(data.unread);
        return data;
      })
      .catch(() => null);
  }

  function handleNotificationEvent(data) {
    if (!data || typeof data !== 'object') return;
    if (data.notification) {
      const item = data.notification;
      const id = Number(item.id);
      if (Number.isFinite(id) && !state.notifiedIds.has(id)) {
        state.notifiedIds.add(id);
        if (state.notifiedIds.size > 500) {
          const oldest = state.notifiedIds.values().next().value;
          state.notifiedIds.delete(oldest);
        }
        const modal = $('notificationsModal');
        const modalOpen = Boolean(modal && modal.hasAttribute('open'));
        if (!modalOpen && !item.read_at) {
          toastNewNotification(item);
          if (!document.hidden) playPing();
        }
        const app = activeApp();
        if (app && typeof app.loadNotifications === 'function') {
          app.loadNotifications({ reset: true });
        } else {
          refresh();
        }
      }
    }
    if (typeof data.unread === 'number') {
      setUnread(data.unread);
    } else if (data.notification) {
      setUnread(state.unread + (data.notification.read_at ? 0 : 1));
    }
    if (data.allRead) setUnread(0);
    syncModalSummary();
  }

  function startPollFallback() {
    if (state.pollTimer) return;
    state.pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') refresh();
    }, 30000);
  }

  function connect() {
    if (state.source) return;
    if (typeof root.EventSource !== 'function') {
      startPollFallback();
      return;
    }
    try {
      const source = new root.EventSource('/api/user/notifications/stream', { withCredentials: true });
      state.source = source;
      source.addEventListener('unread', (event) => {
        try {
          const payload = JSON.parse(event.data || '{}');
          if (payload && typeof payload.unread === 'number') {
            setUnread(payload.unread);
          }
        } catch (_) { /* 忽略异常帧 */ }
      });
      source.addEventListener('notifications', (event) => {
        try { handleNotificationEvent(JSON.parse(event.data || '{}')); } catch (_) { /* 忽略异常帧 */ }
      });
      source.onopen = () => {
        state.retryDelay = 2000;
        refresh();
      };
      source.onerror = () => {
        if (state.source === source) {
          try { source.close(); } catch (_) {}
          state.source = null;
        }
        if (state.retryTimer) return;
        state.retryTimer = setTimeout(() => {
          state.retryTimer = null;
          state.retryDelay = Math.min(30000, Math.round(state.retryDelay * 1.6));
          connect();
        }, state.retryDelay);
      };
    } catch (_) {
      startPollFallback();
    }
  }

  function boot() {
    if (state.started) return;
    state.started = true;
    let tries = 0;
    const tryStart = () => {
      tries += 1;
      const app = activeApp();
      if (app && app.user) {
        refresh();
        connect();
        syncModalSummary();
        return true;
      }
      return false;
    };
    if (tryStart()) return;
    const timer = setInterval(() => {
      if (tryStart()) {
        clearInterval(timer);
      } else if (tries > 80) {
        clearInterval(timer);
      }
    }, 500);
  }

  document.addEventListener('crewrouter:page', () => {
    syncModalSummary();
    syncSettingsPill();
    if (state.source) refresh();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refresh();
  });

  root.CrewRouterNotifications = {
    boot,
    refresh,
    connect,
    setUnread,
    open: openNotificationCenter,
    handleEvent: handleNotificationEvent,
    getUnread: () => state.unread
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})(window);
