'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { resolveModelQueueForRequest, markRequestModelBindingUsed, recordRequestModelBindingUse } = require('/data/CrewRouter/server/routes/gateway/model-queue');
const { ensureApiKeyRequestModelBindingsTable } = require('/data/CrewRouter/server/db/migrations/api-keys');

const apiUser = () => ({
  keyId: 42, modelQueue: ['default-model'], harnessModels: { codex: 'codex-model' },
  requestModelBindings: [
    { requestModelName: 'shared', harness: null, modelId: 'general-model' },
    { requestModelName: 'shared', harness: 'codex', modelId: 'codex-mapped-model' },
  ],
  modelAuthorization: { requestModelIds: ['general-model', 'codex-mapped-model'], deniedRequestModelBindings: [] },
});

 test('专用规则优先于通用规则，只标记实际获胜的映射', () => {
  for (const [body, headers, model, key] of [
    [{ model: 'SHARED' }, { 'x-crewrouter-client': 'codex' }, 'codex-mapped-model', '["codex","shared"]'],
    [{ model: 'shared' }, {}, 'general-model', '[null,"shared"]'],
  ]) {
    const resolved = resolveModelQueueForRequest(apiUser(), { body, headers });
    assert.equal(resolved.queue[0], model);
    assert.equal(resolved.requestModelBindingKey, key);
  }
 });

 test('权限拒绝、未匹配、harness/默认绑定及 Fusion/OAuth 路由都不是请求名命中', () => {
  const denied = apiUser();
  denied.modelAuthorization.deniedRequestModelBindings = ['["codex","shared"]'];
  assert.equal(resolveModelQueueForRequest(denied, {body:{model:'shared'}, headers:{'x-crewrouter-client':'codex'}}).mappingDenied, true);
  for (const [name, user, req, deniedMapping] of [
    ['未匹配', apiUser(), {body:{model:'other'}}, false],
    ['跳过映射', apiUser(), {body:{model:'shared'}, _skipRequestModelMapping:true}, false],
    ['OAuth', {...apiUser(), oauthAuthorizationId:7}, {body:{model:'shared'}}, false],
    ['策略覆盖', apiUser(), {body:{model:'shared'}, policyDecision:{modelQueueOverride:['x']}}, false],
  ]) {
    const resolved = resolveModelQueueForRequest(user, req);
    assert.equal(Boolean(resolved.mappingDenied), false, name);
    if (!deniedMapping) assert.equal(resolved.requestModelBindingKey, undefined, name);
  }
 });

 test('只更新获奖映射的 key/harness，不改同名其他规则', async () => {
  const queries = [], user = apiUser();
  await markRequestModelBindingUsed(user, '[null,"shared"]', { query: async (sql, values) => { queries.push({sql, values}); return {rows: []}; } });
  assert.match(queries[0].sql, /harness IS NOT DISTINCT FROM \$3/);
  assert.deepEqual(queries[0].values, [42, 'shared', null]);
  assert.ok(user.requestModelBindings[0].last_used_at);
  assert.equal(user.requestModelBindings[1].last_used_at, undefined);
 });

 test('写库或坏数据抛错不会阻断转发', async () => {
  for (const scenario of [
    {query: async () => { throw new Error('db unavailable'); }},
    {query: async () => { throw new Error('bad key'); }},
  ]) {
    assert.doesNotThrow(() => recordRequestModelBindingUse(apiUser(), {requestModelBindingKey:'["codex","shared"]'}, scenario));
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.doesNotThrow(() => recordRequestModelBindingUse(apiUser(), {requestModelBindingKey:'invalid'}, {query: async () => { throw new Error('x'); }}));
  await new Promise(resolve => setImmediate(resolve));
 });

 test('迁移从无时间列的旧表升级且可重复运行', async () => {
  const queries = [];
  const database = require('/data/CrewRouter/server/models/database');
  const originalQuery = database.pool.query;
  database.pool.query = async sql => { queries.push(sql); return {rows:[]}; };
  try {
    await ensureApiKeyRequestModelBindingsTable();
    await ensureApiKeyRequestModelBindingsTable();
  } finally { database.pool.query = originalQuery; }
  assert.equal(queries.filter(sql => sql.includes('ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ')).length, 2);
 });
