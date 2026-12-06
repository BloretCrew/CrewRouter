'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const session = require('express-session');
const cookie = require('cookie');
const signature = require('cookie-signature');
const { preferLatestSessionCookie, isSignedSessionValue, applyEmbeddedSessionCookie, clearSessionCookies } = require('../middleware/session-cookie');

const SECRET = 'session-cookie-test-secret-session-cookie-test-secret';

function signed(sid, secret = SECRET) {
  return encodeURIComponent(`s:${signature.sign(sid, secret)}`);
}

function run(cookieHeader, secret = SECRET) {
  const req = { headers: cookieHeader === undefined ? {} : { cookie: cookieHeader } };
  let called = false;
  preferLatestSessionCookie(secret)(req, {}, () => { called = true; });
  assert.equal(called, true);
  return req.headers.cookie;
}

test('moves the newest signed session cookie ahead of a stale longer-path cookie', () => {
  const stale = signed('stale-session');
  const fresh = signed('fresh-session');
  const header = `theme=dark; connect.sid=${stale}; connect.sid=${fresh}; lang=zh-CN`;

  const reordered = run(header);

  assert.equal(decodeURIComponent(cookie.parse(reordered)['connect.sid']), decodeURIComponent(fresh));
  assert.equal(reordered, `connect.sid=${fresh};theme=dark; connect.sid=${stale}; lang=zh-CN`);
});

test('ignores cookies that are not signed with the session secret', () => {
  const forged = signed('forged-session', 'attacker-secret-attacker-secret-attacker-secret');
  const valid = signed('valid-session');
  const reordered = run(`connect.sid=${forged}; connect.sid=${valid}`);

  assert.equal(decodeURIComponent(cookie.parse(reordered)['connect.sid']), decodeURIComponent(valid));
});

test('supports a rotated secret list and keeps the newest signed value', () => {
  const old = signed('old-session', 'previous-session-secret-previous-session-secret');
  const current = signed('current-session');
  const reordered = run(`connect.sid=${old}; connect.sid=${current}`, [
    SECRET,
    'previous-session-secret-previous-session-secret',
  ]);

  assert.equal(decodeURIComponent(cookie.parse(reordered)['connect.sid']), decodeURIComponent(current));
});

test('leaves single, unrelated and missing cookie headers untouched', () => {
  const single = `connect.sid=${signed('only-session')}`;
  assert.equal(run(single), single);

  const unrelated = 'theme=dark; lang=zh-CN';
  assert.equal(run(unrelated), unrelated);
  assert.equal(run(undefined), undefined);
});

test('isSignedSessionValue rejects unsigned, truncated and malformed values', () => {
  const valid = signed('known-session');
  assert.equal(isSignedSessionValue(valid, [SECRET]), true);
  assert.equal(isSignedSessionValue('plain-session', [SECRET]), false);
  assert.equal(isSignedSessionValue(valid.slice(0, -3), [SECRET]), false);
  assert.equal(isSignedSessionValue('', [SECRET]), false);
});

async function requestSessionWithDuplicateCookies(useFix) {
  const store = new session.MemoryStore();
  const app = express();
  if (useFix) app.use(preferLatestSessionCookie(SECRET));
  app.use(session({
    name: 'connect.sid',
    store,
    secret: SECRET,
    resave: false,
    saveUninitialized: false,
  }));
  app.get('/', (req, res) => res.json({ username: req.session.user?.username || null }));

  await new Promise((resolve) => store.set('stale-session', { cookie: { originalMaxAge: 60000 }, user: { username: 'stale-user' } }, resolve));
  await new Promise((resolve) => store.set('fresh-session', { cookie: { originalMaxAge: 60000 }, user: { username: 'fresh-user' } }, resolve));

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { cookie: `theme=dark; connect.sid=${signed('stale-session')}; connect.sid=${signed('fresh-session')}` },
    });
    return await response.json();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('express-session reads the freshly issued cookie instead of the stale one', async () => {
  assert.deepEqual(await requestSessionWithDuplicateCookies(true), { username: 'fresh-user' });
  assert.deepEqual(await requestSessionWithDuplicateCookies(false), { username: 'stale-user' });
});

function embeddedRequest({ embed = '1', protocol = 'https', forwardedProto } = {}) {
  return {
    protocol,
    secure: protocol === 'https',
    socket: {},
    headers: forwardedProto === undefined ? {} : { 'x-forwarded-proto': forwardedProto },
    session: { cookie: { sameSite: 'lax', secure: false, partitioned: false } },
    get(name) {
      return name === 'x-crewrouter-embed' ? embed : undefined;
    },
  };
}

test('embedded secure login switches the session cookie to partitioned SameSite=None', () => {
  const req = embeddedRequest();
  applyEmbeddedSessionCookie(req);
  assert.equal(req.session.cookie.sameSite, 'none');
  assert.equal(req.session.cookie.secure, true);
  assert.equal(req.session.cookie.partitioned, true);
});

test('recognizes HTTPS from a TLS-terminating reverse proxy', () => {
  const proxied = embeddedRequest({ protocol: 'http', forwardedProto: 'https' });
  applyEmbeddedSessionCookie(proxied);
  assert.deepEqual(proxied.session.cookie, { sameSite: 'none', secure: true, partitioned: true });

  const firstHop = embeddedRequest({ protocol: 'http', forwardedProto: 'https, http' });
  applyEmbeddedSessionCookie(firstHop);
  assert.equal(firstHop.session.cookie.partitioned, true);

  const plain = embeddedRequest({ protocol: 'http', forwardedProto: 'http' });
  applyEmbeddedSessionCookie(plain);
  assert.deepEqual(plain.session.cookie, { sameSite: 'lax', secure: false, partitioned: false });
});

test('embedded cookie attributes require HTTPS and the iframe marker', () => {
  const insecure = embeddedRequest({ protocol: 'http' });
  applyEmbeddedSessionCookie(insecure);
  assert.deepEqual(insecure.session.cookie, { sameSite: 'lax', secure: false, partitioned: false });

  const topLevel = embeddedRequest({ embed: '' });
  applyEmbeddedSessionCookie(topLevel);
  assert.deepEqual(topLevel.session.cookie, { sameSite: 'lax', secure: false, partitioned: false });
});
test('express-session accepts the partitioned cookie from a proxied HTTPS request', async () => {
  const app = express();
  app.use(session({
    name: 'connect.sid',
    store: new session.MemoryStore(),
    secret: SECRET,
    resave: false,
    saveUninitialized: false,
    proxy: true,
    cookie: { httpOnly: true, secure: 'auto', sameSite: 'lax', path: '/' },
  }));
  app.use((req, res, next) => {
    applyEmbeddedSessionCookie(req);
    next();
  });
  app.post('/login', (req, res) => {
    req.session.user = { username: 'alice' };
    res.json({ ok: true });
  });

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}/login`, {
      method: 'POST',
      headers: { 'x-crewrouter-embed': '1', 'x-forwarded-proto': 'https' },
    });
    assert.equal(response.status, 200);
    const setCookie = response.headers.get('set-cookie') || '';
    assert.match(setCookie, /connect\.sid=/);
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /SameSite=None/);
    assert.match(setCookie, /Partitioned/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('logout expires the session cookie on known authenticated paths', () => {
  const cleared = [];
  clearSessionCookies({ clearCookie(name, options) { cleared.push({ name, path: options.path }); } });
  assert.deepEqual(cleared, [
    { name: 'connect.sid', path: '/' },
    { name: 'connect.sid', path: '/console' },
  ]);
});
