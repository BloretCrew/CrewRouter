'use strict';

// Connector routes through the shipped sudo middleware: valid sudo bypasses
// TOTP, missing/expired sudo returns structured step_up_required, and legacy
// {totp} bodies still grant access.
const assert = require('node:assert/strict');
const speakeasy = require('speakeasy');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const fixture = require('./test-support/connector-route-fixture');

const SECRET = 'JBSWY3DPEHPK3PXP';
function codeAt(offsetSeconds) {
  return speakeasy.totp({ secret: SECRET, encoding: 'base32', time: Math.floor(Date.now() / 1000) + offsetSeconds });
}

(async () => {
  const cluster = createIsolatedPostgres('connector-sudo');
  let pool;
  try {
    pool = await fixture.createFixture(cluster);
    await cluster.assertIsolation(pool);
    const disconnected = [];
    const hub = {
      isOnline: () => false,
      request: async () => ({}),
      disconnect: async (id) => { disconnected.push(id); },
      publish() {},
    };
    const router = fixture.loadRouter({ pool, hub });
    const authReq = fixture.request(pool);
    const call = async (method, route, req = authReq) => {
      const res = fixture.response();
      await fixture.runRoute(router, method, route, req, res);
      return res;
    };

    // No sudo and no factor -> structured challenge.
    let res = await call('post', '/pairing', fixture.request(pool, { body: { name: 'Laptop' } }));
    assert.equal(res.statusCode, 401, JSON.stringify(res.payload));
    assert.equal(res.payload.code, 'step_up_required');
    assert.deepEqual(res.payload.methods, ['totp']);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM agent_connector_pairings')).rows[0].count, 0);

    // Legacy TOTP body still works and grants sudo for the session.
    authReq.body = { name: 'Laptop', totp: codeAt(0) };
    res = await call('post', '/pairing');
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.equal(res.payload.name, 'Laptop');
    assert(authReq.session.sudo && authReq.session.sudo.method === 'totp');
    const firstPairingId = res.payload.pairingId;
    const stored = await pool.query('SELECT name, purpose FROM agent_connector_pairings WHERE id = $1', [firstPairingId]);
    assert.deepEqual(stored.rows[0], { name: 'Laptop', purpose: 'pair' });

    // Active sudo allows pairing without another factor.
    authReq.body = { name: 'Second' };
    res = await call('post', '/pairing');
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));

    // Expiry turns the next action into step_up_required.
    authReq.session.sudo.expiresAt = Date.now() - 1;
    const beforeExpiryCount = (await pool.query('SELECT count(*)::int AS count FROM agent_connector_pairings')).rows[0].count;
    authReq.body = { name: 'Expired' };
    res = await call('post', '/pairing');
    assert.equal(res.statusCode, 401);
    assert.equal(res.payload.code, 'step_up_required');
    assert.equal(res.payload.sudo.active, false);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM agent_connector_pairings')).rows[0].count, beforeExpiryCount);

    // Regrant with a different TOTP step.
    authReq.body = { name: 'Third', totp: codeAt(-30) };
    res = await call('post', '/pairing');
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));

    // Seed an active connector and rotate it under sudo.
    const crypto = require('node:crypto');
    const tokenHash = crypto.createHash('sha256').update('legacy-token').digest('hex');
    await pool.query(
      `INSERT INTO agent_connectors (id,user_id,name,token_hash,token_prefix,status)
       VALUES ('conn_old',1,'Workstation',$1,'crc_legacy01','active')`,
      [tokenHash]
    );
    authReq.body = { name: 'Workstation' };
    res = await call('post', '/:id/rotate', Object.assign(authReq, { params: { id: 'conn_old' } }));
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert(authReq.session.sudo, 'rotation under sudo must not consume the grant');
    const rotation = await pool.query('SELECT purpose, replaces_connector_id, name FROM agent_connector_pairings WHERE id = $1', [res.payload.pairingId]);
    assert.equal(rotation.rows[0].purpose, 'rotate');
    assert.equal(rotation.rows[0].replaces_connector_id, 'conn_old');
    assert.equal(rotation.rows[0].name, 'Workstation');
    assert.equal((await pool.query("SELECT status FROM agent_connectors WHERE id='conn_old'")).rows[0].status, 'active');

    // Rotation code status is pending and remains safe after expiry.
    authReq.params = {};
    res = await call('get', '/pairings/:pairingId', Object.assign(authReq, { params: { pairingId: res.payload.pairingId } }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.status, 'pending');
    assert.equal(res.payload.replacesConnectorId, 'conn_old');
    await pool.query('UPDATE agent_connector_pairings SET expires_at = now() - interval \'1 minute\' WHERE id = $1', [res.payload.pairingId]);
    assert.equal((await pool.query("SELECT status FROM agent_connectors WHERE id='conn_old'")).rows[0].status, 'active');

    // A fresh rotation + pair replaces the old connector only after pairing.
    authReq.params = { id: 'conn_old' };
    authReq.body = { name: 'Workstation 2' };
    res = await call('post', '/:id/rotate');
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    const replaceCode = res.payload.code;
    const replacePairingId = res.payload.pairingId;
    authReq.params = {};
    const pairRes = fixture.response();
    await fixture.runRoute(router, 'post', '/pair', fixture.request(pool, { body: { code: replaceCode }, params: {} }), pairRes);
    assert.equal(pairRes.statusCode, 200, JSON.stringify(pairRes.payload));
    assert.equal((await pool.query("SELECT status FROM agent_connectors WHERE id='conn_old'")).rows[0].status, 'revoked');
    assert.equal((await pool.query("SELECT status FROM agent_connectors WHERE id=$1", [pairRes.payload.connectorId])).rows[0].status, 'active');
    assert.equal(pairRes.payload.replacedConnectorId, 'conn_old');

    authReq.params = { pairingId: replacePairingId };
    res = await call('get', '/pairings/:pairingId');
    assert.equal(res.payload.status, 'paired');
    assert.equal(res.payload.connectorId, pairRes.payload.connectorId);
    authReq.params = {};
    assert(disconnected.includes('conn_old'));

    // Revoke under sudo without a factor.
    authReq.params = { id: pairRes.payload.connectorId };
    res = await call('post', '/:id/revoke');
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.equal(res.payload.status, 'revoked');

    // Expired sudo returns structured challenge for revoke too.
    authReq.session.sudo.expiresAt = Date.now() - 1;
    authReq.params = { id: pairRes.payload.connectorId };
    res = await call('post', '/:id/revoke');
    assert.equal(res.statusCode, 401);
    assert.equal(res.payload.code, 'step_up_required');

    console.log('connector sudo: bypass with active grant, structured step_up_required when absent/expired, legacy TOTP accepted, rotate/revoke gated passed');
  } finally {
    if (pool) await pool.end();
    cluster.stop();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
