'use strict';

// 路由组用户 API 的隔离测试：真实路由 + 真实校验/模板/展开逻辑，DB 与鉴权 mock。
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const express = require('express');

const noop = () => {};
const asyncNoop = async () => {};

const state = { groups: [], models: [], providers: [], nextUserId: 1 };

const CATALOG_MODELS = [
  { id: 'm-strong', name: 'Kimi K3.1 Pro', provider: 'p1', upstream_model_id: 'kimi-k3.1-pro', enabled: true, series: 'kimi',
    output_price_per_1k_tokens: 0.01, reference_output_price_per_1k_tokens: 0, release_date: '2026-06-01', reasoning: null, supports_images: true },
  { id: 'm-flash', name: 'DeepSeek V4 Flash', provider: 'p2', upstream_model_id: 'deepseek-v4-flash', enabled: true, series: 'deepseek',
    output_price_per_1k_tokens: 0.0006, reference_output_price_per_1k_tokens: 0, release_date: '2026-03-01', reasoning: null, supports_images: false },
];
const CATALOG_PROVIDERS = [
  { id: 'p1', name: 'Plan 厂商', billing_kind: 'plan', models_dev_provider_id: '' },
  { id: 'p2', name: '按量厂商', billing_kind: 'payg', models_dev_provider_id: '' },
];

function catalogRows() {
  return CATALOG_MODELS.map(m => {
    const p = CATALOG_PROVIDERS.find(x => x.id === m.provider);
    return {
      ...m,
      provider_row_id: p.id,
      provider_name: p.name,
      provider_enabled: true,
      billing_kind: p.billing_kind,
      models_dev_provider_id: p.models_dev_provider_id,
    };
  });
}

const pool = {
  async query(sql, params = []) {
    if (/FROM models m/.test(sql)) return { rows: catalogRows() };
    if (/SELECT \* FROM routing_groups WHERE id = \$1/.test(sql)) {
      return { rows: state.groups.filter(g => g.id === params[0]) };
    }
    if (/SELECT \* FROM routing_groups WHERE user_id = \$1 OR user_id IS NULL/.test(sql)) {
      return { rows: state.groups.filter(g => g.user_id == null || Number(g.user_id) === Number(params[0])) };
    }
    if (/SELECT id, name FROM routing_groups WHERE user_id = \$1 OR user_id IS NULL/.test(sql)) {
      return { rows: state.groups.filter(g => g.user_id == null || Number(g.user_id) === Number(params[0])) };
    }
    if (/^INSERT INTO routing_groups/.test(sql.trim())) {
      const [id, userId, name, note, enabled, routing, members, rules, classifier, template] = params;
      state.groups.push({
        id, user_id: userId, name, note, enabled, routing,
        members: JSON.parse(members), rules: JSON.parse(rules),
        classifier_model_id: classifier, template, rotate_cursor: 0,
        created_at: new Date(), updated_at: new Date(),
      });
      return { rows: [] };
    }
    if (/^UPDATE routing_groups/.test(sql.trim())) {
      const [id, name, note, enabled, routing, members, rules, classifier, template] = params;
      const g = state.groups.find(x => x.id === id);
      if (g) Object.assign(g, { name, note, enabled, routing, members: JSON.parse(members), rules: JSON.parse(rules), classifier_model_id: classifier, template });
      return { rows: [] };
    }
    if (/^DELETE FROM routing_groups/.test(sql.trim())) {
      state.groups = state.groups.filter(x => x.id !== params[0]);
      return { rows: [] };
    }
    if (/FROM usage_records/.test(sql)) return { rows: [] };
    if (/UPDATE routing_groups SET rotate_cursor/.test(sql)) return { rows: [{ rotate_cursor: 1 }] };
    return { rows: [] };
  },
};

const mocks = new Map();
const mock = (relative, exports) => mocks.set(path.resolve(__dirname, '..', relative), exports);
mock('models/database.js', { pool });
mock('logger.js', { info: noop, warn: noop, error: noop, debug: noop, stream: noop });
mock('middleware/auth.js', { requireAuth: (req, _res, next) => { req.authUser = { id: state.currentUser || 1 }; next(); } });
mock('utils/audit-log.js', { ACTIONS: { ROUTING_GROUP_CREATE: 'x', ROUTING_GROUP_UPDATE: 'x', ROUTING_GROUP_DELETE: 'x' }, auditMiddleware: () => (_req, _res, next) => next(), logAction: asyncNoop });
mock('utils/model-series.js', { attachModelSeriesIcons: asyncNoop });
mock('utils/request-source.js', { HARNESS_SOURCES: ['claude_code', 'codex'], sourceLabel: id => id });
mock('utils/routing-group-classifier.js', { classifyIntent: async () => ({ intent: '', classifier: '' }) });

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  const resolved = Module._resolveFilename(request, parent, isMain);
  if (mocks.has(resolved)) return mocks.get(resolved);
  return originalLoad.call(this, request, parent, isMain);
};

