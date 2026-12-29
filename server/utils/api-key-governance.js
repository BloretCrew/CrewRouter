'use strict';

// per-key 治理：日/周/月窗口限额、并发槽位、排队策略与活跃会话上限。
// 限制以 api_key_id 为键；同一用户不同 Key 互不影响。进程内并发为单实例近似值。

const { pool } = require('../models/database');
const concurrency = require('./policy/concurrency');
const Logger = require('../logger');
const { extractRequestIdentity } = require('./session-identity');
const { buildApiErrorBody } = require('../routes/gateway/errors');

const DEFAULT_TIMEZONE = 'Asia/Shanghai';
const DEFAULT_SESSION_TTL = 1800;
const WAIT_MS = 30000;
const MAX_QUEUE = 100;

function timeZoneParts(timeZone, now = new Date()) {
  const tz = normalizeTimeZone(timeZone);
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(now).filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
    return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour || 0), minute: Number(parts.minute || 0), second: Number(parts.second || 0), tz };
  } catch (_) {
    return { year: now.getUTCFullYear(), month: now.getUTCMonth() + 1, day: now.getUTCDate(), hour: now.getUTCHours(), minute: now.getUTCMinutes(), second: now.getUTCSeconds(), tz: 'UTC' };
  }
}

function normalizeTimeZone(value) {
  const tz = String(value || DEFAULT_TIMEZONE).trim() || DEFAULT_TIMEZONE;
  try { new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date()); return tz; } catch (_) { return DEFAULT_TIMEZONE; }
}

