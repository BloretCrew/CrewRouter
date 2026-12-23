'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runShortcut, interpolate, compareCondition } = require('../utils/shortcut-runner');
const { resolveShortcutQueueForRequest, applyBodyPatch, sendShortcutResponse, isInterceptResult, extractOutputText } = require('../routes/gateway/shortcut-entry');

function fakeRunnerDb({ shortcuts = {}, triggers = {} } = {}) {
  const inserts = [];
  return {
    inserts,
    async query(sql, params = []) {
      if (/^INSERT INTO shortcut_runs/.test(sql.trim())) return { rows: [{ id: inserts.length + 1 }] };
      if (/^UPDATE shortcut_runs/.test(sql.trim())) return { rows: [] };
      if (/^INSERT INTO shortcut_run_steps/.test(sql.trim())) { inserts.push({ type: 'step', params }); return { rows: [] }; }
      if (/^SELECT \* FROM shortcuts WHERE id = \$1/.test(sql)) return { rows: shortcuts[params[0]] ? [shortcuts[params[0]]] : [] };
      if (/^SELECT \* FROM shortcut_triggers WHERE shortcut_id = \$1/.test(sql)) return { rows: triggers[params[0]] || [] };
      if (/FROM shortcuts s\s+JOIN shortcut_triggers t/.test(sql)) {
        const rows = Object.values(shortcuts)
          .map(s => {
            const tr = (triggers[s.id] || []).find(t => t.type === 'virtual_model');
            if (!tr) return null;
            return { ...s, trigger_id: tr.id, trigger_enabled: tr.enabled, trigger_name: tr.config?.name || '', trigger_description: tr.config?.description || '', trigger_icon: tr.config?.icon || '' };
          })
          .filter(Boolean);
        if (/WHERE s.id = \$1 AND s.user_id = \$2/.test(sql)) {
          return { rows: rows.filter(r => r.id === params[0] && Number(r.user_id) === Number(params[1])) };
        }
        return { rows };
      }
      if (/FROM models m/.test(sql)) return { rows: [] };
      if (/FROM usage_records/.test(sql)) return { rows: [] };
      if (/FROM shortcut_runtime_state/.test(sql)) return { rows: [] };
      return { rows: [] };
    },
  };
}

test('模板插值：变量、步骤输出与精确类型保留', () => {
  const ctx = {
    input: { text: '你好' },
    variables: { n: 3 },
    stepOutputs: new Map([['a1', { text: '第一步结果' }]]),
    lastOutput: { text: '最后' },
    trigger: { type: 'manual' },
  };
  assert.equal(interpolate(ctx, '{{input.text}} / {{vars.n}} / {{steps.a1.text}}'), '你好 / 3 / 第一步结果');
  assert.equal(interpolate(ctx, '{{vars.n}}'), 3);
  assert.equal(compareCondition(ctx, { value: '{{vars.n}}', op: 'gt', compare: 2 }), true);
  assert.equal(compareCondition(ctx, { value: '{{input.text}}', op: 'contains', compare: '你' }), true);
});

test('执行器：变量、条件分支、文本格式化与输出源（dry-run 不写库）', async () => {
  const db = fakeRunnerDb();
  const shortcut = {
    id: 's1',
    name: '测试',
    enabled: true,
    config: {
      actions: [
        { id: 'set', type: 'set_variable', config: { name: 'word', value: '世界' } },
        { id: 'fmt', type: 'format_text', config: { template: '你好，{{vars.word}}！输入：{{input.text}}' } },
        { id: 'cond', type: 'if', config: { condition: { value: '{{input.text}}', op: 'contains', compare: '测试' }, then: [{ id: 't1', type: 'format_text', config: { template: '命中' } }], else: [] } },
      ],
      output: { source: 'steps.fmt.text', format: 'text' },
      variables: { init: 'x' },
    },
  };
  const result = await runShortcut({ db, userId: 1, shortcut, input: { text: '这是测试' }, dryRun: true });
  assert.equal(result.output, '你好，世界！输入：这是测试');
  assert.equal(result.variables.word, '世界');
  assert.equal(result.variables.init, 'x');
  assert.equal(result.steps, 4);
});

test('执行器：modify_request 汇总请求改写，输出解析', async () => {
  const db = fakeRunnerDb();
  const shortcut = {
    id: 's2', name: '改写', enabled: true,
    config: {
      actions: [
        { id: 'm1', type: 'modify_request', config: { model: 'm2', system_append: '补充' } },
        { id: 'm2', type: 'modify_request', config: { temperature: 0.2 } },
      ],
      output: { format: 'json' },
    },
  };
  const result = await runShortcut({ db, userId: 1, shortcut, input: { text: 'x' }, dryRun: true });
  assert.deepEqual(result.requestPatch, { model: 'm2', system_append: '补充', temperature: 0.2 });
  assert.deepEqual(result.output, { patch: { temperature: 0.2 } });
});

