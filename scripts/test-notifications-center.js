'use strict';

// 通知中心服务端行为回归：未读计数、SSE 推送、全部标记已读与清空。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createHarness() {
  const rows = [];
  let nextId = 1;
  const pool = {
    async query(sql, params = []) {
      const q = String(sql);
      if (/^INSERT INTO user_notifications/i.test(q)) {
        const row = {
          id: nextId++, user_id: params[0], type: params[1], title: params[2], body: params[3],
          metadata: JSON.parse(params[4] || '{}'), read_at: null, created_at: new Date().toISOString(),
        };
        rows.unshift(row);
        return { rows: [row], rowCount: 1 };
      }
      if (/SELECT id FROM user_notifications/i.test(q)) return { rows: [], rowCount: 0 };
      if (/COUNT\(\*\)::int AS unread/i.test(q)) {
        return { rows: [{ unread: rows.filter(r => !r.read_at).length }], rowCount: 1 };
      }
      if (/SELECT id, type, title, body, metadata, read_at, created_at/i.test(q)) return { rows: rows.slice(), rowCount: rows.length };
      if (/SET read_at = COALESCE\(read_at, CURRENT_TIMESTAMP\)\s+WHERE id = \$1 AND user_id = \$2/i.test(q)) {
        const row = rows.find(r => r.id === Number(params[0]));
        if (row) row.read_at = new Date().toISOString();
        return { rows: row ? [{ id: row.id }] : [], rowCount: row ? 1 : 0 };
      }
      if (/UPDATE user_notifications SET read_at = COALESCE\(read_at, CURRENT_TIMESTAMP\) WHERE user_id = \$1/i.test(q)) {
        let n = 0; for (const r of rows) if (!r.read_at) { r.read_at = new Date().toISOString(); n++; }
        return { rows: [], rowCount: n };
      }
      if (/DELETE FROM user_notifications WHERE id = \$1/i.test(q)) {
        const i = rows.findIndex(r => r.id === Number(params[0]));
        if (i >= 0) rows.splice(i, 1);
        return { rows: [], rowCount: i >= 0 ? 1 : 0 };
      }
      if (/DELETE FROM user_notifications WHERE user_id = \$1/i.test(q)) { const n = rows.length; rows.length = 0; return { rows: [], rowCount: n }; }
      if (/SELECT bark_enabled/i.test(q)) {
        return { rows: [{ bark_enabled: false, bark_server_key: null, bark_endpoint: 'https://api.day.app', notify_quota_enabled: true, notify_error_enabled: true }], rowCount: 1 };
      }
      throw new Error('unexpected sql: ' + q.slice(0, 80));
    },
  };

  const notificationsMod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../server/utils/notifications.js'), 'utf8'), {
    module: notificationsMod, exports: notificationsMod.exports, console, setTimeout, clearTimeout, setInterval, clearInterval,
    URL, Buffer, process, JSON, Number, String, Map, Set, Promise,
    require(name) {
      if (name === 'axios') return { post: async () => ({}) };
      if (name === '../config-loader') return { app: { publicOrigin: '' } };
      if (name === '../models/database') return { pool };
      if (name === '../logger') return { warn() {}, error() {}, info() {}, debug() {} };
      if (name === './url-validator') return { validateUrl: async () => ({ ok: true }), normalizeAllowlistOrigin: (v) => v };
      if (name === './pinned-http-agents') return { createPinnedHttpAgents: () => ({ httpAgent: {}, httpsAgent: {}, destroy() {} }) };
      throw new Error('unexpected require: ' + name);
    },
  }, { filename: 'server/utils/notifications.js' });

  const handlers = new Map();
  const router = {
    get(url, ...fns) { handlers.set(`GET ${url}`, fns.at(-1)); },
    put(url, ...fns) { handlers.set(`PUT ${url}`, fns.at(-1)); },
    post(url, ...fns) { handlers.set(`POST ${url}`, fns.at(-1)); },
    delete(url, ...fns) { handlers.set(`DELETE ${url}`, fns.at(-1)); },
  };
  const routeMod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../server/routes/notifications.js'), 'utf8'), {
    module: routeMod, exports: routeMod.exports, console, setTimeout, clearTimeout, setInterval, clearInterval,
    URL, Buffer, process, JSON, Number, String,
    require(name) {
      if (name === 'express') return { Router: () => router };
      if (name === '../middleware/auth') return { requireAuth(req, res, next) { req.authUser = { id: 1 }; next(); } };
      if (name === '../logger') return { warn() {}, error() {}, info() {}, debug() {} };
      if (name === '../utils/notifications') return notificationsMod.exports;
      throw new Error('unexpected route require: ' + name);
    },
  }, { filename: 'server/routes/notifications.js' });

  async function call(method, url, params = {}, body = {}) {
    const entry = handlers.get(`${method} ${url}`);
    assert.ok(entry, `missing route ${method} ${url}`);
    const req = { authUser: { id: 1 }, params, body, query: {}, on() {}, once() {} };
    const res = {
      statusCode: 200, headers: {}, chunks: [],
      status(code) { this.statusCode = code; return this; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      getHeader(k) { return this.headers[k.toLowerCase()]; },
      flushHeaders() { this.flushed = true; },
      write(v) { this.chunks.push(String(v)); return true; },
      end() { this.writableEnded = true; return this; },
      json(v) { this.body = v; this.done = true; return this; },
      on() {},
    };
    await entry(req, res);
    return res;
  }
  return { notifications: notificationsMod.exports, call };
}

test('notification routes expose unread count, live stream, read-all and clear', async () => {
  const h = createHarness();
  await h.notifications.createNotification(1, 'hook_event', 'CrewRouter · Grok · 任务完成', '会话「测试」已完成。', { category: 'completed' });
  await h.notifications.createNotification(1, 'request_error', '请求异常', 'chat 请求异常（HTTP 502）', { statusCode: 502 });

  let res = await h.call('GET', '/notifications/unread-count');
  assert.equal(res.body.unread, 2);

  const stream = await h.call('GET', '/notifications/stream');
  assert.equal(stream.statusCode, 200);
  assert.match(stream.headers['content-type'], /event-stream/);
  assert.match(stream.headers['cache-control'], /no-cache/);
  assert.match(stream.chunks.join(''), /event: unread\ndata: \{"unread":2\}/);

  await h.notifications.createNotification(1, 'hook_event', 'CrewRouter · Grok · 需要你处理', '需要你确认权限', { category: 'attention' });
  const streamText = stream.chunks.join('');
  assert.match(streamText, /event: notifications/);
  assert.match(streamText, /需要你确认权限/);
  assert.match(streamText, /"unread":3/);

  res = await h.call('PUT', '/notifications/read-all');
  assert.equal(res.body.updated, 3);
  assert.match(stream.chunks.join(''), /"allRead":true/);

  res = await h.call('GET', '/notifications/unread-count');
  assert.equal(res.body.unread, 0);

  await h.notifications.closeNotificationStreams();
  await h.call('DELETE', '/notifications');
  res = await h.call('GET', '/notifications');
  assert.deepEqual(res.body, []);
});
