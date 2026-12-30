'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { nextRunAt, parseCronExpression } = require('../utils/shortcut-schedule');
const { normalizeTrigger } = require('../utils/shortcut-validation');
const { schedulerTick, claimTrigger, pollRssTrigger, MISFIRE_GRACE_MS } = require('../utils/shortcut-scheduler');
const { eventMatches, dispatchEvent, incomingTriggerMatches, dispatchIncomingTrigger } = require('../utils/shortcut-events');
const { verifyWebhookSignature, handlePublicTrigger, resetWebhookRateState } = require('../routes/shortcut-webhooks');
const { buildGatewayContext, matchGatewayTrigger, matchChatCommandTrigger, hashToken } = require('../utils/shortcut-triggers');
const { sendShortcutResponse, applyBodyPatch, isInterceptResult } = require('../routes/gateway/shortcut-entry');

function makeRes() {
  const out = { statusCode: 0, headers: {}, body: null, sent: null, ended: false };
  return {
    out,
    status(code) { out.statusCode = code; return this; },
    setHeader(k, v) { out.headers[String(k).toLowerCase()] = v; },
    json(body) { out.body = body; out.ended = true; return this; },
    send(body) { out.sent = body; out.ended = true; return this; },
  };
}

function schedulerDb(rows) {
  const triggers = new Map(rows.map(r => [r.id, { ...r, next_run_at: new Date(r.next_run_at) }]));
  const runtime = new Map();
  const runInserts = [];
  let runSeq = 0;
  return {
    triggers, runtime, runInserts,
    async query(sql, params = []) {
      const s = sql.trim();
      if (/FROM shortcut_triggers t/.test(s) && /next_run_at <= NOW\(\)/.test(s)) {
        const now = new Date();
        return { rows: [...triggers.values()].filter(r => r.next_run_at && r.next_run_at <= now).map(r => ({ ...r, next_run_at: r.next_run_at })) };
      }
      if (/^UPDATE shortcut_triggers\s+SET next_run_at/.test(s)) {
        const row = triggers.get(params[0]);
        const expected = params[3] ? new Date(params[3]).getTime() : null;
        const actual = row?.next_run_at ? new Date(row.next_run_at).getTime() : null;
        if (!row || expected !== actual) return { rows: [] };
        row.next_run_at = params[1] ? new Date(params[1]) : null;
        row.last_run_at = params[2];
        return { rows: [{ id: params[0] }] };
      }
      if (/FROM shortcut_runtime_state/.test(s) && /SELECT value/.test(s)) {
        const key = `${params[0]}|${params[1]}`;
        return { rows: runtime.has(key) ? [{ value: runtime.get(key) }] : [] };
      }
      if (/^INSERT INTO shortcut_runtime_state/.test(s)) {
        runtime.set(`${params[0]}|${params[1]}`, JSON.parse(params[2]));
        return { rows: [] };
      }
      if (/^INSERT INTO shortcut_runs/.test(s)) {
        runSeq += 1;
        runInserts.push({ id: runSeq, params });
        return { rows: [{ id: runSeq }] };
      }
      if (/^UPDATE shortcut_runs/.test(s)) return { rows: [] };
      if (/^INSERT INTO shortcut_run_steps/.test(s)) return { rows: [] };
      if (/^INSERT INTO shortcut_run_artifacts/.test(s)) return { rows: [] };
      return { rows: [] };
    },
  };
}

