'use strict';
const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');

const Logger = require('../../logger');

const { requireAuth, requireAdmin } = require('../../middleware/auth');

const { requireTeamEdition } = require('../../utils/instance-edition');

const requireTeamAdminEdition = requireTeamEdition(() => require('../../utils/instance-edition').loadPersistedEdition(pool));

const { logAction, ACTIONS } = require('../../utils/audit-log');

const {
  normalizePolicyInput,
  normalizePolicySettingsInput,
  PolicyValidationError,
} = require('../../utils/policy/validation');

const { compilePolicy, matchPolicy } = require('../../utils/policy/matcher');

const {
  getPolicySnapshot,
  invalidatePolicyCache,
  resolveSettings,
  applicablePolicies,
  activeExemptions,
  normalizeSettings,
  DEFAULT_SETTINGS,
} = require('../../utils/policy/cache');

const { listTemplates, getTemplate } = require('../../utils/policy/templates');

const { listVersions, getVersion, diffSnapshots, rollbackToVersion, saveVersion } = require('../../utils/policy/versions');

const { detectConflicts } = require('../../utils/policy/conflicts');

const { simulatePolicy, simulatePolicyById } = require('../../utils/policy/simulations');

const {
  createApproval, listApprovals, decideApproval,
} = require('../../utils/policy/approvals');

const channels = require('../../utils/policy/channels');

const metrics = require('../../utils/policy/metrics');

const { subscribe } = require('../../utils/policy/events');

const { invalidateAlertConfigCache } = require('../../utils/policy/alerts');

const { suspensionState, suspendUser, resumeUser } = require('../../utils/policy/suspension');

const { invalidateSuspensionCache } = require('../../middleware/suspension-gate');

const { recordHit } = require('../../utils/policy/hit-recorder');

const { sourceLabel } = require('../../utils/request-source');

router.use(requireTeamAdminEdition);

router.use(requireAuth);

router.use(requirePolicyAccess);

router.use((req, res, next) => {
  if (req.policyReadOnly && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    return res.status(403).json({ error: '只读角色不能修改策略' });
  }
  next();
});

async function requirePolicyAccess(req, res, next) {
  try {
    const user = req.authUser || {};
    if (user.isAdmin === true) {
      req.policyTeamIds = null;
      req.policyReadOnly = false;
      return next();
    }
    if (!user.id) return res.status(401).json({ error: '请先登录' });
    const result = await pool.query(
      `SELECT team_id, role FROM user_teams WHERE user_id = $1 AND role IN ('owner','admin','viewer')`,
      [user.id]
    );
    const managers = result.rows.filter(row => row.role === 'owner' || row.role === 'admin').map(row => Number(row.team_id));
    const viewers = result.rows.filter(row => row.role === 'viewer').map(row => Number(row.team_id));
    const ids = managers.length ? managers : viewers;
    if (!ids.length) return res.status(403).json({ error: '无策略管理权限' });
    req.policyTeamIds = ids;
    req.policyReadOnly = managers.length === 0;
    return next();
  } catch (error) {
    return res.status(503).json({ error: '权限暂不可用' });
  }
}

function requireGlobalPolicyAdmin(req, res) {
  if (req.policyTeamIds) {
    res.status(403).json({ error: '该操作仅限全局管理员' });
    return false;
  }
  return true;
}

function policyScopePredicate(alias, req, params) {
  if (!req.policyTeamIds) return '';
  params.push(req.policyTeamIds);
  const n = params.length;
  return `(${alias}.scope_type = 'global' OR (${alias}.scope_type = 'team' AND ${alias}.scope_id = ANY($${n}::int[])) OR (${alias}.scope_type = 'member' AND ${alias}.scope_id IN (SELECT id FROM users WHERE team_id = ANY($${n}::int[]))))`;
}

