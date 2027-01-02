'use strict';

// 网关请求路由与尝试链追踪：只做观测，不改变路由决策、回退顺序或计费。
// 所有字段在写入前脱敏；不保存原始 API Key、Authorization 或带凭据 URL。

const crypto = require('node:crypto');
const { pool } = require('../models/database');
const Logger = require('../logger');

const MAX_ERROR_LENGTH = 500;
const MAX_METRICS_BYTES = 4096;

const SECRET_PATTERNS = [
  /sk-[a-z0-9_-]{6,}/gi,
  /(?:bearer\s+)[^\s,;]+/gi,
  /(?:api[_-]?key|authorization|access[_-]?token|secret|password)\s*[=:]\s*[^\s,;]+/gi,
  /(?:x-api-key|x-goog-api-key)\s*[:=]\s*[^\s,;]+/gi,
];
const TERMINAL_STATUSES = new Set(['success', 'failed', 'cancelled', 'timeout', 'rejected']);
const pendingByUsage = new Map();

function sanitizeText(value, max = MAX_ERROR_LENGTH) {
  if (value == null) return null;
  let text = typeof value === 'string' ? value : (value instanceof Error ? (value.message || value.name) : (() => { try { return JSON.stringify(value); } catch { return String(value); } })());
  text = String(text || '').replace(/[\r\n\t]+/g, ' ').trim();
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, '[redacted]');
  text = text.replace(/https?:\/\/[^\s/@]+@/gi, 'https://[redacted]@');
  text = text.replace(/https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?/gi, '[local-upstream]');
  return text.length > max ? text.slice(0, max) : text;
}

