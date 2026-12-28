'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  notifyHookEvent,
  flushHookNotifyDigest,
} = require('../utils/hook-notify');
const { clearSessionTitleCache } = require('../utils/session-title');

// The title resolver caches per session; tests share one process, so reset it.
test.beforeEach(() => clearSessionTitleCache());

function fakeDb({ pushEnabled = true, digestEnabled = true, subscribed = true, hasRules = true, summary = '', messages = null, codexEvents = [] } = {}) {
  const rows = new Map();
  const keyOf = (userId, harness, category) => `${userId}|${harness}|${category}`;
  const db = {
    rows,
    async query(sql, params = []) {
      if (sql.includes('hook_notify_digest_enabled')) {
        return { rows: [{ hook_notify_push_enabled: pushEnabled, hook_notify_digest_enabled: digestEnabled }] };
      }
      if (sql.includes('FROM hook_notify_rules')) {
        if (!hasRules) return { rows: [] };
        return { rows: subscribed ? [{ harness: '*', event_type: '*', tool_name_pattern: '' }] : [] };
      }
      if (sql.includes('FROM session_summaries')) {
        return { rows: summary ? [{ summary }] : [] };
      }
      if (sql.includes('FROM usage_records')) {
        return { rows: messages ? [{ messages }] : [] };
      }
      if (sql.includes('AS duplicate_turn')) {
        const [userId, harness, sessionId, turnId, eventId] = params;
        const duplicate = codexEvents.some(row =>
          Number(row.user_id) === Number(userId) && row.harness === harness && row.session_id === sessionId
            && row.event === 'response_stop' && row.turn_id === turnId && row.event_id !== eventId
        );
        return { rows: [{ duplicate_turn: duplicate }] };
      }
      if (sql.includes('AS has_prompt_since_stop')) {
        const [userId, harness, sessionId, eventId] = params;
        const rows = codexEvents.filter(row =>
          Number(row.user_id) === Number(userId) && row.harness === harness && row.session_id === sessionId
        );
        const prompts = rows.filter(row => row.event === 'prompt_submit');
        const stops = rows.filter(row => row.event === 'response_stop' && (!eventId || row.event_id !== eventId));
        const hasPromptSinceStop = prompts.some(prompt => !stops.some(stop => Number(stop.seq) > Number(prompt.seq)));
        return { rows: [{
          has_prompt_since_stop: hasPromptSinceStop,
          has_previous_stop: stops.length > 0,
        }] };
      }
      if (sql.includes('INSERT INTO hook_notify_digest')) {
        const [userId, harness, category, snapshot] = params;
        const key = keyOf(userId, harness, category);
        const sample = snapshot ? JSON.parse(snapshot) : null;
        const now = new Date().toISOString();
        const current = rows.get(key);
        if (current) {
          current.count += 1;
          if (sample) {
            current.last_event = sample;
            current.samples = [...(current.samples || []), sample].slice(-12);
          }
          current.last_event_at = now;
        } else {
          rows.set(key, {
            id: String(rows.size + 1), user_id: userId, harness, category, count: 1,
            last_event: sample, samples: sample ? [sample] : [],
            first_event_at: now, last_event_at: now,
          });
        }
        return { rows: [] };
      }
      if (sql.includes('UPDATE hook_notify_digest SET claimed_at = now()')) {
        const claimed = [...rows.values()].map(row => ({ ...row }));
        return { rows: claimed };
      }
      if (sql.includes('UPDATE hook_notify_digest SET claimed_at = NULL')) {
        return { rows: [] };
      }
      if (sql.includes('DELETE FROM hook_notify_digest WHERE id = ANY')) {
        const ids = new Set(params[0].map(String));
        for (const [key, row] of rows) if (ids.has(String(row.id))) rows.delete(key);
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  return db;
}

function recorder() {
  const created = [];
  const barked = [];
  return {
    created,
    barked,
    create: async (...args) => { created.push(args); },
    bark: async (...args) => { barked.push(args); },
  };
}

test('digest mode counts matching events without sending immediately', async () => {
  const db = fakeDb();
  const out = recorder();

  const completed = await notifyHookEvent(
    { userId: 7, harness: 'grok', event: 'response_stop' },
    { db, create: out.create, bark: out.bark }
  );
  assert.equal(completed.queued, true);
  assert.equal(completed.category, 'completed');

  await notifyHookEvent({ userId: 7, harness: 'grok', event: 'permission_denied' }, { db, create: out.create, bark: out.bark });
  await notifyHookEvent({ userId: 7, harness: 'grok', event: 'tool_use_failure' }, { db, create: out.create, bark: out.bark });
  await notifyHookEvent({ userId: 7, harness: 'grok', event: 'tool_use_failure' }, { db, create: out.create, bark: out.bark });

  assert.equal(out.created.length, 0);
  assert.equal(out.barked.length, 0);
  assert.equal(db.rows.get('7|grok|completed').count, 1);
  assert.equal(db.rows.get('7|grok|attention').count, 1);
  assert.equal(db.rows.get('7|grok|error').count, 2);
});

test('activity-only events are dropped in immediate mode but tool calls are counted in digest mode', async () => {
  const immediateDb = fakeDb({ digestEnabled: false });
  const out = recorder();
  const result = await notifyHookEvent(
    { userId: 7, harness: 'grok', event: 'tool_use', toolName: 'run_terminal_command' },
    { db: immediateDb, create: out.create, bark: out.bark }
  );
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'activity');
  assert.equal(immediateDb.rows.size, 0);

  const digestDb = fakeDb();
  const queued = await notifyHookEvent(
    { userId: 7, harness: 'grok', event: 'tool_use', toolName: 'run_terminal_command' },
    { db: digestDb, create: out.create, bark: out.bark }
  );
  assert.equal(queued.queued, true);
  assert.equal(queued.category, 'activity');
  assert.equal(digestDb.rows.get('7|grok|activity').count, 1);
  assert.equal(out.created.length, 0);

  const sessionStart = await notifyHookEvent(
    { userId: 7, harness: 'grok', event: 'session_start' },
    { db: digestDb, create: out.create, bark: out.bark }
  );
  assert.equal(sessionStart.skipped, true);
  assert.equal(sessionStart.reason, 'activity');
});

test('flush sends one Chinese digest and clears rows', async () => {
  const db = fakeDb();
  const out = recorder();
  await notifyHookEvent({ userId: 7, harness: 'grok', event: 'response_stop' }, { db, create: out.create, bark: out.bark });
  await notifyHookEvent({ userId: 7, harness: 'grok', event: 'permission_denied' }, { db, create: out.create, bark: out.bark });
  await notifyHookEvent({ userId: 7, harness: 'grok', event: 'permission_denied' }, { db, create: out.create, bark: out.bark });
  for (let i = 0; i < 5; i += 1) {
    await notifyHookEvent({ userId: 7, harness: 'grok', event: 'tool_use_failure' }, { db, create: out.create, bark: out.bark });
  }

  const result = await flushHookNotifyDigest({ db, create: out.create, bark: out.bark });
  assert.deepEqual(result, { sent: 1, failed: 0, rows: 3 });
  assert.equal(out.created.length, 1);
  assert.equal(out.barked.length, 1);
  assert.equal(out.created[0][1], 'hook_event');
  assert.equal(out.created[0][2], 'CrewRouter · Grok 摘要');
  assert.match(out.created[0][3], /^1 个任务完成，2 个问题待回复，5 个错误。/);
  assert.equal(db.rows.size, 0);
});

test('flush includes tool-call counts in a single-event digest and digest summary', async () => {
  const loneDb = fakeDb();
  const lone = recorder();
  await notifyHookEvent({ userId: 7, harness: 'grok', event: 'response_stop', sessionId: 'sess-abc' }, { db: loneDb, create: lone.create, bark: lone.bark });
  await notifyHookEvent({ userId: 7, harness: 'grok', event: 'tool_use', toolName: 'bash' }, { db: loneDb, create: lone.create, bark: lone.bark });
  await notifyHookEvent({ userId: 7, harness: 'grok', event: 'tool_use', toolName: 'bash' }, { db: loneDb, create: lone.create, bark: lone.bark });
  await flushHookNotifyDigest({ db: loneDb, create: lone.create, bark: lone.bark });
  assert.equal(lone.created.length, 1);
  assert.equal(lone.created[0][3], '会话 sess-abc 已完成。\n期间 2 次工具调用');
  assert.equal(lone.created[0][4].digest, false);
  assert.equal(lone.created[0][4].toolCalls, 2);

  const multiDb = fakeDb();
  const multi = recorder();
  await notifyHookEvent({ userId: 8, harness: 'grok', event: 'response_stop' }, { db: multiDb, create: multi.create, bark: multi.bark });
  await notifyHookEvent({ userId: 8, harness: 'grok', event: 'permission_denied' }, { db: multiDb, create: multi.create, bark: multi.bark });
  await notifyHookEvent({ userId: 8, harness: 'grok', event: 'tool_use', toolName: 'bash' }, { db: multiDb, create: multi.create, bark: multi.bark });
  await flushHookNotifyDigest({ db: multiDb, create: multi.create, bark: multi.bark });
  assert.equal(multi.created.length, 1);
  assert.match(multi.created[0][3], /^1 个任务完成，1 个问题待回复，1 次工具调用。\n· 权限被拒绝/);
  assert.equal(multi.created[0][4].digest, true);
  assert.equal(multi.created[0][4].toolCalls, 1);
  assert.equal(multi.created[0][4].totalEvents, 3);
});

test('flush groups harnesses per user and ignores activity metadata', async () => {
  const db = fakeDb();
  const out = recorder();
  await notifyHookEvent({ userId: 7, harness: 'grok', event: 'response_stop' }, { db, create: out.create, bark: out.bark });
  await notifyHookEvent({ userId: 7, harness: 'claude_code', event: 'tool_use_failure' }, { db, create: out.create, bark: out.bark });
  await flushHookNotifyDigest({ db, create: out.create, bark: out.bark });
  assert.equal(out.created.length, 1);
  assert.equal(out.created[0][2], 'CrewRouter 任务摘要');
  assert.match(out.created[0][3], /^Grok：1 个任务完成\nClaude Code：1 个错误。/);
});

test('a lone event is sent with its full copy instead of a folded summary', async () => {
  const db = fakeDb();
  const out = recorder();
  await notifyHookEvent({
    userId: 7,
    harness: 'grok',
    event: 'response_stop',
    sessionId: '01a259e5-27be-7622-961b-d57bec214d8a',
  }, { db, create: out.create, bark: out.bark });

  const result = await flushHookNotifyDigest({ db, create: out.create, bark: out.bark });
  assert.equal(result.sent, 1);
  assert.equal(out.created.length, 1);
  assert.equal(out.created[0][2], 'CrewRouter · Grok · 任务完成');
  assert.equal(out.created[0][3], '会话 01a259e5-27be-7622… 已完成。');
  assert.equal(out.created[0][4].digest, false);
  assert.equal(out.created[0][4].event, 'response_stop');
  assert.equal(out.barked[0][1], 'CrewRouter · Grok · 任务完成');
});

test('a lone event uses the session title from the cached summary', async () => {
  const db = fakeDb({ summary: '## 分类标签\n修 Bug\n\n## 目标\n修复通知标题只有会话 ID 的问题\n\n## 做了什么\n……' });
  const out = recorder();
  await notifyHookEvent({
    userId: 7,
    harness: 'grok',
    event: 'response_stop',
    sessionId: '01a259e5-27be-7622-961b-d57bec214d8a',
  }, { db, create: out.create, bark: out.bark });

  await flushHookNotifyDigest({ db, create: out.create, bark: out.bark });
  assert.equal(out.created.length, 1);
  assert.equal(out.created[0][3], '会话「修复通知标题只有会话 ID 的问题」已完成。');
});

test('the first user query becomes the title when no summary exists', async () => {
  const db = fakeDb({
    messages: [
      { role: 'system', content: 'You are a harness.' },
      { role: 'user', content: '<system-reminder>注入内容</system-reminder>\n<user_query>把通知里的会话 ID 换成标题</user_query>' },
    ],
  });
  const out = recorder();
  await notifyHookEvent({
    userId: 7,
    harness: 'grok',
    event: 'notification',
    sessionId: 'session-xyz',
    detail: { notificationType: 'permission_prompt' },
  }, { db, create: out.create, bark: out.bark });

  await flushHookNotifyDigest({ db, create: out.create, bark: out.bark });
  assert.equal(out.created.length, 1);
  assert.equal(out.created[0][2], 'CrewRouter · Grok · 需要你处理');
  assert.match(out.created[0][3], /会话「把通知里的会话 ID 换成标题」/);
  assert.doesNotMatch(out.created[0][3], /session-xyz/);
});

test('Codex AGENTS instructions are ignored and the next real user query becomes the title', async () => {
  const db = fakeDb({
    messages: [
      { role: 'system', content: 'You are a harness.' },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: '# AGENTS.md instructions for /data/CrewRouter\n\n<INSTRUCTIONS>\n每次完成对话后都进行 Git 提交\n</INSTRUCTIONS>' },
          { type: 'input_text', text: '<environment_context><cwd>/data/CrewRouter</cwd></environment_context>' },
        ],
      },
      { role: 'user', content: [{ type: 'input_text', text: '检查通知为什么总是重复' }] },
    ],
  });
  const out = recorder();
  await notifyHookEvent({
    userId: 7,
    harness: 'grok',
    event: 'notification',
    sessionId: 'codex-agents-session',
    detail: { notificationType: 'permission_prompt' },
  }, { db, create: out.create, bark: out.bark });

  await flushHookNotifyDigest({ db, create: out.create, bark: out.bark });
  assert.equal(out.created.length, 1);
  assert.match(out.created[0][3], /会话「检查通知为什么总是重复」/);
  assert.doesNotMatch(out.created[0][3], /AGENTS\.md/);
});