async function policyTeamId(policy) {
  if (!policy) return null;
  if (policy.scope_type === 'team') return Number(policy.scope_id);
  if (policy.scope_type === 'member') {
    const result = await pool.query('SELECT team_id FROM users WHERE id = $1', [policy.scope_id]);
    return result.rows[0]?.team_id ? Number(result.rows[0].team_id) : null;
  }
  return null;
}

async function canWritePolicy(req, policy) {
  if (!req.policyTeamIds) return true;
  if (policy.scope_type === 'global') return false;
  const teamId = await policyTeamId(policy);
  return teamId != null && req.policyTeamIds.includes(teamId);
}

async function canReadPolicy(req, policy) {
  if (!req.policyTeamIds) return true;
  if (policy.scope_type === 'global') return true;
  const teamId = await policyTeamId(policy);
  return teamId != null && req.policyTeamIds.includes(teamId);
}

async function ensureScopeAllowed(req, scopeType, scopeId, { write = true } = {}) {
  if (!req.policyTeamIds) return true;
  if (scopeType === 'global') return !write;
  if (scopeType === 'team') return req.policyTeamIds.includes(Number(scopeId));
  const result = await pool.query('SELECT team_id FROM users WHERE id = $1', [scopeId]);
  const teamId = result.rows[0]?.team_id;
  return teamId != null && req.policyTeamIds.includes(Number(teamId));
}

async function canAccessSubject(req, subjectType, subjectId) {
  if (!req.policyTeamIds) return true;
  if (subjectType === 'team') return req.policyTeamIds.includes(Number(subjectId));
  if (subjectType === 'user') {
    const result = await pool.query('SELECT team_id FROM users WHERE id = $1', [subjectId]);
    return req.policyTeamIds.includes(Number(result.rows[0]?.team_id));
  }
  if (subjectType === 'api_key') {
    const result = await pool.query(
      `SELECT u.team_id FROM api_keys ak JOIN users u ON u.id = ak.user_id WHERE ak.id = $1`,
      [subjectId]
    );
    return req.policyTeamIds.includes(Number(result.rows[0]?.team_id));
  }
  return false;
}

function actor(req) {
  return req.authUser || req.session?.user || {};
}

function audit(req, action, resourceType, resourceId, description, details) {
  const user = actor(req);
  logAction({
    userId: user.id || null,
    username: user.username || '系统',
    isAdmin: user.isAdmin === true,
    action,
    resourceType,
    resourceId,
    description,
    details,
    ip: req.ip || null,
    userAgent: req.headers?.['user-agent'] || null,
    status: 200,
  });
}

function parsePagination(req, defaultLimit = 20) {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || defaultLimit));
  return { page, limit, offset: (page - 1) * limit };
}

function handleError(res, error, scope) {
  if (error instanceof PolicyValidationError) {
    return res.status(400).json({ error: error.message, code: error.code, details: error.details || [] });
  }
  Logger.error(`[策略/${scope}] 错误:`, error);
  return res.status(500).json({ error: '服务器错误' });
}

async function ensureScope(scopeType, scopeId) {
  if (scopeType === 'global') return null;
  if (scopeType === 'team') {
    const result = await pool.query('SELECT id FROM teams WHERE id = $1', [scopeId]);
    if (!result.rows.length) throw new PolicyValidationError('Team 不存在', [{ field: 'scope_id', message: 'Team 不存在' }]);
    return scopeId;
  }
  const result = await pool.query('SELECT id FROM users WHERE id = $1', [scopeId]);
  if (!result.rows.length) throw new PolicyValidationError('成员不存在', [{ field: 'scope_id', message: '成员不存在' }]);
  return scopeId;
}

async function teamPolicyLimit(teamId) {
  const result = await pool.query('SELECT max_policies_per_team FROM policy_settings WHERE team_id = $1', [teamId]);
  return Number(result.rows[0]?.max_policies_per_team || 500);
}

