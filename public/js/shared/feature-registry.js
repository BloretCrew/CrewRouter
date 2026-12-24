/* CrewFeatures — 无构建前端 Feature 注册表与生命周期宿主
 *
 * Feature 契约：
 *   CrewFeatures.define(id, {
 *     manifest: {
 *       id: string,
 *       routes: string[],                  // hash 路由名，如 'prompts' / 'adminPrompts'
 *       scopes: ['personal', 'team'],      // 支持的视角
 *       scopePages?: { personal: '...', team: '...' },
 *       capabilities?: { personal?: string|null, team?: string|null },
 *       mountId?: { personal: '...', team: '...' }
 *     },
 *     create(ctx) {
 *       return { mount(el), onShow(params), onHide(), destroy() };
 *     }
 *   });
 *
 * 挂载方式（宿主 App 兼容层调用）：
 *   CrewFeatures.mountForPage(pageId, appInstance, hostEl)  ->  Promise<boolean>
 *   CrewFeatures.showForPage(pageId, appInstance, params)   ->  Promise<boolean>
 *   CrewFeatures.hideExcept(currentPageId)                  ->  void
 *
 * 同一个 feature 实例可以被两个 scope 复用定义（create(ctx)），
 * 但每个宿主 App 的每个 scope 各自持有实例，互不共享 DOM 状态。
 */
