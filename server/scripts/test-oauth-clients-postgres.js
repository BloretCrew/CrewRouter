'use strict';

// Isolated PostgreSQL integration for the admin OAuth client routes.
// No application database, config or logger is loaded; the temporary cluster
// listens only on its own Unix socket and is removed before exit.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { Pool } = require('pg');
const speakeasy = require('speakeasy');
const { encodeCBOR } = require('@levischuck/tiny-cbor');
const { getWebAuthnConfig } = require('../utils/PassKey');
const oauthClients = require('../utils/oauth-clients');

function executable(name) {
  const dirs = [...String(process.env.PATH || '').split(path.delimiter), '/usr/bin', '/usr/pgsql-18/bin', '/usr/pgsql-17/bin', '/usr/pgsql-16/bin', '/usr/pgsql-15/bin', '/usr/pgsql-14/bin'];
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch {}
  }
  throw new Error(`Isolated PostgreSQL test requires ${name}`);
}

function createCluster() {
  const initdb = executable('initdb');
  const pgctl = executable('pg_ctl');
  const root = fs.mkdtempSync('/tmp/cr-oauth-clients-');
  const data = path.join(root, 'data');
  const socket = path.join(root, 'socket');
  fs.mkdirSync(socket, { mode: 0o700 });
  const asRoot = process.getuid?.() === 0;
  let runuser;
  if (asRoot) {
    runuser = executable('runuser');
    const uid = Number(execFileSync('id', ['-u', 'postgres'], { encoding: 'utf8' }).trim());
    const gid = Number(execFileSync('id', ['-g', 'postgres'], { encoding: 'utf8' }).trim());
    fs.chownSync(root, uid, gid); fs.chownSync(socket, uid, gid);
  }
  const cleanEnv = { PATH: process.env.PATH, LANG: 'C', LC_ALL: 'C' };
  const run = (command, args) => execFileSync(asRoot ? runuser : command,
    asRoot ? ['-u', 'postgres', '--', command, ...args] : args,
    { cwd: root, env: cleanEnv, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
  let started = false;
  try {
    run(initdb, ['-D', data, '-U', 'postgres', '--auth-local=trust', '--auth-host=reject', '--no-locale', '--encoding=UTF8']);
    started = true;
    run(pgctl, ['-D', data, '-l', path.join(root, 'postgres.log'), '-w', '-t', '15', 'start', '-o',
      `-p 54328 -k '${socket}' -h '' -c shared_preload_libraries='' -c session_preload_libraries='' -c local_preload_libraries='' -c max_connections=12 -c fsync=off -c synchronous_commit=off -c full_page_writes=off`]);
  } catch (error) {
    if (started && fs.existsSync(path.join(data, 'postmaster.pid'))) run(pgctl, ['-D', data, '-m', 'immediate', '-w', 'stop']);
    if (!fs.existsSync(path.join(data, 'postmaster.pid'))) fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    data, socket,
    connection: { host: socket, port: 54328, user: 'postgres', database: 'postgres', password: 'isolated-test-only', ssl: false, connectionTimeoutMillis: 5000, application_name: 'crewrouter-isolated-oauth-clients-test' },
    stop() {
      run(pgctl, ['-D', data, '-m', 'immediate', '-w', '-t', '15', 'stop']);
      assert.equal(fs.existsSync(path.join(data, 'postmaster.pid')), false, 'confirm the temporary server stopped before cleanup');
      fs.rmSync(root, { recursive: true, force: true });
      assert.equal(fs.existsSync(root), false);
    },
  };
}

function createRouter() {
  const routes = new Map();
  const router = {
    use() {},
    get(route, ...handlers) { routes.set(`GET ${route}`, handlers); },
    post(route, ...handlers) { routes.set(`POST ${route}`, handlers); },
    put(route, ...handlers) { routes.set(`PUT ${route}`, handlers); },
    delete(route, ...handlers) { routes.set(`DELETE ${route}`, handlers); },
  };
  return { router, routes };
}

function loadOAuth(pool, configOverride = { oauth: { issuer: 'https://router.example.test' } }) {
  const { router, routes } = createRouter();
  const module = { exports: {} };
  const file = path.resolve(__dirname, '../routes/oauth.js');
  const mocks = {
    express: { Router: () => router },
    '../models/database': { pool },
    '../logger': { info() {}, warn() {}, error() {} },
    '../config-loader': configOverride,
    '../middleware/auth': { requireAuth(req, res, next) { if (!req.session?.user) return res.status(401).json({ error: 'login_required' }); next(); } },
    '../middleware/csrf': {
      ensureCsrfToken(req) { req.session.csrfToken ||= 'test-csrf-token'; return req.session.csrfToken; },
      csrfProtection(req, res, next) {
        if (req.path !== '/oauth/device/authorize') return next();
        if (req.body?._csrf === req.session?.csrfToken && req.session?.csrfToken) return next();
        return res.status(403).json({ error: 'CSRF 校验失败', type: 'csrf_failed' });
      },
    },
  };
  vm.runInNewContext(fs.readFileSync(file, 'utf8') + '\nmodule.exports._test = { migrateLegacyAuthorizations };', {
    module,
    exports: module.exports,
    Buffer,
    URL,
    __dirname: path.dirname(file),
    process: { env: {} },
    require(name) {
      if (mocks[name]) return mocks[name];
      return name.startsWith('.') ? require(path.resolve(path.dirname(file), name)) : require(name);
    },
  }, { filename: file });
  return { ensureOAuthTables: module.exports.ensureOAuthTables, routes, ...module.exports._test };
}

function loadAdmin(pool, ensureOAuthTables) {
  const { router, routes } = createRouter();
  const module = { exports: {} };
  const file = path.resolve(__dirname, '../routes/admin-oauth-clients.js');
  const mocks = {
    express: { Router: () => router },
    '../models/database': { pool },
    '../logger': { info() {}, warn() {}, error() {} },
    '../config-loader': { oauth: { clients: [] } },
    '../middleware/auth': { requireAuth(_req, _res, next) { next(); }, requireAdmin(_req, _res, next) { next(); } },
    '../utils/audit-log': { ACTIONS: { ADMIN_OAUTH_CLIENT: 'admin.oauth_client' }, logAction: async () => {} },
    '../utils/oauth-clients': oauthClients,
    './oauth': { ensureOAuthTables },
  };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module,
    exports: module.exports,
    Buffer,
    URL,
    __dirname: path.dirname(file),
    process: { env: {} },
    require(name) {
      if (mocks[name]) return mocks[name];
      return name.startsWith('.') ? require(path.resolve(path.dirname(file), name)) : require(name);
    },
  }, { filename: file });
  return {
    routes,
    async call(method, route, { body = {}, params = {}, session = { user: { id: 1, username: 'admin' } } } = {}) {
      const handlers = routes.get(`${method} ${route}`);
      assert(handlers, `${method} ${route} is registered`);
      const response = {
        statusCode: 200,
        body: null,
        status(value) { this.statusCode = value; return this; },
        json(value) { this.body = value; return this; },
      };
      await handlers.at(-1)({ body, params, session, headers: {}, ip: '127.0.0.1', get() { return ''; } }, response);
      return response;
    },
  };
}