test('定时触发：cron、once、jitter 与校验', () => {
  const from = new Date('2026-01-01T00:00:00.000Z');
  const cron = nextRunAt({ type: 'cron', cron: '*/5 * * * *', timezone: 'UTC' }, from);
  assert.equal(cron.toISOString(), '2026-01-01T00:05:00.000Z');
  const hourly = nextRunAt({ type: 'cron', cron: '0 * * * *', timezone: 'UTC' }, from);
  assert.equal(hourly.toISOString(), '2026-01-01T01:00:00.000Z');
  const weekday = nextRunAt({ type: 'cron', cron: '30 8 * * 1-5', timezone: 'UTC' }, from);
  assert.equal(weekday.toISOString(), '2026-01-01T08:30:00.000Z');
  assert.ok(parseCronExpression('*/15 9-17 * * 1-5'));

  const onceAt = '2026-06-01T12:00:00.000Z';
  assert.equal(nextRunAt({ type: 'once', at: onceAt, timezone: 'UTC' }, from).toISOString(), onceAt);
  assert.equal(normalizeTrigger({ type: 'schedule', config: { type: 'cron', cron: 'bad cron' } }).error, 'cron 表达式需要 5 或 6 个字段');
  assert.match(normalizeTrigger({ type: 'schedule', config: { type: 'once', at: 'not-a-date' } }).error, /ISO/);

  const jitterCfg = { type: 'interval', minutes: 10, timezone: 'UTC', jitter_seconds: 60 };
  const j1 = nextRunAt(jitterCfg, from);
  const j2 = nextRunAt(jitterCfg, from);
  assert.equal(j1.getTime(), j2.getTime(), 'jitter deterministic for same from');
  assert.ok(j1.getTime() >= from.getTime() + 10 * 60000);
  assert.ok(j1.getTime() <= from.getTime() + 10 * 60000 + 60000);
  assert.equal(normalizeTrigger({ type: 'schedule', config: { type: 'daily', time: '09:00', jitter_seconds: 30, misfire_policy: 'run_once' } }).trigger.config.jitter_seconds, 30);
});

test('调度器：错过策略 skip / run_once 与 once 单次后清空', async () => {
  const old = new Date(Date.now() - MISFIRE_GRACE_MS - 60000);
  const baseRow = { id: 't1', shortcut_id: 's1', type: 'schedule', config: { type: 'interval', minutes: 60, misfire_policy: 'skip' }, next_run_at: old };
  const shortcut = { id: 's1', userId: 1, enabled: true, draft: false, config: { actions: [], output: {} }, triggers: [{ id: 't1', type: 'schedule', enabled: true, config: baseRow.config }] };

  let runs = 0;
  const dbSkip = schedulerDb([baseRow]);
  await schedulerTick(new Date(), { db: dbSkip, deps: { loadShortcut: async () => shortcut, runShortcut: async () => { runs += 1; } } });
  assert.equal(runs, 0, 'skip policy skips overdue trigger');
  assert.ok(dbSkip.triggers.get('t1').next_run_at.getTime() > Date.now());

  runs = 0;
  const runRow = { ...baseRow, id: 't2', config: { type: 'interval', minutes: 60, misfire_policy: 'run_once' } };
  const sc2 = { ...shortcut, triggers: [{ id: 't2', type: 'schedule', enabled: true, config: runRow.config }] };
  const dbRun = schedulerDb([runRow]);
  await schedulerTick(new Date(), { db: dbRun, deps: { loadShortcut: async () => sc2, runShortcut: async () => { runs += 1; } } });
  assert.equal(runs, 1, 'run_once policy runs overdue trigger once');
  await schedulerTick(new Date(), { db: dbRun, deps: { loadShortcut: async () => sc2, runShortcut: async () => { runs += 1; } } });
  assert.equal(runs, 1, 'next_run_at advanced prevents duplicate run');

  const onceRow = { id: 't3', type: 'schedule', config: { type: 'once', at: new Date().toISOString() }, next_run_at: new Date() };
  const dbOnce = schedulerDb([onceRow]);
  const claimed = await claimTrigger(onceRow, new Date(), dbOnce);
  assert.equal(claimed, true);
  assert.equal(dbOnce.triggers.get('t3').next_run_at, null);
});

