'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const PUBLIC_DIR = path.join(__dirname, '../../public');

function loadRoutes({ pool, sessionEnabled = true }) {
  const source = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
  const start = source.indexOf('function sendLoginPage(');
  const end = source.indexOf("app.get('/usage'", start);
  assert.ok(start > 0 && end > start, 'should locate page route block in server/index.js');

  const handlers = new Map();
  const app = {
    get(route, handler) { handlers.set(route, handler); },
  };
  vm.runInNewContext(source.slice(start, end), {
    app,
    path,
    PUBLIC_DIR,
    pool,
    sessionEnabled,
    Logger: { warn() {} },
    clearSessionCookies(res) {
      res.clearedCookies = (res.clearedCookies || 0) + 1;
    },
  });
  return handlers;
}

async function invoke(handler, { session = {}, query = {}, headers = {} } = {}) {
  const req = {
    session,
    query,
    get(name) { return headers[String(name).toLowerCase()] || ''; },
  };
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    set(name, value) { this.headers[name.toLowerCase()] = value; return this; },
    redirect(code, url) { this.statusCode = code; this.headers.location = url; return this; },
    sendFile(file) { this.file = file; return this; },
  };
  req.session && (req.session._req = req);
  await handler(req, res);
  return { req, res };
}

const livePool = { query: async () => ({ rows: [{ '?column?': 1 }] }) };
const emptyPool = { query: async () => ({ rows: [] }) };

test('authenticated root redirects straight to /console without serving login HTML', async () => {
  const routes = loadRoutes({ pool: livePool });
  const { res } = await invoke(routes.get('/'), { session: { user: { id: 7 } } });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/console');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.file, undefined);

  const consoleRes = (await invoke(routes.get('/console'), { session: { user: { id: 7 } } })).res;
  assert.equal(consoleRes.statusCode, 200);
  assert.ok(consoleRes.file.endsWith('app.html'));
});

test('unauthenticated root renders login and /console bounces back to / without looping', async () => {
  const routes = loadRoutes({ pool: emptyPool });
  const login = (await invoke(routes.get('/'), { session: {} })).res;
  assert.equal(login.statusCode, 200);
  assert.ok(login.file.endsWith('index.html'));
  assert.equal(login.headers.location, undefined);

  const bounced = (await invoke(routes.get('/console'), { session: {} })).res;
  assert.equal(bounced.statusCode, 302);
  assert.equal(bounced.headers.location, '/');
  const followUp = (await invoke(routes.get('/'), { session: {} })).res;
  assert.equal(followUp.statusCode, 200);
  assert.ok(followUp.file.endsWith('index.html'));
});

test('session pointing at deleted user is destroyed and never loops', async () => {
  let destroyed = false;
  const session = {
    user: { id: 99 },
    destroy(cb) { destroyed = true; delete this._req.session; cb(); },
  };
  const routes = loadRoutes({ pool: emptyPool });
  const { req, res } = await invoke(routes.get('/'), { session });
  assert.equal(destroyed, true);
  assert.equal(res.statusCode, 200);
  assert.ok(res.file.endsWith('index.html'));
  assert.equal(res.clearedCookies, 1);

  const consoleRes = (await invoke(routes.get('/console'), { session: req.session || {} })).res;
  assert.equal(consoleRes.statusCode, 302);
  const followUp = (await invoke(routes.get('/'), { session: req.session || {} })).res;
  assert.equal(followUp.statusCode, 200);
});

test('DB failure falls back to login page instead of redirecting', async () => {
  const routes = loadRoutes({ pool: { query: async () => { throw new Error('db down'); } } });
  const { res } = await invoke(routes.get('/'), { session: { user: { id: 7 } } });
  assert.equal(res.statusCode, 200);
  assert.ok(res.file.endsWith('index.html'));
});

test('iframe embeds and error/invite links keep rendering login page even when signed in', async () => {
  const routes = loadRoutes({ pool: livePool });
  const iframe = (await invoke(routes.get('/'), {
    session: { user: { id: 7 } },
    headers: { 'sec-fetch-dest': 'iframe' },
  })).res;
  assert.equal(iframe.statusCode, 200);
  assert.ok(iframe.file.endsWith('index.html'));

  for (const query of [{ error: 'login_failed' }, { invite: 'abc' }]) {
    const { res } = await invoke(routes.get('/'), { session: { user: { id: 7 } }, query });
    assert.equal(res.statusCode, 200);
    assert.ok(res.file.endsWith('index.html'));
  }
});

test('non-session mode leaves both routes unguarded', async () => {
  const routes = loadRoutes({ pool: livePool, sessionEnabled: false });
  const root = (await invoke(routes.get('/'), {})).res;
  assert.equal(root.statusCode, 200);
  const consolePage = (await invoke(routes.get('/console'), {})).res;
  assert.equal(consolePage.statusCode, 200);
});
