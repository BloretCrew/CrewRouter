/* Blora Agent · Apple Watch：时钟、首屏会话入口与 ＋ 菜单关闭按钮 */
(function () {
  'use strict';
  const watchQuery = window.matchMedia('(max-width: 380px)');
  let clockTimer = null;
  let historyWasOpen = false;

  function tick() {
    const now = new Date();
    const text = `${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}`;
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
  }

  function init() {
    ensureToolsClose();
    if (typeof watchQuery.addEventListener === 'function') watchQuery.addEventListener('change', onViewportChange);
    else if (typeof watchQuery.addListener === 'function') watchQuery.addListener(onViewportChange);
    onViewportChange(watchQuery);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
