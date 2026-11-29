'use strict';
const express = require('express');
const router = express.Router();
const { pool, Logger, requireAuth, requireAdmin, requireTeamAdminEdition, logAction, ACTIONS, normalizePolicyInput, normalizePolicySettingsInput, PolicyValidationError, compilePolicy, matchPolicy, getPolicySnapshot, invalidatePolicyCache, resolveSettings, applicablePolicies, activeExemptions, normalizeSettings, DEFAULT_SETTINGS, listTemplates, getTemplate, listVersions, getVersion, diffSnapshots, rollbackToVersion, saveVersion, detectConflicts, simulatePolicy, simulatePolicyById, createApproval, listApprovals, decideApproval, channels, metrics, subscribe, invalidateAlertConfigCache, suspensionState, suspendUser, resumeUser, invalidateSuspensionCache, recordHit, sourceLabel, requirePolicyAccess, requireGlobalPolicyAdmin, policyScopePredicate, policyTeamId, canWritePolicy, canReadPolicy, ensureScopeAllowed, canAccessSubject, actor, audit, parsePagination, handleError, ensureScope, teamPolicyLimit, countTeamPolicies, policyMessage, upsertSettings, invalidateUserKeyCache, notifyMemberAsync } = require('./shared');

router.get('/policy-exemptions', async (req, res) => {
  try {
    const { page, limit, offset } = parsePagination(req, 50);
    const params = [];
    const where = [];
    if (req.policyTeamIds) {
      params.push(req.policyTeamIds);
      where.push(`(((e.subject_type = 'user' AND e.subject_id IN (SELECT id FROM users WHERE team_id = ANY($${params.length}::int[]))) OR (e.subject_type = 'team' AND e.subject_id = ANY($${params.length}::int[])) OR (e.subject_type = 'api_key' AND e.subject_id IN (SELECT ak.id FROM api_keys ak JOIN users au ON au.id = ak.user_id WHERE au.team_id = ANY($${params.length}::int[])))))`);
    }
    if (req.query.policy_id) { params.push(Number(req.query.policy_id)); where.push(`e.policy_id = $${params.length}`); }
    if (req.query.user_id) { params.push(Number(req.query.user_id)); where.push(`(e.subject_type = 'user' AND e.subject_id = $${params.length})`); }
    if (req.query.status) { params.push(req.query.status); where.push(`e.status = $${params.length}`); }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [items, total] = await Promise.all([
      pool.query(
        `SELECT e.*, p.name AS policy_name,
                CASE WHEN e.subject_type = 'user' THEN u.username ELSE NULL END AS username,
                g.username AS granted_by_name
           FROM policy_exemptions e
           LEFT JOIN access_policies p ON p.id = e.policy_id
           LEFT JOIN users u ON u.id = e.subject_id AND e.subject_type = 'user'
           LEFT JOIN users g ON g.id = e.granted_by
           ${whereSql}
           ORDER BY e.created_at DESC
           LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      ),
      pool.query(`SELECT COUNT(*)::int AS total FROM policy_exemptions e ${whereSql}`, params),
    ]);
    res.json({ items: items.rows, total: total.rows[0].total, page, limit });
  } catch (error) {
    handleError(res, error, 'exemptions');
  }
});

router.post('/policy-exemptions', async (req, res) => {
  try {
    const subjectType = String(req.body?.subject_type || 'user');
    if (!['user', 'team', 'api_key'].includes(subjectType)) return res.status(400).json({ error: '不支持的主体类型' });
    const subjectId = Number(req.body?.subject_id);
    if (!subjectId) return res.status(400).json({ error: '缺少主体 ID' });
    const policyId = req.body?.policy_id ? Number(req.body.policy_id) : null;
    if (!await canAccessSubject(req, subjectType, subjectId)) return res.status(403).json({ error: '无权为该主体创建豁免' });
    if (policyId) {
      const target = await pool.query('SELECT * FROM access_policies WHERE id = $1', [policyId]);
      if (!target.rows.length) return res.status(404).json({ error: '策略不存在' });
      if (!await canWritePolicy(req, target.rows[0])) return res.status(403).json({ error: '无权为该策略创建豁免' });
    }
    const endsAt = req.body?.ends_at ? new Date(req.body.ends_at) : null;
    if (endsAt && Number.isNaN(endsAt.getTime())) return res.status(400).json({ error: '结束时间无效' });
    const result = await pool.query(
      `INSERT INTO policy_exemptions (policy_id, subject_type, subject_id, reason, status, ends_at, max_uses, granted_by)
       VALUES ($1, $2, $3, $4, 'active', $5, $6, $7) RETURNING *`,
      [policyId, subjectType, subjectId, String(req.body?.reason || '').slice(0, 2000), endsAt,
        req.body?.max_uses ? Number(req.body.max_uses) : null, actor(req).id || null]
    );
    invalidatePolicyCache();
    audit(req, ACTIONS.POLICY_EXEMPTION_CREATE, 'policy_exemption', result.rows[0].id, `创建策略豁免`, result.rows[0]);
    res.json(result.rows[0]);
  } catch (error) {
    handleError(res, error, 'exemption-create');
  }
});

router.delete('/policy-exemptions/:id', async (req, res) => {
  try {
    const existing = await pool.query('SELECT * FROM policy_exemptions WHERE id = $1', [Number(req.params.id)]);
    if (!existing.rows.length) return res.status(404).json({ error: '豁免不存在' });
    const exemption = existing.rows[0];
    if (!await canAccessSubject(req, exemption.subject_type, exemption.subject_id)) {
      return res.status(403).json({ error: '无权撤销该豁免' });
    }
    const result = await pool.query(
      `UPDATE policy_exemptions SET status = 'revoked' WHERE id = $1 RETURNING *`,
      [Number(req.params.id)]
    );
    if (!result.rows.length) return res.status(404).json({ error: '豁免不存在' });
    invalidatePolicyCache();
    audit(req, ACTIONS.POLICY_EXEMPTION_REVOKE, 'policy_exemption', req.params.id, '撤销策略豁免');
    res.json({ success: true });
  } catch (error) {
    handleError(res, error, 'exemption-revoke');
  }
});

router.post('/policy-exemptions/from-hit/:hitId', async (req, res) => {
  try {
    const hit = await pool.query('SELECT * FROM policy_hits WHERE id = $1', [Number(req.params.hitId)]);
    if (!hit.rows.length) return res.status(404).json({ error: '命中记录不存在' });
    const row = hit.rows[0];
    if (!row.user_id) return res.status(400).json({ error: '命中记录缺少成员' });
    if (!await canAccessSubject(req, 'user', row.user_id)) return res.status(403).json({ error: '无权为该成员创建豁免' });
    const hours = Math.min(720, Math.max(1, Number(req.body?.hours) || 24));
    const result = await pool.query(
      `INSERT INTO policy_exemptions (policy_id, subject_type, subject_id, reason, status, ends_at, max_uses, granted_by)
       VALUES ($1, 'user', $2, $3, 'active', NOW() + ($4::int * INTERVAL '1 hour'), $5, $6) RETURNING *`,
      [row.policy_id, row.user_id, `从命中记录 #${row.id} 一键豁免`, hours,
        req.body?.max_uses ? Number(req.body.max_uses) : null, actor(req).id || null]
    );
    invalidatePolicyCache();
    audit(req, ACTIONS.POLICY_EXEMPTION_CREATE, 'policy_exemption', result.rows[0].id, '从命中记录创建豁免', result.rows[0]);
    res.json(result.rows[0]);
  } catch (error) {
    handleError(res, error, 'exemption-from-hit');
  }
});

router.get('/policy-appeals', async (req, res) => {
  try {
    const { page, limit, offset } = parsePagination(req, 50);
    const params = [];
    const where = [];
    if (req.policyTeamIds) {
      params.push(req.policyTeamIds);
      where.push(`a.user_id IN (SELECT id FROM users WHERE team_id = ANY($${params.length}::int[]))`);
    }
    if (req.query.status) { params.push(req.query.status); where.push(`a.status = $${params.length}`); }
    if (req.query.user_id) { params.push(Number(req.query.user_id)); where.push(`a.user_id = $${params.length}`); }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [items, total] = await Promise.all([
      pool.query(
        `SELECT a.*, p.name AS policy_name, u.username, h.reason AS hit_reason, h.action AS hit_action
           FROM policy_appeals a
           LEFT JOIN access_policies p ON p.id = a.policy_id
           LEFT JOIN users u ON u.id = a.user_id
           LEFT JOIN policy_hits h ON h.id = a.hit_id
           ${whereSql}
           ORDER BY a.created_at DESC
           LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      ),
      pool.query(`SELECT COUNT(*)::int AS total FROM policy_appeals a ${whereSql}`, params),
    ]);
    res.json({ items: items.rows, total: total.rows[0].total, page, limit });
  } catch (error) {
    handleError(res, error, 'appeals');
  }
});

router.post('/policy-appeals/:id/decide', async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    const decision = String(req.body?.decision || '');
    if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'decision 必须是 approve 或 reject' });
    await client.query('BEGIN');
    const current = await client.query('SELECT * FROM policy_appeals WHERE id = $1 FOR UPDATE', [id]);
    if (!current.rows.length) throw Object.assign(new Error('申诉不存在'), { status: 404 });
    const appeal = current.rows[0];
    if (appeal.status !== 'pending') throw Object.assign(new Error(`申诉已处理：${appeal.status}`), { status: 409 });
    if (!await canAccessSubject(req, 'user', appeal.user_id)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: '无权处理该申诉' });
    }
    let exemptionId = null;
    if (decision === 'approve') {
      const hours = Math.min(720, Math.max(1, Number(req.body?.hours) || 24));
      const exemption = await client.query(
        `INSERT INTO policy_exemptions (policy_id, subject_type, subject_id, reason, status, ends_at, max_uses, granted_by)
         VALUES ($1, 'user', $2, $3, 'active', NOW() + ($4::int * INTERVAL '1 hour'), NULL, $5) RETURNING *`,
        [appeal.policy_id, appeal.user_id, `申诉 #${id} 通过：${String(req.body?.resolution || '').slice(0, 500)}`, hours, actor(req).id || null]
      );
      exemptionId = exemption.rows[0].id;
    }
    const updated = await client.query(
      `UPDATE policy_appeals SET status = $2, resolution = $3, assigned_to = $4, exemption_id = $5, resolved_at = NOW()
        WHERE id = $1 RETURNING *`,
      [id, decision === 'approve' ? 'approved' : 'rejected', String(req.body?.resolution || '').slice(0, 2000),
        actor(req).id || null, exemptionId]
    );
    await client.query('COMMIT');
    invalidatePolicyCache();
    audit(req, ACTIONS.POLICY_APPEAL_DECIDE, 'policy_appeal', id, `申诉${decision === 'approve' ? '通过' : '驳回'}`, { exemption_id: exemptionId });
    res.json(updated.rows[0]);
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    handleError(res, error, 'appeal-decide');
  } finally {
    client.release();
  }
});

router.get('/policy-approvals', async (req, res) => {
  try {
    const { page, limit, offset } = parsePagination(req, 50);
    const result = await listApprovals(pool, {
      status: req.query.status || null,
      kind: req.query.kind || null,
      limit,
      offset,
    });
    if (req.policyTeamIds) {
      result.items = result.items.filter(item => req.policyTeamIds.includes(Number(item.payload?.team_id)));
      result.total = result.items.length;
    }
    res.json({ ...result, page, limit });
  } catch (error) {
    handleError(res, error, 'approvals');
  }
});

router.post('/policy-approvals/:id/decide', async (req, res) => {
  try {
    const decision = String(req.body?.decision || '');
    if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'decision 必须是 approve 或 reject' });
    if (req.policyTeamIds) {
      const approval = await pool.query('SELECT payload FROM policy_approvals WHERE id = $1', [Number(req.params.id)]);
      if (!approval.rows.length) return res.status(404).json({ error: '审批不存在' });
      if (!req.policyTeamIds.includes(Number(approval.rows[0].payload?.team_id))) {
        return res.status(403).json({ error: '无权处理该审批' });
      }
    }
    const result = await decideApproval({
      id: Number(req.params.id),
      approverId: actor(req).id || null,
      decision,
      note: req.body?.note || '',
    });
    audit(req, ACTIONS.POLICY_APPROVAL_DECIDE, 'policy_approval', req.params.id, `审批${decision === 'approve' ? '通过' : '驳回'}`, { applied: result.applied });
    res.json(result);
  } catch (error) {
    handleError(res, error, 'approval-decide');
  }
});

module.exports = router;
