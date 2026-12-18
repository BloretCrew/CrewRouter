'use strict';

// 驱动真实迁移函数，在一次性 PostgreSQL 集群上验证幂等性与回填结果。
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const {
  ensureAccountIdentitySchema,
  ensureSingleTeamMembership,
  ensureAccountSettings,
} = require('../db/migrations/accounts');

async function main() {
  const cluster = createIsolatedPostgres('account-schema');
  const pool = new Pool({ ...cluster.connection, max: 4 });
  try {
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE teams (id serial PRIMARY KEY, name text UNIQUE, is_default boolean DEFAULT false, is_personal boolean DEFAULT false);
      CREATE TABLE users (
        id serial PRIMARY KEY,
        username text UNIQUE,
        email text,
        password_hash text,
        balance numeric(10,4) DEFAULT 0,
        is_admin boolean DEFAULT false,
        team_id int REFERENCES teams(id),
        feishu_open_id text,
        passport_username text,
        github_id text,
        passkeys jsonb DEFAULT '[]'::jsonb,
        created_at timestamptz DEFAULT now()
      );
      CREATE TABLE user_teams (
        id serial PRIMARY KEY,
        user_id int REFERENCES users(id) ON DELETE CASCADE,
        team_id int REFERENCES teams(id),
        role varchar(16) NOT NULL DEFAULT 'member',
        created_at timestamptz DEFAULT now(),
        UNIQUE (user_id, team_id)
      );
      CREATE TABLE settings (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz DEFAULT now());
      CREATE TABLE auth_invites (
        id serial PRIMARY KEY,
        token_hash text UNIQUE NOT NULL,
        created_by int REFERENCES users(id),
        created_at timestamptz DEFAULT now(),
        expires_at timestamptz NOT NULL,
        used boolean DEFAULT false,
        used_by int REFERENCES users(id),
        used_at timestamptz,
        max_uses int NOT NULL DEFAULT 1,
        used_count int NOT NULL DEFAULT 0,
        team_id int REFERENCES teams(id),
        group_id int
      );
      INSERT INTO teams (id, name, is_default) VALUES (10, 'Default', true), (20, 'Second', false);
      SELECT setval('teams_id_seq', 100);
    `);

    await pool.query(`
      INSERT INTO users (id, username, team_id, feishu_open_id, passport_username, github_id, passkeys)
      VALUES
        (1, 'feishu-user', 10, 'ou_1', NULL, NULL,
          '[{"credentialID":"cred-1","credentialPublicKey":"pub-1","counter":3,"deviceType":"singleDevice","backedUp":false,"transports":["usb"]}]'::jsonb),
        (2, 'passport-user', NULL, NULL, 'passport_2', '12345', '[]'::jsonb),
        (3, 'conflict-user', NULL, 'ou_1', NULL, NULL, '[]'::jsonb),
        (4, 'multi-authoritative', 20, NULL, NULL, NULL, '[]'::jsonb),
        (5, 'multi-no-authoritative', NULL, NULL, NULL, NULL, '[]'::jsonb),
        (6, 'no-membership', 10, NULL, NULL, NULL, '[]'::jsonb),
        (7, 'unassigned', NULL, NULL, NULL, NULL, '[]'::jsonb);
      SELECT setval('users_id_seq', 100);

      INSERT INTO user_teams (user_id, team_id, role) VALUES
        (4, 10, 'member'),
        (4, 20, 'admin'),
        (5, 10, 'viewer'),
        (5, 20, 'owner');
    `);

    await ensureAccountIdentitySchema(pool);
    await ensureSingleTeamMembership(pool);
    await ensureAccountSettings(pool);

    // 身份回填：每个来源一条，冲突保留最早绑定并写审计。
    const identities = (await pool.query(
      'SELECT user_id, provider, subject FROM user_identities ORDER BY provider, user_id'
    )).rows;
    assert.deepEqual(identities, [
      { user_id: 1, provider: 'feishu', subject: 'ou_1' },
      { user_id: 2, provider: 'github', subject: '12345' },
      { user_id: 2, provider: 'passport', subject: 'passport_2' },
    ]);
    const conflict = (await pool.query(
      "SELECT target_user_id, details FROM account_audit_log WHERE action = 'identity_backfill_conflict'"
    )).rows;
    assert.equal(conflict.length, 1);
    assert.equal(conflict[0].target_user_id, 3);
    assert.equal(conflict[0].details.subject, 'ou_1');

    // 通行密钥回填。
    const passkeys = (await pool.query(
      'SELECT user_id, credential_id, credential_public_key, counter, device_type, backed_up, transports FROM user_passkeys'
    )).rows;
    assert.deepEqual(passkeys, [{
      user_id: 1,
      credential_id: 'cred-1',
      credential_public_key: 'pub-1',
      counter: '3',
      device_type: 'singleDevice',
      backed_up: false,
      transports: ['usb'],
    }]);

    // 单一 Team：权威行优先；无权威行时保留最高角色；无成员行时补建。
    const memberships = (await pool.query(
      'SELECT user_id, team_id, role FROM user_teams ORDER BY user_id, team_id'
    )).rows;
    assert.deepEqual(memberships, [
      { user_id: 1, team_id: 10, role: 'member' },
      { user_id: 4, team_id: 20, role: 'admin' },
      { user_id: 5, team_id: 20, role: 'owner' },
      { user_id: 6, team_id: 10, role: 'member' },
    ]);
    const reconciled = (await pool.query('SELECT team_id FROM users WHERE id = 5')).rows[0];
    assert.equal(reconciled.team_id, 20);
    const dedupAudit = (await pool.query(
      "SELECT target_user_id, details FROM account_audit_log WHERE action = 'team_membership_dedup' ORDER BY target_user_id"
    )).rows;
    assert.equal(dedupAudit.length, 2);
    assert.deepEqual(dedupAudit.map(row => row.target_user_id), [4, 5]);
    assert.equal(dedupAudit[0].details.removedTeamId, 10);
    assert.equal(dedupAudit[1].details.removedTeamId, 10);

    // 邀请扩展列。
    const inviteColumns = (await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'auth_invites' AND column_name IN ('provider', 'email', 'role')
      ORDER BY column_name
    `)).rows.map(row => row.column_name);
    assert.deepEqual(inviteColumns, ['email', 'provider', 'role']);

    // 默认配置。
    const settings = (await pool.query(
      "SELECT key, value FROM settings WHERE key IN ('auth_providers','account_onboarding') ORDER BY key"
    )).rows;
    assert.equal(settings.length, 2);
    const onboarding = settings.find(row => row.key === 'account_onboarding').value;
    assert.equal(onboarding.default_initial_balance, 0);
    assert.deepEqual(onboarding.providers, {});
    const providers = settings.find(row => row.key === 'auth_providers').value;
    assert.equal(providers.password.signup, 'invite');
    assert.equal(providers.github.enabled, false);
    assert.equal(providers.claude.enabled, false);
    assert.equal(providers.claude.signup, 'invite');
    assert.equal(providers.discord.enabled, false);
    assert.equal(providers.discord.signup, 'invite');
    assert.equal(providers.discord.require_verified_email, true);
    assert.equal(providers.microsoft.enabled, false);
    assert.equal(providers.microsoft.signup, 'invite');
    assert.equal(providers.microsoft.require_verified_email, false);

    // 幂等：重复执行不新增身份、成员或审计。
    const before = await counts(pool);
    await ensureAccountIdentitySchema(pool);
    await ensureSingleTeamMembership(pool);
    await ensureAccountSettings(pool);
    const after = await counts(pool);
    assert.deepEqual(after, before);
    console.log('PASS account migrations backfill identities, passkeys, single-Team membership and settings idempotently');
  } finally {
    await pool.end();
    cluster.stop();
  }
}

async function counts(pool) {
  const result = await pool.query(`
    SELECT
      (SELECT COUNT(*)::int FROM user_identities) AS identities,
      (SELECT COUNT(*)::int FROM user_passkeys) AS passkeys,
      (SELECT COUNT(*)::int FROM user_teams) AS memberships,
      (SELECT COUNT(*)::int FROM account_audit_log) AS audits,
      (SELECT COUNT(*)::int FROM settings) AS settings
  `);
  return result.rows[0];
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
