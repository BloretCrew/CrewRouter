'use strict';
const express = require('express');
const router = express.Router();
const { pool, Logger, requireAuth, requireAdmin, requireTeamAdminEdition, logAction, ACTIONS, normalizePolicyInput, normalizePolicySettingsInput, PolicyValidationError, compilePolicy, matchPolicy, getPolicySnapshot, invalidatePolicyCache, resolveSettings, applicablePolicies, activeExemptions, normalizeSettings, DEFAULT_SETTINGS, listTemplates, getTemplate, listVersions, getVersion, diffSnapshots, rollbackToVersion, saveVersion, detectConflicts, simulatePolicy, simulatePolicyById, createApproval, listApprovals, decideApproval, channels, metrics, subscribe, invalidateAlertConfigCache, suspensionState, suspendUser, resumeUser, invalidateSuspensionCache, recordHit, sourceLabel, requirePolicyAccess, requireGlobalPolicyAdmin, policyScopePredicate, policyTeamId, canWritePolicy, canReadPolicy, ensureScopeAllowed, canAccessSubject, actor, audit, parsePagination, handleError, ensureScope, teamPolicyLimit, countTeamPolicies, policyMessage, upsertSettings, invalidateUserKeyCache, notifyMemberAsync } = require('./shared');

router.get('/policies/overview', async (req, res) => {
  try {
    const teams = req.policyTeamIds;
    const scopeParams = [];
    const scope = policyScopePredicate('p', req, scopeParams);
    const teamWhere = teams ? 'WHERE team_id = ANY($1::int[])' : '';
    const teamAnd = teams ? 'AND team_id = ANY($1::int[])' : '';
    const params = teams ? [teams] : [];
    const [policies, members, hits, topPolicies, topClients, pending] = await Promise.all([
      pool.query(`SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE enabled)::int AS enabled,
          COUNT(*) FILTER (WHERE effect = 'deny')::int AS deny,
          COUNT(*) FILTER (WHERE effect = 'allow')::int AS allow,
          COUNT(*) FILTER (WHERE effect = 'allow' AND action = 'warn')::int AS allowlist
        FROM access_policies p ${scope ? `WHERE ${scope}` : ''}`, scopeParams),
      pool.query(`SELECT
          COUNT(*) FILTER (WHERE suspended_at IS NOT NULL AND (suspended_until IS NULL OR suspended_until > NOW()))::int AS suspended,
          COUNT(*) FILTER (WHERE suspended_at IS NOT NULL AND suspended_until > NOW() AND suspended_until <= NOW() + INTERVAL '24 hours')::int AS suspended_24h,
          COUNT(*) FILTER (WHERE policy_bypass AND (policy_bypass_until IS NULL OR policy_bypass_until > NOW()))::int AS bypassed
        FROM users ${teamWhere}`, params),
      pool.query(`SELECT
          COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '24 hours')::int AS last_24h,
          COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')::int AS last_7d,
          COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '24 hours' AND decision = 'block')::int AS blocked_24h,
          COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '24 hours' AND action IN ('shadow','warn','notify'))::int AS observed_24h
        FROM policy_hits ${teamWhere}`, params),
      pool.query(`SELECT policy_id, policy_name, COUNT(*)::int AS hits
        FROM policy_hits WHERE created_at >= NOW() - INTERVAL '24 hours' AND policy_id IS NOT NULL ${teamAnd}
        GROUP BY policy_id, policy_name ORDER BY hits DESC LIMIT 5`, params),
      pool.query(`SELECT request_source, COUNT(*)::int AS hits
        FROM policy_hits WHERE created_at >= NOW() - INTERVAL '24 hours' ${teamAnd}
        GROUP BY request_source ORDER BY hits DESC LIMIT 8`, params),
      pool.query(`SELECT
          (SELECT COUNT(*) FROM policy_approvals a WHERE a.status = 'pending' ${teams ? "AND (a.payload->>'team_id')::int = ANY($1::int[])" : ''})::int AS approvals,
          (SELECT COUNT(*) FROM policy_appeals a LEFT JOIN users u ON u.id = a.user_id WHERE a.status = 'pending' ${teams ? 'AND u.team_id = ANY($1::int[])' : ''})::int AS appeals`,
        params),
    ]);
    res.json({
      policies: policies.rows[0],
      members: members.rows[0],
      hits: hits.rows[0],
      top_policies: topPolicies.rows,
      top_clients: topClients.rows.map(row => ({ ...row, label: sourceLabel(row.request_source) })),
      pending: pending.rows[0],
    });
  } catch (error) {
    handleError(res, error, 'overview');
  }
});

