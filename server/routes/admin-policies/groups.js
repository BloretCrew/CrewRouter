'use strict';
const express = require('express');
const router = express.Router();
const { pool, Logger, requireAuth, requireAdmin, requireTeamAdminEdition, logAction, ACTIONS, normalizePolicyInput, normalizePolicySettingsInput, PolicyValidationError, compilePolicy, matchPolicy, getPolicySnapshot, invalidatePolicyCache, resolveSettings, applicablePolicies, activeExemptions, normalizeSettings, DEFAULT_SETTINGS, listTemplates, getTemplate, listVersions, getVersion, diffSnapshots, rollbackToVersion, saveVersion, detectConflicts, simulatePolicy, simulatePolicyById, createApproval, listApprovals, decideApproval, channels, metrics, subscribe, invalidateAlertConfigCache, suspensionState, suspendUser, resumeUser, invalidateSuspensionCache, recordHit, sourceLabel, requirePolicyAccess, requireGlobalPolicyAdmin, policyScopePredicate, policyTeamId, canWritePolicy, canReadPolicy, ensureScopeAllowed, canAccessSubject, actor, audit, parsePagination, handleError, ensureScope, teamPolicyLimit, countTeamPolicies, policyMessage, upsertSettings, invalidateUserKeyCache, notifyMemberAsync } = require('./shared');

router.get('/policy-teams', async (req, res) => {
  try {
    const params = [];
    let where = '';
    if (req.policyTeamIds) {
      params.push(req.policyTeamIds);
      where = 'WHERE id = ANY($1::int[])';
    }
    const result = await pool.query(`SELECT id, name, is_personal FROM teams ${where} ORDER BY id ASC`, params);
    res.json(result.rows);
  } catch (error) {
    handleError(res, error, 'policy-teams');
  }
});

router.get('/policy-users', async (req, res) => {
  try {
    const params = [];
    const where = [];
    if (req.policyTeamIds) {
      params.push(req.policyTeamIds);
      where.push(`team_id = ANY($${params.length}::int[])`);
    }
    if (req.query.q) {
      params.push(`%${req.query.q}%`);
      where.push(`(username ILIKE $${params.length} OR email ILIKE $${params.length})`);
    }
    params.push(Math.min(500, Math.max(1, Number(req.query.limit) || 200)));
    const result = await pool.query(
      `SELECT id, username, email, is_admin, team_id FROM users
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY id ASC LIMIT $${params.length}`,
      params
    );
    res.json({ items: result.rows, total: result.rows.length });
  } catch (error) {
    handleError(res, error, 'policy-users');
  }
});

router.get('/policy-groups', async (req, res) => {
  try {
    const params = [];
    let where = '';
    if (req.policyTeamIds) {
      params.push(req.policyTeamIds);
      where = 'WHERE (g.team_id = ANY($1::int[]) OR g.team_id IS NULL)';
    }
    const result = await pool.query(
      `SELECT g.*, COUNT(p.id)::int AS policy_count
         FROM policy_groups g
         LEFT JOIN access_policies p ON p.group_id = g.id
         ${where}
         GROUP BY g.id
         ORDER BY g.sort_order ASC, g.id ASC`,
      params
    );
    res.json(result.rows);
  } catch (error) {
    handleError(res, error, 'groups');
  }
});

router.post('/policy-groups', async (req, res) => {
  try {
    const teamId = req.body?.team_id != null ? Number(req.body.team_id) : null;
    if (teamId != null && req.policyTeamIds && !req.policyTeamIds.includes(teamId)) {
      return res.status(403).json({ error: '无权在该 Team 创建分组' });
    }
    if (teamId == null && req.policyTeamIds) {
      return res.status(403).json({ error: '只有全局管理员可以创建全局分组' });
    }
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: '分组名称不能为空' });
    const result = await pool.query(
      `INSERT INTO policy_groups (name, description, team_id, color, sort_order)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [name.slice(0, 80), String(req.body?.description || '').slice(0, 500), teamId,
        String(req.body?.color || '').slice(0, 20), Number(req.body?.sort_order) || 0]
    );
    res.json({ ...result.rows[0], policy_count: 0 });
  } catch (error) {
    handleError(res, error, 'group-create');
  }
});

router.put('/policy-groups/:id', async (req, res) => {
  try {
    const current = await pool.query('SELECT * FROM policy_groups WHERE id = $1', [Number(req.params.id)]);
    if (!current.rows.length) return res.status(404).json({ error: '分组不存在' });
    const group = current.rows[0];
    if (req.policyTeamIds && (group.team_id == null || !req.policyTeamIds.includes(Number(group.team_id)))) {
      return res.status(403).json({ error: '无权修改该分组' });
    }
    const result = await pool.query(
      `UPDATE policy_groups SET name = COALESCE($2, name), description = COALESCE($3, description),
         color = COALESCE($4, color), sort_order = COALESCE($5, sort_order) WHERE id = $1 RETURNING *`,
      [group.id, req.body?.name != null ? String(req.body.name).slice(0, 80) : null,
        req.body?.description != null ? String(req.body.description).slice(0, 500) : null,
        req.body?.color != null ? String(req.body.color).slice(0, 20) : null,
        req.body?.sort_order != null ? Number(req.body.sort_order) : null]
    );
    res.json(result.rows[0]);
  } catch (error) {
    handleError(res, error, 'group-update');
  }
});

router.delete('/policy-groups/:id', async (req, res) => {
  try {
    const current = await pool.query('SELECT * FROM policy_groups WHERE id = $1', [Number(req.params.id)]);
    if (!current.rows.length) return res.status(404).json({ error: '分组不存在' });
    const group = current.rows[0];
    if (req.policyTeamIds && (group.team_id == null || !req.policyTeamIds.includes(Number(group.team_id)))) {
      return res.status(403).json({ error: '无权删除该分组' });
    }
    await pool.query('DELETE FROM policy_groups WHERE id = $1', [group.id]);
    res.json({ success: true });
  } catch (error) {
    handleError(res, error, 'group-delete');
  }
});

router.get('/policy-tags', async (req, res) => {
  try {
    const params = [];
    const scope = policyScopePredicate('p', req, params);
    const result = await pool.query(
      `SELECT unnest(p.tags) AS tag, COUNT(*)::int AS count
         FROM access_policies p ${scope ? `WHERE ${scope}` : ''}
         GROUP BY tag ORDER BY count DESC, tag ASC LIMIT 200`,
      params
    );
    res.json(result.rows);
  } catch (error) {
    handleError(res, error, 'tags');
  }
});

module.exports = router;
