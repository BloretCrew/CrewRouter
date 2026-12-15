/* Blora Agent · Apple Watch：时钟与 ＋ 菜单关闭按钮（样式见 blora-agent-watch.css） */
(function () {
  'use strict';
  const watchQuery = window.matchMedia('(max-width: 260px)');

  function tick() {
    const now = new Date();
    const text = `${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}`;
    document.documentElement.style.setProperty('--w-clock', JSON.stringify(text));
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

  function init() {
    tick();
    setInterval(tick, 15000);
    ensureToolsClose();
    if (!watchQuery.matches) return;
    // 手表上默认进入“信息”列表，与 watchOS 信息 App 一致
    const history = document.getElementById('baHistory');
    if (history && !document.getElementById('baThread')?.children.length) history.classList.add('is-open');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
