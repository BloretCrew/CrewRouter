'use strict';

// 统一开户：余额、身份、唯一 Team、提示词和默认 API Key 必须在调用方事务内完成。
const crypto = require('crypto');
const { getAccountOnboarding, normalizeBalance, resolveInitialBalance } = require('./config');
const { upsertIdentity } = require('./identity');

async function createDefaultApiKey(client, userId) {
  const rawKey = `sk-${crypto.randomBytes(24).toString('hex')}`;
  const { encryptApiKeySecret } = require('../../utils/api-key-secret');
  await client.query(
    `INSERT INTO api_keys
       (user_id, key_hash, key_prefix, name, custom_model_name, quota_warning_enabled, crewrouter_commands, permissions, key_encrypted)
     VALUES ($1, $2, $3, 'CrewRouter', 'claude-fable-5', FALSE, FALSE, $4::jsonb, $5)`,
    [
      userId,
      require('../../utils/key-hash').sha256Hex(rawKey),
      rawKey.substring(0, 12),
      JSON.stringify(require('../../utils/api-key-permissions').defaultPermissions()),
      encryptApiKeySecret(rawKey),
    ]
  );
  return rawKey;
}

async function assignTeam(client, { userId, username, teamId = null, role = 'member' }) {
  let target = teamId;
  if (target == null) {
    const defaultTeam = await client.query(
      'SELECT id FROM teams WHERE is_default = TRUE ORDER BY id LIMIT 1 FOR SHARE'
    );
    target = defaultTeam.rows[0]?.id ?? null;
  }
  if (target == null) {
    const personal = await client.query(
      `INSERT INTO teams (name, description, is_personal)
       VALUES ($1, $2, TRUE) RETURNING id`,
      [`${username} 的个人账户`, '个人账户，系统自动创建']
    );
    target = personal.rows[0].id;
  }
  await client.query('DELETE FROM user_teams WHERE user_id = $1', [userId]);
  await client.query(
    'INSERT INTO user_teams (user_id, team_id, role) VALUES ($1, $2, $3)',
    [userId, target, role]
  );
  await client.query('UPDATE users SET team_id = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [target, userId]);
  return target;
}

/**
 * 在调用方事务中创建账号。返回 { user, initialBalance, teamId, role }。
 * 任一步骤抛出异常时由调用方回滚，避免出现「账号已建、余额或身份未写」。
 */
async function provisionAccount(client, options) {
  const {
    provider,
    username,
    email = null,
    passwordHash = null,
    isAdmin = false,
    avatar = null,
    emailVerified = true,
    identity = null,
    invite = null,
    teamId = null,
    role = null,
    seedPrompt = true,
    createApiKey = true,
  } = options;

  const onboarding = options.onboarding || await getAccountOnboarding(client);
  const initialBalance = options.balance !== undefined
    ? normalizeBalance(options.balance, 0)
    : resolveInitialBalance(onboarding, provider);

  const inserted = await client.query(
    `INSERT INTO users (username, email, password_hash, is_admin, email_verified, balance, avatar)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [username, email, passwordHash, isAdmin === true, emailVerified === true, initialBalance, avatar]
  );
  const user = inserted.rows[0];

  if (identity) {
    await upsertIdentity(client, { ...identity, userId: user.id, provider: identity.provider || provider });
  }

  const assignedRole = role || invite?.role || 'member';
  const assignedTeamId = await assignTeam(client, {
    userId: user.id,
    username,
    teamId: invite?.team_id ?? teamId,
    role: assignedRole,
  });

  if (seedPrompt) {
    await client.query('SAVEPOINT sp_default_prompt');
    try {
      const { seedDefaultPrompt } = require('../../utils/inject-prompt');
      await seedDefaultPrompt(user.id, client);
      await client.query('RELEASE SAVEPOINT sp_default_prompt');
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT sp_default_prompt');
      await client.query('RELEASE SAVEPOINT sp_default_prompt');
      require('../../logger').warn('[开户] 默认注入提示词播种跳过:', error.message);
    }
  }

  if (createApiKey) {
    await client.query('SAVEPOINT sp_default_key');
    try {
      await createDefaultApiKey(client, user.id);
      await client.query('RELEASE SAVEPOINT sp_default_key');
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT sp_default_key');
      await client.query('RELEASE SAVEPOINT sp_default_key');
      require('../../logger').warn('[开户] 创建默认 API Key 跳过:', error.message);
    }
  }

  return { user, initialBalance, teamId: assignedTeamId, role: assignedRole };
}

module.exports = { provisionAccount, assignTeam, createDefaultApiKey };