function fingerprintSecret(secret) {
  const text = String(secret || '');
  if (!text) return null;
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function endpointMeta(url) {
  const raw = String(url || '');
  if (!raw) return { label: null, host: null };
  try {
    const parsed = new URL(raw);
    return { label: parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.replace(/\/+$/, '') : 'Primary', host: parsed.host };
  } catch (_) {
    return { label: null, host: null };
  }
}

function requestTypeFor(req) {
  const p = String(req?.path || req?.originalUrl || '').split('?')[0].toLowerCase();
  if (p.includes('/messages')) return 'anthropic';
  if (p.includes('/responses')) return 'responses';
  if (p.includes('/interactions')) return 'interactions';
  if (p.includes('/gemini') || p.includes('generatecontent') || p.includes('/models/')) return 'gemini';
  if (p.includes('/chat/completions')) return 'chat';
  return p || req?.method || 'unknown';
}

function ensureState(req) {
  if (!req) return null;
  if (!req._routeTrace) {
    const startedAt = Date.now();
    req._routeTrace = {
      _req: req,
      traceId: crypto.randomUUID(),
      startedAt,
      startedAtIso: new Date(startedAt).toISOString(),
      endedAt: null,
      attempts: [],
      modelQueue: [],
      requestedModel: null,
      selectedModel: null,
      providerId: null,
      status: null,
      httpStatus: null,
      errorCode: null,
      errorMessage: null,
      usageRecordId: null,
      requestType: null,
      bindingSource: null,
      boundModel: null,
      ttftMs: null,
      attemptsPersisted: false,
      persistChain: Promise.resolve(),
      finalized: false,
    };
  }
  return req._routeTrace;
}

function beginRouteTrace(req, meta = {}) {
  const state = ensureState(req);
  if (!state) return null;
  state.requestType = meta.requestType || state.requestType || requestTypeFor(req);
  if (!state.requestedModel) state.requestedModel = sanitizeText(req._requestedModel || req.body?.model || null, 128);
  if (meta.startedAt && Number.isFinite(Number(meta.startedAt))) {
    state.startedAt = Number(meta.startedAt);
    state.startedAtIso = new Date(state.startedAt).toISOString();
  }
  return state;
}

function setRouteModelQueue(req, queue, meta = {}) {
  const state = ensureState(req);
  if (!state) return;
  state.modelQueue = Array.isArray(queue) ? queue.map(item => String(item || '').slice(0, 200)).filter(Boolean).slice(0, 50) : [];
  if (meta.requestedModel) state.requestedModel = sanitizeText(meta.requestedModel, 128);
  if (meta.requestType) state.requestType = meta.requestType;
  if (meta.bindingSource) state.bindingSource = sanitizeText(meta.bindingSource, 64);
  if (meta.boundModel) state.boundModel = sanitizeText(meta.boundModel, 200);
}

function startRouteAttempt(req, attempt = {}) {
  const state = ensureState(req);
  if (!state) return null;
  const startedAt = attempt.startedAt || Date.now();
  const record = {
    traceId: state.traceId,
    attemptNo: state.attempts.length + 1,
    stage: String(attempt.stage || 'model').slice(0, 16),
    modelId: sanitizeText(attempt.modelId || null, 200),
    upstreamModel: sanitizeText(attempt.upstreamModel || null, 200),
    providerId: sanitizeText(attempt.providerId || null, 200),
    endpointLabel: sanitizeText(attempt.endpointLabel || null, 100),
    endpointHost: sanitizeText(attempt.endpointHost || null, 200),
    credentialFingerprint: attempt.credentialFingerprint || null,
    status: 'running',
    httpStatus: null,
    errorClass: null,
    errorCode: null,
    errorMessage: null,
    retryable: false,
    startedAt,
    startedAtIso: new Date(startedAt).toISOString(),
    endedAt: null,
    durationMs: null,
    ttftMs: null,
    metrics: {},
    _req: req,
  };
  state.attempts.push(record);
  return record;
}

function finishRouteAttempt(attempt, result = {}) {
  if (!attempt) return;
  let metrics = {};
  if (result.metrics && typeof result.metrics === 'object') {
    try {
      const json = JSON.stringify(result.metrics);
      if (json.length <= MAX_METRICS_BYTES) metrics = JSON.parse(json);
      else metrics = { truncated: true, serviceTier: result.metrics.serviceTier || null };
      delete metrics.rate_limit;
      delete metrics.rateLimit;
    } catch (_) { metrics = {}; }
  }
  attempt.status = TERMINAL_STATUSES.has(result.status) ? result.status : (result.ok ? 'success' : 'failed');
  attempt.httpStatus = Number.isFinite(Number(result.httpStatus)) ? Number(result.httpStatus) : null;
  attempt.errorClass = sanitizeText(result.errorClass || null, 64);
  attempt.errorCode = sanitizeText(result.errorCode || null, 100);
  attempt.errorMessage = sanitizeText(result.errorMessage || null, MAX_ERROR_LENGTH);
  attempt.retryable = result.retryable === true;
  attempt.endedAt = Date.now();
  attempt.durationMs = Math.max(0, attempt.endedAt - attempt.startedAt);
  attempt.ttftMs = Number.isFinite(Number(result.ttftMs)) ? Math.round(Number(result.ttftMs)) : null;
  attempt.metrics = metrics;
}

function recordLocalAttempt(req, info = {}) {
  const attempt = startRouteAttempt(req, { stage: info.stage || 'model', ...info });
  finishRouteAttempt(attempt, {
    status: info.status || (info.httpStatus && info.httpStatus < 400 ? 'success' : 'failed'),
    httpStatus: info.httpStatus,
    errorClass: info.errorClass || (info.httpStatus === 429 ? 'rate_limited' : null),
    errorCode: info.errorCode,
    errorMessage: info.errorMessage,
    retryable: info.retryable === true,
    metrics: info.metrics,
  });
  return attempt;
}

function setRouteOutcome(req, outcome = {}) {
  const state = ensureState(req);
  if (!state) return;
  if (outcome.status) state.status = outcome.status;
  if (outcome.httpStatus != null) state.httpStatus = Number(outcome.httpStatus);
  if (outcome.selectedModel != null) state.selectedModel = sanitizeText(outcome.selectedModel, 200);
  if (outcome.providerId != null) state.providerId = sanitizeText(outcome.providerId, 200);
  if (outcome.errorCode != null) state.errorCode = sanitizeText(outcome.errorCode, 100);
  if (outcome.errorMessage != null) state.errorMessage = sanitizeText(outcome.errorMessage, MAX_ERROR_LENGTH);
  if (outcome.usageRecordId != null) state.usageRecordId = Number(outcome.usageRecordId) || null;
  if (outcome.ttftMs != null) state.ttftMs = Number.isFinite(Number(outcome.ttftMs)) ? Math.round(Number(outcome.ttftMs)) : null;
}

function attachRouteUsage(req, usageRecordId) {
  const state = req?._routeTrace;
  if (!state || usageRecordId == null) return;
  state.usageRecordId = Number(usageRecordId) || null;
  if (state.finalized) {
    state.persistChain = state.persistChain
      .then(() => writeRouteTrace(state))
      .catch(error => Logger.warn(`[路由追踪] 关联用量失败: ${error.message}`));
  }
  pendingByUsage.set(String(state.usageRecordId), state.persistChain);
  state.persistChain.finally(() => {
    setTimeout(() => { if (pendingByUsage.get(String(state.usageRecordId)) === state.persistChain) pendingByUsage.delete(String(state.usageRecordId)); }, 30000).unref?.();
  });
}

function attemptsForPersist(state) {
  const list = state.attempts || [];
  for (const attempt of list) {
    if (attempt._metrics?.syncRouteAttempt && (!attempt.endedAt || !attempt.status)) {
      try { attempt._metrics.syncRouteAttempt(); } catch (_) {}
    }
  }
  return list.map((attempt, index) => {
    const isLast = index === list.length - 1;
    const failed = attempt.status !== 'success' && attempt.status !== 'running';
    return {
      trace_id: state.traceId,
      attempt_no: attempt.attemptNo || index + 1,
      stage: attempt.stage,
      model_id: attempt.modelId,
      upstream_model: attempt.upstreamModel,
      provider_id: attempt.providerId,
      endpoint_label: attempt.endpointLabel,
      endpoint_host: attempt.endpointHost,
      credential_fingerprint: attempt.credentialFingerprint,
      status: attempt.status === 'running' ? (isLast ? 'failed' : 'failed') : attempt.status,
      http_status: attempt.httpStatus,
      error_class: attempt.errorClass,
      error_code: attempt.errorCode,
      error_message: attempt.errorMessage,
      retryable: attempt.retryable,
      retried: !isLast && failed,
      is_final: isLast,
      started_at: attempt.startedAtIso,
      ended_at: attempt.endedAt ? new Date(attempt.endedAt).toISOString() : null,
      duration_ms: attempt.durationMs,
      ttft_ms: attempt.ttftMs,
      metrics: attempt.metrics || {},
    };
  });
}

function contextSnapshot(state) {
  const req = state._req || {};
  const user = req.apiUser || req.authUser || req.session?.user || {};
  return {
    user_id: user.userId ?? user.id ?? null,
    team_id: user.teamId ?? user.team_id ?? null,
    api_key_id: user.keyId ?? null,
  };
}

function routeClassFor(error, status) {
  if (error?.name === 'TimeoutError' || error?.code === 'upstream_timeout' || error?.code === 'ETIMEDOUT') return 'timeout';
  if (error?.name === 'AbortError' || error?.code === 'ERR_CANCELED') return 'cancelled';
  if (Number(status) === 429) return 'rate_limited';
  if (error) return 'network_error';
  if (Number(status) >= 500) return 'upstream_error';
  if (Number(status) >= 400) return 'client_error';
  return null;
}

async function writeRouteTrace(state) {
  const req = state._req || {};
  const ctx = contextSnapshot(state);
  const disconnected = req._requestLifecycle?.signal?.aborted || req.aborted === true;
  const httpStatus = state.httpStatus != null ? state.httpStatus : (req.res?.statusCode ?? null);
  let status = state.status;
  if (!status) {
    if (disconnected) status = 'cancelled';
    else if (state.attempts.some(attempt => attempt.status === 'success')) status = 'success';
    else if (httpStatus != null && httpStatus < 400) status = 'success';
    else status = 'failed';
  }
  const lastAttempt = state.attempts[state.attempts.length - 1];
  const endedAt = state.endedAt || Date.now();
  const totalMs = Math.max(0, endedAt - state.startedAt);
  const ttftMs = state.ttftMs != null ? state.ttftMs : (lastAttempt?.ttftMs ?? null);
  const selectedModel = state.selectedModel || lastAttempt?.modelId || (state.modelQueue.length ? state.modelQueue[state.modelQueue.length - 1] : null);
  for (const attempt of state.attempts) {
    if (attempt.status === 'running' || !attempt.endedAt) {
      const m = attempt._metrics;
      const err = m?.routeError || null;
      const st = m?.routeStatus || attempt.httpStatus || 502;
      attempt.status = err?.name === 'AbortError' ? 'cancelled' : (routeClassFor(err, st) === 'timeout' ? 'timeout' : 'failed');
      attempt.httpStatus = attempt.httpStatus || st;
      attempt.errorMessage = attempt.errorMessage || sanitizeText(err?.message || `HTTP ${st}`);
      attempt.errorCode = attempt.errorCode || sanitizeText(err?.code || err?.name || null, 100);
      attempt.errorClass = attempt.errorClass || routeClassFor(err, st);
      attempt.endedAt = attempt.endedAt || Date.now();
      attempt.durationMs = Math.max(0, attempt.endedAt - attempt.startedAt);
    }
  }
  const finalErrorMessage = sanitizeText(state.errorMessage || lastAttempt?.errorMessage || null);
  const finalErrorCode = sanitizeText(state.errorCode || lastAttempt?.errorCode || null, 100);
  const errorMessage = finalErrorMessage;
  const errorCode = finalErrorCode;
  const providerId = state.providerId || lastAttempt?.providerId || null;
  const sessionKey = (() => { try { return require('./session-identity').extractRequestIdentity(req).logicalSessionKey || null; } catch (_) { return null; } })();
  const requestSource = (() => { try { return require('./request-source').clientMetaFromReq(req).requestSource || null; } catch (_) { return null; } })();
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;
    const row = await client.query(`INSERT INTO gateway_route_traces
      (trace_id, logical_request_id, user_id, team_id, api_key_id, request_type, requested_model, model_queue,
       selected_model, provider_id, status, http_status, error_code, error_message, attempt_count, retry_count,
       started_at, ended_at, total_ms, ttft_ms, usage_record_id, request_source, session_key, binding_source, bound_model)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)
      ON CONFLICT (trace_id) DO UPDATE SET
        logical_request_id = COALESCE(EXCLUDED.logical_request_id, gateway_route_traces.logical_request_id),
        user_id = COALESCE(EXCLUDED.user_id, gateway_route_traces.user_id),
        team_id = COALESCE(EXCLUDED.team_id, gateway_route_traces.team_id),
        api_key_id = COALESCE(EXCLUDED.api_key_id, gateway_route_traces.api_key_id),
        request_type = EXCLUDED.request_type,
        requested_model = EXCLUDED.requested_model,
        model_queue = EXCLUDED.model_queue,
        selected_model = EXCLUDED.selected_model,
        provider_id = EXCLUDED.provider_id,
        status = EXCLUDED.status,
        http_status = EXCLUDED.http_status,
        error_code = EXCLUDED.error_code,
        error_message = EXCLUDED.error_message,
        attempt_count = EXCLUDED.attempt_count,
        retry_count = EXCLUDED.retry_count,
        started_at = EXCLUDED.started_at,
        ended_at = EXCLUDED.ended_at,
        total_ms = EXCLUDED.total_ms,
        ttft_ms = EXCLUDED.ttft_ms,
        usage_record_id = COALESCE(EXCLUDED.usage_record_id, gateway_route_traces.usage_record_id),
        request_source = EXCLUDED.request_source,
        session_key = EXCLUDED.session_key,
        binding_source = COALESCE(EXCLUDED.binding_source, gateway_route_traces.binding_source),
        bound_model = COALESCE(EXCLUDED.bound_model, gateway_route_traces.bound_model)`,
    [state.traceId, req._quotaRequestContext?.id || req._upstreamAttemptContext?.requestId || null,
      ctx.user_id, ctx.team_id, ctx.api_key_id, state.requestType, state.requestedModel,
      JSON.stringify(state.modelQueue || []), selectedModel, providerId, status, httpStatus,
      errorCode, errorMessage, state.attempts.length, Math.max(0, state.attempts.length - 1),
      state.startedAtIso, new Date(endedAt).toISOString(), totalMs, ttftMs, state.usageRecordId,
      requestSource, sessionKey, state.bindingSource || null, state.boundModel || null]);
    if (!state.attemptsPersisted) {
      const attempts = attemptsForPersist(state);
      for (const a of attempts) {
        await client.query(`INSERT INTO gateway_route_attempts
          (trace_id, attempt_no, stage, model_id, upstream_model, provider_id, endpoint_label, endpoint_host,
           credential_fingerprint, status, http_status, error_class, error_code, error_message,
           retryable, retried, is_final, started_at, ended_at, duration_ms, ttft_ms, metrics)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22::jsonb)`,
        [a.trace_id, a.attempt_no, a.stage, a.model_id, a.upstream_model, a.provider_id, a.endpoint_label, a.endpoint_host,
          a.credential_fingerprint, a.status, a.http_status, a.error_class, a.error_code, a.error_message,
          a.retryable, a.retried, a.is_final, a.started_at, a.ended_at, a.duration_ms, a.ttft_ms,
          JSON.stringify(a.metrics || {})]);
      }
      state.attemptsPersisted = true;
    }
    await client.query('COMMIT');
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    throw error;
  } finally {
    client.release();
  }
}

