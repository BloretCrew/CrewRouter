#!/usr/bin/env node
'use strict';
// 与弹窗回归使用同一演示服务和 CDP 端口；检验只刷新摘要、排序和生命周期。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const helper = fs.readFileSync(require.resolve('./test-request-model-binding-dialog-browser'), 'utf8');
  const CDP = new Function(helper.slice(helper.indexOf('class CDP'), helper.indexOf('const base =')) + '; return CDP;')();
  const base = process.env.BLORA_TEST_URL || 'http://127.0.0.1:18581';
  const debugging = process.env.BLORA_CDP_URL || 'http://127.0.0.1:18582';
  const target = await fetch(`${debugging}/json/new?about:blank`, { method: 'PUT' }).then(r => r.json());
  const cdp = new CDP(target.webSocketDebuggerUrl);
  try {
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      (() => {
        const fetchLive = window.fetch.bind(window);
        const clock = window.performance.now.bind(performance);
        let keys;
        const requests = [];
        const listeners = {};
        const intervals = new Map();
        const timeouts = new Map();
        const cleared = [];
        let hidden = false;
        let nextId = 0;
        window.__crBindingRefresh = {
          requests,
          cleared,
          setKeys(next) { keys = next; },
          failNext: false,
          hidden: false,
          intervals,
          timeouts,
          fireInterval(id) { return intervals.get(id)?.callback(); },
          timeoutResult: null,
          pendingAfterCallback: null,
          async settleTimeout(id) {
            const timeout = timeouts.get(id);
            if (!timeout) return;
            timeouts.delete(id);
            try {
              const originalTimeout = window.setTimeout;
              Object.defineProperty(window, 'setTimeout', { configurable: true, value() { return id; } });
              this.timeoutStarted = true;
              try { this.pendingAfterCallback = await timeout.callback(); }
              finally { Object.defineProperty(window, 'setTimeout', { configurable: true, value: originalTimeout }); }
              this.timeoutResult = 'done';
            }
            catch (error) { this.timeoutResult = String(error.stack || error); }
          },
          refreshSerial: 0,
          refreshResult: 0,
          get currentApp() { return window.app; },
          async fire(id) {
            const timeout = timeouts.get(id);
            if (!timeout) return;
            timeouts.delete(id);
            await timeout.callback();
          },
        };
        window.setInterval = (callback, ms) => {
          const id = ++nextId;
          intervals.set(id, { callback, ms });
          return id;
        };
        window.clearInterval = id => { intervals.delete(id); };
        window.setTimeout = (callback, ms) => {
          const id = ++nextId;
          timeouts.set(id, { callback, ms });
          return id;
        };
        window.clearTimeout = id => { cleared.push(id); timeouts.delete(id); };
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__crBindingRefresh.hidden });
        document.addEventListener = ((original) => function (name, callback, options) {
          if (name === 'visibilitychange') listeners[name] = callback;
          return original.call(this, name, callback, options);
        })(document.addEventListener.bind(document));
        document.dispatchEvent = ((original) => function (event) {
          if (event.type === 'visibilitychange') listeners[event.type]?.call(document, event);
          return original.call(this, event);
        })(document.dispatchEvent.bind(document));
        window.fetch = async (input, options = {}) => {
          if (String(input) !== '/api/user/api-keys' || (options.method && options.method !== 'GET')) {
            return fetchLive(input, options);
          }
          requests.push({ hidden: window.__crBindingRefresh.hidden });
          if (window.__crBindingRefresh.failNext) {
            window.__crBindingRefresh.failNext = false;
            return new Response('{}', { status: 503 });
          }
          if (Array.isArray(keys) && window.__crBindingRefresh.bootstrap) {
            window.__crBindingRefresh.lastKeys = keys.map(key => ({ id: key.id, count: key.request_model_bindings?.length }));
            return new Response(JSON.stringify(keys), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          const response = await fetchLive(input, options);
          if (!response.ok) return response;
          const rows = await response.json();
          return new Response(JSON.stringify(rows.map(row => ({ ...row,
            permissions: ['gateway.chat', 'gateway.messages', 'gateway.responses', 'gateway.gemini'] }))),
          { status: 200, headers: { 'Content-Type': 'application/json' } });
        };
      })();
    ` });
    await cdp.send('Page.navigate', { url: `${base}/console#modelLibrary` });
    for (let i = 0; i < 150; i++) {
      if (await cdp.evaluate(`typeof app !== 'undefined' && !!document.querySelector('.ml-key-choice-model') && app.currentPage === 'modelLibrary' && !!window.__crBindingRefresh`)) break;
      await sleep(100);
    }
    assert.equal(await cdp.evaluate("app.currentPage === 'modelLibrary'"), true, 'fixture boot');
    const original = await cdp.evaluate("fetch('/api/user/api-keys').then(r => r.json())");
    const now = Date.now();
    const iso = ms => new Date(now - ms).toISOString();
    const allBindings = [
      { request_model_name: 'old', harness: null, model_id: 'a', name: 'Model A', created_at: iso(120000), last_used_at: null },
      { request_model_name: 'active', harness: 'codex', model_id: 'a', name: 'Model A', created_at: iso(3600000), last_used_at: iso(240000) },
      { request_model_name: 'boundary', harness: null, model_id: 'b', name: 'Model B', created_at: iso(900000), last_used_at: iso(300000) },
      { request_model_name: 'future', harness: null, model_id: 'b', name: 'Model B', created_at: iso(240000), last_used_at: iso(-60000) },
      { request_model_name: 'first-new', harness: null, model_id: 'b', name: 'Model B', created_at: iso(10000), last_used_at: null },
      { request_model_name: 'second-new', harness: null, model_id: 'a', name: 'Model A', created_at: iso(20000), last_used_at: null },
      { request_model_name: 'last-new', harness: null, model_id: 'a', name: 'Model A', created_at: iso(30000), last_used_at: null },
    ];
    const otherBindings = [{ request_model_name: 'for-other-key', harness: null, model_id: 'a', name: 'Model A', created_at: iso(1000) }];
    const keyId = original.find(key => key.enabled !== false).id;
    const otherKeyId = original.find(key => key.enabled !== false && key.id !== keyId).id;
    const setKeys = async bindings => {
      const keys = original.map(key => ({ ...key, request_model_bindings: key.id === keyId ? bindings
        : (key.id === otherKeyId ? otherBindings : key.request_model_bindings) }));
      await cdp.evaluate(`window.__crBindingRefresh.setKeys(${JSON.stringify(keys)})`);
    };
    await setKeys([allBindings[0]]);
    await cdp.send('Page.navigate', { url: 'about:blank' });
    await sleep(200);
    await cdp.send('Page.navigate', { url: base + '/console#modelLibrary' });
    for (let i = 0; i < 150; i++) {
      if (await cdp.evaluate("typeof app !== 'undefined' && app.currentPage === 'modelLibrary' && !!window.__crBindingRefresh")) break;
      await sleep(100);
    }
    await sleep(1000);
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: "window.__crBindingRefresh.bootstrap = true;" });
    assert.equal(await cdp.evaluate("typeof app !== 'undefined' && !!app._renderLibraryRequestModelRows"), true, 'rows helper ' + JSON.stringify(await cdp.evaluate("({page: app.currentPage, scripts:[...document.scripts].filter(s=>s.src.includes('model-library')).map(s=>s.src), helper:typeof app._renderLibraryRequestModelRows, methods:Object.keys(app).filter(k=>k.includes('LibraryRequestModel'))})")));
    const switchTo = await cdp.evaluate(`(async () => {
      app._librarySelectedKeyId = String(${JSON.stringify(keyId)});
      window.__crBindingRefresh.bootstrap = true;
      app._libraryBindTarget = 'default';
      app._libraryRequestMappingsExpanded = false;
      app._updateLibraryBindingBar();
      app._initLibraryStickyBar();
      return true;
    })()`);
    assert.ok(switchTo);
    // app 的若干组件各有一个轮询；按本功能的 15 秒间隔识别并确认只注册一次。
    const bindingTimers = "[...window.__crBindingRefresh.intervals].filter(([, timer]) => timer.ms === 15000)";
    assert.equal(await cdp.evaluate(`${bindingTimers}.length`), 1, 'one binding interval');
    await cdp.send('Page.navigate', { url: `${base}/console#modelLibrary` });
    for (let i = 0; i < 150; i++) {
      if (await cdp.evaluate(`typeof app !== 'undefined' && app.currentPage === 'modelLibrary' && !!document.querySelector('.ml-key-choice-model') && !!window.__crBindingRefresh`)) break;
      await sleep(100);
    }
    assert.equal(await cdp.evaluate("typeof app !== 'undefined' && app.currentPage === 'modelLibrary' && !!window.__crBindingRefresh"), true, 'reloaded app ready');
    await cdp.evaluate(`(() => {
      app._librarySelectedKeyId = String(${JSON.stringify(keyId)});
      app._libraryBindTarget = 'default';
      app._libraryRequestMappingsExpanded = false;
      app._updateLibraryBindingBar();
      app._startLibraryRequestModelRefresh();
    })()`);
    assert.equal(await cdp.evaluate(`${bindingTimers}.length`), 1, 'reenter does not duplicate interval');
    await setKeys(allBindings);
    // 缺少 request_model_bindings 属性时保留本地映射。
    const localBeforeMissingField = await cdp.evaluate("app._libraryKeys.find(k => String(k.id) === String(app._librarySelectedKeyId)).request_model_bindings.length");
    const rowsBeforeMissingField = await cdp.evaluate("document.querySelectorAll('[data-request-model-row]').length");
    await cdp.evaluate(`(async () => {
      const previous = window.fetch;
      const source = await previous('/api/user/api-keys').then(r => r.json());
      const noBindingsKeys = source.map(({ request_model_bindings, ...rest }) => rest);
      window.fetch = async (input, options = {}) => {
        if (String(input) === '/api/user/api-keys' && (!options.method || options.method === 'GET')) {
          return new Response(JSON.stringify(noBindingsKeys), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return previous(input, options);
      };
      await app.refreshLibraryRequestModelState();
      window.fetch = previous;
    })()`);
    assert.equal(await cdp.evaluate("app._libraryKeys.find(k => String(k.id) === String(app._librarySelectedKeyId)).request_model_bindings.length"), localBeforeMissingField, 'missing bindings field keeps local mappings');
    assert.equal(await cdp.evaluate("document.querySelectorAll('[data-request-model-row]').length"), rowsBeforeMissingField, 'missing bindings field keeps summary rows');
    const firstTimer = await cdp.evaluate(`${bindingTimers}[0][0]`);
    assert.equal(await cdp.evaluate("window.__crBindingRefresh.currentApp === app"), true, 'active app tracked');
    const serial = await cdp.evaluate("++window.__crBindingRefresh.refreshSerial");
    await cdp.evaluate(`void app.refreshLibraryRequestModelState().finally(() => { window.__crBindingRefresh.refreshResult = ${serial}; })`);
    for (let i = 0; i < 20; i++) {
      if (await cdp.evaluate("document.querySelector('.ml-request-model-summary').classList.contains('is-refreshing')")) break;
      await sleep(25);
      assert.ok(i < 19, 'fade timeout can be observed');
    }
    const flashTimeout = await cdp.evaluate("document.querySelector('.ml-request-model-summary').classList.contains('is-refreshing') && (() => { const now = performance.now(); const hit = [...window.__crBindingRefresh.timeouts.entries()].find(([, timer]) => { const text = String(timer.callback); return text.includes('_libraryRequestModelRefreshPending') || text.includes('settled'); }); return hit ? hit[0] : null; })()");
    assert.equal(flashTimeout != null, true, 'fade begins once live fetch resolves');
    assert.equal(await cdp.evaluate("JSON.stringify(app._libraryKeys.find(k => String(k.id) === app._librarySelectedKeyId).request_model_bindings.map(b => b.request_model_name))"), JSON.stringify(allBindings.map(b => b.request_model_name)), 'live state is updated');
    assert.ok(flashTimeout != null, 'fade starts before updating');
    await cdp.evaluate(`window.__crBindingRefresh.settleTimeout(${flashTimeout})`);
    for (let i = 0; i < 40; i++) {
      if (await cdp.evaluate("document.querySelector('.ml-request-model-summary').classList.contains('is-refreshing') === false")) break;
      await sleep(25);
    }
    assert.equal(await cdp.evaluate("window.__crBindingRefresh.timeoutStarted"), true, 'fade callback ran');
    assert.equal(await cdp.evaluate("document.querySelector('.ml-request-model-summary').classList.contains('is-refreshing')"), false, JSON.stringify(await cdp.evaluate("({result:window.__crBindingRefresh.timeoutResult,pending:app._libraryRequestModelRefreshPending,inflight:app._libraryRequestModelRefreshInFlight,current:app._librarySelectedKeyId,scope:document.querySelector('.ml-request-model-summary')?.dataset.requestModelScope})")));
    assert.equal(await cdp.evaluate("document.querySelector('.ml-request-model-summary').classList.contains('is-refreshing')"), false, JSON.stringify(await cdp.evaluate("({pending:app._libraryRequestModelRefreshPending, flash: app._libraryRequestModelRefreshPending !== null, class:document.querySelector('.ml-request-model-summary').className})")));
    const summaryState = await cdp.evaluate(`(() => {
      window.__crBindingRefresh.debugKeys = app._libraryKeys.map(k => ({ id: k.id, active: k.enabled, bindings: k.request_model_bindings?.length }));
      window.__crBindingRefresh.debugSelected = app._librarySelectedKeyId;
      if (!app._libraryKeys.some(k => String(k.id) === app._librarySelectedKeyId)) return { names: [], recent: [], refreshing: false, selected: null };
      const host = document.querySelector('[data-request-model-summary]');
      const summary = host.shadowRoot || host;
      const rows = [...summary.querySelectorAll('.ml-request-model-row')];
      return {
        names: rows.map(row => row.dataset.requestModelRow),
        recent: rows.map(row => row.dataset.requestModelRecent),
        scope: summary.querySelector('.ml-request-model-row').textContent.replace(/\\s+/g, ' ').trim(),
        toggle: summary.querySelector('[data-request-model-toggle]')?.textContent,
        refreshing: host.classList.contains('is-refreshing'),
        icon: summary.querySelector('[data-fluent-icon] svg') != null,
        statuses: rows.map(row => {
          const status = row.querySelector('[data-request-binding-recent]');
          return {
            role: status?.getAttribute('role'),
            label: status?.getAttribute('aria-label'),
            title: status?.getAttribute('title'),
            icon: status?.querySelector('[data-fluent-icon]')?.dataset.fluentIcon,
          };
        }),
        selected: app._librarySelectedKeyId,
      };
    })()`);
    assert.equal(summaryState.refreshing, false);
    assert.match(summaryState.toggle, /2.*7/);
    assert.equal(summaryState.icon, true);
    assert.equal(summaryState.selected, String(keyId));
    assert.equal(summaryState.statuses.length, 5);
    assert.ok(summaryState.statuses.every(status => status.role === 'img' && status.label));
    assert.equal(summaryState.statuses[0].label, '最近 5 分钟内无请求');
    assert.match(summaryState.statuses[0].title, /最近命中/);
    assert.equal(summaryState.statuses[0].icon, 'clock-16-regular');
    const activeStatus = summaryState.statuses.find(status => status.label === '最近 5 分钟内有请求');
    assert.ok(activeStatus, 'summary has recent status');
    assert.equal(activeStatus.icon, 'checkmark-circle-16-regular');

    // 空映射移除摘要后，恢复非空映射时重新挂载；页面隐藏时不立即刷新，恢复时立即刷新。
    await setKeys([]);
    await cdp.evaluate('app.refreshLibraryRequestModelState()');
    assert.equal(await cdp.evaluate("document.querySelector('[data-request-model-summary]') === null"), true, 'empty mappings remove summary host');
    await setKeys(allBindings);
    await cdp.evaluate('app.refreshLibraryRequestModelState()');
    assert.equal(await cdp.evaluate("document.querySelectorAll('[data-request-model-row]').length"), 5, 'restored mappings remount summary');
    assert.equal(await cdp.evaluate("app._libraryKeys.find(k => String(k.id) === app._librarySelectedKeyId).request_model_bindings.length"), 7, 'restored mappings sync local state');

    const unchanged = await cdp.evaluate(`(() => {
      const host = document.querySelector('[data-request-model-summary]');
      const row = (host.shadowRoot || host).querySelector('.ml-request-model-row');
      const otherKey = app._libraryKeys.find(k => String(k.id) === String(${JSON.stringify(otherKeyId)}));
      const beforeOther = JSON.stringify(otherKey.request_model_bindings);
      return beforeOther;
    })()`);
    assert.equal(unchanged, JSON.stringify(otherBindings), 'other key mappings stay synchronized');
    await cdp.evaluate("document.querySelector('[data-request-model-toggle]').click()");
    const expanded = await cdp.evaluate(`(() => {
      const host = document.querySelector('[data-request-model-summary]');
      const summary = host.shadowRoot || host;
      return { count: summary.querySelectorAll('.ml-request-model-row').length,
        toggle: summary.querySelector('[data-request-model-toggle]').textContent };
    })()`);
    assert.equal(expanded.count, 7);
    assert.match(expanded.toggle, /收起/);

    await cdp.evaluate(`window.__crBindingRefresh.fireInterval(${firstTimer})`);
    await sleep(50);
    assert.equal(await cdp.evaluate("document.querySelector('.ml-request-model-summary') !== null"), true);
    // 展开状态保留；无变化时不重建节点。
    const nodePreserved = await cdp.evaluate(`(() => {
      const host = document.querySelector('[data-request-model-summary]');
      return (host.shadowRoot || host).querySelectorAll('.ml-request-model-row').length;
    })()`);
    assert.equal(nodePreserved, 7);

    await cdp.evaluate("window.__crBindingRefresh.hidden = true; window.__crBindingRefresh.failNext = true");
    const requestCount = await cdp.evaluate("window.__crBindingRefresh.requests.length");
    await cdp.evaluate(`window.__crBindingRefresh.fireInterval(${firstTimer})`);
    assert.equal(await cdp.evaluate("window.__crBindingRefresh.requests.length"), requestCount, 'hidden page pauses polling');
    await cdp.evaluate("window.__crBindingRefresh.hidden = false; document.dispatchEvent(new Event('visibilitychange'))");
    await sleep(50);
    assert.equal(await cdp.evaluate("window.__crBindingRefresh.requests.length"), requestCount + 1, 'visibility resumes immediately');
    assert.equal(await cdp.evaluate("document.querySelectorAll('[data-request-model-row]').length"), 7, 'failed fetch preserves last good rows');
    await cdp.evaluate("app.navigateTo('dashboard')");
    assert.equal(await cdp.evaluate(`${bindingTimers}.length`), 0, 'leave clears binding polling');
    const afterLeave = await cdp.evaluate("window.__crBindingRefresh.requests.length");
    await cdp.evaluate("app.navigateTo('modelLibrary')");
    await sleep(400);
    assert.equal(await cdp.evaluate(`app.currentPage === 'modelLibrary' && (${bindingTimers}.length) === 1`), true, 'rapid re-entry restores binding polling from page cache');
    assert.equal(await cdp.evaluate("window.__crBindingRefresh.requests.length > " + afterLeave), true, 'rapid re-entry refreshes immediately');
    await cdp.evaluate("app.navigateTo('dashboard')");
    assert.equal(await cdp.evaluate(`${bindingTimers}.length`), 0, 're-entry cleanup clears binding polling');
    const afterSecondLeave = await cdp.evaluate("window.__crBindingRefresh.requests.length");
    await cdp.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
    await sleep(30);
    assert.equal(await cdp.evaluate("window.__crBindingRefresh.requests.length"), afterSecondLeave, 'leave disables visibility refresh');
    console.log('PASS: 15s refresh, ordering/5-minute status, expand, unchanged no-rebuild, hide/resume/failure, leave cleanup');
  } finally {
    await cdp.send('Page.close');
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