test('Codex stops from automatic continuation are suppressed until a new prompt arrives', async () => {
  const events = [
    { seq: 1, user_id: 7, harness: 'codex', session_id: 'codex-loop', event: 'prompt_submit', event_id: 'prompt-1' },
  ];
  const db = fakeDb({ codexEvents: events });
  const out = recorder();
  const base = { userId: 7, harness: 'codex', sessionId: 'codex-loop' };

  events.push({ seq: 2, user_id: 7, harness: 'codex', session_id: 'codex-loop', event: 'response_stop', event_id: 'stop-1', turn_id: 'turn-a' });
  const firstStop = await notifyHookEvent({
    ...base,
    event: 'response_stop',
    eventId: 'stop-1',
    detail: { turn_id: 'turn-a', stop_hook_active: false },
  }, { db, create: out.create, bark: out.bark });
  assert.equal(firstStop.queued, true);

  events.push({ seq: 3, user_id: 7, harness: 'codex', session_id: 'codex-loop', event: 'response_stop', event_id: 'stop-2', turn_id: 'turn-b' });
  const continuation = await notifyHookEvent({
    ...base,
    event: 'response_stop',
    eventId: 'stop-2',
    detail: { turn_id: 'turn-b', stop_hook_active: false },
  }, { db, create: out.create, bark: out.bark });
  assert.equal(continuation.skipped, true);
  assert.equal(continuation.reason, 'codex_continuation');

  events.push({ seq: 4, user_id: 7, harness: 'codex', session_id: 'codex-loop', event: 'prompt_submit', event_id: 'prompt-2', turn_id: 'turn-c' });
  events.push({ seq: 5, user_id: 7, harness: 'codex', session_id: 'codex-loop', event: 'response_stop', event_id: 'stop-3', turn_id: 'turn-c' });
  const realTurn = await notifyHookEvent({
    ...base,
    event: 'response_stop',
    eventId: 'stop-3',
    detail: { turn_id: 'turn-c', stop_hook_active: false },
  }, { db, create: out.create, bark: out.bark });
  assert.equal(realTurn.queued, true);

  const activeHook = await notifyHookEvent({
    ...base,
    event: 'response_stop',
    eventId: 'stop-4',
    detail: { turn_id: 'turn-c', stop_hook_active: true },
  }, { db, create: out.create, bark: out.bark });
  assert.equal(activeHook.skipped, true);
  assert.equal(activeHook.reason, 'stop_hook_active');
});

