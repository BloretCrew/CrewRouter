'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runShortcut, interpolate, compareCondition, redactValue } = require('../utils/shortcut-runner');
const { resetRuntimeState } = require('../utils/shortcut-action-handlers');

function fakeDb({ secrets = {}, models = [] } = {}) {
  const state = new Map();
  const steps = [];
  const runs = [];
  const artifacts = [];
  let runSeq = 0;
  const secretValue = Object.values(secrets)[0] || '';
  return {
    state, steps, runs, artifacts, secretValue,
    async query(sql, params = []) {
      const s = sql.trim();
      if (/^INSERT INTO shortcut_runs/.test(s)) {
        runSeq += 1;
        runs.push({ id: runSeq, params });
        return { rows: [{ id: runSeq }] };
      }
      if (/^UPDATE shortcut_runs/.test(s)) return { rows: [] };
      if (/^INSERT INTO shortcut_run_steps/.test(s)) { steps.push({ params }); return { rows: [] }; }
      if (/^INSERT INTO shortcut_run_artifacts/.test(s)) { artifacts.push(params); return { rows: [] }; }
      if (/^INSERT INTO shortcut_state/.test(s)) {
        const key = `${params[0]}|${params[1]}`;
        let value = params[2];
        try { value = JSON.parse(value); } catch (_) { /* keep */ }
        state.set(key, { value, ttl: params[3] });
        return { rows: [] };
      }
      if (/^SELECT value, expires_at FROM shortcut_state/.test(s)) {
        const row = state.get(`${params[0]}|${params[1]}`);
        return { rows: row ? [{ value: row.value, expires_at: null }] : [] };
      }
      if (/^DELETE FROM shortcut_state/.test(s)) { state.delete(`${params[0]}|${params[1]}`); return { rows: [] }; }
      if (/FROM shortcut_secrets/.test(s)) {
        const value = secrets[params[2]];
        return { rows: value ? [{ value_encrypted: value }] : [] };
      }
      if (/FROM models m/.test(s)) return { rows: models };
      if (/FROM shortcut_runtime_state/.test(s)) return { rows: [] };
      if (/FROM usage_records/.test(s)) return { rows: [] };
      return { rows: [] };
    },
  };
}

function shortcut(actions, extra = {}) {
  return {
    id: extra.id || 's1',
    name: extra.name || 'test',
    enabled: true,
    config: { version: 1, variables: extra.variables || {}, actions, output: extra.output || { source: '', format: 'auto' }, ...(extra.limits ? { limits: extra.limits } : {}) },
  };
}

async function runRaw(db, action, { input = null, dryRun = true, deps = null } = {}) {
  const sc = shortcut([action], { output: { source: `steps.${action.id}`, format: 'json' } });
  return (await runShortcut({ db, userId: 1, shortcut: sc, input, dryRun, deps })).output;
}

test('表达式：管道过滤器、内置变量与类型保留', () => {
  const ctx = {
    input: { text: '  Hello World  ' },
    variables: { n: 3, items: [1, 2, 3], obj: { a: 1, b: 2 }, s: 'x,y,z' },
    stepOutputs: new Map([['a1', { text: 'step' }]]),
    lastOutput: { text: 'last' },
    trigger: { type: 'manual' },
  };
  assert.equal(interpolate(ctx, '{{input.text | trim | upper | truncate:8}}'), 'HELLO W…');
  assert.equal(interpolate(ctx, '{{vars.items | length}}'), 3);
  assert.equal(interpolate(ctx, '{{vars.n | add:2}}'), 5);
  assert.equal(interpolate(ctx, '{{vars.obj | keys | join:","}}'), 'a,b');
  assert.equal(interpolate(ctx, '{{vars.s | split:"," | last}}'), 'z');
  assert.equal(interpolate(ctx, '{{vars.n}}'), 3);
  assert.equal(interpolate(ctx, '{{missing | default:"fallback"}}'), 'fallback');
  assert.equal(interpolate(ctx, '{{vars.items | sum}}'), 6);
  assert.ok(typeof interpolate(ctx, '{{now}}') === 'string');
  assert.equal(compareCondition(ctx, { all: [{ value: '{{vars.n}}', op: 'gt', compare: 2 }, { value: '{{input.text}}', op: 'contains', compare: 'Hello' }] }), true);
  assert.equal(compareCondition(ctx, { any: [{ value: '{{vars.n}}', op: 'lt', compare: 2 }, { value: '{{vars.n}}', op: 'equals', compare: '3' }] }), true);
});