router.get('/policies', async (req, res) => {
  try {
    const { page, limit, offset } = parsePagination(req);
    const params = [];
    const where = [];
    const scope = policyScopePredicate('p', req, params);
    if (scope) where.push(scope);
    const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };
    if (req.query.scope_type) add('p.scope_type = ?', req.query.scope_type);
    if (req.query.category) add('p.category = ?', req.query.category);
    if (req.query.effect) add('p.effect = ?', req.query.effect);
    if (req.query.status) add('p.status = ?', req.query.status);
    if (req.query.enabled === 'true' || req.query.enabled === 'false') add('p.enabled = ?', req.query.enabled === 'true');
    if (req.query.group_id) add('p.group_id = ?', Number(req.query.group_id));
    if (req.query.tag) { params.push(req.query.tag); where.push(`$${params.length} = ANY(p.tags)`); }
    if (req.query.q) {
      params.push(`%${req.query.q}%`, `%${req.query.q}%`);
      where.push(`(p.name ILIKE $${params.length - 1} OR p.description ILIKE $${params.length})`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [items, total] = await Promise.all([
      pool.query(`SELECT p.*, g.name AS group_name,
          COALESCE(h.hits, 0)::int AS hits_24h,
          COALESCE(h.blocked, 0)::int AS blocked_24h
        FROM access_policies p
        LEFT JOIN policy_groups g ON g.id = p.group_id
        LEFT JOIN LATERAL (
          SELECT COUNT(*)::int AS hits,
                 COUNT(*) FILTER (WHERE decision = 'block')::int AS blocked
          FROM policy_hits ph
          WHERE ph.policy_id = p.id AND ph.created_at >= NOW() - INTERVAL '24 hours'
        ) h ON TRUE
        ${whereSql}
        ORDER BY p.priority DESC, p.id DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]),
      pool.query(`SELECT COUNT(*)::int AS total FROM access_policies p ${whereSql}`, params),
    ]);
    res.json({ items: items.rows, total: total.rows[0].total, page, limit });
  } catch (error) {
    handleError(res, error, 'list');
  }
});

router.get('/policies/templates', async (req, res) => {
  res.json(listTemplates());
});

router.get('/policies/effective', async (req, res) => {
  try {
    const userId = Number(req.query.user_id);
    if (!userId) return res.status(400).json({ error: '缺少 user_id' });
    if (!await canAccessSubject(req, 'user', userId)) return res.status(403).json({ error: '无权访问该成员' });
    const snapshot = await getPolicySnapshot();
    const user = await pool.query('SELECT id, team_id FROM users WHERE id = $1', [userId]);
    if (!user.rows.length) return res.status(404).json({ error: '成员不存在' });
    const teamId = user.rows[0].team_id;
    const settings = resolveSettings(snapshot, teamId);
    const policies = applicablePolicies(snapshot, { userId, teamId }).map(({ _compiled, ...policy }) => policy);
    const exemptions = activeExemptions(snapshot, { userId, teamId });
    res.json({
      settings,
      policies,
      exemptions,
    });
  } catch (error) {
    handleError(res, error, 'effective');
  }
});

router.get('/policies/health', async (req, res) => {
  try {
    const params = [];
    const scope = policyScopePredicate('p', req, params);
    const policies = await pool.query(
      `SELECT p.id, p.name, p.scope_type, p.scope_id, p.ends_at, p.enabled,
              (SELECT COUNT(*)::int FROM policy_hits h
                WHERE h.policy_id = p.id AND h.created_at >= NOW() - INTERVAL '30 days') AS hits_30d,
              (p.scope_type = 'team' AND NOT EXISTS (SELECT 1 FROM teams t WHERE t.id = p.scope_id)) AS orphan_team,
              (p.scope_type = 'member' AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = p.scope_id)) AS orphan_member
         FROM access_policies p ${scope ? `WHERE ${scope}` : ''}`,
      params
    );
    const now = Date.now();
    const expiring = [];
    const zeroHits = [];
    const orphans = [];
    for (const policy of policies.rows) {
      if (policy.ends_at) {
        const until = new Date(policy.ends_at).getTime();
        if (until > now && until <= now + 7 * 86400000) expiring.push(policy);
      }
      if (policy.enabled && Number(policy.hits_30d) === 0) zeroHits.push(policy);
      if (policy.orphan_team || policy.orphan_member) orphans.push(policy);
    }
    const overdue = await pool.query(
      `SELECT COUNT(*)::int AS total FROM policy_exemptions e
        WHERE e.status = 'active' AND e.ends_at IS NOT NULL AND e.ends_at <= NOW()`
    );
    res.json({
      expiring_soon: expiring.length,
      zero_hits_30d: zeroHits.length,
      orphan_teams: orphans.filter(policy => policy.orphan_team).length,
      orphan_members: orphans.filter(policy => policy.orphan_member).length,
      expired_exemptions: overdue.rows[0].total,
      items: { expiring: expiring.slice(0, 20), zero_hits: zeroHits.slice(0, 20), orphans: orphans.slice(0, 20) },
    });
  } catch (error) {
    handleError(res, error, 'health');
  }
});

router.get('/policies/conflicts', async (req, res) => {
  try {
    const params = [];
    const scope = policyScopePredicate('p', req, params);
    const result = await pool.query(
      `SELECT p.* FROM access_policies p WHERE p.enabled = TRUE AND p.status = 'published' ${scope ? `AND ${scope}` : ''} ORDER BY p.priority DESC, p.id ASC`,
      params
    );
    res.json(detectConflicts(result.rows));
  } catch (error) {
    handleError(res, error, 'conflicts');
  }
});

router.post('/policies/simulate', async (req, res) => {
  try {
    const limit = Math.min(1000, Math.max(1, Number(req.body?.limit) || 200));
    const teamId = req.body?.team_id ? Number(req.body.team_id) : null;
    if (req.body?.policy_id) {
      const target = await pool.query('SELECT * FROM access_policies WHERE id = $1', [Number(req.body.policy_id)]);
      if (!target.rows.length) return res.status(404).json({ error: '策略不存在' });
      if (!await canReadPolicy(req, target.rows[0])) return res.status(403).json({ error: '无权访问该策略' });
      const result = await simulatePolicyById(Number(req.body.policy_id), {
        limit,
        samples: Array.isArray(req.body.samples) ? req.body.samples : null,
        teamId,
      });
      return res.json(result);
    }
    if (!req.body?.policy) return res.status(400).json({ error: '缺少策略或策略 ID' });
    const input = normalizePolicyInput({ ...req.body.policy, name: req.body.policy.name || '模拟策略' });
    const samples = Array.isArray(req.body?.samples) ? req.body.samples : [];
    if (!samples.length) return res.status(400).json({ error: '缺少模拟样本' });
    res.json({ ...(await simulatePolicy(input, samples)), total: samples.length });
  } catch (error) {
    handleError(res, error, 'simulate');
  }
});

router.post('/policies/output-scan', async (req, res) => {
  if (!requireGlobalPolicyAdmin(req, res)) return;
  try {
    const { scanOutputPolicies } = require('../utils/policy/output-scan');
    res.json(await scanOutputPolicies({
      limit: Number(req.body?.limit) || 200,
      sinceMinutes: Number(req.body?.since_minutes) || 60,
    }));
  } catch (error) {
    handleError(res, error, 'output-scan');
  }
});

router.get('/policies/export', async (req, res) => {
  try {
    const params = [];
    const scope = policyScopePredicate('p', req, params);
    const result = await pool.query(
      `SELECT * FROM access_policies p ${scope ? `WHERE ${scope}` : ''} ORDER BY p.id ASC`,
      params
    );
    const policies = result.rows.map(row => {
      const { id, created_by, updated_by, created_at, updated_at, archived_at, version, ...rest } = row;
      return rest;
    });
    res.json({ version: 1, exported_at: new Date().toISOString(), policies });
  } catch (error) {
    handleError(res, error, 'export');
  }
});

router.get('/policies/schema', (req, res) => {
  res.json({
    version: 1,
    description: 'CrewRouter policy export/import schema',
    required: ['name', 'scope_type', 'effect', 'action', 'conditions'],
    enums: {
      scope_type: ['global', 'team', 'member'],
      effect: ['deny', 'allow'],
      action: ['block', 'warn', 'shadow', 'notify', 'throttle', 'queue', 'downgrade', 'approval', 'step_up', 'suspend', 'revoke_key', 'custom'],
      category: ['client', 'identity', 'model', 'provider', 'network', 'time', 'usage', 'capacity', 'content', 'session', 'combined'],
      status: ['draft', 'published', 'archived'],
    },
    condition_keys: [
      'clients', 'protocols', 'endpoints', 'semantics', 'models', 'providers', 'tools',
      'mcp_servers', 'ips', 'countries', 'countries_deny', 'asn', 'tags', 'identities',
      'api_keys', 'oauth_clients', 'session', 'prompt', 'output', 'media', 'limits',
      'schedule', 'usage', 'budget', 'concurrency', 'login', 'all', 'any', 'not',
    ],
  });
});

router.post('/policies/import', async (req, res) => {
  const list = Array.isArray(req.body?.policies) ? req.body.policies : [];
  const dryRun = req.body?.dry_run === true;
  if (!list.length) return res.status(400).json({ error: 'policies 不能为空' });
  if (list.length > 200) return res.status(400).json({ error: '单次最多导入 200 条策略' });
  const results = [];
  const client = dryRun ? null : await pool.connect();
  try {
    if (client) await client.query('BEGIN');
    for (let index = 0; index < list.length; index += 1) {
      const raw = list[index];
      try {
        const input = normalizePolicyInput({ ...raw, name: raw?.name || `导入策略 ${index + 1}` });
        await ensureScope(input.scope_type, input.scope_id);
        if (!await ensureScopeAllowed(req, input.scope_type, input.scope_id, { write: true })) {
          throw Object.assign(new Error('无权在该作用域导入策略'), { code: 'policy_forbidden' });
        }
        if (dryRun) {
          results.push({ index, name: input.name, ok: true });
          continue;
        }
        const result = await client.query(
          `INSERT INTO access_policies (
            name, description, scope_type, scope_id, effect, action, action_options, ladder,
            priority, category, conditions, status, version, group_id, tags, rollout_percent,
            status_code, message_template, notify_channels, starts_at, ends_at, auto_publish_at,
            bypass_until, enabled, created_by, updated_by
          ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11::jsonb,$12,1,$13,$14,$15,$16,$17,$18::jsonb,$19,$20,$21,$22,$23,$24,$24)
          ON CONFLICT (scope_type, COALESCE(scope_id, 0), name) DO NOTHING
          RETURNING *`,
          [
            input.name, input.description, input.scope_type, input.scope_id, input.effect, input.action,
            JSON.stringify(input.action_options || {}), JSON.stringify(input.ladder || []),
            input.priority, input.category, JSON.stringify(input.conditions || {}), input.status || 'draft',
            input.group_id || null, input.tags || [], input.rollout_percent, input.status_code,
            input.message_template, JSON.stringify(input.notify_channels || {}), input.starts_at,
            input.ends_at, input.auto_publish_at || null, input.bypass_until, input.enabled,
            actor(req).id || null,
          ]
        );
        if (result.rows.length) {
          await saveVersion(client, result.rows[0], '导入策略', actor(req).id);
          results.push({ index, name: input.name, ok: true, id: result.rows[0].id });
        } else {
          results.push({ index, name: input.name, ok: false, skipped: true, error: '同作用域同名策略已存在' });
        }
      } catch (error) {
        results.push({ index, name: raw?.name || `导入策略 ${index + 1}`, ok: false, error: error.message, details: error.details || [] });
      }
    }
    if (client) await client.query('COMMIT');
    if (!dryRun) invalidatePolicyCache();
    audit(req, ACTIONS.POLICY_IMPORT, 'policy', null, dryRun ? '预览导入策略' : '导入策略', { count: list.length, results });
    res.json({ dry_run: dryRun, results });
  } catch (error) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    }
    handleError(res, error, 'import');
  } finally {
    client?.release();
  }
});

router.get('/policies/report', async (req, res) => {
  try {
    const range = String(req.query.range || '30d');
    const hours = range === '24h' ? 24 : range === '7d' ? 168 : range === '30d' ? 720 : 168;
    const since = new Date(Date.now() - hours * 3600 * 1000);
    const teams = req.policyTeamIds;
    const params = [since, ...(teams ? [teams] : [])];
    const teamFilter = teams ? 'AND team_id = ANY($2::int[])' : '';
    const [summary, topPolicies, topClients, exemptions, appeals, approvals, logins] = await Promise.all([
      pool.query(
        `SELECT COUNT(*)::int AS hits, COUNT(*) FILTER (WHERE decision = 'block')::int AS blocked,
                COUNT(DISTINCT user_id)::int AS members, COUNT(DISTINCT policy_id)::int AS policies
           FROM policy_hits WHERE created_at >= $1 ${teamFilter}`,
        params
      ),
      pool.query(
        `SELECT policy_id, policy_name, COUNT(*)::int AS hits,
                COUNT(*) FILTER (WHERE decision = 'block')::int AS blocked
           FROM policy_hits WHERE created_at >= $1 ${teamFilter}
           GROUP BY policy_id, policy_name ORDER BY hits DESC LIMIT 20`,
        params
      ),
      pool.query(
        `SELECT request_source, COUNT(*)::int AS hits
           FROM policy_hits WHERE created_at >= $1 ${teamFilter}
           GROUP BY request_source ORDER BY hits DESC LIMIT 20`,
        params
      ),
      pool.query(
        `SELECT COUNT(*)::int AS active FROM policy_exemptions e WHERE e.status = 'active'
          ${teams ? `AND (((e.subject_type = 'user' AND e.subject_id IN (SELECT id FROM users WHERE team_id = ANY($1::int[]))) OR (e.subject_type = 'team' AND e.subject_id = ANY($1::int[])) OR (e.subject_type = 'api_key' AND e.subject_id IN (SELECT ak.id FROM api_keys ak JOIN users au ON au.id = ak.user_id WHERE au.team_id = ANY($1::int[])))))` : ''}`,
        teams ? [teams] : []
      ),
      pool.query(
        `SELECT status, COUNT(*)::int AS count FROM policy_appeals a
          ${teams ? 'LEFT JOIN users u ON u.id = a.user_id' : ''}
          ${teams ? 'WHERE u.team_id = ANY($1::int[])' : ''}
          GROUP BY status`,
        teams ? [teams] : []
      ),
      pool.query(
        `SELECT status, COUNT(*)::int AS count FROM policy_approvals a
          ${teams ? "WHERE (a.payload->>'team_id')::int = ANY($1::int[])" : ''}
          GROUP BY status`,
        teams ? [teams] : []
      ),
      pool.query(
        `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE success)::int AS success,
                COUNT(*) FILTER (WHERE NOT success)::int AS failed
           FROM login_events e
           ${teams
             ? 'WHERE e.user_id IN (SELECT id FROM users WHERE team_id = ANY($1::int[])) AND e.created_at >= $2'
             : 'WHERE e.created_at >= $1'}`,
        teams ? [teams, since] : [since]
      ),
    ]);
    const report = {
      generated_at: new Date().toISOString(),
      range: { from: since.toISOString(), to: new Date().toISOString() },
      summary: summary.rows[0],
      top_policies: topPolicies.rows,
      top_clients: topClients.rows.map(row => ({ ...row, label: sourceLabel(row.request_source) })),
      exemptions: exemptions.rows[0],
      appeals: appeals.rows,
      approvals: approvals.rows,
      logins: logins.rows[0],
    };
    if (req.query.format === 'csv') {
      const lines = [
        'metric,value',
        `generated_at,${report.generated_at}`,
        `hits,${report.summary.hits || 0}`,
        `blocked,${report.summary.blocked || 0}`,
        `members,${report.summary.members || 0}`,
        `policies,${report.summary.policies || 0}`,
        `active_exemptions,${report.exemptions.active || 0}`,
        `login_total,${report.logins.total || 0}`,
        `login_failed,${report.logins.failed || 0}`,
      ];
      res.type('text/csv').send(lines.join('\n'));
      return;
    }
    res.json(report);
  } catch (error) {
    handleError(res, error, 'report');
  }
});

router.get('/policies/analytics', async (req, res) => {
  try {
    const range = String(req.query.range || '7d');
    const hours = range === '24h' ? 24 : range === '30d' ? 720 : 168;
    const from = req.query.from ? new Date(req.query.from) : new Date(Date.now() - hours * 3600 * 1000);
    const to = req.query.to ? new Date(req.query.to) : new Date();
    const result = await metrics.analytics({
      from, to, groupBy: String(req.query.group_by || 'policy'),
      limit: Number(req.query.limit) || 50,
      teamIds: req.policyTeamIds,
    });
    res.json(result);
  } catch (error) {
    handleError(res, error, 'analytics');
  }
});

router.get('/policies/metrics', async (req, res) => {
  if (!requireGlobalPolicyAdmin(req, res)) return;
  try {
    res.type('text/plain; version=0.0.4').send(await metrics.prometheusText());
  } catch (error) {
    handleError(res, error, 'metrics');
  }
});

router.post('/policies/:id/publish', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const current = await pool.query('SELECT * FROM access_policies WHERE id = $1', [id]);
    if (!current.rows.length) return res.status(404).json({ error: '策略不存在' });
    if (!await canWritePolicy(req, current.rows[0])) return res.status(403).json({ error: '无权发布该策略' });
    let teamId = null;
    if (current.rows[0].scope_type === 'team') teamId = current.rows[0].scope_id;
    if (current.rows[0].scope_type === 'member') {
      const member = await pool.query('SELECT team_id FROM users WHERE id = $1', [current.rows[0].scope_id]);
      teamId = member.rows[0]?.team_id || null;
    }
    const settings = resolveSettings(await getPolicySnapshot(), teamId);
    if (settings.require_approval_for_publish) {
      const approval = await createApproval(pool, {
        kind: 'change', policyId: id, requestedBy: actor(req).id || null,
        payload: { action: 'publish', policy_id: id, team_id: teamId },
        preview: { name: current.rows[0].name, status: current.rows[0].status },
      });
      audit(req, ACTIONS.POLICY_PUBLISH, 'policy', id, `提交发布审批「${current.rows[0].name}」`, { approval_id: approval.id });
      return res.status(202).json({ pending_approval: true, approval_id: approval.id });
    }
    const result = await pool.query(
      `UPDATE access_policies SET status = 'published', archived_at = NULL, updated_by = $2, updated_at = NOW()
        WHERE id = $1 RETURNING *`,
      [id, actor(req).id || null]
    );
    await saveVersion(pool, result.rows[0], '发布策略', actor(req).id);
    invalidatePolicyCache();
    audit(req, ACTIONS.POLICY_PUBLISH, 'policy', id, `发布策略「${result.rows[0].name}」`);
    res.json(result.rows[0]);
  } catch (error) {
    handleError(res, error, 'publish');
  }
});

router.post('/policies/:id/unpublish', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await pool.query('SELECT * FROM access_policies WHERE id = $1', [id]);
    if (!existing.rows.length) return res.status(404).json({ error: '策略不存在' });
    if (!await canWritePolicy(req, existing.rows[0])) return res.status(403).json({ error: '无权修改该策略' });
    const result = await pool.query(
      `UPDATE access_policies SET status = 'draft', updated_by = $2, updated_at = NOW()
        WHERE id = $1 RETURNING *`,
      [id, actor(req).id || null]
    );
    if (!result.rows.length) return res.status(404).json({ error: '策略不存在' });
    await saveVersion(pool, result.rows[0], '转为草稿', actor(req).id);
    invalidatePolicyCache();
    audit(req, ACTIONS.POLICY_UPDATE, 'policy', id, `策略转为草稿「${result.rows[0].name}」`);
    res.json(result.rows[0]);
  } catch (error) {
    handleError(res, error, 'unpublish');
  }
});

router.post('/policies/:id/archive', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await pool.query('SELECT * FROM access_policies WHERE id = $1', [id]);
    if (!existing.rows.length) return res.status(404).json({ error: '策略不存在' });
    if (!await canWritePolicy(req, existing.rows[0])) return res.status(403).json({ error: '无权归档该策略' });
    const result = await pool.query(
      `UPDATE access_policies SET status = 'archived', archived_at = NOW(), updated_by = $2, updated_at = NOW()
        WHERE id = $1 RETURNING *`,
      [id, actor(req).id || null]
    );
    if (!result.rows.length) return res.status(404).json({ error: '策略不存在' });
    await saveVersion(pool, result.rows[0], '归档策略', actor(req).id);
    invalidatePolicyCache();
    audit(req, ACTIONS.POLICY_UPDATE, 'policy', id, `归档策略「${result.rows[0].name}」`);
    res.json(result.rows[0]);
  } catch (error) {
    handleError(res, error, 'archive');
  }
});

router.post('/policies/:id/rollback/:version', async (req, res) => {
  try {
    const current = await pool.query('SELECT * FROM access_policies WHERE id = $1', [Number(req.params.id)]);
    if (!current.rows.length) return res.status(404).json({ error: '策略不存在' });
    if (!await canWritePolicy(req, current.rows[0])) return res.status(403).json({ error: '无权回滚该策略' });
    const policy = await rollbackToVersion({
      policyId: Number(req.params.id),
      version: Number(req.params.version),
      userId: actor(req).id || null,
      changeSummary: `回滚到版本 ${req.params.version}`,
    });
    invalidatePolicyCache();
    audit(req, ACTIONS.POLICY_ROLLBACK, 'policy', policy.id, `回滚策略「${policy.name}」`, { version: req.params.version });
    res.json(policy);
  } catch (error) {
    handleError(res, error, 'rollback');
  }
});

router.get('/policies/:id/versions', async (req, res) => {
  try {
    const target = await pool.query('SELECT * FROM access_policies WHERE id = $1', [Number(req.params.id)]);
    if (!target.rows.length) return res.status(404).json({ error: '策略不存在' });
    if (!await canReadPolicy(req, target.rows[0])) return res.status(403).json({ error: '无权访问该策略' });
    res.json(await listVersions(pool, Number(req.params.id)));
  } catch (error) {
    handleError(res, error, 'versions');
  }
});

router.get('/policies/:id/diff', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const policy = await pool.query('SELECT * FROM access_policies WHERE id = $1', [id]);
    if (!policy.rows.length) return res.status(404).json({ error: '策略不存在' });
    if (!await canReadPolicy(req, policy.rows[0])) return res.status(403).json({ error: '无权访问该策略' });
    const toVersion = Number(req.query.to) || Number(policy.rows[0].version);
    const fromVersion = Number(req.query.from);
    const from = fromVersion ? (await getVersion(pool, id, fromVersion))?.snapshot : null;
    const to = toVersion === Number(policy.rows[0].version)
      ? policy.rows[0]
      : (await getVersion(pool, id, toVersion))?.snapshot;
    if (!to) return res.status(404).json({ error: '版本不存在' });
    res.json({ from: fromVersion || null, to: toVersion, diff: diffSnapshots(from, to) });
  } catch (error) {
    handleError(res, error, 'diff');
  }
});

router.post('/policies/preview', async (req, res) => {
  try {
    const draft = normalizePolicyInput({ ...(req.body?.policy || {}), name: req.body?.policy?.name || '预览策略' });
    const sample = req.body?.sample || {};
    const compiled = compilePolicy({ ...draft, id: 0, _compiled: null });
    const now = sample.at ? new Date(sample.at) : new Date();
    const ctx = {
      identity: {
        harness: sample.client || 'claude_code',
        protocol: sample.protocol || 'anthropic',
        method: sample.method || 'POST',
        path: sample.path || '/v1/messages',
        stream: sample.stream === true,
        userAgent: sample.user_agent || '',
      },
      request: {
        model: sample.model || 'claude-fable-5',
        modelCandidates: sample.models || [sample.model || 'claude-fable-5'],
        maxTokens: sample.max_tokens ?? null,
        messageCount: sample.message_count ?? 1,
        bodyBytes: sample.body_bytes ?? 0,
        tools: sample.tools || [],
        mcpServers: sample.mcp_servers || [],
        imageCount: sample.image_count ?? 0,
        hasAttachments: sample.has_attachments === true,
        providerId: sample.provider || null,
        providerCandidates: sample.providers || [],
      },
      semantics: { type: sample.semantics || 'primary' },
      session: sample.session || {},
      actor: {
        userId: sample.user_id || 1,
        teamId: sample.team_id || 1,
        keyId: sample.api_key_id || 1,
        keyName: sample.api_key_name || '',
        keyCreatedAt: sample.api_key_created_at || null,
        keyShared: sample.api_key_shared === true,
        isAdmin: sample.admin === true,
        tags: sample.tags || [],
        oauthClientId: sample.oauth_client || null,
      },
      network: { ip: sample.ip || '127.0.0.1' },
      now,
      getPromptCorpus: () => String(sample.prompt || ''),
    };
    const result = await matchPolicy(compiled, ctx, {
      queryUsage: async () => Number(sample.usage_value || 0),
    });
    res.json({ match: result.match, reasons: result.reasons, decision: draft });
  } catch (error) {
    handleError(res, error, 'preview');
  }
});

router.get('/policies/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const [policy, versions, hits] = await Promise.all([
      pool.query('SELECT * FROM access_policies WHERE id = $1', [id]),
      pool.query('SELECT id, version, change_summary, changed_by, created_at FROM policy_versions WHERE policy_id = $1 ORDER BY version DESC LIMIT 50', [id]),
      pool.query(`SELECT h.*, u.username FROM policy_hits h LEFT JOIN users u ON u.id = h.user_id
        WHERE h.policy_id = $1 ORDER BY h.created_at DESC LIMIT 50`, [id]),
    ]);
    if (!policy.rows.length) return res.status(404).json({ error: '策略不存在' });
    if (!await canReadPolicy(req, policy.rows[0])) return res.status(403).json({ error: '无权访问该策略' });
    res.json({ policy: policy.rows[0], versions: versions.rows, recent_hits: hits.rows });
  } catch (error) {
    handleError(res, error, 'detail');
  }
});

router.post('/policies', async (req, res) => {
  const client = await pool.connect();
  try {
    const input = normalizePolicyInput(req.body || {});
    await ensureScope(input.scope_type, input.scope_id);
    if (!await ensureScopeAllowed(req, input.scope_type, input.scope_id, { write: true })) {
      return res.status(403).json({ error: '无权在该作用域创建策略' });
    }
    if (input.scope_type !== 'global') {
      const teamId = input.scope_type === 'team'
        ? input.scope_id
        : (await pool.query('SELECT team_id FROM users WHERE id = $1', [input.scope_id])).rows[0]?.team_id;
      if (teamId) {
        const [limit, count] = await Promise.all([teamPolicyLimit(teamId), countTeamPolicies(teamId)]);
        if (count >= limit) return res.status(409).json({ error: `该 Team 策略数量已达上限 ${limit}`, code: 'policy_limit_exceeded' });
      }
    }
    await client.query('BEGIN');
    const result = await client.query(
      `INSERT INTO access_policies (
        name, description, scope_type, scope_id, effect, action, action_options, ladder,
        priority, category, conditions, status, version, group_id, tags, rollout_percent,
        status_code, message_template, notify_channels, starts_at, ends_at, bypass_until, enabled,
        created_by, updated_by
      ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11::jsonb,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20,$21,$22,$23,$24,$24)
      RETURNING *`,
      [
        input.name, input.description, input.scope_type, input.scope_id, input.effect, input.action,
        JSON.stringify(input.action_options || {}), JSON.stringify(input.ladder || []),
        input.priority, input.category, JSON.stringify(input.conditions || {}), input.status,
        input.version || 1, input.group_id || null, input.tags || [], input.rollout_percent,
        input.status_code, input.message_template, JSON.stringify(input.notify_channels || {}),
        input.starts_at, input.ends_at, input.bypass_until, input.enabled,
        actor(req).id || null,
      ]
    );
    const policy = result.rows[0];
    if (input.auto_publish_at !== undefined) {
      await client.query('UPDATE access_policies SET auto_publish_at = $2 WHERE id = $1', [policy.id, input.auto_publish_at]);
      policy.auto_publish_at = input.auto_publish_at;
    }
    await saveVersion(client, policy, '创建策略', actor(req).id);
    await client.query('COMMIT');
    invalidatePolicyCache();
    audit(req, ACTIONS.POLICY_CREATE, 'policy', policy.id, `创建策略「${policy.name}」`, { policy });
    res.json(policy);
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    handleError(res, error, 'create');
  } finally {
    client.release();
  }
});

router.put('/policies/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    const existing = await client.query('SELECT * FROM access_policies WHERE id = $1 FOR UPDATE', [id]);
    if (!existing.rows.length) return res.status(404).json({ error: '策略不存在' });
    const current = existing.rows[0];
    if (!await canWritePolicy(req, current)) return res.status(403).json({ error: '无权修改该策略' });
    const merged = {
      ...current,
      ...req.body,
      conditions: req.body.conditions !== undefined ? req.body.conditions : current.conditions,
      scope_type: req.body.scope_type !== undefined ? req.body.scope_type : current.scope_type,
      scope_id: req.body.scope_id !== undefined ? req.body.scope_id : current.scope_id,
    };
    const input = normalizePolicyInput(merged);
    await ensureScope(input.scope_type, input.scope_id);
    if (!await ensureScopeAllowed(req, input.scope_type, input.scope_id, { write: true })) {
      return res.status(403).json({ error: '无权在该作用域修改策略' });
    }
    const nextVersion = Number(current.version) + 1;
    await client.query('BEGIN');
    const result = await client.query(
      `UPDATE access_policies SET
        name=$1, description=$2, scope_type=$3, scope_id=$4, effect=$5, action=$6,
        action_options=$7::jsonb, ladder=$8::jsonb, priority=$9, category=$10,
        conditions=$11::jsonb, status=$12, version=$13, group_id=$14, tags=$15,
        rollout_percent=$16, status_code=$17, message_template=$18, notify_channels=$19::jsonb,
        starts_at=$20, ends_at=$21, bypass_until=$22, enabled=$23, updated_by=$24,
        updated_at=NOW()
       WHERE id=$25 RETURNING *`,
      [
        input.name, input.description, input.scope_type, input.scope_id, input.effect, input.action,
        JSON.stringify(input.action_options || {}), JSON.stringify(input.ladder || []),
        input.priority, input.category, JSON.stringify(input.conditions || {}), input.status,
        nextVersion, input.group_id || null, input.tags || [], input.rollout_percent,
        input.status_code, input.message_template, JSON.stringify(input.notify_channels || {}),
        input.starts_at, input.ends_at, input.bypass_until, input.enabled, actor(req).id || null, id,
      ]
    );
    const policy = result.rows[0];
    if (input.auto_publish_at !== undefined) {
      await client.query('UPDATE access_policies SET auto_publish_at = $2 WHERE id = $1', [policy.id, input.auto_publish_at]);
      policy.auto_publish_at = input.auto_publish_at;
    }
    await saveVersion(client, policy, '更新策略', actor(req).id);
    await client.query('COMMIT');
    invalidatePolicyCache();
    audit(req, ACTIONS.POLICY_UPDATE, 'policy', id, `更新策略「${policy.name}」`, { policy, before: current });
    res.json(policy);
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    handleError(res, error, 'update');
  } finally {
    client.release();
  }
});

router.delete('/policies/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await pool.query('SELECT * FROM access_policies WHERE id = $1', [id]);
    if (!existing.rows.length) return res.status(404).json({ error: '策略不存在' });
    const policy = existing.rows[0];
    if (!await canWritePolicy(req, policy)) return res.status(403).json({ error: '无权删除该策略' });
    let teamId = null;
    if (policy.scope_type === 'team') teamId = policy.scope_id;
    if (policy.scope_type === 'member') {
      const member = await pool.query('SELECT team_id FROM users WHERE id = $1', [policy.scope_id]);
      teamId = member.rows[0]?.team_id || null;
    }
    const settings = resolveSettings(await getPolicySnapshot(), teamId);
    if (settings.require_approval_for_delete) {
      const approval = await createApproval(pool, {
        kind: 'change', policyId: id, requestedBy: actor(req).id || null,
        payload: { action: 'delete', policy_id: id, team_id: teamId },
        preview: { name: policy.name, scope_type: policy.scope_type },
      });
      audit(req, ACTIONS.POLICY_DELETE, 'policy', id, `提交删除审批「${policy.name}」`, { approval_id: approval.id });
      return res.status(202).json({ pending_approval: true, approval_id: approval.id });
    }
    const result = await pool.query('DELETE FROM access_policies WHERE id = $1 RETURNING *', [id]);
    invalidatePolicyCache();
    audit(req, ACTIONS.POLICY_DELETE, 'policy', id, `删除策略「${result.rows[0].name}」`, { policy: result.rows[0] });
    res.json({ success: true });
  } catch (error) {
    handleError(res, error, 'delete');
  }
});

router.post('/policies/bulk', async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];
    const operation = String(req.body?.operation || '');
    if (!ids.length) return res.status(400).json({ error: '缺少策略 ID' });
    if (req.policyTeamIds) {
      const targets = await pool.query('SELECT * FROM access_policies WHERE id = ANY($1)', [ids]);
      for (const target of targets.rows) {
        if (!await canWritePolicy(req, target)) return res.status(403).json({ error: `无权操作策略「${target.name}」` });
      }
    }
    let result;
    if (operation === 'enable' || operation === 'disable') {
      result = await pool.query('UPDATE access_policies SET enabled = $1, updated_at = NOW() WHERE id = ANY($2) RETURNING id', [operation === 'enable', ids]);
    } else if (operation === 'delete') {
      result = await pool.query('DELETE FROM access_policies WHERE id = ANY($1) RETURNING id', [ids]);
    } else if (operation === 'priority') {
      const priority = Math.min(1000, Math.max(0, Number(req.body?.priority) || 100));
      result = await pool.query('UPDATE access_policies SET priority = $1, updated_at = NOW() WHERE id = ANY($2) RETURNING id', [priority, ids]);
    } else {
      return res.status(400).json({ error: '不支持的操作' });
    }
    invalidatePolicyCache();
    audit(req, ACTIONS.POLICY_BULK, 'policy', null, `批量${operation}策略`, { ids, operation });
    res.json({ success: true, affected: result.rowCount });
  } catch (error) {
    handleError(res, error, 'bulk');
  }
});

router.post('/policies/:id/duplicate', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const source = await pool.query('SELECT * FROM access_policies WHERE id = $1', [id]);
    if (!source.rows.length) return res.status(404).json({ error: '策略不存在' });
    const row = source.rows[0];
    if (!await canWritePolicy(req, row)) return res.status(403).json({ error: '无权复制该策略' });
    const result = await pool.query(
      `INSERT INTO access_policies (
        name, description, scope_type, scope_id, effect, action, action_options, ladder,
        priority, category, conditions, status, version, group_id, tags, rollout_percent,
        status_code, message_template, notify_channels, starts_at, ends_at, enabled, created_by, updated_by
      ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11::jsonb,$12,1,$13,$14,$15,$16,$17,$18::jsonb,$19,$20,$21,$22,$22)
      RETURNING *`,
      [
        `${row.name}（副本）`, row.description, row.scope_type, row.scope_id, row.effect, row.action,
        JSON.stringify(row.action_options || {}), JSON.stringify(row.ladder || []), row.priority,
        row.category, JSON.stringify(row.conditions || {}), 'draft', row.group_id, row.tags,
        row.rollout_percent, row.status_code, row.message_template, JSON.stringify(row.notify_channels || {}),
        row.starts_at, row.ends_at, false, actor(req).id || null,
      ]
    );
    invalidatePolicyCache();
    audit(req, ACTIONS.POLICY_CREATE, 'policy', result.rows[0].id, `复制策略「${row.name}」`, { source_id: id });
    res.json(result.rows[0]);
  } catch (error) {
    handleError(res, error, 'duplicate');
  }
});

router.post('/policies/from-template', async (req, res) => {
  try {
    const template = getTemplate(String(req.body?.key || ''));
    if (!template) return res.status(404).json({ error: '模板不存在' });
    const scopeType = req.body?.scope_type || template.scope_type || 'team';
    const scopeId = scopeType === 'global' ? null : Number(req.body?.scope_id);
    if (scopeType !== 'global' && !scopeId) return res.status(400).json({ error: '请选择 Team 或成员' });
    const input = normalizePolicyInput({
      ...template,
      name: String(req.body?.name || template.name).slice(0, 120),
      scope_type: scopeType,
      scope_id: scopeId,
      status: 'published',
      enabled: true,
    });
    await ensureScope(input.scope_type, input.scope_id);
    if (!await ensureScopeAllowed(req, input.scope_type, input.scope_id, { write: true })) {
      return res.status(403).json({ error: '无权在该作用域创建策略' });
    }
    const result = await pool.query(
      `INSERT INTO access_policies (
        name, description, scope_type, scope_id, effect, action, action_options, ladder,
        priority, category, conditions, status, version, tags, rollout_percent,
        status_code, message_template, notify_channels, enabled, created_by, updated_by
      ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11::jsonb,$12,1,$13,$14,$15,$16,$17::jsonb,$18,$19,$19)
      RETURNING *`,
      [
        input.name, input.description, input.scope_type, input.scope_id, input.effect, input.action,
        JSON.stringify(input.action_options || {}), JSON.stringify(input.ladder || []),
        input.priority, input.category, JSON.stringify(input.conditions || {}), input.status,
        input.tags || [], input.rollout_percent, input.status_code, input.message_template,
        JSON.stringify(input.notify_channels || {}), input.enabled, actor(req).id || null,
      ]
    );
    if (template.settings?.allowlist_dimensions && input.scope_type === 'team') {
      const current = await pool.query('SELECT allowlist_dimensions FROM policy_settings WHERE team_id = $1', [input.scope_id]);
      const dimensions = new Set([...(current.rows[0]?.allowlist_dimensions || []), ...template.settings.allowlist_dimensions]);
      await upsertSettings(input.scope_id, { allowlist_dimensions: [...dimensions] });
    }
    invalidatePolicyCache();
    audit(req, ACTIONS.POLICY_CREATE, 'policy', result.rows[0].id, `从模板创建策略「${result.rows[0].name}」`, { template: template.key });
    res.json(result.rows[0]);
  } catch (error) {
    handleError(res, error, 'from-template');
  }
});

router.get('/policy-hits', async (req, res) => {
  try {
    const { page, limit, offset } = parsePagination(req, 50);
    const params = [];
    const where = [];
    if (req.policyTeamIds) {
      params.push(req.policyTeamIds);
      where.push(`h.team_id = ANY($${params.length}::int[])`);
    }
    const add = (column, value) => { params.push(value); where.push(`${column} = $${params.length}`); };
    if (req.query.policy_id) add('h.policy_id', Number(req.query.policy_id));
    if (req.query.user_id) add('h.user_id', Number(req.query.user_id));
    if (req.query.team_id) add('h.team_id', Number(req.query.team_id));
    if (req.query.request_source) add('h.request_source', req.query.request_source);
    if (req.query.action) add('h.action', req.query.action);
    if (req.query.effect) add('h.effect', req.query.effect);
    if (req.query.decision) add('h.decision', req.query.decision);
    if (req.query.from) { params.push(new Date(req.query.from)); where.push(`h.created_at >= $${params.length}`); }
    if (req.query.to) { params.push(new Date(req.query.to)); where.push(`h.created_at <= $${params.length}`); }
    if (req.query.q) { params.push(`%${req.query.q}%`); where.push(`(u.username ILIKE $${params.length} OR h.policy_name ILIKE $${params.length})`); }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [items, total] = await Promise.all([
      pool.query(`SELECT h.*, u.username, t.name AS team_name
        FROM policy_hits h
        LEFT JOIN users u ON u.id = h.user_id
        LEFT JOIN teams t ON t.id = h.team_id
        ${whereSql}
        ORDER BY h.created_at DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]),
      pool.query(`SELECT COUNT(*)::int AS total FROM policy_hits h LEFT JOIN users u ON u.id = h.user_id ${whereSql}`, params),
    ]);
    res.json({ items: items.rows, total: total.rows[0].total, page, limit });
  } catch (error) {
    handleError(res, error, 'hits');
  }
});

router.get('/policy-hits/stream', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  res.write(`event: ready\ndata: {"ok":true}\n\n`);
  const unsubscribe = subscribe(event => {
    if (req.policyTeamIds && !req.policyTeamIds.includes(Number(event.team_id))) return;
    try { res.write(`event: hit\ndata: ${JSON.stringify(event)}\n\n`); } catch (_) { /* ignore */ }
  });
  const keepAlive = setInterval(() => {
    try { res.write(': keep-alive\n\n'); } catch (_) { /* ignore */ }
  }, 25000);
  keepAlive.unref?.();
  req.on('close', () => {
    clearInterval(keepAlive);
    unsubscribe();
    res.end();
  });
});

router.get('/policy-hits/:id', async (req, res) => {
  try {
    const result = await pool.query(`SELECT h.*, u.username FROM policy_hits h LEFT JOIN users u ON u.id = h.user_id WHERE h.id = $1`, [Number(req.params.id)]);
    if (!result.rows.length) return res.status(404).json({ error: '记录不存在' });
    res.json(result.rows[0]);
  } catch (error) {
    handleError(res, error, 'hit-detail');
  }
});

module.exports = router;
