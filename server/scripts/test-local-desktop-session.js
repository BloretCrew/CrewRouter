'use strict';
// 离线测试本地桌面会话票据与 Cookie 会话鉴权（不需要 Postgres / 外部网络）。
// 覆盖：
// - 票据服务一次性消费、过期、origin 校验、Map 只存 sha256 不落明文、容量上限；
// - Express + express-session(MemoryStore) + 全局 csrfProtection 挂载真实 passport-auth router；
// - 请求头 token 签票、无 token 拒绝、无 Cookie 拒绝、兑换发 Cookie 与 302 跳 /、重放拒绝；
// - Cookie 会话访问 /auth/passport/redirect-uri、/auth/passport（含 regenerateSession 后保留标记）、
//   完整 OAuth callback（issueSession 后保留标记）以及 Cookie 路径 /passport/cancel 重试不死锁；
// - Host 端口不匹配、非 loopback remoteAddress、票据 origin 不匹配拒绝；
// - 非 Local（CR_RUNTIME !== desktop-local）两个新路由均 404。

const assert = require('assert');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const Module = require('module');

const ticketsService = require('../services/local-desktop-session');
const localPassport = require('../utils/local-passport');
const { csrfProtection } = require('../middleware/csrf');

function makeFakeReq({ host = '127.0.0.1:20003', remoteAddress = '127.0.0.1', session: sess, token, query = {} } = {}) {
  return {
    protocol: 'http',
    socket: { remoteAddress },
    session: sess,
    query,
    get(name) {
      if (name === 'host') return host;
      if (name === 'x-crewrouter-desktop-token') return token;
      return undefined;
    },
  };
}

function testTicketService() {
  for (const origin of ['http://127.0.0.1:20003', 'http://localhost:20003', 'http://[::1]:20003']) {
    assert.strictEqual(ticketsService.normalizeTicketOrigin(origin), origin);
  }
  for (const bad of [
    'https://127.0.0.1:20003', 'http://evil.test:20003', 'http://127.0.0.1',
    'http://user@127.0.0.1:20003', 'http://127.0.0.1:20003/path', 'http://127.0.0.1:20003?x=1',
    'http://127.0.0.1:20003/', 123, '', null,
  ]) {
    assert.throws(() => ticketsService.issueLocalDesktopTicket(bad), /origin/);
  }

  const t1 = ticketsService.issueLocalDesktopTicket('http://127.0.0.1:20003');
  assert(!t1.includes('http'));
  // Map 不存明文票据
  for (const [key, val] of ticketsService.__tickets) {
    assert.match(key, /^[0-9a-f]{64}$/);
    assert(!key.includes(t1) && !JSON.stringify(val).includes(t1), 'Map 不应存明文票据');
  }
  const entry = ticketsService.consumeLocalDesktopTicket(t1);
  assert(entry && entry.origin === 'http://127.0.0.1:20003');
  assert.strictEqual(ticketsService.consumeLocalDesktopTicket(t1), null, '票据不可重放');

  // 过期票据拒绝且被清理
  const now = Date.now();
  const t2 = ticketsService.issueLocalDesktopTicket('http://127.0.0.1:20003', now - ticketsService.TICKET_TTL_MS - 1);
  assert.strictEqual(ticketsService.consumeLocalDesktopTicket(t2, now), null);
  assert(!ticketsService.__tickets.has(crypto.createHash('sha256').update(t2).digest('hex')));

  // 容量上限 MAX_TICKETS
  for (let i = 0; i < ticketsService.MAX_TICKETS + 50; i++) {
    ticketsService.issueLocalDesktopTicket('http://127.0.0.1:20003');
  }
  assert(ticketsService.__tickets.size <= ticketsService.MAX_TICKETS);
  ticketsService.__tickets.clear();
  console.log('local-desktop-session ticket service unit tests passed');
}

