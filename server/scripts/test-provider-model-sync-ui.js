'use strict';
// Structural + behavior checks for the auto model sync admin UI.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const ROOT = path.join(__dirname, '../..');

test('管理后台包含模型同步控件与读写键', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/pages/admin.html'), 'utf8');
  for (const id of ['modelSyncEnabled', 'modelSyncInterval', 'modelSyncIntervalGroup', 'providerModelSyncEnabled', 'providerModelsDevProviderId', 'providerModelSyncMeta']) {
    assert.match(html, new RegExp(`id="${id}"`), `缺少控件 ${id}`);
  }
  const settingsJs = fs.readFileSync(path.join(ROOT, 'public/js/admin/settings.js'), 'utf8');
  for (const key of ['model_sync_enabled', 'model_sync_interval_sec']) assert.ok(settingsJs.includes(key));
  const saveJs = fs.readFileSync(path.join(ROOT, 'public/js/admin/providers-03-proxy.js'), 'utf8');
  for (const key of ['model_sync_enabled', 'models_dev_provider_id']) assert.ok(saveJs.includes(key));
  assert.match(saveJs, /providerModelSyncEnabled[\s\S]{0,120}provider\.model_sync_enabled/);
  const formJs = fs.readFileSync(path.join(ROOT, 'public/js/admin/providers-01-form-keys.js'), 'utf8');
  assert.ok(formJs.includes('_formatProviderModelSyncStatus'));
});

test('管理后台外部榜单同步配置表单完整且高级项默认折叠', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/pages/admin.html'), 'utf8');
  for (const id of ['benchmarkRankingsForm', 'benchmarkRankingsApiKey', 'benchmarkRankingsClearKeyRow', 'benchmarkRankingsClearApiKey', 'benchmarkRankingsAdvancedOptions', 'benchmarkRankingsBaseUrl', 'benchmarkRankingsArenaConfigs', 'benchmarkRankingsDataset', 'benchmarkRankingsSaveBtn', 'benchmarkRankingsAdvancedToggle', 'benchmarkRankingsStatus']) assert.match(html, new RegExp(`id="${id}"`));
  assert.match(html, /id="benchmarkRankingsAdvancedOptions"[^>]*\bhidden\b/);
  const source = fs.readFileSync(path.join(ROOT, 'public/js/benchmark-ranking-config.js'), 'utf8');
  assert.match(source, /api\/admin\/benchmark-rankings/);
  assert.match(source, /credentials: 'same-origin'/);
  assert.match(source, /X-CSRF-Token/);
  assert.match(source, /clearApiKey/);
});

test('私有 origin 设置逐项添加和删除，并使用专用保存接口', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/pages/admin.html'), 'utf8');
  assert.match(html, /id="providerPrivateOriginsForm"[\s\S]*?id="providerPrivateOriginsInput"[\s\S]*?onclick="adminApp\.addProviderPrivateOrigin\(\)"[\s\S]*?id="providerPrivateOriginsList"[\s\S]*?保存私有上游地址/);
  const inputTag = html.match(/<input\b[^>]*id="providerPrivateOriginsInput"[^>]*>/)?.[0] || '';
  assert.ok(inputTag);
  assert.match(inputTag, /placeholder="http:\/\/100\.64\.0\.7:3425"/);
  const script = fs.readFileSync(path.join(ROOT, 'public/js/admin/settings.js'), 'utf8');
  assert.match(script, /this\._providerPrivateOrigins = String\(settings\['provider_private_origins'\] \|\| ''\)/);
  assert.match(script, /removeProviderPrivateOrigin\(index\)/);
  assert.match(script, /fetch\('\/api\/admin\/provider-private-origins'/);
});
