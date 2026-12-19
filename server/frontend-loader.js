/* Runtime loader for hashed /console and /admin assets. */
(function () {
  'use strict';

  const state = window.__CR_FRONTEND_STATE__;
  if (!state || !state.manifest || !state.manifest.pages) return;

  const pageName = state.page === 'admin' ? 'admin' : 'console';
  const pageManifest = state.manifest.pages[pageName] || { groups: {}, routes: {} };
  const assets = state.manifest.assets || {};
  const loadedCss = new Map();
  const loadedJs = new Map();
  const groupPromises = new Map();
  let navigationSeq = 0;
  const events = [];

  function record(type, detail) {
    const entry = { type, detail, time: Date.now() };
    events.push(entry);
    if (events.length > 100) events.shift();
    try {
      window.dispatchEvent(new CustomEvent('crewrouter:frontend', { detail: entry }));
    } catch (_) {}
  }

  function assetUrl(name) {
    const asset = assets[name];
    return asset && asset.file ? asset.file : '';
  }

  function loadCss(name) {
    const url = assetUrl(name);
    if (!url) return Promise.reject(new Error(`Missing frontend CSS asset: ${name}`));
    if (loadedCss.has(url)) return loadedCss.get(url);
    const promise = new Promise((resolve, reject) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = url;
      link.dataset.crewrouterAsset = name;
      const group = pageManifest.groups[name];
      if (group?.liquid) link.dataset.crewrouterSkin = 'liquid';
      link.onload = () => { record('css:load', name); resolve(link); };
      link.onerror = () => {
        link.remove();
        loadedCss.delete(url);
        record('css:error', name);
        reject(new Error(`Failed to load frontend CSS: ${name}`));
      };
      document.head.append(link);
    });
    loadedCss.set(url, promise);
    return promise;
  }

  function loadJs(name) {
    const url = assetUrl(name);
    if (!url) return Promise.reject(new Error(`Missing frontend JS asset: ${name}`));
    if (loadedJs.has(url)) return loadedJs.get(url);
    const promise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = url;
      script.async = false;
      script.dataset.crewrouterAsset = name;
      const asset = assets[name];
      if (asset?.module) script.type = 'module';
      script.onload = () => { record('js:load', name); resolve(script); };
      script.onerror = () => {
        script.remove();
        loadedJs.delete(url);
        record('js:error', name);
        reject(new Error(`Failed to load frontend JS: ${name}`));
      };
      document.body.append(script);
    });
    loadedJs.set(url, promise);
    return promise;
  }

  function groupDeps(name) {
    return Array.isArray(pageManifest.groups[name]?.deps) ? pageManifest.groups[name].deps : [];
  }

  function routeGroups(route) {
    const raw = pageManifest.routes?.[route];
    if (Array.isArray(raw)) return raw.slice();
    return raw?.groups ? raw.groups.slice() : [];
  }

  function closureFor(names) {
    const ordered = [];
    const visit = (name) => {
      if (!name || ordered.includes(name)) return;
      for (const dep of groupDeps(name)) visit(dep);
      ordered.push(name);
    };
    for (const name of names) visit(name);
    return ordered;
  }

  function syncParts() {
    if (pageName === 'console') {
      const parts = window.__CR_CONSOLE_PARTS || {};
      if (window.ConsoleApp?.prototype) Object.assign(window.ConsoleApp.prototype, parts);
      if (window.app) Object.assign(window.app, parts);
    } else {
      const parts = window.__CR_ADMIN_PARTS || {};
      if (window.AdminApp?.prototype) Object.assign(window.AdminApp.prototype, parts);
      if (window.adminApp) Object.assign(window.adminApp, parts);
    }
    // Classic scripts can declare top-level adminApp/ConsoleApp bindings that
    // are intentionally not duplicated on window; expose only the instance.
    if (pageName === 'console' && window.app) window.app = window.app;
  }

  function ensureGroup(name) {
    if (groupPromises.has(name)) return groupPromises.get(name);
    const group = pageManifest.groups[name];
    if (!group) return Promise.reject(new Error(`Unknown frontend group: ${name}`));
    const deps = groupDeps(name);
    const promise = (async () => {
      if (deps.length) await Promise.all(deps.map(ensureGroup));
      if (group.kind === 'css') await loadCss(name);
      else await loadJs(name);
      syncParts();
      record('group:load', name);
      return name;
    })();
    groupPromises.set(name, promise);
    promise.catch(() => {
      groupPromises.delete(name);
      record('group:retryable', name);
    });
    return promise;
  }

  async function ensureGroups(names) {
    const ordered = closureFor(names);
    for (const name of ordered) await ensureGroup(name);
    return ordered;
  }

  async function ensureRoute(route) {
    const names = routeGroups(route);
    if (!names.length) return [];
    return ensureGroups(names);
  }

  function preloadRoutes(routes) {
    const names = [...new Set((routes || []).flatMap(route => closureFor(routeGroups(route))))];
    return Promise.all(names.map(name => {
      const group = pageManifest.groups[name];
      return group?.kind === 'css' ? loadCss(name) : loadJs(name);
    }).map(promise => promise.catch(() => null)));
  }

  function patchNavigation() {
    const protoName = pageName === 'console' ? 'ConsoleApp' : 'AdminApp';
    const base = window[protoName]?.prototype;
    if (!base || base.__crewrouterFrontendWrapped) return;
    const original = base.navigateTo;
    if (typeof original !== 'function') return;
    base.navigateTo = async function (page, options = {}) {
      if (this._beforeFrontendNavigate) await this._beforeFrontendNavigate(page, options);
      let target = page;
      if (pageName === 'admin') {
        const oldPages = { adminProviders: 'providers', adminModels: 'models', adminTeams: 'teams', adminUserGroups: 'teams' };
        if (oldPages[page] && !document.documentElement.classList.contains('embedded-provider-manager')) target = 'adminModelLibrary';
        if (this._unifiedProviders && ['adminStats', 'adminUsers', 'adminPolicies', 'adminTeams', 'adminUserGroups', 'adminAuditLogs'].includes(page)) target = 'adminModelLibrary';
        if (document.documentElement.classList.contains('embedded-provider-manager') && !['adminProviders', 'adminModels'].includes(page)) target = 'adminModelLibrary';
      }
      try {
        await ensureRoute(target);
      } catch (error) {
        record('navigation:error', { page: target, message: error?.message || String(error) });
        if (this.currentPage) {
          document.querySelectorAll('.nav-item').forEach(item => item.classList.toggle('active', item.dataset.page === this.currentPage));
          this.showToast?.(t('页面资源加载失败，请检查网络后重试'), 'error');
        }
        if (window.CrewRouterConsoleBoot?.showRetry) window.CrewRouterConsoleBoot.showRetry();
        throw error;
      }
      return original.call(this, page, options);
    };
    base.__crewrouterFrontendWrapped = true;
  }

  function installAdminInitializer() {
    if (pageName !== 'admin' || typeof window.AdminApp !== 'function') return;
    const existing = window.adminApp;
    if (existing) return existing;
    try {
      const instance = new window.AdminApp();
      window.adminApp = instance;
      return instance;
    } catch (error) {
      record('init:error', { message: error?.message || String(error) });
      throw error;
    }
  }

  function boot() {
    record('boot', pageName);
    patchNavigation();
    syncParts();
    if (pageName === 'admin') {
      const start = () => {
        try { installAdminInitializer(); }
        catch (error) {
          if (window.CrewRouterConsoleBoot?.showRetry) window.CrewRouterConsoleBoot.showRetry();
          console.error('[frontend] 初始化管理后台失败:', error);
        }
      };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
      else start();
    }
    if (window.app) window.app.__frontendLoader = api;
    if (window.adminApp) window.adminApp.__frontendLoader = api;
  }

  const api = {
    page: pageName,
    ensure: ensureRoute,
    ensureGroups,
    preloadRoutes,
    syncParts,
    events,
    nextNavigationToken() { navigationSeq += 1; return navigationSeq; }
  };
  window.CrewRouterFrontend = Object.freeze(api);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
