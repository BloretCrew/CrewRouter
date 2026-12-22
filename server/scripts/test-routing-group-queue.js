'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveRoutingGroupsForRequest, sessionKeyForRequest } = require('../routes/gateway/routing-group-queue');
const { resolveModelQueueForRequest } = require('../routes/gateway/model-queue');
const { clearTurnLocks, resetStrategyState } = require('../utils/routing-groups');

function fakeDb(catalogRows, groups = {}) {
  const updates = [];
  return {
    updates,
    async query(sql, params) {
      if (/FROM models m/.test(sql)) return { rows: catalogRows };
      if (/SELECT \* FROM routing_groups WHERE id = \$1/.test(sql)) {
        return { rows: groups[params[0]] ? [groups[params[0]]] : [] };
      }
      if (/FROM usage_records/.test(sql)) return { rows: [] };
      if (/UPDATE routing_groups/.test(sql)) {
        const cur = (groups[params[0]]?.rotate_cursor || 0) + 1;
        updates.push(params);
        return { rows: [{ rotate_cursor: cur }] };
      }
      return { rows: [] };
    },
  };
}

const CATALOG_ROWS = [
  { id: 'm-strong', name: 'Kimi K3.1 Pro', provider: 'p1', upstream_model_id: 'kimi-k3.1-pro', enabled: true, series: 'kimi',
    output_price_per_1k_tokens: 0.01, reference_output_price_per_1k_tokens: 0, release_date: '2026-06-01', reasoning: null, supports_images: true,
    provider_row_id: 'p1', provider_name: 'Plan 厂商', provider_enabled: true, billing_kind: 'plan', models_dev_provider_id: '' },
  { id: 'm-flash', name: 'DeepSeek V4 Flash', provider: 'p2', upstream_model_id: 'deepseek-v4-flash', enabled: true, series: 'deepseek',
    output_price_per_1k_tokens: 0.0006, reference_output_price_per_1k_tokens: 0, release_date: '2026-03-01', reasoning: null, supports_images: false,
    provider_row_id: 'p2', provider_name: '按量厂商', provider_enabled: true, billing_kind: 'payg', models_dev_provider_id: '' },
];

const GROUPS = {
  g1: {
    id: 'g1', user_id: 1, name: '智能分流', note: '', enabled: true, routing: 'order',
    members: [{ model_id: 'm-strong', enabled: true, weight: 1 }, { model_id: 'm-flash', enabled: true, weight: 1 }],
    rules: [{ use: 'm-flash', compact: true }, { use: 'm-strong', images: true }], classifier_model_id: '', template: '', rotate_cursor: 0,
  },
  g2: {
    id: 'g2', user_id: 2, name: '别人的组', note: '', enabled: true, routing: 'order',
    members: [{ model_id: 'm-strong', enabled: true, weight: 1 }], rules: [], classifier_model_id: '', template: '', rotate_cursor: 0,
  },
};

function chatReq(model, body = { messages: [{ role: 'user', content: 'hi' }] }) {
  return { body: { model, ...body }, headers: {} };
}

test('队列展开：group/<id> 展开为有序成员，普通模型保持原位', async () => {
  clearTurnLocks();
  resetStrategyState();
  const db = fakeDb(CATALOG_ROWS, GROUPS);
  const req = chatReq('group/g1', {
    messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'x' } }] }],
  });
  req.apiUser = { userId: 1, keyId: 7 };
  const resolved = await resolveRoutingGroupsForRequest(req, { queue: ['group/g1', 'plain-model'], requestSource: 'unknown' }, { db });
  assert.deepEqual(resolved.queue, ['m-strong', 'm-flash', 'plain-model']);
  assert.equal(req._routingGroupMeta.groupId, 'g1');
  assert.equal(req._routingGroupMeta.rule, 2);
  assert.equal(req._routingGroupMeta.requested_ref, 'group/g1');
  assert.equal(req._routingGroupMemberMeta['m-strong'].groupId, 'g1');
});

