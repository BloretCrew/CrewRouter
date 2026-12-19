'use strict';

// 凭证安全测试：真实密码服务、API Key 创建/网关哈希鉴权、AES-GCM 秘密与日志脱敏。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const session = require('express-session');
const speakeasy = require('speakeasy');
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');

const password = require('../services/account/password');
const { createDefaultApiKey } = require('../services/account/provision');
const { sha256Hex } = require('../utils/key-hash');
const { encryptSecret, decryptSecret } = require('../utils/secret-crypto');
const totpSecret = require('../utils/totp-secret');
const Logger = require('../logger');

function stub(name, exports) {
  const resolved = require.resolve(name);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

async function main() {
  const cluster = createIsolatedPostgres('credential-security');
  const pool = new Pool({ ...cluster.connection, max: 4 });
  let httpServer;
  try {
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE users (
        id serial PRIMARY KEY,
        username text UNIQUE NOT NULL,
        email text,
        password_hash text,
        balance numeric(10,4) DEFAULT 0,
        refund_balance numeric(10,4) DEFAULT 0,
        team_id int,
        rate_limit_rpm int DEFAULT 0,
        rate_limit_tpm int DEFAULT 0,
        is_admin boolean DEFAULT false,
        tags jsonb DEFAULT '[]'::jsonb,
        timezone text,
        policy_bypass boolean DEFAULT false,
        policy_bypass_until timestamptz,
        suspended_at timestamptz,
        suspended_until timestamptz,
        suspended_reason text,
        suspended_scope varchar(32),
        two_factor_enabled boolean DEFAULT false,
        totp_secret jsonb,
        temp_totp_secret jsonb,
        security_epoch int DEFAULT 0,
        deleted_at timestamptz,
        created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE user_teams (
        user_id int NOT NULL UNIQUE,
        team_id int NOT NULL,
        role varchar(16) NOT NULL DEFAULT 'member'
      );
      CREATE TABLE api_keys (
        id serial PRIMARY KEY,
        user_id int REFERENCES users(id) ON DELETE CASCADE,
        key_hash text UNIQUE,
        key_value text UNIQUE,
        key_encrypted text,
        key_prefix text,
        name text,
        enabled boolean DEFAULT true,
        expires_at timestamptz,
        permissions jsonb DEFAULT '[]'::jsonb,
        custom_model_name text,
        quota_warning_enabled boolean DEFAULT false,
        crewrouter_commands boolean DEFAULT false,
        last_used_at timestamptz
      );
      CREATE TABLE settings (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz DEFAULT now());
      INSERT INTO users (id, username, email, balance, team_id) VALUES (1, 'credential-user', 'credential@example.test', 100, 10);
      INSERT INTO user_teams (user_id, team_id, role) VALUES (1, 10, 'member');
      SELECT setval('users_id_seq', 10);
    `);

    // ---- 密码：旧 bcrypt cost 10 可验证并判定 rehash；新哈希为 Argon2id 或 bcrypt 12 ----
    const legacyHash = await bcrypt.hash('correct horse', 10);
    assert.equal(await password.verifyPassword('correct horse', legacyHash), true);
    assert.equal(await password.verifyPassword('wrong', legacyHash), false);
    assert.equal(password.needsRehash(legacyHash), true);
    assert.equal(password.algorithmOf(legacyHash), 'bcrypt');
    const freshHash = await password.hashPassword('correct horse');
    assert.equal(await password.verifyPassword('correct horse', freshHash), true);
    if (password.argon2Available()) {
      assert.equal(password.algorithmOf(freshHash), 'argon2id');
      assert.equal(freshHash.startsWith('$argon2id$'), true);
    } else {
      assert.equal(password.algorithmOf(freshHash), 'bcrypt');
      assert.match(freshHash, /^\$2[aby]\$12\$/);
    }
    assert.equal(password.needsRehash(freshHash), false);

    // ---- 新 API Key 只写哈希 ----
    const client = await pool.connect();
    let rawDefaultKey;
    try {
      await client.query('BEGIN');
      rawDefaultKey = await createDefaultApiKey(client, 1);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const stored = (await pool.query('SELECT key_hash, key_value, key_encrypted FROM api_keys WHERE user_id = 1')).rows[0];
    assert.equal(stored.key_value, null);
    assert.equal(stored.key_hash, sha256Hex(rawDefaultKey));
    assert.match(stored.key_encrypted, /^aesgcm:/);
    assert.equal(decryptSecret(stored.key_encrypted), rawDefaultKey);
    const coreSource = fs.readFileSync(path.join(__dirname, '../routes/user/keys-core.js'), 'utf8');
    assert.doesNotMatch(coreSource, /\(user_id, key_hash, key_value,/);
    assert.match(coreSource, /\(user_id, key_hash, key_prefix,/);

    // ---- 旧明文 Key 回填哈希后仍可由网关按哈希鉴权 ----
    const legacyRaw = `sk-${crypto.randomBytes(24).toString('hex')}`;
    await pool.query(
      `INSERT INTO api_keys (user_id, key_hash, key_value, key_prefix, name)
       VALUES (1, NULL, $1, $2, 'legacy')`,
      [legacyRaw, legacyRaw.slice(0, 12)]
    );
    stub('../models/database', { pool });
    const { ensureApiKeyHashBackfill } = require('../db/migrations/api-keys');
    await ensureApiKeyHashBackfill();
    const backfilled = (await pool.query("SELECT key_hash FROM api_keys WHERE name = 'legacy'")).rows[0];
    assert.equal(backfilled.key_hash, sha256Hex(legacyRaw));

    // ---- 真实网关验证函数按哈希命中，不再依赖明文 ----
    stub('../models/database', { pool });
    stub('../utils/notifications', { notifyUser() {}, NOTIFICATION_TYPES: {} });
    stub('../utils/points-deduct', { canConsumePoints: async () => true });
    stub('../utils/policy/suspension', { suspensionState: () => ({ suspended: false }) });
    stub('../utils/policy/hit-recorder', { recordSuspensionHit() {} });
    stub('../utils/inject-prompt', {
      buildInjectedPrompt: async () => null, openaiAppend() {}, anthropicAppend() {},
      anthropicMessageAppend() {}, responsesAppend() {},
    });
    stub('../utils/error-records', { captureCallError() {}, clientIp: () => '127.0.0.1' });
    stub('../plugins/hooks', { hasSubscribers: () => false, apply: async () => ({}) });
    stub('../routes/gateway/model-queue', {
      ApiKeyLifecycleError: class extends Error {},
      refreshApiUserModelAuthorization: async () => {},
    });
    const { validateApiKey } = require('../routes/gateway/auth');
    async function gatewayAuth(rawKey) {
      const req = { headers: { 'x-api-key': rawKey }, path: '/v1/chat/completions', query: {}, body: {}, ip: '127.0.0.1' };
      const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
      let nextCalled = false;
      await validateApiKey(req, res, () => { nextCalled = true; });
      return { req, res, nextCalled };
    }
    const hashed = await gatewayAuth(rawDefaultKey);
    assert.equal(hashed.nextCalled, true, JSON.stringify(hashed.res.body));
    assert.ok(Number.isSafeInteger(hashed.req.apiUser.keyId));
    const legacy = await gatewayAuth(legacyRaw);
    assert.equal(legacy.nextCalled, true, JSON.stringify(legacy.res.body));

    // ---- TOTP：真实 2FA 路由写入 AES-GCM，解析器可解密 ----
    stub('../models/database', { pool });
    stub('../middleware/auth', { requireAuth: (req, res, next) => next() });
    stub('../utils/step-up', { bumpSecurityEpoch: async () => {}, clearSudo() {} });
    const twoFactor = require('../routes/two-factor');
    const app = express();
    app.use(express.json());
    app.use(session({ secret: 'credential-security-test-secret', resave: false, saveUninitialized: false }));
    app.use((req, _res, next) => { req.session.user = { id: 1, username: 'credential-user' }; next(); });
    app.use('/api/2fa', twoFactor);
    httpServer = await new Promise(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    function request(method, route, body) {
      const payload = body === undefined ? null : JSON.stringify(body);
      return new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1', port: httpServer.address().port, path: route, method,
          headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {},
        }, res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        });
        req.on('error', reject);
        req.end(payload);
      });
    }
    const generated = await request('GET', '/api/2fa/generate');
    assert.equal(generated.status, 200, JSON.stringify(generated.body));
    let row = (await pool.query('SELECT temp_totp_secret FROM users WHERE id = 1')).rows[0];
    assert.match(JSON.stringify(row.temp_totp_secret), /aesgcm:/);
    assert.equal(totpSecret.parseTotpSecret(row.temp_totp_secret)?.base32, generated.body.secret);
    const code = speakeasy.totp({ secret: generated.body.secret, encoding: 'base32' });
    const enabled = await request('POST', '/api/2fa/enable', { token: code });
    assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
    row = (await pool.query('SELECT totp_secret, temp_totp_secret FROM users WHERE id = 1')).rows[0];
    assert.match(JSON.stringify(row.totp_secret), /aesgcm:/);
    assert.equal(row.temp_totp_secret, null);
    assert.equal(totpSecret.parseTotpSecret(row.totp_secret)?.base32, generated.body.secret);
    assert.equal(totpSecret.parseTotpSecret({ base32: generated.body.secret })?.base32, generated.body.secret);

    // ---- 飞书 / GitHub / PassPort secret：落库或配置中的密文可解密 ----
    stub('../models/database', { pool });
    const feishuConfig = require('../utils/feishu-config');
    await feishuConfig.saveFeishuConfig({ enabled: true, appId: 'cli_123', appSecret: 'feishu-app-secret', tenantKey: 'tenant' });
    let feishuRow = (await pool.query("SELECT value FROM settings WHERE key = 'feishu_login'")).rows[0].value;
    assert.match(feishuRow.appSecret, /^aesgcm:/);
    const feishuRead = await feishuConfig.getFeishuConfig();
    assert.equal(feishuRead.appSecret, 'feishu-app-secret');
    await pool.query("UPDATE settings SET value = jsonb_set(value, '{appSecret}', '\"legacy-plaintext\"') WHERE key = 'feishu_login'");
    await feishuConfig.saveFeishuConfig({ enabled: true, appId: 'cli_123', appSecret: feishuConfig.MASKED_SECRET, tenantKey: 'tenant' });
    feishuRow = (await pool.query("SELECT value FROM settings WHERE key = 'feishu_login'")).rows[0].value;
    assert.match(feishuRow.appSecret, /^aesgcm:/);
    assert.equal(await feishuConfig.getFeishuConfig().then(cfg => cfg.appSecret), 'legacy-plaintext');

    stub('../models/database', { pool });
    const githubConfig = require('../utils/github-login-config');
    const githubSaved = await githubConfig.saveGithubLoginConfig({
      clientId: 'gh-client', clientSecret: 'github-client-secret', redirectUri: 'http://localhost/auth/github/callback',
    });
    const githubRow = (await pool.query("SELECT value FROM settings WHERE key = 'github_login'")).rows[0].value;
    assert.match(githubRow.clientSecret, /^aesgcm:/);
    assert.equal(githubSaved.clientSecret, 'github-client-secret');
    const githubRead = await githubConfig.getGithubLoginConfig(pool);
    assert.equal(githubRead.clientSecret, 'github-client-secret');
    const oauth = require('../services/account/github-oauth');
    assert.equal(oauth.githubConfig({ github: githubRead }).clientSecret, 'github-client-secret');
    assert.equal(githubConfig.toPublicGithubConfig(githubRead).clientSecret, githubConfig.MASKED_SECRET);

    const claudeConfig = require('../utils/claude-login-config');
    const claudeSaved = await claudeConfig.saveClaudeLoginConfig({
      clientId: 'claude-client', clientSecret: 'claude-client-secret', redirectUri: 'http://localhost/auth/claude/callback',
    }, pool);
    const claudeRow = (await pool.query("SELECT value FROM settings WHERE key = 'claude_login'")).rows[0].value;
    assert.match(claudeRow.clientSecret, /^aesgcm:/);
    assert.equal(claudeSaved.clientSecret, 'claude-client-secret');
    const claudeRead = await claudeConfig.getClaudeLoginConfig(pool);
    assert.equal(claudeRead.clientSecret, 'claude-client-secret');
    const claudeOauth = require('../services/account/claude-oauth');
    assert.equal(claudeOauth.claudeConfig({ claude: claudeRead }).clientSecret, 'claude-client-secret');
    assert.equal(claudeConfig.toPublicClaudeConfig(claudeRead).clientSecret, claudeConfig.MASKED_SECRET);

    const googleConfig = require('../utils/google-login-config');
    const googleSaved = await googleConfig.saveGoogleLoginConfig({
      clientId: 'google-client', clientSecret: 'google-client-secret', redirectUri: 'http://localhost/auth/google/callback',
    }, pool);
    const googleRow = (await pool.query("SELECT value FROM settings WHERE key = 'google_login'")).rows[0].value;
    assert.match(googleRow.clientSecret, /^aesgcm:/);
    assert.equal(googleSaved.clientSecret, 'google-client-secret');
    assert.equal(googleConfig.toPublicGoogleConfig(await googleConfig.getGoogleLoginConfig(pool)).clientSecret, undefined);

    const appleConfig = require('../utils/apple-login-config');
    const appleKey = '-----BEGIN PRIVATE KEY-----\napple-key\n-----END PRIVATE KEY-----';
    const appleSaved = await appleConfig.saveAppleLoginConfig({
      servicesId: 'apple-services', teamId: 'TEAM1', keyId: 'KEY1', privateKey: appleKey,
      redirectUri: 'https://localhost/auth/apple/callback',
    }, pool);
    const appleRow = (await pool.query("SELECT value FROM settings WHERE key = 'apple_login'")).rows[0].value;
    assert.match(appleRow.privateKey, /^aesgcm:/);
    assert.equal(appleSaved.privateKey, appleKey);
    assert.equal(appleConfig.toPublicAppleConfig(await appleConfig.getAppleLoginConfig(pool)).privateKey, undefined);

    const xConfig = require('../utils/x-login-config');
    await xConfig.saveXLoginConfig({
      clientId: 'x-client', clientSecret: 'x-client-secret', redirectUri: 'http://localhost/auth/x/callback',
    }, pool);
    const xRow = (await pool.query("SELECT value FROM settings WHERE key = 'x_login'")).rows[0].value;
    assert.match(xRow.clientSecret, /^aesgcm:/);
    assert.equal(xConfig.toPublicXConfig(await xConfig.getXLoginConfig(pool)).clientSecret, undefined);

    const openaiConfig = require('../utils/openai-login-config');
    await openaiConfig.saveOpenAILoginConfig({
      clientId: 'openai-client', clientSecret: 'openai-client-secret', redirectUri: 'http://localhost/auth/openai/callback',
    }, pool);
    const openaiRow = (await pool.query("SELECT value FROM settings WHERE key = 'openai_login'")).rows[0].value;
    assert.match(openaiRow.clientSecret, /^aesgcm:/);
    assert.equal(openaiConfig.toPublicOpenAIConfig(await openaiConfig.getOpenAILoginConfig(pool)).clientSecret, undefined);

    const linuxdoConfig = require('../utils/linuxdo-login-config');
    const linuxdoSaved = await linuxdoConfig.saveLinuxDoLoginConfig({
      clientId: 'linuxdo-client', clientSecret: 'linuxdo-client-secret', redirectUri: 'http://localhost/auth/linuxdo/callback',
    }, pool);
    const linuxdoRow = (await pool.query("SELECT value FROM settings WHERE key = 'linuxdo_login'")).rows[0].value;
    assert.match(linuxdoRow.clientSecret, /^aesgcm:/);
    assert.equal(linuxdoSaved.clientSecret, 'linuxdo-client-secret');
    assert.equal(linuxdoConfig.toPublicLinuxDoConfig(await linuxdoConfig.getLinuxDoLoginConfig(pool)).clientSecret, undefined);

    const discordConfig = require('../utils/discord-login-config');
    const discordSaved = await discordConfig.saveDiscordLoginConfig({
      clientId: 'discord-client', clientSecret: 'discord-client-secret', redirectUri: 'http://localhost/auth/discord/callback',
    }, pool);
    const discordRow = (await pool.query("SELECT value FROM settings WHERE key = 'discord_login'")).rows[0].value;
    assert.match(discordRow.clientSecret, /^aesgcm:/);
    assert.equal(discordSaved.clientSecret, 'discord-client-secret');
    assert.equal(discordConfig.toPublicDiscordConfig(await discordConfig.getDiscordLoginConfig(pool)).clientSecret, undefined);

    const microsoftConfig = require('../utils/microsoft-login-config');
    const microsoftSaved = await microsoftConfig.saveMicrosoftLoginConfig({
      clientId: 'microsoft-client', clientSecret: 'microsoft-client-secret', redirectUri: 'http://localhost/auth/microsoft/callback',
    }, pool);
    const microsoftRow = (await pool.query("SELECT value FROM settings WHERE key = 'microsoft_login'")).rows[0].value;
    assert.match(microsoftRow.clientSecret, /^aesgcm:/);
    assert.equal(microsoftSaved.clientSecret, 'microsoft-client-secret');
    assert.equal(microsoftConfig.toPublicMicrosoftConfig(await microsoftConfig.getMicrosoftLoginConfig(pool)).clientSecret, undefined);

    const { getPassportConfig } = require('../store/passport');
    const sessionSecret = crypto.randomBytes(32).toString('base64url');
    const passportCfg = getPassportConfig({ store: { passport: {
      appId: 'passport-app', appSecret: encryptSecret('passport-app-secret'), sessionSecret,
    } } });
    assert.equal(passportCfg.appSecret, 'passport-app-secret');
    assert.equal(passportCfg.isConfigured, true);
    assert.equal(decryptSecret(encryptSecret('roundtrip')), 'roundtrip');

    // ---- 日志脱敏：凭证原文不进入捕获输出 ----
    const captured = [];
    const originalLog = console.log;
    console.log = (...args) => captured.push(args.join(' '));
    try {
      Logger.info(`password_hash=${legacyHash} key=${rawDefaultKey} secret=aesgcm:0011:2233:4455 token=${sha256Hex('token')}`);
      Logger.info('{"appSecret":"feishu-app-secret","clientSecret":"github-client-secret","claudeSecret":"claude-client-secret","googleSecret":"google-client-secret","xSecret":"x-client-secret","openaiSecret":"openai-client-secret","linuxdoSecret":"linuxdo-client-secret","discordSecret":"discord-client-secret","microsoftSecret":"microsoft-client-secret","privateKey":"apple-private-key"}');
    } finally {
      console.log = originalLog;
    }
    const output = captured.join('\n');
    assert.doesNotMatch(output, /correct horse|feishu-app-secret|github-client-secret|claude-client-secret|google-client-secret|x-client-secret|openai-client-secret|linuxdo-client-secret|discord-client-secret|microsoft-client-secret|apple-private-key|aesgcm:0011/);
    assert.doesNotMatch(output, /\$2[aby]\$10\$/);
    assert.match(output, /sk-\*\*\*/);
    assert.match(output, /aesgcm:\*\*\*/);

    console.log('PASS credential security: password rehash, hash-only keys, gateway hash auth, AES-GCM secrets, log redaction');
  } finally {
    if (httpServer) await new Promise(resolve => httpServer.close(resolve));
    await pool.end().catch(() => {});
    cluster.stop();
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
