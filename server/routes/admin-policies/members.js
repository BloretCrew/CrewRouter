'use strict';
const express = require('express');
const router = express.Router();
const { pool, Logger, requireAuth, requireAdmin, requireTeamAdminEdition, logAction, ACTIONS, normalizePolicyInput, normalizePolicySettingsInput, PolicyValidationError, compilePolicy, matchPolicy, getPolicySnapshot, invalidatePolicyCache, resolveSettings, applicablePolicies, activeExemptions, normalizeSettings, DEFAULT_SETTINGS, listTemplates, getTemplate, listVersions, getVersion, diffSnapshots, rollbackToVersion, saveVersion, detectConflicts, simulatePolicy, simulatePolicyById, createApproval, listApprovals, decideApproval, channels, metrics, subscribe, invalidateAlertConfigCache, suspensionState, suspendUser, resumeUser, invalidateSuspensionCache, recordHit, sourceLabel, requirePolicyAccess, requireGlobalPolicyAdmin, policyScopePredicate, policyTeamId, canWritePolicy, canReadPolicy, ensureScopeAllowed, canAccessSubject, actor, audit, parsePagination, handleError, ensureScope, teamPolicyLimit, countTeamPolicies, policyMessage, upsertSettings, invalidateUserKeyCache, notifyMemberAsync } = require('./shared');

