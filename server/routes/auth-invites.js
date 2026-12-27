const express = require('express');
const crypto = require('crypto');
const { pool } = require('../models/database');
const { requireAdmin } = require('../middleware/auth');
const config = require('../config-loader');

const router = express.Router();
const { requireTeamEdition, loadPersistedEdition } = require('../utils/instance-edition');
const inviteService = require('../services/account/invite');
router.use('/auth-invites', requireTeamEdition(() => loadPersistedEdition(pool)));

function getPublicOrigin(req) {
  const configured = config.app?.publicOrigin;
  if (configured) {
    const url = new URL(configured);
    return url.origin;
  }
  const forwardedProto = String(req.get('x-forwarded-proto') || '').split(',')[0].trim();
  const protocol = forwardedProto || req.protocol || 'http';
  const host = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
  if (!host) throw new Error('无法安全确定公开 origin');
  return `${protocol}://${host}`;
}
const hashToken = inviteService.hashInviteToken;
const inviteStatus = inviteService.inviteStatus;

async function resolveInviteTargets(teamId) {
  if (!teamId) return { team: null };
  const result = await pool.query('SELECT id, name FROM teams WHERE id = $1', [teamId]);
  if (!result.rows.length) throw new Error('指定的 Team 不存在');
  return { team: result.rows[0] };
}

const INVITE_PROVIDERS = new Set(['password', 'feishu', 'passport', 'github', 'claude', 'google', 'apple', 'x', 'openai', 'linuxdo', 'discord', 'microsoft', 'qq', 'wechat', 'dingtalk']);
const TEAM_ROLES = new Set(['owner', 'admin', 'member', 'viewer']);

function normalizeInviteProvider(value) {
  if (value == null || value === '') return null;
  const provider = String(value).trim().toLowerCase();
  if (!INVITE_PROVIDERS.has(provider)) {
    throw Object.assign(new Error('不支持的邀请登录方式'), { status: 400 });
  }
  return provider;
}

function normalizeInviteEmail(value) {
  if (value == null || value === '') return null;
  const email = String(value).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw Object.assign(new Error('邀请邮箱格式不正确'), { status: 400 });
  }
  return email;
}

function normalizeInviteRole(value) {
  if (value == null || value === '') return null;
  const role = String(value).trim().toLowerCase();
  if (!TEAM_ROLES.has(role)) {
    throw Object.assign(new Error('不支持的 Team 角色'), { status: 400 });
  }
  return role;
}

router.post('/auth-invites', requireAdmin, async (req, res) => {
  try {
    const maxUses = Math.max(1, Math.min(10000, parseInt(req.body?.maxUses || req.body?.max_uses || 1, 10) || 1));
    const days = Math.max(1, Math.min(365, parseInt(req.body?.days || 7, 10) || 7));
    const teamId = req.body?.teamId ? parseInt(req.body.teamId, 10) : null;
    const provider = normalizeInviteProvider(req.body?.provider);
    const email = normalizeInviteEmail(req.body?.email);
    const role = normalizeInviteRole(req.body?.role);
    if (req.body?.groupId) return res.status(400).json({ error: '邀请仅支持设置一个 Team' });
    const { team } = await resolveInviteTargets(Number.isInteger(teamId) ? teamId : null);
    const token = crypto.randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    const inserted = await pool.query(
      `INSERT INTO auth_invites (token_hash, created_by, expires_at, max_uses, used_count, team_id, provider, email, role)
       VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8)
       RETURNING id, created_at, expires_at, max_uses, used_count, team_id, provider, email, role`,
      [hashToken(token), req.authUser.id, expiresAt, maxUses, team?.id || null, provider, email, role]
    );
    const origin = getPublicOrigin(req);
    const row = inserted.rows[0];
    res.json({
      id: row.id,
      token,
      url: `${origin}/?invite=${encodeURIComponent(token)}`,
      expires_at: row.expires_at,
      max_uses: row.max_uses,
      used_count: row.used_count,
      team_id: row.team_id,
      team_name: team?.name || null,
      provider: row.provider,
      email: row.email,
      role: row.role,
      status: 'active',
    });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || '生成邀请链接失败' });
  }
});

router.get('/auth-invites', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT i.id, i.created_by, i.created_at, i.expires_at, i.used, i.used_by, i.used_at,
             i.max_uses, i.used_count, i.team_id, i.provider, i.email, i.role,
             creator.username AS created_by_name,
             used_user.username AS used_by_name,
             t.name AS team_name,
             CASE
               WHEN i.expires_at <= CURRENT_TIMESTAMP THEN 'expired'
               WHEN COALESCE(i.used_count, 0) >= COALESCE(i.max_uses, 1) OR i.used THEN 'used'
               ELSE 'active'
             END AS status
      FROM auth_invites i
      LEFT JOIN users creator ON creator.id = i.created_by
      LEFT JOIN users used_user ON used_user.id = i.used_by
      LEFT JOIN teams t ON t.id = i.team_id
      ORDER BY i.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: '加载邀请链接失败' }); }
});

router.post('/auth-invites/:id/revoke', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `UPDATE auth_invites SET expires_at = CURRENT_TIMESTAMP WHERE id = $1 AND COALESCE(used_count, 0) < COALESCE(max_uses, 1) AND expires_at > CURRENT_TIMESTAMP RETURNING id`,
      [req.params.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: '邀请不存在或已使用' });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: '撤销邀请失败' }); }
});

module.exports = router;
module.exports.validateInvite = (token, client = pool) => inviteService.validateInvite(token, client);
module.exports.consumeInvite = (invite, userId, client = pool) => inviteService.consumeInvite(invite, userId, client);
module.exports.inviteStatus = inviteService.inviteStatus;
module.exports.inviteMatches = inviteService.inviteMatches;
