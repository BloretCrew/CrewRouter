'use strict';

const {
  evaluatePerformanceSample,
  computeContentFlow,
  PERFORMANCE_COLUMN_TYPES,
  PERFORMANCE_POLICY_VERSION,
} = require('./model-performance');

/**
 * Per-request latency / throughput metrics for gateway calls.
 *
 * Timing starts when the request reaches the server (before body parsing when
 * the caller provides `req._requestStartedAt`). One request may make several
 * upstream attempts (model queue fallback, key fallback); only the last
 * successful attempt is used for the usage record.
 */

function textByteLength(value) {
  if (value == null) return 0;
  const text = String(value);
  if (!text) return 0;
  if (typeof Buffer !== 'undefined') return Buffer.byteLength(text);
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  return encodeURIComponent(text).replace(/%[0-9A-F]{2}/gi, 'x').length;
}

const MAX_RATE_LIMIT_HEADERS = 40;const MAX_HEADER_VALUE = 128;
const MAX_FORWARDED_VALUE = 1024;
const MAX_PROCESSING_MS = 24 * 60 * 60 * 1000;

function sanitizeMetricError(message) {
  let text = String(message || '').replace(/[\r\n\t]+/g, ' ').trim();
  text = text.replace(/sk-[a-z0-9_-]{6,}/gi, '[redacted]')
    .replace(/(?:bearer\s+)[^\s,;]+/gi, '[redacted]')
    .replace(/(?:api[_-]?key|authorization|access[_-]?token|secret|password)\s*[=:]\s*[^\s,;]+/gi, '[redacted]')
    .replace(/(?:x-api-key|x-goog-api-key)\s*[:=]\s*[^\s,;]+/gi, '[redacted]')
    .replace(/https?:\/\/[^\s/@]+@/gi, 'https://[redacted]@')
    .replace(/https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?/gi, '[local-upstream]');
  return text.slice(0, 500);
}

const RATE_LIMIT_PREFIXES = ['x-ratelimit-', 'anthropic-ratelimit-', 'anthropic-fast-'];
const FORWARDED_HEADERS = new Set(['openai-processing-ms']);

const METRIC_COLUMNS = [
  'is_stream',
  'ttft_ms',
  'upstream_first_byte_ms',
  'generation_ms',
  'tpot_ms',
  'output_tps',
  'e2e_ms',
  'upstream_processing_ms',
  'service_tier',
  'rate_limit',
  'cache_creation_tokens',
  'reasoning_tokens',
  'queued_ms',
  'masking_ms',
  'connect_send_ms',
  'error_message',
  ...PERFORMANCE_COLUMN_TYPES.map(([name]) => name),
];

const USAGE_METRIC_COLUMNS = METRIC_COLUMNS.join(', ');

function now() {
  return Date.now();
}

function toFiniteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function roundInt(value) {
  if (value == null) return null;
  const n = Math.round(value);
  return Number.isFinite(n) ? n : null;
}

function round3(value) {
  if (value == null) return null;
  return Math.round(value * 1000) / 1000;
}