test('RSS 触发器：GUID 去重跨重复轮询保持原子', async () => {
  const db = schedulerDb([]);
  const trigger = { id: 'rss1', type: 'rss', enabled: true, config: { url: 'https://example.com/feed.xml', interval_minutes: 60, limit: 10 } };
  const shortcut = { id: 's1', userId: 1, enabled: true, draft: false, config: { actions: [], output: {} }, triggers: [trigger] };
  const feed = `<rss><channel>
    <item><title>One</title><link>https://a/1</link><guid>g1</guid></item>
    <item><title>Two</title><link>https://a/2</link><guid>g2</guid></item>
  </channel></rss>`;
  let fetches = 0;
  const deps = { fetch: async () => { fetches += 1; return { status: 200, ok: true, text: feed, headers: {} }; } };
  const first = await pollRssTrigger(db, { shortcut, trigger, deps });
  assert.equal(first.new_items, 2);
  assert.ok(first.runId);
  const second = await pollRssTrigger(db, { shortcut, trigger, deps });
  assert.equal(second.new_items, 0);
  assert.equal(second.runId, null);
  assert.equal(fetches, 2);
  assert.deepEqual(db.runtime.get('s1|trigger:rss1'), ['g1', 'g2']);
});

test('事件触发：过滤/阈值匹配与重复事件幂等', async () => {
  assert.equal(eventMatches({ event: 'usage.threshold', threshold: 100 }, 'usage.threshold', { value: 120 }), true);
  assert.equal(eventMatches({ event: 'usage.threshold', threshold: 100 }, 'usage.threshold', { value: 20 }), false);
  assert.equal(eventMatches({ event: 'model.failure', filters: { model_id: 'm1' } }, 'model.failure', { model_id: 'm1' }), true);
  assert.equal(eventMatches({ event: 'model.failure', filters: { model_id: 'm1' } }, 'model.failure', { model_id: 'm2' }), false);
  assert.equal(eventMatches({ event: 'balance.low' }, 'model.failure', {}), false);

  const keys = new Set();
  let runs = 0;
  const db = {
    async query(sql, params = []) {
      const s = sql.trim();
      if (/^INSERT INTO shortcut_events/.test(s)) {
        const key = params[2];
        if (keys.has(key)) return { rows: [] };
        keys.add(key);
        return { rows: [{ id: 1 }] };
      }
      if (/FROM shortcuts s\s+JOIN shortcut_triggers t/.test(s)) {
        return { rows: [{ id: 's1', trigger_row_id: 't1', trigger_row_config: { event: 'usage.threshold', threshold: 100 } }] };
      }
      if (/^INSERT INTO shortcut_runs/.test(s)) return { rows: [{ id: ++runs }] };
      if (/^UPDATE shortcut_runs/.test(s)) return { rows: [] };
      return { rows: [] };
    },
  };
  const shortcut = {
    id: 's1', userId: 1, enabled: true, draft: false,
    config: { actions: [{ id: 'f', type: 'format_text', config: { template: 'value={{input.value}}' } }], output: {} },
    triggers: [{ id: 't1', type: 'event', enabled: true, config: { event: 'usage.threshold', threshold: 100 } }],
  };
  const deps = { loadShortcut: async () => shortcut };
  const first = await dispatchEvent(db, { userId: 1, event: 'usage.threshold', payload: { value: 150 }, dedupeKey: 'evt-1', deps });
  assert.equal(first.duplicate, false);
  assert.equal(first.matched, 1);
  assert.equal(first.runs.length, 1);
  const second = await dispatchEvent(db, { userId: 1, event: 'usage.threshold', payload: { value: 150 }, dedupeKey: 'evt-1', deps });
  assert.equal(second.duplicate, true);
  assert.equal(second.runs.length, 0);
});