test('队列展开：无权限/不存在的组保留原值；其他用户的组不展开', async () => {
  const db = fakeDb(CATALOG_ROWS, GROUPS);
  const req1 = chatReq('group/missing');
  req1.apiUser = { userId: 1, keyId: 7 };
  const r1 = await resolveRoutingGroupsForRequest(req1, { queue: ['group/missing'] }, { db });
  assert.deepEqual(r1.queue, ['group/missing']);
  assert.equal(req1._routingGroupMeta, undefined);

  const req2 = chatReq('group/g2');
  req2.apiUser = { userId: 1, keyId: 7 };
  const r2 = await resolveRoutingGroupsForRequest(req2, { queue: ['group/g2'] }, { db });
  assert.deepEqual(r2.queue, ['group/g2']);
});

test('队列展开：组被禁用时不展开', async () => {
  const db = fakeDb(CATALOG_ROWS, { g1: { ...GROUPS.g1, enabled: false } });
  const req = chatReq('group/g1');
  req.apiUser = { userId: 1, keyId: 7 };
  const r = await resolveRoutingGroupsForRequest(req, { queue: ['group/g1'] }, { db });
  assert.deepEqual(r.queue, ['group/g1']);
});

test('队列展开：没有 group/ 项时原样返回（不触发 DB）', async () => {
  let queried = 0;
  const db = { async query() { queried += 1; return { rows: [] }; } };
  const req = chatReq('plain-model');
  req.apiUser = { userId: 1, keyId: 7 };
  const resolved = { queue: ['plain-model'] };
  const out = await resolveRoutingGroupsForRequest(req, resolved, { db });
  assert.equal(out, resolved);
  assert.equal(queried, 0);
});

test('队列展开：rotate 策略按组游标轮转', async () => {
  resetStrategyState();
  const db = fakeDb(CATALOG_ROWS, { g1: { ...GROUPS.g1, routing: 'rotate', rules: [], rotate_cursor: 0 } });
  const first = [];
  for (let i = 0; i < 3; i++) {
    const req = chatReq('group/g1');
    req.apiUser = { userId: 1, keyId: 7 };
    const r = await resolveRoutingGroupsForRequest(req, { queue: ['group/g1'] }, { db });
    first.push(r.queue[0]);
  }
  assert.deepEqual(first, ['m-flash', 'm-strong', 'm-flash']);
});

test('队列展开：请求名映射到组时同样展开（resolveModelQueueForRequest 输出）', async () => {
  clearTurnLocks();
  const db = fakeDb(CATALOG_ROWS, GROUPS);
  const req = chatReq('fast');
  req.apiUser = {
    userId: 1,
    keyId: 7,
    modelQueue: [],
    requestModelBindings: [{ requestModelName: 'fast', harness: null, modelId: 'group/g1' }],
    modelAuthorization: { requestModelIds: [], deniedRequestModelBindings: [] },
    signature: { enabled: false },
  };
  const base = resolveModelQueueForRequest(req.apiUser, req);
  assert.deepEqual(base.queue, ['group/g1']);
  const resolved = await resolveRoutingGroupsForRequest(req, base, { db });
  assert.deepEqual(resolved.queue, ['m-strong', 'm-flash']);
  assert.equal(resolved.requestModelOverride, true);
});

test('会话键：从头部/体部提取 logicalSessionKey（无会话信息时为空）', () => {
  const plain = sessionKeyForRequest({ body: { messages: [{ role: 'user', content: 'hi' }] }, headers: {} }, 'unknown');
  assert.equal(plain, '');
  const withSession = sessionKeyForRequest({
    body: { session_id: 'sess-abc-123', messages: [{ role: 'user', content: 'hi' }] },
    headers: {},
  }, 'claude_code');
  assert.ok(withSession.includes('sess') || withSession.length > 0);
});