function sanitizeHeaderValue(value, maxLength = MAX_HEADER_VALUE) {
  if (value == null) return null;
  const text = String(value).replace(/[\r\n\0]/g, ' ').trim();
  if (!text) return null;
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

function normalizeHeaders(headers) {
  const result = new Map();
  if (!headers) return result;
  if (typeof headers.forEach === 'function' && typeof headers.get === 'function') {
    headers.forEach((value, key) => {
      const name = String(key || '').toLowerCase();
      if (name) result.set(name, String(value));
    });
    return result;
  }
  if (typeof headers.entries === 'function') {
    for (const [key, value] of headers.entries()) {
      const name = String(key || '').toLowerCase();
      if (name) result.set(name, Array.isArray(value) ? value.join(', ') : String(value));
    }
    return result;
  }
  for (const [key, value] of Object.entries(headers)) {
    const name = String(key || '').toLowerCase();
    if (!name) continue;
    result.set(name, Array.isArray(value) ? value.join(', ') : String(value));
  }
  return result;
}

function parseIntegerHeader(value, min, max) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
  const n = Math.round(Number(text));
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

function parseRateLimitHeaders(headers) {
  const map = normalizeHeaders(headers);
  const values = {};
  let openai = false;
  let anthropic = false;
  let fast = false;

  for (const [name, rawValue] of map) {
    const matched = RATE_LIMIT_PREFIXES.some(prefix => name.startsWith(prefix));
    if (!matched) continue;
    if (Object.keys(values).length >= MAX_RATE_LIMIT_HEADERS) break;
    const value = sanitizeHeaderValue(rawValue);
    if (!value) continue;
    values[name] = value;
    if (name.startsWith('x-ratelimit-')) openai = true;
    if (name.startsWith('anthropic-ratelimit-')) anthropic = true;
    if (name.startsWith('anthropic-fast-')) fast = true;
  }

  const processingMs = parseIntegerHeader(map.get('openai-processing-ms'), 0, MAX_PROCESSING_MS);
  const retryAfter = sanitizeHeaderValue(map.get('retry-after'));
  const requestId = sanitizeHeaderValue(map.get('x-request-id') || map.get('anthropic-request-id') || map.get('request-id'));

  if (!Object.keys(values).length && processingMs == null && !retryAfter) return null;

  let vendor = 'unknown';
  if ((openai || fast) && anthropic) vendor = 'mixed';
  else if (openai || fast) vendor = 'openai';
  else if (anthropic) vendor = 'anthropic';

  return {
    vendor,
    headers: values,
    retry_after: retryAfter,
    processing_ms: processingMs,
    request_id: requestId,
  };
}

function normalizeServiceTier(value) {
  if (value == null) return null;
  const text = String(value).trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,32}$/.test(text)) return null;
  return text;
}

function isObservableHeader(name) {
  return FORWARDED_HEADERS.has(name) || RATE_LIMIT_PREFIXES.some(prefix => name.startsWith(prefix));
}

function forwardUpstreamHeaders(res, headers) {
  if (!res || res.headersSent) return;
  const map = normalizeHeaders(headers);
  let forwarded = 0;
  for (const [name, rawValue] of map) {
    if (forwarded >= MAX_RATE_LIMIT_HEADERS) break;
    if (!isObservableHeader(name)) continue;
    if (!/^[a-z0-9-]+$/.test(name)) continue;
    const value = sanitizeHeaderValue(rawValue, MAX_FORWARDED_VALUE);
    if (!value) continue;
    res.setHeader(name, value);
    forwarded++;
  }
}

class AttemptMetrics {
  constructor(owner, options = {}) {
    this.owner = owner;
    this.stream = !!options.stream;
    this.model = options.model || null;
    this.providerId = options.providerId || null;
    this.format = options.format || null;
    this.startedAt = now();
    this.headersAt = null;
    this.firstByteAt = null;
    this.firstTokenAt = null;
    this.lastTokenAt = null;
    this.firstTextAt = null;
    this.firstReasoningAt = null;
    this.contentEvents = [];
    this.contentBytes = 0;
    this.tokenKinds = new Set();
    this.rateLimit = null;
    this.processingMs = null;
    this.requestId = null;
    this.serviceTier = normalizeServiceTier(options.serviceTier);
    this.snapshot = null;
    this.routeAttempt = null;
    this.routeStatus = null;
    this.routeError = null;
    this.routeRetryable = false;
    this.routeEndpoint = null;
    try {
      const req = owner?.req;
      const context = req?._upstreamAttemptContext;
      if (req?._routeTrace && options.providerId) {
        const routeTrace = require('./gateway-route-trace');
        this.routeAttempt = routeTrace.startRouteAttempt(req, {
          stage: 'model',
          modelId: options.modelId || context?.quotaModel?.id || null,
          upstreamModel: options.model || null,
          providerId: options.providerId || null,
          endpointLabel: context?.routeEndpoint?.label || null,
          endpointHost: context?.routeEndpoint?.host || null,
          credentialFingerprint: context?.routeCredentialFingerprint || null,
          startedAt: this.startedAt,
        });
        if (this.routeAttempt) this.routeAttempt._metrics = this;
      }
    } catch (_) { /* tracing must never break metrics */ }
  }

  setRouteEndpoint(url) {
    if (!this.routeAttempt) return;
    try {
      const meta = require('./gateway-route-trace').endpointMeta(url);
      this.routeEndpoint = meta;
      this.routeAttempt.endpointLabel = this.routeAttempt.endpointLabel || meta.label;
      this.routeAttempt.endpointHost = this.routeAttempt.endpointHost || meta.host;
    } catch (_) {}
  }

