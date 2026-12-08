'use strict';

// 邀请是统一准入层：token 只存哈希，校验与消费必须由调用方在开户事务内执行。
const crypto = require('crypto');

function hashInviteToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function inviteMatches(invite, { provider, email } = {}) {
  if (!invite) return false;
  if (invite.provider && String(invite.provider).toLowerCase() !== String(provider || '').toLowerCase()) return false;
  if (invite.email && String(invite.email).trim().toLowerCase() !== String(email || '').trim().toLowerCase()) return false;
  return true;
}

function inviteStatus(row) {
  if (row.revoked) return 'revoked';
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) return 'expired';
  const maxUses = Number(row.max_uses || 1);
  const usedCount = Number(row.used_count || 0);
  if (usedCount >= maxUses) return 'used';
  return 'active';
}

async function validateInvite(token, db) {
  if (!token) return null;
  const result = await db.query(
    `SELECT * FROM auth_invites
      WHERE token_hash = $1
        AND expires_at > CURRENT_TIMESTAMP
        AND COALESCE(used_count, 0) < COALESCE(max_uses, 1)
      FOR UPDATE`,
    [hashInviteToken(token)]
  );
  return result.rows[0] || null;
}

async function consumeInvite(invite, userId, db) {
  if (!invite) return null;
  const result = await db.query(
    `UPDATE auth_invites
        SET used_count = COALESCE(used_count, 0) + 1,
            used = (COALESCE(used_count, 0) + 1) >= COALESCE(max_uses, 1),
            used_by = COALESCE(used_by, $2),
            used_at = CURRENT_TIMESTAMP
      WHERE id = $1
        AND expires_at > CURRENT_TIMESTAMP
        AND COALESCE(used_count, 0) < COALESCE(max_uses, 1)
      RETURNING *`,
    [invite.id, userId]
  );
  return result.rows[0] || null;
}

module.exports = {
  hashInviteToken,
  inviteMatches,
  inviteStatus,
  validateInvite,
  consumeInvite,
};
