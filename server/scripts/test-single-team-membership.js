'use strict';

// 单一 Team 归属：隔离 PostgreSQL 驱动真实迁移、setUserTeam、角色路由和策略匹配器。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { ensureSingleTeamMembership } = require('../db/migrations/accounts');
const { setUserTeam } = require('../utils/team-membership');
const { matchPolicy } = require('../utils/policy/matcher');

function request(server, method, route, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      path: route,
      method,
      headers: payload === null ? {} : {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = text;
        try { parsed = JSON.parse(text); } catch { /* keep text */ }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('role route timeout')));
    req.end(payload);
  });
}

function buildRoleApp(pool, audits) {
  const source = fs.readFileSync(path.join(__dirname, '../routes/admin-policies/member-admin.js'), 'utf8');
  const shared = new Proxy({}, {
    get(_target, name) {
      if (name === 'pool') return pool;
      if (name === 'canAccessSubject') return async () => true;
      if (name === 'actor') return () => ({ id: 1 });
      if (name === 'audit') return (...args) => audits.push(args);
      if (name === 'handleError') return (res, error) => res.status(500).json({ error: error.message });
      if (name === 'ACTIONS') return { POLICY_MEMBER_ROLE: 'policy.member_role' };
      if (name === 'Logger') return { warn() {}, error() {} };
      return () => {};
    },
  });
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module,
    exports: module.exports,
    require(name) {
      if (name === 'express') return express;
      if (name === './shared') return shared;
      throw new Error(`unexpected role route dependency: ${name}`);
    },
    process: { env: {} },
  }, { filename: 'member-admin-fixture.js' });
  const app = express();
  app.use(express.json());
  app.use('/api', module.exports);
  return app;
}

async function roles(pool, userId) {
  const result = await pool.query(
    'SELECT team_id, role FROM user_teams WHERE user_id = $1 ORDER BY team_id',
    [userId]
  );
  return result.rows;
}

(async () => {
  const cluster = createIsolatedPostgres('single-team');
  const pool = new Pool({ ...cluster.connection, max: 4 });
  let server;
  try {
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        username TEXT,
        team_id INTEGER,
        is_admin BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE teams (id INTEGER PRIMARY KEY);
      CREATE TABLE user_teams (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        role VARCHAR(16) NOT NULL DEFAULT 'member',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (user_id, team_id)
      );
      INSERT INTO teams VALUES (10), (20), (30), (40), (50);
      INSERT INTO users (id, username, team_id) VALUES
        (1, 'auth-first', 10),
        (2, 'highest-role', NULL),
        (3, 'missing-row', 30),
        (4, 'move-me', 10);
      INSERT INTO user_teams (user_id, team_id, role) VALUES
        (1, 10, 'member'), (1, 20, 'owner'), (1, 30, 'admin'),
        (2, 30, 'viewer'), (2, 40, 'admin'), (2, 50, 'owner'),
        (4, 10, 'member');
    `);

    // 迁移按“权威 Team 优先，否则最高角色”去重，并把被删行写入审计。
    await ensureSingleTeamMembership(pool);
    assert.deepEqual(await roles(pool, 1), [{ team_id: 10, role: 'member' }]);
    assert.deepEqual(await roles(pool, 2), [{ team_id: 50, role: 'owner' }]);
    assert.deepEqual(await roles(pool, 3), [{ team_id: 30, role: 'member' }]);
    const audit = await pool.query(
      'SELECT action, details FROM account_audit_log WHERE target_user_id IN (1, 2) ORDER BY id'
    );
    const dedup = audit.rows.filter(row => row.action === 'team_membership_dedup');
    assert.equal(dedup.length, 4);
    assert.ok(dedup.some(row => row.details.keptTeamId === 10 && row.details.removedTeamId === 20 && row.details.removedRole === 'owner'));
    assert.ok(dedup.some(row => row.details.keptTeamId === 50 && row.details.removedTeamId === 40 && row.details.removedRole === 'admin'));
    const reconciled = audit.rows.find(row => row.action === 'team_membership_reconciled');
    assert.equal(reconciled.details.previousTeamId, null);
    assert.equal(reconciled.details.teamId, 50);
    assert.equal((await pool.query('SELECT team_id FROM users WHERE id = 2')).rows[0].team_id, 50);

    // 唯一约束拒绝第二条成员行。
    await assert.rejects(
      pool.query("INSERT INTO user_teams (user_id, team_id, role) VALUES (1, 20, 'viewer')"),
      error => error.code === '23505'
    );

    // setUserTeam 只保留一行，并与 users.team_id 保持一致。
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await setUserTeam(client, 4, 20, 'viewer');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    assert.deepEqual(await roles(pool, 4), [{ team_id: 20, role: 'viewer' }]);
    assert.equal((await pool.query('SELECT team_id FROM users WHERE id = 4')).rows[0].team_id, 20);
    const counts = await pool.query(
      'SELECT user_id, count(*)::int AS n FROM user_teams GROUP BY user_id ORDER BY user_id'
    );
    assert.deepEqual(counts.rows, [
      { user_id: 1, n: 1 }, { user_id: 2, n: 1 }, { user_id: 3, n: 1 }, { user_id: 4, n: 1 },
    ]);

    // 角色接口只操作权威 Team，其他 Team 返回 409。
    const audits = [];
    const app = buildRoleApp(pool, audits);
    server = await new Promise(resolve => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const rejected = await request(server, 'POST', '/api/policy-members/4/role', { team_id: 10, role: 'admin' });
    assert.equal(rejected.status, 409);
    assert.equal(rejected.body.code, 'team_not_authoritative');
    assert.deepEqual(await roles(pool, 4), [{ team_id: 20, role: 'viewer' }]);
    const accepted = await request(server, 'POST', '/api/policy-members/4/role', { team_id: 20, role: 'admin' });
    assert.equal(accepted.status, 200);
    assert.deepEqual(await roles(pool, 4), [{ team_id: 20, role: 'admin' }]);
    assert.equal((await pool.query('SELECT team_id FROM users WHERE id = 4')).rows[0].team_id, 20);
    assert.equal(audits.length, 1);
    assert.equal(audits[0][1], 'policy.member_role');
    assert.equal(audits[0][2], 'user');
    assert.equal(audits[0][3], 4);

    // 策略角色匹配读取唯一成员行的角色，而不是全局 is_admin。
    const membershipRole = (await roles(pool, 4))[0].role;
    assert.equal(membershipRole, 'admin');
    const memberOnly = { conditions: { identities: { roles: ['member'] } } };
    const adminOnly = { conditions: { identities: { roles: ['admin'] } } };
    assert.equal((await matchPolicy(adminOnly, { actor: { teamRole: membershipRole, isAdmin: false } })).match, true);
    assert.equal((await matchPolicy(memberOnly, { actor: { teamRole: membershipRole, isAdmin: false } })).match, false);
    assert.equal((await matchPolicy(memberOnly, { actor: { teamRole: 'viewer', isAdmin: true } })).match, true);
    assert.equal((await matchPolicy(adminOnly, { actor: { teamRole: 'viewer', isAdmin: true } })).match, false);

    console.log('PASS single Team membership: authoritative dedupe audit, unique row constraint, setUserTeam projection, role route 409, policy role from unique membership');
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await pool.end();
    cluster.stop();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
