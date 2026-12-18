/* Blora Agent · Apple Watch：时钟、首屏会话入口与 ＋ 菜单关闭按钮 */
(function () {
  'use strict';
  const watchQuery = window.matchMedia('(max-width: 380px) and (max-height: 520px)');
  if (window.__bloraWatchBound) return;
  window.__bloraWatchBound = true;
  let clockTimer = null;
  let historyBeforeWatch = null;
  let lastClockText = '';
  let watchActive = false;
  let pageObserver = null;
  let syncScheduled = false;

  function scheduleSyncWatchActive() {
    if (syncScheduled) return;
    syncScheduled = true;
    const run = () => {
      syncScheduled = false;
      syncWatchActive();
    };
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(run);
    else window.setTimeout(run, 0);
  }

  function syncWatchActive() {
    const next = watchQuery.matches && !!document.querySelector('#bloraAgentPage.active');
    if (next === watchActive && document.body?.classList.contains('ba-watch-active') === next) {
      syncClock();
      return;
    }
    watchActive = next;
    document.body?.classList.toggle('ba-watch-active', next);
    if (document.body) document.body.classList.remove('ba-model-library-active');
    syncClock();
    syncHistoryLayout();
  }

  function syncClock() {
    if (watchActive && !document.hidden) startClock();
    else stopClock();
  }

  function tick() {
    const now = new Date();
    const text = `${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}`;
    if (text === lastClockText) return;
    lastClockText = text;
    document.documentElement.style.setProperty('--w-clock', JSON.stringify(text));
  }

  function startClock() {
    tick();
    if (clockTimer !== null) return;
    clockTimer = window.setInterval(tick, 15000);
  }

  function stopClock() {
    if (clockTimer === null) return;
    window.clearInterval(clockTimer);
    clockTimer = null;
  }

  function ensureToolsClose() {
    const tools = document.getElementById('chat-tools');
    if (!tools || tools.querySelector('.w-tools-close')) return;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'w-tools-close';
    close.setAttribute('aria-label', '关闭');
    close.setAttribute('data-i18n-aria-label', '关闭');
    close.addEventListener('click', () => { try { tools.hidePopover(); } catch (_) { /* 未打开 */ } });
    tools.prepend(close);
  }

  function syncHistoryLayout() {
    const history = document.getElementById('baHistory');
    if (!history) return;
    if (watchActive) {
      if (historyBeforeWatch === null) historyBeforeWatch = history.classList.contains('is-open');
      // Keep the conversation/empty state as the Watch landing view. History
      // opens only from the explicit header control.
      history.classList.remove('is-open');
      document.getElementById('baOverlay')?.classList.remove('is-open');
      return;
    }
    if (historyBeforeWatch !== null) history.classList.toggle('is-open', historyBeforeWatch);
    historyBeforeWatch = null;
  }

  function onViewportChange() {
    ensureToolsClose();
    syncWatchActive();
    syncClock();
    syncHistoryLayout();
  }

  function init() {
    ensureToolsClose();
    if (typeof watchQuery.addEventListener === 'function') watchQuery.addEventListener('change', onViewportChange);
    else if (typeof watchQuery.addListener === 'function') watchQuery.addListener(onViewportChange);
    const page = document.getElementById('bloraAgentPage');
    if (page && window.MutationObserver) {
      pageObserver = new MutationObserver(scheduleSyncWatchActive);
      pageObserver.observe(page, { attributes: true, attributeFilter: ['class'] });
    }
    for (const type of ['crewrouter:page', 'hashchange', 'popstate']) {
      window.addEventListener(type, scheduleSyncWatchActive, { passive: true });
    }
    window.addEventListener('pageshow', scheduleSyncWatchActive, { passive: true });
    document.addEventListener('visibilitychange', () => {
      syncClock();
      if (!document.hidden && window.BloraAgentPage?._watchRenderDirty) {
        window.BloraAgentPage.renderThread?.(true);
      }
    });
    ensureToolsClose();
    syncWatchActive();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
