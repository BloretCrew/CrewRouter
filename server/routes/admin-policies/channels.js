'use strict';
const express = require('express');
const router = express.Router();
const { pool, Logger, requireAuth, requireAdmin, requireTeamAdminEdition, logAction, ACTIONS, normalizePolicyInput, normalizePolicySettingsInput, PolicyValidationError, compilePolicy, matchPolicy, getPolicySnapshot, invalidatePolicyCache, resolveSettings, applicablePolicies, activeExemptions, normalizeSettings, DEFAULT_SETTINGS, listTemplates, getTemplate, listVersions, getVersion, diffSnapshots, rollbackToVersion, saveVersion, detectConflicts, simulatePolicy, simulatePolicyById, createApproval, listApprovals, decideApproval, channels, metrics, subscribe, invalidateAlertConfigCache, suspensionState, suspendUser, resumeUser, invalidateSuspensionCache, recordHit, sourceLabel, requirePolicyAccess, requireGlobalPolicyAdmin, policyScopePredicate, policyTeamId, canWritePolicy, canReadPolicy, ensureScopeAllowed, canAccessSubject, actor, audit, parsePagination, handleError, ensureScope, teamPolicyLimit, countTeamPolicies, policyMessage, upsertSettings, invalidateUserKeyCache, notifyMemberAsync } = require('./shared');

router.use(['/policy-channels', '/policy-alert-rules'], (req, res, next) => {
  if (!requireGlobalPolicyAdmin(req, res)) return;
  next();
});

router.use(['/policy-channels', '/policy-alert-rules'], (req, res, next) => {
  if (!requireGlobalPolicyAdmin(req, res)) return;
  next();
});

router.get('/policy-channels', async (req, res) => {
  try {
    res.json(await channels.listChannels(pool));
  } catch (error) {
    handleError(res, error, 'channels');
  }
});

router.post('/policy-channels', async (req, res) => {
  try {
    const channel = await channels.createChannel(pool, req.body || {}, actor(req).id);
    invalidateAlertConfigCache();
    audit(req, ACTIONS.POLICY_CHANNEL_UPDATE, 'policy_channel', channel.id, `创建告警渠道「${channel.name}」`);
    res.json(channel);
  } catch (error) {
    handleError(res, error, 'channel-create');
  }
});

router.put('/policy-channels/:id', async (req, res) => {
  try {
    const channel = await channels.updateChannel(pool, Number(req.params.id), req.body || {});
    invalidateAlertConfigCache();
    audit(req, ACTIONS.POLICY_CHANNEL_UPDATE, 'policy_channel', channel.id, `更新告警渠道「${channel.name}」`);
    res.json(channel);
  } catch (error) {
    handleError(res, error, 'channel-update');
  }
});

router.delete('/policy-channels/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM policy_channels WHERE id = $1', [Number(req.params.id)]);
    invalidateAlertConfigCache();
    audit(req, ACTIONS.POLICY_CHANNEL_UPDATE, 'policy_channel', req.params.id, '删除告警渠道');
    res.json({ success: true });
  } catch (error) {
    handleError(res, error, 'channel-delete');
  }
});

router.post('/policy-channels/:id/test', async (req, res) => {
  try {
    res.json(await channels.testChannel(pool, Number(req.params.id)));
  } catch (error) {
    handleError(res, error, 'channel-test');
  }
});

router.get('/policy-alert-rules', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM policy_alert_rules ORDER BY id DESC');
    res.json(result.rows);
  } catch (error) {
    handleError(res, error, 'alert-rules');
  }
});

router.post('/policy-alert-rules', async (req, res) => {
  try {
    const input = req.body || {};
    const result = await pool.query(
      `INSERT INTO policy_alert_rules (name, event_type, severity, channel_ids, aggregate_window_seconds, silence_window_seconds, template, enabled, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [
        String(input.name || '告警规则').slice(0, 80),
        String(input.event_type || 'hit').slice(0, 32),
        ['info', 'warning', 'critical'].includes(input.severity) ? input.severity : 'warning',
        Array.isArray(input.channel_ids) ? input.channel_ids.map(Number).filter(Number.isInteger) : [],
        Math.max(30, Number(input.aggregate_window_seconds) || 300),
        Math.max(30, Number(input.silence_window_seconds) || 300),
        String(input.template || '').slice(0, 2000),
        input.enabled !== false,
        actor(req).id || null,
      ]
    );
    invalidateAlertConfigCache();
    audit(req, ACTIONS.POLICY_CHANNEL_UPDATE, 'policy_alert_rule', result.rows[0].id, `创建告警规则「${result.rows[0].name}」`);
    res.json(result.rows[0]);
  } catch (error) {
    handleError(res, error, 'alert-rule-create');
  }
});

router.put('/policy-alert-rules/:id', async (req, res) => {
  try {
    const input = req.body || {};
    const result = await pool.query(
      `UPDATE policy_alert_rules SET name = COALESCE($2, name), event_type = COALESCE($3, event_type),
         severity = COALESCE($4, severity), channel_ids = COALESCE($5, channel_ids),
         aggregate_window_seconds = COALESCE($6, aggregate_window_seconds),
         silence_window_seconds = COALESCE($7, silence_window_seconds),
         template = COALESCE($8, template), enabled = COALESCE($9, enabled)
       WHERE id = $1 RETURNING *`,
      [
        Number(req.params.id), input.name, input.event_type, input.severity,
        Array.isArray(input.channel_ids) ? input.channel_ids.map(Number).filter(Number.isInteger) : null,
        input.aggregate_window_seconds != null ? Math.max(30, Number(input.aggregate_window_seconds)) : null,
        input.silence_window_seconds != null ? Math.max(30, Number(input.silence_window_seconds)) : null,
        input.template, input.enabled != null ? input.enabled !== false : null,
      ]
    );
    if (!result.rows.length) return res.status(404).json({ error: '规则不存在' });
    invalidateAlertConfigCache();
    res.json(result.rows[0]);
  } catch (error) {
    handleError(res, error, 'alert-rule-update');
  }
});

router.delete('/policy-alert-rules/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM policy_alert_rules WHERE id = $1', [Number(req.params.id)]);
    invalidateAlertConfigCache();
    res.json({ success: true });
  } catch (error) {
    handleError(res, error, 'alert-rule-delete');
  }
});

module.exports = router;
