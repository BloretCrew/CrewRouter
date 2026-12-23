/* Runtime loader for hashed /console and /admin assets. */
(function () {
  'use strict';

  const state = window.__CR_FRONTEND_STATE__;
  if (!state || !state.manifest || !state.manifest.pages) return;

  const pageName = state.page === 'admin' ? 'admin' : 'console';
  const pageManifest = state.manifest.pages[pageName] || { groups: {}, routes: {}, standalone: {}, bootstrapGroups: {} };
  const groups = pageManifest.groups || {};
  const assets = state.manifest.assets || {};
  const loadedCss = new Map();
  const loadedJs = new Map();
  const groupPromises = new Map();
  const inlineBreakers = [];
  let navigationSeq = 0;
  let booted = false;
  let bootPromise = null;
  const events = [];

  function tr(key, fallback) {
    try {
      return typeof window.t === 'function' ? window.t(key) : (fallback || key);
    } catch (_) {
      return fallback || key;
    }
  }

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

  function groupKind(name) {
    return groups[name]?.kind || (name.endsWith('-css') ? 'css' : 'js');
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
      if (groups[name]?.liquid) link.dataset.crewrouterSkin = 'liquid';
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

  function loadJs(name, attempt = 0) {
    const url = assetUrl(name);
    if (!url) return Promise.reject(new Error(`Missing frontend JS asset: ${name}`));
    if (loadedJs.has(url)) return loadedJs.get(url);
    const promise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = url;
      script.async = false;
      script.dataset.crewrouterAsset = name;
      if (groups[name]?.module) script.type = 'module';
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
    return promise.catch((error) => {
      loadedJs.delete(url);
      if (attempt === 0) record('js:retryable', name);
      throw error;
    });
  }

  function groupDeps(name) {
    return Array.isArray(groups[name]?.deps) ? groups[name].deps : [];
  }

  function routeGroups(route) {
    const raw = pageManifest.routes?.[route];
    if (Array.isArray(raw)) return raw.slice();
    return raw?.groups ? raw.groups.slice() : [];
  }

  function closureFor(names) {
    const ordered = [];
    const visiting = new Set();
    const visit = (name) => {
      if (!name || ordered.includes(name)) return;
      if (visiting.has(name)) throw new Error(`Frontend group cycle: ${name}`);
      visiting.add(name);
      for (const dep of groupDeps(name)) visit(dep);
      visiting.delete(name);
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
  }

  function bootCoreGroups() {
    const bootstrap = pageManifest.bootstrapGroups || {};
    const coreGroups = [bootstrap.css, bootstrap.js].filter(Boolean);
    return Promise.all(coreGroups.map(name => groupPromises.get(name) || Promise.resolve())).catch(() => null);
  }

  function ensureGroup(name) {
    if (groupPromises.has(name)) return groupPromises.get(name);
    const group = groups[name];
    if (!group) return Promise.reject(new Error(`Unknown frontend group: ${name}`));
    const deps = groupDeps(name);
    const promise = (async () => {
      if (deps.length) await Promise.all(deps.map(ensureGroup));
      if (groupKind(name) === 'css') await loadCss(name);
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
    for (const name of ordered) {
      if (groupKind(name) === 'js') {
        // classic scripts execute in insertion order; module scripts also finish
        // before navigation continues when awaited.
        await ensureGroup(name);
      } else {
        await ensureGroup(name);
      }
    }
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
      const group = groups[name];
      if (!group) return Promise.resolve(null);
      return (groupKind(name) === 'css' ? loadCss(name) : loadJs(name)).catch(() => null);
    }));
  }

  function targetRoute(page, options = {}) {
    let target = page;
    if (pageName === 'admin') {
      const oldPages = { adminProviders: 'adminProviders', adminModels: 'adminModels', adminTeams: 'adminTeams', adminUserGroups: 'adminTeams' };
      const embedded = document.documentElement.classList.contains('embedded-provider-manager');
      if (['adminProviders', 'adminModels', 'adminTeams', 'adminUserGroups'].includes(page)) {
        target = oldPages[page] || page;
        if (document.documentElement.classList.contains('unified-provider-manager') && !embedded) target = 'adminModelLibrary';
      }
      if (document.documentElement.classList.contains('unified-provider-manager') && ['adminStats', 'adminUsers', 'adminPolicies', 'adminTeams', 'adminUserGroups', 'adminAuditLogs'].includes(page)) {
        target = 'adminModelLibrary';
      }
      if (embedded && !['adminProviders', 'adminModels'].includes(page)) target = 'adminModelLibrary';
    }
    return target;
  }

  function routeNeedsGroups(route) {
    if (pageName === 'console') {
      if (route === 'modelLibrary') return ['console-stats-bento'];
      if (route === 'shortcuts' || route === 'routingGroups') return ['console-shortcuts'];
      if (route === 'stats' || route === 'projectWork' || route === 'leaderboard' || route === 'balance') return ['console-stats-ui'];
      if (route === 'sessions' || route === 'auditLogs') return ['console-sessions'];
      if (route === 'bloraAgent') return ['console-agent'];
    } else {
      if (route === 'adminStats' || route === 'adminErrorLogs' || route === 'adminAuditLogs' || route === 'adminPrompts') return ['admin-stats-ui'];
      if (route === 'adminPolicies') return ['admin-policy'];
      if (route === 'adminModelLibrary' || route === 'adminModels' || route === 'adminProviders' || route === 'adminTeams' || route === 'adminUserGroups') return ['admin-library-ui', 'admin-stats-bento'];
      if (route === 'adminPlugins') return ['admin-bootstrap'];
    }
    return [];
  }

  function showLoadError(route) {
    const message = tr('页面资源加载失败，请检查网络后重试', '页面资源加载失败，请检查网络后重试');
    if (pageName === 'console' && window.app?.showToast) window.app.showToast(message, 'error');
    else if (pageName === 'admin' && window.adminApp?.showToast) window.adminApp.showToast(message, 'error');
    const retry = document.querySelector('.cr-console-loading__retry');
    if (retry) {
      retry.setAttribute('href', 'javascript:void(0)');
      retry.onclick = (event) => { event.preventDefault(); retryRoute(route); };
      retry.hidden = false;
      retry.style.display = 'block';
    }
  }

  function hideLoadError() {
    const retry = document.querySelector('.cr-console-loading__retry');
    if (retry) retry.style.display = '';
  }

  async function retryRoute(route) {
    hideLoadError();
    try {
      await ensureRoute(route);
      if (pageName === 'console' && window.app) await window.app.navigateTo(route);
      if (pageName === 'admin' && window.adminApp) await window.adminApp.navigateTo(route);
      record('navigation:retry', { route });
    } catch (error) {
      record('navigation:error', { route, message: error?.message || String(error) });
      showLoadError(route);
    }
  }

  function patchNavigation() {
    const protoName = pageName === 'console' ? 'ConsoleApp' : 'AdminApp';
    const proto = window[protoName]?.prototype;
    if (!proto || proto.__crewrouterFrontendWrapped) return;
    const originalNavigate = proto.navigateTo;
    if (typeof originalNavigate !== 'function') return;
    proto.navigateTo = async function (page, options = {}) {
      const seq = ++navigationSeq;
      const target = targetRoute(page, options);
      const needs = routeNeedsGroups(target);
      // Always ensure the design CSS and Python helpers stay ordered: CSS loads
      // before JS execution, while the module trace loader loads independently.
      const token = seq;
      try {
        await ensureGroups(needs);
        if (token !== navigationSeq) return undefined;
        if (target === 'modelLibrary' || target === 'adminModelLibrary') {
          try { await ensureRoute(target); } catch (_) { /* optional trace module */ }
        }
      } catch (error) {
        if (token !== navigationSeq) return undefined;
        record('navigation:error', { page: target, message: error?.message || String(error) });
        showLoadError(target);
        throw error;
      }
      return originalNavigate.call(this, page, options);
    };
    proto.__crewrouterFrontendWrapped = true;
  }

  function patchTraceModule() {
    if (pageName !== 'console' && pageName !== 'admin') return;
    const moduleGroup = pageName === 'console' ? 'console-model-trace' : 'admin-model-trace';
    if (!groups[moduleGroup]) return;
    const ensureTrace = () => ensureGroup(moduleGroup).catch(() => null);
    if (window.ModelTrace) return;
    // Attach a small lazy facade only until the module has loaded. Navigation
    // to model/library screens triggers ensureRoute; direct calls also work.
    const name = 'ModelTrace';
    const facade = {
      open(...args) { ensureTrace().then(() => window.ModelTrace?.open?.(...args)); },
      view(...args) { ensureTrace().then(() => window.ModelTrace?.view?.(...args)); },
      page(...args) { ensureTrace().then(() => window.ModelTrace?.page?.(...args)); },
      sync() { ensureTrace().then(() => window.ModelTrace?.sync?.()); },
      canLeave() { return ensureTrace().then(() => window.ModelTrace?.canLeave?.() ?? true); }
    };
    window[name] = facade;
    // Remove the facade when the real module installs its API.
    const check = () => {
      if (window.ModelTrace && window.ModelTrace !== facade) return;
      setTimeout(check, 50);
    };
    ensureTrace().then(check);
  }

  function installInlineBreaker() {
    // Classic scripts execute in document order. Lazy route subresources must
    // not execute in the middle of later inline boot logic. The loader runs as
    // an inline script immediately after the core bundle, so deferred app init
    // is already prepared before DOMContentLoaded.
  }

  function boot() {
    if (booted) return bootPromise;
    booted = true;
    bootPromise = (async () => {
      record('boot', pageName);
      syncParts();
      patchTraceModule();
      patchNavigation();
      await Promise.resolve();
      try {
        if (pageName === 'console') {
          if (typeof window.__CR_FRONTEND_CREATE_APP__ === 'function' && !window.app) {
            const instance = window.__CR_FRONTEND_CREATE_APP__();
            if (instance) instance.__frontendLoader = api;
          }
        } else {
          if (typeof window.__CR_FRONTEND_CREATE_ADMIN_APP__ === 'function' && !window.adminApp) {
            const instance = window.__CR_FRONTEND_CREATE_ADMIN_APP__();
            if (instance) instance.__frontendLoader = api;
          }
        }
      } catch (error) {
        record('init:error', { message: error?.message || String(error) });
        showLoadError(pageName === 'console' ? 'modelLibrary' : 'adminStats');
        console.error('[frontend] 应用初始化失败:', error);
      }
    })();
    return bootPromise;
  }

  const api = {
    page: pageName,
    ensure: ensureRoute,
    ensureGroups,
    preloadRoutes,
    syncParts,
    events,
    boot,
    retry: retryRoute,
    showRetry: showLoadError,
    nextNavigationToken() { navigationSeq += 1; return navigationSeq; }
  };
  window.CrewRouterFrontend = Object.freeze(api);

  boot();
})();
