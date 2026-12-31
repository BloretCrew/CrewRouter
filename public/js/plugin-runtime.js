/**
 * CrewRouter 插件前端运行时
 *
 * 职责：
 *  - 拉取 /api/plugins/runtime，为已启用插件注入导航项、hash 页面容器与插槽内容
 *  - 约定：插件前端脚本（frontend/console.js 或 frontend/admin.js）执行时向
 *    window.CrewPluginRegistry[pluginId] 注册渲染函数：
 *      {
 *        pages:   { [renderName]: (container, helpers) => void },
 *        slots:   { [renderName]: (container, helpers) => void },
 *      }
 *  - 内置管理后台「插件管理」页（adminPlugins），无需单独插件提供
 */
(function () {
  'use strict';

  if (!window.CrewPluginRegistry) window.CrewPluginRegistry = {};

  const state = {
    ready: false,
    area: null,            // 'console' | 'admin'
    pages: [],             // { pluginId, pageId, title, render }
    slots: [],             // { pluginId, page, position, render, entry }
    themes: [],            // [{ id, name, url, pluginId }]
    userThemeId: '',       // 用户个人选择（'' = 跟随默认）
    defaultThemeId: '',    // 站点默认主题
    isAdminUser: false,
    failedScripts: new Set(),
    permissionLabels: {},
    commands: [],
    slotCleanups: new Map(),   // pluginId -> [fn]
    pageCleanups: new Map(),
    settings: [],
  };

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  const t = (k) => (typeof window.t === 'function' ? window.t(k) : k);

  const helpers = {
    t,
    esc,
    async fetchJSON(url, options) {
      const r = await fetch(url, options);
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
      return data;
    },
    toast(message, type) {
      try {
        const el = document.createElement('div');
        el.className = 'cr-plugin-toast';
        el.textContent = String(message == null ? '' : message);
        el.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:99999;max-width:360px;padding:10px 14px;border-radius:10px;background:var(--card,#1f2937);color:var(--foreground,#fff);border:1px solid var(--border,#374151);box-shadow:0 8px 24px rgba(0,0,0,.25);font-size:13px;';
        if (typeof type === 'string' && type) el.dataset.type = type;
        document.body.appendChild(el);
        setTimeout(() => el.remove(), 3600);
      } catch (e) { console.warn('[plugins] toast 失败', e); }
    },
    confirm(message) { return Promise.resolve(window.confirm(String(message == null ? '' : message))); },
    alert(message) { window.alert(String(message == null ? '' : message)); },
    async modal(options = {}) {
      return new Promise(resolve => {
        try {
          const overlay = document.createElement('div');
          overlay.style.cssText = 'position:fixed;inset:0;z-index:99998;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:16px;';
          const box = document.createElement('div');
          box.style.cssText = 'background:var(--card,#111827);color:var(--foreground,#fff);border:1px solid var(--border,#374151);border-radius:14px;padding:18px;max-width:560px;width:100%;max-height:80vh;overflow:auto;';
          const title = document.createElement('div');
          title.style.cssText = 'font-weight:600;margin-bottom:10px;';
          title.textContent = String(options.title || '');
          const body = document.createElement('div');
          body.style.cssText = 'font-size:13px;';
          if (typeof options.html === 'string') body.innerHTML = options.html; // 插件前端自身即受信渲染上下文
          else body.textContent = String(options.message || '');
          const actions = document.createElement('div');
          actions.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:14px;';
          const close = value => { overlay.remove(); resolve(value); };
          const ok = document.createElement('button');
          ok.className = 'btn btn-primary btn-sm';
          ok.textContent = String(options.okText || t('确定'));
          ok.onclick = () => close(true);
          const cancel = document.createElement('button');
          cancel.className = 'btn btn-ghost btn-sm';
          cancel.textContent = String(options.cancelText || t('取消'));
          cancel.onclick = () => close(false);
          actions.appendChild(cancel);
          actions.appendChild(ok);
          box.appendChild(title); box.appendChild(body); box.appendChild(actions);
          overlay.appendChild(box);
          overlay.addEventListener('click', e => { if (e.target === overlay) close(false); });
          document.body.appendChild(overlay);
        } catch (e) { resolve(false); }
      });
    },
    api(pluginId, path, options) {
      const clean = String(path || '').replace(/^\/+/, '');
      return helpers.fetchJSON(`/api/plugins/${encodeURIComponent(pluginId)}/${clean}`, options);
    },
    i18n: {},
    registerCommand(def = {}) {
      if (!def || !def.id || typeof def.run !== 'function') return;
      state.commands.push({
        id: String(def.id).slice(0, 64),
        title: String(def.title || def.id).slice(0, 100),
        description: String(def.description || '').slice(0, 300),
        run: def.run,
      });
      renderCommandPalette();
    },
    registerModelPill(def = {}) {
      const pid = def.pluginId || helpers.context?.pluginId || '';
      return registerModelPillBridge(pid, def);
    },
    onCleanup(fn) {
      if (typeof fn !== 'function') return;
      const key = helpers.context?.pluginId || '_';
      const list = state.slotCleanups.get(key) || [];
      list.push(fn);
      state.slotCleanups.set(key, list);
    },
    context: {},
  };

  function activeArea() {
    if (window.__CR_UNIFIED_SHELL__ && window.CrewShell?.scope) {
      return window.CrewShell.scope === 'team' ? 'admin' : 'console';
    }
    return state.area;
  }

  function detectArea() {
    if (window.__CR_UNIFIED_SHELL__) return document.body.classList.contains('blora-admin-page') || location.pathname.startsWith('/admin') ? 'admin' : 'console';
    if (document.getElementById('statsPage')) return 'console';
    if (document.querySelector('.nav-item[data-page="adminUsers"]')) return 'admin';
    return null;
  }

  function withRestoreVersion(src) {
    const url = new URL(src, window.location.href);
    if (url.origin !== window.location.origin || !/\.(css|js)$/.test(url.pathname)) return src;
    url.searchParams.set('v', 'restore-0930-20261003');
    return url.href;
  }

  function loadScript(src) {
    if (state.failedScripts.has(src)) return Promise.resolve(false);
    if (state.loadedScripts && state.loadedScripts.has(src)) return Promise.resolve(true);
    if (!state.loadedScripts) state.loadedScripts = new Set();
    return new Promise((resolve) => {
      const el = document.createElement('script');
      el.src = withRestoreVersion(src);
      el.onload = () => { state.loadedScripts.add(src); resolve(true); };
      el.onerror = () => { state.failedScripts.add(src); resolve(false); };
      document.head.appendChild(el);
    });
  }

  /* ---------- 模型库徽章扩展（position: pill / badge） ---------- */
  const mountedModelPillSlots = new Set();
  const harvestedModelPillPlugins = new Set();

  function registerModelPillBridge(pluginId, def) {
    if (window.CrewRouterModelPills?.register) {
      return window.CrewRouterModelPills.register(pluginId, def);
    }
    if (!Array.isArray(window.__CR_MODEL_PILL_QUEUE__)) window.__CR_MODEL_PILL_QUEUE__ = [];
    const entry = { pluginId, def };
    window.__CR_MODEL_PILL_QUEUE__.push(entry);
    return () => {
      const idx = window.__CR_MODEL_PILL_QUEUE__.indexOf(entry);
      if (idx >= 0) window.__CR_MODEL_PILL_QUEUE__.splice(idx, 1);
      window.CrewRouterModelPills?.unregister?.(pluginId, def?.id);
    };
  }

  function isModelPillSlot(s) {
    return ['pill', 'badge', 'model-pill'].includes(String(s?.position || ''));
  }

  function resolveModelPillSlotTarget(s) {
    if (s.target) return s.target;
    const pageKey = normalizePageKey(s.page);
    if (['adminmodellibrary', 'adminmodelpills', 'adminmodels', 'admin'].includes(pageKey)) return 'adminModelPills';
    return 'userModelPills';
  }

  function registerPillSlotResult(pluginId, target, value) {
    if (!value || typeof value === 'function') return; // undefined：插件自行调用了 registerModelPill；函数：视为 cleanup
    const list = Array.isArray(value) ? value : [value];
    for (const item of list) {
      if (item && typeof item === 'object') {
        registerModelPillBridge(pluginId, { target, ...item });
      }
    }
  }

  async function mountModelPillSlots() {
    if (!state.ready) return;

    // 1. 脚本内直接声明：window.CrewPluginRegistry[pluginId].modelPills
    for (const [pid, entry] of Object.entries(window.CrewPluginRegistry || {})) {
      if (harvestedModelPillPlugins.has(pid) || !entry || !entry.modelPills) continue;
      harvestedModelPillPlugins.add(pid);
      const raw = entry.modelPills;
      const defs = Array.isArray(raw)
        ? raw
        : Object.entries(raw || {}).map(([id, d]) => ({ id, ...(d && typeof d === 'object' ? d : { label: String(d ?? id) }) }));
      for (const def of defs) {
        if (def && typeof def === 'object') registerModelPillBridge(pid, def);
      }
    }

    // 2. plugin.json 声明：slots: [{ page: 'modelLibrary', position: 'pill', render, entry? }]
    const slots = state.slots
      .filter(isModelPillSlot)
      .map((s, idx) => ({ s, idx }))
      .sort((a, b) => (Number(a.s.priority) || 0) - (Number(b.s.priority) || 0) || a.idx - b.idx)
      .map(x => x.s);
    for (const s of slots) {
      const slotId = `${s.pluginId}:${s.page}:${s.position}:${s.render}:${s.target || ''}`;
      if (mountedModelPillSlots.has(slotId)) continue;
      const target = resolveModelPillSlotTarget(s);
      const slotCtx = {
        pluginId: s.pluginId,
        page: s.page,
        position: s.position,
        area: activeArea(),
        isAdmin: state.isAdminUser === true,
        t,
        esc,
      };
      if (!evalSlotWhen(s.when, slotCtx)) continue;
      let regFn = window.CrewPluginRegistry[s.pluginId]?.slots?.[s.render];
      const scriptRel = s.entry || (!regFn ? s.fallbackEntry : '');
      if (scriptRel) {
        const base = s.assetsBase || `/plugins/${s.pluginId}`;
        await loadScript(`${base}/${String(scriptRel).replace(/^\/+/, '')}?v=${encodeURIComponent(s.version || '')}`);
      }
      regFn = window.CrewPluginRegistry[s.pluginId]?.slots?.[s.render];
      if (typeof regFn !== 'function') {
        console.warn('[plugins] 徽章插槽缺少渲染函数（请在 render 或指定 entry 中导出）:', slotId);
        continue;
      }
      mountedModelPillSlots.add(slotId);
      const scoped = {
        ...helpers,
        context: slotCtx,
        t,
        esc,
        registerModelPill: (def) => registerModelPillBridge(s.pluginId, { target, ...def }),
      };
      const prevContext = helpers.context;
      helpers.context = slotCtx;
      try {
        const result = regFn(document.createElement('div'), scoped);
        if (result && typeof result.then === 'function') {
          result
            .then(value => registerPillSlotResult(s.pluginId, target, value))
            .catch(e => console.warn('[plugins] 徽章插槽异步返回失败', slotId, e));
        } else {
          registerPillSlotResult(s.pluginId, target, result);
        }
      } catch (e) {
        console.warn('[plugins] 徽章插槽执行失败', slotId, e);
      } finally {
        helpers.context = prevContext;
      }
    }
  }

  function sanitizePageId(s) {
    return String(s).replace(/[^a-zA-Z0-9_-]/g, '');
  }

  function currentPage() {
    const active = document.querySelector('.page.active');
    if (!active) return null;
    return active.id.replace(/Page$/, '');
  }

  // ---------- 导航与页面容器 ----------

  function injectNav(area) {
    const navSection = document.querySelector('.sidebar-nav .nav-section');
    if (!navSection || state.pages.length === 0) return;

    for (const p of [...state.pages].reverse()) {
      if (window.__CR_UNIFIED_SHELL__ && p.area !== activeArea()) continue;
      if (document.querySelector(`.nav-item[data-page="${p.pageId}"]`)) continue;
      const item = document.createElement('div');
      item.className = 'nav-item';
      item.setAttribute('data-page', p.pageId);
      item.dataset.pluginArea = p.area || 'console';
      item.innerHTML = `<span data-fluent-icon="puzzle-piece-20-regular" data-fluent-size="20" aria-hidden="true"></span>
        <span><span>${esc(p.title)}</span></span>`;
      item.addEventListener('click', () => {
        if (area === 'admin' && (window.adminApp || (typeof adminApp !== 'undefined' && adminApp))) adminApp.navigateTo(p.pageId);
        else if (area === 'console' && window.app) app.navigateTo(p.pageId);
      });
      // 追加到第一个分区内置项之后
      navSection.appendChild(item);
    }
  }

  function injectPageContainers(area) {
    const refPage = document.getElementById('statsPage')
      || document.getElementById('adminStatsPage')
      || document.querySelector('.page');
    if (!refPage || !refPage.parentElement) return;
    const parent = refPage.parentElement;

    for (const p of state.pages) {
      if (window.__CR_UNIFIED_SHELL__ && p.area !== activeArea()) continue;
      if (document.getElementById(`${p.pageId}Page`)) continue;
      const wrap = document.createElement('div');
      wrap.className = 'page';
      wrap.id = `${p.pageId}Page`;
      wrap.dataset.crPluginPage = p.area || 'console';
      wrap.dataset.pluginArea = p.area || 'console';
      wrap.innerHTML = `<div class="content-section" data-plugin-page="${esc(p.pageId)}"></div>`;
      parent.appendChild(wrap);
    }
  }

  // ---------- 插槽 ----------

  function normalizePageKey(pageId) {
    return String(pageId || '').toLowerCase().replace(/[-_]/g, '');
  }

  function slotContainerNames(slot) {
    const names = new Set();
    const rawPage = String(slot.page || '');
    const normalized = normalizePageKey(rawPage);
    names.add(`${rawPage}:${slot.position}`);
    if (normalized && normalized !== rawPage) names.add(`${normalized}:${slot.position}`);
    return [...names];
  }

  function evalSlotWhen(when, ctx) {
    if (when === undefined || when === null || when === '') return true;
    if (typeof when === 'boolean') return when;
    if (typeof when === 'object') {
      return Object.entries(when).every(([key, expected]) => {
        if (Array.isArray(expected)) return expected.includes(ctx[key]);
        return ctx[key] === expected;
      });
    }
    const text = String(when).trim();
    // 支持常见字段匹配：isAdmin、area === 'admin'、page == 'foo'
    const simple = /^(isAdmin|area|page|pluginId)\s*(===|==|!==|!=)\s*['"]?([A-Za-z0-9_-]+)['"]?$/.exec(text);
    if (simple) {
      const actual = ctx[simple[1]];
      const expected = simple[3] === 'true' ? true : simple[3] === 'false' ? false : simple[3];
      if (simple[2] === '===' || simple[2] === '==') return actual === expected;
      return actual !== expected;
    }
    return true;
  }

  function runCleanups(map, pluginId) {
    const list = map.get(pluginId);
    if (!list) return;
    map.delete(pluginId);
    for (const fn of list) {
      try { fn(); } catch (e) { console.warn('[plugins] 清理函数异常', e); }
    }
  }

  async function renderSlotsFor(pageId) {
    if (!state.ready) return;
    const targetKey = normalizePageKey(pageId);
    const slots = state.slots
      .filter(s => !isModelPillSlot(s))
      .filter(s => s.page === pageId || normalizePageKey(s.page) === targetKey)
      .map((s, idx) => ({ s, idx }))
      .sort((a, b) => (Number(a.s.priority) || 0) - (Number(b.s.priority) || 0) || a.idx - b.idx)
      .map(x => x.s);
    if (slots.length === 0) return;
    for (const s of slots) {
      const slotCtx = {
        pluginId: s.pluginId,
        page: pageId,
        position: s.position,
        area: activeArea(),
        isAdmin: state.isAdminUser === true,
        t,
        esc,
      };
      if (!evalSlotWhen(s.when, slotCtx)) continue;
      if (s.entry && !s._entryLoaded) {
        const src = `${s.assetsBase || ''}/${String(s.entry).replace(/^\/+/, '')}`;
        await loadScript(src + '?v=' + encodeURIComponent(s.version || ''));
        s._entryLoaded = true;
      }
      const container = slotContainerNames(s).map(n => document.querySelector(`[data-cr-slot="${n}"]`)).find(Boolean);
      if (!container) continue;
      const regFn = window.CrewPluginRegistry[s.pluginId]?.slots?.[s.render];
      runCleanups(state.slotCleanups, s.pluginId);
      container.innerHTML = '';
      if (typeof regFn === 'function') {
        const scoped = { ...helpers, context: slotCtx, t: slotCtx.t, esc: slotCtx.esc };
        const previousContext = helpers.context;
        helpers.context = slotCtx;
        try { regFn(container, scoped); } catch (e) { console.warn('[plugins] 插槽渲染失败', s.page + ':' + s.position, e); }
        finally { helpers.context = previousContext; }
      }
    }
  }

  function mountSandboxedPage(container, p, pageId) {
    container.innerHTML = '';
    const context = {
      pluginId: p.pluginId,
      pageId,
      area: activeArea(),
      isAdmin: state.isAdminUser === true,
      theme: document.documentElement.dataset.theme || '',
      locale: document.documentElement.lang || '',
    };
    const iframe = document.createElement('iframe');
    iframe.className = 'cr-plugin-sandbox-frame';
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.setAttribute('title', p.title || p.pluginId);
    iframe.style.cssText = 'width:100%;min-height:480px;border:0;display:block;background:transparent;';
    const src = `${p.assetsBase || ''}/${String(p.entry || '').replace(/^\/+/, '')}?v=${encodeURIComponent(p.version || '')}`;
    iframe.src = src;
    const onMessage = async (event) => {
      if (event.source !== iframe.contentWindow || !event.data || typeof event.data !== 'object') return;
      const msg = event.data;
      if (msg.type === 'crewrouter:ready') {
        try { iframe.contentWindow.postMessage({ type: 'crewrouter:context', context }, '*'); } catch (_) {}
        return;
      }
      if (msg.type === 'crewrouter:resize') {
        const height = Math.max(120, Math.min(4000, Number(msg.height) || 0));
        iframe.style.height = height + 'px';
        return;
      }
      if (msg.type === 'crewrouter:toast') {
        helpers.toast(msg.message, msg.type);
        return;
      }
      if (msg.type === 'crewrouter:api') {
        const id = msg.id;
        const reply = (payload) => { try { iframe.contentWindow.postMessage({ type: 'crewrouter:api-result', id, ...payload }, '*'); } catch (_) {} };
        try {
          const cleanPath = String(msg.path || '').replace(/^\/+/, '');
          const method = String(msg.options?.method || 'GET').toUpperCase();
          if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) || cleanPath.includes('..')) throw new Error('不支持的插件 API 请求');
          const data = await helpers.api(p.pluginId, cleanPath, {
            method,
            headers: { 'Content-Type': 'application/json' },
            ...(msg.options?.body !== undefined ? { body: JSON.stringify(msg.options.body) } : {}),
          });
          reply({ ok: true, data });
        } catch (error) {
          reply({ ok: false, error: error.message || '请求失败' });
        }
      }
    };
    window.addEventListener('message', onMessage);
    iframe.addEventListener('load', () => {
      try { iframe.contentWindow.postMessage({ type: 'crewrouter:context', context }, '*'); } catch (_) {}
    });
    container.appendChild(iframe);
    const list = state.pageCleanups.get(p.pluginId) || [];
    list.push(() => { window.removeEventListener('message', onMessage); try { iframe.remove(); } catch (_) {} });
    state.pageCleanups.set(p.pluginId, list);
    return true;
  }

  async function renderPluginPageIfAny(pageId) {
    const p = state.pages.find(x => x.pageId === pageId);
    if (!p) return false;
    const container = document.querySelector(`[data-plugin-page="${pageId}"]`);
    if (!container) return true;
    runCleanups(state.pageCleanups, p.pluginId);
    if (p.sandbox) {
      try { return mountSandboxedPage(container, p, pageId); } catch (e) {
        console.warn('[plugins] 沙箱页面挂载失败', pageId, e);
        container.innerHTML = `<div class="page-loading-text">${esc(t('插件页面加载失败'))}: ${esc(e.message)}</div>`;
        return true;
      }
    }
    const regFn = window.CrewPluginRegistry[p.pluginId]?.pages?.[p.render];
    container.innerHTML = '';
    if (typeof regFn === 'function') {
      const pageCtx = { pluginId: p.pluginId, page: pageId, area: activeArea(), isAdmin: state.isAdminUser === true, t, esc };
      const previousContext = helpers.context;
      helpers.context = pageCtx;
      try { regFn(container, { ...helpers, context: pageCtx }); } catch (e) {
        console.warn('[plugins] 页面渲染失败', pageId, e);
        container.innerHTML = `<div class="page-loading-text">${esc(t('插件页面加载失败'))}: ${esc(e.message)}</div>`;
      } finally { helpers.context = previousContext; }
    }
    return true;
  }

  // ---------- 应用补丁 ----------

  function setPageTitle(title) {
    const el = document.getElementById('pageTitle');
    if (el) el.textContent = title;
    const m = document.getElementById('mobilePageTitle');
    if (m) m.textContent = title;
  }

  function patchApp(appObj, area) {
    if (!appObj || appObj.__pluginPatched) return;

    const isForAdmin = area === 'admin' || appObj.constructor?.name === 'AdminApp';
    if (!isForAdmin && typeof appObj._consolePageIds === 'function') {
      const origIds = appObj._consolePageIds.bind(appObj);
      appObj._consolePageIds = function () {
        const s = origIds();
        state.pages.forEach(p => s.add(p.pageId));
        return s;
      };
    }
    if (isForAdmin && typeof appObj._adminPageIds === 'function') {
      const origIds = appObj._adminPageIds.bind(appObj);
      appObj._adminPageIds = function () {
        const s = origIds();
        state.pages.forEach(p => { if (!p.area || p.area === 'admin') s.add(p.pageId); });
        return s;
      };
    }

    const origNavigate = appObj.navigateTo.bind(appObj);
    appObj.navigateTo = async function (page, options) {
      for (const pluginId of [...state.pageCleanups.keys()]) runCleanups(state.pageCleanups, pluginId);
      await origNavigate(page, options);
      try {
        const curArea = isForAdmin ? 'admin' : 'console';
        const pluginPage = state.pages.find(x => x.pageId === page && (!window.__CR_UNIFIED_SHELL__ || (x.area || 'console') === curArea));
        if (pluginPage) {
          setPageTitle(pluginPage.title);
          await renderPluginPageIfAny(page);
          return;
        }
        if (page === 'adminPlugins') {
          renderPluginsAdmin(document.getElementById('adminPluginsContent'));
          return;
        }
        // 设置页渲染主题选择器
        if (page === 'settings') renderUserThemePicker(document.getElementById('pluginThemePicker'));
        if (page === 'adminSettings') renderDefaultThemePicker(document.getElementById('pluginDefaultThemePicker'));
        if (page !== 'modelLibrary' || page.startsWith('plugin_')) await renderSlotsFor(page);
      } catch (e) { console.warn('[plugins] 导航后处理失败', e); }
    };
    appObj.__pluginPatched = true;
  }

  // ---------- 主题 ----------

  function findTheme(id) {
    return state.themes.find(t => t.id === id) || null;
  }

  // 当前挂在 <html> 上的主题 class（切换/取消时移除）
  let activeThemeClass = '';

  function applyThemeClass(themeId) {
    if (activeThemeClass) {
      document.documentElement.classList.remove(activeThemeClass);
      activeThemeClass = '';
    }
    if (themeId) {
      const cls = `theme-${String(themeId).replace(/\//g, '__').replace(/[^a-zA-Z0-9_-]/g, '-')}`;
      document.documentElement.classList.add(cls);
      activeThemeClass = cls;
    }
  }

  function applyThemeScript(theme) {
    const old = document.getElementById('crPluginThemeScript');
    if (old) old.remove();
    if (!theme || !theme.jsUrl) return;
    const script = document.createElement('script');
    script.id = 'crPluginThemeScript';
    script.src = withRestoreVersion(theme.jsUrl);
    document.head.appendChild(script);
  }

  function applyThemeStyle(themeId) {
    const el = document.getElementById('crPluginThemeStyle');
    const theme = themeId ? findTheme(themeId) : null;
    if (!theme) {
      if (el) el.remove();
      applyThemeScript(null);
      applyThemeClass('');
      return;
    }
    applyThemeClass(theme.id);
    applyThemeScript(theme);
    // 仅注入样式表，不改任何行为；重复应用先移除旧节点
    if (el && el.href === withRestoreVersion(theme.url)) return;
    if (el) el.remove();
    const link = document.createElement('link');
    link.id = 'crPluginThemeStyle';
    link.rel = 'stylesheet';
    // 防闪烁：先用 print 媒体加载（不渲染、不阻塞），加载完成后再切换为 all，
    // 避免样式表未就绪时短暂闪回默认主题
    link.media = 'print';
    link.onload = () => { link.media = 'all'; };
    link.href = withRestoreVersion(theme.url);
    document.head.appendChild(link);
  }

  async function initThemes() {
    try {
      const data = await helpers.fetchJSON('/api/plugins/user-theme');
      state.userThemeId = data.themeId || '';
      state.defaultThemeId = data.defaultThemeId || '';
      applyThemeStyle(data.effective || '');
      renderThemePickers();
    } catch { /* 未登录或后端未就绪时静默 */ }
  }

  function themeOptionsHtml(selectedId, includeFollowOption, followLabel) {
    const opts = [];
    if (includeFollowOption) {
      opts.push(`<option value="" ${!selectedId ? 'selected' : ''}>${esc(t('内置默认主题'))}</option>`);
    }
    for (const th of state.themes) {
      opts.push(`<option value="${esc(th.id)}" ${selectedId === th.id ? 'selected' : ''}>${esc(t(th.name))}</option>`);
    }
    return opts.join('');
  }

  function unavailableBadge(selectedId) {
    if (!selectedId || findTheme(selectedId)) return '';
    return `<span style="font-size:12px;color:var(--lg-red-ink);margin-left:8px;">${esc(t('该主题的插件已停用，当前显示为默认样式'))}
      <button class="btn btn-ghost btn-sm" style="padding:2px 8px;" onclick="window.CrewThemes.resetStale()">${esc(t('重置'))}</button></span>`;
  }

  function renderUserThemePicker(container) {
    if (!container) return;
    container.innerHTML = `
      <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
        <select id="pluginThemeSelect" class="select" style="min-width:220px;">${themeOptionsHtml(state.userThemeId, true)}</select>
        <span id="pluginThemeStatus" style="font-size:13px;color:var(--lg-fg-secondary);"></span>
      </div>
      <div style="margin-top:6px;">${unavailableBadge(state.userThemeId)}</div>
    `;
    const sel = container.querySelector('#pluginThemeSelect');
    sel.addEventListener('change', async () => {
      const v = sel.value;
      try {
        await helpers.fetchJSON('/api/plugins/user-theme', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ themeId: v }),
        });
        state.userThemeId = v;
        applyThemeStyle(v || state.defaultThemeId || '');
        const st = container.querySelector('#pluginThemeStatus');
        if (st) st.textContent = t('已保存并生效');
      } catch (e) {
        const st = container.querySelector('#pluginThemeStatus');
        if (st) st.textContent = e.message;
      }
    });
  }

  function renderDefaultThemePicker(container) {
    if (!container) return;
    container.innerHTML = `
      <div class="admin-default-theme-control">
        <blora-select id="pluginDefaultThemeSelect" placeholder="${esc(t('内置默认主题'))}" data-i18n-placeholder="内置默认主题">
          <blora-option value="" ${!state.defaultThemeId ? 'selected' : ''}>${esc(t('内置默认主题'))}</blora-option>
          ${state.themes.map(theme => `<blora-option value="${esc(theme.id)}" ${theme.id === state.defaultThemeId ? 'selected' : ''}>${esc(t(theme.name))}</blora-option>`).join('')}
        </blora-select>
        <span id="pluginDefaultThemeStatus" role="status"></span>
      </div>
      <p class="admin-default-theme-help">${esc(t('对未自行选择主题的用户生效；用户可在控制台「用户设置 → 界面主题」中覆盖。'))}</p>
    `;
    const sel = container.querySelector('#pluginDefaultThemeSelect');
    sel.addEventListener('change', async () => {
      const v = sel.value;
      try {
        await helpers.fetchJSON('/api/admin/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ default_theme: v }),
        });
        state.defaultThemeId = v;
        const st = container.querySelector('#pluginDefaultThemeStatus');
        if (st) st.textContent = t('已保存，刷新后对所有用户生效');
      } catch (e) {
        const st = container.querySelector('#pluginDefaultThemeStatus');
        if (st) st.textContent = e.message;
      }
    });
  }

  function renderThemePickers() {
    renderUserThemePicker(document.getElementById('pluginThemePicker'));
    renderDefaultThemePicker(document.getElementById('pluginDefaultThemePicker'));
  }

  window.CrewThemes = {
    list: () => [...state.themes],
    effective: () => state.userThemeId || state.defaultThemeId || '',
    apply: (id) => { state.userThemeId = id; applyThemeStyle(id || state.defaultThemeId || ''); },
    refreshPickers: renderThemePickers,
    resetStale(area, themeId) {
      // 清掉指向已停用插件的无效选择
      this.apply('');
      fetch('/api/plugins/user-theme', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ themeId: '' }) })
        .then(() => renderThemePickers()).catch(() => {});
    },
  };

  // ---------- 初始化 ----------

  async function fetchRuntime() {
    try {
      const r = await fetch('/api/plugins/runtime');
      if (!r.ok) return null;
      return await r.json();
    } catch { return null; }
  }

  async function waitForApp(getter, tries = 40) {
    for (let i = 0; i < tries; i++) {
      const v = getter();
      if (v) return v;
      await new Promise(r => setTimeout(r, 100));
    }
    return null;
  }

  async function init() {
    if (state.ready) return;
    const area = detectArea();
    if (!area) return;

    const runtime = await fetchRuntime();
    if (!runtime) {
      // 后端尚未具备插件接口（如待重启的旧进程）：插件页静默退出，
      // 但原生的「插件管理」静态页需要给出明确提示
      if (area === 'admin') {
        const box = document.getElementById('adminPluginsContent');
        if (box) box.innerHTML = `<p style="color:var(--lg-fg-secondary);font-size:13px;">${esc(t('插件服务未就绪：请重启 CrewRouter 使插件系统生效。'))}</p>`;
      }
      return;
    }
    const plugins = (runtime && Array.isArray(runtime.plugins)) ? runtime.plugins : [];

    state.area = area;
    state.permissionLabels = runtime.permissionLabels || {};
    for (const p of plugins) {
      for (const th of p.themes || []) {
        state.themes.push({ id: th.id, name: th.name, url: th.url, jsUrl: th.jsUrl || '', pluginId: p.id });
      }
      for (const pg of p.pages || []) {
        const pgArea = pg.area || 'console';
        if (!window.__CR_UNIFIED_SHELL__ && pgArea !== area) continue;
        const entry = pg.entry ? `${p.assetsBase}/${String(pg.entry).replace(/^\/+/, '')}` : null;
        if (entry) await loadScript(entry + '?v=' + encodeURIComponent(p.version || ''));
        state.pages.push({
          pluginId: p.id,
          area: pgArea,
          pageId: sanitizePageId(`plugin_${p.id}_${pg.id || 'main'}`),
          title: pg.title || p.name,
          render: pg.render || 'renderPage',
          sandbox: pg.sandbox === true,
          entry: pg.entry || '',
          assetsBase: p.assetsBase || '',
          version: p.version || '',
        });
      }
      const pluginDefaultEntry = (p.pages || []).find(pg => pg.entry)?.entry || '';
      for (const sl of p.slots || []) {
        const nameParts = sl.page === undefined && typeof sl.name === 'string'
          ? sl.name.split(':')
          : null;
        state.slots.push({
          pluginId: p.id,
          page: nameParts ? nameParts[0] : sl.page,
          position: nameParts ? nameParts.slice(1).join(':') : sl.position,
          render: sl.render || 'render',
          entry: sl.entry || '',
          fallbackEntry: pluginDefaultEntry,
          target: sl.target || '',
          assetsBase: p.assetsBase || '',
          version: p.version || '',
          priority: sl.priority,
          when: sl.when,
        });
      }
      for (const menu of p.menus || []) {
        const surface = menu.surface || 'console';
        if (surface !== 'both' && surface !== area && !window.__CR_UNIFIED_SHELL__) continue;
        state.pages.push({
          pluginId: p.id,
          area: surface === 'admin' ? 'admin' : 'console',
          pageId: sanitizePageId(`plugin_${p.id}_${menu.id || 'main'}`),
          title: menu.label || menu.title || p.name,
          render: menu.render || 'renderPage',
          href: menu.page || '',
        });
      }
      for (const cmd of p.commands || []) {
        state.commands.push({
          id: `${p.id}:${cmd.id}`,
          title: cmd.title || cmd.id,
          description: cmd.description || '',
          pluginId: p.id,
          run: async () => {
            try {
              await helpers.fetchJSON(`/api/plugins/${encodeURIComponent(p.id)}/${String(cmd.endpoint || cmd.id).replace(/^\/+/, '')}`, { method: 'POST' });
            } catch (e) { console.warn('[plugins] 命令执行失败', e); }
          },
        });
      }
    }

    injectNav(area);
    injectPageContainers(area);

    const appObj = area === 'console'
      ? await waitForApp(() => window.app)
      : await waitForApp(() => window.adminApp || (typeof adminApp !== 'undefined' ? adminApp : null));
    if (appObj) patchApp(appObj, area);
    if (window.__CR_UNIFIED_SHELL__) {
      const other = area === 'console'
        ? (window.adminApp || (typeof adminApp !== 'undefined' ? adminApp : null))
        : window.app;
      if (other) patchApp(other, area === 'console' ? 'admin' : 'console');
    }

    state.ready = true;

    // 主题：拉取用户/默认选择并应用（含设置页选择器首渲）
    initThemes();

    // 初始页面若是插件页/常规页，恢复一次渲染（hash 直达场景）
    const cur = currentPage();
    const hashPage = location.hash.replace(/^#/, '').split('/')[0];
    const initialPage = cur === 'adminPlugins' || (area === 'admin' && hashPage === 'adminPlugins')
      ? 'adminPlugins' : cur;
    if (initialPage) {
      if (initialPage.startsWith('plugin_')) await renderPluginPageIfAny(initialPage);
      else if (initialPage === 'adminPlugins') renderPluginsAdmin(document.getElementById('adminPluginsContent'));
      else {
        if (cur === 'settings') renderUserThemePicker(document.getElementById('pluginThemePicker'));
        if (cur === 'adminSettings') renderDefaultThemePicker(document.getElementById('pluginDefaultThemePicker'));
        await renderSlotsFor(cur);
      }
    }
    await mountModelPillSlots();
  }

  // ---------- 内置「插件管理」后台页 ----------

  const PERM_GLOSSARY = {
    'storage': t('读写私有 KV 存储'),
    'network': t('访问外部网络（受限）'),
    'gateway:modify': t('改写网关请求/输出'),
    'provider:register': t('注册供应商格式/转换/密钥模式/模型来源/价格解析/代理策略'),
    'quota:register': t('注册供应商额度查询方式'),
    'apikey:modify': t('API Key 校验、创建与计费行为'),
    'billing:modify': t('调整计费'),
    'cron:register': t('定时任务'),
    'pages:register': t('页面与插槽扩展'),
    'routes:register': t('自建 HTTP API'),
    'themes:register': t('主题扩展'),
    'stats:record': t('统计维度扩展'),
    'models:list': t('模型列表改写'),
  };
  function permLabel(p) {
    return state.permissionLabels[p] || PERM_GLOSSARY[p] || p;
  }

  let manageState = { plugins: [], expanded: {}, search: '', sort: 'id' };

  const mstyle = `
    .mstat-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:12px;margin:14px 0;}
    .mstat{background:var(--lg-inset-surface);border:0;box-shadow:var(--lg-inset-rim);border-radius:12px;padding:12px 14px;}
    .mstat .v{font-size:22px;font-weight:700;line-height:1.1;}
    .mstat .l{font-size:12px;color:var(--lg-fg-secondary);margin-top:2px;}
    .mstat.err .v{color:var(--lg-red-ink);}
    .mstat.warn .v{color:var(--lg-orange-ink);}
    .mcard{background:var(--lg-inset-surface);border:0;box-shadow:var(--lg-inset-rim);border-radius:12px;padding:16px;margin-bottom:12px;}
    .mhead{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}
    .mtitle{font-size:15px;font-weight:600;}
    .mtag{font-size:11px;color:var(--lg-fg-secondary);font-family:monospace;background:var(--lg-chip-bg);padding:1px 7px;border-radius:6px;}
    .mdesc{font-size:13px;color:var(--lg-fg-secondary);margin:6px 0 0;}
    .chip{display:inline-flex;align-items:center;gap:4px;font-size:11px;padding:2px 8px;border-radius:999px;background:var(--lg-group-bg);color:var(--lg-fg-secondary);margin-right:6px;border:1px solid transparent;}
    .chip.on{background:color-mix(in srgb,var(--lg-green-ink) 12%,transparent);color:var(--lg-green-ink);}
    .chip.off{color:var(--lg-fg-secondary);}
    .chip.warn{background:color-mix(in srgb,var(--lg-orange-ink) 12%,transparent);color:var(--lg-orange-ink);}
    .chip.perm{font-family:monospace;background:var(--lg-group-bg);cursor:help;}
    .chip.cap{background:var(--brand-blue-bg);color:var(--brand-blue);}
    .msec{font-size:12px;color:var(--lg-fg-secondary);margin:14px 0 4px;text-transform:uppercase;letter-spacing:.04em;}
    .mtable{width:100%;font-size:12px;border-collapse:collapse;}
    .mtable th{text-align:left;padding:4px 8px;border-bottom:1px solid var(--lg-divider);color:var(--lg-fg-secondary);font-weight:500;}
    .mtable td{padding:4px 8px;border-bottom:1px solid var(--lg-divider);vertical-align:top;word-break:break-all;}
    .msearch{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:10px 0 14px;}
    .mmut{display:flex;gap:6px;flex-wrap:wrap;margin-top:12px;}
  `;

  function FieldRows(field) {
    return field && Number.isInteger(field.rows) ? field.rows : 4;
  }

  function statCard(v, label, cls) {
    return `<div class="mstat ${cls || ''}"><div class="v">${esc(String(v))}</div><div class="l">${esc(label)}</div></div>`;
  }

  function permChip(p) {
    const label = permLabel(p);
    return `<span class="chip perm" title="${esc(label)}">${esc(p)}</span>`;
  }

  function pluginRow(pl) {
    const open = !!manageState.expanded[pl.id];
    const perms = (pl.permissions || []).map(permChip).join('') || '<span class="chip off">-</span>';

    const statusChips = [
      pl.enabled ? `<span class="chip on">${t('● 已启用')}</span>` : `<span class="chip off">${t('○ 已禁用')}</span>`,
      pl.onDisk ? '' : `<span class="chip warn">${t('磁盘缺失')}</span>`,
      pl.loaded ? `<span class="chip on">${t('运行中')}</span>` : '',
      pl.executionMode === 'isolated-task' ? `<span class="chip on">${t('Linux 隔离任务')}</span>` : (pl.executionMode === 'isolated-hooks' ? `<span class="chip on">${t('Linux 隔离 Hooks')}</span>` : (pl.executionMode === 'isolated-routes' ? `<span class="chip on">${t('Linux 隔离 Routes')}</span>` : (pl.mainEntry ? `<span class="chip warn">${t('受信任进程内')}</span>` : `<span class="chip off">${t('纯前端')}</span>`))),
      pl.errorCount > 0 || pl.lastError ? `<span class="chip warn">${t('错误')} ${esc(String(pl.errorCount))}</span>` : '',
      pl.storeUpdateAvailable ? `<span class="chip warn">${t('有更新 v')}${esc(String(pl.storeLatestVersion || ''))}</span>` : '',
    ].join('');

    const caps = [];
    if (pl.pages?.length) caps.push(`<span class="chip cap">${esc(String(pl.pages.length))} ${t('页面')}</span>`);
    if (pl.slots?.length) caps.push(`<span class="chip cap">${esc(String(pl.slots.length))} ${t('插槽')}</span>`);
    if (pl.routes?.length) caps.push(`<span class="chip cap">${esc(String(pl.routes.length))} API</span>`);
    if (pl.cron?.length) caps.push(`<span class="chip cap">${esc(String(pl.cron.length))} ${t('定时任务')}</span>`);
    if ((pl.permissions || []).includes('tasks:register')) caps.push(`<span class="chip cap">${t('持久化任务')}</span>`);
    if (pl.themes?.length) caps.push(`<span class="chip cap">${esc(String(pl.themes.length))} ${t('主题')}</span>`);
    const capsHtml = caps.join('') || `<span class="chip off">${t('无能力注册')}</span>`;

    const detail = open ? pluginDetail(pl, perms) : '';
    return `
      <div class="mcard">
        <div class="mhead">
          <div style="flex:1;min-width:260px;">
            <div class="mtitle">🧩 ${esc(pl.name)} <span class="mtag">v${esc(pl.version || '-')} · ${esc(pl.id)}</span></div>
            ${pl.author ? `<div style="font-size:12px;color:var(--lg-fg-secondary);margin-top:2px;">${t('作者：')}${esc(pl.author)}</div>` : ''}
            ${pl.description ? `<div class="mdesc">${esc(pl.description)}</div>` : ''}
          </div>
          <div style="display:flex;flex-direction:column;align-items:flex-end;gap:6px;">
            <div>${statusChips}</div>
            <label style="display:inline-flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;"><input type="checkbox" ${pl.enabled ? 'checked' : ''} onchange="window.__pluginRT.toggle('${esc(pl.id)}', this.checked)"> ${esc(t('启用'))}</label>
          </div>
        </div>
        <div style="margin-top:10px;">${capsHtml}</div>
        <div class="mmut">
          ${pl.storeUpdateAvailable && pl.storeSource ? `<button class="btn btn-ghost btn-sm" style="color:var(--lg-accent);" onclick="window.__pluginRT.updateFromStore('${esc(pl.id)}')">${esc(t('更新'))}</button>` : ''}
          <button class="btn btn-ghost btn-sm" onclick="window.__pluginRT.expand('${esc(pl.id)}')">${open ? esc(t('收起')) : esc(t('配置'))}</button>
          <button class="btn btn-ghost btn-sm" onclick="window.__pluginRT.reload('${esc(pl.id)}')">${esc(t('重载'))}</button>
          <button class="btn btn-ghost btn-sm" style="color:var(--lg-red-ink);" onclick="window.__pluginRT.uninstall('${esc(pl.id)}')">${esc(t('卸载'))}</button>
        </div>
        ${detail}
      </div>`;
  }

  function pluginDetail(pl, perms) {
    const routesHtml = (pl.routes || []).map(r =>
      `${esc((r.method || 'GET').toUpperCase())} <code style="font-family:monospace;">/api/plugins/${esc(pl.id)}${esc(r.path)}</code> <span style="color:var(--lg-fg-secondary);font-size:11px;">(${esc(r.auth || 'user')})</span>`
    ).join('<br>');
    const cronHtml = (pl.cron || []).map(c =>
      `<code style="font-family:monospace;">${esc(c.expr || '-')}</code> <span style="color:var(--lg-fg-secondary);font-size:11px;">→ ${esc(c.handler || '-')}</span>`
    ).join('<br>');
    const themesHtml = (pl.themes || []).map(th => esc(th.name || th.id)).join('、');
    const cfgText = esc(JSON.stringify(pl.config || {}, null, 2));
    const cfgSchema = pl.configSchema && typeof pl.configSchema === 'object' ? pl.configSchema : null;
    const configEditor = cfgSchema
      ? Object.entries(cfgSchema).map(([key, field]) => {
          const value = Object.hasOwn(pl.config || {}, key) ? pl.config[key] : field.default;
          const attrs = `data-plugin-config-field="${esc(pl.id)}" data-config-key="${esc(key)}" data-config-type="${esc(field.type)}"`;
          const label = esc(field.label || key);
          const hint = field.description ? `<small style="display:block;color:var(--lg-fg-secondary);">${esc(field.description)}</small>` : '';
          let control;
          if (field.type === 'boolean') {
            control = `<input type="checkbox" ${attrs} ${value === true ? 'checked' : ''}>`;
          } else if (field.type === 'secret') {
            const configured = pl.configSecrets?.[key] === true;
            control = `<input type="password" ${attrs} value="" autocomplete="new-password" placeholder="${esc(configured ? t('已设置，留空保持不变') : t('尚未设置'))}" style="width:100%;">`;
          } else if (field.type === 'textarea') {
            const rows = FieldRows(field);
            control = `<textarea ${attrs} rows="${rows}" style="width:100%;font-family:monospace;font-size:12px;">${esc(value === undefined || value === null ? '' : String(value))}</textarea>`;
          } else if (field.type === 'array' || field.type === 'json') {
            const rows = FieldRows(field);
            const text = value === undefined || value === null ? '' : JSON.stringify(value, null, 2);
            control = `<textarea ${attrs} rows="${rows}" style="width:100%;font-family:monospace;font-size:12px;" placeholder="${esc(field.type === 'array' ? 'JSON 数组，例如 ["a","b"]' : 'JSON 对象')}">${esc(text)}</textarea>`;
          } else if (Array.isArray(field.options)) {
            control = `<select ${attrs} style="width:100%;">${field.options.map(option => `<option value="${esc(String(option))}" ${String(value) === String(option) ? 'selected' : ''}>${esc(String(option))}</option>`).join('')}</select>`;
          } else {
            const type = field.type === 'number' || field.type === 'integer' ? 'number' : 'text';
            const step = field.type === 'integer' ? '1' : field.type === 'number' ? 'any' : null;
            control = `<input type="${type}" ${attrs} value="${esc(value === undefined || value === null ? '' : String(value))}"${step ? ` step="${step}"` : ''}${field.min !== undefined ? ` min="${field.min}"` : ''}${field.max !== undefined ? ` max="${field.max}"` : ''} ${field.required ? 'required' : ''} style="width:100%;">`;
          }
          return `<label style="display:block;margin:8px 0;font-size:12px;">${label}${field.required ? ' *' : ''}${hint}${control}</label>`;
        }).join('') || `<p style="font-size:12px;color:var(--lg-fg-secondary);">${esc(t('此插件没有可配置字段'))}</p>`
      : `<textarea data-plugin-cfg="${esc(pl.id)}" rows="5" style="width:100%;font-family:monospace;font-size:12px;background:var(--lg-surface);color:var(--lg-fg);border:1px solid var(--lg-divider);border-radius:8px;padding:8px;">${cfgText}</textarea>`;

    return `
      <div data-plugin-detail="${esc(pl.id)}" style="border-top:1px solid var(--lg-divider);margin-top:12px;padding-top:4px;">
        <div class="msec">${esc(t('权限声明'))}</div>
        <div>${perms}</div>
        ${pl.routes?.length ? `<div class="msec">${esc(t('自有 API'))}</div><div style="font-size:12px;">${routesHtml}</div>` : ''}
        ${pl.cron?.length ? `<div class="msec">${esc(t('定时任务'))}</div><div style="font-size:12px;">${cronHtml}</div>` : ''}
        ${pl.themes?.length ? `<div class="msec">${esc(t('主题'))}</div><div style="font-size:12px;">${themesHtml}</div>` : ''}
        <div class="msec">${esc(t('插件配置'))}(config)</div>
        <div>${configEditor}</div>
        <div style="margin-top:6px;display:flex;gap:8px;">
          <button class="btn btn-secondary btn-sm" onclick="window.__pluginRT.saveConfig('${esc(pl.id)}')">${esc(t('保存配置'))}</button>
          <div data-plugin-cfg-msg="${esc(pl.id)}" style="font-size:12px;align-self:center;"></div>
        </div>
        ${(pl.permissions || []).includes('tasks:register') ? `<div class="msec">${t('持久化任务状态')}</div><div data-plugin-tasks="${esc(pl.id)}"><p style="font-size:12px;color:var(--lg-fg-secondary);margin:0;">${t('展开后加载任务统计')}</p></div>` : ''}
        <div class="msec">${esc(t('插件数据'))}(plugin_data)</div>
        <div data-plugin-data="${esc(pl.id)}"><p style="font-size:12px;color:var(--lg-fg-secondary);margin:0;">${esc(t('加载中...'))}</p></div>
        ${pl.lastError ? `<div class="msec">${esc(t('最近错误'))}</div><div style="font-size:12px;color:var(--lg-red-ink);">⚠ ${esc(pl.lastError)}</div>
          <div style="margin-top:4px;"><button class="btn btn-ghost btn-sm" onclick="window.__pluginRT.resetErrors('${esc(pl.id)}')">${esc(t('清除错误并重载'))}</button></div>` : ''}
      </div>`;
  }

  async function renderPluginsAdmin(container, keepExpand) {
    if (!container) return;
    if (!keepExpand) container.innerHTML = `<div class="page-loading page-loading-compact"><div class="loading-spinner md" role="status"></div><div class="page-loading-text">${esc(t('加载中...'))}</div></div>`;
    let data;
    try {
      data = await helpers.fetchJSON('/api/admin/plugins');
    } catch (e) {
      container.innerHTML = `<p style="color:var(--lg-red-ink)">${esc(t('加载失败'))}: ${esc(e.message)}</p>`;
      return;
    }
    manageState.plugins = data.plugins || [];

    const q = manageState.search.trim().toLowerCase();
    const filtered = manageState.plugins.filter(pl =>
      !q || [pl.id, pl.name, pl.description, pl.author].some(x => String(x || '').toLowerCase().includes(q))
    );
    const sorted = [...filtered].sort((a, b) => {
      if (manageState.sort === 'name') return String(a.name).localeCompare(String(b.name));
      if (manageState.sort === 'enabled') return (b.enabled ? 1 : 0) - (a.enabled ? 1 : 0);
      return String(a.id).localeCompare(String(b.id));
    });

    const total = manageState.plugins.length;
    const stats =
      statCard(total, t('插件总数')) +
      statCard(manageState.plugins.filter(p => p.enabled).length, t('已启用'), 'ok') +
      statCard(manageState.plugins.filter(p => !p.enabled).length, t('已禁用')) +
      statCard(manageState.plugins.filter(p => !p.onDisk).length, t('磁盘缺失'), 'warn') +
      statCard(manageState.plugins.filter(p => p.errorCount > 0 || p.lastError).length, t('错误'), 'err');

    const rows = sorted.map(pluginRow).join('');
    container.innerHTML = `
      <style>${mstyle}</style>
      <div class="section-header">
        <div>
          <h2>${esc(t('插件管理'))}</h2>
          <p style="font-size:13px;color:var(--lg-fg-secondary);margin:0;">${esc(t('安装方法：将插件目录放入服务器 plugins/ 目录，重启服务后在此启用。'))}</p>
        </div>
        <div class="mmut" style="margin-top:0;"><button class="btn btn-secondary btn-sm" onclick="window.__pluginRT.refresh()">${esc(t('刷新'))}</button></div>
      </div>
      <div class="mstat-grid">${stats}</div>
      <div class="msearch">
        <input type="search" id="pluginSearchInput" class="input" style="flex:1;min-width:200px;" placeholder="${esc(t('搜索插件名称、ID、作者或描述'))}" value="${esc(manageState.search)}" oninput="window.__pluginRT.search(this.value)">
        <select id="pluginSortSelect" class="select" onchange="window.__pluginRT.sort(this.value)">
          <option value="id" ${manageState.sort === 'id' ? 'selected' : ''}>${esc(t('按名称排序'))}</option>
          <option value="name" ${manageState.sort === 'name' ? 'selected' : ''}>${esc(t('按显示名排序'))}</option>
          <option value="enabled" ${manageState.sort === 'enabled' ? 'selected' : ''}>${esc(t('按状态排序'))}</option>
        </select>
      </div>
      ${rows ? rows : `<p style="color:var(--lg-fg-secondary);font-size:14px;">${q ? esc(t('未找到匹配插件')) : esc(t('暂无插件。将插件目录放入 plugins/ 后重启服务即可在此看到。'))}</p>`}
    `;
  }

  function msg(id, text, ok) {
    const el = document.querySelector(`[data-plugin-cfg-msg="${id}"]`);
    if (el) {
      el.textContent = text;
      el.style.color = ok ? 'var(--lg-green-ink)' : 'var(--lg-red-ink)';
    }
  }

  window.__pluginRT = {
    refresh() { renderPluginsAdmin(document.getElementById('adminPluginsContent')); },
    search(v) { manageState.search = v; this.refresh(); },
    sort(v) { manageState.sort = v; this.refresh(); },
    async updateFromStore(id) {
      const pl = manageState.plugins.find(p => p.id === id);
      if (!pl || !pl.storeId || !pl.storeSource) return;
      const next = pl.storeLatestVersion || t('最新');
      if (!window.confirm(t('确定要将插件') + '「' + pl.name + '」' + t('更新到') + ' v' + next + t('吗？'))) return;
      try {
        await helpers.fetchJSON('/api/admin/plugins/install-from-store', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ plugin: pl.storeId, source: pl.storeSource }),
        });
        this.refresh();
      } catch (e) {
        window.alert(t('更新失败') + '：' + e.message);
      }
    },
    expand(id) { manageState.expanded[id] = !manageState.expanded[id]; this.refresh(); if (manageState.expanded[id]) { this.loadData(id); this.loadTasks(id); } },
    async loadTasks(id) {
      const box = document.querySelector(`[data-plugin-tasks="${id}"]`);
      if (!box) return;
      try {
        const data = await helpers.fetchJSON(`/api/admin/plugins/${encodeURIComponent(id)}/tasks`);
        const stats = data.stats || {};
        box.innerHTML = `<span class="chip cap">${t('总计:')} ${esc(String(data.total || 0))}</span> ` + (Object.keys(stats).length
          ? Object.entries(stats).map(([status, count]) => `<span class="chip cap">${esc(status)}: ${esc(String(count))}</span>`).join(' ')
          : `<span class="chip off">${t('暂无任务')}</span>`);
      } catch (error) {
        box.innerHTML = `<span style="font-size:12px;color:var(--lg-red-ink);">${esc(error.message)}</span>`;
      }
    },

    async loadData(id) {
      const box = document.querySelector(`[data-plugin-data="${id}"]`);
      if (!box) return;
      box.innerHTML = `<p style="font-size:12px;color:var(--lg-fg-secondary);margin:0;">${esc(t('加载中...'))}</p>`;
      try {
        const data = await helpers.fetchJSON(`/api/admin/plugins/${encodeURIComponent(id)}/data`);
        const rows = data.keys || [];
        if (!rows.length) {
          box.innerHTML = `<p style="font-size:12px;color:var(--lg-fg-secondary);margin:0;">${esc(t('暂无数据'))}</p>`;
          return;
        }
        box.innerHTML = `<table class="mtable">
          <tr><th>${esc(t('键'))}</th><th>${esc(t('值'))}</th><th>${esc(t('更新时间'))}</th><th></th></tr>
          ${rows.map(r => `<tr>
            <td style="font-family:monospace;">${esc(r.key)}</td>
            <td style="font-family:monospace;max-width:320px;">${esc(JSON.stringify(r.value))}</td>
            <td style="white-space:nowrap;">${esc(String(r.updatedAt || '').slice(0, 19).replace('T', ' '))}</td>
            <td><button class="btn btn-ghost btn-sm" style="font-size:11px;padding:1px 8px;" onclick="window.__pluginRT.deleteData('${esc(id)}', '${esc(r.key)}')">${esc(t('删除'))}</button></td>
          </tr>`).join('')}
        </table>`;
      } catch (e) {
        box.innerHTML = `<p style="font-size:12px;color:var(--lg-red-ink);margin:0;">${esc(e.message)}</p>`;
      }
    },
    async deleteData(id, key) {
      if (!confirm(t('确定删除该插件数据键？'))) return;
      try {
        await helpers.fetchJSON(`/api/admin/plugins/${encodeURIComponent(id)}/data/${encodeURIComponent(key)}`, { method: 'DELETE' });
        this.loadData(id);
      } catch (e) { alert(e.message); }
    },
    async toggle(id, enabled) {
      const plugin = manageState.plugins.find(item => item.id === id);
      const highRisk = plugin && plugin.executionMode !== 'isolated-task'
        && ((plugin.permissions || []).some(permission => ['gateway:modify', 'billing:modify', 'apikey:modify', 'provider:register', 'quota:register', 'network', 'tasks:register'].includes(permission)) || (plugin.onDisk && plugin.mainEntry));
      let trustInProcess = false;
      if (enabled && highRisk) {
        trustInProcess = confirm(t('该后端插件将在 CrewRouter 服务进程内执行；Node VM/权限声明不构成恶意代码隔离。请先审查源码。确认信任并启用？'));
        if (!trustInProcess) { this.refresh(); return; }
      }
      try {
        await helpers.fetchJSON(`/api/admin/plugins/${encodeURIComponent(id)}/toggle`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ trustInProcess }),
        });
        this.refresh();
      } catch (e) { alert(e.message); this.refresh(); }
    },
    async reload(id) {
      try {
        await helpers.fetchJSON(`/api/admin/plugins/${encodeURIComponent(id)}/reload`, { method: 'POST' });
        msg(id, t('已重载'), true);
      } catch (e) { msg(id, e.message, false); }
    },
    async uninstall(id) {
      if (!confirm(t('确定卸载该插件？需先禁用；插件目录和插件私有数据将被删除。'))) return;
      try {
        await helpers.fetchJSON(`/api/admin/plugins/${encodeURIComponent(id)}`, { method: 'DELETE' });
        this.refresh();
      } catch (e) { alert(e.message); }
    },
    async saveConfig(id) {
      const detail = document.querySelector(`[data-plugin-detail="${id}"]`);
      const formFields = [...document.querySelectorAll(`[data-plugin-config-field="${id}"]`)];
      const textarea = detail?.querySelector(`[data-plugin-cfg="${id}"]`);
      if (!formFields.length && !textarea) return;
      let config;
      if (formFields.length) {
        config = {};
        for (const field of formFields) {
          const key = field.dataset.configKey;
          let value;
          if (field.type === 'checkbox') value = field.checked;
          else if (field.dataset.configType === 'number' || field.dataset.configType === 'integer') value = field.value === '' ? undefined : Number(field.value);
          else if (field.tagName === 'SELECT' && field.dataset.configType === 'number') value = Number(field.value);
          else if (field.tagName === 'SELECT' && field.dataset.configType === 'integer') value = Number(field.value);
          else if (field.dataset.configType === 'array' || field.dataset.configType === 'json') {
            const raw = field.value.trim();
            if (!raw) { value = undefined; }
            else {
              try { value = JSON.parse(raw); } catch (e) { msg(id, `${t('JSON 无效:')} ${key} ${e.message}`, false); return; }
            }
          } else value = field.value;
          if (value !== undefined && field.dataset.configType === 'secret' && field.value === '') continue;
          if (value !== undefined) config[key] = value;
        }
        // Secret values omitted from this form remain unchanged on the server.
      } else {
        if (!textarea) return;
        try { config = JSON.parse(textarea.value); } catch (e) { msg(id, `${t('JSON 无效:')} ${e.message}`, false); return; }
      }
      try {
        await helpers.fetchJSON(`/api/admin/plugins/${encodeURIComponent(id)}/config`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ config }),
        });
        msg(id, t('配置已保存'), true);
      } catch (e) { msg(id, e.message, false); }
    },
    async resetErrors(id) {
      try {
        await helpers.fetchJSON(`/api/admin/plugins/${encodeURIComponent(id)}/reset-errors`, { method: 'POST' });
        await helpers.fetchJSON(`/api/admin/plugins/${encodeURIComponent(id)}/reload`, { method: 'POST' });
        this.refresh();
      } catch (e) { alert(e.message); }
    },
  };

  let paletteEl = null;
  function renderCommandPalette() {
    if (!state.commands.length) return;
    if (!paletteEl) {
      paletteEl = document.createElement('div');
      paletteEl.className = 'cr-command-palette';
      paletteEl.style.cssText = 'position:fixed;left:50%;top:18%;transform:translateX(-50%);z-index:99997;width:min(520px,92vw);background:var(--card,#111827);color:var(--foreground,#fff);border:1px solid var(--border,#374151);border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.35);display:none;overflow:hidden;';
      document.body.appendChild(paletteEl);
      document.addEventListener('keydown', e => {
        if (e.key === 'Escape' && paletteEl.style.display !== 'none') paletteEl.style.display = 'none';
        if (e.key === 'k' && (e.metaKey || e.ctrlKey) && (e.shiftKey || e.altKey)) {
          e.preventDefault();
          paletteEl.style.display = paletteEl.style.display === 'none' ? 'block' : 'none';
        }
      });
    }
    paletteEl.innerHTML = `<div style="padding:8px 12px;font-size:12px;color:var(--lg-fg-secondary);border-bottom:1px solid var(--lg-divider);">${esc(t('插件命令'))}</div>` +
      state.commands.map((cmd, index) => `<button data-cmd-index="${index}" style="display:block;width:100%;text-align:left;padding:10px 12px;background:none;border:0;color:inherit;cursor:pointer;">
        <div style="font-size:13px;font-weight:500;">${esc(cmd.title)}</div>
        ${cmd.description ? `<div style="font-size:11px;color:var(--lg-fg-secondary);">${esc(cmd.description)}</div>` : ''}
      </button>`).join('');
    paletteEl.querySelectorAll('[data-cmd-index]').forEach(btn => {
      btn.addEventListener('click', () => {
        const cmd = state.commands[Number(btn.dataset.cmdIndex)];
        paletteEl.style.display = 'none';
        try { Promise.resolve(cmd.run()).catch(e => helpers.toast(e.message, 'error')); } catch (e) { helpers.toast(e.message, 'error'); }
      });
    });
  }

  window.CrewPluginRuntime = {
    patchShellControllers() {
      if (!window.__CR_UNIFIED_SHELL__ || !state.ready) return;
      if (window.app) patchApp(window.app, 'console');
      const adm = window.adminApp || (typeof adminApp !== 'undefined' ? adminApp : null);
      if (adm) patchApp(adm, 'admin');
    },
    syncShellScope() {
      if (!window.__CR_UNIFIED_SHELL__ || !state.ready) return;
      // 移除当前作用域未匹配的旧插件 nav 项与 page 容器，再注入当前作用域的
      const cur = activeArea();
      document.querySelectorAll('.nav-item[data-page^="plugin_"]').forEach(el => {
        if ((el.dataset.pluginArea || 'console') !== cur) el.remove();
      });
      document.querySelectorAll('.page[data-cr-plugin-page]').forEach(el => {
        if ((el.dataset.pluginArea || 'console') !== cur) el.remove();
      });
      injectNav(cur);
      injectPageContainers(cur);
      // 给插件页容器打标，便于切换时清理
      for (const p of state.pages) {
        if (p.area !== cur) continue;
        const el = document.getElementById(`${p.pageId}Page`);
        if (el) el.dataset.crPluginPage = p.area;
      }
      renderSlotsFor(document.querySelector('.main-content > .page.active')?.id?.replace(/Page$/, '') || '');
      mountModelPillSlots().catch(() => {});
    },
    renderSlotsFor,
    refreshSlots: () => renderSlotsFor(currentPage()),
    toast: helpers.toast,
    confirm: helpers.confirm,
    modal: helpers.modal,
    api: helpers.api,
    registerCommand: helpers.registerCommand,
    registerModelPill: (pluginId, def) => registerModelPillBridge(pluginId, def),
    registerI18n: (dict) => { if (dict && typeof dict === 'object') Object.assign(helpers.i18n, dict); },
    permissionLabel: permLabel,
    runCleanups: (pluginId) => { runCleanups(state.slotCleanups, pluginId); runCleanups(state.pageCleanups, pluginId); },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