router.get('/policy-members', async (req, res) => {
  try {
    const { page, limit, offset } = parsePagination(req, 50);
    const params = [];
    const where = [];
    if (req.policyTeamIds) {
      params.push(req.policyTeamIds);
      where.push(`u.team_id = ANY($${params.length}::int[])`);
    }
    if (req.query.team_id) { params.push(Number(req.query.team_id)); where.push(`u.team_id = $${params.length}`); }
    if (req.query.q) { params.push(`%${req.query.q}%`); where.push(`(u.username ILIKE $${params.length} OR u.email ILIKE $${params.length})`); }
    if (req.query.status === 'suspended') where.push(`u.suspended_at IS NOT NULL AND (u.suspended_until IS NULL OR u.suspended_until > NOW())`);
    if (req.query.status === 'active') where.push(`(u.suspended_at IS NULL OR (u.suspended_until IS NOT NULL AND u.suspended_until <= NOW()))`);
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [items, total] = await Promise.all([
      pool.query(`SELECT u.id, u.username, u.email, u.team_id, u.is_admin, u.tags,
          u.suspended_at, u.suspended_until, u.suspended_reason, u.suspended_scope,
          u.policy_bypass, u.policy_bypass_until,
          t.name AS team_name,
          (SELECT role FROM user_teams ut WHERE ut.user_id = u.id AND ut.team_id = u.team_id LIMIT 1) AS team_role,
          (SELECT COUNT(*) FROM access_policies p WHERE p.scope_type = 'member' AND p.scope_id = u.id AND p.enabled)::int AS policy_count,
          (SELECT COUNT(*) FROM policy_hits h WHERE h.user_id = u.id AND h.created_at >= NOW() - INTERVAL '24 hours')::int AS hits_24h,
          (SELECT MAX(h.created_at) FROM policy_hits h WHERE h.user_id = u.id) AS last_hit_at
        FROM users u
        LEFT JOIN teams t ON t.id = u.team_id
        ${whereSql}
        ORDER BY u.suspended_at DESC NULLS LAST, u.id DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]),
      pool.query(`SELECT COUNT(*)::int AS total FROM users u ${whereSql}`, params),
    ]);
    res.json({ items: items.rows, total: total.rows[0].total, page, limit });
  } catch (error) {
    handleError(res, error, 'members');
  }
});

router.post('/policy-members/:userId/suspend', async (req, res) => {
  try {
    const userId = Number(req.params.userId);
    const me = actor(req);
    if (userId === Number(me.id)) return res.status(400).json({ error: '不能暂停自己' });
    const target = await pool.query('SELECT id, username, email, team_id, is_admin FROM users WHERE id = $1', [userId]);
    if (!target.rows.length) return res.status(404).json({ error: '成员不存在' });
    if (!await canAccessSubject(req, 'user', userId)) return res.status(403).json({ error: '无权操作该成员' });
    if (target.rows[0].is_admin && process.env.CR_ALLOW_SUSPEND_ADMIN !== 'true') {
      return res.status(400).json({ error: '默认不允许暂停管理员；如需允许请设置 CR_ALLOW_SUSPEND_ADMIN=true' });
    }
    const durationSeconds = req.body?.duration_seconds != null ? Number(req.body.duration_seconds) : null;
    let until = req.body?.until ? new Date(req.body.until) : null;
    if (durationSeconds != null) {
      if (!Number.isFinite(durationSeconds) || durationSeconds < 60 || durationSeconds > 315360000) {
        return res.status(400).json({ error: '暂停时长需在 1 分钟到 10 年之间' });
      }
      until = new Date(Date.now() + durationSeconds * 1000);
    }
    if (until && (Number.isNaN(until.getTime()) || until.getTime() <= Date.now())) {
      return res.status(400).json({ error: '暂停截止时间必须在未来' });
    }
    const scope = req.body?.scope === 'api' ? 'api' : 'all';
    await suspendUser(pool, {
      userId,
      until,
      reason: String(req.body?.reason || '').slice(0, 2000),
      scope,
      by: me.id || null,
    });
    invalidateSuspensionCache(userId);
    invalidateUserKeyCache(userId);
    recordHit({
      policy_id: null, policy_name: '成员暂停', policy_version: null,
      effect: 'deny', action: 'block', decision: 'block', scope_type: 'member', scope_id: userId,
      team_id: target.rows[0].team_id, user_id: userId, api_key_id: null,
      request_source: null, request_semantics: null, protocol: null,
      requested_model: null, resolved_model: null, provider_id: null, ip: null,
      user_agent: null, method: null, path: null, status_code: 403,
      reason: 'member_suspended', matched_conditions: '{}', request_id: null, eval_ms: null,
      metadata: JSON.stringify({ suspended_by: me.id || null, until: until?.toISOString() || null }),
    });
    if (req.body?.notify !== false) notifyMemberAsync(userId, '账号已被暂停', `原因：${req.body?.reason || '未填写'}`);
    audit(req, ACTIONS.POLICY_MEMBER_SUSPEND, 'user', userId, `暂停成员「${target.rows[0].username}」`, { until, reason: req.body?.reason, scope });
    const state = suspensionState({ suspended_at: new Date(), suspended_until: until, suspended_reason: req.body?.reason, suspended_scope: scope });
    res.json({ success: true, state });
  } catch (error) {
    handleError(res, error, 'suspend');
  }
});

router.post('/policy-members/:userId/resume', async (req, res) => {
  try {
    const userId = Number(req.params.userId);
    if (!await canAccessSubject(req, 'user', userId)) return res.status(403).json({ error: '无权操作该成员' });
    await resumeUser(pool, userId);
    invalidateSuspensionCache(userId);
    invalidateUserKeyCache(userId);
    if (req.body?.notify !== false) notifyMemberAsync(userId, '账号已恢复', '你的访问已由管理员恢复。');
    audit(req, ACTIONS.POLICY_MEMBER_RESUME, 'user', userId, `恢复成员 #${userId}`);
    res.json({ success: true });
  } catch (error) {
    handleError(res, error, 'resume');
  }
});

router.post('/policy-members/:userId/bypass', async (req, res) => {
  try {
    const userId = Number(req.params.userId);
    if (!await canAccessSubject(req, 'user', userId)) return res.status(403).json({ error: '无权操作该成员' });
    const enabled = req.body?.enabled !== false;
    const until = req.body?.until ? new Date(req.body.until) : null;
    await pool.query(
      `UPDATE users SET policy_bypass = $2, policy_bypass_until = $3, updated_at = NOW() WHERE id = $1`,
      [userId, enabled, until]
    );
    invalidateUserKeyCache(userId);
    audit(req, ACTIONS.POLICY_MEMBER_BYPASS, 'user', userId, `${enabled ? '开启' : '关闭'}成员策略豁免`, { until });
    res.json({ success: true });
  } catch (error) {
    handleError(res, error, 'bypass');
  }
});

router.get('/policy-login-events', async (req, res) => {
  try {
    const params = [];
    const where = [];
    if (req.policyTeamIds) {
      params.push(req.policyTeamIds);
      where.push(`user_id IN (SELECT id FROM users WHERE team_id = ANY($${params.length}::int[]))`);
    }
    if (req.query.user_id) { params.push(Number(req.query.user_id)); where.push(`user_id = $${params.length}`); }
    if (req.query.success === 'true' || req.query.success === 'false') { params.push(req.query.success === 'true'); where.push(`success = $${params.length}`); }
    params.push(Math.min(500, Math.max(1, Number(req.query.limit) || 100)));
    const result = await pool.query(
      `SELECT e.*, u.username FROM login_events e LEFT JOIN users u ON u.id = e.user_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY e.created_at DESC LIMIT $${params.length}`,
      params
    );
    res.json(result.rows);
  } catch (error) {
    handleError(res, error, 'login-events');
  }
});

module.exports = router;
