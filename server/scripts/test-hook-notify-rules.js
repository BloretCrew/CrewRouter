'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../routes/hook-notify-rules.js'), 'utf8');

function loadRoute() {
  const handlers = new Map();
  const inserted = [];
  const updates = [];
  const router = {
    get(url, ...fns) { handlers.set(`GET ${url}`, fns.at(-1)); },
    put(url, ...fns) { handlers.set(`PUT ${url}`, fns.at(-1)); },
  };
  const pool = {
    async query(sql, params) {
      if (sql.includes('hook_notify_push_enabled')) {
        return { rows: [{ hook_notify_push_enabled: true, hook_notify_digest_enabled: true }] };
      }
      if (sql.includes('UPDATE users SET hook_notify_digest_enabled')) {
        updates.push({ column: 'digest', enabled: params[1] });
        return { rows: [] };
      }
      if (sql.includes('SELECT DISTINCT harness')) return { rows: [{ harness: 'codex', event_type: '*' }] };
      throw new Error(`unexpected query: ${sql}`);
    },
    async connect() {
      return {
        async query(sql, params) {
          if (sql === 'BEGIN' || sql === 'DELETE FROM hook_notify_rules WHERE user_id = $1' || sql === 'COMMIT') return { rows: [] };
          if (sql.includes('SELECT id FROM users')) return { rows: [{ id: params[0] }] };
          if (sql.includes('INSERT INTO hook_notify_rules')) {
            inserted.push({ harness: params[1], eventType: params[2] });
            return { rows: [] };
          }
          throw new Error(`unexpected transaction query: ${sql}`);
        },
        release() {},
      };
    },
  };
  const context = {
    module: { exports: {} },
    require(name) {
      if (name === 'express') return { Router: () => router };
      if (name === '../models/database') return { pool };
      if (name === '../logger') return { error() {} };
      if (name === '../middleware/auth') return { requireAuth() {} };
      if (name === '../utils/request-source') return { HARNESS_SOURCES: ['claude_code', 'codex'] };
      if (name === '../utils/hook-notify') return { digestWindowMs: () => 60000 };
      throw new Error(`Unexpected fixture dependency: ${name}`);
    },
  };
  vm.runInNewContext(SOURCE, context);
  return {
    EVENT_TYPES: context.module.exports.EVENT_TYPES,
    async call(url, req, method = 'GET') {
      const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
      await handlers.get(`${method} ${url}`)(req, res);
      return res;
    },
    inserted,
    updates,
  };
}

test('hook notification settings accept every canonical client event and expose the supported list', async () => {
  const route = loadRoute();
  const expected = [
    'session_start', 'session_end', 'prompt_submit', 'tool_use', 'tool_use_failure',
    'permission_denied', 'notification', 'response_stop', 'response_stop_failure',
    'subagent_start', 'subagent_stop', 'pre_compact', 'post_compact',
  ];
  assert.deepEqual([...route.EVENT_TYPES], expected);

  const read = await route.call('/hook-notify-rules', { authUser: { id: 1 } });
  assert.equal(read.statusCode, 200);
  assert.equal(read.body.pushEnabled, true);
  assert.deepEqual([...read.body.selection.harnesses], ['codex']);
  assert.deepEqual([...read.body.selection.eventTypes], []);
  assert.deepEqual([...read.body.available.eventTypes], expected);
  assert.deepEqual([...read.body.available.harnesses], ['claude_code', 'codex']);
  assert.equal(read.body.digest.enabled, true);
  assert.equal(read.body.digest.windowSeconds, 60);

  const write = await route.call('/hook-notify-rules/selection', {
    authUser: { id: 1 },
    body: { harnesses: ['claude_code'], eventTypes: ['prompt_submit', 'post_compact', 'not_real', '*'] },
  }, 'PUT');
  assert.equal(write.statusCode, 200);
  assert.equal(write.body.ruleCount, 3);
  assert.deepEqual(route.inserted, [
    { harness: 'claude_code', eventType: 'prompt_submit' },
    { harness: 'claude_code', eventType: 'post_compact' },
    { harness: 'claude_code', eventType: '*' },
  ]);
});

test('hook notification settings still fall back to wildcard selections', async () => {
  const route = loadRoute();
  const write = await route.call('/hook-notify-rules/selection', {
    authUser: { id: 1 },
    body: { harnesses: [], eventTypes: [] },
  }, 'PUT');
  assert.equal(write.statusCode, 200);
  assert.equal(write.body.ruleCount, 1);
  assert.deepEqual(route.inserted, [{ harness: '*', eventType: '*' }]);
});

test('hook notification digest toggle persists the flag', async () => {
  const route = loadRoute();
  const write = await route.call('/hook-notify-rules/digest', {
    authUser: { id: 7 },
    body: { enabled: false },
  }, 'PUT');
  assert.equal(write.statusCode, 200);
  assert.equal(write.body.success, true);
  assert.equal(write.body.digest.enabled, false);
  assert.deepEqual(route.updates, [{ column: 'digest', enabled: false }]);
});
