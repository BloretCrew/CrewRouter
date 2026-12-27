'use strict';

// 统一账号系统的结构迁移：身份表、通行密钥表、账号配置与审计。
// 所有函数幂等，可在每次启动时安全执行。
const { pool } = require('../../models/database');
const Logger = require('../../logger');

const PROVIDER_SOURCES = [
  {
    provider: 'feishu',
    select: `SELECT id AS user_id, feishu_open_id AS subject FROM users
             WHERE feishu_open_id IS NOT NULL AND feishu_open_id <> ''`,
  },
  {
    provider: 'passport',
    select: `SELECT id AS user_id, passport_username AS subject FROM users
             WHERE passport_username IS NOT NULL AND passport_username <> ''`,
  },
  {
    provider: 'github',
    select: `SELECT id AS user_id, github_id AS subject FROM users
             WHERE github_id IS NOT NULL AND github_id <> ''`,
  },
];

async function tableExists(db, name) {
  const result = await db.query('SELECT to_regclass($1) AS name', [`public.${name}`]);
  return Boolean(result.rows[0]?.name);
}

async function ensureAccountAuditLog(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS account_audit_log (
      id BIGSERIAL PRIMARY KEY,
      actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      target_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      action VARCHAR(64) NOT NULL,
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      ip VARCHAR(64),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_account_audit_target
    ON account_audit_log (target_user_id, created_at DESC)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_account_audit_action
    ON account_audit_log (action, created_at DESC)`);
}

async function recordIdentityConflict(db, userId, details) {
  await db.query(
    `INSERT INTO account_audit_log (target_user_id, action, details)
     SELECT $1, 'identity_backfill_conflict', $2::jsonb
     WHERE NOT EXISTS (
       SELECT 1 FROM account_audit_log
       WHERE action = 'identity_backfill_conflict'
         AND target_user_id = $1
         AND details = $2::jsonb
     )`,
    [userId, JSON.stringify(details)]
  );
}

async function backfillIdentities(db) {
  let inserted = 0;
  let skipped = 0;
  for (const source of PROVIDER_SOURCES) {
    const rows = await db.query(source.select);
    for (const row of rows.rows) {
      const subject = String(row.subject);
      const byUser = await db.query(
        'SELECT subject FROM user_identities WHERE user_id = $1 AND provider = $2',
        [row.user_id, source.provider]
      );
      if (byUser.rows.length) {
        if (byUser.rows[0].subject !== subject) {
          skipped += 1;
          await recordIdentityConflict(db, row.user_id, {
            provider: source.provider,
            keptSubject: byUser.rows[0].subject,
            droppedSubject: subject,
          });
        }
        continue;
      }
      const bySubject = await db.query(
        'SELECT user_id FROM user_identities WHERE provider = $1 AND subject = $2',
        [source.provider, subject]
      );
      if (bySubject.rows.length) {
        skipped += 1;
        await recordIdentityConflict(db, row.user_id, {
          provider: source.provider,
          subject,
          existingUserId: bySubject.rows[0].user_id,
        });
        continue;
      }
      await db.query(
        `INSERT INTO user_identities (user_id, provider, subject)
         VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [row.user_id, source.provider, subject]
      );
      inserted += 1;
    }
  }
  return { inserted, skipped };
}

async function backfillPasskeys(db) {
  const result = await db.query(`
    INSERT INTO user_passkeys
      (user_id, credential_id, credential_public_key, counter, device_type, backed_up, transports, created_at)
    SELECT
      u.id,
      pk->>'credentialID',
      pk->>'credentialPublicKey',
      COALESCE((pk->>'counter')::bigint, 0),
      NULLIF(pk->>'deviceType', ''),
      COALESCE((pk->>'backedUp')::boolean, FALSE),
      COALESCE(pk->'transports', '[]'::jsonb),
      now()
    FROM users u
    CROSS JOIN LATERAL jsonb_array_elements(COALESCE(u.passkeys, '[]'::jsonb)) pk
    WHERE pk->>'credentialID' IS NOT NULL
      AND pk->>'credentialPublicKey' IS NOT NULL
    ON CONFLICT (credential_id) DO NOTHING
  `);
  return result.rowCount;
}

