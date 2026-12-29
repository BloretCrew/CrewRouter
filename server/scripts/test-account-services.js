'use strict';

// 账号服务单元/集成测试：真实 PostgreSQL 驱动身份、开户、Team 与配置解析。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { ensureAccountIdentitySchema } = require('../db/migrations/accounts');
const config = require('../services/account/config');
const policy = require('../services/account/signup-policy');
const identity = require('../services/account/identity');
const { provisionAccount } = require('../services/account/provision');
const session = require('../services/account/session');
const password = require('../services/account/password');
const inviteService = require('../services/account/invite');

function fakeRequest() {
  let regenerated = false;
  return {
    get regenerated() { return regenerated; },
    session: {
      regenerate(callback) { regenerated = true; callback(); },
      cookie: {},
      save(callback) { callback(); },
    },
  };
}

async function main() {
  const cluster = createIsolatedPostgres('account-services');
  const pool = new Pool({ ...cluster.connection, max: 6 });
  try {
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE teams (id serial PRIMARY KEY, name text UNIQUE, description text, is_default boolean DEFAULT false, is_personal boolean DEFAULT false);
      CREATE TABLE users (
        id serial PRIMARY KEY,
        username text UNIQUE NOT NULL,
        email text,
        password_hash text,
        avatar text,
        balance numeric(10,4) DEFAULT 0,
        refund_balance numeric(10,4) DEFAULT 0,
        is_admin boolean DEFAULT false,
        email_verified boolean DEFAULT true,
        team_id int REFERENCES teams(id),
        feishu_open_id text,
        passport_username text,
        github_id text,
        passkeys jsonb DEFAULT '[]'::jsonb,
        created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now()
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
        created_by int,
        created_at timestamptz DEFAULT now(),
        expires_at timestamptz NOT NULL,
        used boolean DEFAULT false,
        used_by int,
        used_at timestamptz,
        max_uses int NOT NULL DEFAULT 1,
        used_count int NOT NULL DEFAULT 0,
        team_id int REFERENCES teams(id),
        provider varchar(32),
        email varchar(255),
        role varchar(16)
      );
      CREATE TABLE api_keys (
        id serial PRIMARY KEY,
        user_id int REFERENCES users(id) ON DELETE CASCADE,
        key_value text,
        key_encrypted text,
        key_hash text UNIQUE NOT NULL,
        key_prefix text,
        name text,
        custom_model_name text,
        quota_warning_enabled boolean DEFAULT false,
        crewrouter_commands boolean DEFAULT false,
        permissions jsonb DEFAULT '[]'::jsonb
      );
      CREATE TABLE inject_prompts (
        id serial PRIMARY KEY,
        user_id int REFERENCES users(id) ON DELETE CASCADE,
        name text,
        content text,
        enabled boolean DEFAULT false,
        sort_order int DEFAULT 0
      );
      INSERT INTO teams (id, name, is_default) VALUES (10, 'Default', true), (20, 'Second', false);
      SELECT setval('teams_id_seq', 100);
    `);
    await ensureAccountIdentitySchema(pool);

    // ---- 配置解析 ----
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('account_onboarding', $1::jsonb)`,
      [JSON.stringify({
        default_initial_balance: 5,
        providers: { feishu: { initial_balance: 12.25 }, github: { initial_balance: 0 } },
      })]
    );
    const onboarding = await config.getAccountOnboarding(pool);
    assert.equal(config.resolveInitialBalance(onboarding, 'feishu'), 12.25);
    assert.equal(config.resolveInitialBalance(onboarding, 'password'), 5);
    assert.equal(config.resolveInitialBalance(onboarding, 'unknown'), 5);
    assert.equal(config.resolveInitialBalance(null, 'feishu'), 0);
    assert.equal(config.normalizeBalance(-1, 0), 0);
    assert.equal(config.normalizeBalance('1000001', 0), 0);

    // ---- 注册策略 ----
    const defaults = await config.getAuthProviders(pool);
    const githubPolicy = policy.resolveSignupPolicy(defaults, 'github');
    assert.equal(githubPolicy.enabled, false);
    assert.equal(githubPolicy.effectiveSignup, 'closed');
    const openGithub = policy.resolveSignupPolicy({
      github: { enabled: true, signup: 'auto', allowed_organizations: ['Acme'] },
    }, 'github');
    assert.equal(openGithub.effectiveSignup, 'auto');
    assert.deepEqual(openGithub.allowedOrganizations, ['acme']);
    assert.deepEqual(
      policy.evaluateGithubAccess(openGithub, { organizations: ['acme'] }),
      { allowedNewAccount: true, reason: 'allowed' }
    );
    assert.equal(
      policy.evaluateGithubAccess(openGithub, { organizations: ['other'] }).reason,
      'organization_not_allowed'
    );
    const inviteGithub = policy.resolveSignupPolicy({
      github: { enabled: true, signup: 'invite', allowed_organizations: [] },
    }, 'github');
    assert.equal(
      policy.evaluateGithubAccess(inviteGithub, { organizations: [] }).reason,
      'invite_required'
    );
    assert.equal(
      policy.evaluateGithubAccess(inviteGithub, { hasInvite: true }).allowedNewAccount,
      true
    );
    assert.equal(policy.providerAvailable('github', { edition: 'personal' }), false);
    assert.equal(policy.providerAvailable('github', { edition: 'team' }), true);
    const claudePolicy = policy.resolveSignupPolicy(defaults, 'claude');
    assert.equal(claudePolicy.enabled, false);
    assert.equal(claudePolicy.effectiveSignup, 'invite');
    assert.equal(claudePolicy.requireVerifiedEmail, true);
    assert.deepEqual(
      policy.evaluateClaudeAccess(policy.resolveSignupPolicy({ claude: { enabled: true, signup: 'auto' } }, 'claude')),
      { allowedNewAccount: true, reason: 'allowed' }
    );
    assert.equal(
      policy.evaluateClaudeAccess(policy.resolveSignupPolicy({ claude: { enabled: true, signup: 'invite' } }, 'claude')).reason,
      'invite_required'
    );
    assert.equal(
      policy.evaluateClaudeAccess(
        policy.resolveSignupPolicy({ claude: { enabled: true, signup: 'invite' } }, 'claude'),
        { hasInvite: true }
      ).allowedNewAccount,
      true
    );
    assert.equal(policy.providerAvailable('claude', { edition: 'personal' }), false);
    assert.equal(policy.providerAvailable('claude', { edition: 'team' }), true);
    assert.equal(policy.providerAvailable('claude', { edition: 'team', runtime: 'desktop-local' }), false);
    assert.equal(policy.providerAvailable('linuxdo', { edition: 'personal' }), false);
    assert.equal(policy.providerAvailable('linuxdo', { edition: 'team' }), true);
    for (const provider of ['discord', 'microsoft']) {
      assert.equal(policy.providerAvailable(provider, { edition: 'personal' }), false, `${provider} Personal unavailable`);
      assert.equal(policy.providerAvailable(provider, { edition: 'team' }), true, `${provider} Team available`);
      assert.equal(policy.providerAvailable(provider, { edition: 'team', runtime: 'desktop-local' }), false, `${provider} Desktop unavailable`);
    }
    assert.equal(policy.providerAvailable('password', { edition: 'personal' }), false);
    assert.equal(policy.providerAvailable('passkey', { edition: 'personal' }), true);
    assert.equal(policy.providerAvailable('passkey', { edition: 'team' }), true);
    assert.equal(policy.providerAvailable('passkey', { edition: 'personal', runtime: 'desktop-local' }), false);
    assert.equal(policy.providerAvailable('passport', { edition: 'personal' }), true);

    // ---- 开户：默认 Team、余额、身份、提示词与默认 Key ----
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      try {
        const created = await provisionAccount(client, {
          provider: 'feishu',
          username: 'alice',
          email: 'alice@example.com',
          identity: {
            provider: 'feishu',
            subject: 'ou_alice',
            tenant: 'tenant-a',
            providerEmail: 'alice@example.com',
          },
        });
        assert.equal(created.initialBalance, 12.25);
        assert.equal(created.teamId, 10);
        assert.equal(created.role, 'member');
        assert.equal(Number(created.user.balance), 12.25);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }

      await client.query('BEGIN');
      try {
        const created = await provisionAccount(client, {
          provider: 'password',
          username: 'bob',
          email: 'bob@example.com',
          invite: { team_id: 20, role: 'admin' },
          seedPrompt: false,
          createApiKey: false,
        });
        assert.equal(created.initialBalance, 5);
        assert.equal(created.teamId, 20);
        assert.equal(created.role, 'admin');
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    } finally {
      client.release();
    }

    const alice = (await pool.query("SELECT * FROM users WHERE username = 'alice'")).rows[0];
    assert.equal(Number(alice.balance), 12.25);
    assert.equal(alice.team_id, 10);
    assert.equal(alice.feishu_open_id, 'ou_alice');
    const aliceIdentity = (await pool.query(
      'SELECT * FROM user_identities WHERE user_id = $1', [alice.id]
    )).rows;
    assert.equal(aliceIdentity.length, 1);
    assert.equal(aliceIdentity[0].subject, 'ou_alice');
    assert.equal(aliceIdentity[0].tenant, 'tenant-a');
    const aliceMembership = (await pool.query(
      'SELECT team_id, role FROM user_teams WHERE user_id = $1', [alice.id]
    )).rows;
    assert.deepEqual(aliceMembership, [{ team_id: 10, role: 'member' }]);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM inject_prompts WHERE user_id = $1', [alice.id])).rows[0].n, 1);
    const aliceKey = (await pool.query('SELECT key_hash, key_value FROM api_keys WHERE user_id = $1', [alice.id])).rows[0];
    assert.equal(aliceKey.key_value, null);
    assert.equal(aliceKey.key_hash.length, 64);

    // ---- 邀请指定 Team 与角色，密码 provider 使用默认余额 ----
    const bob = (await pool.query("SELECT * FROM users WHERE username = 'bob'")).rows[0];
    assert.equal(bob.team_id, 20);
    assert.deepEqual(
      (await pool.query('SELECT team_id, role FROM user_teams WHERE user_id = $1', [bob.id])).rows,
      [{ team_id: 20, role: 'admin' }]
    );
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM inject_prompts WHERE user_id = $1', [bob.id])).rows[0].n, 0);
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM api_keys WHERE user_id = $1', [bob.id])).rows[0].n, 0);

    // ---- 邀请：provider/邮箱约束、原子消费与用尽 ----
    const inviteToken = crypto.randomBytes(24).toString('base64url');
    await pool.query(
      `INSERT INTO auth_invites (token_hash, expires_at, max_uses, used_count, team_id, provider, email, role)
       VALUES ($1, now() + interval '1 hour', 2, 0, 20, 'password', 'carol@example.com', 'viewer')`,
      [inviteService.hashInviteToken(inviteToken)]
    );
    const inviteClient = await pool.connect();
    let carolId = null;
    try {
      await inviteClient.query('BEGIN');
      const invite = await inviteService.validateInvite(inviteToken, inviteClient);
      assert.ok(invite, 'valid invite must be loaded');
      assert.equal(inviteService.inviteMatches(invite, { provider: 'password', email: 'carol@example.com' }), true);
      assert.equal(inviteService.inviteMatches(invite, { provider: 'feishu', email: 'carol@example.com' }), false);
      assert.equal(inviteService.inviteMatches(invite, { provider: 'password', email: 'other@example.com' }), false);
      const carol = await provisionAccount(inviteClient, {
        provider: 'password',
        username: 'carol',
        email: 'carol@example.com',
        passwordHash: await password.hashPassword('carol-password'),
        invite,
        role: invite.role,
        seedPrompt: false,
        createApiKey: false,
      });
      assert.equal(carol.teamId, 20);
      assert.equal(carol.role, 'viewer');
      carolId = carol.user.id;
      assert.ok(await inviteService.consumeInvite(invite, carol.user.id, inviteClient));
      await inviteClient.query('COMMIT');
    } catch (error) {
      await inviteClient.query('ROLLBACK');
      throw error;
    } finally {
      inviteClient.release();
    }
    assert.equal(
      (await pool.query('SELECT used_count FROM auth_invites WHERE token_hash = $1', [inviteService.hashInviteToken(inviteToken)])).rows[0].used_count,
      1
    );
    assert.equal(
      (await pool.query(
        'SELECT team_id, role FROM user_teams WHERE user_id = (SELECT id FROM users WHERE username = $1)',
        ['carol']
      )).rows[0].team_id,
      20
    );
    const reloaded = await inviteService.validateInvite(inviteToken, pool);
    assert.ok(await inviteService.consumeInvite(reloaded, carolId, pool));
    assert.equal(await inviteService.validateInvite(inviteToken, pool), null, 'exhausted invite must not validate');

    const expiredToken = crypto.randomBytes(24).toString('base64url');
    await pool.query(
      `INSERT INTO auth_invites (token_hash, expires_at, max_uses, used_count, team_id, provider, email, role)
       VALUES ($1, now() - interval '1 minute', 1, 0, 20, 'password', 'dave@example.com', 'member')`,
      [inviteService.hashInviteToken(expiredToken)]
    );
    assert.equal(await inviteService.validateInvite(expiredToken, pool), null, 'expired invite must not validate');
    assert.equal(await inviteService.validateInvite('not-a-real-token', pool), null);
    await assert.rejects(
      identity.upsertIdentity(pool, { userId: bob.id, provider: 'feishu', subject: 'ou_alice' }),
      error => error.status === 409 && error.code === 'identity_conflict'
    );
    await assert.rejects(
      identity.upsertIdentity(pool, { userId: alice.id, provider: 'feishu', subject: 'ou_other' }),
      error => error.status === 409 && error.code === 'provider_already_bound'
    );
    const updated = await identity.upsertIdentity(pool, {
      userId: alice.id,
      provider: 'feishu',
      subject: 'ou_alice',
      providerEmail: 'new@example.com',
      metadata: { login: 'alice-login' },
    }, { touchLogin: true });
    assert.equal(updated.provider_email, 'new@example.com');
    assert.equal(updated.metadata.login, 'alice-login');
    assert.ok(updated.last_login_at);

    // ---- 会话结构与公用设备 Cookie ----
    const req = fakeRequest();
    const issued = await session.issueSession(req, {
      id: 1, username: 'alice', email: 'alice@example.com', avatar: null,
      is_admin: false, balance: '12.2500', refund_balance: null,
    }, { publicDevice: true, extras: { needsPasswordSetup: false } });
    assert.equal(req.regenerated, true);
    assert.equal(req.session.publicDevice, true);
    assert.equal(req.session.cookie.maxAge, null);
    assert.equal(req.session.cookie.expires, null);
    assert.ok(req.session.device && Number.isFinite(req.session.device.loginAt), 'login session records device metadata');
    assert.deepEqual(issued, {
      id: 1, username: 'alice', email: 'alice@example.com', avatar: null,
      isAdmin: false, balance: 12.25, refund_balance: 0, needsPasswordSetup: false,
    });

    const persistentReq = fakeRequest();
    await session.issueSession(persistentReq, {
      id: 2, username: 'bob', is_admin: true, balance: 0,
    });
    assert.equal(persistentReq.session.publicDevice, false);
    assert.equal(persistentReq.session.cookie.maxAge, session.DEFAULT_SESSION_MAX_AGE_MS);

    // ---- 密码哈希 ----
    const hash = await password.hashPassword('correct horse battery staple');
    assert.equal(password.algorithmOf(hash), 'bcrypt');
    assert.equal(password.needsRehash(hash), false);
    assert.equal(await password.verifyPassword('correct horse battery staple', hash), true);
    assert.equal(await password.verifyPassword('wrong', hash), false);
    const legacy = require('bcryptjs').hashSync('legacy', 10);
    assert.equal(password.needsRehash(legacy), true);
    assert.equal(await password.verifyPassword('legacy', legacy), true);

    console.log('PASS account services: config, signup policy, identity, provisioning, session and password');
  } finally {
    await pool.end();
    cluster.stop();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