function persistRouteTrace(req) {
  const state = req?._routeTrace;
  if (!state) return Promise.resolve();
  state.endedAt = state.endedAt || Date.now();
  return state.persistChain
    .then(() => writeRouteTrace(state))
    .catch(error => {
      Logger.warn(`[路由追踪] 写入失败: ${error.message}`);
    });
}

function finalizeRouteTraceOnResponse(req, res) {
  const state = ensureState(req);
  if (!state || state.finalized) return;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    state.finalized = true;
    state.endedAt = state.endedAt || Date.now();
    if (res.statusCode && state.httpStatus == null) state.httpStatus = res.statusCode;
    if (req._requestLifecycle?.signal?.aborted) state.status = 'cancelled';
    persistRouteTrace(req);
  };
  res.once('finish', finish);
  res.once('close', finish);
}

function routeTraceSnapshot(req) {
  const state = req?._routeTrace;
  if (!state) return null;
  return {
    traceUid: state.traceId,
    requestType: state.requestType,
    requestedModel: state.requestedModel,
    modelQueue: state.modelQueue,
    selectedModel: state.selectedModel,
    providerId: state.providerId,
    status: state.status,
    httpStatus: state.httpStatus,
    errorCode: state.errorCode,
    errorMessage: state.errorMessage,
    attemptCount: state.attempts.length,
    retryCount: Math.max(0, state.attempts.length - 1),
    ttftMs: state.ttftMs,
    usageRecordId: state.usageRecordId,
    startedAt: state.startedAtIso,
    attempts: state.attempts.map(attempt => ({
      attemptNo: attempt.attemptNo,
      stage: attempt.stage,
      modelId: attempt.modelId,
      upstreamModel: attempt.upstreamModel,
      providerId: attempt.providerId,
      endpointLabel: attempt.endpointLabel,
      endpointHost: attempt.endpointHost,
      credentialFingerprint: attempt.credentialFingerprint,
      status: attempt.status,
      httpStatus: attempt.httpStatus,
      errorClass: attempt.errorClass,
      errorCode: attempt.errorCode,
      errorMessage: attempt.errorMessage,
      retryable: attempt.retryable,
      durationMs: attempt.durationMs,
      ttftMs: attempt.ttftMs,
    })),
  };
}

