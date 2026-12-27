'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../..');
const settingsSource = fs.readFileSync(path.join(root, 'server/routes/admin/settings.js'), 'utf8');
const ratesSource = fs.readFileSync(path.join(root, 'server/utils/automatic-billing-rates.js'), 'utf8');

function loadHandler(runImpl) {
  const start = settingsSource.indexOf("router.post('/billing-rates/run-now',");
  assert.ok(start >= 0, 'run-now route exists');
  const end = settingsSource.indexOf('\n});', start) + 4;
  const calls = [];
  let registered = null;
  const router = { post(route, ...handlers) { registered = { route, handlers }; } };
  const logger = { info: (...args) => calls.push(['info', ...args]), error: (...args) => calls.push(['error', ...args]) };
  const requireAuth = function requireAuth() {};
  const requireAdmin = function requireAdmin() {};
  const context = {
    router, requireAuth, requireAdmin, Logger: logger, pool: { query() {} },
    require(name) {
      if (name === '../../utils/automatic-billing-rates') return { runScheduledUpdate: runImpl };
      throw new Error(`unexpected require: ${name}`);
    }
  };
  vm.runInNewContext(settingsSource.slice(start, end), context);
  return { handlers: registered.handlers, requireAuth, requireAdmin, calls, async run() {
    const req = { session: { user: { id: 1, isAdmin: true } } };
    const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; return this; } };
    for (const h of registered.handlers) await h(req, res, () => {});
    return res;
  } };
}

test('run-now route requires auth + admin and forces scheduled update bypassing interval', async () => {
  const args = [];
  const h = loadHandler(async (...a) => { args.push(a); return { updated: 7 }; });
  assert.equal(h.handlers[0], h.requireAuth);
  assert.equal(h.handlers[1], h.requireAdmin);
  const res = await h.run();
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.updated, 7);
  assert.equal(args.length, 1);
  assert.equal(args[0][1].force, true, '手动执行传入 force 跳过 not_due 间隔判断');
  assert.ok(ratesSource.includes('if (!dependencies.force && Number.isFinite(lastAt)'), 'runScheduledUpdate 保留非 force 时的间隔判断');
});

test('run-now route maps disabled and locked skips to 409 with actionable messages', async () => {
  const disabled = await loadHandler(async () => ({ skipped: 'disabled' })).run();
  assert.equal(disabled.statusCode, 409);
  assert.match(disabled.body.error, /尚未启用/);

  const locked = await loadHandler(async () => ({ skipped: 'locked' })).run();
  assert.equal(locked.statusCode, 409);
  assert.match(locked.body.error, /正在运行/);

  const failed = await loadHandler(async () => { throw new Error('预览后倍率已修改'); }).run();
  assert.equal(failed.statusCode, 400);
  assert.match(failed.body.error, /预览后倍率已修改/);
});