  noteRouteResponse(status) {
    this.routeStatus = Number(status) || null;
    if (this.routeAttempt) {
      this.routeAttempt.httpStatus = this.routeStatus;
      if (this.routeStatus >= 400) this.routeRetryable = [408, 429].includes(this.routeStatus) || this.routeStatus >= 500;
    }
  }

  noteRouteError(error) {
    this.routeError = error || new Error('upstream error');
    if (!this.routeAttempt) return;
    const status = Number.isInteger(error?.status) ? error.status : (error?.response?.status || null);
    if (status) {
      this.routeStatus = status;
      this.routeAttempt.httpStatus = status;
    }
    this.routeRetryable = this.routeRetryable || !!(error && error.code && ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'].includes(error.code));
  }

  noteRouteHttpError(status, body) {
    this.routeStatus = Number(status) || this.routeStatus;
    let message = null;
    let code = null;
    if (body && typeof body === 'object') {
      message = body.error?.message || body.message || body.error || null;
      code = body.error?.code || body.error?.type || body.code || body.type || null;
    } else if (typeof body === 'string') {
      message = body;
    }
    this.routeError = Object.assign(new Error(message || `HTTP ${this.routeStatus || 502}`), { code: code || undefined });
    this.routeRetryable = [408, 429].includes(Number(this.routeStatus)) || Number(this.routeStatus) >= 500;
    if (this.routeAttempt) {
      this.routeAttempt.httpStatus = this.routeStatus || null;
    }
    this.syncRouteAttempt();
  }

  setRouteRetryable(value) {
    this.routeRetryable = this.routeRetryable || value === true;
  }

  syncRouteAttempt() {
    if (!this.routeAttempt || this.routeAttempt.endedAt) return;
    try {
      const routeTrace = require('./gateway-route-trace');
      const snapshot = this.snapshot || {};
      let status = 'success';
      let error = null;
      if (this.routeError) {
        const aborted = this.routeError?.name === 'AbortError' || this.routeError?.code === 'ERR_CANCELED';
        const timedOut = routeTrace.errorClassFor(this.routeError, this.routeStatus) === 'timeout';
        status = aborted ? 'cancelled' : (timedOut ? 'timeout' : 'failed');
        error = this.routeError;
      } else if (this.routeStatus && this.routeStatus >= 400) {
        status = 'failed';
      } else if (snapshot.completed === false) {
        status = 'failed';
      }
      routeTrace.finishRouteAttempt(this.routeAttempt, {
        status,
        httpStatus: this.routeStatus,
        errorClass: error ? routeTrace.errorClassFor(error, this.routeStatus) : (snapshot.completed === false ? 'stream_error' : null),
        errorCode: error?.code || error?.name || null,
        errorMessage: error?.message || null,
        retryable: this.routeRetryable,
        ttftMs: snapshot.ttftMs,
        metrics: {
          format: snapshot.format || null,
          model: snapshot.model || null,
          providerId: snapshot.providerId || null,
          e2eMs: snapshot.e2eMs,
          ttftMs: snapshot.ttftMs,
          generationMs: snapshot.generationMs,
          outputTps: snapshot.outputTps,
          serviceTier: snapshot.serviceTier,
          promptTokens: snapshot.promptTokens,
          completionTokens: snapshot.completionTokens,
        },
      });
    } catch (_) { /* tracing must never break metrics */ }
  }

  captureHeaders(headers) {
    if (this.headersAt == null) this.headersAt = now();
    const parsed = parseRateLimitHeaders(headers);
    if (!parsed) return;
    this.rateLimit = parsed;
    this.processingMs = parsed.processing_ms;
    this.requestId = parsed.request_id || this.requestId;
  }

  markFirstByte() {
    if (this.firstByteAt == null) this.firstByteAt = now();
  }

  markToken(kind = 'content', byteLength = 0) {
    this.markFirstByte();
    const at = now();
    if (this.firstTokenAt == null) this.firstTokenAt = at;
    this.lastTokenAt = at;
    if (kind) this.tokenKinds.add(kind);
    if (kind === 'reasoning' && this.firstReasoningAt == null) this.firstReasoningAt = at;
    if (kind === 'content') {
      if (this.firstTextAt == null) this.firstTextAt = at;
      const size = Math.max(0, Math.round(Number(byteLength) || 0));
      if (size > 0) {
        this.contentBytes += size;
        this.contentEvents.push({ at, bytes: this.contentBytes });
        if (this.contentEvents.length > 4096) {
          this.contentEvents = this.contentEvents.filter((_, index, list) => index % 2 === 0 || index === list.length - 1);
        }
      }
    }
  }

  setServiceTier(value) {
    const tier = normalizeServiceTier(value);
    if (tier) this.serviceTier = tier;
  }

  finish({ promptTokens = null, completionTokens = null, completed = true, cacheCreationTokens = null, reasoningTokens = null } = {}) {
    if (this.snapshot) return this.snapshot;
    if (cacheCreationTokens != null) this.cacheCreationTokens = Number(cacheCreationTokens) || 0;
    if (reasoningTokens != null) this.reasoningTokens = Number(reasoningTokens) || 0;

    const endedAt = now();
    const prompt = toFiniteNumber(promptTokens);
    const completion = toFiniteNumber(completionTokens);
    const firstByteAt = this.firstByteAt != null ? this.firstByteAt : this.headersAt;
    if (this.owner?.req) {
      const mask = this.owner.req._masking?.durationMs;
      if (mask != null && this.maskingMs == null) this.maskingMs = mask;
      const queued = this.owner.req._apiKeyGovernance?.waitMs;
      if (queued != null && this.queuedMs == null) this.queuedMs = queued;
    }

    const ttftMs = this.firstTokenAt != null ? Math.max(0, this.firstTokenAt - this.owner.startedAt) : null;
    const generationMs = this.firstTokenAt != null && this.lastTokenAt != null
      ? Math.max(0, this.lastTokenAt - this.firstTokenAt)
      : null;

    let tpotMs = null;
    if (generationMs != null && completion != null && completion > 1) {
      tpotMs = generationMs / (completion - 1);
    }

    const e2eMs = Math.max(0, endedAt - this.owner.startedAt);
    let outputTps = null;
    if (generationMs != null && generationMs > 0 && completion != null && completion > 0) {
      outputTps = completion / (generationMs / 1000);
    }

    const ttftRounded = roundInt(ttftMs);
    const generationRounded = roundInt(generationMs);
    const e2eRounded = roundInt(e2eMs);
    const firstTextMs = this.firstTextAt != null ? roundInt(Math.max(0, this.firstTextAt - this.owner.startedAt)) : null;
    const firstReasoningMs = this.firstReasoningAt != null
      ? roundInt(Math.max(0, this.firstReasoningAt - this.owner.startedAt))
      : null;
    const reasoning = Math.max(0, toFiniteNumber(this.reasoningTokens) || 0);
    const flowFrom = reasoning > 0 && firstTextMs > 0 ? firstTextMs : ttftRounded;
    const contentEvents = this.contentEvents.map(event => ({
      at: event.at - this.owner.startedAt,
      bytes: event.bytes,
    }));
    const flowMs = computeContentFlow(contentEvents, flowFrom);
    const evaluation = evaluatePerformanceSample({
      isStream: this.stream,
      completed: completed !== false,
      completionTokens: completion,
      reasoningTokens: reasoning,
      ttftMs: ttftRounded,
      generationMs: generationRounded,
      e2eMs: e2eRounded,
      firstTextMs,
      firstReasoningMs,
      flowMs,
    });

    this.snapshot = {
      isStream: this.stream,
      ttftMs: ttftRounded,
      upstreamFirstByteMs: firstByteAt != null ? roundInt(firstByteAt - this.startedAt) : null,
      generationMs: generationRounded,
      tpotMs: round3(tpotMs),
      outputTps: round3(outputTps),
      e2eMs: e2eRounded,
      upstreamProcessingMs: this.processingMs,
      serviceTier: this.serviceTier,
      rateLimit: this.rateLimit,
      promptTokens: prompt,
      completionTokens: completion,
      completed: completed !== false,
      model: this.model,
      providerId: this.providerId,
      format: this.format,
      tokenKinds: Array.from(this.tokenKinds),
      cacheCreationTokens: toFiniteNumber(this.cacheCreationTokens),
      reasoningTokens: toFiniteNumber(this.reasoningTokens),
      firstTextMs,
      firstReasoningMs,
      flowMs,
      performanceEligible: evaluation.performanceEligible,
      decodeEligible: evaluation.decodeEligible,
      decodeTokens: evaluation.decodeTokens,
      decodeMs: evaluation.decodeMs,
      decodeExclusion: evaluation.decodeExclusion,
      metricSchemaVersion: PERFORMANCE_POLICY_VERSION,
      queuedMs: this.queuedMs != null ? roundInt(this.queuedMs) : null,
      maskingMs: this.maskingMs != null ? roundInt(this.maskingMs) : null,
      connectSendMs: this.connectSendMs != null ? roundInt(this.connectSendMs) : null,
      errorMessage: this.routeError ? sanitizeMetricError(this.routeError.message) : null,
    };
    this.owner.lastSnapshot = this.snapshot;
    this.syncRouteAttempt();
    return this.snapshot;
  }
}

class RequestMetrics {
  constructor(req) {
    this.req = req;
    const provided = Number(req && req._requestStartedAt);
    this.startedAt = Number.isFinite(provided) && provided > 0 ? provided : now();
    this.current = null;
    this.lastSnapshot = null;
  }

