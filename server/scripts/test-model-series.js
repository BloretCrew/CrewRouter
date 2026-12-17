'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  detectSeriesKey,
  buildSeriesIndex,
  lookupSeriesIcon,
  attachModelSeriesIcons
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
  assert.equal(models[2].series_icon_url, '');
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