function createOAuthCaller(routes) {
  return async function call(method, route, {
    query = {}, body = {}, headers = {}, session = { user: { id: 1, username: 'alice' } }, sessionID = 'approval-session',
  } = {}) {
    const handlers = routes.get(`${method} ${route}`);
    assert(handlers, `${method} ${route} is registered`);
    const response = {
      statusCode: 200,
      body: null,
      headers: {},
      status(value) { this.statusCode = value; return this; },
      json(value) { this.body = value; return this; },
      send(value) { this.body = value; return this; },
      sendFile() { this.sentFile = true; return this; },
      set(name, value) { this.headers[name] = value; return this; },
      redirect(status, url) { this.statusCode = status; this.location = url; return this; },
    };
    const request = {
      query, body, headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, session, sessionID, path: route, method, ip: '127.0.0.1', baseUrl: '', originalUrl: route,
      get() { return ''; },
    };
    for (const middleware of handlers.slice(0, -1)) {
      let continued = false;
      await middleware(request, response, () => { continued = true; });
      if (response.statusCode >= 400) return response;
      if (!continued) return response;
    }
    await handlers.at(-1)(request, response);
    return response;
  };
}

function authenticator() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const id = crypto.randomBytes(32).toString('base64url');
  const cose = encodeCBOR(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]));
  const credential = { credentialID: id, credentialPublicKey: Buffer.from(cose).toString('base64url'), counter: 0 };
  const { origin, rpID } = getWebAuthnConfig();
  let counter = 0;
  return { credential, sign(challenge, flags = 0x05) {
    const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', origin, challenge }));
    const authenticatorData = Buffer.alloc(37);
    crypto.createHash('sha256').update(rpID).digest().copy(authenticatorData);
    authenticatorData[32] = flags;
    authenticatorData.writeUInt32BE(++counter, 33);
    const signature = crypto.sign('sha256', Buffer.concat([authenticatorData, crypto.createHash('sha256').update(clientDataJSON).digest()]), privateKey);
    return { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response: {
      clientDataJSON: clientDataJSON.toString('base64url'), authenticatorData: authenticatorData.toString('base64url'), signature: signature.toString('base64url'),
    } };
  } };
}

async function verifyApprovalFactors(pool, call, publicParams) {
  const client_id = 'crewrouter-cli';
  const scope = 'gateway:invoke console:read console:write admin:manage';
  const headers = { accept: 'application/json', 'content-type': 'application/json' };
  const key = authenticator();
  const secret = speakeasy.generateSecret().base32;
  const csrfToken = 'test-csrf-token';
  async function newApproval(kind, session) {
    let params = { ...publicParams, client_id, scope, state: crypto.randomUUID() };
    if (kind === 'device') {
      const started = await call('POST', '/oauth/device/code', { body: { client_id, scope }, session: {} });
      assert.equal(started.statusCode, 200);
      params = { user_code: started.body.user_code };
    }
    return {
      params,
      challenge: method => call('POST', '/oauth/authorize/passkey', { session, headers, body: { ...params, _csrf: csrfToken, verification_method: method } }),
      approve: (proof = {}, sessionID) => call('POST', kind === 'code' ? '/oauth/authorize/approve' : '/oauth/device/authorize', {
        session, sessionID, headers, body: { ...params, _csrf: csrfToken, decision: 'approve', ...proof },
      }),
    };
  }
  let id = 10;
  for (const kind of ['code', 'device']) {
    for (const method of ['passkey', 'totp']) {
      id++;
      const session = { user: { id, username: 'mfa-user' }, csrfToken };
      await pool.query('INSERT INTO users (id, two_factor_enabled, totp_secret, passkeys) VALUES ($1, $2, $3, $4)', [id,
        method === 'totp', JSON.stringify({ base32: secret }), JSON.stringify(method === 'passkey' ? [key.credential] : [])]);
      const approval = await newApproval(kind, session);
      if (kind === 'code') {
        const info = await call('GET', '/oauth/authorize/info', { session, query: approval.params });
        assert.equal(info.statusCode, 200);
        assert.deepEqual(Array.from(info.body.scopes), ['gateway:invoke', 'console:read', 'console:write']);
        assert.deepEqual(Array.from(info.body.stepUp.methods), [method]);
      } else {
        const page = await call('GET', '/oauth/device', { session, query: approval.params });
        assert.match(page.body, new RegExp(`data-methods="${method}"`));
        assert.doesNotMatch(page.body, /admin:manage/);
      }
      assert.equal((await approval.approve()).statusCode, 403);
      const expired = await approval.challenge(method);
      assert.equal(expired.statusCode, 200);
      await pool.query("UPDATE oauth_approval_challenges SET expires_at = now() - interval '1 second' WHERE challenge = $1", [expired.body.challenge]);
      assert.equal((await approval.approve({ challenge: expired.body.challenge })).statusCode, 403);
      const issued = await approval.challenge(method);
      assert.equal(issued.statusCode, 200);
      if (method === 'passkey') assert.equal(issued.body.userVerification, 'required');
      const { challenge } = issued.body;
      const proof = { challenge, ...(method === 'passkey' ? { passkey: key.sign(challenge) }
        : { totp: speakeasy.totp({ secret, encoding: 'base32' }) }) };
      const other = await newApproval(kind, session);
      assert.equal((await other.approve(proof)).statusCode, 403);
      assert.equal((await approval.approve(proof, 'other-session')).statusCode, 403);
      const passed = await approval.approve(proof);
      assert.equal(passed.statusCode, 200, JSON.stringify(passed.body));
      assert.equal((await approval.approve(proof)).statusCode, kind === 'device' ? 400 : 429);
      await pool.query('DELETE FROM oauth_approval_attempts WHERE user_id = $1', [id]);
      assert.equal((await other.approve(proof)).statusCode, 403);
      if (kind === 'code') assert.equal((await approval.approve(proof)).statusCode, 403);
      const fresh = await other.challenge(method);
      assert.equal(fresh.statusCode, 200);
      const badProof = method === 'passkey' ? { passkey: key.sign(fresh.body.challenge, 0x01) } : { totp: proof.totp };
      assert.equal((await other.approve({ challenge: fresh.body.challenge, ...badProof })).statusCode, 403);
      assert.equal((await pool.query('SELECT mfa_method FROM oauth_authorizations WHERE user_id = $1', [id])).rows[0].mfa_method, method);
      assert.equal((await pool.query('SELECT count(*) FROM oauth_approval_challenges WHERE challenge = $1', [challenge])).rows[0].count, '0');
      console.log(`OAuth ${kind}: ${method}-only approved; missing, expired, cross-request, cross-session, and replay rejected`);
    }
  }
}