function errorMessageFromBody(body) {
  if (body == null) return null;
  if (typeof body === 'string') return body;
  if (typeof body === 'object') {
    return body.error?.message || body.message || body.error || null;
  }
  return String(body);
}

function errorCodeFromBody(body) {
  if (!body || typeof body !== 'object') return null;
  return body.error?.code || body.error?.type || body.code || body.type || null;
}

function errorClassFor(error, status) {
  if (error?.name === 'TimeoutError' || error?.code === 'upstream_timeout' || error?.code === 'ETIMEDOUT') return 'timeout';
  if (error?.name === 'AbortError' || error?.code === 'ERR_CANCELED') return 'cancelled';
  if (Number(status) === 429) return 'rate_limited';
  if (error) return 'network_error';
  if (Number(status) >= 500) return 'upstream_error';
  if (Number(status) >= 400) return 'client_error';
  return null;
}

function maskTraceForUser(trace, attempts = []) {
  if (!trace) return null;
  return {
    traceUid: trace.trace_id,
    requestType: trace.request_type,
    requestedModel: trace.requested_model,
    modelQueue: trace.model_queue || [],
    selectedModel: trace.selected_model,
    bindingSource: trace.binding_source || null,
    boundModel: trace.bound_model || null,
    providerId: trace.provider_id,
    status: trace.status,
    httpStatus: trace.http_status,
    errorCode: trace.error_code,
    errorMessage: trace.error_message,
    attemptCount: trace.attempt_count,
    retryCount: trace.retry_count,
    totalMs: trace.total_ms,
    ttftMs: trace.ttft_ms,
    usageRecordId: trace.usage_record_id,
    startedAt: trace.started_at,
    endedAt: trace.ended_at,
    attempts: (attempts || []).map(attempt => ({
      attemptNo: attempt.attempt_no,
      status: attempt.status,
      httpStatus: attempt.http_status,
      errorClass: attempt.error_class,
      errorCode: attempt.error_code,
      errorMessage: attempt.error_message,
      retryable: attempt.retryable,
      retried: attempt.retried,
      isFinal: attempt.is_final,
      durationMs: attempt.duration_ms,
      ttftMs: attempt.ttft_ms,
      model: attempt.model_id || attempt.upstream_model || null,
      provider: attempt.provider_id || null,
      stage: attempt.stage,
    })),
  };
}

