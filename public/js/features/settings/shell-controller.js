/* SettingsShellController — 两端设置中心共用的分栏导航控制器（personal / team 同一实现）
 *
 * 各 scope 在 manifest 差异声明（CONFIG）中提供：
 * - shellSelector / navAttr / panelAttr：DOM 选择器属性名（保留两端现有 class 与 data-*）
 * - queryParam：URL query 中携带当前分类的键名（settings / adminSettings）
 * - detailTitleId / backButtonId：移动端标题与返回按钮 id
 * - aliases：分类别名映射
 * - onCategoryChange(category, host, options)：切到某分类时的业务内容懒加载（两端各自实现）
 */
(function (global) {
  'use strict';

  const CONFIG = {
    personal: {
      pageId: 'settingsPage',
      navAttr: 'data-settings-category',
      panelAttr: 'data-settings-panel',
      queryParam: 'settings',
      detailTitleId: 'settingsDetailTitle',
      backButtonId: 'settingsBackButton',
      activeProp: '_activeSettingsCategory',
      loadedProp: '_settingsCategoryLoaded',
      aliases: { popups: 'notifications', events: 'notifications', notificationHistory: 'notifications' },
      eventPrefix: 'crewrouter:settings-category'
    },
    team: {
      pageId: 'adminSettingsPage',
      navAttr: 'data-admin-settings-category',
      panelAttr: 'data-admin-settings-panel',
      queryParam: 'adminSettings',
      detailTitleId: 'adminSettingsDetailTitle',
      backButtonId: 'adminSettingsBackButton',
      activeProp: '_activeAdminSettingsCategory',
      loadedProp: '_adminSettingsCategoryLoaded',
      aliases: {
        billing: 'billing', modelSync: 'models', authLogin: 'auth',
        providerPrivate: 'network', database: 'data', audit: 'data'
      },
      eventPrefix: 'crewrouter:admin-settings-category'
    }
  };

  // team 端真实别名表从现有文件读取（若存在覆盖）
  const states = new WeakMap();

  function cfgOf(scope) { return CONFIG[scope] || CONFIG.personal; }

  function isCompact() {
    if (typeof global.matchMedia === 'function') return global.matchMedia('(max-width: 640px)').matches;
    return Number(global.innerWidth) <= 640;
  }

  function stateFor(shell, scope) {
    const c = cfgOf(scope);
    let s = states.get(shell);
    if (s && s.navItems.every(i => i.isConnected) && s.panels.every(p => p.isConnected)) return s;
    const navItems = [...shell.querySelectorAll(`[${c.navAttr}]`)];
    const panels = [...shell.querySelectorAll(`.settings-panel[${c.panelAttr}]`)];
    const navKey = c.navAttr.replace(/^data-/, '').replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    const panelKey = c.panelAttr.replace(/^data-/, '').replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    s = {
      navItems, panels, navKey, panelKey,
      navByCategory: new Map(navItems.map(i => [i.dataset[navKey], i])),
      panelByCategory: new Map(panels.map(p => [p.dataset[panelKey], p])),
      titleById: new Map()
    };
    states.set(shell, s);
    return s;
  }

  function titleEl(state, id) {
    if (!state.titleById.has(id)) state.titleById.set(id, document.getElementById(id));
    return state.titleById.get(id);
  }

  function setActive(state, activeCategory) {
    const current = activeCategory ? state.navByCategory.get(activeCategory) : null;
    for (const item of state.navItems) {
      const active = item === current;
      if (item.classList.contains('is-active') !== active) item.classList.toggle('is-active', active);
      if (active) { if (item.getAttribute('aria-current') !== 'page') item.setAttribute('aria-current', 'page'); }
      else if (item.hasAttribute('aria-current')) item.removeAttribute('aria-current');
    }
    const selected = activeCategory ? state.panelByCategory.get(activeCategory) : null;
    for (const panel of state.panels) {
      const hidden = panel !== selected;
      if (panel.hidden !== hidden) panel.hidden = hidden;
    }
  }

  function queryUrl(category, scope) {
    const c = cfgOf(scope);
    const params = new URLSearchParams(location.search);
    if ((category || null) === params.get(c.queryParam)) return `${location.pathname}${location.search}${location.hash}`;
    if (category) params.set(c.queryParam, category);
    else params.delete(c.queryParam);
    const q = params.toString();
    return `${location.pathname}${q ? `?${q}` : ''}${location.hash}`;
  }

  function writeQuery(category, scope) {
    const next = queryUrl(category, scope);
    const current = `${location.pathname}${location.search}${location.hash}`;
    if (next !== current) history.replaceState(null, '', next);
  }

  function shellOf(scope) {
    return document.querySelector(`#${cfgOf(scope).pageId} .settings-shell`);
  }

  function showOverview(scope, host, options = {}) {
    if (!host) return;
    const c = cfgOf(scope);
    const shell = shellOf(scope);
    if (!shell) return;
    const state = stateFor(shell, scope);
    if (!isCompact()) {
      const current = state.navItems.find(i => i.classList.contains('is-active') && !i.hidden) || state.navItems.find(i => !i.hidden);
      if (current) {
        if (shell.dataset.settingsView !== 'detail') {
          showCategory(scope, host, current.dataset[state.navKey], { skipHistory: options.preserveCategory === true });
        }
        return;
      }
    }
    shell.dataset.settingsView = 'list';
    host._settingsExpandCategory = null;
    setActive(state, null);
    host[c.activeProp] = null;
    const title = titleEl(state, c.detailTitleId);
    if (title) title.textContent = '';
    if (!options.preserveCategory) writeQuery(null, scope);
    global.CrewRouterLiquid?.requestScan?.(shell, { skipLenses: true, skipDroplets: true });
  }

  function closeDetail(scope, host, options = {}) {
    if (!host) return;
    const c = cfgOf(scope);
    const shell = shellOf(scope);
    if (!shell) return;
    const state = stateFor(shell, scope);
    if (!isCompact()) {
      const current = state.navItems.find(i => i.classList.contains('is-active') && !i.hidden) || state.navItems.find(i => !i.hidden);
      if (current) {
        showCategory(scope, host, current.dataset[state.navKey], { skipHistory: options.keepCategory === true });
        return;
      }
    }
    shell.dataset.settingsView = 'list';
    host._settingsExpandCategory = null;
    setActive(state, null);
    host[c.activeProp] = null;
    const title = titleEl(state, c.detailTitleId);
    if (title) title.textContent = '';
    if (!options.keepCategory) writeQuery(null, scope);
    global.CrewRouterLiquid?.requestScan?.(shell, { skipLenses: true, skipDroplets: true });
  }

  function showCategory(scope, host, category, options = {}) {
    if (!host) return false;
    const c = cfgOf(scope);
    const shell = shellOf(scope);
    if (!shell || !category) return false;
    category = c.aliases[category] || category;
    const state = stateFor(shell, scope);
    const navItem = state.navByCategory.get(category);
    const panel = state.panelByCategory.get(category);
    if (!panel || !navItem || navItem.hidden) return false;
    const previous = host[c.activeProp];
    setActive(state, category);
    if (previous === category && shell.dataset.settingsView === 'detail' && !panel.hidden && navItem.classList.contains('is-active')) {
      if (!options.skipHistory) writeQuery(category, scope);
      if (host[c.loadedProp]?.[category]) { const fn = host[`_load${scope === 'team' ? 'Admin' : ''}SettingsCategory`] || host.loadSettingsCategory; if (typeof fn === 'function') fn.call(host, category, options); }
      window.dispatchEvent(new CustomEvent(c.eventPrefix, { detail: { category } }));
      return true;
    }
    host[c.activeProp] = category;
    host._settingsExpandCategory = null;
    shell.dataset.settingsView = 'detail';
    const title = titleEl(state, c.detailTitleId);
    if (title) {
      const labelEl = navItem.querySelector('strong') || navItem.querySelector('.settings-nav-label') || navItem;
      const nextTitle = labelEl.textContent?.trim() || '';
      if (title.textContent !== nextTitle) title.textContent = nextTitle;
    }
    if (!options.skipHistory) writeQuery(category, scope);
    const customHook = cfgOf(scope).onCategoryExtra;
    if (typeof customHook === 'function') customHook(category, host);
    if (typeof host[`_load${scope === 'team' ? 'Admin' : ''}SettingsCategory`] === 'function') {
      host[`_load${scope === 'team' ? 'Admin' : ''}SettingsCategory`](category, options);
    } else if (typeof host.loadSettingsCategory === 'function') {
      host.loadSettingsCategory(category, options);
    }
    global.CrewRouterLiquid?.requestScan?.([shell.querySelector('.settings-sidebar'), shell.querySelector('.settings-content')].filter(Boolean), { skipLenses: true, skipDroplets: true });
    if (category === 'interface' || category === 'appearance') global.CrewThemes?.refreshPickers?.();
    window.dispatchEvent(new CustomEvent(c.eventPrefix, { detail: { category } }));
    return true;
  }

  global.SettingsShellController = {
    configFor: cfgOf,
    setConfig(scope, partial) {
      if (partial && typeof partial === 'object' && CONFIG[scope]) Object.assign(CONFIG[scope], partial);
    },
    showOverview, closeDetail, showCategory, queryUrl, writeQuery,
    isDetailOpen: scope => shellOf(scope)?.dataset.settingsView === 'detail',
    isCompact
  };
})(typeof window !== 'undefined' ? window : globalThis);