async function main() {
  const cluster = createCluster();
  const pool = new Pool({ ...cluster.connection, max: 4 });
  try {
    assert.equal((await pool.query('SHOW data_directory')).rows[0].data_directory, cluster.data);
    assert.equal((await pool.query('SHOW listen_addresses')).rows[0].listen_addresses, '');
    assert.equal((await pool.query('SHOW unix_socket_directories')).rows[0].unix_socket_directories, cluster.socket);

    const oauth = loadOAuth(pool);
    const ensureOAuthTables = oauth.ensureOAuthTables;
    await pool.query('CREATE TABLE users (id INTEGER PRIMARY KEY, is_admin BOOLEAN, two_factor_enabled BOOLEAN, totp_secret JSONB, passkeys JSONB); INSERT INTO users (id) VALUES (1)');
    await ensureOAuthTables();
    await pool.query('CREATE TABLE api_keys (id SERIAL PRIMARY KEY, user_id INTEGER, enabled BOOLEAN, name TEXT)');
    const admin = loadAdmin(pool, ensureOAuthTables);
    const oauthCall = createOAuthCaller(oauth.routes);

    const metadataHandlers = oauth.routes.get('GET /.well-known/oauth-authorization-server');
    const metadataResponse = { statusCode: 200, headers: {}, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; return this; }, set(name, value) { this.headers[name] = value; return this; } };
    metadataHandlers.at(-1)({ protocol: 'https', get() { return 'router.example.test'; } }, metadataResponse);
    assert.equal(metadataResponse.body.issuer, 'https://router.example.test');
    assert.equal(metadataResponse.body.device_authorization_endpoint, 'https://router.example.test/oauth/device/code');
    assert.ok(metadataResponse.body.grant_types_supported.includes('urn:ietf:params:oauth:grant-type:device_code'));

    const columns = (await pool.query(`
      SELECT column_name FROM information_schema.columns
       WHERE table_name = 'oauth_clients' ORDER BY ordinal_position
    `)).rows.map((row) => row.column_name);
    for (const column of ['client_type', 'redirect_uris', 'scopes', 'allow_loopback_any_path', 'secret_hash', 'secret_hint', 'description', 'logo_uri', 'enabled', 'updated_at']) {
      assert(columns.includes(column), `oauth_clients.${column} exists`);
    }
    const builtins = await pool.query("SELECT client_id FROM oauth_clients WHERE first_party = TRUE ORDER BY client_id");
    assert.deepEqual(builtins.rows.map((row) => row.client_id), ['blora-agent', 'blora-github-actions', 'crewrouter-cli', 'crewrouter-desktop', 'crewrouter-helper']);

    // 未登记的公共客户端首次授权时自动注册（无需管理员预先登记）。
    const autoVerifier = 'auto-verifier-' + 'y'.repeat(50);
    const autoChallenge = crypto.createHash('sha256').update(autoVerifier, 'ascii').digest('base64url');
    const autoParams = {
      client_id: 'detexam',
      response_type: 'code',
      redirect_uri: 'http://127.0.0.1:38123/callback',
      scope: 'gateway:invoke',
      state: 'auto-state',
      code_challenge: autoChallenge,
      code_challenge_method: 'S256',
      client_name: 'Det Exam',
    };
    const autoInfo = await oauthCall('GET', '/oauth/authorize/info', { query: autoParams });
    assert.equal(autoInfo.statusCode, 200, JSON.stringify(autoInfo.body));
    assert.equal(autoInfo.body.client.id, 'detexam');
    assert.equal(autoInfo.body.client.name, 'Det Exam');
    const autoRow = (await pool.query('SELECT * FROM oauth_clients WHERE client_id = $1', ['detexam'])).rows[0];
    assert.equal(autoRow.client_type, 'public');
    assert.deepEqual(autoRow.scopes, ['gateway:invoke']);
    assert.deepEqual(autoRow.redirect_uris, ['http://127.0.0.1:38123/callback']);
    assert.equal(autoRow.allow_loopback_any_path, false);
    // 登记后回调严格匹配首次值（回环忽略端口，路径必须一致）。
    const autoInfoOtherPort = await oauthCall('GET', '/oauth/authorize/info', {
      query: { ...autoParams, redirect_uri: 'http://127.0.0.1:49999/callback' },
    });
    assert.equal(autoInfoOtherPort.statusCode, 200);
    const autoBadRedirect = await oauthCall('GET', '/oauth/authorize/info', {
      query: { ...autoParams, redirect_uri: 'http://127.0.0.1:38123/other' },
    });
    assert.equal(autoBadRedirect.statusCode, 400);
    assert.equal(autoBadRedirect.body.error, 'invalid_redirect_uri');
    // 完成授权码 + PKCE 换取令牌。
    const autoApprove = await oauthCall('POST', '/oauth/authorize/approve', {
      body: { ...autoParams, decision: 'approve' },
    });
    assert.equal(autoApprove.statusCode, 302);
    const autoCode = new URL(autoApprove.location).searchParams.get('code');
    const autoToken = await oauthCall('POST', '/oauth/token', {
      body: {
        grant_type: 'authorization_code', code: autoCode, client_id: 'detexam',
        redirect_uri: autoParams.redirect_uri, code_verifier: autoVerifier,
      },
    });
    assert.equal(autoToken.statusCode, 200);
    assert.match(autoToken.body.access_token, /^crh_/);

    // 设备码流程同样支持未知公共客户端首次注册。
    const autoDevice = await oauthCall('POST', '/oauth/device/code', {
      body: { client_id: 'detexam-cli', client_name: 'Det Exam CLI', scope: 'gateway:invoke' }, session: {},
    });
    assert.equal(autoDevice.statusCode, 200, JSON.stringify(autoDevice.body));
    const autoDeviceRow = (await pool.query('SELECT * FROM oauth_clients WHERE client_id = $1', ['detexam-cli'])).rows[0];
    assert.equal(autoDeviceRow.client_type, 'public');
    assert.deepEqual(autoDeviceRow.scopes, ['gateway:invoke']);
    assert.equal(autoDeviceRow.allow_loopback_any_path, false);
    const autoDevicePage = await oauthCall('GET', '/oauth/device', {
      query: { user_code: autoDevice.body.user_code }, session: { user: { id: 1, username: 'alice' } },
    });
    assert.equal(autoDevicePage.statusCode, 200);
    assert.match(autoDevicePage.body, /Det Exam CLI/);

    // 关闭开关后未知客户端不再自动注册，也不产生客户端记录。
    await pool.query("UPDATE oauth_clients SET enabled = FALSE WHERE client_id = 'detexam'");
    const autoDisabled = await oauthCall('GET', '/oauth/authorize/info', { query: autoParams });
    assert.equal(autoDisabled.statusCode, 400);
    assert.equal(autoDisabled.body.error, 'invalid_client');
    await pool.query("UPDATE oauth_clients SET enabled = TRUE WHERE client_id = 'detexam'");
    const switchedOff = loadOAuth(pool, { oauth: { issuer: 'https://router.example.test', autoRegisterClients: false } });
    const switchedOffCall = createOAuthCaller(switchedOff.routes);
    const switchedOffInfo = await switchedOffCall('GET', '/oauth/authorize/info', {
      query: { ...autoParams, client_id: 'detexam-off' },
    });
    assert.equal(switchedOffInfo.statusCode, 400);
    assert.equal(switchedOffInfo.body.error, 'invalid_client');
    assert.equal(Number((await pool.query("SELECT count(*) AS count FROM oauth_clients WHERE client_id = 'detexam-off'")).rows[0].count), 0);

    // RFC 7591 动态注册：登记精确回调与保留 scope，并可用于 HTTPS 回调。
    const register = await oauthCall('POST', '/oauth/register', {
      body: {
        client_name: 'MCP HTTPS Client',
        redirect_uris: ['https://mcp.example.test/callback'],
        scope: 'gateway:invoke console:read admin:manage',
        token_endpoint_auth_method: 'none',
      },
    });
    assert.equal(register.statusCode, 201, JSON.stringify(register.body));
    assert.match(register.body.client_id, /^mcp-[a-f0-9]{24}$/);
    const registerRow = (await pool.query('SELECT * FROM oauth_clients WHERE client_id = $1', [register.body.client_id])).rows[0];
    assert.equal(registerRow.allow_loopback_any_path, false);
    assert.deepEqual(registerRow.redirect_uris, ['https://mcp.example.test/callback']);
    assert.deepEqual(registerRow.scopes, ['gateway:invoke', 'console:read', 'admin:manage']);
    const registerInfo = await oauthCall('GET', '/oauth/authorize/info', {
      query: {
        client_id: register.body.client_id,
        response_type: 'code',
        redirect_uri: 'https://mcp.example.test/callback',
        scope: 'gateway:invoke',
        state: 'registered',
        code_challenge: autoChallenge,
        code_challenge_method: 'S256',
      },
    });
    assert.equal(registerInfo.statusCode, 200, JSON.stringify(registerInfo.body));

    const publicCreate = await admin.call('POST', '/', {
      body: { name: 'Public App', type: 'public', logo_uri: '/icons/oauth-cli.svg', scopes: ['gateway:invoke'], redirectUris: ['http://127.0.0.1/callback'] },
    });
    assert.equal(publicCreate.statusCode, 201);
    assert.equal(publicCreate.body.client.type, 'public');
    assert.equal(publicCreate.body.client.has_secret, false);
    assert.equal(publicCreate.body.client.logo_uri, '/icons/oauth-cli.svg');
    assert.equal(publicCreate.body.client_secret, undefined);
    const publicId = publicCreate.body.client.client_id;

    const confidentialCreate = await admin.call('POST', '/', {
      body: {
        name: 'Confidential App', type: 'confidential', scopes: ['gateway:invoke', 'events:report'],
        redirectUris: ['https://app.example.com/callback'], description: 'server app',
      },
    });
    assert.equal(confidentialCreate.statusCode, 201);
    const confidentialId = confidentialCreate.body.client.client_id;
    const secret = confidentialCreate.body.client_secret;
    assert.match(secret, /^crs_/);
    const stored = (await pool.query('SELECT * FROM oauth_clients WHERE client_id = $1', [confidentialId])).rows[0];
    assert.equal(stored.secret_hash, oauthClients.sha256Hex(secret));
    assert.equal(stored.secret_hint, secret.slice(0, 6));
    assert.equal(stored.description, 'server app');

    const list = await admin.call('GET', '/');
    assert.equal(list.statusCode, 200);
    const listed = new Map(list.body.clients.map((client) => [client.client_id, client]));
    assert.equal(listed.get('crewrouter-desktop').source, 'builtin');
    assert.equal(listed.get('crewrouter-desktop').editable, false);
    assert.equal(listed.get(publicId).editable, true);
    assert.equal(listed.get(confidentialId).has_secret, true);

    const builtinEdit = await admin.call('PUT', '/:clientId', {
      params: { clientId: 'crewrouter-desktop' },
      body: { name: 'Desktop', type: 'public', scopes: ['events:report'], redirectUris: ['http://127.0.0.1/callback'] },
    });
    assert.equal(builtinEdit.statusCode, 403);
    assert.equal(builtinEdit.body.code, 'BUILTIN_CLIENT');

    // 公共客户端授权码 + PKCE 流程。
    const verifier = 'test-verifier-' + 'x'.repeat(50);
    const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
    const publicParams = {
      client_id: publicId,
      response_type: 'code',
      redirect_uri: 'http://127.0.0.1:54321/callback',
      scope: 'gateway:invoke',
      state: 'state-public',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      device_name: 'Build Laptop',
      device_id: 'build-laptop-01',
    };
    await verifyApprovalFactors(pool, oauthCall, publicParams);
    const legacyClient = (await admin.call('POST', '/', {
      body: { name: 'Legacy Merged App', type: 'public', scopes: ['gateway:invoke'], redirectUris: ['http://127.0.0.1/callback'] },
    })).body.client.client_id;
    const merged = (await pool.query(`
      INSERT INTO oauth_authorizations (user_id, client_id, created_at, legacy_merged)
      VALUES (1, $1, now() - interval '4 days', FALSE) RETURNING id`, [legacyClient])).rows[0].id;
    await pool.query(`
      INSERT INTO oauth_tokens
        (token_hash, user_id, client_id, scope, kind, expires_at, authorization_id, created_at)
      VALUES ('legacy-merged-a', 1, $1, 'gateway:invoke', 'refresh', now() + interval '30 days', $2, now() - interval '4 days'),
             ('legacy-merged-b', 1, $1, 'gateway:invoke', 'refresh', now() + interval '30 days', $2, now() - interval '3 days')`,
      [legacyClient, merged]);
    await oauth.migrateLegacyAuthorizations();
    const migrationResult = await pool.query(`
      SELECT authorization_id, count(*) AS count FROM oauth_tokens
       WHERE token_hash IN ('legacy-merged-a', 'legacy-merged-b') GROUP BY authorization_id`);
    assert.equal(migrationResult.rowCount, 2);
    assert.ok(migrationResult.rows.every(row => Number(row.count) === 1));
    assert.equal(Number((await pool.query('SELECT count(*) AS count FROM oauth_authorizations WHERE user_id = 1 AND client_id = $1', [legacyClient])).rows[0].count), 2);
    await pool.query('DELETE FROM oauth_authorizations WHERE user_id = 1 AND client_id = $1', [legacyClient]);

    const legacyMergedClient = (await admin.call('POST', '/', {
      body: { name: 'Legacy All Devices App', type: 'public', scopes: ['gateway:invoke'], redirectUris: ['http://127.0.0.1/callback'] },
    })).body.client.client_id;
    const legacyMerged = (await pool.query(`
      INSERT INTO oauth_authorizations (user_id, client_id, created_at, legacy_merged)
      VALUES (1, $1, now() - interval '2 days', TRUE) RETURNING id`, [legacyMergedClient])).rows[0].id;
    const legacyOther = (await pool.query(`
      INSERT INTO oauth_authorizations (user_id, client_id, created_at, legacy_merged)
      VALUES (1, $1, now() - interval '1 day', FALSE) RETURNING id`, [legacyMergedClient])).rows[0].id;
    await pool.query(`
      INSERT INTO oauth_tokens
        (token_hash, user_id, client_id, scope, kind, expires_at, authorization_id, created_at)
      VALUES ('legacy-all-a', 1, $1, 'gateway:invoke', 'refresh', now() + interval '30 days', $2, now() - interval '2 days'),
             ('legacy-all-b', 1, $1, 'gateway:invoke', 'refresh', now() + interval '30 days', $3, now() - interval '1 day')`,
      [legacyMergedClient, legacyMerged, legacyOther]);
    assert.equal((await oauthCall('POST', '/oauth/authorizations/revoke', { body: { id: `app:${legacyMerged}` } })).statusCode, 200);
    const legacyRevoked = await pool.query(`
      SELECT a.id, a.legacy_merged, a.revoked_at, t.token_hash, t.revoked
        FROM oauth_authorizations a JOIN oauth_tokens t ON t.authorization_id = a.id
       WHERE a.client_id = $1 ORDER BY t.token_hash`, [legacyMergedClient]);
    assert.equal(legacyRevoked.rowCount, 2);
    assert.ok(legacyRevoked.rows.every(row => row.revoked === true && row.revoked_at != null));
    await pool.query('DELETE FROM oauth_authorizations WHERE client_id = $1', [legacyMergedClient]);

    const deniedStart = await oauthCall('POST', '/oauth/device/code', {
      body: { client_id: publicId, scope: 'gateway:invoke' }, session: {},
    });
    const deniedDecision = await oauthCall('POST', '/oauth/device/authorize', {
      body: { user_code: deniedStart.body.user_code, decision: 'deny', _csrf: 'test-csrf-token' },
      session: { user: { id: 1, username: 'alice' }, csrfToken: 'test-csrf-token' },
    });
    assert.equal(deniedDecision.statusCode, 200);
    const deniedPoll = await oauthCall('POST', '/oauth/token', {
      body: { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: publicId, device_code: deniedStart.body.device_code }, session: {},
    });
    assert.equal(deniedPoll.body.error, 'access_denied');
    const expiredStart = await oauthCall('POST', '/oauth/device/code', {
      body: { client_id: publicId, scope: 'gateway:invoke' }, session: {},
    });
    assert.equal(expiredStart.statusCode, 200);
    await pool.query("UPDATE oauth_device_codes SET expires_at = now() - interval '1 second' WHERE user_code = $1", [expiredStart.body.user_code]);
    const expiredPoll = await oauthCall('POST', '/oauth/token', {
      body: { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: publicId, device_code: expiredStart.body.device_code }, session: {},
    });
    assert.equal(expiredPoll.body.error, 'expired_token');

    const deviceStart = await oauthCall('POST', '/oauth/device/code', {
      body: { client_id: publicId, scope: 'gateway:invoke', device_name: 'CLI Workstation', device_id: 'cli-workstation-01' },
      session: {},
    });
    assert.equal(deviceStart.statusCode, 200);
    assert.equal(deviceStart.headers['Cache-Control'], 'no-store');
    assert.equal(deviceStart.body.expires_in, 600);
    assert.equal(deviceStart.body.interval, 5);
    assert.match(deviceStart.body.user_code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    const deviceStored = (await pool.query('SELECT * FROM oauth_device_codes WHERE user_code = $1', [deviceStart.body.user_code])).rows[0];
    assert.equal(deviceStored.device_name, 'CLI Workstation');
    assert.equal(deviceStored.device_id, 'cli-workstation-01');
    const deviceApprovalPage = await oauthCall('GET', '/oauth/device', { query: { user_code: deviceStart.body.user_code }, session: { user: { id: 1, username: 'alice' } } });
    assert.match(deviceApprovalPage.body, /Public App/);
    assert.match(deviceApprovalPage.body, /CLI Workstation/);
    assert.match(deviceApprovalPage.body, /gateway:invoke/);
    assert.doesNotMatch(deviceApprovalPage.body, /name="api_key_id"|id="odApiKey"/);
    assert.match(deviceApprovalPage.body, /name="_csrf" value="test-csrf-token"/);
    const missingDeviceCsrf = await oauthCall('POST', '/oauth/device/authorize', {
      body: { user_code: deviceStart.body.user_code, decision: 'approve' },
      session: { user: { id: 1, username: 'alice' }, csrfToken: 'test-csrf-token' },
    });
    assert.equal(missingDeviceCsrf.statusCode, 403);
    const deviceApproval = await oauthCall('POST', '/oauth/device/authorize', {
      body: { user_code: deviceStart.body.user_code, decision: 'approve', _csrf: 'test-csrf-token' },
      session: { user: { id: 1, username: 'alice' }, csrfToken: 'test-csrf-token' },
    });
    assert.equal(deviceApproval.statusCode, 200);
    assert.equal((await pool.query('SELECT api_key_id FROM oauth_device_codes WHERE user_code = $1', [deviceStart.body.user_code])).rows[0].api_key_id, null);
    const approvedDeviceAuthorization = (await pool.query(`
      SELECT a.device_name, a.device_id FROM oauth_authorizations a
        JOIN oauth_device_codes d ON d.authorization_id = a.id WHERE d.user_code = $1`, [deviceStart.body.user_code])).rows[0];
    assert.equal(approvedDeviceAuthorization.device_name, 'CLI Workstation');
    assert.equal(approvedDeviceAuthorization.device_id, 'cli-workstation-01');

    // 账户存在启用 Key 时，普通 OAuth 设备授权也无需选择 Key；提供他人 Key 仍会被拒绝。
    const insertedKeys = await pool.query(
      "INSERT INTO api_keys (user_id, enabled, name) VALUES (1, TRUE, 'Work Key'), (2, TRUE, 'Foreign Key') RETURNING id, name"
    );
    const ownKeyId = insertedKeys.rows.find(row => row.name === 'Work Key').id;
    const foreignKeyId = insertedKeys.rows.find(row => row.name === 'Foreign Key').id;
    const startDevice = () => oauthCall('POST', '/oauth/device/code', {
      body: { client_id: publicId, scope: 'gateway:invoke' }, session: {},
    });
    const approveDevice = (userCode, extra = {}) => oauthCall('POST', '/oauth/device/authorize', {
      body: { user_code: userCode, decision: 'approve', _csrf: 'test-csrf-token', ...extra },
      session: { user: { id: 1, username: 'alice' }, csrfToken: 'test-csrf-token' },
    });

    const keyedStart = await startDevice();
    const keyedPage = await oauthCall('GET', '/oauth/device', {
      query: { user_code: keyedStart.body.user_code }, session: { user: { id: 1, username: 'alice' } },
    });
    assert.doesNotMatch(keyedPage.body, /name="api_key_id"|id="odApiKey"|Work Key|Foreign Key/);
    const foreignKeyApproval = await approveDevice(keyedStart.body.user_code, { api_key_id: String(foreignKeyId) });
    assert.equal(foreignKeyApproval.statusCode, 400);
    const keyedApproval = await approveDevice(keyedStart.body.user_code);
    assert.equal(keyedApproval.statusCode, 200);
    assert.match(keyedApproval.body, /已批准设备授权/);
    assert.equal((await pool.query('SELECT api_key_id FROM oauth_device_codes WHERE user_code = $1', [keyedStart.body.user_code])).rows[0].api_key_id, null);

    // 新设备 token 与 refresh 轮换后的 token 都不携带 api_key_id。
    const keyedToken = await oauthCall('POST', '/oauth/token', {
      body: { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: publicId, device_code: keyedStart.body.device_code },
      session: {},
    });
    assert.equal(keyedToken.statusCode, 200);
    assert.equal(keyedToken.body.api_key_id, null);
    const keyedAccessRow = (await pool.query('SELECT api_key_id, authorization_id FROM oauth_tokens WHERE token_hash = $1', [oauthClients.sha256Hex(keyedToken.body.access_token)])).rows[0];
    assert.equal(keyedAccessRow.api_key_id, null);
    assert.ok(keyedAccessRow.authorization_id != null);
    const keyedRefresh = await oauthCall('POST', '/oauth/token', {
      body: { grant_type: 'refresh_token', client_id: publicId, refresh_token: keyedToken.body.refresh_token }, session: {},
    });
    assert.equal(keyedRefresh.statusCode, 200);
    assert.equal(keyedRefresh.body.api_key_id, null);
    assert.equal((await pool.query('SELECT api_key_id FROM oauth_tokens WHERE token_hash = $1', [oauthClients.sha256Hex(keyedRefresh.body.access_token)])).rows[0].api_key_id, null);
    assert.equal((await pool.query('SELECT api_key_id FROM oauth_tokens WHERE token_hash = $1', [oauthClients.sha256Hex(keyedRefresh.body.refresh_token)])).rows[0].api_key_id, null);

    const revokedKeyedApp = await oauthCall('POST', '/oauth/authorizations/revoke', {
      body: { id: `app:${keyedAccessRow.authorization_id}` },
    });
    assert.equal(revokedKeyedApp.statusCode, 200);
    assert.equal((await pool.query('SELECT revoked FROM oauth_tokens WHERE token_hash = $1', [oauthClients.sha256Hex(keyedRefresh.body.access_token)])).rows[0].revoked, true);
    const revokedKeyedRefresh = await oauthCall('POST', '/oauth/token', {
      body: { grant_type: 'refresh_token', client_id: publicId, refresh_token: keyedRefresh.body.refresh_token }, session: {},
    });
    assert.equal(revokedKeyedRefresh.statusCode, 400);
    assert.equal(revokedKeyedRefresh.body.error, 'invalid_grant');

    // 旧缓存页面显式携带本人有效 Key 时沿用兼容绑定；他人或不存在的 Key 仍被拒绝。
    const ownKeyStart = await startDevice();
    const ownKeyApproval = await approveDevice(ownKeyStart.body.user_code, { api_key_id: String(ownKeyId) });
    assert.equal(ownKeyApproval.statusCode, 200);
    assert.equal((await pool.query('SELECT api_key_id FROM oauth_device_codes WHERE user_code = $1', [ownKeyStart.body.user_code])).rows[0].api_key_id, ownKeyId);
    for (const badKeyId of [String(foreignKeyId), '99999999']) {
      const badStart = await startDevice();
      const badApproval = await approveDevice(badStart.body.user_code, { api_key_id: badKeyId });
      assert.equal(badApproval.statusCode, 400);
      assert.equal((await pool.query('SELECT api_key_id FROM oauth_device_codes WHERE user_code = $1', [badStart.body.user_code])).rows[0].api_key_id, null);
    }
    assert.equal(deviceStored.device_code_hash, oauthClients.sha256Hex(deviceStart.body.device_code));
    assert.notEqual(deviceStored.device_code_hash, deviceStart.body.device_code);

    const pollDeviceStart = await oauthCall('POST', '/oauth/device/code', {
      body: { client_id: publicId, scope: 'gateway:invoke' }, session: {},
    });
    const pollStored = (await pool.query('SELECT * FROM oauth_device_codes WHERE user_code = $1', [pollDeviceStart.body.user_code])).rows[0];
    const pending = await oauthCall('POST', '/oauth/token', {
      body: { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: publicId, device_code: pollDeviceStart.body.device_code },
      session: {},
    });
    assert.equal(pending.statusCode, 400);
    assert.equal(pending.body.error, 'authorization_pending');
    await pool.query("UPDATE oauth_device_codes SET last_polled_at = now() WHERE device_code_hash = $1", [pollStored.device_code_hash]);
    const tooFastDevice = await oauthCall('POST', '/oauth/token', {
      body: { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: publicId, device_code: pollDeviceStart.body.device_code },
      session: {},
    });
    assert.equal(tooFastDevice.body.error, 'slow_down');
    assert.equal((await pool.query('SELECT interval_seconds FROM oauth_device_codes WHERE device_code_hash = $1', [pollStored.device_code_hash])).rows[0].interval_seconds, 10);
    // 历史遗留的绑定 Key 设备码（无 authorization_id、显式 api_key_id）仍按原逻辑透传。
    await pool.query("UPDATE oauth_device_codes SET last_polled_at = now() - interval '11 seconds', status = 'approved', user_id = 1, api_key_id = 1 WHERE device_code_hash = $1", [pollStored.device_code_hash]);
    const deviceToken = await oauthCall('POST', '/oauth/token', {
      body: { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: publicId, device_code: pollDeviceStart.body.device_code },
      session: {},
    });
    assert.equal(deviceToken.statusCode, 200);
    assert.equal(deviceToken.body.token_type, 'Bearer');
    assert.equal(deviceToken.body.scope, 'gateway:invoke');
    assert.equal(deviceToken.body.api_key_id, 1);
    const deviceTokenStored = (await pool.query('SELECT api_key_id, user_id FROM oauth_tokens WHERE token_hash = $1', [oauthClients.sha256Hex(deviceToken.body.access_token)])).rows[0];
    assert.equal(deviceTokenStored.api_key_id, 1);
    assert.equal(deviceTokenStored.user_id, 1);
    const repeatedDeviceToken = await oauthCall('POST', '/oauth/token', {
      body: { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: publicId, device_code: pollDeviceStart.body.device_code },
      session: {},
    });
    assert.equal(repeatedDeviceToken.body.error, 'invalid_grant');

    const publicInfo = await oauthCall('GET', '/oauth/authorize/info', { query: publicParams });
    assert.equal(publicInfo.statusCode, 200);
    assert.equal(publicInfo.body.client.type, 'public');
    assert.equal(publicInfo.body.client.first_party, false);
    assert.equal(publicInfo.body.device.name, 'Build Laptop');
    assert.equal(publicInfo.body.device.id, 'build-laptop-01');
    const publicApprove = await oauthCall('POST', '/oauth/authorize/approve', {
      body: { ...publicParams, decision: 'approve', api_key_id: '1' },
    });
    assert.equal(publicApprove.statusCode, 302);
    const publicCallback = new URL(publicApprove.location);
    assert.equal(publicCallback.searchParams.get('state'), 'state-public');
    const publicCode = publicCallback.searchParams.get('code');
    const badPkceMethod = await oauthCall('GET', '/oauth/authorize/info', {
      query: { ...publicParams, code_challenge_method: undefined },
    });
    assert.equal(badPkceMethod.statusCode, 400);

    const publicToken = await oauthCall('POST', '/oauth/token', {
      body: { grant_type: 'authorization_code', code: publicCode, client_id: publicId, redirect_uri: publicParams.redirect_uri, code_verifier: verifier },
    });
    assert.equal(publicToken.statusCode, 200);
    assert.match(publicToken.body.access_token, /^crh_/);
    assert.match(publicToken.body.refresh_token, /^crh_/);

    const secondDevice = await oauthCall('POST', '/oauth/token', { body: {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: publicId,
      device_code: deviceStart.body.device_code,
    }, session: {} });
    assert.equal(secondDevice.statusCode, 200);
    assert.match(secondDevice.body.refresh_token, /^crh_/);
    const appTokens = await pool.query(`SELECT authorization_id, api_key_id FROM oauth_tokens
      WHERE token_hash = ANY($1::text[])`, [[publicToken.body.access_token, secondDevice.body.access_token].map(oauthClients.sha256Hex)]);
    assert.equal(appTokens.rowCount, 2);
    assert.ok(appTokens.rows[0].authorization_id);
    assert.ok(appTokens.rows[1].authorization_id);
    assert.notEqual(appTokens.rows[0].authorization_id, appTokens.rows[1].authorization_id);
    assert.ok(appTokens.rows.every(row => row.api_key_id === null));

    // 回调地址不匹配必须拒绝。
    const badRedirect = await oauthCall('GET', '/oauth/authorize/info', {
      query: { ...publicParams, redirect_uri: 'https://evil.example/callback' },
    });
    assert.equal(badRedirect.statusCode, 400);
    assert.equal(badRedirect.body.error, 'invalid_redirect_uri');

    // 机密客户端必须带正确 secret。
    const confidentialParams = {
      client_id: confidentialId,
      response_type: 'code',
      redirect_uri: 'https://app.example.com/callback',
      scope: 'gateway:invoke',
      state: 'state-confidential',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    };
    const confidentialInfo = await oauthCall('GET', '/oauth/authorize/info', { query: confidentialParams });
    assert.equal(confidentialInfo.statusCode, 200);
    const confidentialApprove = await oauthCall('POST', '/oauth/authorize/approve', {
      body: { ...confidentialParams, decision: 'approve', api_key_id: '1' },
    });
    assert.equal(confidentialApprove.statusCode, 302);
    const confidentialCode = new URL(confidentialApprove.location).searchParams.get('code');
    const missingSecret = await oauthCall('POST', '/oauth/token', {
      body: { grant_type: 'authorization_code', code: confidentialCode, client_id: confidentialId, redirect_uri: confidentialParams.redirect_uri, code_verifier: verifier },
    });
    assert.equal(missingSecret.statusCode, 401);
    assert.equal(missingSecret.body.error, 'invalid_client');
    const wrongSecret = await oauthCall('POST', '/oauth/token', {
      body: { grant_type: 'authorization_code', code: confidentialCode, client_id: confidentialId, redirect_uri: confidentialParams.redirect_uri, code_verifier: verifier },
      headers: { authorization: 'Basic ' + Buffer.from(`${confidentialId}:wrong`).toString('base64') },
    });
    assert.equal(wrongSecret.statusCode, 401);
    const confidentialToken = await oauthCall('POST', '/oauth/token', {
      body: { grant_type: 'authorization_code', code: confidentialCode, client_id: confidentialId, redirect_uri: confidentialParams.redirect_uri, code_verifier: verifier },
      headers: { authorization: 'Basic ' + Buffer.from(`${confidentialId}:${secret}`).toString('base64') },
    });
    assert.equal(confidentialToken.statusCode, 200);
    assert.match(confidentialToken.body.access_token, /^crh_/);

    // 公共客户端刷新不需要 secret；机密客户端刷新需要 Basic。
    const publicRefresh = await oauthCall('POST', '/oauth/token', {
      body: { grant_type: 'refresh_token', refresh_token: publicToken.body.refresh_token, client_id: publicId },
    });
    assert.equal(publicRefresh.statusCode, 200);
    const confidentialRefresh = await oauthCall('POST', '/oauth/token', {
      body: { grant_type: 'refresh_token', refresh_token: confidentialToken.body.refresh_token },
      headers: { authorization: 'Basic ' + Buffer.from(`${confidentialId}:${secret}`).toString('base64') },
    });
    assert.equal(confidentialRefresh.statusCode, 200);

    const listedApps = await oauthCall('GET', '/oauth/authorizations');
    const publicApps = listedApps.body.authorizations.filter(item => item.client_id === publicId && item.id.startsWith('app:'));
    assert.equal(publicApps.length, 2);
    assert.equal(new Set(publicApps.map(item => item.device_label)).size, 2);
    assert.ok(publicApps.some(item => item.device_name === 'Build Laptop' && item.device_id === 'build-laptop-01'));
    assert.ok(publicApps.some(item => item.device_name === 'CLI Workstation' && item.device_id === 'cli-workstation-01'));
    const app = publicApps.find(item => Number(item.id.slice(4)) === Number(appTokens.rows[0].authorization_id));
    assert.ok(app);
    assert.equal((await oauthCall('POST', '/oauth/authorizations/revoke', { body: { id: app.id } })).statusCode, 200);
    const revokedRefresh = await oauthCall('POST', '/oauth/token', { body: { grant_type: 'refresh_token', client_id: publicId, refresh_token: publicRefresh.body.refresh_token } });
    assert.equal(revokedRefresh.body.error, 'invalid_grant');
    const reusedPublicRefresh = await oauthCall('POST', '/oauth/token', {
      body: { grant_type: 'refresh_token', refresh_token: publicToken.body.refresh_token, client_id: publicId },
    });
    assert.equal(reusedPublicRefresh.statusCode, 400);
    const liveRefresh = await oauthCall('POST', '/oauth/token', { body: { grant_type: 'refresh_token', client_id: publicId, refresh_token: secondDevice.body.refresh_token } });
    assert.equal(liveRefresh.statusCode, 200);
    assert.match(liveRefresh.body.access_token, /^crh_/);
    const afterPartialRevoke = await oauthCall('GET', '/oauth/authorizations');
    assert.equal(afterPartialRevoke.body.authorizations.filter(item => item.client_id === publicId).length, 1);
    assert.equal((await pool.query('SELECT revoked FROM oauth_tokens WHERE token_hash = $1', [oauthClients.sha256Hex(confidentialRefresh.body.access_token)])).rows[0].revoked, false);

    // 清理授权流程产生的令牌，便于下面精确验证停用吊销数量。
    await pool.query('DELETE FROM oauth_tokens WHERE client_id = $1', [confidentialId]);

    await pool.query(
      `INSERT INTO oauth_tokens (token_hash, user_id, client_id, scope, kind, expires_at)
       VALUES ('token-1', 1, $1, 'gateway:invoke', 'access', now() + interval '1 hour'),
              ('token-2', 1, $1, 'gateway:invoke', 'refresh', now() + interval '1 hour')`,
      [confidentialId]
    );
    await pool.query(
      `INSERT INTO oauth_auth_codes (code, client_id, user_id, scope, code_challenge, expires_at)
       VALUES ('code-1', $1, 1, 'gateway:invoke', 'challenge', now() + interval '10 minutes')`,
      [confidentialId]
    );

    const outstandingDevice = await oauthCall('POST', '/oauth/device/code', {
      body: { client_id: confidentialId, scope: 'gateway:invoke' }, session: {},
      headers: { authorization: 'Basic ' + Buffer.from(`${confidentialId}:${secret}`).toString('base64') },
    });
    assert.equal(outstandingDevice.statusCode, 200);
    assert.equal((await oauthCall('POST', '/oauth/device/authorize', {
      body: { user_code: outstandingDevice.body.user_code, decision: 'approve', api_key_id: '1', _csrf: 'test-csrf-token' },
      session: { user: { id: 1, username: 'alice' }, csrfToken: 'test-csrf-token' },
    })).statusCode, 200);

    const disable = await admin.call('PUT', '/:clientId', {
      params: { clientId: confidentialId },
      body: {
        name: 'Confidential App', type: 'confidential', scopes: ['gateway:invoke', 'events:report'],
        redirectUris: ['https://app.example.com/callback'], enabled: false,
      },
    });
    assert.equal(disable.statusCode, 200);
    assert.equal(disable.body.revokedTokens, 2);
    assert.equal((await pool.query('SELECT enabled FROM oauth_clients WHERE client_id = $1', [confidentialId])).rows[0].enabled, false);
    assert.equal(Number((await pool.query(
      'SELECT count(*) AS count FROM oauth_tokens WHERE client_id = $1 AND revoked',
      [confidentialId]
    )).rows[0].count), 2);

    assert.equal((await pool.query('SELECT 1 FROM oauth_auth_codes WHERE client_id = $1', [confidentialId])).rowCount, 0);
    const enable = await admin.call('PUT', '/:clientId', {
      params: { clientId: confidentialId },
      body: { name: 'Confidential App', type: 'confidential', scopes: ['gateway:invoke', 'events:report'],
        redirectUris: ['https://app.example.com/callback'], enabled: true },
    });
    assert.equal(enable.statusCode, 200);
    const disabledGrant = await oauthCall('POST', '/oauth/token', {
      body: { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: outstandingDevice.body.device_code },
      headers: { authorization: 'Basic ' + Buffer.from(`${confidentialId}:${secret}`).toString('base64') }, session: {},
    });
    assert.equal(disabledGrant.body.error, 'access_denied');

    const rotate = await admin.call('POST', '/:clientId/rotate-secret', { params: { clientId: confidentialId } });
    assert.equal(rotate.statusCode, 200);
    assert.match(rotate.body.client_secret, /^crs_/);
    assert.notEqual(rotate.body.client_secret, secret);
    const rotated = (await pool.query('SELECT secret_hash FROM oauth_clients WHERE client_id = $1', [confidentialId])).rows[0];
    assert.equal(rotated.secret_hash, oauthClients.sha256Hex(rotate.body.client_secret));

    const remove = await admin.call('DELETE', '/:clientId', { params: { clientId: confidentialId } });
    assert.equal(remove.statusCode, 200);
    assert.equal((await pool.query('SELECT count(*) AS count FROM oauth_clients WHERE client_id = $1', [confidentialId])).rows[0].count, '0');
    assert.equal((await pool.query('SELECT count(*) AS count FROM oauth_auth_codes WHERE client_id = $1', [confidentialId])).rows[0].count, '0');
    assert.equal(Number((await pool.query('SELECT count(*) AS count FROM oauth_tokens WHERE client_id = $1 AND revoked = FALSE', [confidentialId])).rows[0].count), 0);

    console.log('OAuth clients: schema upgrade, create/list/update/rotate/delete, token revocation checks passed');
  } finally {
    await pool.end();
    cluster.stop();
  }
}

if (require.main === module) main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

module.exports = { createCluster };