async function countTeamPolicies(teamId) {
  const result = await pool.query(
    `SELECT
       (SELECT COUNT(*) FROM access_policies WHERE scope_type = 'team' AND scope_id = $1) +
       (SELECT COUNT(*) FROM access_policies p JOIN users u ON u.id = p.scope_id
         WHERE p.scope_type = 'member' AND u.team_id = $1) AS total`,
    [teamId]
  );
  return Number(result.rows[0]?.total || 0);
}

function policyMessage(policy) {
  return policy.message_template || `请求被团队策略「${policy.name}」拦截`;
}

async function upsertSettings(teamId, input, by) {
  const columns = [
    'enforcement_mode', 'fail_mode', 'kill_switch', 'kill_switch_until', 'default_timezone',
    'allowlist_dimensions', 'require_approval_for_publish', 'require_approval_for_delete',
    'notify_admins', 'notify_member', 'alert_email_enabled', 'alert_email_to',
    'hit_retention_days', 'metrics_retention_days', 'max_policies_per_team'
  ];
  const existing = await pool.query(
    `SELECT id FROM policy_settings WHERE ${teamId == null ? 'team_id IS NULL' : 'team_id = $1'} LIMIT 1`,
    teamId == null ? [] : [teamId]
  );
  if (existing.rows.length) {
    const sets = [];
    const params = [];
    for (const column of columns) {
      if (input[column] === undefined) continue;
      params.push(column === 'allowlist_dimensions' ? JSON.stringify(input[column]) : input[column]);
      sets.push(`${column} = $${params.length}${column === 'allowlist_dimensions' ? '::jsonb' : ''}`);
    }
    params.push(by || null);
    sets.push(`updated_by = $${params.length}`);
    params.push(existing.rows[0].id);
    await pool.query(`UPDATE policy_settings SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${params.length}`, params);
  } else {
    const params = [teamId];
    const cols = ['team_id'];
    for (const column of columns) {
      if (input[column] === undefined) continue;
      params.push(column === 'allowlist_dimensions' ? JSON.stringify(input[column]) : input[column]);
      cols.push(`${column}${column === 'allowlist_dimensions' ? '::jsonb' : ''}`);
    }
    params.push(by || null);
    cols.push('updated_by');
    await pool.query(
      `INSERT INTO policy_settings (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
      params
    );
  }
}

function invalidateUserKeyCache(userId) {
  try {
    const { invalidateUserApiKeyCache } = require('./api');
    invalidateUserApiKeyCache(userId);
  } catch (_) { /* ignore */ }
}

function notifyMemberAsync(userId, title, body) {
  try {
    const { createNotification } = require('../../utils/notifications');
    createNotification(userId, 'policy_notice', title, body, {}).catch(() => {});
  } catch (_) { /* ignore */ }
}

module.exports = { pool, Logger, requireAuth, requireAdmin, requireTeamAdminEdition, logAction, ACTIONS, normalizePolicyInput, normalizePolicySettingsInput, PolicyValidationError, compilePolicy, matchPolicy, getPolicySnapshot, invalidatePolicyCache, resolveSettings, applicablePolicies, activeExemptions, normalizeSettings, DEFAULT_SETTINGS, listTemplates, getTemplate, listVersions, getVersion, diffSnapshots, rollbackToVersion, saveVersion, detectConflicts, simulatePolicy, simulatePolicyById, createApproval, listApprovals, decideApproval, channels, metrics, subscribe, invalidateAlertConfigCache, suspensionState, suspendUser, resumeUser, invalidateSuspensionCache, recordHit, sourceLabel, requirePolicyAccess, requireGlobalPolicyAdmin, policyScopePredicate, policyTeamId, canWritePolicy, canReadPolicy, ensureScopeAllowed, canAccessSubject, actor, audit, parsePagination, handleError, ensureScope, teamPolicyLimit, countTeamPolicies, policyMessage, upsertSettings, invalidateUserKeyCache, notifyMemberAsync };
