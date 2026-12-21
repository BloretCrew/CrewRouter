'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const settingsSource = fs.readFileSync(path.join(__dirname, '../../public/js/admin/settings.js'), 'utf8');
const root = path.join(__dirname, '../..');

test('私有上游设置以单条列表项添加和删除 origin，并回填已保存值', () => {
  const html = fs.readFileSync(path.join(root, 'public/pages/admin.html'), 'utf8');
  assert.match(html, /id="providerPrivateOriginsForm"[\s\S]*?id="providerPrivateOriginsInput"[\s\S]*?onclick="adminApp\.addProviderPrivateOrigin\(\)"[\s\S]*?id="providerPrivateOriginsList"[\s\S]*?保存私有上游地址/);
  const inputTag = html.match(/<input\b[^>]*id="providerPrivateOriginsInput"[^>]*>/)?.[0];
  assert.ok(inputTag, '缺少单条 origin 输入框');
  assert.match(inputTag, /placeholder="[^"]+"/);
  assert.match(inputTag, /placeholder="http:\/\/100\.64\.0\.7:3425"/);
  assert.match(html, /settings\.js\?v=private-origins-list-20261221b/);
  const pageScript = fs.readFileSync(path.join(root, 'public/js/admin/settings.js'), 'utf8');
  assert.match(pageScript, /this\._providerPrivateOrigins = String\(settings\['provider_private_origins'\] \|\| ''\)/);
  assert.match(pageScript, /removeProviderPrivateOrigin\(index\)/);
});

test('保存按钮提交到受保护的专用服务端设置接口', async () => {
  const body = settingsSource.match(/async _saveAdminSettingsScope\(scope, form\) \{([\s\S]*?)\n    \},\n\n    async _persistAdminSettings/)?.[1];
  assert.ok(body, '未找到设置 scope 保存逻辑');
  const status = { textContent: '' };
  let request;
  const context = vm.createContext({
    console, alert() {}, t: value => value,
    document: { getElementById: () => status },
    fetch: async (url, options) => {
      if (url === '/api/csrf-token') return { ok: true, json: async () => ({ token: 'test-csrf' }) };
      request = { url, options };
      return { ok: true, json: async () => ({ success: true }) };
    },
  });
  const saveScope = vm.runInContext(`(async function(scope, form) {${body}\n})`, context);
  const app = { _startStatsRefreshTimer() {}, _providerPrivateOrigins: ['https://llm.internal:8443'] };
  assert.equal(await saveScope.call(app, 'provider-private-origins', {}), true);
  assert.equal(request.url, '/api/admin/provider-private-origins');
  assert.equal(request.options.credentials, 'same-origin');
  assert.equal(request.options.headers['X-CSRF-Token'], 'test-csrf');
  assert.deepEqual(JSON.parse(request.options.body), { origins: ['https://llm.internal:8443'] });
  assert.equal(status.textContent, '设置已保存，已立即生效');
});