(function (global) {
  'use strict';

  const definitions = new Map();
  const instances = new Map(); // key: `${hostKey}::${id}::${scope}`

  function scopeOfHost(host) {
    if (host === 'admin' || host === 'team') return 'team';
    if (host === 'personal' || host === 'app' || host === 'console') return 'personal';
    if (host && typeof host === 'object') {
      if (host.constructor?.name === 'AdminApp') return 'team';
      if (host.constructor?.name === 'ConsoleApp') return 'personal';
      const id = host.pageId || host.containerId || '';
      if (/^admin/i.test(id)) return 'team';
    }
    return typeof document !== 'undefined' && document.body?.classList.contains('blora-admin-page') ? 'team' : 'personal';
  }

  function hostKeyOf(host) {
    if (!host) return 'default';
    if (typeof host === 'string') return host;
    return host.__crewFeatureHostKey || (host.__crewFeatureHostKey = 'h' + Math.random().toString(36).slice(2, 10));
  }

  function findDefinitionForPage(pageId, scope) {
    for (const def of definitions.values()) {
      const manifest = def.manifest || {};
      if (Array.isArray(manifest.routes) && manifest.routes.includes(pageId)) return def;
      if (manifest.scopePages && (manifest.scopePages[scope] === pageId || Object.values(manifest.scopePages).includes(pageId))) return def;
    }
    return null;
  }

  function lookupScopePage(def, pageId, scope) {
    const m = def?.manifest || {};
    if (m.scopePages && m.scopePages[scope]) return m.scopePages[scope];
    return pageId;
  }

  function createContext(def, scope, host, pageId) {
    const m = def.manifest || {};
    return {
      featureId: m.id,
      scope, // 'personal' | 'team'
      isTeam: scope === 'team',
      pageId: lookupScopePage(def, pageId, scope),
      host, // 宿主 App（迁移期兼容，feature 内不得依赖宿主私有字段）
      t: (key, params) => (typeof global.t === 'function' ? global.t(key, params) : key),
      api: global.CrewApiClient ? global.CrewApiClient.forScope(scope) : null,
      ui: global.CrewFeatureUI || null
    };
  }

  function getInstance(key, def, scope, host, pageId) {
    if (!instances.has(key)) {
      const ctx = createContext(def, scope, host, pageId);
      const instance = def.create(ctx) || {};
      instances.set(key, { instance, ctx, mountedEl: null, visible: false, destroyed: false });
    }
    return instances.get(key);
  }

  const registry = {
    define(id, def) {
      if (!id || typeof def?.create !== 'function') {
        throw new Error(`CrewFeatures.define: invalid feature "${id}"`);
      }
      const manifest = Object.assign({ id }, def.manifest || {});
      definitions.set(id, { manifest, create: def.create });
      return manifest;
    },

    get(id) {
      return definitions.get(id) || null;
    },

    list() {
      return Array.from(definitions.values()).map(d => d.manifest);
    },

    findForPage(pageId, scope) {
      const s = scope || scopeOfHost('default');
      const def = findDefinitionForPage(pageId, s);
      if (!def) return null;
      const m = def.manifest;
      if (Array.isArray(m.scopes) && !m.scopes.includes(s)) return null;
      if (m.scopePages && m.scopePages[s] && m.scopePages[s] !== pageId) {
        // 允许 scopePages 互为别名，但要求当前 scope 支持
        const matched = Object.entries(m.scopePages).find(([, v]) => v === pageId);
        if (matched && matched[0] !== s) return null;
      }
      return def;
    },

    async mountForPage(pageId, host, el, options = {}) {
      if (typeof pageId !== 'string') return false;
      const scope = options.scope || scopeOfHost(host);
      const def = registry.findForPage(pageId, scope);
      if (!def) return false;
      // 切换页面时隐藏该宿主下其它 feature 实例（显式 scope 的子容器挂载不参与宿主级隐藏）
      const keyHostId = options.hostTag || hostKeyOf(host);
      const hostPrefix = `${keyHostId}::`;
      for (const [key, rec] of instances.entries()) {
        if (key.startsWith(hostPrefix) && rec.visible && rec.ctx.featureId !== def.manifest.id) {
          rec.visible = false;
          if (typeof rec.instance.onHide === 'function') rec.instance.onHide();
        }
      }
      const target = typeof el === 'string' ? document.getElementById(el) : el;
      if (!target) return false;
      const key = `${keyHostId}::${def.manifest.id}::${scope}`;
      const rec = getInstance(key, def, scope, host, pageId);
      rec.destroyed = false;
      if (rec.mountedEl !== target || !target.dataset.crewFeatureMounted) {
        if (typeof rec.instance.mount === 'function') {
          // 同步执行 DOM 挂载部分（除非显式返回 Promise 需要等待的挂载）
          const ret = rec.instance.mount(target, rec.ctx);
          if (ret && typeof ret.then === 'function') await ret;
        }
        rec.mountedEl = target;
        target.dataset.crewFeatureMounted = def.manifest.id;
        target.dataset.crewFeatureScope = scope;
        // 让 CSS 统一覆盖新/旧 scope 类名
        target.classList.add('cr-feature-host');
      }
      const wasVisible = rec.visible;
      rec.visible = true;
      if (!wasVisible && typeof rec.instance.onShow === 'function') {
        await rec.instance.onShow({ page: pageId, scope });
      }
      return true;
    },

    async showForPage(pageId, host, params) {
      if (typeof pageId !== 'string') return false;
      const scope = scopeOfHost(host);
      const def = registry.findForPage(pageId, scope);
      if (!def) return false;
      const key = `${hostKeyOf(host)}::${def.manifest.id}::${scope}`;
      const rec = instances.get(key);
      if (rec && !rec.destroyed && rec.instance.onShow) {
        await rec.instance.onShow(params || { page: pageId, scope });
        return true;
      }
      const mountId = typeof def.manifest.mountId === 'object'
        ? def.manifest.mountId[scope] : def.manifest.mountId;
      if (mountId) return registry.mountForPage(pageId, host, mountId);
      return false;
    },

    findInstance(pageId, host, explicitScope) {
      const scope = explicitScope || scopeOfHost(host);
      const def = registry.findForPage(pageId, scope);
      if (!def) return null;
      const key = `${hostKeyOf(host)}::${def.manifest.id}::${scope}`;
      const rec = instances.get(key);
      return rec && !rec.destroyed ? rec.instance : null;
    },

    async ensureForPage(pageId, host, explicitScope) {
      let inst = registry.findInstance(pageId, host, explicitScope);
      if (inst) return inst;
      const scope = explicitScope || scopeOfHost(host);
      const def = registry.findForPage(pageId, scope);
      if (!def) return null;
      const m = def.manifest;
      const mountId = typeof m.mountId === 'object' ? m.mountId[scope] : m.mountId;
      const containerId = mountId || `${lookupScopePage(def, pageId, scope)}Page`;
      await registry.mountForPage(pageId, host, containerId, { scope });
      inst = registry.findInstance(pageId, host, explicitScope);
      return inst;
    },

    async invoke(pageId, host, method, ...args) {
      const inst = await registry.ensureForPage(pageId, host);
      if (!inst || typeof inst[method] !== 'function') return undefined;
      return inst[method](...args);
    },

    /**
     * 把 feature 实例暴露的方法桥接到宿主 App prototype。
     * 在 parts 合并到 prototype 之后调用，以覆盖旧的重复实现。
     */
    installBridge(proto, pageId, explicitScope, hostTag) {
      if (!proto) return;
      const def = registry.findForPage(pageId, explicitScope || 'personal') || registry.findForPage(pageId, explicitScope || 'team');
      if (!def) return;
      const hostRef = hostTag || (explicitScope === 'team' ? 'admin' : explicitScope === 'personal' ? 'app' : null);
      const names = new Set(def.manifest.bridge || []);
      for (const name of names) {
        const fn = function (...args) {
          const scope = explicitScope || scopeOfHost(this);
          return registry.invokeForScope(pageId, scope, hostRef || this, name, args);
        };
        fn.__crewBridge = true;
        Object.defineProperty(proto, name, { configurable: true, writable: true, value: fn });
      }
      for (const prop of def.manifest.bridgeProps || []) {
        Object.defineProperty(proto, prop, {
          configurable: true,
          set(v) {
            const scope = explicitScope || scopeOfHost(this);
            registry.setInstanceProp(pageId, scope, hostRef || this, prop, v);
          },
          get() {
            const scope = explicitScope || scopeOfHost(this);
            const inst = registry.findInstance(pageId, hostRef || this, scope);
            return inst && prop in inst ? inst[prop] : undefined;
          }
        });
      }
    },

    async ensureForPageWithScope(pageId, scope, hostRef) {
      const norm = scope === 'team' || scope === 'admin' ? 'team' : 'personal';
      const def = registry.findForPage(pageId, norm);
      if (!def) return null;
      let inst = registry.findInstance(pageId, hostRef, norm);
      if (inst) return inst;
      const m = def.manifest;
      const mountId = typeof m.mountId === 'object' ? m.mountId[norm] : m.mountId;
      const containerId = mountId || `${lookupScopePage(def, pageId, norm)}Page`;
      await registry.mountForPage(pageId, hostRef, containerId, { scope: norm });
      return registry.findInstance(pageId, hostRef, norm);
    },

    async invokeForScope(pageId, scope, hostRef, method, args = []) {
      const norm = scope === 'team' || scope === 'admin' ? 'team' : 'personal';
      const inst = await registry.ensureForPageWithScope(pageId, norm, hostRef);
      if (!inst || typeof inst[method] !== 'function') return undefined;
      return inst[method](...args);
    },

    setInstanceProp(pageId, scope, hostRef, prop, value) {
      const norm = scope === 'team' || scope === 'admin' ? 'team' : 'personal';
      const inst = registry.findInstance(pageId, hostRef, norm);
      if (!inst) return;
      try { inst[prop] = value; } catch (_) { /* ignore */ }
    },

    hideExcept(currentPageId) {
      for (const rec of instances.values()) {
        if (!rec.visible) continue;
        if (currentPageId && rec.ctx.pageId === currentPageId) continue;
        rec.visible = false;
        if (typeof rec.instance.onHide === 'function') rec.instance.onHide();
      }
    },

    destroyAll() {
      for (const [key, rec] of instances.entries()) {
        try { rec.instance.destroy?.(); } catch (_) { /* ignore */ }
        if (rec.mountedEl) delete rec.mountedEl.dataset.crewFeatureMounted;
        instances.delete(key);
      }
    }
  };

  global.CrewFeatures = registry;
  if (typeof module !== 'undefined' && module.exports) module.exports = registry;
})(typeof window !== 'undefined' ? window : globalThis);
