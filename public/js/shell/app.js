/* CrewRouter 统一单壳主控制器（window.CrewShell）
 *
 * 核心职责：
 *   1. 管理当前激活的作用域（personal / team），惰性实例化 ConsoleApp / AdminApp，并保持缓存复用；
 *   2. 切换作用域时：关闭弹窗 → 隐藏并摘除非激活作用域的页面与弹窗子树（避免重复 ID 与同名特征冲突）→
 *      挂载目标作用域子树 → 恢复缓存 → 同步 CSS、body class、侧边栏与底部 Tab → 调用控制器导航；
 *   3. 统一 hash 路由白名单分发：跨作用域 hash 自动切换作用域；非当前作用域实例的 hashchange 监听忽略；
 *   4. 把共享 Feature（提示词、操作日志、调用记录、延迟分析）挂载到当前激活作用域。
 */
(function () {
  'use strict';
  if (window.CrewShell) return;

  const TPL = window.__CR_SHELL_TEMPLATES__;
  const Core = window.CrewShellCore;

  // 兼容别名：page 名 -> 所属作用域与真实 pageId
  const ALIASES = {
    dashboard: { scope: 'personal', page: 'modelLibrary' },
    home: { scope: 'personal', page: 'modelLibrary' },
    modelTrace: { scope: 'personal', page: 'modelLibrary' },
    docs: { scope: 'personal', page: 'modelLibrary' },
    myProviders: { scope: 'personal', page: 'myUpstream' },
    myTeamModels: { scope: 'personal', page: 'myUpstream' },
    adminDashboard: { scope: 'team', page: 'adminStats' },
    adminUserGroups: { scope: 'team', page: 'adminTeams' },
    settingsPage: { scope: 'personal', page: 'settings' },
  };

  // 不在两端 _PageIds 列表内但拥有 page 容器的合法页面（admin-library-integration 会补 admin 端白名单）
  const EXTRA_TEAM_PAGES = ['adminModelLibrary', 'adminPrompts', 'adminPlugins'];

  const Shell = {
    scope: Core.resolveInitialScope(),
    initialScope: null,
    controllers: { personal: null, team: null },
    controllerReady: { personal: null, team: null },
    caches: { personal: null, team: null },
    _switchSeq: 0,
    _switching: false,
    _suppressHashHandling: false,

    get controller() {
      return this.controllers[this.scope] || null;
    },

    get isRoutingSuppressed() {
      return this._suppressHashHandling === true;
    },

    get user() {
      return this.controller?.user || null;
    },

    initSync() {
      this.initialScope = this.scope;
      this._snapshotScopeDom(this.scope);
      // 监听 hashchange（替代/包覆控制器自身的监听）
      window.addEventListener('hashchange', (event) => this._onHashChange(event));
      // 拦截内联 onclick 中跳转另一作用域的操作，尽量在单壳内完成
      this._patchGlobalClickDelegation();
    },

    _isCurrentScopeHash() {
      return this._suppressHashHandling;
    },

    _patchGlobalClickDelegation() {
      // 捕获阶段处理「管理后台 <-> 返回用户控制台」跨作用域外链，让切换不刷新页面。
      document.addEventListener('click', (event) => {
        if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        const el = event.target instanceof Element ? event.target.closest('.nav-item, a, button') : null;
        if (!el) return;
        if (el.dataset.crCrossScope) return; // 由 navigation.js 处理
        const oc = el.getAttribute('onclick') || '';
        if (oc.includes("location.href='/admin'") || oc.includes('location.href="/admin"')) {
          event.preventDefault();
          event.stopPropagation();
          this.switchTo('team');
        } else if (oc.includes("location.href='/console'") || oc.includes('location.href="/console"')) {
          event.preventDefault();
          event.stopPropagation();
          this.switchTo('personal');
        }
      }, true);
    },

    _closeOpenDialogs() {
      try {
        document.querySelectorAll('blora-dialog[open]').forEach(dlg => {
          if (typeof dlg.close === 'function') dlg.close('scope-switch');
          else dlg.removeAttribute('open');
        });
        document.getElementById('mobileSidebarDrawer')?.close?.();
        const adm = this.controllers.team;
        if (adm?.closeLibraryManager) adm.closeLibraryManager(false);
        document.getElementById('adminLibraryManager')?.setAttribute('hidden', '');
        document.body.classList.remove('admin-library-manager-open');
        document.querySelector('.app-container')?.removeAttribute('inert');
        window.CrewPluginRuntime?.runCleanups?.('__all__');
      } catch (_) { /* ignore */ }
    },

    // 记录当前 DOM 中属于该作用域的节点引用（含 portal 到 body 后被 restoreHome 归位的节点）
    _snapshotScopeDom(scope) {
      const main = document.querySelector('.app-container > main.main-content');
      if (!main) return;
      const pageNodes = new Map();
      for (const div of [...main.querySelectorAll(':scope > .page')]) {
        if (div.id && !div.dataset.crPluginPage) pageNodes.set(div.id, div);
      }
      const prev = this.caches[scope];
      if (prev) {
        for (const [id, el] of prev.pageNodes) if (!pageNodes.has(id)) pageNodes.set(id, el);
      }
      const chromeNodes = [...main.children].filter(n => !n.classList?.contains('page'));
      const modalHost = document.getElementById('crScopeModals');
      const modalNodes = modalHost ? [...modalHost.children] : [];
      this.caches[scope] = { pageNodes, chromeNodes, modalNodes };
    },

    _teardownScopeDom(scope) {
      const cache = this.caches[scope];
      const main = document.querySelector('.app-container > main.main-content');
      if (cache) {
        for (const el of cache.pageNodes.values()) el?.remove();
        for (const el of cache.chromeNodes) el?.remove();
        for (const el of cache.modalNodes) el?.remove();
      }
      if (main) [...main.children].forEach(ch => ch.remove());
      // 兜底：若有被移入抽屉/其它容器的页面，也一并摘除
      if (main) main.querySelectorAll('.page').forEach(el => el.remove());
      document.getElementById('crScopeModals')?.replaceChildren();
    },

    _insertScopeDom(scope, fresh = false) {
      const main = document.querySelector('.app-container > main.main-content');
      const modalHost = document.getElementById('crScopeModals');
      const tpl = TPL[scope];
      let cache = fresh ? null : this.caches[scope];
      if (!cache) {
        const scratch = document.createElement('div');
        scratch.innerHTML = (tpl.mainChromeHtml || '') + '\n' + (tpl.pagesHtml || '');
        cache = { pageNodes: new Map(), chromeNodes: [], modalNodes: [] };
        for (const ch of [...scratch.children]) {
          if (ch.classList?.contains('page') && ch.id) cache.pageNodes.set(ch.id, ch);
          else cache.chromeNodes.push(ch);
        }
        const modalScratch = document.createElement('div');
        modalScratch.innerHTML = tpl.modalsHtml || '';
        cache.modalNodes = [...modalScratch.children];
        this.caches[scope] = cache;
      }
      for (const el of cache.chromeNodes) main.appendChild(el);
      for (const el of cache.pageNodes.values()) main.appendChild(el);
      for (const el of cache.modalNodes) modalHost.appendChild(el);
      return cache;
    },

    async ensureController(scope) {
      if (this.controllers[scope]) return this.controllers[scope];
      if (this.controllerReady[scope]) return this.controllerReady[scope];
      this.controllerReady[scope] = (async () => {
        this._adopting = true;
        hookPrototypeInits();
        await ensureScriptsForScope(scope);
        hookPrototypeInits();
        let inst;
        try {
          if (scope === 'personal') {
            inst = window.__CR_createConsoleApp();
            this.controllers.personal = inst;
            window.app = inst;
            if (protoStates.personal) flushBindHooks('personal', protoStates.personal);
          } else {
            inst = window.__CR_createAdminApp();
            this.controllers.team = inst;
            window.adminApp = inst;
            if (protoStates.team) flushBindHooks('team', protoStates.team);
          }
        } finally {
          this._adopting = false;
        }
        window.CrewPluginRuntime?.patchShellControllers?.();
        if (inst._crInitPromise) {
          await Promise.race([inst._crInitPromise, new Promise(r => setTimeout(r, 12000))]);
        }
        window.CrewPluginRuntime?.patchShellControllers?.();
        return inst;
      })();
      try {
        return await this.controllerReady[scope];
      } finally {
        this.controllerReady[scope] = null;
      }
    },

    async switchTo(targetScope, options = {}) {
      targetScope = targetScope === 'team' ? 'team' : 'personal';
      const seq = ++this._switchSeq;
      const prevScope = this.scope;

      if (targetScope !== prevScope) {
        this._closeOpenDialogs();
        // 让在途旧控制器的 navigateTo 不再重复写 hash
        this._suppressHashHandling = true;
        try {
          if (prevScope === 'personal' && window.app) window.app._ignoreHashChange = true;
          if (prevScope === 'team' && window.adminApp) window.adminApp._ignoreHashChange = true;
          const prevCtrl = this.controllers[prevScope];
          if (prevCtrl) {
            if (prevCtrl._statsRefreshTimer) { clearInterval(prevCtrl._statsRefreshTimer); prevCtrl._statsRefreshTimer = null; }
            prevCtrl._stopLibraryRequestModelRefresh?.();
            prevCtrl.closeLibraryStickyKeyMenu?.();
            prevCtrl._syncLibraryStickyVisibility?.(false);
          }
          this._snapshotScopeDom(prevScope);
          this._teardownScopeDom(prevScope);
          this.scope = targetScope;
          Core.applyCssScope(targetScope);
          document.body.classList.toggle('blora-admin-page', targetScope === 'team');
          document.body.dataset.crScope = targetScope;
          const tpl = TPL[targetScope];
          // 更换 topbar（避免个人通知按钮在 admin 下找不到 app 方法；事件由 nav 控制器统一绑定）
          const oldTopbar = document.querySelector('.mobile-topbar');
          if (oldTopbar && tpl?.topbarHtml) {
            const t = document.createElement('template');
            t.innerHTML = tpl.topbarHtml.trim();
            oldTopbar.replaceWith(t.content.firstElementChild);
          }
          this._insertScopeDom(targetScope);
          window.CrewShellNav?.mountForScope(targetScope);

          const ctrl = await this.ensureController(targetScope);
          if (seq !== this._switchSeq) return false;
          window.CrewPluginRuntime?.patchShellControllers?.();
          window.CrewPluginRuntime?.syncShellScope?.();
          if (ctrl && ctrl.user && ctrl.user.isAdmin === false && targetScope === 'team') {
            this._patchPluginRuntimeAdmin?.();
          }
          // 恢复侧栏折叠状态与新作用域头像
          ctrl?.checkAdminStatus?.();
          ctrl?.restoreSidebarCollapse?.();
          window.CrewRouterConsoleBoot?.updateAvatar?.(ctrl?.user);
          window.syncMobileSidebarUserInfo?.();
          window.CrewRouterEditionBadge?.load?.().catch(() => {});
          document.dispatchEvent(new CustomEvent('i18n:ready'));
          window.I18N?.applyDom?.();
          window.FluentIcons?.mount?.(document);
          const scanRoots = [
            document.querySelector('.main-content > .page.active'),
            document.querySelector('.sidebar'),
            document.getElementById('crScopeModals'),
            document.querySelector('.mobile-topbar'),
            document.querySelector('.mobile-bottom-tabbar'),
          ].filter(Boolean);
          window.CrewRouterLiquid?.scan?.(scanRoots.length ? scanRoots : document);
        } finally {
          setTimeout(() => {
            this._suppressHashHandling = false;
            if (window.app) window.app._ignoreHashChange = false;
            if (window.adminApp) window.adminApp._ignoreHashChange = false;
          }, 0);
        }
      }

      // 决定目标页面
      this._suppressHashHandling = true;
      let page = options.page || null;
      if (!page) {
        page = this._pageFromLocation(targetScope);
      }
      const pageId = this.normalizePageForScope(page, targetScope);
      if (!options.keepHash) {
        this._writeHashFor(targetScope, pageId, options);
      }
      await this.navigateInScope(targetScope, pageId, options);
      window.CrewPluginRuntime?.patchShellControllers?.();
      window.CrewPluginRuntime?.syncShellScope?.();
      if (pageId.startsWith('plugin_')) {
        // 触发插件页渲染（patchApp 包装后的 navigateTo 已处理，此处兜底刷插槽）
        window.CrewPluginRuntime?.refreshSlots?.();
      }
      setTimeout(() => { this._suppressHashHandling = false; }, 50);
      window.CrewShellNav?.syncNavigation?.();
      return true;
    },

    normalizePageForScope(page, scope) {
      let p = String(page || '').replace(/^#/, '').split('/')[0] || '';
      const alias = ALIASES[p];
      if (alias && alias.scope === scope) return alias.page;
      if (p.startsWith('plugin_')) return p;
      const valid = scope === 'team'
        ? new Set([...this._knownAdminPages(), ...EXTRA_TEAM_PAGES])
        : Core.PERSONAL_PAGES;
      if (valid.has(p)) return p;
      return scope === 'team' ? 'adminStats' : 'modelLibrary';
    },

    _knownAdminPages() {
      return ['adminStats', 'adminModelLibrary', 'adminUsers', 'adminPolicies', 'adminModels',
        'adminProviders', 'adminSettings', 'adminTeams', 'adminGateway', 'adminErrorLogs', 'adminAuditLogs',
        'adminPrompts', 'adminPlugins'];
    },

    _pageFromLocation(scope) {
      const params = new URLSearchParams(location.search);
      if (scope === 'team' && params.has('adminSettings')) return 'adminSettings';
      if (scope === 'personal' && params.has('settings')) return 'settings';
      const raw = String(location.hash || '').replace(/^#/, '').split('/')[0];
      if (scope === 'team' && Core.PERSONAL_PAGES.has(raw)) return 'adminStats';
      if (scope === 'personal' && Core.TEAM_PAGES.has(raw)) return 'modelLibrary';
      return raw || (scope === 'team' ? 'adminStats' : 'modelLibrary');
    },

    _writeHashFor(scope, page, options = {}) {
      let hash = `#${page}`;
      if (page === 'myUpstream') hash = `#myUpstream/${options.upstreamTab || 'providers'}`;
      else if (page === 'bloraAgent') hash = `#bloraAgent/${options.agentMode || 'chat'}`;
      else if (page === 'adminTeams' && options.teamId != null) hash = `#adminTeams/${options.teamId}`;
      else if (page === 'adminModelLibrary' && options.teamId != null) hash = `#adminModelLibrary/team/${options.teamId}`;
      this._ignoreNextHashUntil = Date.now() + 120;
      if (location.hash !== hash || options.replaceHash) {
        history.replaceState(null, '', `${location.pathname}${location.search}${hash}`);
      }
    },

    async navigateInScope(scope, page, options = {}) {
      const ctrl = await this.ensureController(scope);
      if (scope !== this.scope) return;
      // 若 hash 指向目标页面，直接触发控制器的 navigateTo
      const opts = { ...(options || {}), skipHash: true };
      // 控制器 navigateTo 内部写 hash 的兼容逻辑：
      if (scope === 'team') {
        // admin-library-integration 的 navigateTo 接受 options.replaceHash
        opts.replaceHash = options.replaceHash === true;
      }
      this._suppressHashHandling = true;
      this._ignoreNextHashUntil = Date.now() + 200;
      try {
        if (page === 'myUpstream' && (options.upstreamTab === 'models' || options.upstreamTab === 'providers')) {
          opts.upstreamTab = options.upstreamTab;
        }
        if (page === 'bloraAgent') opts.agentMode = options.agentMode || 'chat';
        await ctrl.navigateTo(page, opts);
      } finally {
        setTimeout(() => { this._suppressHashHandling = false; }, 0);
      }
      // 通知共享 feature / 页面状态同步
      window.dispatchEvent(new Event('crewrouter:page'));
      window.CrewShellNav?.syncNavigation?.();
    },

    async _onHashChange() {
      if (this._switching || this._suppressHashHandling) return;
      if (this._ignoreNextHashUntil && Date.now() < this._ignoreNextHashUntil) return;
      const raw = String(location.hash || '').replace(/^#/, '').split('/')[0];
      if (!raw) return;
      const alias = ALIASES[raw];
      const targetScope = alias ? alias.scope : (Core.TEAM_PAGES.has(raw) ? 'team' : (Core.PERSONAL_PAGES.has(raw) ? 'personal' : this.scope));
      const page = this.normalizePageForScope(raw, targetScope);
      const extra = this._hashExtra(raw);
      if (targetScope !== this.scope) {
        await this.switchTo(targetScope, { page, ...extra });
      } else {
        // 旧/别名 hash（#docs、#home 等）归一化为当前作用域的规范 hash，避免地址栏停留在失效路由
        if (page !== raw) this._writeHashFor(this.scope, page, extra);
        await this.navigateInScope(this.scope, page, extra);
      }
    },

    _hashExtra(raw) {
      const parts = String(location.hash || '').replace(/^#/, '').split('/');
      if (raw === 'myUpstream' && (parts[1] === 'models' || parts[1] === 'providers')) return { upstreamTab: parts[1] };
      if (raw === 'bloraAgent' && parts[1]) return { agentMode: parts[1] };
      if (raw === 'adminTeams' && parts[1] && /^\d+$/.test(parts[1])) return { teamId: Number(parts[1]) };
      if (raw === 'adminModelLibrary' && parts[1] === 'team' && parts[2] && /^\d+$/.test(parts[2])) return { teamId: Number(parts[2]) };
      return {};
    },

    async bootInitial() {
      const scope = this.scope;
      this.initSync();
      window.CrewShellNav?.initGlobalListenersOnce?.();
      window.CrewShellNav?.mountForScope(scope);
      const ctrl = await this.ensureController(scope);
      // 构造器 init() 已完成初始 navigateTo；若 hash 在构造完成后被外部变更则补齐
      const initialRaw = String(location.hash || '').replace(/^#/, '').split('/')[0];
      if (initialRaw && Core.TEAM_PAGES.has(initialRaw) !== (scope === 'team')) {
        await this.switchTo(Core.TEAM_PAGES.has(initialRaw) ? 'team' : 'personal');
      } else if (ctrl) {
        // 确保导航同步
        window.CrewShellNav?.syncNavigation?.();
      }
      window.CrewRouterConsoleBoot?.ready?.();
      this._patchPluginRuntimeForShell();
      return ctrl;
    },

    _patchPluginRuntimeForShell() {
      // 插件运行时以初始 area 初始化一次；在此将跨作用域页面的调用委托给对应控制器
      const runtime = window.CrewPluginRuntime;
      if (!runtime || runtime.__crShellPatched) return;
      runtime.__crShellPatched = true;
    },
  };

  const loadedScripts = window.__CR_LOADED_SCRIPTS__ || (window.__CR_LOADED_SCRIPTS__ = new Set());
  const scriptPromises = new Map();
  const pagePromises = new Map();
  const protoStates = { personal: null, team: null };
  const BUNDLES = window.__CR_SHELL_BUNDLES__ || null;

  function resolveScriptUrl(src) {
    const base = String(src).split('?')[0];
    if (base.startsWith('/vendor/')) return String(src);
    return `${base}?v=${window.__CR_SHELL_V__ || 'dev'}`;
  }

  function loadOneScript(src) {
    const pathname = String(src).split('?')[0];
    if (loadedScripts.has(pathname)) return Promise.resolve();
    if (scriptPromises.has(pathname)) return scriptPromises.get(pathname);
    const p = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = resolveScriptUrl(pathname);
      el.async = false; // 保持插入顺序执行，同时并行下载
      el.onload = () => { loadedScripts.add(pathname); scriptPromises.set(pathname, Promise.resolve()); resolve(); };
      el.onerror = () => { scriptPromises.delete(pathname); el.remove(); reject(new Error('Failed to load script: ' + pathname)); };
      document.head.appendChild(el);
    });
    scriptPromises.set(pathname, p);
    return p;
  }

  function loadScriptList(list) {
    const urls = [...new Set((list || []).map(u => String(u).split('?')[0]))];
    return Promise.all(urls.map(loadOneScript));
  }

  function getScopeParts(scope) {
    return scope === 'team' ? (window.__CR_ADMIN_PARTS || {}) : (window.__CR_CONSOLE_PARTS || {});
  }

  function getScopeProto(scope) {
    const Cls = scope === 'team'
      ? (typeof AdminApp !== 'undefined' ? AdminApp : null)
      : (typeof ConsoleApp !== 'undefined' ? ConsoleApp : null);
    return Cls?.prototype || null;
  }

  function bridgedMethodNames() {
    const out = new Set(['init', 'navigateTo', 'loadPage']);
    if (window.CrewFeatures?.list) {
      for (const m of window.CrewFeatures.list()) for (const b of (m.bridge || [])) out.add(b);
    }
    return out;
  }

  function installBridges(proto, scope) {
    if (!window.CrewFeatures || !proto) return;
    if (scope === 'team') {
      CrewFeatures.installBridge(proto, 'adminPrompts', 'team', 'admin');
      CrewFeatures.installBridge(proto, 'adminAuditLogs', 'team', 'admin');
      CrewFeatures.installBridge(proto, 'statsTabLogs', 'team', 'admin');
      CrewFeatures.installBridge(proto, 'statsTabLatency', 'team', 'admin');
    } else {
      CrewFeatures.installBridge(proto, 'prompts', 'personal', 'app');
      CrewFeatures.installBridge(proto, 'auditLogs', 'personal', 'app');
      CrewFeatures.installBridge(proto, 'statsTabLogs', 'personal', 'app');
      CrewFeatures.installBridge(proto, 'statsTabLatency', 'personal', 'app');
    }
  }

  function installLazyStubs(scope, state) {
    const lazyMethods = BUNDLES?.lazyMethods?.[scope];
    const files = BUNDLES?.lazyFiles || [];
    if (!lazyMethods || !state?.proto) return;
    for (const [name, indices] of Object.entries(lazyMethods)) {
      if (typeof state.proto[name] === 'function' && !state.proto[name].__crLazyStub) continue;
      const existing = state.stubs[name];
      if (existing && state.proto[name] === existing) continue;
      const urls = indices.map(i => files[i]).filter(Boolean);
      const stub = async function (...args) {
        await loadScriptList(urls);
        mergeScopeParts(scope);
        const real = this[name];
        if (typeof real === 'function' && !real.__crLazyStub) return real.apply(this, args);
        throw new Error(`[CrewShell] Lazy method unavailable after loading bundle: ${name}`);
      };
      stub.__crLazyStub = true;
      state.stubs[name] = stub;
      state.proto[name] = stub;
    }
  }

  function flushBindHooks(scope) {
    const hooks = BUNDLES?.bindHooks?.[scope] || [];
    if (!hooks.length) return;
    const inst = Shell.controllers[scope] || (scope === 'team' ? window.adminApp : window.app);
    if (!inst) return;
    for (const m of hooks) {
      if (typeof inst[m] === 'function' && !inst[m].__crLazyStub) {
        try { inst[m](); } catch (err) { console.warn('[CrewShell] bind hook failed:', m, err); }
      }
    }
  }

  function mergeScopeParts(scope) {
    const state = protoStates[scope];
    const proto = state?.proto || getScopeProto(scope);
    if (!proto) return;
    if (!state) {
      prepareScopePrototype(scope);
      return;
    }
    const parts = getScopeParts(scope);
    const skip = bridgedMethodNames();
    for (const [k, v] of Object.entries(parts)) {
      if (skip.has(k)) continue;
      const current = proto[k];
      // 只覆盖初始 parts 原样写入的方法或懒方法桩，保留外部（如 admin-library-integration）的包装器
      if (current === undefined || current === state.lastSeen[k] || current === state.stubs[k] || current?.__crLazyStub) {
        proto[k] = v;
        state.lastSeen[k] = v;
      }
    }
    installBridges(proto, scope);
    for (const k of Object.keys(protoStates[scope].lastSeen)) {
      if (!skip.has(k) && !state.stubs[k]) {
        // 仅同步未受外部包装影响的记录
        if (proto[k] === parts[k]) state.lastSeen[k] = parts[k];
      }
    }
    installLazyStubs(scope, state);
    flushBindHooks(scope, state);
  }

  const PAGE_ALIASES_FOR_BUNDLE = {
    personal: {
      home: 'modelLibrary', dashboard: 'modelLibrary', modelTrace: 'modelLibrary', docs: 'modelLibrary',
      myProviders: 'myUpstream', myTeamModels: 'myUpstream', settingsPage: 'settings',
    },
    team: { adminDashboard: 'adminStats', adminUserGroups: 'adminTeams' },
  };

  function resolveBundlePage(scope, page) {
    const p = String(page || '').replace(/^#/, '').split('/')[0];
    if (!p) return '';
    return PAGE_ALIASES_FOR_BUNDLE[scope]?.[p] || p;
  }

  function ensurePageBundle(scope, page) {
    const target = resolveBundlePage(scope, page);
    const list = BUNDLES?.pages?.[scope]?.[target];
    if (!target || !list || !list.length) return Promise.resolve();
    const key = `${scope}:${target}`;
    if (pagePromises.has(key)) return pagePromises.get(key);
    const p = loadScriptList(list)
      .then(() => { mergeScopeParts(scope); })
      .catch(err => { pagePromises.delete(key); console.error(`[CrewShell] Failed to load page bundle ${target}:`, err); });
    pagePromises.set(key, p);
    return p;
  }

  Shell.ensurePageAssets = (scope, page) => ensurePageBundle(scope === 'team' ? 'team' : 'personal', page);

  function prepareScopePrototype(scope) {
    const proto = getScopeProto(scope);
    if (!proto) return;
    if (protoStates[scope]) { mergeScopeParts(scope); return; }
    const state = { proto, lastSeen: Object.create(null), stubs: Object.create(null), ranBindHooks: new Set() };
    for (const k of Object.keys(getScopeParts(scope))) state.lastSeen[k] = getScopeParts(scope)[k];
    protoStates[scope] = state;

    if (typeof proto.navigateTo === 'function' && !proto.navigateTo.__crLazyNav) {
      const origNavigate = proto.navigateTo;
      const wrappedNavigate = async function (page, options) {
        await ensurePageBundle(scope, resolveBundlePage(scope, page));
        const result = await origNavigate.call(this, page, options);
        flushBindHooks(scope);
        return result;
      };
      wrappedNavigate.__crLazyNav = true;
      proto.navigateTo = wrappedNavigate;
    }
    if (typeof proto.loadPage === 'function' && !proto.loadPage.__crLazyNav) {
      const origLoadPage = proto.loadPage;
      const wrappedLoadPage = async function (page, options) {
        await ensurePageBundle(scope, resolveBundlePage(scope, page));
        const result = await origLoadPage.call(this, page, options);
        flushBindHooks(scope);
        return result;
      };
      wrappedLoadPage.__crLazyNav = true;
      proto.loadPage = wrappedLoadPage;
    }
    installLazyStubs(scope, state);
  }

  async function ensureScriptsForScope(scope) {
    const list = BUNDLES?.core?.[scope] || (scope === 'team' ? TPL.teamScripts : TPL.personalScripts);
    // 只加载当前作用域的核心包；其余领域方法在导航或首次调用时按需加载。
    // async=false 的动态脚本可并行下载、按插入顺序执行。
    await loadScriptList(list);
    prepareScopePrototype(scope);
  }

  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  // 包装首次实例化的 init()，把 Promise 挂到实例上便于精确等待
  function hookPrototypeInits() {
    const classes = [typeof ConsoleApp !== 'undefined' ? ConsoleApp : null, typeof AdminApp !== 'undefined' ? AdminApp : null];
    for (const Cls of classes) {
      if (!Cls || !Cls.prototype || Cls.prototype.init?.__crInitHooked) continue;
      const origInit = Cls.prototype.init;
      if (typeof origInit !== 'function') continue;
      const wrapped = function (...args) {
        if (!this._crInitPromise) {
          this._crInitPromise = Promise.resolve(origInit.apply(this, args)).catch(err => {
            console.error('[CrewShell] controller init error:', err);
          });
        }
        return this._crInitPromise;
      };
      wrapped.__crInitHooked = true;
      Cls.prototype.init = wrapped;
    }
  }

  window.CrewShell = Shell;
})();