async function testHttpAndSessionFlow() {
  const previousRuntime = process.env.CR_RUNTIME;
  const previousToken = process.env.CR_LOCAL_TOKEN;
  process.env.CR_RUNTIME = 'desktop-local';
  process.env.CR_LOCAL_TOKEN = 'test-secret';

  const users = [];
  let verifyIdentity = 'alice';
  const client = {
    release() {},
    async query(sql, params = []) {
      if (sql === 'SELECT * FROM users ORDER BY id FOR UPDATE') return { rows: users };
      if (sql.startsWith('UPDATE users SET passport_username')) { users[0] = { ...users[0], passport_username: params[0] }; return { rows: [users[0]] }; }
      if (sql.includes('INSERT INTO users')) { const u = { id: 1, username: params[0], passport_username: params[1], is_admin: true }; users.push(u); return { rows: [u] }; }
      if (sql.includes('SELECT t.id') || sql.includes('INSERT INTO teams')) return { rows: [{ id: 10 }] };
      if (sql.startsWith('SELECT 1') || sql.includes('pg_database')) return { rows: [] };
      return { rows: [] };
    },
  };
  const pool = {
    connect: async () => client,
    query: async (sql) => sql.includes('SELECT passport_username, is_admin')
      ? { rows: [{ passport_username: 'alice', is_admin: true }] }
      : { rows: [{ edition: 'personal' }] },
  };
  const testConfig = {
    app: { port: 0, sessionSecret: 'local-desktop-test-secret' },
    database: { host: '127.0.0.1', port: 5432, name: 'test_unused', user: 'postgres', password: '' },
    passport: { appId: 'fixture-app', appSecret: 'fixture-secret-value' },
  };

  const loggerStub = { info() {}, warn() {}, error() {}, debug() {} };
  const pluginAuthStub = {
    applyAuthLogin: async () => ({ rejected: false }),
    PluginAuthError: class PluginAuthError extends Error {},
  };
  const originalLoad = Module._load;
  const originalFetch = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({ username: verifyIdentity, apptoken: 'token', email: 'alice@example.test' }));

  Module._load = function (name, parent, isMain) {
    let resolved = null;
    try { resolved = Module._resolveFilename(name, parent); } catch (_) { /* 原生模块或测试桩 */ }
    const serverDir = path.resolve(__dirname, '..');
    if (resolved && resolved.startsWith(serverDir + path.sep)) {
      if (resolved === path.join(serverDir, 'logger.js')) return loggerStub;
      if (resolved === path.join(serverDir, 'models/database.js')) return { pool };
      if (resolved === path.join(serverDir, 'config-loader.js')) return testConfig;
      if (resolved === path.join(serverDir, 'utils/auth-mode.js')) return { getAuthMode: async () => 'passport', AUTH_MODE_LOCK: 0 };
      if (resolved === path.join(serverDir, 'utils/plugin-auth.js')) return pluginAuthStub;
      if (resolved === path.join(serverDir, 'utils/login-reporter.js')) return { reportLoginEvent() {}, reportLogoutEvent() {} };
      if (resolved === path.join(serverDir, 'utils/inject-prompt.js')) return { seedDefaultPrompt: async () => {} };
      if (resolved === path.join(serverDir, 'utils/audit-log.js')) return { ACTIONS: {}, logAction() {} };
      if (resolved === path.join(serverDir, 'routes/auth-invites.js')) return { validateInvite: async () => null };
      if (resolved === path.join(serverDir, 'utils/url-validator.js')) return { validateUrl: async (value) => ({ ok: true, url: new URL(value) }) };
      if (resolved === path.join(serverDir, 'proxy-pool.js') || resolved === path.join(serverDir, 'utils/proxy-pool.js')) {
        return { pinnedFetchValidated: async (check, options) => global.fetch(check.url.toString(), options) };
      }
    }
    return originalLoad.call(this, name, parent, isMain);
  };

  try {
    const router = require('../routes/passport-auth');
    const app = express();
    const store = new session.MemoryStore();
    app.use(session({
      store,
      secret: testConfig.app.sessionSecret,
      resave: false,
      saveUninitialized: false,
      cookie: { httpOnly: true, sameSite: 'lax', path: '/' },
    }));
    app.use(csrfProtection);
    app.use('/auth', router);
    app.get('/test/session-info', (req, res) => res.json({
      id: req.sessionID,
      localDesktopAuthorized: req.session?.localDesktopAuthorized === true,
      localDesktopOrigin: req.session?.localDesktopOrigin || null,
      hasUser: Boolean(req.session?.user),
      csrfToken: Boolean(req.session?.csrfToken),
    }));
    // 故意提供「模拟远端 IP」路由验证 socket.remoteAddress 校验
    app.get('/test/spoof-remote', (req, res) => {
      const fakeReq = Object.create(req);
      fakeReq.socket = { remoteAddress: req.query.ip || '10.1.2.3' };
      try {
        localPassport.validateLocalAccess(fakeReq, undefined, testConfig.app.port);
        res.json({ ok: true });
      } catch (err) { res.status(403).json({ error: err.message }); }
    });

    const listener = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    testConfig.app.port = listener.address().port;
    const port = testConfig.app.port;
    const root = `http://127.0.0.1:${port}`;
    // 供后续与 test-local-passport 一样的会话序列复用
    try {
      async function raw(method, urlPath, { cookie = '', token, host, originHeader, body, headers = {} } = {}) {
        return new Promise((resolve, reject) => {
          const req = http.request({
            hostname: '127.0.0.1',
            port,
            method,
            path: urlPath,
            headers: {
              ...(cookie ? { cookie } : {}),
              ...(token !== undefined ? { 'x-crewrouter-desktop-token': token } : {}),
              ...(host ? { Host: host } : {}),
              ...(originHeader ? { Origin: originHeader } : {}),
              ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
              ...headers,
            },
          }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            }));
          });
          req.on('error', reject);
          if (body) req.end(body); else req.end();
        });
      }

      function pickCookie(res, current = '') {
        const sc = res.headers['set-cookie'];
        return sc && sc.length ? sc[0].split(';')[0] : current;
      }

      // 1. 无 token 无 cookie 拒绝
      const noAuth = await raw('GET', '/auth/passport/redirect-uri');
      assert.strictEqual(noAuth.status, 403);

      // 2. 非 Local 访问新路由一律 404
      process.env.CR_RUNTIME = 'server';
      assert.strictEqual((await raw('POST', '/auth/passport/desktop-ticket', { token: 'test-secret', body: '{}', originHeader: root })).status, 404);
      assert.strictEqual((await raw('GET', '/auth/passport/desktop-ticket/redeem?ticket=x')).status, 404);
      process.env.CR_RUNTIME = 'desktop-local';

      // 3. 无 header token 签票 403（即使持有有效 Cookie 也不能无限签新票——后面再验证）
      assert.strictEqual((await raw('POST', '/auth/passport/desktop-ticket', {
        body: '{}', originHeader: root,
      })).status, 403);

      // 4. 带正确 token 但无 Origin：全局 csrfProtection 拒绝裸 POST（说明 Rust 必须带 Origin）
      assert.strictEqual((await raw('POST', '/auth/passport/desktop-ticket', {
        token: 'test-secret', body: '{}',
      })).status, 403);

      // 5. 正确 token + 同源 Origin 签发成功
      const issued = await raw('POST', '/auth/passport/desktop-ticket', {
        token: 'test-secret', body: '{}', originHeader: root,
      });
      assert.strictEqual(issued.status, 200, issued.body);
      assert.strictEqual(issued.headers['cache-control'], 'no-store');
      const ticketUrl = JSON.parse(issued.body).ticketUrl;
      assert(ticketUrl.startsWith('/auth/passport/desktop-ticket/redeem?ticket='));

      // 6. 无 Cookie GET ticketUrl -> 302 / 并下发 HttpOnly session cookie
      const redeemed = await raw('GET', ticketUrl);
      assert.strictEqual(redeemed.status, 302);
      assert.strictEqual(redeemed.headers.location, '/');
      const setCookie = redeemed.headers['set-cookie'][0];
      assert(/HttpOnly/i.test(setCookie) && /SameSite=Lax/i.test(setCookie), setCookie);
      assert(!/;\s*Secure/i.test(setCookie), 'HTTP 本地 origin 不应设置 Secure Cookie');
      let cookie = pickCookie(redeemed);
      const redeemSid = cookie;

      // 7. 携 Cookie 重放同一 ticketUrl -> 403 错误
      assert.strictEqual((await raw('GET', ticketUrl, { cookie })).status, 403);

      // 8. 携 Cookie（无 header token）访问 redirect-uri -> 200
      const ruri = await raw('GET', '/auth/passport/redirect-uri', { cookie });
      assert.strictEqual(ruri.status, 200, ruri.body);
      assert.deepStrictEqual(JSON.parse(ruri.body), { redirectUri: `${root}/auth/passport/callback` });

      // 9. 携有效 Cookie 也不能调用签票接口（只认请求头 token）
      assert.strictEqual((await raw('POST', '/auth/passport/desktop-ticket', {
        cookie, body: '{}', originHeader: root,
      })).status, 403);

      // 10. 换端口 Host 头拒绝（localOrigin 端口绑定 + session origin 绑定）
      const otherPort = port === 65534 ? port - 1 : port + 1;
      assert.strictEqual((await raw('GET', '/auth/passport/redirect-uri', { cookie, host: `127.0.0.1:${otherPort}` })).status, 403);
      assert.strictEqual((await raw('GET', '/auth/passport/redirect-uri', { cookie, host: 'evil.example.test' })).status, 403);

      // 11. 非 loopback remoteAddress 拒绝（即便 session.localDesktopAuthorized=true）
      assert.strictEqual((await raw('GET', '/test/spoof-remote?ip=10.1.2.3', { cookie })).status, 403);
      assert.strictEqual((await raw('GET', '/test/spoof-remote?ip=127.0.0.1', { cookie })).status, 200);

      // 12. 票据内 origin 与兑换 origin 不一致：localhost 票据不能给 127.0.0.1 用（反之亦然），且消费后作废
      const issued2 = await raw('POST', '/auth/passport/desktop-ticket', { token: 'test-secret', body: '{}', originHeader: root });
      const ticketUrl2 = JSON.parse(issued2.body).ticketUrl;
      const wrongOriginRedeem = await raw('GET', ticketUrl2, { host: `localhost:${port}` });
      assert.strictEqual(wrongOriginRedeem.status, 403);
      assert.strictEqual((await raw('GET', ticketUrl2)).status, 403, 'origin 不符消费后重试正确 origin 也不可再用');

      // 13. validateLocalAccess 直接单元检查（含默认 port 参数从 config-loader 读取）
      const localHost = `127.0.0.1:${port}`;
      assert.strictEqual(
        localPassport.validateLocalAccess(makeFakeReq({ host: localHost, session: { localDesktopAuthorized: true, localDesktopOrigin: root } }), undefined, port),
        root
      );
      assert.throws(() => localPassport.validateLocalAccess(
        makeFakeReq({ host: localHost, session: { localDesktopAuthorized: true, localDesktopOrigin: root }, remoteAddress: '192.168.1.5' }), undefined, port
      ), /token/);
      // 端口省略时回退到 require('../config-loader').app.port（已被 stub 为 testConfig）
      assert.strictEqual(
        localPassport.validateLocalAccess(makeFakeReq({ host: localHost, session: { localDesktopAuthorized: true, localDesktopOrigin: root } })),
        root
      );

      // 14. 完整 Cookie-only 登录流：/passport（regenerate）→ /passport/callback（issueSession）均保留桌面授权标记
      const start = await raw('GET', '/auth/passport', { cookie });
      assert.strictEqual(start.status, 302, start.body);
      cookie = pickCookie(start, cookie); // 检查点：regenerate 后 connect.sid 会变化
      assert.notStrictEqual(cookie, redeemSid, '进入 /passport 后应轮换 session ID');
      let info = await (await raw('GET', '/test/session-info', { cookie })).body;
      info = JSON.parse(info);
      assert.strictEqual(info.localDesktopAuthorized, true, 'regenerateSession 后 localDesktopAuthorized 必须保留');
      assert.strictEqual(info.localDesktopOrigin, root);

      const oauthUrl = new URL(start.headers.location);
      const state = oauthUrl.searchParams.get('state');
      const cb = await raw('GET', `/auth/passport/callback?code=code&state=${encodeURIComponent(state)}`, { cookie });
      assert.strictEqual(cb.status, 302, cb.body);
      cookie = pickCookie(cb, cookie);
      info = JSON.parse((await raw('GET', '/test/session-info', { cookie })).body);
      assert.strictEqual(info.hasUser, true, '回调后应已登录');
      assert.strictEqual(info.localDesktopAuthorized, true, 'issueSession 后 localDesktopAuthorized 仍保留');

      // 15. Cookie 路径 /passport/cancel：撤销 state 但保留 localDesktopAuthorized，随后同一 Cookie 可立即重试 /passport 不死锁
      // 先重新开一个匿名会话（模拟未登录重试场景）验证 cancel 路径
      const freshRedeem = await (async () => {
        const r = await raw('POST', '/auth/passport/desktop-ticket', { token: 'test-secret', body: '{}', originHeader: root });
        const u = JSON.parse(r.body).ticketUrl;
        return raw('GET', u);
      })();
      let anonCookie = pickCookie(freshRedeem);
      const begin = await raw('GET', '/auth/passport', { cookie: anonCookie });
      const beginState = new URL(begin.headers.location).searchParams.get('state');
      anonCookie = pickCookie(begin, anonCookie);
      const cancel = await raw('GET', '/auth/passport/cancel', { cookie: anonCookie });
      assert.strictEqual(cancel.status, 204, cancel.body);
      anonCookie = pickCookie(cancel, anonCookie);
      assert.strictEqual((await raw('GET', `/auth/passport/callback?code=code&state=${beginState}`, { cookie: anonCookie })).status, 403, 'cancel 后原 state 必须失效');
      const infoAfterCookieCancel = await raw('GET', '/test/session-info', { headers: { cookie: anonCookie } });
      info = JSON.parse(infoAfterCookieCancel.body);
      assert.strictEqual(info.localDesktopAuthorized, true, 'Cookie cancel 后仍保留桌面授权');
      assert.strictEqual(info.hasUser, false);
      // 无需 Rust 再签票，直接再次发起登录成功
      const retry = await raw('GET', '/auth/passport', { cookie: anonCookie });
      assert.strictEqual(retry.status, 302, '取消后使用同一桌面 Cookie 可直接重新发起登录');

      // 16. Rust 请求头 token 调 /passport/cancel 仍按原逻辑销毁整个 session
      const cancelByHeader = await raw('GET', '/auth/passport/cancel', { cookie: anonCookie, token: 'test-secret' });
      assert.strictEqual(cancelByHeader.status, 204);
      const infoAfterHeaderCancel = await raw('GET', '/test/session-info', { headers: { cookie: anonCookie } });
      info = JSON.parse(infoAfterHeaderCancel.body);
      assert.strictEqual(info.localDesktopAuthorized, false, 'header token cancel 销毁 session 后桌面标记清空');
      // 用已被 header cancel 的 Cookie 访问 redirect-uri 应 403，需 Rust 重新签票
      assert.strictEqual((await raw('GET', '/auth/passport/redirect-uri', { cookie: anonCookie })).status, 403);

      assert(!require.cache[require.resolve('../models/database')], '离线测试不应加载真实 database 模块');
      assert(!require.cache[require.resolve('../logger')], '离线测试不应加载真实 logger 模块');
      console.log('local-desktop-session HTTP/Cookie/session integration tests passed');
    } finally {
      await new Promise((resolve) => listener.close(resolve));
    }
  } finally {
    Module._load = originalLoad;
    global.fetch = originalFetch;
    if (previousRuntime === undefined) delete process.env.CR_RUNTIME; else process.env.CR_RUNTIME = previousRuntime;
    if (previousToken === undefined) delete process.env.CR_LOCAL_TOKEN; else process.env.CR_LOCAL_TOKEN = previousToken;
  }
}

async function main() {
  testTicketService();
  await testHttpAndSessionFlow();
  console.log('All local desktop session tests passed');
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
