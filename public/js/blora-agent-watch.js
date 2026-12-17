/* Blora Agent · Apple Watch：时钟、首屏会话入口与 ＋ 菜单关闭按钮 */
(function () {
  'use strict';
  const watchQuery = window.matchMedia('(max-width: 380px)');
  let clockTimer = null;
  let historyWasOpen = false;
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
    if (next === watchActive && document.body?.classList.contains('ba-watch-active') === next) return;
    watchActive = next;
    document.body?.classList.toggle('ba-watch-active', next);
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

  function setWatchHistoryDefault(compact) {
    const history = document.getElementById('baHistory');
    if (!history) return;
    if (compact) {
      if (!history.classList.contains('is-open') && !document.getElementById('baThread')?.children.length) {
        history.classList.add('is-open');
      }
      return;
    }
    if (!historyWasOpen && history.classList.contains('is-open')) history.classList.remove('is-open');
    historyWasOpen = history.classList.contains('is-open');
  }

  function onViewportChange(event) {
    if (event.matches) startClock();
    else stopClock();
    ensureToolsClose();
    setWatchHistoryDefault(event.matches);
    syncWatchActive();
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
      if (document.hidden) stopClock();
      else if (watchQuery.matches) startClock();
    });
    onViewportChange(watchQuery);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
