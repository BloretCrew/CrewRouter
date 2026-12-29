'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { nextRunAt } = require('../utils/shortcut-schedule');
const { normalizeTrigger, normalizeShortcutInput, normalizeAction } = require('../utils/shortcut-validation');
const { matchGatewayTrigger, buildGatewayContext, newWebhookToken, hashToken } = require('../utils/shortcut-triggers');
const { virtualModelRef, virtualModelIdFromRef, isVirtualModelRef } = require('../utils/virtual-models');

test('定时触发器：interval / daily / weekly / monthly 与非法配置', () => {
  const from = new Date('2026-12-23T00:00:00.000Z');
  const interval = nextRunAt({ type: 'interval', minutes: 15, timezone: 'UTC' }, from);
  assert.equal(interval.toISOString(), '2026-12-23T00:15:00.000Z');

  const daily = nextRunAt({ type: 'daily', time: '09:30', timezone: 'Asia/Shanghai' }, from);
  assert.ok(daily instanceof Date && daily.getTime() > from.getTime());

  const weekly = nextRunAt({ type: 'weekly', days: ['mon', 'wed'], time: '08:00', timezone: 'UTC' }, new Date('2026-12-23T00:00:00.000Z'));
  assert.ok(weekly instanceof Date && weekly.getUTCDay() === 3 && weekly.getUTCHours() === 8);

  const monthly = nextRunAt({ type: 'monthly', day_of_month: 1, time: '00:00', timezone: 'UTC' }, from);
  assert.equal(monthly.toISOString(), '2027-01-01T00:00:00.000Z');

  assert.equal(normalizeTrigger({ type: 'schedule', config: { type: 'weekly', days: [] } }).error, '每周触发至少选择一天');
  assert.match(normalizeTrigger({ type: 'schedule', config: { type: 'monthly', day_of_month: 40 } }).error, /1-31/);
});

test('触发器规范化：delivery 字段与虚拟模型唯一性', () => {
  const gw = normalizeTrigger({ type: 'gateway', config: { conditions: { keywords: '帮助, 测试' }, priority: 20, delivery: 'sidecar' } });
  assert.equal(gw.trigger.config.delivery, 'sidecar');
  assert.deepEqual(gw.trigger.config.conditions.keywords, ['帮助', '测试']);
  assert.equal(normalizeTrigger({ type: 'gateway', config: { conditions: {} } }).error, '网关条件至少需要一个条件');

  const vm = normalizeTrigger({ type: 'virtual_model', config: { name: '我的虚拟模型' } });
  assert.equal(vm.trigger.config.name, '我的虚拟模型');

  const dup = normalizeShortcutInput({
    name: 'x',
    config: { actions: [] },
    triggers: [{ type: 'virtual_model', config: {} }, { type: 'virtual_model', config: {} }],
  });
  assert.match(dup.error, /只能有一个虚拟模型触发器/);
});

test('草稿规范化：允许不完整名称、动作与触发器', () => {
  const draft = normalizeShortcutInput({
    name: '',
    config: { actions: [{ id: 'a1', type: 'generate', config: { model_id: '', prompt: '' } }] },
    triggers: [{ id: 'g1', type: 'gateway', config: { conditions: {} } }],
  }, { draft: true });
  assert.equal(draft.error, undefined);
  assert.equal(draft.shortcut.name, '');
  assert.equal(draft.shortcut.config.actions[0].config.model_id, '');
  assert.equal(draft.shortcut.triggers[0].config.conditions && typeof draft.shortcut.triggers[0].config.conditions, 'object');
  assert.equal(normalizeShortcutInput({ name: '', config: { actions: [] } }).error, '快捷指令名称不能为空');
  assert.match(normalizeAction({ type: 'generate', config: {} }).error, /生成模型/);
});

test('动作校验：未知类型与必要字段', () => {
  assert.match(normalizeAction({ type: 'nope' }).error, /未知动作类型/);
  assert.match(normalizeAction({ type: 'generate', config: {} }).error, /生成模型/);
  assert.match(normalizeAction({ type: 'http', config: { url: 'ftp://x' } }).error, /http/i);
  assert.match(normalizeAction({ type: 'notify', config: {} }).error, /通知内容/);
  assert.match(normalizeAction({ type: 'modify_request', config: {} }).error, /至少配置/);
  const ok = normalizeAction({ type: 'modify_request', config: { model: 'm1', temperature: 0.5 } });
  assert.equal(ok.action.config.model, 'm1');
});

test('网关条件匹配：模型 / 关键词 / 来源客户端 / 图片与 compact', () => {
  const ctx = buildGatewayContext({
    messages: [{ role: 'user', content: [{ type: 'text', text: '请帮我看看这张图' }, { type: 'image_url', image_url: { url: 'x' } }] }],
    reasoning_effort: 'high',
  }, { agent: 'claude_code' });
  assert.equal(matchGatewayTrigger({ conditions: { keywords: ['这张图'] } }, ctx, 'gpt-4o'), true);
  assert.equal(matchGatewayTrigger({ conditions: { keywords: ['不存在的词'] } }, ctx, 'gpt-4o'), false);
  assert.equal(matchGatewayTrigger({ conditions: { models: ['virtual/daily'] } }, ctx, 'virtual/daily'), true);
  assert.equal(matchGatewayTrigger({ conditions: { models: ['group/daily'] } }, ctx, 'virtual/daily'), true);
  assert.equal(matchGatewayTrigger({ conditions: { agents: ['claude_code'] } }, ctx, 'gpt-4o'), true);
  assert.equal(matchGatewayTrigger({ conditions: { images: true } }, ctx, 'gpt-4o'), true);
  assert.equal(matchGatewayTrigger({ conditions: { compact: true } }, ctx, 'gpt-4o'), false);
  assert.equal(matchGatewayTrigger({ conditions: { effort: 'high' } }, ctx, 'gpt-4o'), true);
});

test('虚拟模型引用与 Webhook 令牌', () => {
  assert.equal(virtualModelRef('daily'), 'virtual/daily');
  assert.equal(virtualModelIdFromRef('virtual/daily'), 'daily');
  assert.equal(virtualModelIdFromRef('group/legacy'), 'legacy');
  assert.equal(virtualModelIdFromRef('plain'), '');
  assert.equal(isVirtualModelRef('group/legacy'), true);
  const token = newWebhookToken();
  assert.match(token, /^crhk_/);
  assert.equal(hashToken(token).length, 64);
});
