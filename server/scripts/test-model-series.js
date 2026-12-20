'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  detectSeriesKey,
  buildSeriesIndex,
  lookupSeriesIcon,
  attachModelSeriesIcons,
  attachModelSeriesIconsInMemory,
  fillMissingModelSeries,
  resolveModelSeriesIcon,
  GENERIC_SERIES_ICON_URL,
  resolvePlatformSeriesIcon,
  DEFAULT_SERIES_ICON_ENTRIES
} = require('../utils/model-series');

test('模型系列前缀覆盖新接入的供应商系列', () => {
  assert.equal(detectSeriesKey({ upstream_model_id: 'z-image-turbo', name: 'Z-Image Turbo' }), 'alibaba');
  assert.equal(detectSeriesKey({ upstream_model_id: 'paddleocr-vl-1.6', name: 'PaddleOCR-VL 1.6' }), 'baidu');
  assert.equal(detectSeriesKey({ upstream_model_id: 'ising-calibration-1.5-31b' }), 'nvidia');
});

test('Cohere 模型名与命名空间可识别为 Cohere 系列', () => {
  for (const model of [
    'embed-v4.0',
    'embed-v5.0-pro',
    'rerank-v4.0-pro',
    'rerank-multilingual-v3.0',
    'north-mini-code-1-0',
    'cohere/command-a'
  ]) {
    assert.equal(detectSeriesKey({ upstream_model_id: model, name: model }), 'cohere', model);
  }
});

test('MiniMax speech 系列模型可识别为 MiniMax', () => {
  for (const model of ['speech-02-hd', 'speech-2.6-hd', 'speech-2.8-turbo', 'speech-26', 'speech-28']) {
    assert.equal(detectSeriesKey({ upstream_model_id: model, name: model }), 'minimax', model);
  }
});

test('供应商命名空间与前导波浪号仍然可解析', () => {
  assert.equal(detectSeriesKey({ upstream_model_id: 'aws/nova-pro' }), 'aws');
  assert.equal(detectSeriesKey({ upstream_model_id: 'nvidia/nemotron-4' }), 'nvidia');
  assert.equal(detectSeriesKey({ upstream_model_id: 'openai/gpt-5' }), 'gpt');
  assert.equal(detectSeriesKey({ upstream_model_id: 'inclusionai/ling-2.5' }), 'ling');
  assert.equal(detectSeriesKey({ upstream_model_id: 'openbmb/minicpm-4' }), 'minicpm');
  assert.equal(detectSeriesKey({ upstream_model_id: 'sapiens/agnes-1' }), 'agnes');
  assert.equal(detectSeriesKey({ upstream_model_id: '~anthropic/claude-sonnet-5' }), 'claude');
});

test('匿名聚合模型与无品牌前缀不会误匹配', () => {
  for (const model of [
    'openrouter/auto-code',
    'openrouter/pareto-code',
    'stealth/ox-alpha',
    'katana-7b',
    'rival-model',
    'speech-unknown',
    'north-star'
  ]) {
    assert.equal(detectSeriesKey({ upstream_model_id: model, name: model }), '', model);
  }
});

test('匿名模型使用专属中性图标，不泄露 OpenRouter 品牌', () => {
  const dir = path.join(__dirname, '../../public/icons/series');
  const anonymousIcon = '/icons/series/anonymous-model.svg';
  for (const model of ['stealth/ox-alpha', 'stealth/space-bunny-alpha', 'stealth/union-alpha']) {
    assert.equal(resolveModelSeriesIcon({ upstream_model_id: model, provider_name: 'OpenRouter' }), anonymousIcon, model);
  }
  assert.ok(fs.existsSync(path.join(dir, 'anonymous-model.svg')));
  assert.notEqual(anonymousIcon, '/icons/series/generic-model.svg');
  const browserRules = require('../../public/js/model-series-rules');
  const vm = require('node:vm');
  const client = { URL, ModelSeriesRules: browserRules };
  client.window = client;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../public/js/model-icon.js'), 'utf8'), client);
  for (const model of ['stealth/ox-alpha', 'stealth/space-bunny-alpha', 'stealth/union-alpha']) {
    assert.equal(client.ModelIcon.resolveModelIconUrl({ upstream_model_id: model, provider_name: 'OpenRouter' }), anonymousIcon, model);
  }
});