// ========== 自动迁移：身份、通行密钥、账号审计与软删除字段 ==========
async function ensureAccountIdentitySchema(db = pool) {
  try {
    if (!(await tableExists(db, 'users'))) return;

    await db.query(`
      CREATE TABLE IF NOT EXISTS user_identities (
        id              BIGSERIAL PRIMARY KEY,
        user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider        VARCHAR(32) NOT NULL,
        subject         VARCHAR(255) NOT NULL,
        tenant          VARCHAR(255),
        app_id          VARCHAR(255),
        provider_email  VARCHAR(255),
        display_name    VARCHAR(255),
        avatar          VARCHAR(500),
        metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_login_at   TIMESTAMPTZ,
        UNIQUE (provider, subject),
        UNIQUE (user_id, provider)
      )
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_user_identities_user ON user_identities (user_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_user_identities_provider ON user_identities (provider, subject)`);

    await db.query(`
      CREATE TABLE IF NOT EXISTS user_passkeys (
        id                    BIGSERIAL PRIMARY KEY,
        user_id               INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        credential_id         TEXT NOT NULL UNIQUE,
        credential_public_key TEXT NOT NULL,
        counter               BIGINT NOT NULL DEFAULT 0,
        device_type           VARCHAR(32),
        backed_up             BOOLEAN NOT NULL DEFAULT FALSE,
        transports            JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_used_at          TIMESTAMPTZ
      )
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_user_passkeys_user ON user_passkeys (user_id)`);

    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_by INTEGER REFERENCES users(id) ON DELETE SET NULL`);
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS deletion_reason TEXT`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_users_deleted_at ON users (deleted_at) WHERE deleted_at IS NOT NULL`);

    await ensureAccountAuditLog(db);

    await db.query(`ALTER TABLE auth_invites ADD COLUMN IF NOT EXISTS provider VARCHAR(32)`);
    await db.query(`ALTER TABLE auth_invites ADD COLUMN IF NOT EXISTS email VARCHAR(255)`);
    await db.query(`ALTER TABLE auth_invites ADD COLUMN IF NOT EXISTS role VARCHAR(16)`);

    const identities = await backfillIdentities(db);
    const passkeys = await backfillPasskeys(db);
    Logger.info(`[迁移] 账号身份表已就绪；回填身份 ${identities.inserted} 条，跳过冲突 ${identities.skipped} 条，回填通行密钥 ${passkeys} 条`);
  } catch (err) {
    Logger.error(`[迁移] 账号身份表迁移失败: ${err.message}`);
    throw err;
  }
}

const ROLE_RANK_SQL = `CASE role
  WHEN 'owner' THEN 4 WHEN 'admin' THEN 3 WHEN 'member' THEN 2 WHEN 'viewer' THEN 1 ELSE 0 END`;

// ========== 自动迁移：单一 Team 归属 ==========
// users.team_id 是唯一权威；user_teams 每个用户最多一行。
async function ensureSingleTeamMembership(db = pool) {
  try {
    if (!(await tableExists(db, 'users')) || !(await tableExists(db, 'user_teams'))) return;

    await db.query(`ALTER TABLE user_teams ADD COLUMN IF NOT EXISTS role VARCHAR(16) NOT NULL DEFAULT 'member'`);
    await db.query(`UPDATE user_teams SET role = 'member' WHERE role IS NULL`);
    await ensureAccountAuditLog(db);

    // 去重：优先保留与 users.team_id 一致的行，其次角色最高；删除行写入审计。
    const duplicates = await db.query(`
      SELECT ut.user_id, u.team_id AS authoritative_team, ut.team_id, ut.role, ut.id
      FROM user_teams ut
      JOIN users u ON u.id = ut.user_id
      WHERE ut.user_id IN (
        SELECT user_id FROM user_teams GROUP BY user_id HAVING COUNT(*) > 1
      )
      ORDER BY ut.user_id,
        CASE WHEN ut.team_id = u.team_id THEN 0 ELSE 1 END,
        ${ROLE_RANK_SQL} DESC,
        ut.created_at ASC NULLS LAST,
        ut.id ASC
    `);

    const keepByUser = new Map();
    const drop = [];
    for (const row of duplicates.rows) {
      if (!keepByUser.has(row.user_id)) {
        keepByUser.set(row.user_id, row);
      } else {
        drop.push({ row, kept: keepByUser.get(row.user_id) });
      }
    }

    for (const { row, kept } of drop) {
      await db.query('DELETE FROM user_teams WHERE id = $1', [row.id]);
      await db.query(
        `INSERT INTO account_audit_log (target_user_id, action, details)
         VALUES ($1, 'team_membership_dedup', $2::jsonb)`,
        [row.user_id, JSON.stringify({
          keptTeamId: kept.team_id,
          removedTeamId: row.team_id,
          removedRole: row.role,
        })]
      );
    }

    if (drop.length) {
      Logger.warn(`[迁移] 已合并 ${drop.length} 条重复 Team 成员记录`);
    }

    // 权威 Team 已有成员行：更新 users.team_id 指向被保留的行。
    const keptRows = Array.from(keepByUser.values());
    for (const row of keptRows) {
      if (row.authoritative_team !== row.team_id) {
        await db.query('UPDATE users SET team_id = $1 WHERE id = $2', [row.team_id, row.user_id]);
        await db.query(
          `INSERT INTO account_audit_log (target_user_id, action, details)
           VALUES ($1, 'team_membership_reconciled', $2::jsonb)`,
          [row.user_id, JSON.stringify({
            previousTeamId: row.authoritative_team,
            teamId: row.team_id,
          })]
        );
      }
    }

    // 有 users.team_id 但没有成员行：补一行。
    await db.query(`
      INSERT INTO user_teams (user_id, team_id, role)
      SELECT u.id, u.team_id, 'member'
      FROM users u
      WHERE u.team_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM user_teams ut WHERE ut.user_id = u.id)
      ON CONFLICT (user_id, team_id) DO NOTHING
    `);

    await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS user_teams_user_unique ON user_teams (user_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_user_teams_role ON user_teams (team_id, role)`);
  } catch (err) {
    Logger.error(`[迁移] 单一 Team 成员迁移失败: ${err.message}`);
    throw err;
  }
}

