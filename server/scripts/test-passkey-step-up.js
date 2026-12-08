'use strict';

// Passkey step-up through the shipped routes and sudo service: discovery lists
// both factors, a valid assertion grants sudo, replayed/invalid assertions are
// rejected, the stored counter advances, and TOTP remains an alternative.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');
const session = require('express-session');
const speakeasy = require('speakeasy');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { ensureSudoSecuritySchema } = require('../db/migrations/security');

const SECRET = 'JBSWY3DPEHPK3PXP';
const TOTP_SECRET = { base32: SECRET };
const PASSKEY = { credentialID: 'cred-1', credentialPublicKey: 'a2V5', counter: 0, deviceType: 'singleDevice' };

function codeAt(offsetSeconds) {
  return speakeasy.totp({ secret: SECRET, encoding: 'base32', time: Math.floor(Date.now() / 1000) + offsetSeconds });
}

// Real step-up code asks PassKey for options and assertions; this stub keeps
// challenge ownership/consumption semantics while verifying deterministic
// proofs, so the shipped verification and counter-persistence paths run.
function installPassKeyStub() {
  const pending = new Set();
  const consumed = new Set();
  const passKeyPath = require.resolve('../utils/PassKey');
  require.cache[passKeyPath] = {
    id: passKeyPath,
    filename: passKeyPath,
    loaded: true,
    exports: {
      getWebAuthnConfig: () => ({ rpID: 'localhost', origin: 'http://localhost' }),
      normalizePasskeys: value => (Array.isArray(value) ? value : []),
      async getAuthenticationOptions(keys) {
        assert(keys.length > 0, 'options require a registered passkey');
        const challenge = `chal-${crypto.randomBytes(12).toString('hex')}`;
        pending.add(challenge);
        return { challenge };
      },
      async verifyAuthentication(key, body, challenge) {
        if (!pending.has(challenge) || consumed.has(challenge)) {
          throw new Error('challenge already consumed');
        }
        pending.delete(challenge);
        consumed.add(challenge);
        if (body?.response?.proof !== 'ok') throw new Error('invalid assertion proof');
        return { verified: true, newCounter: Number(key.counter || 0) + 1 };
      },
    },
  };
}

function installDependencyStubs(pool) {
  const databasePath = require.resolve('../models/database');
  require.cache[databasePath] = {
    id: databasePath, filename: databasePath, loaded: true,
    exports: { pool },
  };
  const auditPath = require.resolve('../utils/audit-log');
  require.cache[auditPath] = {
    id: auditPath, filename: auditPath, loaded: true,
    exports: { ACTIONS: new Proxy({}, { get: (_t, key) => String(key) }), logAction: async () => {} },
  };
  const authPath = require.resolve('../middleware/auth');
  require.cache[authPath] = {
    id: authPath, filename: authPath, loaded: true,
    exports: { requireAuth: (req, res, next) => (req.session?.user ? next() : res.status(401).json({ error: '请先登录' })) },
  };
}

async function startServer(pool, user) {
  const router = require('../routes/security-step-up');
  const app = express();
  app.use(express.json());
  app.use(session({ secret: 'passkey-step-up-test-secret', resave: false, saveUninitialized: true }));
  app.use((req, _res, next) => { req.session.user = user; next(); });
  app.use('/api/security', router);
  const server = await new Promise(resolve => {
    const handle = app.listen(0, '127.0.0.1', () => resolve(handle));
  });
  return {
    server,
    request(method, route, body, cookie) {
      const payload = body === undefined ? null : JSON.stringify(body);
      return new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1',
          port: server.address().port,
          path: route,
          method,
          headers: {
            ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
            ...(cookie ? { Cookie: cookie } : {}),
          },
        }, res => {
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => resolve({
            status: res.statusCode,
            body: JSON.parse(Buffer.concat(chunks).toString()),
            cookie: res.headers['set-cookie']?.map(item => item.split(';')[0]).join('; '),
          }));
        });
        req.on('error', reject);
        req.setTimeout(5000, () => req.destroy(new Error('passkey step-up HTTP timeout')));
        req.end(payload);
      });
    },
  };
}

