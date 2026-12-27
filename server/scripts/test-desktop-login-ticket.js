'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const test = require('node:test');
const express = require('express');
const session = require('express-session');
const { issueTicket, consumeTicket, _clearTicketsForTests } = require('../services/account/desktop-login-ticket');
const { isPublicPath, isSessionOnly } = require('../constants/route-access');

test.afterEach(() => {
  _clearTicketsForTests();
});

test('ticket unit: issued ticket is random base64url and consumed atomically once', () => {
  const now = 1_700_000_000_000;
  const ticket = issueTicket(42, now);
  assert.match(ticket, /^[A-Za-z0-9_-]{43}$/);
  const second = issueTicket(42, now);
  assert.notEqual(ticket, second);
  assert.equal(consumeTicket(ticket, now + 1000), 42);
  assert.equal(consumeTicket(ticket, now + 1000), null);
  assert.equal(consumeTicket(second, now + 59_999), 42);
});

test('ticket unit: expired, tampered and malformed tickets are rejected without replay', () => {
  const now = Date.now();
  const expired = issueTicket(7, now);
  assert.equal(consumeTicket(expired, now + 60_000), null, 'expiresAt > now must be strict');
  assert.equal(consumeTicket(expired, now + 60_001), null);

  const valid = issueTicket(7, now);
  const lastChar = valid[valid.length - 1] === 'A' ? 'B' : 'A';
  const tampered = valid.slice(0, -1) + lastChar;
  assert.equal(consumeTicket(tampered, now), null);
  assert.equal(consumeTicket(valid, now), 7, 'tampered lookup must not consume the real ticket');

  for (const bad of ['', 'short', 'x'.repeat(31), 'x'.repeat(129), null, undefined, 1234567890123456, {}]) {
    assert.equal(consumeTicket(bad, now), null);
  }

  const syncTickets = [issueTicket(9), issueTicket(9)];
  assert.equal(consumeTicket(syncTickets[0]), 9);
  assert.equal(consumeTicket(syncTickets[0]), null);
});

test('ticket unit: Map keys store only SHA-256 hashes, never plaintext tickets', () => {
  const originalSet = Map.prototype.set;
  const recordedKeys = [];
  let ticket;
  try {
    Map.prototype.set = function (key, value) {
      recordedKeys.push(key);
      return originalSet.call(this, key, value);
    };
    ticket = issueTicket(123);
  } finally {
    Map.prototype.set = originalSet;
  }
  assert.equal(recordedKeys.length, 1);
  assert.match(recordedKeys[0], /^[0-9a-f]{64}$/);
  assert.equal(recordedKeys[0], crypto.createHash('sha256').update(ticket).digest('hex'));
  assert.ok(!recordedKeys.includes(ticket));
  assert.equal(consumeTicket(ticket), 123);
});

test('ticket unit: capacity limit cleans expired tickets and rejects overflow', () => {
  const now = Date.now();
  for (let i = 0; i < 1000; i++) issueTicket(1, now);
  assert.throws(() => issueTicket(1, now), /上限/);
  _clearTicketsForTests();
  for (let i = 0; i < 1000; i++) issueTicket(1, now - 60_001);
  assert.doesNotThrow(() => issueTicket(1, now), 'expired entries should be evicted before capacity check');
});

test('route-access: /oauth/desktop-ticket is public and not session-only', () => {
  assert.equal(isPublicPath('/oauth/desktop-ticket'), true);
  assert.equal(isPublicPath('/oauth/desktop-ticket/extra'), true);
  assert.equal(isSessionOnly('/oauth/desktop-ticket'), false);
  assert.equal(isPublicPath('/oauth/desktop-ticket-evil'), false);
});

