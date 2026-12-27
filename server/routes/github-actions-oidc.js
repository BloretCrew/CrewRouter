'use strict';

const express = require('express');
const crypto = require('node:crypto');
const { pool } = require('../models/database');
const config = require('../config-loader');
const Logger = require('../logger');
const githubOidc = require('../utils/github-oidc');
const oidcConfigStore = require('../utils/github-actions-oidc-config');
const { ensureOAuthTables } = require('./oauth');

const router = express.Router();
const ACCESS_TOKEN_TTL_SEC = 10 * 60;
const ASSERTION_TTL_SEC = 10 * 60;
const CLIENT_ID = 'github-actions-oidc';
const SCOPE = 'gateway:invoke';
let replayTableReady = false;

async function ensureReplayTable() {
  if (replayTableReady) return;
  await pool.query(`CREATE TABLE IF NOT EXISTS github_actions_oidc_assertions (
    jti_hash TEXT PRIMARY KEY,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await pool.query('DELETE FROM github_actions_oidc_assertions WHERE expires_at < now() - interval \'1 day\'');
  replayTableReady = true;
}
const JWT_MAX = 16_384;
const EXCHANGE_RATE_LIMIT = 20;
const IP_EXCHANGE_RATE_LIMIT = 120;
const MAX_RATE_BUCKETS = 10_000;
const exchangeAttempts = new Map();

let exchangeAttemptsCleanupTimer = null;
function startMaintenanceTimers() {
  if (exchangeAttemptsCleanupTimer) return;
  exchangeAttemptsCleanupTimer = setInterval(() => {
    const cutoff = Date.now() - 60_000;
    for (const [key, timestamps] of exchangeAttempts) {
      const current = timestamps.filter(timestamp => timestamp > cutoff);
      if (current.length) exchangeAttempts.set(key, current);
      else exchangeAttempts.delete(key);
    }
  }, 60_000);
  exchangeAttemptsCleanupTimer.unref?.();
}
startMaintenanceTimers();

function repoExchangeLimit(trust) {
  const parsed = Number(trust?.rateLimit);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 10_000 ? parsed : EXCHANGE_RATE_LIMIT;
}

function allowExchange(key, limit = EXCHANGE_RATE_LIMIT) {
  const cutoff = Date.now() - 60_000;
  const recent = (exchangeAttempts.get(key) || []).filter(timestamp => timestamp > cutoff);
  if (recent.length >= limit) return false;
  if (!exchangeAttempts.has(key) && exchangeAttempts.size >= MAX_RATE_BUCKETS) return false;
  recent.push(Date.now());
  exchangeAttempts.set(key, recent);
  return true;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function resolveAudience(publicOrigin, trust) {
  if (trust?.audience) return trust.audience;
  try {
    const parsed = new URL(String(publicOrigin || '').trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password
      || (parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search || parsed.hash) return null;
    return `${parsed.origin}/oauth/github-actions`;
  } catch {
    return null;
  }
}

function matchesLegacyTrust(trust, claims) {
  if (!trust) return false;
  const allowedEvents = Array.isArray(trust.allowedEventNames) && trust.allowedEventNames.length
    ? trust.allowedEventNames
    : (trust.eventName ? [trust.eventName] : []);
  return (trust.allowedRepositories || []).includes(claims.repository)
    && (trust.allowedRefs || []).includes(claims.ref)
    && (trust.allowedWorkflows || []).includes(claims.workflow_ref)
    && (trust.allowedSubjects || []).includes(claims.sub)
    && allowedEvents.includes(claims.event_name);
}

const DEFAULT_EVENT_NAMES = ['push', 'workflow_dispatch', 'schedule', 'issue_comment'];
const KEY_ELIGIBILITY_SQL = `
  FROM api_keys ak
  JOIN users u ON u.id = ak.user_id
 WHERE ak.enabled = TRUE
   AND (ak.expires_at IS NULL OR ak.expires_at > now())
   AND ak.permissions @> '["gateway.chat"]'::jsonb
   AND (ak.schedule_enabled IS DISTINCT FROM TRUE OR (
     (ak.schedule_days IS NULL OR EXTRACT(DOW FROM (now() AT TIME ZONE COALESCE(ak.schedule_timezone, 'UTC')))::int = ANY(ak.schedule_days))
     AND (
       ak.schedule_on_time IS NULL OR ak.schedule_off_time IS NULL
       OR (ak.schedule_on_time <= ak.schedule_off_time AND (now() AT TIME ZONE COALESCE(ak.schedule_timezone, 'UTC'))::time BETWEEN ak.schedule_on_time AND ak.schedule_off_time)
       OR (ak.schedule_on_time > ak.schedule_off_time AND ((now() AT TIME ZONE COALESCE(ak.schedule_timezone, 'UTC'))::time >= ak.schedule_on_time OR (now() AT TIME ZONE COALESCE(ak.schedule_timezone, 'UTC'))::time <= ak.schedule_off_time))
     )
   ))
   AND (u.suspended_at IS NULL OR (u.suspended_until IS NOT NULL AND u.suspended_until <= now()))`;

router.post('/oauth/github-actions', async (req, res) => {
  const trust = await oidcConfigStore.getEffectiveTrustPolicy();
  const audience = resolveAudience(config.app?.publicOrigin, trust);
  if (!audience) return res.status(404).json({ error: 'not_found' });
  const assertion = req.body?.assertion;
  if (typeof assertion !== 'string' || assertion.length > JWT_MAX) return res.status(400).json({ error: 'invalid_request' });
  const ipLimit = Math.max(IP_EXCHANGE_RATE_LIMIT, repoExchangeLimit(trust) * 4);
  if (!allowExchange(`ip:${String(req.ip || req.socket?.remoteAddress || 'unknown')}`, ipLimit)) return res.status(429).json({ error: 'slow_down' });
  try {
    if (!trust) {
      const enabledKey = await pool.query('SELECT 1 FROM api_keys WHERE github_oidc_enabled = TRUE LIMIT 1');
      if (!enabledKey.rows[0]) return res.status(404).json({ error: 'not_found' });
    }

    // 先用签名/audience/安全事件集合验证 JWT，再分别按「单 Key 绑定」或「管理员全局白名单」匹配目标 Key
    const supportedEvents = Array.from(githubOidc.SUPPORTED_EVENT_NAMES || DEFAULT_EVENT_NAMES);
    const verified = await githubOidc.verifyGitHubActionsToken(assertion, {
      audience,
      allowedRepositories: [],
      allowedRefs: [],
      allowedWorkflows: [],
      allowedSubjects: [],
      allowedEventNames: supportedEvents,
    });
    if (verified.error) {
      Logger.warn(`[GitHub OIDC] assertion rejected: ${verified.error}`);
      return res.status(401).json({ error: 'invalid_grant' });
    }
    const claims = verified.claims;
    if (!allowExchange(`repo:${claims.repository}`, repoExchangeLimit(trust))) {
      res.set('Retry-After', '60');
      return res.status(429).json({ error: 'slow_down' });
    }
    await ensureOAuthTables();
    await ensureReplayTable();
    const assertionUse = await pool.query(
      `INSERT INTO github_actions_oidc_assertions (jti_hash, expires_at)
       VALUES ($1, to_timestamp($2)) ON CONFLICT (jti_hash) DO NOTHING RETURNING jti_hash`,
      [sha256Hex(verified.claims.jti), Math.min(verified.claims.exp, Math.floor(Date.now() / 1000) + ASSERTION_TTL_SEC)]
    );
    if (!assertionUse.rowCount) return res.status(401).json({ error: 'invalid_grant' });

    // 优先匹配用户开启 GitHub OIDC 的具体 API Key：精确仓库白名单优先于留空不限仓库的 Key
    const boundKeyResult = await pool.query(
      `SELECT ak.id, ak.user_id${KEY_ELIGIBILITY_SQL}
          AND ak.github_oidc_enabled = TRUE
          AND (COALESCE(jsonb_array_length(ak.github_oidc_repositories), 0) = 0 OR ak.github_oidc_repositories @> $1::jsonb)
        ORDER BY CASE WHEN ak.github_oidc_repositories @> $1::jsonb THEN 0 ELSE 1 END, ak.id DESC
        LIMIT 1`,
      [JSON.stringify([claims.repository])]
    );
    let targetKey = boundKeyResult.rows[0]
      ? { id: boundKeyResult.rows[0].id, userId: boundKeyResult.rows[0].user_id }
      : null;

    if (!targetKey && matchesLegacyTrust(trust, claims)) {
      const legacyKey = await pool.query(
        `SELECT ak.id${KEY_ELIGIBILITY_SQL}
          AND ak.user_id = $1
        ORDER BY ak.created_at DESC LIMIT 1`,
        [trust.userId]
      );
      if (legacyKey.rows[0]) targetKey = { id: legacyKey.rows[0].id, userId: trust.userId };
    }
    if (!targetKey) return res.status(403).json({ error: 'access_denied' });

    const accessToken = `crh_${crypto.randomBytes(32).toString('base64url')}`;
    await pool.query(
      `INSERT INTO oauth_tokens (token_hash, user_id, api_key_id, client_id, scope, kind, expires_at)
       VALUES ($1, $2, $3, $4, $5, 'access', now() + ($6 || ' seconds')::interval)`,
      [sha256Hex(accessToken), targetKey.userId, targetKey.id, CLIENT_ID, SCOPE, String(ACCESS_TOKEN_TTL_SEC)]
    );
    return res.set('Cache-Control', 'no-store').json({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SEC,
      scope: SCOPE,
    });
  } catch (error) {
    Logger.error('[GitHub OIDC] federation endpoint unavailable:', error.message);
    return res.status(503).json({ error: 'temporarily_unavailable' });
  }
});

module.exports = router;
module.exports.stopMaintenanceTimers = () => {
  if (exchangeAttemptsCleanupTimer) clearInterval(exchangeAttemptsCleanupTimer);
  exchangeAttemptsCleanupTimer = null;
};
module.exports.startMaintenanceTimers = startMaintenanceTimers;
