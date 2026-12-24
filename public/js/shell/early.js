/* CrewRouter 统一单壳：首屏同步挂载（在全部 defer 脚本之前执行）
 *
 * 负责：
 *   1. 暴露 window.__CR_UNIFIED_SHELL__ = true，阻止 app.js / admin.js 各自自动实例化；
 *   2. 按 pathname + query + hash 解析初始作用域（personal / team）；
 *   3. 把初始作用域的静态 DOM 子树同步挂载到文档（供 DOMContentLoaded 型初始化脚本读取）；
 *   4. 按作用域启停非共享样式表，避免两端 CSS 交叉污染；
 *   5. 暴露轻量工具给 shell/app.js 复用。
 */
(function () {
  'use strict';

  window.__CR_UNIFIED_SHELL__ = true;

  const TEMPLATES = window.__CR_SHELL_TEMPLATES__;
  if (!TEMPLATES) return;

  const PERSONAL_PAGES = new Set([
    'home', 'modelLibrary', 'dashboard', 'shortcuts', 'myUpstream', 'myProviders', 'myTeamModels',
    'apiKeys', 'stats', 'projectWork', 'leaderboard', 'balance', 'suites', 'settings', 'auditLogs',
    'prompts', 'sessions', 'bloraAgent', 'policyCenter', 'modelTrace', 'docs',
  ]);
  const TEAM_PAGES = new Set([
    'adminDashboard', 'adminStats', 'adminModelLibrary', 'adminUsers', 'adminPolicies',
    'adminModels', 'adminProviders', 'adminSettings', 'adminTeams', 'adminUserGroups',
    'adminErrorLogs', 'adminAuditLogs', 'adminPrompts', 'adminPlugins',
  ]);

  function resolveInitialScope() {
    const path = String(location.pathname || '');
    const params = new URLSearchParams(location.search);
    const hashPage = String(location.hash || '').replace(/^#/, '').split('/')[0].trim();
    if (params.has('adminSettings')) return 'team';
    if (params.has('settings')) return 'personal';
    if (hashPage && TEAM_PAGES.has(hashPage)) return 'team';
    if (hashPage && PERSONAL_PAGES.has(hashPage)) return 'personal';
    return path.startsWith('/admin') ? 'team' : 'personal';
  }

  function scopeHtmlParts(scope) {
    const html = TEMPLATES[scope] || TEMPLATES.personal;
    return html;
  }

  function mountStaticScopeDom(scope) {
    const t = scopeHtmlParts(scope);
    const main = document.querySelector('.app-container > main.main-content');
    if (!main) return;

    // 清空 main（移除 console 默认 chrome），按 scope 重建 chrome + 页面容器
    main.innerHTML = (t.mainChromeHtml || '') + '\n' + (t.pagesHtml || '');

    // 替换移动端顶栏（保留占位容器不插入文档流）
    const oldTopbar = document.querySelector('.mobile-topbar') || document.getElementById('crScopeTopbarSlot');
    if (oldTopbar && t.topbarHtml) {
      const tpl = document.createElement('template');
      tpl.innerHTML = t.topbarHtml.trim();
      oldTopbar.replaceWith(tpl.content.firstElementChild);
    }

    // 替换底部 Tab（放在 .app-container 末尾，与原 HTML 一致）
    const oldBottom = document.getElementById('mobileBottomTabBar');
    if (oldBottom && t.bottomTabsHtml) {
      const tpl = document.createElement('template');
      tpl.innerHTML = t.bottomTabsHtml.trim();
      oldBottom.replaceWith(tpl.content.firstElementChild);
    }

    // 侧边栏：替换 header 内容与隐藏的 nav 源
    const header = document.querySelector('.sidebar .sidebar-header');
    if (header && t.sidebarHeaderHtml) {
      const tpl = document.createElement('template');
      tpl.innerHTML = t.sidebarHeaderHtml.trim();
      header.replaceWith(tpl.content.firstElementChild);
    }
    const nav = document.querySelector('.sidebar > nav.sidebar-nav') || document.querySelector('nav.sidebar-nav');
    if (nav && t.sidebarNavHtml) {
      const tpl = document.createElement('template');
      tpl.innerHTML = t.sidebarNavHtml.trim();
      const newNav = tpl.content.firstElementChild;
      newNav.hidden = true;
      nav.replaceWith(newNav);
    }

    // 作用域专属弹窗
    const modalHost = document.getElementById('crScopeModals');
    if (modalHost) modalHost.innerHTML = t.modalsHtml || '';

    document.body.classList.toggle('blora-admin-page', scope === 'team');
    document.body.dataset.crScope = scope;

    // 预激活初始目标页面（与原页面内联预激活逻辑一致）
    const params = new URLSearchParams(location.search);
    const aliases = {
      dashboard: 'modelLibrary', home: 'modelLibrary', myProviders: 'myUpstream',
      myTeamModels: 'myUpstream', adminDashboard: 'adminStats', adminUserGroups: 'adminTeams',
    };
    let raw = String(location.hash || '').replace(/^#/, '').split('/')[0];
    if (params.has('adminSettings')) raw = 'adminSettings';
    else if (params.has('settings')) raw = scope === 'team' ? 'adminSettings' : 'settings';
    let page = aliases[raw] || raw || (scope === 'team' ? 'adminStats' : 'modelLibrary');
    let target = document.getElementById(page + 'Page');
    if (!target || !target.classList.contains('page')) {
      page = scope === 'team' ? 'adminStats' : 'modelLibrary';
      target = document.getElementById(page + 'Page');
    }
    if (target && target.classList.contains('page')) {
      document.querySelectorAll('.main-content > .page.active').forEach(el => el.classList.remove('active'));
      target.classList.add('active');
      document.querySelectorAll('.sidebar-nav .nav-item.active').forEach(el => el.classList.remove('active'));
      document.querySelector(`.sidebar-nav .nav-item[data-page="${page}"]`)?.classList.add('active');
      const label = target.querySelector('[data-i18n]')?.textContent?.trim() || document.querySelector(`.sidebar-nav .nav-item[data-page="${page}"]`)?.textContent?.trim();
      if (label) {
        const title = document.getElementById('pageTitle');
        const mobileTitle = document.getElementById('mobilePageTitle');
        if (title) title.textContent = label;
        if (mobileTitle) mobileTitle.textContent = label;
      }
    }

    applyCssScope(scope);
  }

  function applyCssScope(scope) {
    document.querySelectorAll('link[data-cr-css-group]').forEach(link => {
      const group = link.getAttribute('data-cr-css-group');
      link.disabled = group !== 'shared' && group !== scope;
    });
  }

  window.CrewShellCore = {
    PERSONAL_PAGES,
    TEAM_PAGES,
    resolveInitialScope,
    applyCssScope,
    scopeHtmlParts,
  };

  const initialScope = resolveInitialScope();
  mountStaticScopeDom(initialScope);

  // 在 defer 阶段前按原始顺序注入当前作用域的全部脚本（defer 属性保证按插入顺序在 DOMContentLoaded 前执行）。
  // 这样首屏脚本集合与原始 console.html / admin.html 完全一致，不加载另一作用域的特有副作用脚本。
  // 从已加载的 templates.js 标签 URL 推导当前版本号，保证首屏与后续延迟加载 URL 完全一致（命中 immutable 缓存且不重复加载）
  const tplTag = document.querySelector('script[src*="/js/shell/templates.js"]');
  const V = (tplTag && new URL(tplTag.src).searchParams.get('v')) || 'dev';
  const normalizeUrl = u => {
    const base = u.split('?')[0];
    if (base.startsWith('/vendor/')) return u;
    return `${base}?v=${V}`;
  };
  const headList = (TEMPLATES.headDeferScripts || []).map(normalizeUrl);
  const bodyList = (initialScope === 'team' ? TEMPLATES.teamScripts : TEMPLATES.personalScripts).map(normalizeUrl);
  const shellScripts = [
    `/js/shell/navigation.js?v=${V}`,
    `/js/shell/app.js?v=${V}`,
    `/js/shell/boot.js?v=${V}`,
  ];
  const allScripts = [...headList, ...bodyList, ...shellScripts];
  window.__CR_SHELL_V__ = V;
  window.__CR_LOADED_SCRIPTS__ = new Set(allScripts.map(u => u.split('?')[0]));
  document.write(allScripts.map(u => `<script src="${u}"><\/script>`).join('\n'));
})();
