'use strict';
const express = require('express');
const router = express.Router();
const { pool, Logger, requireAuth, requireAdmin, requireTeamAdminEdition, logAction, ACTIONS, normalizePolicyInput, normalizePolicySettingsInput, PolicyValidationError, compilePolicy, matchPolicy, getPolicySnapshot, invalidatePolicyCache, resolveSettings, applicablePolicies, activeExemptions, normalizeSettings, DEFAULT_SETTINGS, listTemplates, getTemplate, listVersions, getVersion, diffSnapshots, rollbackToVersion, saveVersion, detectConflicts, simulatePolicy, simulatePolicyById, createApproval, listApprovals, decideApproval, channels, metrics, subscribe, invalidateAlertConfigCache, suspensionState, suspendUser, resumeUser, invalidateSuspensionCache, recordHit, sourceLabel, requirePolicyAccess, requireGlobalPolicyAdmin, policyScopePredicate, policyTeamId, canWritePolicy, canReadPolicy, ensureScopeAllowed, canAccessSubject, actor, audit, parsePagination, handleError, ensureScope, teamPolicyLimit, countTeamPolicies, policyMessage, upsertSettings, invalidateUserKeyCache, notifyMemberAsync } = require('./shared');

router.post('/policy-members/bulk', async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];
    const operation = String(req.body?.operation || '');
    if (!ids.length) return res.status(400).json({ error: '缺少成员 ID' });
    if (!['suspend', 'resume', 'offboard'].includes(operation)) return res.status(400).json({ error: '不支持的操作' });
    const results = [];
    for (const userId of ids) {
      try {
        if (!await canAccessSubject(req, 'user', userId)) {
          results.push({ userId, ok: false, error: '无权操作' });
          continue;
        }
        const target = await pool.query('SELECT id, username, is_admin FROM users WHERE id = $1', [userId]);
        if (!target.rows.length) {
          results.push({ userId, ok: false, error: '成员不存在' });
          continue;
        }
        if (operation !== 'resume' && target.rows[0].is_admin && process.env.CR_ALLOW_SUSPEND_ADMIN !== 'true') {
          results.push({ userId, ok: false, error: '默认不允许操作管理员' });
          continue;
        }
        if (operation === 'resume') {
          await resumeUser(pool, userId);
        } else if (operation === 'offboard') {
          await suspendUser(pool, {
            userId, until: null,
            reason: String(req.body?.reason || '批量离岗停用').slice(0, 2000),
            scope: 'all', by: actor(req).id || null,
          });
          await pool.query('UPDATE api_keys SET enabled = FALSE WHERE user_id = $1', [userId]);
          await pool.query('UPDATE oauth_tokens SET revoked = TRUE WHERE user_id = $1', [userId]).catch(() => {});
        } else {
          let until = req.body?.until ? new Date(req.body.until) : null;
          if (req.body?.duration_seconds != null) {
            const seconds = Number(req.body.duration_seconds);
            if (!Number.isFinite(seconds) || seconds < 60 || seconds > 315360000) throw new Error('暂停时长无效');
            until = new Date(Date.now() + seconds * 1000);
          }
          await suspendUser(pool, {
            userId, until,
            reason: String(req.body?.reason || '').slice(0, 2000),
            scope: req.body?.scope === 'api' ? 'api' : 'all',
            by: actor(req).id || null,
          });
        }
        invalidateSuspensionCache(userId);
        invalidateUserKeyCache(userId);
        results.push({ userId, ok: true });
      } catch (error) {
        results.push({ userId, ok: false, error: error.message });
      }
    }
    audit(req, ACTIONS.POLICY_MEMBER_BYPASS, 'user', null, `批量${operation}成员`, { ids, results });
    res.json({ success: true, results });
  } catch (error) {
    handleError(res, error, 'members-bulk');
  }
});

router.post('/policy-members/:userId/offboard', async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = Number(req.params.userId);
    if (!await canAccessSubject(req, 'user', userId)) return res.status(403).json({ error: '无权操作该成员' });
    const target = await client.query('SELECT id, username, is_admin FROM users WHERE id = $1', [userId]);
    if (!target.rows.length) return res.status(404).json({ error: '成员不存在' });
    if (target.rows[0].is_admin && process.env.CR_ALLOW_SUSPEND_ADMIN !== 'true') {
      return res.status(400).json({ error: '默认不允许停用管理员' });
    }
    await client.query('BEGIN');
    await suspendUser(client, {
      userId,
      until: null,
      reason: String(req.body?.reason || '离岗/离职停用').slice(0, 2000),
      scope: 'all',
      by: actor(req).id || null,
    });
    const keys = await client.query('UPDATE api_keys SET enabled = FALSE WHERE user_id = $1 RETURNING id', [userId]);
    await client.query('UPDATE oauth_tokens SET revoked = TRUE WHERE user_id = $1', [userId]).catch(() => {});
    await client.query('COMMIT');
    invalidateSuspensionCache(userId);
    invalidateUserKeyCache(userId);
    audit(req, ACTIONS.POLICY_MEMBER_SUSPEND, 'user', userId, `停用离岗成员「${target.rows[0].username}」`, { keys: keys.rowCount });
    res.json({ success: true, disabled_keys: keys.rowCount });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    handleError(res, error, 'offboard');
  } finally {
    client.release();
  }
});

router.post('/policy-members/:userId/role', async (req, res) => {
  try {
    const userId = Number(req.params.userId);
    const teamId = Number(req.body?.team_id);
    const role = String(req.body?.role || '');
    if (!teamId) return res.status(400).json({ error: '缺少 team_id' });
    if (req.policyTeamIds && !req.policyTeamIds.includes(teamId)) return res.status(403).json({ error: '无权设置该 Team 角色' });
    if (!await canAccessSubject(req, 'user', userId)) return res.status(403).json({ error: '无权操作该成员' });
    if (!['owner', 'admin', 'member', 'viewer'].includes(role)) return res.status(400).json({ error: '角色无效' });
    const target = await pool.query('SELECT id, team_id FROM users WHERE id = $1', [userId]);
    if (!target.rows.length) return res.status(404).json({ error: '成员不存在' });
    if (Number(target.rows[0].team_id) !== teamId) {
      return res.status(409).json({
        error: '只能设置成员所属 Team 的角色',
        code: 'team_not_authoritative',
        team_id: target.rows[0].team_id ?? null,
      });
    }
    await pool.query(
      `INSERT INTO user_teams (user_id, team_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET team_id = EXCLUDED.team_id, role = EXCLUDED.role`,
      [userId, teamId, role]
    );
    audit(req, ACTIONS.POLICY_MEMBER_ROLE, 'user', userId, `设置成员 Team 角色为 ${role}`, { team_id: teamId, role });
    res.json({ success: true });
  } catch (error) {
    handleError(res, error, 'member-role');
  }
});

module.exports = router;
