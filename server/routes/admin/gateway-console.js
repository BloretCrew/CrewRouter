'use strict';

// 管理端：网关运行台（自身网关状态、Key 用量、最近请求、模型暴露与路由统计）。

const express = require('express');
const router = express.Router();
const { pool } = require('../../models/database');
const { requireAuth, requireAdmin } = require('../../middleware/auth');
const Logger = require('../../logger');
const runtimeMetrics = require('../../utils/gateway-runtime-metrics');
const routeTrace = require('../../utils/gateway-route-trace');
const { computePeriod } = require('../../utils/api-key-governance');

const LIMIT_RECENT = 40;
const LIMIT_KEYS = 100;

function numberOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

router.get('/gateway-console/overview', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [db, models, providers, keys, traces, errors] = await Promise.all([
      pool.query("SELECT current_database() AS database, NOW() AS server_time, (SELECT COUNT(*)::int FROM pg_stat_activity WHERE datname = current_database() AND state = 'active') AS db_connections"),
      pool.query("SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE enabled = TRUE)::int AS enabled FROM models"),
      pool.query("SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE enabled = TRUE)::int AS enabled FROM providers"),
      pool.query("SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE enabled = TRUE)::int AS enabled FROM api_keys"),
      pool.query(`SELECT COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '24 hours')::int AS last24h,
          MAX(created_at) AS last_request_at,
          COUNT(*) FILTER (WHERE status <> 'success' AND created_at >= NOW() - INTERVAL '24 hours')::int AS failed24h
        FROM gateway_route_traces`),
      pool.query(`SELECT COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE is_final = TRUE AND created_at >= NOW() - INTERVAL '24 hours')::int AS final24h
        FROM api_error_records`),
    ]);
    const runtime = runtimeMetrics.snapshot();
    res.json({
      ok: true,
      scope: 'instance',
      database: booleanSafe(db.rows[0]?.database),
      serverTime: db.rows[0]?.server_time || null,
      activeRequests: runtime.activeRequests,
      peakRequests: runtime.peakSinceBoot,
      models: {
        total: models.rows[0]?.total || 0,
        enabled: models.rows[0]?.enabled || 0,
      },
      providers: {
        total: providers.rows[0]?.total || 0,
        enabled: providers.rows[0]?.enabled || 0,
      },
      apiKeys: {
        total: keys.rows[0]?.total || 0,
        enabled: keys.rows[0]?.enabled || 0,
      },
      requests: {
        total: traces.rows[0]?.total || 0,
        last24h: traces.rows[0]?.last24h || 0,
        failed24h: traces.rows[0]?.failed24h || 0,
        lastRequestAt: traces.rows[0]?.last_request_at || null,
      },
      errors: {
        total: errors.rows[0]?.total || 0,
        final24h: errors.rows[0]?.final24h || 0,
      },
    });
  } catch (error) {
    Logger.error('[网关运行台] overview 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// model 过滤需要两次绑定同一参数，单独写一个支持重复参数的版本
function buildRequestFilter(query) {
  const where = [];
  const params = [];
  const add = (sql, value) => { params.push(value); where.push(sql.replace(/\?/g, () => `$${params.length}`)); };
  const status = String(query.status || '').trim().toLowerCase();
  if (['success', 'failed', 'rejected', 'cancelled', 'timeout'].includes(status)) add('t.status = ?', status);
  const retried = String(query.retried || '').trim();
  if (retried === '1' || retried === 'true') where.push('t.retry_count > 0');
  if (retried === '0' || retried === 'false') where.push('t.retry_count = 0');
  const requestType = String(query.request_type || '').trim().toLowerCase();
  if (/^[a-z0-9_-]{1,32}$/.test(requestType)) add('t.request_type = ?', requestType);
  const model = String(query.model || '').trim();
  if (model) {
    params.push(`%${model}%`);
    const idx = params.length;
    where.push(`(t.requested_model ILIKE $${idx} OR t.selected_model ILIKE $${idx})`);
  }
  const provider = String(query.provider || '').trim();
  if (provider) add('t.provider_id = ?', provider);
  const user = String(query.user || '').trim();
  if (/^\d+$/.test(user)) add('t.user_id = ?', Number(user));
  else if (user) {
    params.push(`%${user}%`);
    where.push(`us.username ILIKE $${params.length}`);
  }
  const key = String(query.api_key_id || '').trim();
  if (/^\d+$/.test(key)) add('t.api_key_id = ?', Number(key));
  const startDate = String(query.start_date || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(startDate)) add('t.created_at >= ?::date', startDate);
  const endDate = String(query.end_date || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(endDate)) add("t.created_at < (?::date + INTERVAL '1 day')", endDate);
  return { where: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

router.get('/gateway-console/requests', requireAuth, requireAdmin, async (req, res) => {
  try {
    const filter = buildRequestFilter(req.query);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || LIMIT_RECENT, 1), 80);
    const result = await pool.query(`
      SELECT t.trace_id, t.user_id, us.username, t.api_key_id, ak.key_prefix, ak.name AS key_name,
             t.request_type, t.requested_model, t.model_queue, t.selected_model, t.provider_id,
             t.status, t.http_status, t.error_code, t.error_message,
             t.attempt_count, t.retry_count, t.started_at, t.ended_at, t.total_ms, t.ttft_ms,
             t.usage_record_id, t.request_source, t.session_key, t.created_at
      FROM gateway_route_traces t
      LEFT JOIN users us ON us.id = t.user_id
      LEFT JOIN api_keys ak ON ak.id = t.api_key_id
      ${filter.where}
      ORDER BY t.created_at DESC, t.id DESC
      LIMIT $${filter.params.length + 1}
    `, [...filter.params, limit]);
    res.json({
      total: result.rows.length,
      limit,
      items: result.rows.map(row => ({
        traceUid: row.trace_id,
        userId: row.user_id,
        username: row.username,
        apiKeyId: row.api_key_id,
        keyPrefix: row.key_prefix,
        keyName: row.key_name,
        requestType: row.request_type,
        requestedModel: row.requested_model,
        modelQueue: row.model_queue || [],
        selectedModel: row.selected_model,
        providerId: row.provider_id,
        status: row.status,
        httpStatus: row.http_status,
        errorCode: row.error_code,
        errorMessage: row.error_message,
        attemptCount: row.attempt_count,
        retryCount: row.retry_count,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        totalMs: row.total_ms,
        ttftMs: row.ttft_ms,
        usageRecordId: row.usage_record_id,
        requestSource: row.request_source,
        sessionKey: row.session_key,
        createdAt: row.created_at,
      })),
    });
  } catch (error) {
    Logger.error('[网关运行台] requests 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/gateway-console/requests/:traceUid', requireAuth, requireAdmin, async (req, res) => {
  try {
    const traceUid = String(req.params.traceUid || '').trim();
    if (!/^[0-9a-f-]{36}$/i.test(traceUid)) return res.status(400).json({ error: '无效的 trace ID' });
    const traceRow = await pool.query(
      `SELECT t.*, us.username, ak.key_prefix, ak.name AS key_name
       FROM gateway_route_traces t
       LEFT JOIN users us ON us.id = t.user_id
       LEFT JOIN api_keys ak ON ak.id = t.api_key_id
       WHERE t.trace_id = $1`, [traceUid]);
    if (!traceRow.rows.length) return res.status(404).json({ error: '请求不存在' });
    const trace = await routeTrace.loadTraceWithAttempts(traceRow.rows[0], { admin: true });
    const usageId = traceRow.rows[0].usage_record_id;
    let usage = null;
    if (usageId) {
      const u = await pool.query(`SELECT id, model_id, provider_id, request_type, tokens_used, prompt_tokens, completion_tokens,
        cached_tokens, cache_creation_tokens, reasoning_tokens, cost, latency_ms, ttft_ms, e2e_ms, created_at,
        CASE WHEN messages IS NULL THEN false ELSE true END AS has_request_body,
        CASE WHEN response IS NULL THEN false ELSE true END AS has_response_body
        FROM usage_records WHERE id = $1`, [usageId]);
      usage = u.rows[0] || null;
    }
    res.json({
      trace,
      usage,
      user: { id: traceRow.rows[0].user_id, username: traceRow.rows[0].username || null },
      apiKey: { id: traceRow.rows[0].api_key_id, prefix: traceRow.rows[0].key_prefix || null, name: traceRow.rows[0].key_name || null },
    });
  } catch (error) {
    Logger.error('[网关运行台] request 详情错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/gateway-console/requests/:traceUid/content', requireAuth, requireAdmin, async (req, res) => {
  try {
    const traceUid = String(req.params.traceUid || '').trim();
    if (!/^[0-9a-f-]{36}$/i.test(traceUid)) return res.status(400).json({ error: '无效的 trace ID' });
    const trace = await pool.query('SELECT usage_record_id FROM gateway_route_traces WHERE trace_id = $1', [traceUid]);
    if (!trace.rows.length) return res.status(404).json({ error: '请求不存在' });
    const usageId = trace.rows[0].usage_record_id;
    if (!usageId) return res.json({ requestBody: null, responseBody: null, hidden: false, reason: 'no_usage_record' });
    const result = await pool.query('SELECT messages, response FROM usage_records WHERE id = $1', [usageId]);
    if (!result.rows.length) return res.json({ requestBody: null, responseBody: null, hidden: false, reason: 'no_usage_record' });
    const row = result.rows[0];
    res.json({ requestBody: row.messages ?? null, responseBody: row.response ?? null, hidden: false, truncated: false });
  } catch (error) {
    Logger.error('[网关运行台] request 内容错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/gateway-console/key-usage', requireAuth, requireAdmin, async (req, res) => {
  try {
    const keys = await pool.query(`
      SELECT ak.id, ak.name, ak.key_prefix, ak.enabled, ak.user_id, us.username,
             ak.max_concurrency, ak.no_queue, ak.max_sessions, ak.session_idle_ttl_seconds,
             COALESCE(day.tokens, 0)::bigint AS today_tokens, COALESCE(day.cost, 0) AS today_cost, COALESCE(day.requests, 0)::int AS today_requests,
             COALESCE(month.tokens, 0)::bigint AS month_tokens, COALESCE(month.cost, 0) AS month_cost, COALESCE(month.requests, 0)::int AS month_requests,
             COALESCE(total.tokens, 0)::bigint AS total_tokens, COALESCE(total.cost, 0) AS total_cost, COALESCE(total.requests, 0)::int AS total_requests
      FROM api_keys ak
      LEFT JOIN users us ON us.id = ak.user_id
      LEFT JOIN LATERAL (
        SELECT SUM(tokens_used) AS tokens, SUM(cost) AS cost, COUNT(*) AS requests
        FROM usage_records u WHERE u.api_key_id = ak.id AND u.created_at >= date_trunc('day', NOW())
      ) day ON TRUE
      LEFT JOIN LATERAL (
        SELECT SUM(tokens_used) AS tokens, SUM(cost) AS cost, COUNT(*) AS requests
        FROM usage_records u WHERE u.api_key_id = ak.id AND u.created_at >= date_trunc('month', NOW())
      ) month ON TRUE
      LEFT JOIN LATERAL (
        SELECT SUM(tokens_used) AS tokens, SUM(cost) AS cost, COUNT(*) AS requests
        FROM usage_records u WHERE u.api_key_id = ak.id
      ) total ON TRUE
      ORDER BY month_tokens DESC, ak.id ASC
      LIMIT $1
    `, [LIMIT_KEYS]);
    const ids = keys.rows.map(row => row.id);
    let limits = [];
    if (ids.length) {
      try {
        const limitsResult = await pool.query(`
          SELECT l.id, l.api_key_id, l.metric, l."window", l.limit_value, l.timezone
          FROM api_key_limits l WHERE l.api_key_id = ANY($1::int[]) AND l.enabled = TRUE
          ORDER BY l.api_key_id, l."window", l.metric
        `, [ids]);
        const now = new Date();
        for (const limit of limitsResult.rows) {
          let used = 0;
          try {
            const period = computePeriod(limit.window, limit.timezone || 'UTC', now);
            const r = await pool.query('SELECT used FROM api_key_limit_usage WHERE limit_id = $1 AND period_key = $2', [limit.id, period.key]);
            used = Number(r.rows[0]?.used || 0);
          } catch (_) { used = 0; }
          limit.used = used;
        }
        limits = limitsResult.rows;
      } catch (_) { limits = []; }
    }
    res.json({
      items: keys.rows.map(row => ({
        id: row.id,
        name: row.name,
        keyPrefix: row.key_prefix,
        enabled: row.enabled,
        userId: row.user_id,
        username: row.username,
        governance: {
          maxConcurrency: row.max_concurrency,
          noQueue: row.no_queue === true,
          maxSessions: row.max_sessions,
          sessionIdleTtlSeconds: row.session_idle_ttl_seconds,
        },
        today: { tokens: Number(row.today_tokens), cost: Number(row.today_cost), requests: Number(row.today_requests) },
        month: { tokens: Number(row.month_tokens), cost: Number(row.month_cost), requests: Number(row.month_requests) },
        total: { tokens: Number(row.total_tokens), cost: Number(row.total_cost), requests: Number(row.total_requests) },
        limits: limits.filter(limit => limit.api_key_id === row.id).map(limit => ({
          id: limit.id, metric: limit.metric, window: limit.window, limitValue: Number(limit.limit_value), used: Number(limit.used),
        })),
      })),
    });
  } catch (error) {
    Logger.error('[网关运行台] key-usage 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/gateway-console/models', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT m.id, m.name, m.alias, m.upstream_model_id, m.enabled, m.provider, p.name AS provider_name,
             p.enabled AS provider_enabled, p.base_url, p.format, p.endpoints, p.gateway_id, g.name AS gateway_name,
             COALESCE((to_jsonb(m)->>'context_window')::int, 0) AS context_window,
             m.output_kind, m.model_kind
      FROM models m
      LEFT JOIN providers p ON p.id = m.provider
      LEFT JOIN gateways g ON g.id = p.gateway_id
      WHERE m.enabled = TRUE
      ORDER BY m.provider, m.name
      LIMIT 500
    `);
    res.json({
      items: result.rows.map(row => ({
        id: row.id,
        name: row.name,
        alias: row.alias,
        upstreamModelId: row.upstream_model_id,
        enabled: row.enabled,
        providerId: row.provider,
        providerName: row.provider_name,
        providerEnabled: row.provider_enabled,
        gatewayId: row.gateway_id,
        gatewayName: row.gateway_name,
        format: row.format,
        endpoints: endpointLabels(row),
        contextWindow: row.context_window || null,
        outputKind: row.output_kind,
        modelKind: row.model_kind,
      })),
    });
  } catch (error) {
    Logger.error('[网关运行台] models 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/gateway-console/route-stats', requireAuth, requireAdmin, async (req, res) => {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), 90);
    const [totals, byModel, byStatus, byAttempt] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS requests,
          COUNT(*) FILTER (WHERE retry_count > 0)::int AS retried_requests,
          COUNT(*) FILTER (WHERE status = 'success')::int AS success,
          COUNT(*) FILTER (WHERE status <> 'success')::int AS failed,
          COALESCE(AVG(attempt_count), 0) AS avg_attempts,
          COALESCE(AVG(total_ms), 0) AS avg_total_ms
        FROM gateway_route_traces WHERE created_at >= NOW() - ($1::int * INTERVAL '1 day')`, [days]),
      pool.query(`SELECT COALESCE(selected_model, '(unknown)') AS model,
          COUNT(*)::int AS requests,
          COUNT(*) FILTER (WHERE retry_count > 0)::int AS retried,
          COUNT(*) FILTER (WHERE status <> 'success')::int AS failed,
          COALESCE(AVG(attempt_count), 0) AS avg_attempts,
          COALESCE(AVG(total_ms), 0) AS avg_total_ms
        FROM gateway_route_traces WHERE created_at >= NOW() - ($1::int * INTERVAL '1 day')
        GROUP BY 1 ORDER BY requests DESC LIMIT 50`, [days]),
      pool.query(`SELECT COALESCE(http_status, 0)::int AS status_code, COUNT(*)::int AS attempts
        FROM gateway_route_attempts WHERE created_at >= NOW() - ($1::int * INTERVAL '1 day')
        GROUP BY 1 ORDER BY attempts DESC LIMIT 50`, [days]),
      pool.query(`SELECT COALESCE(provider_id, '(unknown)') AS provider,
          COUNT(*)::int AS attempts,
          COUNT(*) FILTER (WHERE retried = TRUE)::int AS retried,
          COUNT(*) FILTER (WHERE http_status = 429)::int AS rate_limited,
          COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
        FROM gateway_route_attempts WHERE created_at >= NOW() - ($1::int * INTERVAL '1 day')
        GROUP BY 1 ORDER BY attempts DESC LIMIT 50`, [days]),
    ]);
    res.json({
      days,
      totals: {
        requests: totals.rows[0]?.requests || 0,
        retriedRequests: totals.rows[0]?.retried_requests || 0,
        success: totals.rows[0]?.success || 0,
        failed: totals.rows[0]?.failed || 0,
        avgAttempts: Number(totals.rows[0]?.avg_attempts || 0),
        avgTotalMs: Number(totals.rows[0]?.avg_total_ms || 0),
      },
      byModel: byModel.rows.map(row => ({ model: row.model, requests: row.requests, retried: row.retried, failed: row.failed, avgAttempts: Number(row.avg_attempts || 0), avgTotalMs: Number(row.avg_total_ms || 0) })),
      statusCodes: byStatus.rows,
      byProvider: byAttempt.rows,
    });
  } catch (error) {
    Logger.error('[网关运行台] route-stats 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

function booleanSafe(value) { return typeof value === 'string' ? value : null; }

function endpointLabels(row) {
  const labels = [];
  if (row.base_url) labels.push({ url: row.base_url, format: row.format || 'openai', label: 'Primary', enabled: true });
  for (const endpoint of Array.isArray(row.endpoints) ? row.endpoints : []) {
    if (!endpoint || typeof endpoint !== 'object') continue;
    labels.push({ url: endpoint.url || '', format: endpoint.format || row.format || 'openai', label: endpoint.label || '', enabled: endpoint.enabled !== false });
  }
  return labels;
}

module.exports = router;
module.exports.buildRequestFilter = buildRequestFilter;
