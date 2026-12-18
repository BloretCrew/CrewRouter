'use strict';

// The actual route runs with a loopback Express listener and isolated config.
// No application database, logger, configuration file or identity provider loads.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const express = require('express');
const { metadata } = require('../utils/instance-edition');
const credentials = require('../utils/passport-credentials');
const sessionCookie = require('../middleware/session-cookie');
const accountConfig = require('../services/account/config');
const signupPolicy = require('../services/account/signup-policy');

async function status(t, { runtime = 'server', mode = 'passport', passport, edition = 'team', linuxdo, discord, microsoft, authProviders } = {}) {
  const config = { edition, passport };
  const linuxdoConfig = linuxdo || { clientId: '', clientSecret: '', redirectUri: '' };
  const discordConfig = discord || { clientId: '', clientSecret: '', redirectUri: '' };
  const microsoftConfig = microsoft || { clientId: '', clientSecret: '', redirectUri: '' };
  // 状态接口只读取 auth_providers；未配置时使用默认值，不触达真实数据库。
  const pool = {
    query: async (sql, params) => (String(sql).includes('FROM settings')
      ? { rows: params ? [{ value: authProviders || {} }] : [] }
      : { rows: [] }),
  };
  const module = { exports: {} };
  const mocks = {
    express, bcryptjs: {},
    '../models/database': { pool },
    '../logger': {},
    '../utils/audit-log': { ACTIONS: {}, logAction() {} },
    '../utils/login-reporter': { reportLoginEvent() {}, reportLogoutEvent() {} },
    '../utils/instance-edition': { metadata, loadPersistedEdition: async () => edition },
    '../utils/auth-mode': { getAuthMode: async () => mode },
    '../utils/feishu-config': { isFeishuLoginAvailable: async () => false },
    '../utils/claude-login-config': { getClaudeLoginConfig: async () => ({}) },
    '../utils/linuxdo-login-config': {
      getLinuxDoLoginConfig: async () => linuxdoConfig,
      isConfigured: cfg => Boolean(cfg.clientId && cfg.clientSecret && cfg.redirectUri),
    },
    '../utils/discord-login-config': {
      getDiscordLoginConfig: async () => discordConfig,
      isConfigured: cfg => Boolean(cfg.clientId && cfg.clientSecret && cfg.redirectUri),
    },
    '../utils/microsoft-login-config': {
      getMicrosoftLoginConfig: async () => microsoftConfig,
      isConfigured: cfg => Boolean(cfg.clientId && cfg.clientSecret && cfg.redirectUri),
    },
    '../utils/policy/suspension': { suspensionState: () => ({ suspended: false }) },
    '../utils/policy/login-policy': { evaluateLoginPolicy: async () => ({ allowed: true }) },
    '../utils/policy/login-events': { recordLoginEvent() {} },
    '../utils/step-up': {
      grantSudo(req, user, method) { req.session.sudo = { userId: user.id, method }; },
      clearSudo(req) { delete req.session.sudo; },
      bumpSecurityEpoch: async () => {},
    },
    '../config-loader': config,
    '../utils/passport-credentials': credentials,
    '../middleware/session-cookie': sessionCookie,
    '../services/account/config': accountConfig,
    '../services/account/signup-policy': signupPolicy,
    '../services/account/provision': { provisionAccount: async () => ({ user: {}, teamId: null, role: 'member' }) },
    '../services/account/password': {
      verifyPassword: async () => false,
      hashPassword: async () => 'not-used',
      needsRehash: () => false,
    },
    '../services/account/session': { issueSession: async () => {} },
    '../services/account/invite': {
      validateInvite: async () => null,
      consumeInvite: async () => null,
      inviteMatches: () => false,
    },
  };
  const source = fs.readFileSync(path.resolve(__dirname, '../routes/auth.js'), 'utf8');
  vm.runInNewContext(source, {
    module, exports: module.exports, URL, process: { env: { CR_RUNTIME: runtime } },
    setInterval: () => ({ unref() {} }),
    require(name) {
      assert(Object.hasOwn(mocks, name), `Unexpected dependency: ${name}`);
      return mocks[name];
    },
  }, { filename: 'isolated-auth-status.js' });
  const app = express();
  app.use('/auth', module.exports);
  const listener = await new Promise(resolve => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
  t.after(() => new Promise(resolve => listener.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${listener.address().port}/auth/status`);
  const body = await response.json();
  const serialized = JSON.stringify(body);
  for (const value of [passport?.appId, passport?.appSecret, linuxdo?.clientId, linuxdo?.clientSecret, discord?.clientId, discord?.clientSecret, microsoft?.clientId, microsoft?.clientSecret]) {
    if (typeof value === 'string' && value) assert(!serialized.includes(value), 'credentials must never be exposed');
  }
  assert(!require.cache[require.resolve('../models/database')]);
  assert(!require.cache[require.resolve('../logger')]);
  assert(!require.cache[require.resolve('../config-loader')]);
  return { response, body };
}

test('missing credentials report unavailable PassPort without changing the authentication policy', async t => {
  const { response, body } = await status(t);
  assert.equal(response.status, 200);
  assert.equal(body.passportConfigured, false);
  assert.equal(body.passportConfigurationError, 'PASSPORT_NOT_CONFIGURED');
  assert.deepEqual(body.auth, { required: true, methods: ['password', 'passport'] });
});

test('instance-specific credentials report configured without exposing values', async t => {
  const { body } = await status(t, { passport: { appId: 'offline-instance-app', appSecret: 'offline-instance-secret-for-status-test' } });
  assert.equal(body.passportConfigured, true);
  assert.equal(body.passportConfigurationError, undefined);
});

test('template credentials fail closed', async t => {
  const { body } = await status(t, { passport: { appId: 'your-passport-app-id', appSecret: 'your-passport-app-secret' } });
  assert.equal(body.passportConfigured, false);
  assert.equal(body.passportConfigurationError, 'PASSPORT_NOT_CONFIGURED');
});

test('Desktop Local remains PassPort-only while credentials are missing', async t => {
  const { body } = await status(t, { runtime: 'desktop-local', mode: 'feishu', edition: 'personal', passport: {} });
  assert.equal(body.authMode, 'passport');
  assert.deepEqual(body.auth, { required: true, methods: ['passport'] });
  assert.equal(body.passportConfigured, false);
  assert.equal(body.passportOrigin, 'https://passport.bloret.net');
});

test('a different authentication mode does not advertise PassPort availability', async t => {
  const { body } = await status(t, { mode: 'feishu', passport: { appId: 'offline-instance-app', appSecret: 'offline-instance-secret-for-status-test' } });
  assert.equal(body.passportConfigured, false);
  assert.equal(body.passportConfigurationError, undefined);
  assert(!body.auth.methods.includes('passport'));
});

test('LinuxDo is reported unavailable until complete credentials are configured', async t => {
  const { body } = await status(t, { edition: 'team' });
  assert.equal(body.providers.linuxdo.available, true);
  assert.equal(body.providers.linuxdo.configured, false);
  assert.equal(body.providers.linuxdo.usable, false);
});

test('configured LinuxDo is usable without exposing its secret', async t => {
  const { body } = await status(t, {
    edition: 'team',
    authProviders: { linuxdo: { enabled: true } },
    linuxdo: {
      clientId: 'linuxdo-client-id',
      clientSecret: 'linuxdo-client-secret-for-status-test',
      redirectUri: 'https://router.example/auth/linuxdo/callback',
    },
  });
  assert.equal(body.providers.linuxdo.configured, true);
  assert.equal(body.providers.linuxdo.usable, true);
  assert.equal(body.providers.linuxdo.requireVerifiedEmail, false);
});

test('Discord and Microsoft are reported unavailable until complete credentials are configured', async t => {
  const { body } = await status(t, { edition: 'team' });
  for (const provider of ['discord', 'microsoft']) {
    assert.equal(body.providers[provider].available, true);
    assert.equal(body.providers[provider].configured, false);
    assert.equal(body.providers[provider].usable, false);
  }
  assert.equal(body.providers.discord.requireVerifiedEmail, true);
  assert.equal(body.providers.microsoft.requireVerifiedEmail, false);
});

test('configured Discord and Microsoft are usable without exposing secrets', async t => {
  const { body } = await status(t, {
    edition: 'team',
    authProviders: { discord: { enabled: true }, microsoft: { enabled: true } },
    discord: {
      clientId: 'discord-client-id',
      clientSecret: 'discord-client-secret-for-status-test',
      redirectUri: 'https://router.example/auth/discord/callback',
    },
    microsoft: {
      clientId: 'microsoft-client-id',
      clientSecret: 'microsoft-client-secret-for-status-test',
      redirectUri: 'https://router.example/auth/microsoft/callback',
    },
  });
  for (const provider of ['discord', 'microsoft']) {
    assert.equal(body.providers[provider].configured, true);
    assert.equal(body.providers[provider].usable, true);
  }
});