const DEFAULT_AUTH_PROVIDERS = {
  password: { enabled: true, signup: 'invite' },
  feishu: {
    enabled: true,
    signup: 'auto',
    allowed_tenants: [],
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  passport: {
    enabled: true,
    signup: 'invite',
    email_collision: 'require_proof',
    force_password_setup: false,
  },
  github: {
    enabled: false,
    signup: 'auto',
    allowed_organizations: [],
    require_verified_email: true,
    email_collision: 'require_proof',
    force_password_setup: true,
    base_url: 'https://github.com',
    api_base_url: 'https://api.github.com',
  },
  claude: {
    enabled: false,
    signup: 'invite',
    require_verified_email: true,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  google: {
    enabled: false,
    signup: 'invite',
    require_verified_email: true,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  apple: {
    enabled: false,
    signup: 'invite',
    require_verified_email: true,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  x: {
    enabled: false,
    signup: 'invite',
    require_verified_email: false,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  openai: {
    enabled: false,
    signup: 'invite',
    require_verified_email: true,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  linuxdo: {
    enabled: false,
    signup: 'invite',
    require_verified_email: false,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  discord: {
    enabled: false,
    signup: 'invite',
    require_verified_email: true,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  microsoft: {
    enabled: false,
    signup: 'invite',
    require_verified_email: false,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  qq: {
    enabled: false,
    signup: 'invite',
    require_verified_email: false,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  wechat: {
    enabled: false,
    signup: 'invite',
    require_verified_email: false,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
  dingtalk: {
    enabled: false,
    signup: 'invite',
    require_verified_email: false,
    email_collision: 'require_proof',
    force_password_setup: true,
  },
};

const DEFAULT_ACCOUNT_ONBOARDING = {
  default_initial_balance: 0,
  // 只保存显式覆盖；缺失的 provider 回退到 default_initial_balance。
  providers: {},
};

// ========== 自动迁移：账号登录方式与初始余额配置 ==========
async function ensureAccountSettings(db = pool) {
  try {
    if (!(await tableExists(db, 'settings'))) return;

    await db.query(
      `INSERT INTO settings (key, value) VALUES ('auth_providers', $1::jsonb)
       ON CONFLICT (key) DO NOTHING`,
      [JSON.stringify(DEFAULT_AUTH_PROVIDERS)]
    );
    await db.query(
      `INSERT INTO settings (key, value) VALUES ('account_onboarding', $1::jsonb)
       ON CONFLICT (key) DO NOTHING`,
      [JSON.stringify(DEFAULT_ACCOUNT_ONBOARDING)]
    );
    Logger.info('[迁移] 账号登录方式与初始余额配置已就绪');
  } catch (err) {
    Logger.error(`[迁移] 账号配置迁移失败: ${err.message}`);
    throw err;
  }
}

module.exports = {
  ensureAccountIdentitySchema,
  ensureSingleTeamMembership,
  ensureAccountSettings,
};