test('Codex duplicate stops for the same turn id are suppressed', async () => {
  const events = [
    { seq: 1, user_id: 7, harness: 'codex', session_id: 'codex-duplicate', event: 'prompt_submit', event_id: 'prompt-1' },
    { seq: 2, user_id: 7, harness: 'codex', session_id: 'codex-duplicate', event: 'response_stop', event_id: 'stop-1', turn_id: 'turn-1' },
  ];
  const db = fakeDb({ codexEvents: events });
  const out = recorder();
  events.push({ seq: 3, user_id: 7, harness: 'codex', session_id: 'codex-duplicate', event: 'response_stop', event_id: 'stop-2', turn_id: 'turn-1' });
  const duplicate = await notifyHookEvent({
    userId: 7,
    harness: 'codex',
    sessionId: 'codex-duplicate',
    event: 'response_stop',
    eventId: 'stop-2',
    detail: { turn_id: 'turn-1', stop_hook_active: false },
  }, { db, create: out.create, bark: out.bark });
  assert.equal(duplicate.skipped, true);
  assert.equal(duplicate.reason, 'duplicate_turn');
});

test('with no title source the body falls back to the short session id', async () => {
  const db = fakeDb();
  const out = recorder();
  await notifyHookEvent({
    userId: 7,
    harness: 'codex',
    event: 'tool_use_failure',
    sessionId: 'abcdef0123456789abcdef',
  }, { db, create: out.create, bark: out.bark });

  await flushHookNotifyDigest({ db, create: out.create, bark: out.bark });
  assert.equal(out.created.length, 1);
  assert.equal(out.created[0][3].split('\n').pop(), '会话 abcdef0123456789ab…');
});