test('已知无系列模型解析到具体图标且未知平台保持通用兜底', () => {
  const exact = [
    [{ upstream_model_id: 'cat-jam-free', name: 'cat-jam-free', provider_base_url: 'https://api.astrdark.cyou' }, '/icons/series/opencode.svg'],
    [{ upstream_model_id: 'exo-free', provider_base_url: 'https://api.astrdark.cyou' }, '/icons/series/opencode.svg'],
    [{ upstream_model_id: 'fledge-alpha-free', provider_base_url: 'https://api.astrdark.cyou' }, '/icons/series/opencode.svg'],
    [{ upstream_model_id: 'space-bunny-free', provider_base_url: 'https://api.astrdark.cyou' }, '/icons/series/opencode.svg'],
    [{ upstream_model_id: 'Agents-A1' }, '/icons/series/inferx.svg']
  ];
  for (const [model, icon] of exact) assert.equal(resolveModelSeriesIcon(model), icon, model.upstream_model_id);
  for (const [provider_name, provider_base_url, icon] of [
    ['OpenLux', '', '/icons/series/openlux.svg'],
    ['', 'https://api.astrdark.cyou', '/icons/series/astrdark.png'],
    ['xiaorongtech', '', '/icons/series/xiaorongtech.svg'],
    ['xiaorongtech - ali - Detrital', '', '/icons/series/xiaorongtech.svg'],
    ['新疆幻城网安科技公益大模型', '', '/icons/series/hcnsec.png'],
    ['', 'https://api.hcnsec.cn', '/icons/series/hcnsec.png'],
    ['狼小嗷', '', '/icons/series/laolibuhuifei.ico'],
    ['', 'https://ai.laolibuhuifei.com/v1', '/icons/series/laolibuhuifei.ico']
  ]) {
    assert.equal(resolveModelSeriesIcon({ provider_name, provider_base_url }), icon);
  }
  assert.equal(resolveModelSeriesIcon({ provider_name: 'InferX' }), '/icons/series/inferx.svg');
  assert.equal(resolveModelSeriesIcon({ provider_base_url: 'https://api.inferx.ai' }), '/icons/series/inferx.svg');
  assert.equal(resolveModelSeriesIcon({ provider_name: '未知平台', provider_base_url: 'https://unknown.example' }), GENERIC_SERIES_ICON_URL);
});

test('显式系列无效时回退到模型名解析', () => {
  assert.equal(detectSeriesKey({ series: '', upstream_model_id: 'anthropic/claude-opus-5' }), 'claude');
  assert.equal(detectSeriesKey({ series: '未知系列', upstream_model_id: 'deepseek/deepseek-v4' }), 'deepseek');
});

test('系列索引兼容大小写并能解析模型图标', () => {
  const index = buildSeriesIndex([
    { name: 'GPT', icon_url: '/icons/series/gpt.svg' },
    { name: 'Claude', icon_url: '/icons/series/claude.svg' },
    { name: 'DeepSeek', icon_url: 'https://www.deepseek.com/favicon.ico' }
  ]);
  assert.equal(lookupSeriesIcon(index, 'openai/gpt-6'), '/icons/series/gpt.svg');
  assert.equal(lookupSeriesIcon(index, { series: 'CLAUDE' }), '/icons/series/claude.svg');
  assert.equal(lookupSeriesIcon(index, { upstream_model_id: 'deepseek/deepseek-v4' }), 'https://www.deepseek.com/favicon.ico');
});

test('attachModelSeriesIcons 为模型补充系列图标且不会清掉已解析结果', async () => {
  const models = [
    { upstream_model_id: 'anthropic/claude-sonnet-5', series: '' },
    { upstream_model_id: 'openai/gpt-6', series: '', series_icon_url: '/icons/series/gpt.svg' },
    { upstream_model_id: 'openrouter/auto-code', series: '' }
  ];
  await attachModelSeriesIcons({
    query: async () => ({ rows: [
      { name: 'Claude', icon_url: '/icons/series/claude.svg' },
      { name: 'GPT', icon_url: '/icons/series/gpt.svg' }
    ] })
  }, models);
  assert.equal(models[0].series_icon_url, '/icons/series/claude.svg');
  assert.equal(models[1].series_icon_url, '/icons/series/gpt.svg');
  assert.equal(models[2].series_icon_url, '/icons/series/openrouter.png');
});

test('平台兜底图标与通用图标可供无品牌模型使用', async () => {
  const models = [
    { upstream_model_id: 'openrouter/auto-code', provider_name: 'OpenRouter' },
    { upstream_model_id: 'stealth/ox-alpha', provider_name: 'OpenRouter' },
    { upstream_model_id: 'iceman-contributor-free', provider_name: 'OpenCode Go' },
    { upstream_model_id: 'auto/chat:free', provider_name: 'FreeAI.com' },
    { upstream_model_id: 'egg-alpha-004', provider_name: '基元律动' },
    { upstream_model_id: 'unknown-model', provider_name: '未知平台' }
  ];
  await attachModelSeriesIcons({ query: async () => ({ rows: [] }) }, models);
  assert.deepEqual(models.map(model => model.series_icon_url), [
    '/icons/series/openrouter.png',
    '/icons/series/anonymous-model.svg',
    '/icons/series/opencode.svg',
    '/icons/series/freeai.svg',
    '/icons/series/token-rhythm.png',
    '/icons/series/generic-model.svg'
  ]);
  assert.equal(resolvePlatformSeriesIcon({ provider_name: 'OpenRouter' }), '/icons/series/openrouter.png');
  assert.equal(resolvePlatformSeriesIcon({ upstream_model_id: 'stealth/ox-alpha', provider_name: 'stealth' }), '/icons/series/anonymous-model.svg');
});

