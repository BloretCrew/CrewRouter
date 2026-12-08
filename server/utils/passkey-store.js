'use strict';

// 通行密钥以 user_passkeys 表为准；users.passkeys 在过渡期同步写入，供旧读路径回退。
// 所有变更锁住用户行，避免计数器写回已删除的凭据。
function fromRow(row) {
  return {
    credentialID: row.credential_id,
    credentialPublicKey: row.credential_public_key,
    counter: Number(row.counter || 0),
    deviceType: row.device_type || undefined,
    backedUp: row.backed_up === true,
    transports: Array.isArray(row.transports) ? row.transports : [],
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

async function withLockedPasskeys(pool, userId, mutate, credentialId = null) {
  const { normalizePasskeys } = require('./PassKey');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '10s'");
    if (credentialId) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('crewrouter-passkey'), hashtext($1))", [credentialId]);
    }
    const found = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId]);
    const user = found.rows[0];
    if (!user) throw Object.assign(new Error('用户不存在'), { status: 404 });
    if (credentialId) {
      const duplicate = await client.query(
        'SELECT id FROM user_passkeys WHERE credential_id = $1 LIMIT 1',
        [credentialId]
      );
      const legacyDuplicate = await client.query(`SELECT id FROM users WHERE EXISTS (
        SELECT 1 FROM jsonb_array_elements(COALESCE(passkeys, '[]'::jsonb)) pk
        WHERE pk->>'credentialID' = $1) LIMIT 1`, [credentialId]);
      if (duplicate.rows.length || legacyDuplicate.rows.length) {
        throw Object.assign(new Error('该通行密钥已注册'), { status: 409 });
      }
    }
    const rows = await client.query(
      `SELECT credential_id, credential_public_key, counter, device_type, backed_up, transports, created_at
       FROM user_passkeys WHERE user_id = $1 ORDER BY id`,
      [userId]
    );
    let passkeys = rows.rows.map(fromRow);
    if (!passkeys.length) passkeys = normalizePasskeys(user.passkeys);
    const result = await mutate(user, passkeys);

    // 旧数组可能有未回填的条目；以当前数组为最终值重建表。
    await client.query('DELETE FROM user_passkeys WHERE user_id = $1', [userId]);
    for (const passkey of passkeys) {
      if (!passkey?.credentialID || !passkey?.credentialPublicKey) continue;
      await client.query(
        `INSERT INTO user_passkeys
           (user_id, credential_id, credential_public_key, counter, device_type, backed_up, transports, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, COALESCE($8::timestamptz, now()))`,
        [
          userId,
          passkey.credentialID,
          passkey.credentialPublicKey,
          Number(passkey.counter || 0),
          passkey.deviceType || null,
          passkey.backedUp === true,
          JSON.stringify(Array.isArray(passkey.transports) ? passkey.transports : []),
          passkey.createdAt || null,
        ]
      );
    }
    await client.query('UPDATE users SET passkeys = $1::jsonb WHERE id = $2', [JSON.stringify(passkeys), userId]);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

async function listPasskeys(db, userId) {
  const result = await db.query(
    `SELECT credential_id, credential_public_key, counter, device_type, backed_up, transports, created_at
     FROM user_passkeys WHERE user_id = $1 ORDER BY id`,
    [userId]
  );
  return result.rows.map(fromRow);
}

async function findUserIdsByCredential(db, credentialId, limit = 2) {
  const result = await db.query(
    `SELECT DISTINCT user_id FROM user_passkeys WHERE credential_id = $1 LIMIT $2`,
    [credentialId, limit]
  );
  return result.rows.map(row => row.user_id);
}

module.exports = { withLockedPasskeys, listPasskeys, findUserIdsByCredential };
