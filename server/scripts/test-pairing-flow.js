'use strict';

// Pairing metadata and safe rotation: device names are recorded with the code,
// status reports pending/paired/expired, expired codes do not create or replace
// connectors, and rotation only revokes the old connector after the new one pairs.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const speakeasy = require('speakeasy');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const fixture = require('./test-support/connector-route-fixture');

const SECRET = 'JBSWY3DPEHPK3PXP';
function codeAt(offsetSeconds) {
  return speakeasy.totp({ secret: SECRET, encoding: 'base32', time: Math.floor(Date.now() / 1000) + offsetSeconds });
}

(async () => {
  const cluster = createIsolatedPostgres('pairing-flow');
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
    const call = async (method, route, req) => {
      const res = fixture.response();
      await fixture.runRoute(router, method, route, req || authReq, res);
      return res;
    };
    const status = async pairingId => call('get', '/pairings/:pairingId', fixture.request(pool, { params: { pairingId } }));

    // A code records its device name and reports pending.
    authReq.body = { name: 'Studio Mac', totp: codeAt(0) };
    let res = await call('post', '/pairing');
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.equal(res.payload.name, 'Studio Mac');
    const first = res.payload;
    let pairing = await status(first.pairingId);
    assert.equal(pairing.statusCode, 200);
    assert.equal(pairing.payload.status, 'pending');
    assert.equal(pairing.payload.name, 'Studio Mac');
    assert.equal(pairing.payload.purpose, 'pair');
    assert(pairing.payload.remainingMs > 0);

    // An expired code reports expired and cannot create a connector.
    await pool.query("UPDATE agent_connector_pairings SET expires_at = now() - interval '1 minute' WHERE id = $1", [first.pairingId]);
    pairing = await status(first.pairingId);
    assert.equal(pairing.payload.status, 'expired');
    assert.equal(pairing.payload.remainingMs, 0);
    res = await call('post', '/pair', fixture.request(pool, { body: { code: first.code } }));
    assert.equal(res.statusCode, 401);
    assert.equal(res.payload.code, 'invalid_pairing');
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM agent_connectors')).rows[0].count, 0);

    // Pairing without an explicit name falls back to the recorded device name.
    authReq.session.sudo.expiresAt = Date.now() + 30 * 60_000;
    authReq.body = { name: 'Home Server', totp: codeAt(-30) };
    res = await call('post', '/pairing');
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    const second = res.payload;
    const pairRes = await call('post', '/pair', fixture.request(pool, { body: { code: second.code } }));
    assert.equal(pairRes.statusCode, 200, JSON.stringify(pairRes.payload));
    const newConnectorId = pairRes.payload.connectorId;
    assert.equal((await pool.query('SELECT name FROM agent_connectors WHERE id = $1', [newConnectorId])).rows[0].name, 'Home Server');
    pairing = await status(second.pairingId);
    assert.equal(pairing.payload.status, 'paired');
    assert.equal(pairing.payload.connectorId, newConnectorId);
    assert.equal(pairing.payload.connector.status, 'active');
    // A consumed code cannot pair a second connector.
    res = await call('post', '/pair', fixture.request(pool, { body: { code: second.code } }));
    assert.equal(res.statusCode, 401);

    // Safe rotation: old connector stays active while the rotation code is pending.
    const tokenHash = crypto.createHash('sha256').update('legacy-token').digest('hex');
    await pool.query(
      `INSERT INTO agent_connectors (id,user_id,name,token_hash,token_prefix,status)
       VALUES ('conn_old',1,'Workstation',$1,'crc_legacy01','active')`,
      [tokenHash]
    );
    authReq.params = { id: 'conn_old' };
    authReq.body = { name: 'Workstation 2' };
    res = await call('post', '/:id/rotate');
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    const rotation = res.payload;
    pairing = await status(rotation.pairingId);
    assert.equal(pairing.payload.status, 'pending');
    assert.equal(pairing.payload.purpose, 'rotate');
    assert.equal(pairing.payload.replacesConnectorId, 'conn_old');
    assert.equal((await pool.query("SELECT status FROM agent_connectors WHERE id='conn_old'")).rows[0].status, 'active');
    assert.deepEqual(disconnected, []);

    // An expired rotation leaves the old connector active.
    await pool.query("UPDATE agent_connector_pairings SET expires_at = now() - interval '1 minute' WHERE id = $1", [rotation.pairingId]);
    assert.equal((await status(rotation.pairingId)).payload.status, 'expired');
    res = await call('post', '/pair', fixture.request(pool, { body: { code: rotation.code } }));
    assert.equal(res.statusCode, 401);
    assert.equal((await pool.query("SELECT status FROM agent_connectors WHERE id='conn_old'")).rows[0].status, 'active');
    assert.deepEqual(disconnected, []);

    // A fresh rotation supersedes the pending one and only revokes after pairing.
    authReq.params = { id: 'conn_old' };
    authReq.body = { name: 'Workstation 3' };
    res = await call('post', '/:id/rotate');
    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    const freshRotation = res.payload;
    const replaced = await call('post', '/pair', fixture.request(pool, { body: { code: freshRotation.code } }));
    assert.equal(replaced.statusCode, 200, JSON.stringify(replaced.payload));
    assert.equal(replaced.payload.replacedConnectorId, 'conn_old');
    assert.equal((await pool.query("SELECT status FROM agent_connectors WHERE id='conn_old'")).rows[0].status, 'revoked');
    const replacement = await pool.query('SELECT name, status FROM agent_connectors WHERE id = $1', [replaced.payload.connectorId]);
    assert.deepEqual(replacement.rows[0], { name: 'Workstation 3', status: 'active' });
    assert.deepEqual(disconnected, ['conn_old']);
    pairing = await status(freshRotation.pairingId);
    assert.equal(pairing.payload.status, 'paired');
    assert.equal(pairing.payload.replacesConnectorId, 'conn_old');

    console.log('pairing flow: named code pending, expired code rejected, pair reports paired with connector id, safe rotation keeps old connector until replacement pairs passed');
  } finally {
    if (pool) await pool.end();
    cluster.stop();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