(async () => {
  const cluster = createIsolatedPostgres('passkey-step-up');
  const pool = new Pool(cluster.connection);
  try {
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE users (
        id SERIAL PRIMARY KEY, username TEXT,
        two_factor_enabled BOOLEAN DEFAULT FALSE,
        totp_secret JSONB, passkeys JSONB DEFAULT '[]',
        security_epoch INTEGER NOT NULL DEFAULT 0
      )
    `);
    await pool.query(`
      CREATE TABLE user_passkeys (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        credential_id TEXT NOT NULL UNIQUE,
        credential_public_key TEXT NOT NULL,
        counter BIGINT DEFAULT 0,
        device_type TEXT,
        backed_up BOOLEAN DEFAULT FALSE,
        transports JSONB DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ DEFAULT now()
      )
    `);
    await pool.query(`
      INSERT INTO users (username, two_factor_enabled, totp_secret, passkeys) VALUES
        ('both', TRUE, $1, $2),
        ('passkey-only', FALSE, NULL, $2),
        ('totp-only', TRUE, $1, '[]'::jsonb)
    `, [JSON.stringify(TOTP_SECRET), JSON.stringify([PASSKEY])]);
    await pool.query(`
      INSERT INTO user_passkeys (user_id, credential_id, credential_public_key, counter, device_type)
      SELECT id, $1, $2, $3, $4 FROM users WHERE username = 'both'
    `, [PASSKEY.credentialID, PASSKEY.credentialPublicKey, PASSKEY.counter, PASSKEY.deviceType]);
    await ensureSudoSecuritySchema(pool);

    installPassKeyStub();
    installDependencyStubs(pool);
    const stepUp = require('../utils/step-up');

    const both = (await pool.query('SELECT * FROM users WHERE username = $1', ['both'])).rows[0];
    const passkeyOnly = (await pool.query('SELECT * FROM users WHERE username = $1', ['passkey-only'])).rows[0];
    const totpOnly = (await pool.query('SELECT * FROM users WHERE username = $1', ['totp-only'])).rows[0];

    assert.deepEqual(stepUp.describeMethods(both).methods, ['totp', 'passkey']);
    assert.deepEqual(stepUp.describeMethods(passkeyOnly).methods, ['passkey']);
    assert.equal(stepUp.describeMethods(passkeyOnly).reasons.totp, 'totp_not_configured');
    assert.deepEqual(stepUp.describeMethods(totpOnly).methods, ['totp']);
    assert.equal(stepUp.describeMethods(totpOnly).reasons.passkey, 'passkey_not_registered');
    assert.equal(stepUp.describeMethods(passkeyOnly).passkey.count, 1);

    const server = await startServer(pool, { id: both.id, username: 'both' });
    const { request } = server;
    try {
      let res = await request('GET', '/api/security/step-up/methods');
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.deepEqual(res.body.methods, ['totp', 'passkey']);
      assert.equal(res.body.sudo.active, false);
      const cookie = res.cookie;

      // Passkey options then a valid assertion grants sudo.
      res = await request('POST', '/api/security/step-up/passkey/options', {}, cookie);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const challenge = res.body.challenge;
      assert.match(challenge, /^[A-Za-z0-9_-]{16,128}$/);

      res = await request('POST', '/api/security/step-up', {
        method: 'passkey',
        challenge,
        passkey: { id: PASSKEY.credentialID, response: { proof: 'ok' } },
      }, cookie);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.method, 'passkey');
      assert.equal(res.body.sudo.active, true);
      assert.equal(res.body.sudo.method, 'passkey');
      const stored = (await pool.query('SELECT passkeys FROM users WHERE id = $1', [both.id])).rows[0].passkeys;
      assert.equal(stored[0].counter, 1, 'successful assertion must persist the new counter');

      res = await request('GET', '/api/security/sudo', undefined, cookie);
      assert.equal(res.status, 200);
      assert.equal(res.body.sudo.active, true);
      assert.equal(res.body.sudo.method, 'passkey');

      // Replayed challenge is rejected and does not grant again.
      await request('DELETE', '/api/security/sudo', undefined, cookie);
      res = await request('POST', '/api/security/step-up', {
        method: 'passkey',
        challenge,
        passkey: { id: PASSKEY.credentialID, response: { proof: 'ok' } },
      }, cookie);
      assert.equal(res.status, 401, JSON.stringify(res.body));
      assert.equal(res.body.code, 'invalid_passkey');

      // Invalid assertion proof is rejected; a fresh challenge is needed.
      res = await request('POST', '/api/security/step-up/passkey/options', {}, cookie);
      res = await request('POST', '/api/security/step-up', {
        method: 'passkey',
        challenge: res.body.challenge,
        passkey: { id: PASSKEY.credentialID, response: { proof: 'bad' } },
      }, cookie);
      assert.equal(res.status, 401, JSON.stringify(res.body));
      assert.equal(res.body.code, 'invalid_passkey');
      assert.equal((await request('GET', '/api/security/sudo', undefined, cookie)).body.sudo.active, false);

      // Unknown credential id cannot step up.
      res = await request('POST', '/api/security/step-up/passkey/options', {}, cookie);
      res = await request('POST', '/api/security/step-up', {
        method: 'passkey',
        challenge: res.body.challenge,
        passkey: { id: 'not-registered', response: { proof: 'ok' } },
      }, cookie);
      assert.equal(res.status, 401, JSON.stringify(res.body));
      assert.equal(res.body.code, 'invalid_passkey');

      // TOTP remains an alternative for the same account; replay is rejected.
      const totpCode = codeAt(0);
      res = await request('POST', '/api/security/step-up', { method: 'totp', totp: totpCode }, cookie);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.method, 'totp');
      await request('DELETE', '/api/security/sudo', undefined, cookie);
      res = await request('POST', '/api/security/step-up', { method: 'totp', totp: totpCode }, cookie);
      assert.equal(res.status, 401, JSON.stringify(res.body));
      assert.equal(res.body.code, 'invalid_totp');
    } finally {
      await new Promise(resolve => server.server.close(resolve));
    }

    console.log('passkey step-up: discovery reports both factors/reasons, valid assertion grants sudo and advances counter, replay/invalid/unknown assertions rejected, TOTP alternative works passed');
  } finally {
    await pool.end();
    cluster.stop();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
