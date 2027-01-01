'use strict';

// A real Core process, ordinary password session, isolated PostgreSQL and the public CLI entry.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID, randomBytes } = require('node:crypto');
const net = require('node:net');
const { setTimeout: sleep } = require('node:timers/promises');
const { Pool } = require('pg');
const { createCluster } = require('./test-oauth-clients-postgres');
const { testAccountOAuthGateway } = require('./test-account-oauth-gateway');
const { CliClient } = require('../../cli/lib/client');
const { loginPassword } = require('../../cli/lib/auth');
const config = require('../../cli/lib/config');
const speakeasy = require('speakeasy');

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

function spawnCli(args) {
  const child = spawn(process.execPath, ['cli/bin/cr.js', ...args, '--json', '--skip-dsh-plugin'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const result = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, result, verification: () => /请在浏览器打开：(\S+)/.exec(stderr)?.[1] };
}

async function until(fn, attempts = 100) {
  for (let i = 0; i < attempts; i++) {
    const value = await fn();
    if (value) return value;
    await sleep(100);
  }
  throw new Error('等待本地进程或浏览器状态超时');
}

async function main() {
  const cluster = createCluster();
  const pool = new Pool(cluster.connection);
  const previousProfile = config.loadConfig().currentProfile;
  const profiles = [];
  const children = [];
  let service;
  let serviceLog = '';
  try {
    const port = await freePort();
    const base = `http://localhost:${port}`;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CR_|CRW_|CREWROUTER_|PG|DATABASE_URL$|ORIGIN$|RP_ID$|OAUTH_ISSUER$)/.test(key)));
    Object.assign(env, { CR_SKIP_AUTOSTART: '1', CR_CONFIG_PATH: '/dev/null', CR_EDITION: 'team',
      CR_DB_HOST: cluster.socket, CR_DB_PORT: String(cluster.connection.port), CR_DB_NAME: 'postgres', CR_DB_USER: 'postgres',
      CR_DB_PASSWORD: cluster.connection.password, CR_APP_PUBLIC_ORIGIN: base, CR_SESSION_SECRET: randomBytes(32).toString('hex'),
      CR_LOGIN_REPORT_ENABLED: 'false', CR_STATS_REPORT_ENABLED: 'false' });
    service = spawn(process.execPath, ['-e', `require('./server/scripts/test-account-oauth-gateway').installOAuthGatewayTestUpstream(process.env.CR_DB_HOST); const app = require('./server/index'); app.startServer({port:${port},host:'127.0.0.1',backgroundTasks:false}).catch(e=>{console.error(e);process.exit(1)})`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [service.stdout, service.stderr]) stream.on('data', chunk => { serviceLog += chunk; });
    await until(async () => {
      if (service.exitCode !== null) throw new Error(`主服务退出：${service.exitCode}\n${serviceLog}`);
      try { return (await fetch(`${base}/api/version`)).ok; } catch { return false; }
    }, 300);
    const setup = new CliClient({ baseUrl: base });
    const password = randomBytes(20).toString('hex');
    await setup.post('/api/setup/edition', { edition: 'team' });
    await setup.post('/api/setup/mode', { mode: 'passport' });
    const initial = await setup.post('/api/setup/admin', { username: 'oauth-admin', email: 'oauth-admin@example.test', password });
    const secret = speakeasy.generateSecret().base32;
    const user = 'oauth-account';
    const hash = await require('bcryptjs').hash(password, 10);
    const row = (await pool.query('INSERT INTO users (username,password_hash,balance,team_id) SELECT $1,$2,25,team_id FROM users WHERE id=$3 RETURNING id', [user, hash, initial.user.id])).rows[0];
    await pool.query('INSERT INTO user_teams (user_id,team_id) SELECT id,team_id FROM users WHERE id=$1 AND team_id IS NOT NULL', [row.id]);
    const browserSession = new CliClient({ baseUrl: base });
    await loginPassword(browserSession, { login: user, password });
    const admin = new CliClient({ baseUrl: base });
    await loginPassword(admin, { login: 'oauth-admin', password });
    await pool.query('UPDATE users SET two_factor_enabled=TRUE, totp_secret=$2 WHERE id=$1', [row.id, JSON.stringify({ base32: secret })]);
    const discovery = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    assert.equal(discovery.issuer, base);
    assert.equal(discovery.account_oauth_supported, true);
    assert.equal(discovery.device_authorization_endpoint, `${base}/oauth/device/code`);
    assert.equal(discovery.revocation_endpoint, `${base}/oauth/revoke`);
    assert.equal((await pool.query('SELECT count(*) FROM api_keys WHERE user_id=$1', [row.id])).rows[0].count, '0');
    console.log(`Main discovery: issuer=${base}; account_oauth_supported=true; device authorization and revocation advertised`);
    const read = access => fetch(`${base}/oauth/me`, { headers: { Authorization: `Bearer ${access}` } });
    const token = fields => fetch(`${base}/oauth/token`, { method: 'POST', body: new URLSearchParams({ client_id: 'crewrouter-cli', ...fields }) });
    for (const low of [false, true]) {
      const profile = `oauth-integration-${randomUUID()}`;
      profiles.push(profile);
      const cli = spawnCli(['login', '--url', base, '--profile', profile, low ? '--oauth-low-scope' : '--oauth']);
      children.push(cli.child);
      const verification = await until(async () => {
        if (cli.child.exitCode !== null) { const result = await cli.result; throw new Error(`CLI login exit=${result.code}: ${result.stdout || result.stderr}`); }
        return cli.verification();
      });
      const userCode = new URL(verification).searchParams.get('user_code');
      const page = await browserSession.get(`/oauth/device?user_code=${encodeURIComponent(userCode)}`, { raw: true });
      assert.equal(page.statusCode, 200);
      assert.match(page.text, /CrewRouter CLI/);
      assert.doesNotMatch(page.text, /admin:manage/);
      const params = { user_code: userCode, decision: 'approve' };
      if (!low) {
        await assert.rejects(browserSession.post('/oauth/device/authorize', params), { statusCode: 403 });
        const proof = await browserSession.post('/oauth/authorize/passkey', { user_code: userCode, verification_method: 'totp' });
        Object.assign(params, proof, { totp: speakeasy.totp({ secret, encoding: 'base32' }) });
      }
      assert.equal((await browserSession.post('/oauth/device/authorize', params)).approved, true);
      const login = await cli.result;
      assert.equal(login.code, 0, login.stdout);
      const account = JSON.parse(login.stdout).data;
      assert.equal(account.username, user);
      assert.equal(account.isAdmin, false);
      assert.equal(account.scope.includes('admin:manage'), false);
      assert.equal(account.scope.includes('console:write'), !low);
      if (low) assert.equal(account.scope, 'gateway:invoke');
      const session = config.getSession(profile);
      assert.ok(session.oauthRefreshToken);
      const bearer = new CliClient({ baseUrl: base, ...session });
      const cliTokenRow = (await pool.query('SELECT api_key_id FROM oauth_tokens WHERE token_hash=$1', [require('../utils/key-hash').sha256Hex(session.oauthAccessToken)])).rows[0];
      assert.equal(cliTokenRow.api_key_id, null, '设备登录签发的 CLI token 不绑定 API Key');
      assert.equal((await read(session.oauthAccessToken)).status, 200);
      assert.equal((await bearer.get('/api/user/balance', { raw: true })).statusCode, low ? 403 : 200);
      assert.equal((await bearer.get('/auth/me', { raw: true })).statusCode, 403);
      assert.equal((await bearer.get('/v1/models', { raw: true })).statusCode, 200);
      console.log(`CLI ${low ? 'low scope' : 'default'}: login exit=${login.code}; ${JSON.stringify(account)}`);
      if (!low) {
        await testAccountOAuthGateway({ base, pool, userId: row.id, accessToken: session.oauthAccessToken });
        console.log('Main gateway: zero API keys; team model allow/deny; real chat, quota and rate limits; OAuth usage attribution and account billing');
        await pool.query('UPDATE oauth_tokens SET expires_at=now() WHERE token_hash=$1', [require('../utils/key-hash').sha256Hex(session.oauthAccessToken)]);
        const status = await spawnCli(['status', '--profile', profile]).result;
        assert.equal(status.code, 0, status.stdout);
        const identity = JSON.parse(status.stdout).data.auth;
        assert.equal(identity.type, 'oauth');
        assert.equal(identity.username, user);
        assert.notEqual(config.getSession(profile).oauthRefreshToken, session.oauthRefreshToken);
        const rotated = config.getSession(profile);
        const logout = await spawnCli(['logout', '--profile', profile]).result;
        assert.equal(logout.code, 0, logout.stdout);
        assert.equal((await read(rotated.oauthAccessToken)).status, 401);
        assert.equal((await token({ grant_type: 'refresh_token', refresh_token: rotated.oauthRefreshToken })).status, 400);
        console.log(`CLI default: status exit=${status.code}; scopes=${identity.scopes.join(' ')}; logout exit=${logout.code}; access=401 refresh=400`);
      } else {
        const apps = await browserSession.get('/oauth/authorizations');
        const app = apps.authorizations.find(app => app.client_id === 'crewrouter-cli');
        assert.match(app.id, /^app:/);
        assert.equal(app.logo_uri, '/icons/oauth-cli.svg');
        await browserSession.post('/oauth/authorizations/revoke', { id: app.id });
        assert.equal((await read(session.oauthAccessToken)).status, 401);
        assert.equal((await token({ grant_type: 'refresh_token', refresh_token: session.oauthRefreshToken })).status, 400);
        console.log('CLI low scope: account-wide revoke; access=401 refresh=400');
      }
    }
    assert.equal((await pool.query('SELECT count(*) FROM api_keys WHERE user_id=$1', [row.id])).rows[0].count, '0');
    const adminSecret = speakeasy.generateSecret().base32;
    await pool.query('UPDATE users SET two_factor_enabled=TRUE, totp_secret=$2 WHERE id=$1', [initial.user.id, JSON.stringify({ base32: adminSecret })]);
    const roleGrant = await fetch(discovery.device_authorization_endpoint, { method: 'POST', body: new URLSearchParams({
      client_id: 'crewrouter-cli', scope: 'gateway:invoke admin:manage',
    }) });
    assert.equal(roleGrant.status, 200);
    const roleDevice = await roleGrant.json();
    const roleFields = { user_code: roleDevice.user_code, decision: 'approve', verification_method: 'totp' };
    const roleProof = await admin.post('/oauth/authorize/passkey', roleFields);
    // 管理员账户持有启用中的 API Key：设备授权页无 Key 选择，批准不绑定 Key。
    const adminKeyCount = Number((await pool.query(
      'SELECT count(*) FROM api_keys WHERE user_id=$1 AND enabled=TRUE',
      [initial.user.id]
    )).rows[0].count);
    assert.ok(adminKeyCount > 0, '管理员账户已有启用中的 API Key');
    const adminPage = await admin.get(`/oauth/device?user_code=${encodeURIComponent(roleDevice.user_code)}`, { raw: true });
    assert.equal(adminPage.statusCode, 200);
    assert.doesNotMatch(adminPage.text, /name="api_key_id"|id="odApiKey"/);
    const roleApproval = { ...roleFields, challenge: roleProof.challenge,
      totp: speakeasy.totp({ secret: adminSecret, encoding: 'base32' }) };
    assert.equal((await admin.post('/oauth/device/authorize', roleApproval)).approved, true);
    const adminExchange = await token({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: roleDevice.device_code });
    assert.equal(adminExchange.status, 200);
    const adminTokens = await adminExchange.json();
    assert.equal(adminTokens.api_key_id, null);
    assert.equal((await pool.query('SELECT api_key_id FROM oauth_tokens WHERE token_hash=$1', [require('../utils/key-hash').sha256Hex(adminTokens.access_token)])).rows[0].api_key_id, null);
    assert.equal((await pool.query('SELECT api_key_id FROM oauth_tokens WHERE token_hash=$1', [require('../utils/key-hash').sha256Hex(adminTokens.refresh_token)])).rows[0].api_key_id, null);
    const adminAccess = () => fetch(`${base}/api/admin/oauth-clients`, { headers: { Authorization: `Bearer ${adminTokens.access_token}` } });
    assert.equal((await adminAccess()).status, 200);
    await pool.query('UPDATE users SET is_admin=FALSE WHERE id=$1', [initial.user.id]);
    try {
      assert.equal((await adminAccess()).status, 403);
      assert.deepEqual((await (await read(adminTokens.access_token)).json()).scopes, ['gateway:invoke']);
      const roleRefresh = await token({ grant_type: 'refresh_token', refresh_token: adminTokens.refresh_token });
      assert.equal(roleRefresh.status, 200);
      const rotatedAdminTokens = await roleRefresh.json();
      assert.equal(rotatedAdminTokens.scope, 'gateway:invoke');
      assert.equal(rotatedAdminTokens.api_key_id, null);
      assert.equal((await pool.query('SELECT api_key_id FROM oauth_tokens WHERE token_hash=$1', [require('../utils/key-hash').sha256Hex(rotatedAdminTokens.access_token)])).rows[0].api_key_id, null);
      console.log('Main role downgrade: administrator route 200 before and 403 after; existing and refreshed tokens only retain gateway scope');
    } finally {
      await pool.query('UPDATE users SET is_admin=TRUE WHERE id=$1', [initial.user.id]);
    }
    const output = process.argv[2];
    if (output) {
      await pool.query('DELETE FROM oauth_approval_totp WHERE user_id=$1', [row.id]);
      await require('./test-account-oauth-browser').verifyBrowser({ base, browserSession, admin, pool, userId: row.id, secret, freePort, until, output });
    }
  } catch (error) {
    console.error(serviceLog.replace(/crh_[A-Za-z0-9_-]+|[A-Z2-9]{4}-[A-Z2-9]{4}/g, '[redacted]'));
    throw error;
  } finally {
    for (const child of [...children, service].filter(Boolean)) {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise(resolve => child.once('exit', resolve));
      }
    }
    const cfg = config.loadConfig();
    for (const profile of profiles) { config.clearSession(profile); delete cfg.profiles[profile]; }
    if (profiles.includes(cfg.currentProfile)) cfg.currentProfile = previousProfile;
    if (profiles.length) config.saveConfig(cfg);
    await pool.end();
    cluster.stop();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