test('共享规则与默认系列图标列表保持一致，且具体优先于平台和模型图标', () => {
  const rules = fs.readFileSync(path.join(__dirname, '../../public/js/model-series-rules.js'), 'utf8');
  const migration = fs.readFileSync(path.join(__dirname, '../db/migrations/base.js'), 'utf8');
  const model = { upstream_model_id: 'cat-jam-free', series_icon_url: '/icons/series/custom.svg', icon_url: '/icons/series/model.svg', provider_base_url: 'https://api.astrdark.cyou' };
  assert.equal(resolveModelSeriesIcon(model), '/icons/series/opencode.svg');
  for (const [name, icon] of DEFAULT_SERIES_ICON_ENTRIES) {
    assert.ok(rules.includes(`['${name}', '${icon}']`), `${name} 应在浏览器共享规则中声明`);
    assert.ok(migration.includes(`['${name}', '${icon}']`), `${name} 应在数据库默认系列中声明`);
  }
});

test('每个内置系列都能用完整模型身份解析到对应图标', () => {
  for (const [name, iconUrl] of DEFAULT_SERIES_ICON_ENTRIES) {
    const target = {
      id: `series-test-${name}`,
      name,
      series: name,
      model_series: name,
      upstream_model_id: '',
      provider_name: '',
      provider_base_url: ''
    };
    attachModelSeriesIconsInMemory([target]);
    assert.equal(target.series_icon_url, iconUrl, `${name} 应解析到自身图标`);
  }
});

test('仅保留 id/name 的裁剪对象无法做系列解析时会回退通用图标', () => {
  const target = { id: 'm-1', name: '模型一' };
  attachModelSeriesIconsInMemory([target]);
  assert.equal(target.series_icon_url, '/icons/series/generic-model.svg');
});

test('空系列的平台模型在无 series 表时仍解析到平台图标', () => {
  const models = [
    { id: 'free-1', series: '', upstream_model_id: 'auto/chat:free', provider_name: 'FreeAI.com', provider_base_url: 'https://freeai.com' },
    { id: 'free-2', series: '', upstream_model_id: 'cheaperinference/toolcall', provider_name: 'FreeAI.com' },
    { id: 'oc-1', series: '', upstream_model_id: 'iceman-contributor-free', provider_name: 'OpenCode Go', provider_base_url: 'https://opencode.ai' },
    { id: 'or-1', series: '', upstream_model_id: 'openrouter/auto-code', provider_name: 'OpenRouter', provider_base_url: 'https://openrouter.ai' },
    { id: 'tr-1', series: '', upstream_model_id: 'egg-alpha-004', provider_name: '基元律动', provider_base_url: 'https://tokenrhythm.studio' }
  ];
  attachModelSeriesIconsInMemory(models);
  assert.deepEqual(models.map(model => model.series_icon_url), [
    '/icons/series/freeai.svg',
    '/icons/series/freeai.svg',
    '/icons/series/opencode.svg',
    '/icons/series/openrouter.png',
    '/icons/series/token-rhythm.png'
  ]);
});

test('系列表查询失败时仍应用平台图标与通用兜底', async () => {
  const models = [
    { upstream_model_id: 'openrouter/auto-code', provider_name: 'OpenRouter' },
    { upstream_model_id: 'unknown-model', provider_name: '未知平台' },
    { upstream_model_id: 'unknown-model', provider_name: '未知平台', icon_url: '/icons/series/custom.svg' }
  ];
  await attachModelSeriesIcons({
    query: async () => { throw new Error('series table unavailable'); }
  }, models);
  assert.equal(models[0].series_icon_url, '/icons/series/openrouter.png');
  assert.equal(models[1].series_icon_url, '/icons/series/generic-model.svg');
  assert.equal(models[2].series_icon_url, '/icons/series/custom.svg');
});

test('已有合法系列图标不会被平台兜底覆盖，非法值会回退', async () => {
  const models = [
    { upstream_model_id: 'openrouter/auto-code', provider_name: 'OpenRouter', series_icon_url: '/icons/series/custom.svg' },
    { upstream_model_id: 'openrouter/auto-code', provider_name: 'OpenRouter', series_icon_url: 'javascript:alert(1)' }
  ];
  await attachModelSeriesIcons({ query: async () => ({ rows: [] }) }, models);
  assert.equal(models[0].series_icon_url, '/icons/series/custom.svg');
  assert.equal(models[1].series_icon_url, '/icons/series/openrouter.png');
});

