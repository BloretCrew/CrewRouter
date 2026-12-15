#!/usr/bin/env node
'use strict';

// Start verify-blora-correction-browser.js with --server and --chrome first.
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const base = process.env.BLORA_TEST_URL || 'http://127.0.0.1:18571';
const debugging = process.env.BLORA_CDP_URL || 'http://127.0.0.1:18572';

function installFixtures() {
  const originalFetch = window.fetch;
  window.routeParameterWrites = [];
  window.routeParameterSettings = new Map();
  window.fetch = async (input, options) => {
    const match = /^\/api\/user\/api-keys\/(\d+)\/route-parameters$/.exec(String(input));
    if (match && (!options?.method || options.method === 'GET')) {
      const settings = JSON.parse(window.routeParameterSettings.get(match[1]) || '{}');
      return Response.json({ models: [
        { id: 'o4-mini', name: 'GPT-5', provider_name: 'OpenAI', options: { effort: ['high'], fast: ['standard', 'fast'] }, settings: settings['o4-mini'] || {} },
        { id: 'deepseek-chat', name: 'DeepSeek Chat', provider_name: 'DeepSeek', options: { effort: ['medium'], fast: ['standard', 'fast'] }, settings: settings['deepseek-chat'] || {} },
      ] });
    }
    if (match && options?.method === 'PUT') {
      const { modelId, settings } = JSON.parse(options.body);
      if (!new Headers(options.headers).has('x-csrf-token')) {
        return Response.json({ error: 'Missing CSRF' }, { status: 403 });
      }
      window.routeParameterWrites.push({ id: +match[1], modelId, settings });
      const stored = JSON.parse(window.routeParameterSettings.get(match[1]) || '{}');
      stored[modelId] = settings;
      window.routeParameterSettings.set(match[1], JSON.stringify(stored));
      return Response.json({ success: true, settings });
    }
    const bindingMatch = /^\/api\/user\/api-keys\/(\d+)\/request-model-bindings$/.exec(String(input));
    if (bindingMatch && (!options?.method || options.method === 'GET')) {
      return Response.json({ models: [
        { id: 'o4-mini', name: 'GPT-5' },
        { id: 'deepseek-chat', name: 'DeepSeek Chat' },
      ], available_harnesses: [], bindings: [] });
    }
    if (bindingMatch && options?.method === 'PUT') {
      return Response.json({ bindings: [] });
    }
    const response = await originalFetch(input, options);
    if (String(input) !== '/api/user/api-keys' || (options?.method && options.method !== 'GET')) return response;
    const keys = await response.json();
    return Response.json(keys.slice(0, 2).map(key => ({
      ...key, permissions: ['gateway.chat'],
    })));
  };
}