function zonedLocalAsUtcMs(parts) {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

function computePeriod(window, timeZone = DEFAULT_TIMEZONE, now = new Date()) {
  const parts = timeZoneParts(timeZone, now);
  const localDateMs = Date.UTC(parts.year, parts.month - 1, parts.day);
  const weekday = new Date(localDateMs).getUTCDay(); // 0 Sunday
  const mondayOffset = (weekday + 6) % 7;
  let startLocalMs;
  let key;
  let endLocalMs;
  if (window === 'day') {
    startLocalMs = localDateMs;
    endLocalMs = localDateMs + 24 * 3600 * 1000;
    key = `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
  } else if (window === 'week') {
    startLocalMs = localDateMs - mondayOffset * 24 * 3600 * 1000;
    endLocalMs = startLocalMs + 7 * 24 * 3600 * 1000;
    const d = new Date(startLocalMs);
    key = `W${d.toISOString().slice(0, 10)}`;
  } else {
    startLocalMs = Date.UTC(parts.year, parts.month - 1, 1);
    endLocalMs = Date.UTC(parts.year, parts.month, 1);
    key = `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}`;
  }
  // 把本地墙钟起点换算回真实 UTC 时间：用同一时区的偏移差补偿。
  const currentLocalMs = zonedLocalAsUtcMs(parts);
  const offsetMs = currentLocalMs - now.getTime();
  const startUtcMs = startLocalMs - offsetMs;
  const endUtcMs = endLocalMs - offsetMs;
  return { key, start: new Date(startUtcMs), end: new Date(endUtcMs) };
}

function secondsUntil(date, now = Date.now()) {
  return Math.max(1, Math.ceil((new Date(date).getTime() - now) / 1000));
}

function limitError(req, resetAt, message) {
  return {
    status: 429,
    retryAfter: secondsUntil(resetAt),
    resetAt: new Date(resetAt).toISOString(),
    body: buildApiErrorBody(req, 'rate_limit_error', message, {
      code: 'per_key_limit_exceeded',
      reset_at: new Date(resetAt).toISOString(),
      retry_after: secondsUntil(resetAt),
    }),
  };
}

function sessionLimitError(req) {
  return {
    status: 429,
    retryAfter: 60,
    resetAt: new Date(Date.now() + 60000).toISOString(),
    body: buildApiErrorBody(req, 'rate_limit_error', 'Active session limit exceeded for this API key', {
      code: 'key_session_limit_exceeded',
    }),
  };
}

async function loadGovernance(apiKeyId) {
  if (!apiKeyId) return null;
  let row;
  try {
    const result = await pool.query(
      `SELECT ak.id, ak.max_concurrency, ak.no_queue, ak.max_sessions, ak.session_idle_ttl_seconds,
              COALESCE(jsonb_agg(jsonb_build_object(
                'id', l.id, 'metric', l.metric, 'window', l.window, 'limit_value', l.limit_value,
                'model_ids', l.model_ids, 'timezone', l.timezone, 'enabled', l.enabled
              )) FILTER (WHERE l.id IS NOT NULL AND l.enabled = TRUE), '[]'::jsonb) AS limits
       FROM api_keys ak LEFT JOIN api_key_limits l ON l.api_key_id = ak.id
       WHERE ak.id = $1 GROUP BY ak.id`, [apiKeyId]
    );
    row = result.rows[0];
  } catch (error) {
    if (error.code !== '42P01' && error.code !== '42703') throw error;
    const keyResult = await pool.query(
      `SELECT id, max_concurrency, no_queue, max_sessions, session_idle_ttl_seconds FROM api_keys WHERE id = $1`, [apiKeyId]
    ).catch(async () => {
      const fallback = await pool.query('SELECT id FROM api_keys WHERE id = $1', [apiKeyId]);
      if (!fallback.rows.length) return { rows: [] };
      return { rows: [{ ...fallback.rows[0], max_concurrency: null, no_queue: false, max_sessions: null, session_idle_ttl_seconds: null }] };
    });
    row = keyResult.rows[0];
    if (row) row.limits = [];
  }
  if (!row) return null;
  return {
    keyId: apiKeyId,
    maxConcurrency: Number(row.max_concurrency) > 0 ? Number(row.max_concurrency) : null,
    noQueue: row.no_queue === true,
    maxSessions: Number(row.max_sessions) > 0 ? Number(row.max_sessions) : null,
    sessionIdleTtlSeconds: Number(row.session_idle_ttl_seconds) > 0 ? Number(row.session_idle_ttl_seconds) : DEFAULT_SESSION_TTL,
    limits: Array.isArray(row.limits) ? row.limits : [],
  };
}

function modelInScope(modelIds, model) {
  if (!Array.isArray(modelIds) || modelIds.length === 0) return true;
  if (!model) return false;
  const target = String(model);
  return modelIds.map(String).includes(target);
}

async function checkLimits(governance, { req, model = null, now = new Date() } = {}) {
  for (const limit of governance.limits) {
    const scope = Array.isArray(limit.model_ids) ? limit.model_ids : [];
    if (!modelInScope(scope, model)) continue;
    const period = computePeriod(limit.window, limit.timezone || DEFAULT_TIMEZONE, now);
    const usage = await pool.query(
      'SELECT used FROM api_key_limit_usage WHERE limit_id = $1 AND period_key = $2',
      [limit.id, period.key]
    );
    const used = Number(usage.rows[0]?.used || 0);
    const limitValue = Number(limit.limit_value);
    if (Number.isFinite(limitValue) && used >= limitValue) {
      const label = limit.metric === 'tokens' ? 'token' : limit.metric === 'cost' ? 'cost' : 'request';
      return limitError(req, period.end, `API key ${label} limit exceeded for current ${limit.window}`);
    }
  }
  return null;
}

async function checkConcurrency(req, governance) {
  if (!governance.maxConcurrency) return { release: () => {}, waitMs: 0 };
  const waitStart = Date.now();
  const ctx = { actor: { keyId: governance.keyId }, request: { model: req?._requestedModel || req?.body?.model || null } };
  if (governance.noQueue) {
    // 立即检查是否有空槽，不排队
    const active = concurrency.getActive(ctx, 'api_key');
    if (active >= governance.maxConcurrency) {
      const error = limitError(req, new Date(Date.now() + 1000), 'API key concurrency limit exceeded');
      error.retryAfter = 1;
      return { error };
    }
    // acquire with maxQueue=0? concurrency.acquire rejects queue_full only when queue length >= maxQueue; maxQueue=1 might enqueue. Use maxQueue=0 check disguised: if queue length >=0 always reject; use a wrapper.
    try {
      // 手动使用 acquire + 极短 wait 但不排队：并发未满时成功；已满时并发库会把请求放进队列。
      // 这里利用 maxQueue:1 + waitMs:0 会在满时 timeout；优先直接检查。
      const release = await concurrency.acquire(ctx, { max: governance.maxConcurrency, aggregate: 'api_key', waitMs: 0, maxQueue: 0 });
      return { release, waitMs: Date.now() - waitStart };
    } catch (_) {
      return { error: limitError(req, new Date(Date.now() + 1000), 'API key concurrency limit exceeded') };
    }
  }
  try {
    const release = await concurrency.acquire(ctx, { max: governance.maxConcurrency, aggregate: 'api_key', waitMs: WAIT_MS, maxQueue: MAX_QUEUE });
    return { release, waitMs: Date.now() - waitStart };
  } catch (error) {
    if (error?.code === 'policy_queue_full' || error?.code === 'policy_queue_timeout') {
      const e = limitError(req, new Date(Date.now() + 5000), 'API key concurrency queue unavailable');
      e.retryAfter = 5;
      return { error: e };
    }
    throw error;
  }
}

async function touchActiveSession(governance, req) {
  if (!governance.maxSessions) return null;
  let sessionKey = null;
  try { sessionKey = extractRequestIdentity(req).logicalSessionKey || null; } catch (_) {}
  if (!sessionKey) return null;
  const ttl = governance.sessionIdleTtlSeconds || DEFAULT_SESSION_TTL;
  const existing = await pool.query(
    'SELECT session_key FROM api_key_active_sessions WHERE api_key_id = $1 AND session_key = $2 AND expires_at > NOW()',
    [governance.keyId, sessionKey]
  );
  if (existing.rows.length) {
    await pool.query(
      `UPDATE api_key_active_sessions SET last_seen_at = NOW(), expires_at = NOW() + ($3::int * INTERVAL '1 second')
       WHERE api_key_id = $1 AND session_key = $2`, [governance.keyId, sessionKey, ttl]
    );
    return sessionKey;
  }
  await pool.query('DELETE FROM api_key_active_sessions WHERE api_key_id = $1 AND expires_at <= NOW()', [governance.keyId]);
  const count = await pool.query(
    'SELECT COUNT(*)::int AS n FROM api_key_active_sessions WHERE api_key_id = $1 AND expires_at > NOW()', [governance.keyId]
  );
  if (Number(count.rows[0]?.n || 0) >= governance.maxSessions) {
    return { error: sessionLimitError(req) };
  }
  await pool.query(
    `INSERT INTO api_key_active_sessions(api_key_id, session_key, last_seen_at, expires_at)
     VALUES ($1, $2, NOW(), NOW() + ($3::int * INTERVAL '1 second'))
     ON CONFLICT(api_key_id, session_key) DO UPDATE SET last_seen_at = NOW(), expires_at = EXCLUDED.expires_at`,
    [governance.keyId, sessionKey, ttl]
  );
  return sessionKey;
}

async function apiKeyGovernanceGate(req, res, next) {
  try {
    const keyId = req.apiUser?.keyId;
    if (!keyId) return next();
    const governance = await loadGovernance(keyId);
    if (!governance) return next();
    const model = req._requestedModel || req.body?.model || null;
    const limitFailure = await checkLimits(governance, { req, model });
    if (limitFailure) {
      req._apiKeyGovernance = { keyId, rejected: true };
      res.setHeader('Retry-After', String(limitFailure.retryAfter));
      res.setHeader('X-RateLimit-Reset', String(Math.floor(new Date(limitFailure.resetAt).getTime() / 1000)));
      return res.status(limitFailure.status).json(limitFailure.body);
    }
    const session = await touchActiveSession(governance, req);
    if (session && typeof session === 'object' && session.error) {
      req._apiKeyGovernance = { keyId, rejected: true };
      res.setHeader('Retry-After', String(session.error.retryAfter));
      return res.status(session.error.status).json(session.error.body);
    }
    const concurrencyResult = await checkConcurrency(req, governance);
    if (concurrencyResult.error) {
      req._apiKeyGovernance = { keyId, rejected: true };
      res.setHeader('Retry-After', String(concurrencyResult.error.retryAfter));
      return res.status(concurrencyResult.error.status).json(concurrencyResult.error.body);
    }
    const state = req._apiKeyGovernance = {
      keyId, governance, rejected: false, released: false, release: concurrencyResult.release,
      waitMs: concurrencyResult.waitMs || 0,
      sessionKey: session && typeof session === 'string' ? session : null, settled: false,
    };
    const cleanup = () => {
      if (state.released) return;
      state.released = true;
      try { state.release?.(); } catch (_) {}
    };
    res.once('finish', cleanup);
    res.once('close', cleanup);
    return next();
  } catch (error) {
    Logger.warn(`[per-key 治理] 检查失败: ${error.message}`);
    return next();
  }
}

async function settleKeyLimits(req, { explicit = false } = {}) {
  const state = req?._apiKeyGovernance;
  if (!state || state.rejected) return;
  if (state.settled) return;
  if (state.settling) { await state.settling.catch(() => {}); return; }
  if (!explicit && !req._usageRecordId) return;
  const governance = state.governance || await loadGovernance(state.keyId);
  if (!governance?.limits?.length) { state.settled = true; return; }
  let tokens = 0;
  let cost = 0;
  let requests = 1;
  if (req._usageRecordId) {
    try {
      const u = await pool.query('SELECT tokens_used, cost FROM usage_records WHERE id = $1', [req._usageRecordId]);
      if (u.rows[0]) {
        tokens = Number(u.rows[0].tokens_used || 0);
        cost = Number(u.rows[0].cost || 0);
      } else {
        requests = 0;
      }
    } catch (_) { requests = 0; }
  } else if (!explicit) {
    return;
  } else {
    requests = 0;
  }
  const now = new Date();
  const usedModel = state.model || req._requestedModel || req.body?.model || null;
  state.settling = (async () => {
    for (const limit of governance.limits) {
      if (limit.metric === 'tokens' && !(tokens > 0)) continue;
      if (limit.metric === 'cost' && !(cost > 0)) continue;
      if (limit.metric === 'requests' && !(requests > 0)) continue;
      const scope = Array.isArray(limit.model_ids) ? limit.model_ids : [];
      if (!modelInScope(scope, usedModel)) continue;
      const period = computePeriod(limit.window, limit.timezone || DEFAULT_TIMEZONE, now);
      const amount = limit.metric === 'tokens' ? tokens : limit.metric === 'cost' ? cost : requests;
      await pool.query(
        `INSERT INTO api_key_limit_usage(limit_id, period_key, used, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT(limit_id, period_key) DO UPDATE SET used = api_key_limit_usage.used + EXCLUDED.used, updated_at = NOW()`,
        [limit.id, period.key, amount]
      );
    }
    state.settled = true;
  })().catch(error => {
    Logger.warn(`[per-key 治理] 结算失败: ${error.message}`);
  }).finally(() => { state.settling = null; });
  await state.settling;
}

function attachGovernanceSettlement(req, res) {
  const settle = () => { void settleKeyLimits(req, { explicit: false }); };
  res.once('finish', settle);
  res.once('close', settle);
}

async function listKeyLimits(apiKeyId) {
  const limits = (await pool.query(
    `SELECT id, metric, "window", limit_value, model_ids, timezone, enabled FROM api_key_limits WHERE api_key_id = $1 ORDER BY id`, [apiKeyId]
  )).rows;
  const now = new Date();
  const out = [];
  for (const limit of limits) {
    const period = computePeriod(limit.window, limit.timezone || DEFAULT_TIMEZONE, now);
    let used = 0;
    try {
      const r = await pool.query('SELECT used FROM api_key_limit_usage WHERE limit_id = $1 AND period_key = $2', [limit.id, period.key]);
      used = Number(r.rows[0]?.used || 0);
    } catch (_) {}
    out.push({
      id: limit.id,
      metric: limit.metric,
      window: limit.window,
      limitValue: Number(limit.limit_value),
      used,
      remaining: Math.max(0, Number(limit.limit_value) - used),
      resetAt: period.end.toISOString(),
      periodKey: period.key,
      modelIds: Array.isArray(limit.model_ids) ? limit.model_ids : [],
      timezone: limit.timezone || DEFAULT_TIMEZONE,
      enabled: limit.enabled !== false,
    });
  }
  return out;
}

function normalizeLimitsInput(input) {
  if (!Array.isArray(input)) return { ok: false, error: 'limits 必须是数组' };
  if (input.length > 20) return { ok: false, error: '每个 Key 最多 20 条限额' };
  const out = [];
  const seen = new Set();
  for (const item of input) {
    const metric = String(item?.metric || '').trim();
    const window = String(item?.window || '').trim();
    const limitValue = Number(item?.limitValue ?? item?.limit_value);
    if (!['tokens', 'cost', 'requests'].includes(metric)) return { ok: false, error: 'metric 必须是 tokens、cost 或 requests' };
    if (!['day', 'week', 'month'].includes(window)) return { ok: false, error: 'window 必须是 day、week 或 month' };
    if (!Number.isFinite(limitValue) || limitValue <= 0 || limitValue > 1e15) return { ok: false, error: 'limitValue 必须是正数' };
    const key = `${metric}:${window}`;
    if (seen.has(key)) return { ok: false, error: '同一 metric 与 window 只能有一条限额' };
    seen.add(key);
    const modelIds = Array.isArray(item.modelIds) ? item.modelIds.map(String).filter(Boolean).slice(0, 100) : [];
    const timezone = normalizeTimeZone(item.timezone);
    out.push({ metric, window, limitValue, modelIds, timezone, enabled: item.enabled !== false });
  }
  return { ok: true, limits: out };
}

async function settleGovernanceForRequest(req) {
  await settleKeyLimits(req, { explicit: true });
}

module.exports = {
  settleGovernanceForRequest,
  DEFAULT_TIMEZONE,
  DEFAULT_SESSION_TTL,
  computePeriod,
  normalizeTimeZone,
  normalizeLimitsInput,
  loadGovernance,
  checkLimits,
  touchActiveSession,
  apiKeyGovernanceGate,
  attachGovernanceSettlement,
  settleKeyLimits,
  listKeyLimits,
};