test('数据动作：JSON、文本、日期、数组、数学、编码、产物与文档', async () => {
  const db = fakeDb();
  const sc = shortcut([
    { id: 'j', type: 'json_extract', config: { source: '{{input.json}}', path: 'a.b[1]', default: null, expand: false } },
    { id: 't', type: 'text_transform', config: { text: '<p>Hello <b>World</b></p>', operation: 'strip_html' } },
    { id: 'r', type: 'text_transform', config: { text: 'abc123', operation: 'regex_replace', pattern: '\\d+', flags: 'g', replace: '#' } },
    { id: 'd', type: 'date_time', config: { operation: 'add', value: '2026-01-01T00:00:00.000Z', amount: 2, unit: 'days', format: 'YYYY-MM-DD' } },
    { id: 'a', type: 'array_ops', config: { input: '[3,1,2,1]', operation: 'unique', field: '', separator: ',', limit: 0 } },
    { id: 'm', type: 'math', config: { expression: '(1+2)*3/2', precision: 2 } },
    { id: 'h', type: 'encode_hash', config: { operation: 'sha256', value: 'abc' } },
    { id: 'u', type: 'encode_hash', config: { operation: 'uuid', value: '' } },
    { id: 'f', type: 'artifact_write', config: { name: 'out.txt', mime: 'text/plain', content: 'hello', encoding: 'utf8' } },
    { id: 'doc', type: 'document_extract', config: { source: '', filename: '', mime: '', text: 'doc text' } },
    { id: 'url', type: 'read_url', config: { url: 'https://example.com', method: 'GET', headers: {}, max_bytes: 65536, strip_html: true } },
  ], { output: { source: '', format: 'json' } });
  const result = await runShortcut({ db, userId: 1, shortcut: sc, input: { json: '{"a":{"b":[10,20]}}' }, dryRun: true });
  assert.equal(result.steps, 11);
  assert.equal(result.output.preview, true);
  assert.equal(db.artifacts.length, 0);
  // 单独验证每一步结果
  const single = async (action, input = {}) => runRaw(db, action, { input, dryRun: true });
  assert.equal((await single({ id: 'j', type: 'json_extract', config: { source: '{{input.json}}', path: 'a.b[1]', default: null, expand: false } }, { json: '{"a":{"b":[10,20]}}' })).value, 20);
  assert.equal((await single({ id: 't', type: 'text_transform', config: { text: '<p>Hello <b>World</b></p>', operation: 'strip_html' } })).text, 'Hello World');
  assert.equal((await single({ id: 'r', type: 'text_transform', config: { text: 'abc123', operation: 'regex_replace', pattern: '\\d+', flags: 'g', replace: '#' } })).text, 'abc#');
  assert.equal((await single({ id: 'd', type: 'date_time', config: { operation: 'add', value: '2026-01-01T00:00:00.000Z', amount: 2, unit: 'days', format: 'YYYY-MM-DD' } })).formatted, '2026-01-03');
  assert.deepEqual((await single({ id: 'a', type: 'array_ops', config: { input: '[3,1,2,1]', operation: 'unique', field: '', separator: ',', limit: 0 } })).value, [3, 1, 2]);
  assert.equal((await single({ id: 'm', type: 'math', config: { expression: '(1+2)*3/2', precision: 2 } })).value, 4.5);
  assert.equal((await single({ id: 'h', type: 'encode_hash', config: { operation: 'sha256', value: 'abc' } })).value, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.match((await single({ id: 'u', type: 'encode_hash', config: { operation: 'uuid', value: '' } })).value, /^[0-9a-f-]{36}$/);
  assert.equal((await single({ id: 'doc', type: 'document_extract', config: { source: '', filename: '', mime: '', text: 'doc text' } })).text, 'doc text');
  assert.equal((await single({ id: 'url', type: 'read_url', config: { url: 'https://example.com', method: 'GET', headers: {}, max_bytes: 65536, strip_html: true } })).preview, true);
  assert.deepEqual((await single({ id: 'f', type: 'artifact_write', config: { name: 'out.txt', mime: 'text/plain', content: 'hello', encoding: 'utf8' } })).file, { name: 'out.txt', mime: 'text/plain', preview: true });
});

test('流程控制：switch / loop / parallel / retry / try_catch / return / if 组合', async () => {
  const db = fakeDb();
  const sw = shortcut([
    { id: 'sw', type: 'switch', config: { value: '{{input.kind}}', cases: [{ match: 'a', actions: [{ id: 'fa', type: 'format_text', config: { template: 'A' } }] }], default: [{ id: 'fd', type: 'format_text', config: { template: 'D' } }] } },
  ]);
  assert.equal((await runRaw(db, sw.config.actions[0], { input: { kind: 'a' } })).output.text, 'A');
  assert.equal((await runRaw(db, sw.config.actions[0], { input: { kind: 'z' } })).output.text, 'D');

  const loop = shortcut([
    { id: 'lp', type: 'loop', config: { items: '{{input.items}}', count: 0, max_iterations: 10, concurrency: 1, actions: [{ id: 'f', type: 'format_text', config: { template: 'item-{{vars.index}}-{{vars.item}}' } }] } },
  ]);
  const loopRes = await runRaw(db, loop.config.actions[0], { input: { items: ['x', 'y'] } });
  assert.equal(loopRes.count, 2);
  assert.deepEqual(loopRes.items.map(x => x.text), ['item-0-x', 'item-1-y']);

  const par = shortcut([
    { id: 'p', type: 'parallel', config: { max_concurrency: 2, branches: [
      { id: 'b1', actions: [{ id: 'f1', type: 'format_text', config: { template: 'one' } }] },
      { id: 'b2', actions: [{ id: 'f2', type: 'format_text', config: { template: 'two' } }] },
    ] } },
  ]);
  const parRes = await runRaw(db, par.config.actions[0]);
  assert.equal(parRes.results.b1.text, 'one');
  assert.equal(parRes.results.b2.text, 'two');

  let attempts = 0;
  const retry = shortcut([
    { id: 'rt', type: 'retry', config: { max_attempts: 3, backoff_ms: 0, actions: [{ id: 'mcp', type: 'mcp_tool', config: { server: '', tool: 'ping', args: {} } }] } },
  ]);
  const retryRes = await runRaw(db, retry.config.actions[0], {
    dryRun: false,
    deps: { mcpCall: async () => { attempts += 1; if (attempts < 3) throw new Error('flaky'); return { ok: true, attempt: attempts }; } },
  });
  assert.equal(retryRes.attempts, 3);
  assert.equal(retryRes.output.result.ok, true);

  const tc = shortcut([
    { id: 'tc', type: 'try_catch', config: { actions: [{ id: 'bad', type: 'mcp_tool', config: { server: '', tool: 'x', args: {} } }], catch: [{ id: 'cf', type: 'format_text', config: { template: 'caught: {{vars.error}}' } }] } },
  ]);
  const tcRes = await runRaw(db, tc.config.actions[0], { dryRun: false });
  assert.equal(tcRes.ok, false);
  assert.match(tcRes.output.text, /caught: mcp_tool 动作失败/);

  const ret = shortcut([
    { id: 'f1', type: 'format_text', config: { template: 'before' } },
    { id: 'r', type: 'return', config: { value: 'early' } },
    { id: 'f2', type: 'format_text', config: { template: 'after' } },
  ]);
  assert.equal((await runShortcut({ db, userId: 1, shortcut: ret, dryRun: true })).output, 'early');

  const allIf = shortcut([
    { id: 'i', type: 'if', config: { condition: { all: [{ value: '{{input.a}}', op: 'equals', compare: '1' }, { value: '{{input.b}}', op: 'equals', compare: '2' }] }, then: [{ id: 't', type: 'format_text', config: { template: 'yes' } }], else: [{ id: 'e', type: 'format_text', config: { template: 'no' } }] } },
  ]);
  assert.equal((await runRaw(db, allIf.config.actions[0], { input: { a: 1, b: 2 } })).output.text, 'yes');
  assert.equal((await runRaw(db, allIf.config.actions[0], { input: { a: 1, b: 3 } })).output.text, 'no');

  const wait = shortcut([{ id: 'w', type: 'wait_until', config: { until: '2030-01-01T00:00:00.000Z', max_wait_ms: 10 } }]);
  assert.equal((await runRaw(db, wait.config.actions[0])).waited_ms, 0);
});

test('子流程：call_shortcut 正常调用、循环保护与深度上限', async () => {
  const db = fakeDb();
  const target = shortcut([{ id: 'f', type: 'format_text', config: { template: 'sub:{{input.text}}' } }], { id: 'sub1' });
  const caller = shortcut([{ id: 'c', type: 'call_shortcut', config: { shortcut_id: 'sub1', input: { text: '{{input.text}}' } } }], { id: 'main' });
  const res = await runRaw(db, caller.config.actions[0], {
    input: { text: 'hi' },
    deps: { loadShortcut: async (_db, id) => (id === 'sub1' ? target : null) },
  });
  assert.equal(res.output, 'sub:hi');

  const self = shortcut([{ id: 'c', type: 'call_shortcut', config: { shortcut_id: 'self', input: {} } }], { id: 'self' });
  await assert.rejects(
    () => runShortcut({ db, userId: 1, shortcut: self, dryRun: true, deps: { loadShortcut: async () => self } }),
    /循环/
  );
  const chain = shortcut([{ id: 'c', type: 'call_shortcut', config: { shortcut_id: 'next', input: {} } }], { id: 'chain' });
  await assert.rejects(
    () => runShortcut({ db, userId: 1, shortcut: chain, dryRun: true, deps: { loadShortcut: async () => chain } }),
    /循环|深度/
  );
});

test('状态、密钥与脱敏：secret_read、storage、variable_ops 与日志脱敏', async () => {
  const db = fakeDb({ secrets: { DB_PASS: 'super-secret-123' } });
  const sc = shortcut([
    { id: 'sec', type: 'secret_read', config: { name: 'DB_PASS', default: '' } },
    { id: 'fmt', type: 'format_text', config: { template: 'password={{vars.DB_PASS}}' } },
  ], { output: { source: '', format: 'auto' } });
  const res = await runShortcut({ db, userId: 1, shortcut: sc, dryRun: false });
  assert.equal(res.output, 'password=••••••');
  assert.equal(res.variables.DB_PASS, '••••••');
  assert.equal(db.steps.length, 2);
  const serialized = JSON.stringify(db.steps);
  assert.ok(!serialized.includes('super-secret-123'), 'step logs redact secret');
  assert.ok(serialized.includes('••••••'));

  resetRuntimeState();
  const stateSc = shortcut([
    { id: 'set', type: 'storage_set', config: { key: 'count', value: 1, ttl_ms: 0 } },
    { id: 'inc', type: 'storage_incr', config: { key: 'count', amount: 2 } },
    { id: 'get', type: 'storage_get', config: { key: 'count', default: 0 } },
    { id: 'del', type: 'storage_delete', config: { key: 'count' } },
  ], { output: { source: 'steps.get.value', format: 'auto' } });
  const stateRes = await runShortcut({ db, userId: 1, shortcut: stateSc });
  assert.equal(stateRes.output, 3);
  assert.equal(db.state.size, 0);

  const drySc = shortcut([
    { id: 'set', type: 'storage_set', config: { key: 'dry', value: 'x', ttl_ms: 0 } },
    { id: 'del', type: 'storage_delete', config: { key: 'dry' } },
  ]);
  await runShortcut({ db, userId: 1, shortcut: drySc, dryRun: true });
  assert.equal(db.state.size, 0);

  const varSc = shortcut([
    { id: 'set', type: 'set_variable', config: { name: 'n', value: '42' } },
    { id: 'conv', type: 'variable_ops', config: { operation: 'convert', name: 'n', type: 'number' } },
    { id: 'merge', type: 'variable_ops', config: { operation: 'merge', name: 's', value: 'world' } },
    { id: 'del', type: 'variable_ops', config: { operation: 'delete', name: 'n' } },
  ], { variables: { s: 'hello ' } });
  const varRes = await runShortcut({ db, userId: 1, shortcut: varSc, dryRun: true });
  assert.equal(varRes.variables.s, 'hello world');
  assert.equal(Object.prototype.hasOwnProperty.call(varRes.variables, 'n'), false);
});

test('网关动作：respond / reject / quota_guard / rate_limit / cache / rewrite_response', async () => {
  const db = fakeDb();
  const respondSc = shortcut([{ id: 'r', type: 'respond', config: { status: 201, headers: { 'X-Test': '1' }, body: '{"ok":true}', format: 'json' } }]);
  const respondRes = await runShortcut({ db, userId: 1, shortcut: respondSc, dryRun: true });
  assert.equal(respondRes.response.status, 201);
  assert.deepEqual(respondRes.response.body, { ok: true });

  const rejectSc = shortcut([{ id: 'r', type: 'reject', config: { status: 403, message: 'forbidden' } }]);
  const rejectRes = await runShortcut({ db, userId: 1, shortcut: rejectSc, dryRun: true });
  assert.equal(rejectRes.reject.status, 403);
  assert.equal(rejectRes.reject.message, 'forbidden');

  const quotaSc = shortcut([{ id: 'q', type: 'quota_guard', config: { min_balance: 10, action: 'reject', fallback_model: '' } }]);
  const quotaRes = await runShortcut({ db, userId: 1, shortcut: quotaSc, dryRun: true, deps: { getBalance: async () => 1 } });
  assert.equal(quotaRes.reject.status, 402);
  const downgradeSc = shortcut([{ id: 'q', type: 'quota_guard', config: { min_balance: 10, action: 'downgrade', fallback_model: 'm-cheap' } }]);
  const downRes = await runShortcut({ db, userId: 1, shortcut: downgradeSc, dryRun: true, deps: { getBalance: async () => 1 } });
  assert.equal(downRes.requestPatch.model, 'm-cheap');

  resetRuntimeState();
  const rlSc = shortcut([{ id: 'rl', type: 'rate_limit', config: { key: 'user', limit: 1, window_ms: 60000, action: 'reject' } }]);
  const rl1 = await runRaw(db, rlSc.config.actions[0], { dryRun: false });
  assert.equal(rl1.allowed, true);
  const rl2Run = await runShortcut({ db, userId: 1, shortcut: rlSc, dryRun: false });
  assert.equal(rl2Run.reject.status, 429);

  resetRuntimeState();
  const cacheSc = shortcut([
    { id: 'c', type: 'cache', config: { key: 'k', ttl_ms: 60000, operation: 'get_or_set' } },
    { id: 'fmt', type: 'format_text', config: { template: 'computed-{{input.text}}' } },
  ], { output: { source: 'steps.c.value', format: 'auto' } });
  const c1 = await runRaw(db, cacheSc.config.actions[0], { input: { text: 'a' }, dryRun: false });
  assert.equal(c1.hit, false);
  const c2 = await runRaw(db, cacheSc.config.actions[0], { input: { text: 'b' }, dryRun: false });
  assert.equal(c2.hit, true);

  const rewriteSc = shortcut([{ id: 'w', type: 'rewrite_response', config: { replacements: [{ find: 'a', replace: 'b' }], regex: false, redact: ['\\d+'] } }]);
  const rewriteRes = await runShortcut({ db, userId: 1, shortcut: rewriteSc, dryRun: true });
  assert.equal(rewriteRes.responseTransform.replacements[0].find, 'a');
  assert.deepEqual(rewriteRes.responseTransform.redact, ['\\d+']);
});

test('AI 与集成动作：生成回退、分类、抽取、摘要、翻译、对比、图片、语音、邮件、RSS、MCP、Connector', async () => {
  const db = fakeDb();
  const calls = [];
  const deps = {
    callInternalLLM: async (opts) => {
      calls.push(opts);
      if (opts.modelId === 'bad') throw new Error('model down');
      if (opts.purpose === 'shortcut_classify') return { content: 'positive', model: opts.modelId };
      if (opts.purpose === 'shortcut_extract') return { content: '```json\n{"name":"Ada"}\n```', model: opts.modelId };
      if (opts.purpose === 'shortcut_summarize') return { content: 'summary text', model: opts.modelId };
      if (opts.purpose === 'shortcut_translate') return { content: 'translated', model: opts.modelId };
      if (opts.purpose === 'shortcut_compare') return { content: `answer-${opts.modelId}`, model: opts.modelId };
      if (opts.purpose === 'shortcut_embed') return { content: '[1,0,0]', model: opts.modelId };
      return { content: '{"ok":true}', model: opts.modelId, usage: { total_tokens: 3 } };
    },
    sendEmail: async (opts) => { calls.push({ email: opts }); return { success: true, messageId: 'mid-1' }; },
    fetch: async (url) => ({
      status: 200,
      ok: true,
      headers: { 'content-type': 'application/xml' },
      text: `<rss><channel><item><title>One</title><link>https://a/1</link><guid>g1</guid><description>first</description></item><item><title>Two</title><link>https://a/2</link><guid>g2</guid></item></channel></rss>`,
      url,
    }),
    mcpCall: async (opts) => ({ echoed: opts.tool }),
    connectorCall: async (opts) => ({ ok: true, action: opts.action }),
    imageGenerate: async () => ({ images: [{ base64: Buffer.from('img').toString('base64'), mime: 'image/png' }] }),
    speech: async () => ({ text: 'spoken', audio_base64: Buffer.from('aud').toString('base64') }),
  };
  const sc = shortcut([
    { id: 'gen', type: 'generate', config: { model_id: 'bad', prompt: 'hi', system: '', max_tokens: 100, response_format: 'json', fallback_models: ['good'] } },
    { id: 'cls', type: 'classify', config: { model_id: 'good', text: 'great', labels: ['positive', 'negative'], system: '' } },
    { id: 'ext', type: 'extract', config: { model_id: 'good', text: 'Ada', fields: { name: 'string' }, prompt: '' } },
    { id: 'sum', type: 'summarize', config: { model_id: 'good', text: 'long', max_length: 100, style: 'concise' } },
    { id: 'tr', type: 'translate', config: { model_id: 'good', text: '你好', target_language: 'English', source_language: '', glossary: '' } },
    { id: 'cmp', type: 'compare', config: { model_ids: ['m1', 'm2'], prompt: 'q', system: '', max_tokens: 100, strategy: 'all' } },
    { id: 'emb', type: 'embed', config: { model_id: 'good', text: 'x', compare_to: '' } },
    { id: 'img', type: 'image_generate', config: { model_id: 'img', prompt: 'cat', size: '512x512', count: 1 } },
    { id: 'sp', type: 'speech', config: { model_id: 'tts', operation: 'tts', text: 'hello', voice: 'v', audio_base64: '' } },
    { id: 'mail', type: 'email', config: { to: 'a@b.com', subject: 'hi', body: 'body', html: '' } },
    { id: 'rss', type: 'rss', config: { url: 'https://example.com/feed.xml', limit: 10 } },
    { id: 'mcp', type: 'mcp_tool', config: { server: 's', tool: 'ping', args: { a: 1 } } },
    { id: 'con', type: 'connector', config: { connector_id: 'c1', action: 'run', params: {} } },
  ], { output: { source: 'steps.gen', format: 'json' } });
  const res = await runShortcut({ db, userId: 1, shortcut: sc, dryRun: false, deps });
  assert.equal(res.output.json.ok, true);
  assert.equal(res.output.model, 'good');
  // 通过逐条动作验证关键输出
  const runOne = async (action) => runRaw(db, action, { dryRun: false, deps });
  assert.equal((await runOne({ id: 'cls', type: 'classify', config: { model_id: 'good', text: 'great', labels: ['positive', 'negative'], system: '' } })).label, 'positive');
  assert.deepEqual((await runOne({ id: 'ext', type: 'extract', config: { model_id: 'good', text: 'Ada', fields: { name: 'string' }, prompt: '' } })).data, { name: 'Ada' });
  assert.equal((await runOne({ id: 'sum', type: 'summarize', config: { model_id: 'good', text: 'long', max_length: 100, style: 'concise' } })).text, 'summary text');
  assert.equal((await runOne({ id: 'tr', type: 'translate', config: { model_id: 'good', text: '你好', target_language: 'English', source_language: '', glossary: '' } })).text, 'translated');
  const cmp = await runOne({ id: 'cmp', type: 'compare', config: { model_ids: ['m1', 'm2'], prompt: 'q', system: '', max_tokens: 100, strategy: 'all' } });
  assert.equal(cmp.results.length, 2);
  assert.equal(cmp.summary, 'answer-m1');
  assert.deepEqual((await runOne({ id: 'emb', type: 'embed', config: { model_id: 'good', text: 'x', compare_to: '' } })).vector, [1, 0, 0]);
  const imgOut = await runOne({ id: 'img', type: 'image_generate', config: { model_id: 'img', prompt: 'cat', size: '512x512', count: 1 } });
  assert.equal(imgOut.file.name, 'image.png');
  assert.equal(imgOut.images.length, 1);
  assert.equal((await runOne({ id: 'sp', type: 'speech', config: { model_id: 'tts', operation: 'tts', text: 'hello', voice: 'v', audio_base64: '' } })).text, 'spoken');
  assert.equal((await runOne({ id: 'mail', type: 'email', config: { to: 'a@b.com', subject: 'hi', body: 'body', html: '' } })).sent, true);
  const rssOut = await runOne({ id: 'rss', type: 'rss', config: { url: 'https://example.com/feed.xml', limit: 10 } });
  assert.equal(rssOut.count, 2);
  assert.equal(rssOut.items[0].guid, 'g1');
  assert.equal((await runOne({ id: 'mcp', type: 'mcp_tool', config: { server: 's', tool: 'ping', args: {} } })).result.echoed, 'ping');
  assert.equal((await runOne({ id: 'con', type: 'connector', config: { connector_id: 'c1', action: 'run', params: {} } })).result.action, 'run');
});

test('错误处理、重试与预算：on_error、fallback、max_steps、LLM 调用上限', async () => {
  const db = fakeDb();
  const cont = shortcut([
    { id: 'bad', type: 'mcp_tool', config: { server: '', tool: 'x', args: {} }, on_error: 'continue' },
    { id: 'ok', type: 'format_text', config: { template: 'after' } },
  ], { output: { source: 'steps.ok.text', format: 'text' } });
  assert.equal((await runShortcut({ db, userId: 1, shortcut: cont, dryRun: false })).output, 'after');

  const fb = shortcut([
    { id: 'bad', type: 'mcp_tool', config: { server: '', tool: 'x', args: {} }, on_error: 'fallback', fallback: [{ id: 'fb', type: 'format_text', config: { template: 'fallback' } }] },
  ]);
  assert.equal((await runShortcut({ db, userId: 1, shortcut: fb, dryRun: false })).output, 'fallback');

  const tooMany = shortcut([
    { id: 'a', type: 'format_text', config: { template: '1' } },
    { id: 'b', type: 'format_text', config: { template: '2' } },
    { id: 'c', type: 'format_text', config: { template: '3' } },
  ], { limits: { max_steps: 2 } });
  await assert.rejects(() => runShortcut({ db, userId: 1, shortcut: tooMany, dryRun: true }), /步骤超过上限/);

  let llmCalls = 0;
  const llmSc = shortcut([
    { id: 'g1', type: 'generate', config: { model_id: 'm', prompt: '1', system: '', max_tokens: 10 } },
    { id: 'g2', type: 'generate', config: { model_id: 'm', prompt: '2', system: '', max_tokens: 10 } },
  ], { limits: { max_llm_calls: 1 } });
  await assert.rejects(
    () => runShortcut({ db, userId: 1, shortcut: llmSc, dryRun: false, deps: { callInternalLLM: async () => { llmCalls += 1; return { content: 'ok' }; } } }),
    /模型调用次数超过上限/
  );
  assert.equal(llmCalls, 1);
});

test('dryRun 零副作用：通知、邮件、存储、HTTP、插件与产物均不产生持久化', async () => {
  const db = fakeDb();
  let side = 0;
  const sc = shortcut([
    { id: 'n', type: 'notify', config: { title: 't', body: 'b', channel: 'inapp' } },
    { id: 'e', type: 'email', config: { to: 'a@b.com', subject: 's', body: 'b', html: '' } },
    { id: 's', type: 'storage_set', config: { key: 'k', value: 'v', ttl_ms: 0 } },
    { id: 'h', type: 'http', config: { method: 'GET', url: 'https://example.com', headers: {}, timeout_ms: 15000 } },
    { id: 'm', type: 'mcp_tool', config: { server: 's', tool: 't', args: {} } },
    { id: 'a', type: 'artifact_write', config: { name: 'a.txt', mime: 'text/plain', content: 'x', encoding: 'utf8' } },
  ], { output: { source: 'steps.a', format: 'json' } });
  const res = await runShortcut({
    db, userId: 1, shortcut: sc, dryRun: true,
    deps: {
      sendEmail: async () => { side += 1; return { success: true }; },
      mcpCall: async () => { side += 1; return {}; },
    },
  });
  assert.equal(res.dryRun, true);
  assert.equal(side, 0);
  assert.equal(db.state.size, 0);
  assert.equal(db.artifacts.length, 0);
  assert.equal(db.runs.length, 0);
  assert.equal(db.steps.length, 0);
  assert.ok(res.output.file.preview);
});