function webhookDb({ triggerConfig = {}, triggerType = 'webhook', shortcutId = 's1' } = {}) {
  const logs = [];
  let runInserts = 0;
  return {
    logs,
    async query(sql, params = []) {
      const s = sql.trim();
      if (/SELECT t.id AS trigger_id, t.config AS trigger_config/.test(s)) {
        return { rows: [{ trigger_id: 't1', trigger_config: triggerConfig }] };
      }
      if (/^INSERT INTO shortcut_webhook_logs/.test(s)) { logs.push(params); return { rows: [] }; }
      if (/SELECT \* FROM shortcuts WHERE id = \$1/.test(s)) {
        return { rows: [{ id: shortcutId, user_id: 1, name: 's', description: '', icon: '', enabled: true, draft: false, config: { version: 1, variables: {}, actions: [], output: {} } }] };
      }
      if (/SELECT \* FROM shortcut_triggers WHERE shortcut_id = \$1/.test(s)) {
        return { rows: [{ id: 't1', shortcut_id: shortcutId, type: triggerType, enabled: true, config: triggerConfig }] };
      }
      if (/^INSERT INTO shortcut_runs/.test(s)) { runInserts += 1; return { rows: [{ id: runInserts }] }; }
      if (/^UPDATE shortcut_runs/.test(s)) return { rows: [] };
      return { rows: [] };
    },
  };
}

test('邮件与文件监听触发器：过滤匹配与分发', async () => {
  assert.equal(incomingTriggerMatches('email', { from_contains: '@github.com', subject_contains: '[repo]' }, { from: 'noreply@github.com', subject: '[repo] build ok' }), true);
  assert.equal(incomingTriggerMatches('email', { from_contains: '@github.com' }, { from: 'a@b.com' }), false);
  assert.equal(incomingTriggerMatches('file_watch', { pattern: '*.txt', events: ['create'] }, { path: '/uploads/a.txt', event: 'create' }), true);
  assert.equal(incomingTriggerMatches('file_watch', { pattern: '*.txt', events: ['create'] }, { path: '/uploads/a.png', event: 'create' }), false);
  assert.equal(incomingTriggerMatches('file_watch', { pattern: '*', events: ['delete'] }, { path: 'x', event: 'create' }), false);

  let runs = 0;
  const db = {
    async query(sql) {
      if (/FROM shortcuts s\s+JOIN shortcut_triggers t/.test(sql)) {
        return { rows: [
          { id: 's1', trigger_row_id: 't1', trigger_row_config: { from_contains: '@github.com' } },
          { id: 's2', trigger_row_id: 't2', trigger_row_config: { from_contains: '@gitlab.com' } },
        ] };
      }
      if (/^INSERT INTO shortcut_runs/.test(sql)) return { rows: [{ id: ++runs }] };
      if (/^UPDATE shortcut_runs/.test(sql)) return { rows: [] };
      return { rows: [] };
    },
  };
  const shortcut = {
    id: 's1', userId: 1, enabled: true, draft: false,
    config: { actions: [{ id: 'f', type: 'format_text', config: { template: '{{input.subject}}' } }], output: {} },
    triggers: [{ id: 't1', type: 'email', enabled: true, config: { from_contains: '@github.com' } }],
  };
  const result = await dispatchIncomingTrigger(db, {
    userId: 1, type: 'email', payload: { from: 'noreply@github.com', subject: 'hello' },
    deps: { loadShortcut: async () => shortcut },
  });
  assert.equal(result.matched, 1);
  assert.equal(result.runs.length, 1);
  assert.equal(result.runs[0].status, 'success');
});

