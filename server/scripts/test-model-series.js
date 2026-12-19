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
  fillMissingModelSeries,
  resolvePlatformSeriesIcon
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
    '/icons/series/generic-model.svg',
    '/icons/series/opencode.svg',
    '/icons/series/freeai.svg',
    '/icons/series/token-rhythm.png',
    '/icons/series/generic-model.svg'
  ]);
  assert.equal(resolvePlatformSeriesIcon({ provider_name: 'OpenRouter' }), '/icons/series/openrouter.png');
  assert.equal(resolvePlatformSeriesIcon({ provider_name: 'stealth' }), '/icons/series/generic-model.svg');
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
  for (const file of ['openrouter.png', 'opencode.svg', 'freeai.svg', 'token-rhythm.png', 'generic-model.svg']) {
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
  for (const file of ['kimi.svg', 'longcat.svg', 'reflection.svg', 'nex.svg']) {
    const source = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.match(source, /<rect[^>]+fill="#ffffff"/i, `${file} 应包含白色底板`);
  }
});
