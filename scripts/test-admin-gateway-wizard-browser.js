#!/usr/bin/env node
'use strict';
// 浏览器级验证：网关添加向导、编辑、同步、启停与删除（静态页面 + 模拟 API）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const express = require('express');

async function main() {
  const serverApp = express();
  const root = path.resolve(__dirname, '../public');
  serverApp.use(express.static(root));
  serverApp.get('/', (req, res) => res.send(`<!doctype html><meta charset="utf-8">
    <div id="global-dialog-container"></div><pre id="result">pending</pre>
    <script src="/js/admin/gateway-editor.js"></script>
    <script>
    (async () => {
      try {
        const check = (value, message) => { if (!value) throw new Error(message); };
        window.t = (key, vars) => String(key).replace(/\\{(\\w+)\\}/g, (m, n) => vars && vars[n] != null ? String(vars[n]) : m);
        window.escapeHtml = value => String(value == null ? '' : value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        const calls = [];
        const toasts = [];
        let catalogChanged = 0;
        let modalEl = null;
        window.Dialog = {
          showModal({ title, content, footer }) {
            modalEl = document.createElement('div');
            modalEl.innerHTML = content + '<div class="footer">' + footer + '</div>';
            document.getElementById('global-dialog-container').appendChild(modalEl);
            return { element: modalEl, close() { if (modalEl) { modalEl.remove(); modalEl = null; } } };
          },
          confirm: async () => true,
        };
        const jsonResponse = data => ({ ok: true, status: 200, json: async () => data });
        window.fetch = async (url, options = {}) => {
          const method = options.method || 'GET';
          const body = options.body ? JSON.parse(options.body) : null;
          calls.push({ method, url: String(url), body });
          if (String(url) === '/api/admin/gateways/preview') {
            return jsonResponse({
              ok: true, version: '1.2.3', total_models: 2, kinds: { chat: 2 },
              providers: [{ provider_key: 'acme', provider_kind: 'provider', name: 'Acme', model_count: 2, kinds: { chat: 2 }, sample_models: ['A', 'B'] }],
            });
          }
          if (String(url) === '/api/admin/gateways' && method === 'POST') {
            return jsonResponse({ success: true, id: 'gw1', sync: { models_added: 2 } });
          }
          if (String(url) === '/api/admin/gateways/gw1' && method === 'GET') {
            return jsonResponse({
              id: 'gw1', name: '旧网关', type: 'magpie', base_url: 'https://magpie.example.test', has_key: true, enabled: true,
              options: { include_chat: true, include_media: false, include_groups: true },
              model_sync_enabled: true, model_sync_interval_sec: 86400,
              providers: [{ gateway_provider_key: 'acme' }],
            });
          }
          if (String(url) === '/api/admin/gateways/gw1' && method === 'PUT') return jsonResponse({ success: true });
          if (String(url) === '/api/admin/gateways/gw1/sync') return jsonResponse({ success: true, models_added: 2, models_disabled: 1 });
          if (String(url) === '/api/admin/gateways/gw1/toggle') return jsonResponse({ success: true, enabled: !!(body && body.enabled) });
          if (String(url) === '/api/admin/gateways/gw1' && method === 'DELETE') return jsonResponse({ success: true });
          throw new Error('unexpected fetch: ' + method + ' ' + url);
        };
        const app = Object.assign({
          showToast(message, type) { toasts.push([message, type]); },
          modelLibrary: { catalogChanged() { catalogChanged++; } },
          _notifyModelsCatalogChanged() { catalogChanged++; },
        }, window.__CR_ADMIN_PARTS || {});
        check(typeof app.showAddGatewayWizard === 'function', 'gateway wizard not registered');

        // 添加向导：预览 → 保存
        await app.showAddGatewayWizard('library');
        check(modalEl, 'wizard modal not opened');
        document.querySelector('#gatewayName').value = '本机 Magpie';
        document.querySelector('#gatewayBaseUrl').value = 'http://127.0.0.1:3425';
        document.querySelector('#gatewayApiKey').value = 'sk-gw';
        document.querySelector('#gatewayType').value = 'magpie';
        document.querySelector('#gatewayModelSyncEnabled').value = 'true';
        document.querySelector('#gatewayModelSyncInterval').value = '21600';
        document.querySelector('#gatewayPreviewBtn').click();
        await new Promise(resolve => setTimeout(resolve, 30));
        check(document.querySelector('#gatewayPreviewResult').innerHTML.includes('Acme'), 'preview providers not rendered');
        check(document.querySelector('[data-gateway-provider="acme"]'), 'preview selection checkbox missing');
        document.querySelector('#gatewaySaveBtn').click();
        await new Promise(resolve => setTimeout(resolve, 30));
        const createCall = calls.find(call => call.method === 'POST' && call.url === '/api/admin/gateways');
        check(createCall, 'create request missing');
        check(createCall.body.name === '本机 Magpie', 'create name mismatch');
        check(createCall.body.base_url === 'http://127.0.0.1:3425', 'create base_url mismatch');
        check(createCall.body.api_key === 'sk-gw', 'create api_key mismatch');
        check(createCall.body.model_sync_enabled === true && createCall.body.model_sync_interval_sec === 21600, 'sync config mismatch');
        check(JSON.stringify(createCall.body.selected_providers) === '["acme"]', 'selected providers mismatch');
        check(catalogChanged === 1, 'library catalog not refreshed');
        check(!modalEl, 'modal not closed after create');
        check(toasts.some(item => item[1] === 'success'), 'success toast missing');

        // 编辑网关：未填 key 不提交 api_key
        await app.editGatewayById('gw1', 'library');
        await new Promise(resolve => setTimeout(resolve, 10));
        check(modalEl, 'edit modal not opened');
        check(document.querySelector('#gatewayName').value === '旧网关', 'edit name not prefilled');
        check(document.querySelector('#gatewayBaseUrl').value === 'https://magpie.example.test', 'edit base_url not prefilled');
        document.querySelector('#gatewayName').value = '新网关';
        document.querySelector('#gatewaySaveBtn').click();
        await new Promise(resolve => setTimeout(resolve, 30));
        const updateCall = calls.find(call => call.method === 'PUT' && call.url === '/api/admin/gateways/gw1');
        check(updateCall, 'update request missing');
        check(updateCall.body.name === '新网关', 'update name mismatch');
        check(!Object.prototype.hasOwnProperty.call(updateCall.body, 'api_key'), 'blank key must be omitted on update');
        check(!modalEl, 'modal not closed after update');

        // 同步、启停与删除
        const syncOk = await app.syncGateway('gw1');
        check(syncOk === true, 'syncGateway should succeed');
        check(toasts.some(item => String(item[0]).includes('2')), 'sync toast should include stats');
        const toggleOk = await app.toggleGateway('gw1', false);
        check(toggleOk === true, 'toggleGateway should succeed');
        const toggleCall = calls.find(call => call.method === 'POST' && call.url === '/api/admin/gateways/gw1/toggle');
        check(toggleCall && toggleCall.body.enabled === false, 'toggle payload mismatch');
        const deleteOk = await app.deleteGateway('gw1');
        check(deleteOk === true, 'deleteGateway should succeed');
        check(calls.some(call => call.method === 'DELETE' && call.url === '/api/admin/gateways/gw1'), 'delete request missing');
        check(catalogChanged >= 4, 'catalog changes not notified');

        document.getElementById('result').textContent = 'BROWSER_PASS';
      } catch (error) {
        document.getElementById('result').textContent = 'BROWSER_FAIL: ' + (error && error.stack || error);
      }
    })();</script>`));
  const server = serverApp.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-gateway-wizard-'));
    try {
      const browser = spawn(process.env.CHROME_BIN || '/usr/bin/google-chrome', [
        '--headless', '--no-sandbox', '--disable-gpu', '--no-first-run',
        `--user-data-dir=${directory}`, '--window-size=1280,900',
        '--dump-dom', '--virtual-time-budget=5000', 'http://127.0.0.1:' + server.address().port,
      ]);
      let output = '';
      browser.stdout.on('data', chunk => { output += chunk; });
      browser.stderr.resume();
      const timer = setTimeout(() => browser.kill('SIGKILL'), 60000);
      try {
        const code = await new Promise((resolve, reject) => { browser.once('error', reject); browser.once('exit', resolve); });
        assert.equal(code, 0, 'Chrome failed');
        const match = output.match(/<pre id="result">([\s\S]*?)<\/pre>/);
        const result = match ? match[1] : '';
        assert.equal(result, 'BROWSER_PASS', result || 'no result');
        console.log('PASS admin gateway wizard browser flow');
      } finally { clearTimeout(timer); }
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  } finally { server.closeAllConnections(); server.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
