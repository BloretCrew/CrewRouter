'use strict';

// 用量页模型身份比对：归一化前缀/大小写/分隔符后比较，避免同一模型误报“不一致”。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadModelIdentity() {
  const source = fs.readFileSync(path.join(__dirname, '../../public/js/model-identity.js'), 'utf8');
  const context = { t: value => value };
  vm.createContext(context);
  return vm.runInContext(`${source}\n;ModelIdentity`, context);
}

test('normalizeModelName 去除供应商/路由前缀并统一大小写与分隔符', () => {
  const { normalizeModelName } = loadModelIdentity();
  assert.equal(normalizeModelName('group/auto-kimi-k3-2-flash'), normalizeModelName('auto-kimi-k3-2-flash'));
  assert.equal(normalizeModelName('workbuddy-ai/deepseek-v4.1-flash'), normalizeModelName('DeepSeek-V4-1-Flash'));
  assert.equal(normalizeModelName('  DeepSeek_Flash  '), normalizeModelName('deepseek-flash'));
  assert.equal(normalizeModelName('virtual/auto-1-fast'), normalizeModelName('auto-1-fast'));
  assert.equal(normalizeModelName(''), '');
  assert.equal(normalizeModelName(null), '');
});

test('status：前缀/大小写差异视为一致，真实不同模型仍标不一致', () => {
  const { status } = loadModelIdentity();
  assert.equal(status({ resolved_model: 'group/auto-kimi-k3-2-flash', response_model: 'auto-kimi-k3-2-flash' }).variant, 'success');
  assert.equal(status({ resolved_model: 'workbuddy-ai/deepseek-v4.1-flash', response_model: 'DeepSeek-V4.1-Flash' }).variant, 'success');
  assert.equal(status({ resolved_model: 'workbuddy-ai/deepseek-v4.1-flash', response_model: 'DeepSeek-Flash' }).variant, 'warning');
  assert.equal(status({ resolved_model: 'route-model', response_model: '' }).variant, 'neutral');
  assert.equal(status({ resolved_model: '', response_model: 'raw-v2' }).variant, 'neutral');
});