  beginAttempt(options = {}) {
    const attempt = new AttemptMetrics(this, options);
    this.current = attempt;
    this.lastSnapshot = null;
    if (this.req && this.req._upstreamAttemptContext) {
      this.req._upstreamAttemptContext.metrics = attempt;
    }
    return attempt;
  }

  fallbackSnapshot({ stream = false, completionTokens = null, promptTokens = null, serviceTier = null } = {}) {
    const attempt = new AttemptMetrics(this, { stream, serviceTier });
    const snapshot = attempt.finish({ promptTokens, completionTokens, completed: true });
    return snapshot;
  }
}

function getRequestMetrics(req) {
  if (!req) return new RequestMetrics(null);
  if (req._requestMetrics instanceof RequestMetrics) return req._requestMetrics;
  const metrics = new RequestMetrics(req);
  req._requestMetrics = metrics;
  return metrics;
}

function getActiveAttempt(req) {
  return getRequestMetrics(req).current;
}

function markActiveToken(req, kind = 'content', byteLength = 0) {
  const attempt = getActiveAttempt(req);
  if (attempt) attempt.markToken(kind, byteLength);
}

function markActiveFirstByte(req) {
  const attempt = getActiveAttempt(req);
  if (attempt) attempt.markFirstByte();
}

function usageMetricPlaceholders(baseIndex) {
  const start = Number.isInteger(baseIndex) && baseIndex > 0 ? baseIndex : 1;
  return METRIC_COLUMNS.map((_, index) => `$${start + index}`).join(', ');
}

function usageMetricValues(snapshot) {
  const s = snapshot || {};
  return [
    typeof s.isStream === 'boolean' ? s.isStream : null,
    roundInt(s.ttftMs),
    roundInt(s.upstreamFirstByteMs),
    roundInt(s.generationMs),
    round3(s.tpotMs),
    round3(s.outputTps),
    roundInt(s.e2eMs),
    roundInt(s.upstreamProcessingMs),
    normalizeServiceTier(s.serviceTier),
    s.rateLimit || null,
    roundInt(s.cacheCreationTokens),
    roundInt(s.reasoningTokens),
    roundInt(s.queuedMs),
    roundInt(s.maskingMs),
    roundInt(s.connectSendMs),
    s.errorMessage ? String(s.errorMessage).slice(0, 500) : null,
    typeof s.performanceEligible === 'boolean' ? s.performanceEligible : null,
    roundInt(s.decodeMs),
    roundInt(s.decodeTokens),
    typeof s.decodeEligible === 'boolean' ? s.decodeEligible : null,
    s.decodeExclusion ? String(s.decodeExclusion).slice(0, 40) : null,
    roundInt(s.firstTextMs),
    roundInt(s.firstReasoningMs),
    roundInt(s.flowMs),
    roundInt(s.metricSchemaVersion),
  ];
}

module.exports = {
  METRIC_COLUMNS,
  USAGE_METRIC_COLUMNS,
  RequestMetrics,
  AttemptMetrics,
  getRequestMetrics,
  getActiveAttempt,
  markActiveFirstByte,
  markActiveToken,
  normalizeServiceTier,
  parseRateLimitHeaders,
  textByteLength,
  usageMetricPlaceholders,
  usageMetricValues,
  forwardUpstreamHeaders,
};
