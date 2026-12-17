'use strict';
// Structural + behavior checks for the auto model sync admin UI.
// Loads the merged admin frontend source (same assembly the page uses) and
// exercises the shipped saveAdminSettings method with a DOM stub.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { adminSource } = require('./test-support/frontend-source');

const ROOT = path.join(__dirname, '../..');

function element(overrides = {}) {
  return { value: '', checked: false, textContent: '', dataset: {}, style: {}, ...overrides };
}

test('管理后台包含模型同步控件与读写键', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/pages/admin.html'), 'utf8');
  for (const id of ['modelSyncEnabled', 'modelSyncInterval', 'modelSyncIntervalGroup',
    'providerModelSyncEnabled', 'providerModelsDevProviderId', 'providerModelSyncMeta']) {
    assert.match(html, new RegExp(`id="${id}"`), `缺少控件 ${id}`);
  }
  const settingsJs = fs.readFileSync(path.join(ROOT, 'public/js/admin/settings.js'), 'utf8');
  for (const key of ['model_sync_enabled', 'model_sync_interval_sec']) {
    assert.ok(settingsJs.includes(key), `设置脚本缺少 ${key}`);
  }
  const saveJs = fs.readFileSync(path.join(ROOT, 'public/js/admin/providers-03-proxy.js'), 'utf8');
  for (const key of ['model_sync_enabled', 'models_dev_provider_id']) {
    assert.ok(saveJs.includes(key), `供应商保存缺少 ${key}`);
  }
  // 编辑回填：重开编辑时从供应商行读取这两个字段
  assert.match(saveJs, /providerModelSyncEnabled[\s\S]{0,120}provider\.model_sync_enabled/);
  assert.match(saveJs, /providerModelsDevProviderId[\s\S]{0,120}provider\.models_dev_provider_id/);
  const formJs = fs.readFileSync(path.join(ROOT, 'public/js/admin/providers-01-form-keys.js'), 'utf8');
  assert.ok(formJs.includes('_formatProviderModelSyncStatus'), '列表未渲染同步状态');
  console.log('UI_CONTROLS_AND_KEYS_OK');
});

test('管理后台外部榜单同步配置表单完整且高级项默认折叠', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/pages/admin.html'), 'utf8');
  for (const id of ['benchmarkRankingsForm', 'benchmarkRankingsApiKey', 'benchmarkRankingsClearKeyRow',
    'benchmarkRankingsClearApiKey', 'benchmarkRankingsAdvancedOptions', 'benchmarkRankingsBaseUrl',
    'benchmarkRankingsArenaConfigs', 'benchmarkRankingsDataset', 'benchmarkRankingsSaveBtn',
    'benchmarkRankingsAdvancedToggle', 'benchmarkRankingsStatus']) {
    assert.match(html, new RegExp(`id="${id}"`), `缺少控件 ${id}`);
  }
  assert.match(html, /id="benchmarkRankingsAdvancedOptions"[^>]*\bhidden\b/, '高级配置默认应隐藏');
  const apiKeyInput = html.match(/<input\b[^>]*\bid="benchmarkRankingsApiKey"[^>]*>/)?.[0] || '';
  assert.match(apiKeyInput, /\btype="password"/, 'API Key 必须使用密码输入框');
  assert.match(html, /src="\/js\/benchmark-ranking-config\.js\?v=[^"]+"[^>]*defer/, '榜单配置脚本必须加载并带版本参数');
  const source = fs.readFileSync(path.join(ROOT, 'public/js/benchmark-ranking-config.js'), 'utf8');
  assert.match(source, /api\/admin\/benchmark-rankings/);
  assert.match(source, /credentials: 'same-origin'/);
  assert.match(source, /X-CSRF-Token/);
  assert.match(source, /clearApiKey/);
  assert.doesNotMatch(source, /localStorage|sessionStorage/);
  console.log('BENCHMARK_RANKING_SETTINGS_UI_OK');
});