test('平台兜底图标资源均存在', () => {
  for (const file of ['openrouter.png', 'opencode.svg', 'freeai.svg', 'token-rhythm.png', 'openlux.svg', 'astrdark.png', 'xiaorongtech.svg', 'hcnsec.png', 'laolibuhuifei.ico', 'inferx.svg', 'anonymous-model.svg', 'generic-model.svg']) {
    assert.ok(fs.existsSync(path.join(__dirname, '../../public/icons/series', file)), `缺少 ${file}`);
  }
});

test('系列默认图标均存在，且旧失效外链迁移会改为本地文件', () => {
  const source = fs.readFileSync(path.join(__dirname, '../db/migrations/base.js'), 'utf8');
  const entries = [...source.matchAll(/\['([^']+)', '\/icons\/series\/([^']+)'\]/g)];
  assert(entries.length >= 80, '应声明完整的默认系列图标');
  for (const [, name, file] of entries) {
    const asset = path.join(__dirname, '../../public/icons/series', file);
    assert.ok(fs.existsSync(asset), `${name} 对应的图标文件不存在: ${file}`);
  }
  const staleNames = ['Claude', 'GPT', 'Gemini', 'DeepSeek', 'GLM', 'MiniMax', 'Qwen', 'Xiaomi Mimo', 'hunyuan', 'OpenCode', 'CrewRouter'];
  for (const name of staleNames) {
    assert.ok(source.includes(`['${name}', '/icons/series/`), `${name} 应配置本地默认图标`);
  }
});

test('Qwen 与 Alibaba 系列顺序不影响模型图标归属', () => {
  for (const rows of [
    [
      { name: 'Alibaba', icon_url: '/icons/series/alibaba.svg' },
      { name: 'Qwen', icon_url: '/icons/series/qwen.svg' }
    ],
    [
      { name: 'Qwen', icon_url: '/icons/series/qwen.svg' },
      { name: 'Alibaba', icon_url: '/icons/series/alibaba.svg' }
    ]
  ]) {
    const index = buildSeriesIndex(rows);
    assert.equal(lookupSeriesIcon(index, 'qwen/qwen3.8-max'), '/icons/series/qwen.svg');
    assert.equal(lookupSeriesIcon(index, 'happywan'), '/icons/series/alibaba.svg');
    assert.equal(lookupSeriesIcon(index, 'wan3.0-video'), '/icons/series/alibaba.svg');
    assert.equal(lookupSeriesIcon(index, 'z-image-turbo'), '/icons/series/alibaba.svg');
  }
});

test('fillMissingModelSeries 只回填空值，不覆盖已有系列且不猜测无品牌模型', async () => {
  const updates = [];
  const db = {
    query: async (sql, params) => {
      if (/SELECT name FROM series/.test(sql)) {
        return { rows: [
          { name: 'Claude' },
          { name: 'Alibaba' }
        ] };
      }
      if (/UPDATE models SET series/.test(sql)) {
        updates.push(params);
        return { rowCount: 1 };
      }
      return { rows: [] };
    }
  };
  const models = [
    { id: '1', series: '', upstream_model_id: 'anthropic/claude-opus-5' },
    { id: '2', series: 'Custom', upstream_model_id: 'anthropic/claude-opus-5' },
    { id: '3', series: '', upstream_model_id: 'openrouter/auto-code' },
    { id: '4', series: '', upstream_model_id: 'z-image-turbo' }
  ];
  const changed = await fillMissingModelSeries(db, models);
  assert.equal(changed, 2);
  assert.deepEqual(updates, [
    ['Claude', '1'],
    ['Alibaba', '4']
  ]);
  assert.equal(models[1].series, 'Custom');
  assert.equal(models[2].series, '');
});

test('系列 SVG 使用固定可见颜色并为深色主题图标提供白色底板', () => {
  const dir = path.join(__dirname, '../../public/icons/series');
  for (const file of fs.readdirSync(dir).filter(name => name.endsWith('.svg'))) {
    const source = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.doesNotMatch(source, /currentColor/i, `${file} 不应依赖页面文字颜色`);
  }
  for (const file of ['kimi.svg', 'longcat.svg', 'reflection.svg', 'nex.svg', 'inferx.svg']) {
    const source = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.match(source, /<rect[^>]+fill="#ffffff"/i, `${file} 应包含白色底板`);
  }
  const anonymous = fs.readFileSync(path.join(dir, 'anonymous-model.svg'), 'utf8');
  assert.match(anonymous, /<rect[^>]+fill="#E2E8F0"/i, '匿名图标应有区别于通用占位图的底板');
});
