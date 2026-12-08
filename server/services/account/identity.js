'use strict';

// 外部身份的唯一来源。一个账号每种 provider 只能绑定一个 subject；
// 同一 provider+subject 不能绑定到两个账号。

const LEGACY_COLUMNS = {
  feishu: 'feishu_open_id',
  passport: 'passport_username',
  github: 'github_id',
};

function conflictError(message, code) {
  const error = new Error(message);
  error.status = 409;
  error.code = code;
  return error;
}

async function findBySubject(db, provider, subject) {
  const result = await db.query(
    'SELECT * FROM user_identities WHERE provider = $1 AND subject = $2',
    [provider, String(subject)]
  );
  return result.rows[0] || null;
}

async function findByUser(db, userId, provider) {
  const result = await db.query(
    'SELECT * FROM user_identities WHERE user_id = $1 AND provider = $2',
    [userId, provider]
  );
  return result.rows[0] || null;
}

async function listByUser(db, userId) {
  const result = await db.query(
    'SELECT * FROM user_identities WHERE user_id = $1 ORDER BY provider',
    [userId]
  );
  return result.rows;
}

function identityValues(identity) {
  return [
    identity.userId,
    identity.provider,
    String(identity.subject),
    identity.tenant ?? null,
    identity.appId ?? null,
    identity.providerEmail ?? null,
    identity.displayName ?? null,
    identity.avatar ?? null,
    JSON.stringify(identity.metadata || {}),
  ];
}

const SELECT_BY_BOTH = 'SELECT * FROM user_identities WHERE provider = $1 AND subject = $2';

async function updateIdentity(db, id, identity, touchLogin) {
  const result = await db.query(
    `UPDATE user_identities SET
       tenant = COALESCE($2, tenant),
       app_id = COALESCE($3, app_id),
       provider_email = COALESCE($4, provider_email),
       display_name = COALESCE($5, display_name),
       avatar = COALESCE($6, avatar),
       metadata = metadata || $7::jsonb,
       last_login_at = CASE WHEN $8 THEN now() ELSE last_login_at END
     WHERE id = $1
     RETURNING *`,
    [
      id,
      identity.tenant ?? null,
      identity.appId ?? null,
      identity.providerEmail ?? null,
      identity.displayName ?? null,
      identity.avatar ?? null,
      JSON.stringify(identity.metadata || {}),
      touchLogin === true,
    ]
  );
  return result.rows[0];
}

// 绑定/更新身份；冲突时抛出 409，不静默覆盖其他账号的绑定。
async function upsertIdentity(db, identity, { touchLogin = false } = {}) {
  const provider = identity.provider;
  const subject = String(identity.subject);
  const existingBySubject = await findBySubject(db, provider, subject);

  if (existingBySubject) {
    if (Number(existingBySubject.user_id) !== Number(identity.userId)) {
      throw conflictError('该外部身份已绑定其他账号', 'identity_conflict');
    }
    const updated = await updateIdentity(db, existingBySubject.id, identity, touchLogin);
    await syncLegacyColumns(db, identity.userId, provider, subject);
    return updated;
  }

  const existingByUser = await findByUser(db, identity.userId, provider);
  if (existingByUser) {
    throw conflictError('该账号已绑定同类型的其他外部身份', 'provider_already_bound');
  }

  try {
    const result = await db.query(
      `INSERT INTO user_identities
         (user_id, provider, subject, tenant, app_id, provider_email, display_name, avatar, metadata, last_login_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, CASE WHEN $10 THEN now() ELSE NULL END)
       RETURNING *`,
      [...identityValues(identity), touchLogin === true]
    );
    await syncLegacyColumns(db, identity.userId, provider, subject);
    return result.rows[0];
  } catch (error) {
    if (error?.code !== '23505') throw error;
    const raced = await db.query(SELECT_BY_BOTH, [provider, subject]);
    if (raced.rows.length && Number(raced.rows[0].user_id) === Number(identity.userId)) {
      return updateIdentity(db, raced.rows[0].id, identity, touchLogin);
    }
    throw conflictError('该外部身份已绑定其他账号', 'identity_conflict');
  }
}

// 兼容期双写旧 users.* 身份列，读路径仍可回退。
async function syncLegacyColumns(db, userId, provider, subject) {
  const column = LEGACY_COLUMNS[provider];
  if (!column) return;
  await db.query(`UPDATE users SET ${column} = $1 WHERE id = $2`, [String(subject), userId]);
}

module.exports = {
  LEGACY_COLUMNS,
  findBySubject,
  findByUser,
  listByUser,
  upsertIdentity,
  syncLegacyColumns,
};