async function main() {
  const target = await fetch(debugging + '/json/new?about:blank', { method: 'PUT' }).then(response => response.json());
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const pending = new Map();
  let nextId = 0;
  ws.onmessage = event => {
    const message = JSON.parse(event.data);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timed out for ' + method)); }, 30_000);
    pending.set(id, message => {
      clearTimeout(timer);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => {
    const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    return response.result.value;
  };
  const waitFor = async expression => {
    for (let i = 0; i < 80; i++) {
      if (await evaluate(expression)) return;
      await sleep(100);
    }
    assert.fail('Browser did not reach ' + expression);
  };
  const initialization = '(' + installFixtures.toString() + ')()';
  // The isolated page wrapper omits app/testing.js, which normally provides this renderer.
  const restoreBindingSpeedMeta = `if (window.app && !app._renderBindingSpeedMeta) app._renderBindingSpeedMeta = () => '';`;
  const opener = '#libraryKeyBubbleMenu button[onclick*="route-parameters"]';
  const form = 'blora-dialog[open] .ml-route-parameters-form';
  const dialogClosed = '!document.querySelector(' + JSON.stringify(form) + ')';
  const open = async () => {
    if (!await evaluate('!!document.querySelector(' + JSON.stringify(opener) + ')')) {
      await evaluate('document.querySelector(".binding-key-button").click()');
    }
    await evaluate('document.querySelector(' + JSON.stringify(opener) + ').click()');
    await waitFor('!!document.querySelector(' + JSON.stringify(form) + ')');
  };
  const close = async () => {
    await evaluate('document.querySelector("blora-dialog[open] [data-route-close]").click()');
    await waitFor(dialogClosed);
  };
  const load = async () => {
    await send('Page.navigate', { url: base + '/console#modelLibrary' });
    await waitFor('!!window.app && !!document.getElementById("modelLibraryBindingSummary")');
    await evaluate(restoreBindingSpeedMeta);
    await evaluate('app._loadLibraryKeys()');
    await waitFor('!!document.querySelector("#modelLibraryBindingSummary .binding-key-button")');
  };
  const read = (selector, property) => evaluate('document.querySelector(' + JSON.stringify('blora-dialog[open] ' + selector) + ')[' + JSON.stringify(property) + ']');
  const select = (selector, value) => evaluate('(function(){ const el = document.querySelector(' + JSON.stringify('blora-dialog[open] ' + selector) + '); el.value = ' + JSON.stringify(value) + '; el.dispatchEvent(new Event("input", { bubbles: true })); })()');
  try {
    await send('Page.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', { source: initialization });
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 850, deviceScaleFactor: 1, mobile: false });
    await load();
    const ids = await evaluate('app._libraryKeys.map(key => key.id)');
    assert.equal(ids.length, 2);
    for (const id of ids) {
      const status = await evaluate('app._csrfHeaders({ "Content-Type": "application/json" }).then(headers => fetch(' +
        JSON.stringify('/api/user/api-keys/' + id + '/models') + ', { method: "PUT", headers, body: JSON.stringify({ modelIds: ["o4-mini", "deepseek-chat"] }) })).then(response => response.status)');
      assert.equal(status, 200);
    }
    await evaluate('app._loadLibraryKeys()');
    const keyId = await evaluate('app._getSelectedLibraryKey().id');
    assert.equal(await evaluate('!!document.querySelector("#modelLibraryBindingSummary button[onclick*=openLibraryRouteParametersDialog]")'), false);
    await open();
    await select('[data-route-model]', 'o4-mini');
    assert.equal(await evaluate('document.querySelectorAll("blora-dialog[open] input[type=range].ml-route-mode-slider").length'), 2);
    assert.equal(await read('[data-route-mode=\"effort\"]', 'step'), '1');
    assert.equal(await read('[data-route-value-row="effort"]', 'hidden'), true);
    await select('[data-route-mode="effort"]', '1');
    await evaluate('document.querySelector("blora-dialog[open] [data-route-save]").click()');
    await waitFor('window.routeParameterWrites.length === 1');
    await waitFor(dialogClosed);
    await waitFor('document.querySelector("#modelLibraryBindingSummary .ml-route-parameter-summary")?.textContent.includes("推理强度：透传")');
    await open();
    await select('[data-route-model]', 'o4-mini');
    await select('[data-route-mode="effort"]', '2');
    assert.equal(await read('[data-route-value=\"effort\"]', 'max'), '0');
    assert.equal(await read('[data-route-value=\"effort\"]', 'disabled'), true);
    assert.equal(await evaluate('!!document.querySelector("blora-dialog[open] [data-route-mode-label=effort] [data-fluent-icon=options-20-regular]")'), true);
    await select('[data-route-value="effort"]', '0');
    await select('[data-route-mode="fast"]', '1');
    assert.equal(await evaluate('document.querySelector("blora-dialog[open] [data-route-current=effort]").textContent'), '指定值');
    assert.equal(await evaluate('document.querySelector("blora-dialog[open] [data-route-value-label=effort]").textContent'), '高');
    assert.equal(await evaluate('!!document.querySelector("blora-dialog[open] [data-route-card=effort] [data-fluent-icon]")'), true);
    await evaluate('document.querySelector("blora-dialog[open] [data-route-save]").click()');
    await waitFor('window.routeParameterWrites.length === 2');
    assert.deepEqual(await evaluate('window.routeParameterWrites[1]'), {
      id: keyId, modelId: 'o4-mini', settings: { effort: { mode: 'fixed', value: 'high' }, fast: { mode: 'passthrough' } },
    });
    await waitFor('document.querySelector("#modelLibraryBindingSummary .ml-route-parameter-summary")?.textContent === "推理强度：高 · 加速模式：透传"');
    await evaluate('app._openLibraryKeyBubble(app._librarySelectedKeyId, document.querySelector(".binding-key-button"))');
    await evaluate('app.onLibraryKeyBubbleRequestModelBindings()');
    await waitFor('!!document.querySelector("blora-dialog[open] .ml-request-bindings")');
    assert.equal(await evaluate('document.querySelector("blora-dialog[open] .ml-request-bindings").querySelectorAll("[role=listitem]").length'), 0);
    await evaluate('document.querySelector("blora-dialog[open] #mlRequestBindingCancel").click()');
    await waitFor('!document.querySelector("blora-dialog[open] .ml-request-bindings")');
    const boundModelId = await evaluate('app._getSelectedLibraryKey().current_model_id');
    await evaluate('window.routeParameterSettings.set(String(app._librarySelectedKeyId), JSON.stringify({ "o4-mini": { effort: { mode: "fixed", value: "high" }, fast: { mode: "passthrough" } }, "deepseek-chat": { effort: { mode: "fixed", value: "medium" }, fast: { mode: "passthrough" } } })); app._libraryCurrentModel = { id: "deepseek-chat", name: "DeepSeek Chat", provider_name: "DeepSeek" }');
    await evaluate('app.applyModelToKey(app._librarySelectedKeyId, "deepseek-chat")');
    await waitFor('document.querySelector("#modelLibraryBindingSummary .ml-route-parameter-summary")?.textContent === "推理强度：中 · 加速模式：透传"');
    await evaluate('app._libraryCurrentModel = { id: "o4-mini", name: "GPT-5", provider_name: "OpenAI" }');
    await evaluate('app.applyModelToKey(app._librarySelectedKeyId, ' + JSON.stringify(boundModelId) + ')');
    await waitFor('document.querySelector("#modelLibraryBindingSummary .ml-route-parameter-summary")?.textContent === "推理强度：高 · 加速模式：透传"');
    await evaluate('document.querySelector("#libraryKeyChips .ml-key-choice:not(.is-selected):not(.ml-key-expand)").click()');
    assert.notEqual(await evaluate('app._getSelectedLibraryKey().id'), keyId);
    assert.equal(await evaluate('!!document.querySelector("#modelLibraryBindingSummary .ml-route-parameter-summary")'), false);
    console.log('PASS model library routing parameters save with CSRF, reload, isolate keys and models, and fit mobile');
  } finally {
    ws.close();
    await fetch(debugging + '/json/close/' + target.id);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