test('自动倍率来源状态显示中文状态和报价数量', () => {
  const settingsJs = [
    fs.readFileSync(path.join(ROOT, 'public/js/admin/settings.js'), 'utf8'),
    fs.readFileSync(path.join(ROOT, 'public/js/admin/billing-data.js'), 'utf8'),
  ].join('\n');
  for (const label of ['OpenRouter', 'models.dev', '正常', '未匹配启用模型', '未配置', '抓取失败']) {
    assert.ok(settingsJs.includes(label), `自动倍率状态缺少可读标签 ${label}`);
  }
  assert.ok(settingsJs.includes('source.provider_id') && settingsJs.includes('source.provider_name'), '供应商价格来源应显示供应商名称');
  assert.doesNotMatch(settingsJs, /官方价|渠道价/);
  assert.match(settingsJs, /个报价/);
  assert.match(settingsJs, /已刷新来源：/);
});

test('合并后的管理后台前端可加载且保存设置写入模型同步键', async () => {
  const source = adminSource();
  const elements = {
    systemName: element({ value: 'CrewRouter' }),
    defaultBalance: element({ value: '1000' }),
    apiKeyExpiry: element({ value: '30' }),
    ratePricePerRequest: element({ value: '0.01' }),
    statsRefreshInterval: element({ value: '10' }),
    modelSyncEnabled: element({ checked: true }),
    modelSyncInterval: element({ value: '3600' }),
    loginReportEnabled: element({ checked: true }),
    statsReportEnabled: element({ checked: true }),
    statsReportGranularity: element({ value: 'detailed' }),
  };
  let captured = null;
  const context = vm.createContext({
    window: {},
    console,
    alert() {},
    t: value => value,
    CRTime: { formatTime: d => String(d) },
    document: {
      getElementById: id => elements[id] || element(),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    fetch: async (_url, options) => {
      captured = JSON.parse(options.body);
      return { ok: true, status: 200 };
    },
  });
  vm.runInContext(source, context, { filename: 'public/js/admin.js' });
  const AdminApp = vm.runInContext('AdminApp', context);
  for (const method of ['saveAdminSettings', 'loadSettings', 'toggleModelSyncSettings',
    'toggleProviderModelSyncFields', '_setProviderModelSyncMeta',
    '_formatProviderModelSyncStatus']) {
    assert.equal(typeof AdminApp.prototype[method], 'function', `缺少方法 ${method}`);
  }
  const app = Object.create(AdminApp.prototype);
  app._startStatsRefreshTimer = () => {};
  await app.saveAdminSettings({ preventDefault() {} });
  assert.ok(captured, '保存设置应发出请求');
  assert.equal(captured.model_sync_enabled, true);
  assert.equal(captured.model_sync_interval_sec, 3600);
  assert.equal(captured.stats_refresh_interval_sec, 10);

  // 列表渲染：开启同步显示时间，关闭显示未开启
  app.selectedProviders = new Set();
  const enabledRow = app._renderProviderTable([{
    id: 'p1', name: 'Acme', base_url: 'https://acme.test', api_key_count: 1,
    format: 'openai', enabled: true, model_sync_enabled: true,
    model_sync_last_ok: true, model_sync_last_checked_at: '2026-01-01T00:00:00.000Z',
  }]);
  assert.ok(enabledRow.includes('模型同步'), '表头应包含模型同步列');
  assert.ok(enabledRow.includes('已开启'), '开启同步的供应商应显示已开启');
  const disabledRow = app._renderProviderTable([{
    id: 'p2', name: 'Beta', base_url: 'https://beta.test', api_key_count: 1,
    format: 'openai', enabled: true, model_sync_enabled: false,
  }]);
  assert.ok(disabledRow.includes('未开启'), '关闭同步的供应商应显示未开启');
  console.log('ADMIN_FRONTEND_LOADS_AND_SAVES_MODEL_SYNC_OK');
});