test('Webhook 与表单：签名、自定义响应、异步、调用日志与限流', async () => {
  const secret = 'whsec-test';
  const raw = JSON.stringify({ text: 'hi' });
  const goodSig = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  assert.equal(verifyWebhookSignature({ signature_header: 'x-signature', signature_secret: secret }, raw, goodSig).ok, true);
  assert.equal(verifyWebhookSignature({ signature_header: 'x-signature', signature_secret: secret }, raw, 'sha256=' + goodSig).ok, true);
  assert.equal(verifyWebhookSignature({ signature_header: 'x-signature', signature_secret: secret }, raw, 'bad').ok, false);
  assert.equal(verifyWebhookSignature({}, raw, '').skipped, true);

  resetWebhookRateState();
  const triggerConfig = { response_mode: 'sync', response_status: 201, response_template: 'result={{output}}', signature_header: 'x-signature', signature_secret: secret, rate_limit_per_minute: 1 };
  const db = webhookDb({ triggerConfig });
  const req = { params: { shortcutId: 's1', token: 'tok' }, query: {}, headers: { 'x-signature': goodSig }, body: { text: 'hi' }, rawBody: raw, ip: '1.1.1.1' };
  const res = makeRes();
  let runCalls = 0;
  await handlePublicTrigger({ req, res, db, kind: 'webhook', runShortcutFn: async () => { runCalls += 1; return { runId: 7, status: 'success', output: 'ok', variables: {}, durationMs: 5 }; } });
  assert.equal(res.out.statusCode, 201);
  assert.equal(res.out.sent, 'result=ok');
  assert.equal(runCalls, 1);
  assert.equal(db.logs.length, 1);
  assert.equal(db.logs[0][2], 'success');

  // 限流
  const res2 = makeRes();
  await handlePublicTrigger({ req, res: res2, db, kind: 'webhook', runShortcutFn: async () => ({ runId: 8, status: 'success', output: 'ok' }) });
  assert.equal(res2.out.statusCode, 429);

  // 签名失败
  resetWebhookRateState();
  const res3 = makeRes();
  await handlePublicTrigger({ req: { ...req, headers: { 'x-signature': 'bad' } }, res: res3, db, kind: 'webhook', runShortcutFn: async () => { throw new Error('should not run'); } });
  assert.equal(res3.out.statusCode, 401);

  // 异步模式
  resetWebhookRateState();
  const dbAsync = webhookDb({ triggerConfig: { response_mode: 'async', rate_limit_per_minute: 100 } });
  const res4 = makeRes();
  let asyncRan = false;
  await handlePublicTrigger({ req: { ...req, headers: {} }, res: res4, db: dbAsync, kind: 'webhook', runShortcutFn: async () => { asyncRan = true; return { runId: 9, status: 'success', output: 'ok' }; } });
  assert.equal(res4.out.body.queued, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(asyncRan, true);

  // 表单触发
  resetWebhookRateState();
  const dbForm = webhookDb({ triggerType: 'form', triggerConfig: { success_message: '提交成功', rate_limit_per_minute: 100 } });
  const res5 = makeRes();
  await handlePublicTrigger({ req: { params: { shortcutId: 's1', token: 'tok' }, query: {}, headers: {}, body: { text: 'hello' }, ip: '1.1.1.2' }, res: res5, db: dbForm, kind: 'form', runShortcutFn: async () => ({ runId: 10, status: 'success', output: 'ok', variables: {}, durationMs: 1 }) });
  assert.equal(res5.out.body.message, '提交成功');
  assert.equal(hashToken('tok').length, 64);
});

test('网关条件与对话指令：请求头、协议、工具、响应格式、模型前缀/正则与系统提示词', () => {
  const body = {
    model: 'gpt-4o-mini',
    stream: true,
    response_format: { type: 'json_object' },
    tools: [{ type: 'function', function: { name: 'lookup' } }],
    messages: [
      { role: 'system', content: 'You are a helpful coding assistant' },
      { role: 'user', content: '/summary now' },
    ],
  };
  const ctx = buildGatewayContext(body, {
    agent: 'claude_code',
    headers: { 'X-Tenant': 'team-a' },
    protocol: 'openai',
    apiKeyId: 9,
    newTurn: true,
  });
  assert.equal(matchGatewayTrigger({ conditions: { headers: { 'x-tenant': 'team-a' } } }, ctx, 'gpt-4o-mini'), true);
  assert.equal(matchGatewayTrigger({ conditions: { headers: { 'x-tenant': 'other' } } }, ctx, 'gpt-4o-mini'), false);
  assert.equal(matchGatewayTrigger({ conditions: { api_keys: ['9'] } }, ctx, 'gpt-4o-mini'), true);
  assert.equal(matchGatewayTrigger({ conditions: { protocols: ['openai'] } }, ctx, 'gpt-4o-mini'), true);
  assert.equal(matchGatewayTrigger({ conditions: { protocols: ['anthropic'] } }, ctx, 'gpt-4o-mini'), false);
  assert.equal(matchGatewayTrigger({ conditions: { stream: true } }, ctx, 'gpt-4o-mini'), true);
  assert.equal(matchGatewayTrigger({ conditions: { tools: ['lookup'] } }, ctx, 'gpt-4o-mini'), true);
  assert.equal(matchGatewayTrigger({ conditions: { tools: true } }, ctx, 'gpt-4o-mini'), true);
  assert.equal(matchGatewayTrigger({ conditions: { response_format: 'json_object' } }, ctx, 'gpt-4o-mini'), true);
  assert.equal(matchGatewayTrigger({ conditions: { model_prefix: 'gpt-4o' } }, ctx, 'gpt-4o-mini'), true);
  assert.equal(matchGatewayTrigger({ conditions: { model_regex: '^gpt-4o' } }, ctx, 'gpt-4o-mini'), true);
  assert.equal(matchGatewayTrigger({ conditions: { new_turn: true } }, ctx, 'gpt-4o-mini'), true);
  assert.equal(matchGatewayTrigger({ conditions: { system_keywords: ['coding'] } }, ctx, 'gpt-4o-mini'), true);
  assert.equal(matchGatewayTrigger({ conditions: { system_keywords: ['finance'] } }, ctx, 'gpt-4o-mini'), false);
  assert.equal(matchGatewayTrigger({ conditions: { keywords: ['/summary'] } }, ctx, 'gpt-4o-mini'), true);

  const chat = matchChatCommandTrigger({ command: '/summary' }, ctx);
  assert.equal(chat.matched, true);
  assert.equal(chat.args, 'now');
  assert.equal(matchChatCommandTrigger({ command: '/sum' }, ctx).matched, false);
});

test('网关响应与请求改写：respond / reject 自定义响应、消息裁剪、脱敏与协议字段', () => {
  const res = makeRes();
  sendShortcutResponse({ body: { stream: false } }, res, { status: 201, headers: { 'X-Shortcut': 'yes' }, body: { ok: true }, format: 'json', response: { ok: true } }, { protocol: 'openai', requestedModel: 'virtual/a' });
  assert.equal(res.out.statusCode, 201);
  assert.equal(res.out.headers['x-shortcut'], 'yes');
  assert.deepEqual(res.out.body, { ok: true });

  const resReject = makeRes();
  sendShortcutResponse({ body: {} }, resReject, { status: 403, error: 'blocked' }, { protocol: 'openai' });
  assert.equal(resReject.out.statusCode, 403);
  assert.equal(resReject.out.body.error.message, 'blocked');

  assert.equal(isInterceptResult({ output: { status: 200, body: 'ok', format: 'text' } }, { config: {} }), true);

  const body = {
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'email me at alice@example.com' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'latest alice@example.com' },
    ],
  };
  applyBodyPatch(body, {
    messages_mode: 'trim',
    max_messages: 2,
    redact_patterns: ['[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}'],
    tools: [{ type: 'function', function: { name: 'x' } }],
    tool_choice: 'auto',
    response_format: { type: 'json_object' },
    stop: ['END'],
    top_p: 0.9,
    metadata: { k: 'v' },
    headers: { 'X-Custom': '1' },
  }, 'openai');
  assert.ok(body.messages.length <= 2);
  assert.equal(body.tools[0].function.name, 'x');
  assert.equal(body.tool_choice, 'auto');
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.deepEqual(body.stop, ['END']);
  assert.equal(body.top_p, 0.9);
  assert.deepEqual(body.metadata, { k: 'v' });
  assert.equal(body._shortcutHeaders['X-Custom'], '1');
  assert.ok(!JSON.stringify(body.messages).includes('alice@example.com'));
  assert.ok(JSON.stringify(body.messages).includes('[redacted]'));
});
