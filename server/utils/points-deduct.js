'use strict';

/**
 * Team 限额规则检查与实扣积分计算（API / Playground 共用）
 */

const { pool } = require('../models/database');
const { compareMoney, moneyToApiNumber, moneyToString } = require('./money');

async function readQuotaTotals(db, client, userId, windows) {
  const longest = windows.reduce((maximum, window) => Math.max(maximum, window.hours), -Infinity);
  const values = [userId, longest, ...windows.map(window => window.hours)];
  const cutoff = parameter => `statement_timestamp() - ($${parameter}::double precision * INTERVAL '1 hour')`;
  const totals = windows.map(({ ruleType }, index) => {
    const aggregate = ruleType === 'requests' ? 'COUNT(*)'
      : ruleType === 'equivalent_requests' ? 'SUM(equivalent_weight)'
        : 'SUM(weight)';
    return `COALESCE(${aggregate} FILTER (WHERE created_at >= ${cutoff(index + 3)}), 0) AS total_${index}`;
  }).join(', ');
  const includeTokens = windows.some(window => window.ruleType === 'tokens');
  const includeEquivalentRequests = windows.some(window => window.ruleType === 'equivalent_requests');
  const usageColumns = [
    includeTokens ? 'weighted_tokens AS weight' : null,
    includeEquivalentRequests ? 'COALESCE(equivalent_requests, 1) AS equivalent_weight' : null,
  ].filter(Boolean);
  const reservationColumns = [
    includeTokens ? 'p.reserved_weight AS weight' : null,
    includeEquivalentRequests ? "COALESCE((j.target->>'model_multiplier')::double precision, 1) AS equivalent_weight" : null,
  ].filter(Boolean);
  const usage = `SELECT created_at${usageColumns.length ? `, ${usageColumns.join(', ')}` : ''}
    FROM usage_records WHERE user_id = $1 AND created_at >= ${cutoff(2)}`;
  const reservations = `SELECT p.created_at${reservationColumns.length ? `, ${reservationColumns.join(', ')}` : ''}
    FROM model_trace_probes p JOIN model_trace_jobs j ON j.id = p.job_id
    WHERE j.user_id = $1 AND p.created_at >= ${cutoff(2)} AND p.status = 'reserved' AND p.quota_covered = TRUE`;
  const queryTotals = source => db.query(`SELECT ${totals} FROM (${source}) quota_usage`, values);

  if (client) await db.query('SAVEPOINT model_trace_quota');
  try {
    return (await queryTotals(`${usage} UNION ALL ${reservations}`)).rows[0];
  } catch (error) {
    if (client) await db.query('ROLLBACK TO SAVEPOINT model_trace_quota');
    if (error.code !== '42P01') throw error;
    return (await queryTotals(usage)).rows[0];
  } finally {
    if (client) await db.query('RELEASE SAVEPOINT model_trace_quota');
  }
}

/**
 * 检查用户所属 Team 的额度规则。
 */
async function checkQuotaRules(userId, teamId, client = null) {
  if (!teamId) return null;
  const db = client || pool;
  const result = await db.query('SELECT quota_rules, quota_bonuses FROM teams WHERE id = $1', [teamId]);
  const team = result.rows[0];
  if (!team) return null;
  const { getActiveQuotaBonus } = require('./team-quota-bonus');
  const bonus = getActiveQuotaBonus(team.quota_bonuses);
  const rules = await evaluateQuotaRules(userId, team.quota_rules, client, bonus.active ? bonus.multiplier : 1);
  return rules.length ? rules : null;
}

async function hasAvailableTeamQuota(userId, teamId, client = null) {
  if (!teamId) return false;
  if (client) await client.query('SELECT id FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
  return hasAvailableQuota(await checkQuotaRules(userId, teamId, client));
}

async function getTeamQuotaRulesForSettlement(userId, teamId, client) {
  if (!teamId) return null;
  if (client) await client.query('SELECT id FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
  return checkQuotaRules(userId, teamId, client);
}

async function evaluateQuotaRules(userId, raw, client = null, bonusMultiplier = 1) {
  const rules = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (rules == null) return [];
  if (!Array.isArray(rules)) throw new TypeError('团队配额规则必须为数组');
  const windows = [];
  const windowIndexes = new Map();
  const normalized = rules.map(({ rule_type, rule_value, duration_hours }) => {
    const parsedHours = Number(duration_hours);
    const hours = Number.isFinite(parsedHours) ? parsedHours : 0;
    let windowIndex;
    if (rule_type === 'requests' || rule_type === 'equivalent_requests' || rule_type === 'tokens') {
      const key = `${rule_type}:${hours}`;
      if (!windowIndexes.has(key)) {
        windowIndexes.set(key, windows.length);
        windows.push({ ruleType: rule_type, hours });
      }
      windowIndex = windowIndexes.get(key);
    }
    return { rule_type, limit: Number(rule_value) || 0, duration_hours: hours, windowIndex };
  });

  const totals = windows.length ? await readQuotaTotals(client || pool, client, userId, windows) : {};
  const multiplier = Number(bonusMultiplier) > 1 ? Number(bonusMultiplier) : 1;
  return normalized.map(({ rule_type, limit, duration_hours, windowIndex }) => {
    const parsedUsed = Number(totals[`total_${windowIndex}`]);
    const used = Number.isFinite(parsedUsed) ? parsedUsed : 0;
    const effectiveLimit = limit * multiplier;
    return {
      rule_type,
      limit: effectiveLimit,
      used,
      remaining: Math.max(0, effectiveLimit - used),
      exceeded: used >= effectiveLimit,
      duration_hours,
    };
  });
}

function hasAvailableQuota(rules) {
  return Array.isArray(rules) && rules.some(rule => !rule.exceeded);
}

/** 网关倍率模式只消费普通余额，退款余额不作为积分使用。 */
async function canConsumePoints({ userId, teamId, balance }, deps = {}) {
  if (compareMoney(balance || 0, 0) > 0) return true;
  if (!teamId) return false;
  const check = deps.checkQuotaRules || checkQuotaRules;
  return hasAvailableQuota(await check(userId, teamId, deps.client));
}

/**
 * 任一规则仍有余量时按额度消费；全部耗尽后按加权 Token 扣积分。
 */
async function calculatePointsToDeduct(
  { userId, teamId, weightedTokens, pointsCost },
  deps = {}
) {
  if (!teamId) return moneyToApiNumber(moneyToString(pointsCost));
  const check = deps.checkQuotaRules || checkQuotaRules;
  const rules = await check(userId, teamId, deps.client);
  if (!rules?.length) return moneyToApiNumber(moneyToString(pointsCost));
  if (hasAvailableQuota(rules)) return 0;
  return moneyToApiNumber(moneyToString(Math.max(0, (weightedTokens || 0) / 1000000)));
}

module.exports = { checkQuotaRules, evaluateQuotaRules, hasAvailableQuota, hasAvailableTeamQuota, getTeamQuotaRulesForSettlement, canConsumePoints, calculatePointsToDeduct };
