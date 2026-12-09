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

function fakeDb({ pushEnabled = true, digestEnabled = true, subscribed = true, summary = '', messages = null } = {}) {
  const rows = new Map();
  const keyOf = (userId, harness, category) => `${userId}|${harness}|${category}`;
  const db = {
    rows,
    async query(sql, params = []) {
      if (sql.includes('hook_notify_digest_enabled')) {
        return { rows: [{ hook_notify_push_enabled: pushEnabled, hook_notify_digest_enabled: digestEnabled }] };
      }
      if (sql.includes('FROM hook_notify_rules')) {
        return { rows: subscribed ? [{ harness: '*', event_type: '*', tool_name_pattern: '' }] : [] };
      }
      if (sql.includes('FROM session_summaries')) {
        return { rows: summary ? [{ summary }] : [] };
      }
      if (sql.includes('FROM usage_records')) {
        return { rows: messages ? [{ messages }] : [] };
      }
      if (sql.includes('INSERT INTO hook_notify_digest')) {
        const [userId, harness, category, snapshot] = params;
        const key = keyOf(userId, harness, category);
        const current = rows.get(key);
        if (current) {
          current.count += 1;
          current.last_event = JSON.parse(snapshot || '{}');
        } else {
          rows.set(key, { id: String(rows.size + 1), user_id: userId, harness, category, count: 1, last_event: JSON.parse(snapshot || '{}') });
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

test('activity-only events are dropped in digest mode', async () => {
  const db = fakeDb();
  const out = recorder();
  const result = await notifyHookEvent(
    { userId: 7, harness: 'grok', event: 'tool_use', toolName: 'run_terminal_command' },
    { db, create: out.create, bark: out.bark }
  );
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'activity');
  assert.equal(db.rows.size, 0);
  assert.equal(out.created.length, 0);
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
  assert.equal(out.created[0][3], '1 个任务完成，2 个问题待回复，5 个错误。');
  assert.equal(db.rows.size, 0);
});

test('flush groups harnesses per user and ignores activity metadata', async () => {
  const db = fakeDb();
  const out = recorder();
  await notifyHookEvent({ userId: 7, harness: 'grok', event: 'response_stop' }, { db, create: out.create, bark: out.bark });
  await notifyHookEvent({ userId: 7, harness: 'claude_code', event: 'tool_use_failure' }, { db, create: out.create, bark: out.bark });
  await flushHookNotifyDigest({ db, create: out.create, bark: out.bark });
  assert.equal(out.created.length, 1);
  assert.equal(out.created[0][2], 'CrewRouter 任务摘要');
  assert.equal(out.created[0][3], 'Grok：1 个任务完成\nClaude Code：1 个错误。');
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

  const unsubscribedDb = fakeDb({ subscribed: false });
  const unsubscribed = await notifyHookEvent({ userId: 7, harness: 'grok', event: 'response_stop' }, { db: unsubscribedDb, create: out.create, bark: out.bark });
  assert.equal(unsubscribed.reason, 'not subscribed');
});
