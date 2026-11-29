'use strict';
const express = require('express');
const router = express.Router();
const { pool, Logger, requireAuth, requireAdmin, requireTeamAdminEdition, logAction, ACTIONS, normalizePolicyInput, normalizePolicySettingsInput, PolicyValidationError, compilePolicy, matchPolicy, getPolicySnapshot, invalidatePolicyCache, resolveSettings, applicablePolicies, activeExemptions, normalizeSettings, DEFAULT_SETTINGS, listTemplates, getTemplate, listVersions, getVersion, diffSnapshots, rollbackToVersion, saveVersion, detectConflicts, simulatePolicy, simulatePolicyById, createApproval, listApprovals, decideApproval, channels, metrics, subscribe, invalidateAlertConfigCache, suspensionState, suspendUser, resumeUser, invalidateSuspensionCache, recordHit, sourceLabel, requirePolicyAccess, requireGlobalPolicyAdmin, policyScopePredicate, policyTeamId, canWritePolicy, canReadPolicy, ensureScopeAllowed, canAccessSubject, actor, audit, parsePagination, handleError, ensureScope, teamPolicyLimit, countTeamPolicies, policyMessage, upsertSettings, invalidateUserKeyCache, notifyMemberAsync } = require('./shared');

router.get('/policy-settings', async (req, res) => {
  try {
    let teamId = req.query.team_id != null ? Number(req.query.team_id) : null;
    if (req.policyTeamIds) {
      if (teamId == null) teamId = req.policyTeamIds[0] || null;
      else if (!req.policyTeamIds.includes(teamId)) return res.status(403).json({ error: '无权访问该 Team 设置' });
    }
    const result = await pool.query(
      `SELECT * FROM policy_settings WHERE ${teamId == null ? 'team_id IS NULL' : 'team_id = $1'}`,
      teamId == null ? [] : [teamId]
    );
    const global = await pool.query('SELECT * FROM policy_settings WHERE team_id IS NULL');
    res.json({
      global: normalizeSettings(global.rows[0]),
      team: result.rows[0] ? { ...normalizeSettings(result.rows[0]), team_id: result.rows[0].team_id } : null,
    });
  } catch (error) {
    handleError(res, error, 'settings');
  }
});

router.put('/policy-settings', async (req, res) => {
  try {
    const teamId = req.body?.team_id != null ? Number(req.body.team_id) : null;
    if (req.policyTeamIds) {
      if (teamId == null) return res.status(403).json({ error: 'Team 管理员只能修改所属 Team 设置' });
      if (!req.policyTeamIds.includes(teamId)) return res.status(403).json({ error: '无权修改该 Team 设置' });
    }
    const input = normalizePolicySettingsInput(req.body || {});
    // 局部保存：未提交的字段保持原值，避免把紧急开关/审批开关等重置。
    for (const key of ['kill_switch', 'kill_switch_until', 'require_approval_for_publish', 'require_approval_for_delete', 'alert_email_enabled', 'alert_email_to', 'metrics_retention_days', 'max_policies_per_team']) {
      if (req.body?.[key] === undefined) delete input[key];
    }
    await upsertSettings(teamId, input, actor(req).id);
    invalidatePolicyCache();
    audit(req, ACTIONS.POLICY_SETTINGS, 'policy_settings', teamId, '更新策略设置', input);
    res.json({ success: true, settings: { ...DEFAULT_SETTINGS, ...input } });
  } catch (error) {
    handleError(res, error, 'settings-update');
  }
});

router.post('/policy-settings/kill-switch', async (req, res) => {
  if (!requireGlobalPolicyAdmin(req, res)) return;
  try {
    const enabled = req.body?.enabled !== false;
    const until = req.body?.until ? new Date(req.body.until) : null;
    await upsertSettings(null, { kill_switch: enabled, kill_switch_until: until }, actor(req).id);
    invalidatePolicyCache();
    audit(req, ACTIONS.POLICY_KILL_SWITCH, 'policy_settings', null, `${enabled ? '开启' : '关闭'}策略紧急开关`, { until });
    res.json({ success: true, kill_switch: enabled, kill_switch_until: until });
  } catch (error) {
    handleError(res, error, 'kill-switch');
  }
});

router.get('/policy-clients', async (req, res) => {
  try {
    const range = req.query.range === '7d' ? '7 days' : '24 hours';
    const teams = req.policyTeamIds;
    const usageParams = [range];
    const hitParams = [range];
    let usageTeam = '';
    let hitTeam = '';
    if (teams) {
      usageParams.push(teams);
      hitParams.push(teams);
      usageTeam = 'AND uu.team_id = ANY($2::int[])';
      hitTeam = 'AND team_id = ANY($2::int[])';
    }
    const [usage, hits] = await Promise.all([
      pool.query(`SELECT u.request_source, COUNT(*)::int AS requests, SUM(u.tokens_used)::bigint AS tokens
        FROM usage_records u LEFT JOIN users uu ON uu.id = u.user_id
        WHERE u.created_at >= NOW() - $1::interval ${usageTeam}
        GROUP BY u.request_source`, usageParams),
      pool.query(`SELECT request_source, COUNT(*)::int AS hits,
          COUNT(*) FILTER (WHERE decision = 'block')::int AS blocked
        FROM policy_hits WHERE created_at >= NOW() - $1::interval ${hitTeam}
        GROUP BY request_source`, hitParams),
    ]);
    const map = new Map();
    for (const row of usage.rows) {
      map.set(row.request_source || 'unknown', { request_source: row.request_source || 'unknown', requests: Number(row.requests), tokens: Number(row.tokens || 0), hits: 0, blocked: 0 });
    }
    for (const row of hits.rows) {
      const key = row.request_source || 'unknown';
      const entry = map.get(key) || { request_source: key, requests: 0, tokens: 0, hits: 0, blocked: 0 };
      entry.hits = Number(row.hits);
      entry.blocked = Number(row.blocked);
      map.set(key, entry);
    }
    const items = [...map.values()].map(row => ({ ...row, label: sourceLabel(row.request_source) }));
    items.sort((a, b) => b.requests - a.requests);
    res.json({ items });
  } catch (error) {
    handleError(res, error, 'clients');
  }
});

module.exports = router;
