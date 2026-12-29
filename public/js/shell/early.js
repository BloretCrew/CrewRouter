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
    'adminGateway', 'adminErrorLogs', 'adminAuditLogs', 'adminPrompts', 'adminPlugins',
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
    // 首屏仅写入当前作用域的分组 CSS；跨作用域切换时按需创建目标分组的 <link>（避免首屏下载另一套 CSS）。
    const groupUrls = TEMPLATES.cssGroupLinks?.[scope] || [];
    if (groupUrls.length) {
      const existing = new Set([...document.querySelectorAll(`link[data-cr-css-group="${scope}"]`)].map(l => l.getAttribute('href')));
      for (const href of groupUrls) {
        if (existing.has(href)) continue;
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = href;
        link.setAttribute('data-cr-css-group', scope);
        document.head.appendChild(link);
      }
    }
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

  // 首屏脚本以 defer 方式并行下载、按序执行（不阻塞 HTML 解析，统一在 DOMContentLoaded 前运行）。
  // 仅注入共享 headDefer + 当前作用域核心脚本 + 当前初始路由页面包；其余页面与弹窗方法在导航或首次调用时按需加载。
  const tplTag = document.querySelector('script[src*="/js/shell/templates.js"]');
  const V = (tplTag && new URL(tplTag.src).searchParams.get('v')) || 'dev';
  const normalizeUrl = u => {
    const base = u.split('?')[0];
    if (base.startsWith('/vendor/')) return u;
    return `${base}?v=${V}`;
  };
  const bundles = window.__CR_SHELL_BUNDLES__;
  const initialPage = (function resolveBootPage() {
    const params = new URLSearchParams(location.search);
    if (initialScope === 'team' && params.has('adminSettings')) return 'adminSettings';
    if (params.has('settings')) return 'settings';
    const raw = String(location.hash || '').replace(/^#/, '').split('/')[0];
    const aliases = {
      home: 'modelLibrary', dashboard: 'modelLibrary', modelTrace: 'modelLibrary', docs: 'modelLibrary',
      myProviders: 'myUpstream', myTeamModels: 'myUpstream', adminDashboard: 'adminStats',
      adminUserGroups: 'adminTeams', settingsPage: 'settings',
    };
    const mapped = aliases[raw] || raw;
    if (initialScope === 'team') return (!mapped || PERSONAL_PAGES.has(mapped) && !TEAM_PAGES.has(mapped)) ? 'adminStats' : mapped;
    return (!mapped || TEAM_PAGES.has(mapped)) ? 'modelLibrary' : mapped;
  }());

  const headList = (TEMPLATES.headDeferScripts || []).map(normalizeUrl);
  const coreUrls = (bundles?.core?.[initialScope] || (initialScope === 'team' ? TEMPLATES.teamScripts : TEMPLATES.personalScripts)).map(u => u.split('?')[0]);
  const pageUrls = (bundles?.pages?.[initialScope]?.[initialPage] || []).map(u => u.split('?')[0]);
  if (initialScope === 'team' && pageUrls.length === 0) {
    pageUrls.push(...((bundles?.pages?.team?.adminStats || []).map(u => u.split('?')[0])));
  }
  const wantedBody = new Set([...coreUrls, ...pageUrls]);
  const bodyList = (initialScope === 'team' ? TEMPLATES.teamScripts : TEMPLATES.personalScripts)
    .map(u => u.split('?')[0])
    .filter(u => wantedBody.has(u))
    .map(normalizeUrl);
  const shellScripts = [
    `/js/shell/navigation.js?v=${V}`,
    `/js/shell/app.js?v=${V}`,
    `/js/shell/boot.js?v=${V}`,
  ];
  // 按 pathname 去重，修复 headDefer 与 body 重复引用 i18n.js / model-multiplier.js 导致重复下载执行的问题
  const allScripts = [];
  const seenPath = new Set();
  for (const u of [...headList, ...bodyList, ...shellScripts]) {
    const pathname = u.split('?')[0];
    if (seenPath.has(pathname)) continue;
    seenPath.add(pathname);
    allScripts.push(u);
  }
  window.__CR_SHELL_V__ = V;
  window.__CR_LOADED_SCRIPTS__ = new Set(seenPath);
  document.write(allScripts.map(u => `<script src="${u}" defer><\/script>`).join('\n'));
})();