test('failed digest delivery keeps rows for retry', async () => {
  const db = fakeDb();
  const out = recorder();
  await notifyHookEvent({ userId: 7, harness: 'grok', event: 'response_stop' }, { db, create: out.create, bark: out.bark });
  const result = await flushHookNotifyDigest({
    db,
    create: async () => { throw new Error('db down'); },
    bark: out.bark,
  });
  assert.equal(result.failed, 1);
  assert.equal(db.rows.size, 1);
});

test('digest respects the settings toggle and subscription', async () => {
  const disabledDb = fakeDb({ pushEnabled: false });
  const out = recorder();
  const disabled = await notifyHookEvent({ userId: 7, harness: 'grok', event: 'response_stop' }, { db: disabledDb, create: out.create, bark: out.bark });
  assert.equal(disabled.reason, 'disabled');

  const noRulesDb = fakeDb({ hasRules: false });
  const noRules = await notifyHookEvent({ userId: 7, harness: 'grok', event: 'response_stop' }, { db: noRulesDb, create: out.create, bark: out.bark });
  assert.equal(noRules.queued, true, 'never-configured rules default to all');

  const unsubscribedDb = fakeDb({ subscribed: false });
  const unsubscribed = await notifyHookEvent({ userId: 7, harness: 'grok', event: 'response_stop' }, { db: unsubscribedDb, create: out.create, bark: out.bark });
  assert.notEqual(unsubscribed.reason, 'not subscribed');
});