async function loadTraceWithAttempts(trace, { admin = false } = {}) {
  if (!trace) return null;
  const attempts = (await pool.query(
    'SELECT * FROM gateway_route_attempts WHERE trace_id = $1 ORDER BY attempt_no ASC, id ASC LIMIT 100', [trace.trace_id]
  )).rows;
  if (!admin) return maskTraceForUser(trace, attempts);
  return {
    traceUid: trace.trace_id,
    logicalRequestId: trace.logical_request_id,
    requestType: trace.request_type,
    requestedModel: trace.requested_model,
    modelQueue: trace.model_queue || [],
    selectedModel: trace.selected_model,
    bindingSource: trace.binding_source || null,
    boundModel: trace.bound_model || null,
    providerId: trace.provider_id,
    status: trace.status,
    httpStatus: trace.http_status,
    errorCode: trace.error_code,
    errorMessage: trace.error_message,
    attemptCount: trace.attempt_count,
    retryCount: trace.retry_count,
    startedAt: trace.started_at,
    endedAt: trace.ended_at,
    totalMs: trace.total_ms,
    ttftMs: trace.ttft_ms,
    usageRecordId: trace.usage_record_id,
    requestSource: trace.request_source,
    sessionKey: trace.session_key,
    attempts: attempts.map(attempt => ({
      attemptNo: attempt.attempt_no,
      stage: attempt.stage,
      modelId: attempt.model_id,
      upstreamModel: attempt.upstream_model,
      providerId: attempt.provider_id,
      endpointLabel: attempt.endpoint_label,
      endpointHost: attempt.endpoint_host,
      credentialFingerprint: attempt.credential_fingerprint,
      status: attempt.status,
      httpStatus: attempt.http_status,
      errorClass: attempt.error_class,
      errorCode: attempt.error_code,
      errorMessage: attempt.error_message,
      retryable: attempt.retryable,
      retried: attempt.retried,
      isFinal: attempt.is_final,
      startedAt: attempt.started_at,
      endedAt: attempt.ended_at,
      durationMs: attempt.duration_ms,
      ttftMs: attempt.ttft_ms,
      metrics: attempt.metrics || {},
    })),
  };
}