test('执行器：真实运行写入运行与步骤记录', async () => {
  const db = fakeRunnerDb();
  const shortcut = {
    id: 's3', name: '记录', enabled: true,
    config: { actions: [{ id: 'f', type: 'format_text', config: { template: 'hi {{input.text}}' } }], output: {} },
  };
  const result = await runShortcut({ db, userId: 1, shortcut, input: { text: 'a' } });
  assert.equal(result.runId, 1);
  assert.equal(result.output, 'hi a');
  assert.equal(db.inserts.filter(x => x.type === 'step').length, 1);
});

test('网关队列展开：virtual/<id> 与旧 group/<id> 展开为路由成员，越权保持原值', async () => {
  const shortcutCfg = {
    version: 1,
    actions: [
      { id: 'route', type: 'route', config: { routing: 'order', members: [{ model_id: 'm1', enabled: true, weight: 1 }], rules: [], classifier: '', template: '' } },
    ],
    output: {},
  };
  const shortcuts = { d1: { id: 'd1', user_id: 1, name: '日常', description: '', icon: '', enabled: true, config: shortcutCfg } };
  const triggers = { d1: [{ id: 'vm-d1', shortcut_id: 'd1', type: 'virtual_model', enabled: true, config: { name: '日常模型' }, created_at: new Date() }] };
  const db = fakeRunnerDb({ shortcuts, triggers });
  // 模拟目录包含 m1
  const origQuery = db.query.bind(db);
  db.query = async (sql, params) => {
    if (/FROM models m/.test(sql)) {
      return { rows: [{ id: 'm1', name: 'M1', provider: 'p1', upstream_model_id: 'm1', enabled: true, series: 's', release_date: '2026-01-01', reasoning: null, supports_images: null, provider_row_id: 'p1', provider_name: 'P1', provider_enabled: true, billing_kind: '', models_dev_provider_id: '' }] };
    }
    return origQuery(sql, params);
  };

  const req = { body: { model: 'virtual/d1', messages: [{ role: 'user', content: 'hi' }] }, headers: {}, apiUser: { userId: 1, keyId: 7 } };
  const resolved = await resolveShortcutQueueForRequest(req, { queue: ['virtual/d1', 'plain-model'], requestSource: 'unknown' }, { db });
  assert.deepEqual(resolved.queue, ['m1', 'plain-model']);

  const reqLegacy = { body: { model: 'group/d1', messages: [{ role: 'user', content: 'hi' }] }, headers: {}, apiUser: { userId: 1, keyId: 7 } };
  const resolvedLegacy = await resolveShortcutQueueForRequest(reqLegacy, { queue: ['group/d1'] }, { db });
  assert.deepEqual(resolvedLegacy.queue, ['m1']);

  const reqOther = { body: { model: 'virtual/d1', messages: [{ role: 'user', content: 'hi' }] }, headers: {}, apiUser: { userId: 2, keyId: 8 } };
  const resolvedOther = await resolveShortcutQueueForRequest(reqOther, { queue: ['virtual/d1'] }, { db });
  assert.deepEqual(resolvedOther.queue, ['virtual/d1']);
});

test('网关响应适配：OpenAI / Anthropic / Responses / Gemini 与请求改写', () => {
  const makeRes = () => {
    const out = { statusCode: 0, headers: {}, body: null, chunks: [], ended: false };
    return {
      out,
      status(code) { out.statusCode = code; return this; },
      setHeader(k, v) { out.headers[k.toLowerCase()] = v; },
      write(chunk) { out.chunks.push(String(chunk)); },
      end() { out.ended = true; },
      json(body) { out.body = body; },
    };
  };
  for (const protocol of ['openai', 'anthropic', 'responses', 'gemini']) {
    const res = makeRes();
    sendShortcutResponse({ body: { stream: false } }, res, { text: 'hello' }, { protocol, requestedModel: 'virtual/a' });
    assert.equal(res.out.statusCode, 200);
    assert.ok(res.out.body, `${protocol} json body`);
  }
  const streamRes = makeRes();
  sendShortcutResponse({ body: { stream: true } }, streamRes, { text: 'hello' }, { protocol: 'openai' });
  assert.match(streamRes.out.chunks.join(''), /data: \[DONE\]/);

  const body = { messages: [{ role: 'user', content: 'hi' }] };
  applyBodyPatch(body, { system_append: 'SYS', temperature: 0.3, max_tokens: 50 }, 'openai');
  assert.equal(body.messages[0].role, 'system');
  assert.equal(body.temperature, 0.3);
  assert.equal(body.max_tokens, 50);

  assert.equal(isInterceptResult({ output: 'ok' }, { config: {} }), true);
  assert.equal(isInterceptResult({ output: { members: ['m1'] }, queue: ['m1'] }, { config: {} }), false);
  assert.equal(extractOutputText({ text: 'abc' }), 'abc');
});
