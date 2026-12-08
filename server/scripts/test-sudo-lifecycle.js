'use strict';

// Sudo lifecycle: TOTP step-up, finite TTL, expiry, security epoch invalidation,
// logout/session loss, TOTP replay rejection, and API-key ineligibility.
const assert = require('node:assert/strict');
const speakeasy = require('speakeasy');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { Pool } = require('pg');
const { ensureSudoSecuritySchema } = require('../db/migrations/security');

// Keep audit writes out of any deployment database.
const auditPath = require.resolve('../utils/audit-log');
require.cache[auditPath] = {
  id: auditPath,
  filename: auditPath,
  loaded: true,
  exports: { ACTIONS: new Proxy({}, { get: (_t, key) => String(key) }), logAction: async () => {} },
};
const stepUp = require('../utils/step-up');

const SECRET = 'JBSWY3DPEHPK3PXP';
const SCOPE = stepUp.SCOPE_CONNECTOR_MANAGE;

function codeAt(offsetSeconds) {
  return speakeasy.totp({
    secret: SECRET,
    encoding: 'base32',
    time: Math.floor(Date.now() / 1000) + offsetSeconds,
  });
}

function sessionRequest(pool, overrides = {}) {
  return {
    sessionID: 'browser-one',
    ip: '127.0.0.1',
    get: () => '',
    session: { user: { id: 1, username: 'alice' }, save(callback) { callback(); } },
    ...overrides,
    app: { locals: { db: pool } },
  };
}

(async () => {
  const cluster = createIsolatedPostgres('sudo-lifecycle');
  const pool = new Pool(cluster.connection);
  try {
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE users (
        id SERIAL PRIMARY KEY, username TEXT,
        two_factor_enabled BOOLEAN DEFAULT FALSE,
        totp_secret JSONB, passkeys JSONB DEFAULT '[]',
        security_epoch INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO users (username, two_factor_enabled, totp_secret)
      VALUES ('alice', TRUE, '{"base32":"${SECRET}"}')
    `);
    await ensureSudoSecuritySchema(pool);
    await ensureSudoSecuritySchema(pool);

    const methods = stepUp.describeMethods((await pool.query('SELECT * FROM users WHERE id = 1')).rows[0]);
    assert.deepEqual(methods.methods, ['totp']);

    const firstCode = codeAt(0);
    const req = sessionRequest(pool);
    const granted = await stepUp.ensureSudo(req, SCOPE, { legacyTotp: firstCode, db: pool });
    assert.equal(granted.ok, true, JSON.stringify(granted));
    assert.equal(granted.via, 'totp');
    assert.equal(req.session.sudo.userId, 1);
    assert.equal(req.session.sudo.method, 'totp');
    const ttl = req.session.sudo.expiresAt - req.session.sudo.grantedAt;
    assert(ttl >= 5 * 60_000 && ttl <= 60 * 60_000, `TTL out of bounds: ${ttl}`);
    assert.equal(ttl, 30 * 60_000, 'default sudo TTL must be 30 minutes');

    // Active sudo permits a later action without another factor.
    const reused = await stepUp.ensureSudo(req, SCOPE, { db: pool });
    assert.equal(reused.ok, true);
    assert.equal(reused.via, 'sudo');

    // The same TOTP time step cannot be replayed from another session.
    const replayReq = sessionRequest(pool, { sessionID: 'browser-two' });
    const replay = await stepUp.ensureSudo(replayReq, SCOPE, { legacyTotp: firstCode, db: pool });
    assert.equal(replay.ok, false);
    assert.equal(replay.code, 'invalid_totp');
    assert.equal(replayReq.session.sudo, undefined);

    // Expiry is enforced and clears the grant.
    req.session.sudo.expiresAt = Date.now() - 1;
    const expired = await stepUp.ensureSudo(req, SCOPE, { db: pool });
    assert.equal(expired.ok, false);
    assert.equal(expired.code, 'step_up_required');
    assert.equal(expired.sudo.active, false);
    assert.equal(expired.sudo.reason, 'expired');
    assert.equal(req.session.sudo, undefined);

    // A credential change bumps security_epoch and invalidates an existing grant.
    const secondCode = codeAt(-30);
    const regrant = await stepUp.ensureSudo(req, SCOPE, { legacyTotp: secondCode, db: pool });
    assert.equal(regrant.ok, true, JSON.stringify(regrant));
    const nextEpoch = await stepUp.bumpSecurityEpoch(1, pool);
    assert.equal(nextEpoch, 1);
    const changed = await stepUp.ensureSudo(req, SCOPE, { db: pool });
    assert.equal(changed.ok, false);
    assert.equal(changed.code, 'step_up_required');
    assert.equal(changed.sudo.reason, 'security_changed');
    assert.equal(req.session.sudo, undefined);

    // API-key actors never obtain or use sudo.
    const apiKeyReq = sessionRequest(pool, { authActor: { type: 'api_key', user: { id: 1, username: 'alice' } } });
    const apiKey = await stepUp.ensureSudo(apiKeyReq, SCOPE, { db: pool });
    assert.equal(apiKey.ok, false);
    assert.equal(apiKey.status, 403);
    assert.equal(apiKey.code, 'sudo_session_required');

    // Logout destroys the session; a fresh session has no grant.
    const loggedOut = sessionRequest(pool, { session: { save(callback) { callback(); } } });
    const afterLogout = await stepUp.ensureSudo(loggedOut, SCOPE, { db: pool });
    assert.equal(afterLogout.ok, false);
    assert.equal(afterLogout.status, 403);

    // Explicit revoke clears the grant.
    const thirdCode = codeAt(30);
    const revokeReq = sessionRequest(pool, { sessionID: 'browser-three' });
    // browser-three's first grant uses a fresh TOTP step (window +1), then DELETE /sudo clears it.
    const regrant3 = await stepUp.ensureSudo(revokeReq, SCOPE, { legacyTotp: thirdCode, db: pool });
    assert.equal(regrant3.ok, true, JSON.stringify(regrant3));
    stepUp.clearSudo(revokeReq);
    assert.equal(revokeReq.session.sudo, undefined);

    console.log('sudo lifecycle: TOTP grant, 30m TTL, expiry, replay, epoch invalidation, logout and API-key rejection passed');
  } finally {
    await pool.end();
    cluster.stop();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
