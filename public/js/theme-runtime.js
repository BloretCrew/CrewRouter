/* Built-in skin registry. External plugin styles remain owned by plugin-runtime.js. */
(() => {
  'use strict';
  const ROOT = document.documentElement;
  const DEFAULT_SKIN = 'liquid';
  const KEY = 'crewrouter-builtin-skin';
  const skins = new Map();
  let active = null;
  let activeScope = null;
  let started = false;
  let revision = 0;
  const pickerHosts = () => document.querySelectorAll('[data-skin-picker]');
  const read = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
  const write = id => { try { localStorage.setItem(KEY, id); } catch { /* Storage can be disabled. */ } };

  function createScope() {
    const controller = new AbortController();
    const cleanups = [];
    const frames = new Set(), timers = new Set();
    const { signal } = controller;
    const cleanup = fn => { if (signal.aborted) fn(); else cleanups.push(fn); };
    return {
      signal, cleanup,
      listen(target, type, fn, options = {}) {
        if (!target || signal.aborted) return;
        const opts = typeof options === 'boolean' ? { capture: options } : options;
        target.addEventListener(type, fn, { ...opts, signal });
      },
      observe(observer, target, options) {
        if (!signal.aborted) { observer.observe(target, options); cleanup(() => observer.disconnect()); }
        return observer;
      },
      frame(fn) {
        if (signal.aborted) return;
        const id = requestAnimationFrame(time => { frames.delete(id); if (!signal.aborted) fn(time); });
        frames.add(id);
        return id;
      },
      later(fn, delay) {
        if (signal.aborted) return;
        const id = setTimeout(() => { timers.delete(id); if (!signal.aborted) fn(); }, delay);
        timers.add(id);
        return id;
      },
      dispose() {
        if (signal.aborted) return;
        controller.abort();
        frames.forEach(id => cancelAnimationFrame(id));
        timers.forEach(id => clearTimeout(id));
        frames.clear(); timers.clear();
        for (const fn of cleanups.splice(0).reverse()) {
          try { fn(); } catch (err) { console.error(err); }
        }
      },
    };
  }

  function syncPickers() {
    for (const host of pickerHosts()) {
      // Do not clutter settings while Liquid is the only bundled skin.
      host.hidden = skins.size < 2;
      if (host.hidden) continue;
      let select = host.querySelector('select');
      if (!select) {
        const label = document.createElement('label');
        const text = document.createElement('span');
        text.dataset.skinPickerLabel = '';
        select = document.createElement('select');
        select.className = 'blora-input';
        label.append(text, select);
        host.append(label);
        select.addEventListener('change', () => { void activate(select.value); });
      }
      const label = host.querySelector('[data-skin-picker-label]');
      if (label) label.textContent = window.I18N?.t('内置主题') ?? (ROOT.lang === 'en' ? 'Built-in theme' : '内置主题');
      const options = [...skins].map(([id, def]) => new Option(window.I18N?.t(def.label) ?? (id === DEFAULT_SKIN && ROOT.lang === 'en' ? 'Liquid' : def.label), id));
      select.replaceChildren(...options);
      select.value = active || DEFAULT_SKIN;
    }
  }

  function register(id, { label, sheets, mount } = {}) {
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(id) || skins.has(id)) throw new Error(`Invalid or duplicate skin: ${id}`);
    if (!label || !Array.isArray(sheets) || !sheets.length || !sheets.every(sheet => sheet instanceof HTMLLinkElement) || typeof mount !== 'function') throw new TypeError('A skin requires a label, stylesheet links and mount function');
    sheets = [...sheets];
    for (const sheet of sheets) sheet.media = id === DEFAULT_SKIN ? 'all' : 'not all';
    skins.set(id, { label, sheets, mount });
    if (started) syncPickers();
  }

  async function activate(id, { persist = true } = {}) {
    const next = skins.get(id);
    if (!next) { syncPickers(); return false; }
    const current = ++revision;
    if (id === active) { if (persist) write(id); syncPickers(); return true; }
    const missing = next.sheets.filter(sheet => !sheet.sheet);
    if (missing.length && id !== DEFAULT_SKIN) {
      const loaded = await Promise.all(missing.map(sheet => new Promise(resolve => {
        const pending = createScope();
        const finish = value => { pending.dispose(); resolve(value); };
        pending.listen(sheet, 'load', () => finish(true), { once: true });
        pending.listen(sheet, 'error', () => finish(false), { once: true });
        pending.later(() => finish(false), 5000);
      })));
      if (current !== revision) return false;
      if (!loaded.every(Boolean)) { syncPickers(); return false; }
    }
    const previous = active;
    activeScope?.dispose();
    for (const [key, def] of skins) {
      for (const sheet of def.sheets) sheet.media = key === id ? 'all' : 'not all';
    }
    ROOT.dataset.skin = id;
    active = id;
    activeScope = createScope();
    try { next.mount(activeScope); } catch (err) {
      console.error(err);
      activeScope.dispose();
      activeScope = null;
      active = null;
      for (const sheet of next.sheets) sheet.media = 'not all';
      delete ROOT.dataset.skin;
      const fallback = previous || DEFAULT_SKIN;
      if (id !== fallback) await activate(fallback, { persist: false });
      return false;
    }
    if (persist) write(id);
    syncPickers();
    document.dispatchEvent(new CustomEvent('crewrouter:skin', { detail: { id, previous } }));
    return true;
  }

  function start() {
    if (started) return;
    started = true;
    const id = read();
    // Mount the default immediately even if a saved skin needs time to load.
    void activate(DEFAULT_SKIN, { persist: false });
    if (id !== DEFAULT_SKIN && skins.has(id)) void activate(id, { persist: false });
    window.addEventListener('storage', event => {
      if (event.key !== KEY && event.key !== null) return;
      void activate(skins.has(event.newValue) ? event.newValue : DEFAULT_SKIN, { persist: false });
    });
    document.addEventListener('i18n:ready', syncPickers);
    new MutationObserver(syncPickers).observe(ROOT, { attributes: true, attributeFilter: ['lang'] });
  }

  window.CrewRouterThemes = Object.freeze({ register, activate, start, createScope, get active() { return active; }, list: () => [...skins.keys()] });
})();