async function readTraceForUsage(usageRecordId, { admin = false, userId = null } = {}) {
  if (usageRecordId == null) return null;
  const pending = pendingByUsage.get(String(usageRecordId));
  if (pending) { try { await pending; } catch (_) {} }
  const result = await pool.query(
    `SELECT * FROM gateway_route_traces WHERE usage_record_id = $1 ${userId != null && !admin ? 'AND user_id = $2' : ''} ORDER BY created_at DESC LIMIT 1`,
    userId != null && !admin ? [usageRecordId, userId] : [usageRecordId]
  );
  if (!result.rows.length) return null;
  return loadTraceWithAttempts(result.rows[0], { admin });
}

async function readTraceByUid(traceUid, { admin = false, userId = null } = {}) {
  const result = await pool.query(
    `SELECT * FROM gateway_route_traces WHERE trace_id = $1 ${userId != null && !admin ? 'AND user_id = $2' : ''}`,
    userId != null && !admin ? [traceUid, userId] : [traceUid]
  );
  if (!result.rows.length) return null;
  return loadTraceWithAttempts(result.rows[0], { admin });
}

async function readPendingTraceForRequest(req) {
  const state = req?._routeTrace;
  if (!state) return null;
  try { await state.persistChain; } catch (_) {}
  return readTraceByUid(state.traceId, { admin: true });
}

module.exports = {
  beginRouteTrace,
  setRouteModelQueue,
  startRouteAttempt,
  finishRouteAttempt,
  recordLocalAttempt,
  setRouteOutcome,
  attachRouteUsage,
  persistRouteTrace,
  finalizeRouteTraceOnResponse,
  routeTraceSnapshot,
  sanitizeText,
  fingerprintSecret,
  endpointMeta,
  errorMessageFromBody,
  errorCodeFromBody,
  errorClassFor,
  requestTypeFor,
  maskTraceForUser,
  loadTraceWithAttempts,
  readTraceForUsage,
  readTraceByUid,
  readPendingTraceForRequest,
};