const { router } = require('../routes/user/routing-groups');

async function main() {
  const app = express();
  app.use(express.json());
  app.use('/api/user', router);
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  try {
    // GET: 模板与目录
    let r = await call('GET', '/api/user/routing-groups');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.templates.length, 6);
    assert.ok(r.body.templates.find(x => x.kind === 'smart' && x.group));
    assert.ok(r.body.templates.find(x => x.kind === 'plan' && x.group));
    assert.ok(r.body.templates.find(x => x.kind === 'even' && x.need === 'providers' && !x.group));
    assert.equal(r.body.catalog.length, 2);
    assert.ok(r.body.template_needs.providers.includes('{name}'));
    assert.ok(Array.isArray(r.body.agents));

    // POST 从模板创建
    r = await call('POST', '/api/user/routing-groups', { fromTemplate: 'smart' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.success, true);
    assert.equal(r.body.group.template, 'smart');
    assert.equal(r.body.group.following, true);
    assert.equal(r.body.group.members.length, 2);
    const smartId = r.body.group.id;
    assert.equal(r.body.group.ref, `group/${smartId}`);

    // 再建一次：名称/id 不覆盖，自动加编号
    r = await call('POST', '/api/user/routing-groups', { fromTemplate: 'smart' });
    assert.equal(r.status, 200);
    assert.notEqual(r.body.group.id, smartId);

    // POST 直接保存
    r = await call('POST', '/api/user/routing-groups', {
      group: {
        name: '我的手动组',
        routing: 'rotate',
        members: ['m-strong', 'm-flash'],
        rules: [{ use: 'm-flash', compact: true }],
        classifier: '',
      },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.group.routing, 'rotate');
    const manualId = r.body.group.id;

    // 校验失败
    r = await call('POST', '/api/user/routing-groups', { group: { name: '', members: ['m-strong'] } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /名称/);
    r = await call('POST', '/api/user/routing-groups', { group: { name: 'x', members: ['nope'] } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /不可用|不存在/);
    r = await call('POST', '/api/user/routing-groups', { group: { name: 'x', members: ['m-strong'], rules: [{ use: 'm-flash', compact: true }] } });
    assert.equal(r.status, 400);

    // PUT 修改模板跟随组：改名不脱离
    r = await call('PUT', `/api/user/routing-groups/${smartId}`, {
      group: {
        name: '改名后的智能组',
        routing: 'order',
        members: [{ model_id: 'm-strong', enabled: true, weight: 1 }, { model_id: 'm-flash', enabled: true, weight: 1 }],
        rules: state.groups.find(g => g.id === smartId).rules,
        classifier: state.groups.find(g => g.id === smartId).classifier_model_id,
        template: 'smart',
      },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.group.template, 'smart');
    assert.equal(r.body.group.following, true);

    // PUT 改动路由：脱离模板跟随
    r = await call('PUT', `/api/user/routing-groups/${smartId}`, {
      group: { name: '改名后的智能组', routing: 'rotate', members: ['m-strong', 'm-flash'], rules: [], template: 'smart' },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.group.template, '');
    assert.equal(r.body.group.following, false);

    // 预览：不落库、返回顺序
    r = await call('POST', '/api/user/routing-groups/preview', {
      group: { name: 'preview', routing: 'order', members: ['m-strong', 'm-flash'], rules: [{ use: 'm-flash', compact: true }] },
      sample: { messages: [{ role: 'user', content: 'plain' }] },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.members.map(m => m.model_id), ['m-strong', 'm-flash']);
    assert.equal(r.body.members[0].name, 'Kimi K3.1 Pro');
    assert.equal(r.body.members[0].series, 'kimi');
    assert.equal(r.body.meta.rule, 0);

    // 无权访问其他用户的组
    state.groups.push({ id: 'other', user_id: 2, name: '别人的', note: '', enabled: true, routing: 'order', members: [{ model_id: 'm-strong', enabled: true, weight: 1 }], rules: [], classifier_model_id: '', template: '', rotate_cursor: 0 });
    r = await call('PUT', '/api/user/routing-groups/other', { group: { name: 'x', members: ['m-strong'] } });
    assert.equal(r.status, 403);

    // 删除
    r = await call('DELETE', `/api/user/routing-groups/${manualId}`);
    assert.equal(r.status, 200);
    assert.ok(!state.groups.some(g => g.id === manualId));
    r = await call('DELETE', '/api/user/routing-groups/missing');
    assert.equal(r.status, 404);

    console.log('routing groups routes: ok');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => { Module._load = originalLoad; });