function httpRequest(baseUrl, method, path, { headers = {}, body } = {}) {
  const url = new URL(path, baseUrl);
  const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const reqHeaders = { host: url.host, ...headers };
  if (payload && !reqHeaders['content-length']) reqHeaders['content-length'] = payload.length;
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      method,
      path: `${url.pathname}${url.search}`,
      headers: reqHeaders,
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function cookieHeaderFrom(setCookies) {
  return (Array.isArray(setCookies) ? setCookies : [setCookies]).filter(Boolean)
    .map(value => value.split(';')[0]).join('; ');
}

async function startRouteHarness(t) {
  const { pool } = require('../models/database');
  const oauthRouter = require('../routes/oauth');
  const { resolveRequestAuth } = require('../middleware/request-auth');
  const { csrfProtection } = require('../middleware/csrf');

  const originalQuery = pool.query.bind(pool);
  const originalConnect = pool.connect.bind(pool);
  const users = new Map([
    [42, { id: 42, username: 'tauri-user', email: 'tauri@example.com', avatar: '/a.png', is_admin: false, balance: '12.5', refund_balance: '0' }],
  ]);
  const codes = new Map();
  let usedUsersQueries = 0;

  pool.query = async (sql, params = []) => {
    if (/UPDATE oauth_auth_codes SET used = TRUE/.test(sql)) {
      const row = [...codes.values()].find(item => item.code === params[0]);
      if (!row || row.used) return { rows: [], rowCount: 0 };
      row.used = true;
      return { rows: [{ code: row.code }], rowCount: 1 };
    }
    if (/SELECT \* FROM oauth_auth_codes/.test(sql)) {
      const row = codes.get(params[0]) || codes.get(params[1]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (/FROM users WHERE id = \$1/.test(sql)) {
      usedUsersQueries++;
      const user = users.get(Number(params[0]));
      return { rows: user ? [{ ...user }] : [], rowCount: user ? 1 : 0 };
    }
    // DDL / migration statements from ensureOAuthTables run against the mock pool.
    return { rows: [], rowCount: 0 };
  };
  pool.connect = async () => ({
    query: (sql, params) => pool.query(sql, params),
    release() {},
  });

  const app = express();
  app.use(express.json());
  app.use(session({
    name: 'connect.sid',
    secret: 'desktop-ticket-test-secret-key-32bytes',
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', path: '/' },
  }));
  app.use(resolveRequestAuth);
  app.use(csrfProtection);
  app.get('/__test_session_user', (req, res) => res.json({ user: req.session.user || null }));
  app.use('/', oauthRouter);

  const server = await new Promise((resolve) => {
    const instance = http.createServer(app);
    instance.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    pool.query = originalQuery;
    pool.connect = originalConnect;
    await new Promise(resolve => server.close(resolve));
  });

  function seedAuthCode({ userId = 42, ttlMs = 600_000 } = {}) {
    const code = crypto.randomBytes(32).toString('base64url');
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
    const codeHash = crypto.createHash('sha256').update(code).digest('hex');
    codes.set(codeHash, {
      code: codeHash,
      user_id: userId,
      client_id: 'crewrouter-desktop',
      code_challenge: challenge,
      expires_at: new Date(Date.now() + ttlMs),
      used: false,
    });
    return { code, verifier };
  }

  return { baseUrl, seedAuthCode, users, queries: () => usedUsersQueries };
}

test('route integration: desktop-session returns loginUrl and WebView ticket redeem sets HttpOnly session', async (t) => {
  _clearTicketsForTests();
  const { baseUrl, seedAuthCode } = await startRouteHarness(t);
  const { code, verifier } = seedAuthCode();

  // Rust reqwest native call: JSON content-type, no Origin/Referer/sec-fetch headers.
  const exchanged = await httpRequest(baseUrl, 'POST', '/oauth/desktop-session', {
    headers: { 'content-type': 'application/json' },
    body: { client_id: 'crewrouter-desktop', code, code_verifier: verifier },
  });
  assert.equal(exchanged.status, 200, exchanged.text);
  assert.match(String(exchanged.headers['cache-control'] || ''), /no-store/);
  const payload = JSON.parse(exchanged.text);
  assert.equal(payload.ok, true);
  assert.match(payload.loginUrl, /^\/oauth\/desktop-ticket\?ticket=[A-Za-z0-9_%-]+$/);
  assert.ok(exchanged.headers['set-cookie']?.length, 'machine response keeps original session cookie for Electron compat');

  // Tauri WebView navigates fresh (no cookies from reqwest) to loginUrl on target origin.
  const loginPath = payload.loginUrl;
  const redeemed = await httpRequest(baseUrl, 'GET', `${loginPath}&next=https%3A%2F%2Fevil.example`);
  assert.equal(redeemed.status, 302);
  assert.equal(redeemed.headers.location, '/console', 'next param must be ignored');
  assert.match(String(redeemed.headers['cache-control'] || ''), /no-store/);
  const cookies = redeemed.headers['set-cookie'];
  assert.ok(Array.isArray(cookies) && cookies.length > 0, 'WebView must receive Set-Cookie');
  assert.ok(cookies.every(c => /HttpOnly/i.test(c)), 'session cookie must be HttpOnly');

  const cookieHeader = cookieHeaderFrom(cookies);
  const sessionCheck = await httpRequest(baseUrl, 'GET', '/__test_session_user', { headers: { cookie: cookieHeader } });
  assert.equal(sessionCheck.status, 200);
  assert.equal(JSON.parse(sessionCheck.text).user?.id, 42);
  assert.equal(JSON.parse(sessionCheck.text).user?.method, 'oauth_desktop_ticket');

  // Replay with the already-consumed ticket fails with 400 and sets no cookie.
  const replay = await httpRequest(baseUrl, 'GET', loginPath, { headers: { cookie: cookieHeader } });
  assert.equal(replay.status, 400);
  assert.match(String(replay.headers['content-type'] || ''), /text\/html/);
  assert.match(replay.text, /登录票据无效或已过期，请回到 CrewRouter Desktop 重新登录。/);
  assert.equal(replay.headers['set-cookie'], undefined);
});

test('route integration: invalid, missing and deleted-user tickets return 400 without Set-Cookie', async (t) => {
  _clearTicketsForTests();
  const { baseUrl, users } = await startRouteHarness(t);

  for (const target of ['/oauth/desktop-ticket', '/oauth/desktop-ticket?ticket=short', '/oauth/desktop-ticket?ticket=' + 'a'.repeat(129)]) {
    const res = await httpRequest(baseUrl, 'GET', target);
    assert.equal(res.status, 400);
    assert.equal(res.headers['set-cookie'], undefined);
  }

  const ghostTicket = issueTicket(99999);
  const ghost = await httpRequest(baseUrl, 'GET', `/oauth/desktop-ticket?ticket=${ghostTicket}`);
  assert.equal(ghost.status, 400);
  assert.equal(ghost.headers['set-cookie'], undefined);

  const knownTicket = issueTicket(42);
  users.clear();
  const deletedUser = await httpRequest(baseUrl, 'GET', `/oauth/desktop-ticket?ticket=${knownTicket}`);
  assert.equal(deletedUser.status, 400);
  assert.equal(deletedUser.headers['set-cookie'], undefined);
});

test('route integration: concurrent redemption of one ticket yields exactly one session', async (t) => {
  _clearTicketsForTests();
  const { baseUrl } = await startRouteHarness(t);
  const ticket = issueTicket(42);
  const results = await Promise.all(
    Array.from({ length: 16 }, () => httpRequest(baseUrl, 'GET', `/oauth/desktop-ticket?ticket=${ticket}`))
  );
  const successes = results.filter(r => r.status === 302);
  const failures = results.filter(r => r.status === 400);
  assert.equal(successes.length, 1);
  assert.equal(failures.length, 15);
  assert.equal(successes[0].headers.location, '/console');
  for (const failure of failures) assert.equal(failure.headers['set-cookie'], undefined);
});
