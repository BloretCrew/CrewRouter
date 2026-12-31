'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID, createHash } = require('node:crypto');
const { createResponseObservation, wrapObservedResponse } = require('./response-observation');
const { createQuotaUsageObserver, usageMetadata } = require('./quota-response-usage');
const { allocateUsage } = require('./quota-usage-allocation');
const { combineAbortSignals, releaseCombinedAbortSignal } = require('./request-lifecycle');
const { readUpstreamBodyMetadata } = require('./upstream-body-metadata');
const { validateProviderUrl } = require('./url-validator');
const { resolveModelSeriesIcon } = require('./model-series');
const { getActiveMultiplierRule } = require('./provider-multiplier-rules');
const storage = new AsyncLocalStorage();

function recordSkip(state, reason, metadata = {}) {
  const fact = { reason, ...metadata };
  state?.skips.push(fact);
  void safely(() => require('../logger').info(`[QuotaRequestSkip] request=${state?.id || 'unknown'} reason=${reason} status=${metadata.status ?? 'none'}`));
}

function capture() { return require('./request-quota-capture'); }
const ASYNC_DEADLINE_MS = 250;
const STRICT_DEADLINE_MS = 25000;
const MAX_PENDING = 1000;
const persistenceHealth = { pending: 0, timedOut: 0, rejected: 0, failed: 0 };

function degraded(operation, reason) {
  try { require('../logger').warn(`[QuotaRequestDegraded] operation=${operation} reason=${reason}`); } catch (_) { /* Forwarding must remain available. */ }
}

function tracked(fn, operation) {
  if (persistenceHealth.pending >= MAX_PENDING) {
    persistenceHealth.rejected++;
    degraded(operation, 'inflight_limit');
    return Promise.resolve(null);
  }
  persistenceHealth.pending++;
  return Promise.resolve().then(fn).catch(() => {
    persistenceHealth.failed++;
    degraded(operation, 'persistence_unavailable');
    return null;
  }).finally(() => { persistenceHealth.pending--; });
}

async function bounded(promise, operation, deadline = ASYNC_DEADLINE_MS) {
  let timer;
  try {
    return await Promise.race([promise, new Promise(resolve => {
      timer = setTimeout(() => {
        persistenceHealth.timedOut++;
        degraded(operation, 'deadline_exceeded');
        resolve(null);
      }, deadline);
    })]);
  } finally { clearTimeout(timer); }
}

function safely(fn, operation = 'capture', deadline = ASYNC_DEADLINE_MS) {
  return bounded(tracked(fn, operation), operation, deadline);
}

function createAttemptUpdater(attempt) {
  let persisted;
  let pending;
  let writing = false;
  return metadata => {
    Object.assign(attempt.metadata, metadata);
    const snapshot = { ...attempt.metadata };
    const signature = JSON.stringify(snapshot);
    pending = writing || signature !== persisted ? { snapshot, signature } : undefined;
    if (!writing && pending && persistenceHealth.pending < MAX_PENDING) {
      const previous = attempt.persistence;
      writing = true;
      attempt.persistence = tracked(async () => {
        try {
          await previous;
          while (pending) {
            const next = pending;
            pending = undefined;
            if (next.signature === persisted) continue;
            try {
              if (attempt.id) await capture().endAttempt(attempt.id, next.snapshot);
              persisted = next.signature;
            } catch (error) {
              if (!pending) throw error;
              persistenceHealth.failed++;
              degraded('end_attempt', 'persistence_unavailable');
            }
          }
        } finally {
          writing = false;
        }
      }, 'end_attempt');
    } else if (!writing && pending) {
      persistenceHealth.rejected++;
      degraded('end_attempt', 'inflight_limit');
    }
    return bounded(attempt.persistence, 'end_attempt', attempt.deadline);
  };
}

function safeText(value, max = 512) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  if (/sk-[a-z0-9_-]+|bearer\s+\S+|(?:api[_-]?key|authorization|token|secret)\s*[=:]/i.test(text)) {
    return `redacted:${createHash('sha256').update(text).digest('hex')}`;
  }
  return text.slice(0, max);
}

async function ensureLogicalRequestSchema(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS quota_logical_requests (
    id UUID PRIMARY KEY, user_id INTEGER, team_id INTEGER, api_key_id INTEGER,
    project_id TEXT, session_id TEXT, source TEXT, started_at TIMESTAMPTZ NOT NULL,
    ended_at TIMESTAMPTZ NOT NULL, status TEXT NOT NULL,
    skip_reason TEXT, http_status INTEGER
  ); CREATE INDEX IF NOT EXISTS idx_quota_logical_requests_user_started
    ON quota_logical_requests(user_id, started_at DESC)`);
}

async function persistLogicalRequest(state, res, db = require('./quota-capture-database').getQuotaCapturePool()) {
  const context = contextFor(state, {});
  const disconnected = state.signal?.aborted;
  const status = disconnected ? 'cancelled' : (res.statusCode >= 400 ? 'rejected' : 'success');
  await db.query(`INSERT INTO quota_logical_requests
    (id,user_id,team_id,api_key_id,project_id,session_id,source,started_at,ended_at,status,skip_reason,http_status)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(id) DO NOTHING`,
  [state.id, context.user_id, context.team_id, context.api_key_id, context.project_id,
    context.session_id, context.source, state.startedAt, new Date(), status,
    state.skips[0]?.reason || null, res.statusCode]);
}

function requestMiddleware(req, res, next) {
  const controller = new AbortController();
  const state = { req, id: randomUUID(), startedAt: new Date(), attempts: [], skips: [], signal: controller.signal };
  const aborted = () => controller.abort();
  req.once?.('aborted', aborted);
  req._quotaRequestContext = state;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    req.removeListener?.('aborted', aborted);
    if (!state.attempts.length && !state.skips.length) {
      recordSkip(state, res.statusCode >= 400 ? 'rejected_before_upstream' : 'no_upstream', { status: res.statusCode });
    }
    state.persisted = safely(() => persistLogicalRequest(state, res), 'logical_request');
  };
  res.once('finish', finish);
  res.once('close', () => {
    if (!res.writableFinished && !finished) aborted();
    finish();
  });
  storage.run(state, next);
}

function modelContextFrom(model) {
  if (!model || typeof model !== 'object') return {};
  const provider = model._quotaProvider || {};
  const identity = {
    id: model.id,
    model_id: model.model_id || model.id,
    name: model.name || '',
    upstream_model_id: model.upstream_model_id || '',
    alias: model.alias || '',
    series: model.series || model.model_series || '',
    icon_url: model.icon_url || '',
    series_icon_url: model.series_icon_url || model.model_series_icon_url || '',
    provider_name: model.provider_name || provider.name || '',
    provider_base_url: model.provider_base_url || model.base_url || provider.base_url || '',
  };
  return {
    model_id: safeText(identity.model_id == null ? null : String(identity.model_id), 256),
    model_series: safeText(identity.series, 256),
    model_alias: safeText(identity.alias, 256),
    model_upstream_model_id: safeText(identity.upstream_model_id, 256),
    model_provider_name: safeText(identity.provider_name, 256),
    model_provider_base_url: safeText(identity.provider_base_url, 512),
    model_icon_url: safeText(identity.icon_url, 512),
    model_series_icon_url: safeText(resolveModelSeriesIcon(identity), 512),
  };
}

function contextFor(state, options, bodyMetadata = readUpstreamBodyMetadata(options.body)) {
  const req = state?.req || {};
  const user = req.apiUser || req.authUser || req.session?.user || {};
  const { clientMetaFromReq } = require('./request-source');
  const source = clientMetaFromReq(req).requestSource;
  const identity = require('./session-identity').extractRequestIdentity(req, { requestSource: source });
  const quotaModel = options.quotaModel || options.requestContext?.quotaModel || options.quotaProvider?._quotaModel;
  const provider = options.quotaProvider || {};
  const modelContext = quotaModel
    ? modelContextFrom({
      ...quotaModel,
      _quotaProvider: provider,
      provider_name: quotaModel.provider_name || provider.name || '',
      provider_base_url: quotaModel.provider_base_url || provider.base_url || '',
    })
    : {};
  return {
    logical_request_id: state?.id || options.requestContext?.requestId || randomUUID(),
    user_id: user.userId ?? user.id ?? null,
    team_id: user.teamId ?? user.team_id ?? null,
    api_key_id: user.keyId ?? null,
    project_id: safeText(identity?.project || identity?.cwd),
    session_id: safeText(identity?.sessionId, 128),
    source: safeText(source, 64) || 'unknown',
    platform: safeText(req.headers?.['x-crewrouter-platform'], 64),
    requested_model: safeText(req._requestedModel || req.body?.model, 256),
    model: safeText(bodyMetadata.model, 256),
    streaming: bodyMetadata.streaming,
    ...modelContext,
    started_at: new Date()
  };
}

function failureStatus(error, signal) {
  if (error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT' || signal?.reason?.name === 'TimeoutError') return 'timeout';
  if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ERR_CANCELED') return 'cancelled';
  return 'failed';
}

// Wrap only explicit LLM calls; never tee or pre-read the upstream body.
async function quotaFetch(url, options = {}, transport = globalThis.fetch, bodyMetadata) {
  // Central SSRF boundary for every provider request, including fusion and
  // proxy-pool callers that do not pass through a provider adapter.
  const urlCheck = await validateProviderUrl(String(url));
  if (!urlCheck.ok) {
    throw new Error(`上游 URL 未通过 SSRF 校验: ${urlCheck.error}`);
  }
  url = urlCheck.url.toString();
  options = { ...options, pinnedTarget: urlCheck };
  const dispatch = (targetUrl, requestOptions) => transport === globalThis.fetch
    ? require('../proxy-pool').pinnedFetchValidated(urlCheck, requestOptions)
    : transport(targetUrl, requestOptions);
  const provider = options.quotaProvider;
  const state = options.quotaState || storage.getStore();
  if (!provider) return dispatch(url, options);
  const signal = combineAbortSignals(options.signal, options.requestContext?.signal, state?.signal);
  options = { ...options, signal };
  if (signal?.aborted) {
    recordSkip(state, 'aborted_before_upstream');
    releaseCombinedAbortSignal(signal);
    return dispatch(url, options);
  }
  const quotaModel = options.quotaModel || options.requestContext?.quotaModel || options.quotaProvider?._quotaModel;
  const attempt = {
    id: null,
    providerId: provider.id,
    modelConfig: quotaModel ? {
      id: quotaModel.id,
      model_multiplier: quotaModel.model_multiplier,
      cache_multiplier: quotaModel.cache_multiplier,
      image_ratio: quotaModel.image_ratio,
      image_token_estimate: quotaModel.image_token_estimate,
      automatic_billing_rates_enabled: quotaModel.automatic_billing_rates_enabled,
      provider_multiplier_factor: getActiveMultiplierRule(provider)?.factor ?? 1,
    } : null,
    metadata: { usage_quality: 'unknown' },
    ended: false,
  };
  attempt.billingWeight = usage => require('../utils/billing').calculateCost(attempt.modelConfig || {}, {
    promptTokens: usage.input_tokens || 0,
    completionTokens: usage.output_tokens || 0,
    cachedTokens: usage.cache_read_tokens || 0,
    imageTokens: usage.image_tokens,
  }).weightedTokens;
  state?.attempts.push(attempt);
  const config = await safely(() => capture().getCaptureConfig?.(), 'read_config');
  attempt.deadline = config?.mode === 'strict' ? STRICT_DEADLINE_MS : ASYNC_DEADLINE_MS;
  attempt.persistence = tracked(async () => {
    attempt.id = await capture().beginAttempt(contextFor(state, { ...options, quotaModel }, bodyMetadata), provider, options.quotaKey ?? provider.api_key ?? '');
    return attempt.id;
  }, 'begin_attempt');
  await bounded(attempt.persistence, 'begin_attempt', attempt.deadline);
  attempt.update = createAttemptUpdater(attempt);
  const update = attempt.update;
  const end = async (status, error) => {
    if (attempt.ended) { await update({}); return; }
    attempt.ended = true;
    signal?.removeEventListener('abort', aborted);
    releaseCombinedAbortSignal(signal);
    await update({ status, ended_at: new Date(), error_class: ['cancelled', 'timeout'].includes(status) ? status : (error ? 'network_error' : (attempt.protocolFailed ? 'protocol_error' : null)) });
  };
  const aborted = () => { void end(failureStatus(null, signal)); };
  signal?.addEventListener('abort', aborted, { once: true });
  if (signal?.aborted) {
    recordSkip(state, 'aborted_before_send');
    await end(failureStatus(null, signal));
    throw signal.reason || Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  }
  let response;
  try { response = await dispatch(url, { ...options, quotaOnTerminal: (status, error) => { void end(attempt.cancelling ? 'cancelled' : status, error); } }); }
  catch (error) { await end(failureStatus(error, signal), error); throw error; }
  attempt.responseOk = response.ok;
  const consumerObservesStream = options.quotaObserveParsedStream === true && response.ok && !!response.body;
  const maxFrameLength = 256 * 1024;
  const observeUsage = createQuotaUsageObserver(provider.format, attempt.metadata);
  const observe = value => {
    observeUsage(value);
    if (value?.type === 'response.incomplete' || value?.type === 'error' || value?.type === 'response.failed' || value?.error) {
      attempt.protocolFailed = true;
    }
  };
  const observation = createResponseObservation({ maxFrameLength, observe,
    ...(consumerObservesStream ? { isActive: () => false } : {}) });
  const finish = (completed = true) => {
    if (consumerObservesStream && !completed && !attempt.ended) attempt.protocolFailed = true;
    return end(attempt.protocolFailed ? 'failed' : (response.ok ? 'success' : 'rejected'));
  };
  if (!response.body) await finish();
  return wrapObservedResponse(response, observation, {
    onEnd: consumerObservesStream ? undefined : finish,
    onError: (error, method) => {
      if (method === 'json' && error?.name === 'SyntaxError' && !signal?.aborted) {
        attempt.protocolFailed = true;
        return end('failed');
      }
      return end(failureStatus(error, signal), error);
    },
    onCancel: () => end('cancelled'),
    onCancelStart: () => { attempt.cancelling = true; },
    metadata: {
      quotaAttempt: attempt,
      finishQuotaAttempt: finish,
      ...(consumerObservesStream ? { observeQuotaFrame(value, length) {
        if (!attempt.ended && length <= maxFrameLength) observe(value);
      } } : {})
    },
  });
}

async function linkUsage({ id, points, weightedTokens, imageTokens, attempt, attempts, attemptWeights, req, modelConfig } = {}) {
  const state = req?._quotaRequestContext || storage.getStore();
  const latest = state?.attempts[state.attempts.length - 1];
  const targets = attempts ?? (attempt ? [attempt] : [latest?.metadata.status === 'success' ? latest : null]);
  const selected = attemptWeights ? [...attemptWeights.keys()] : targets.filter(Boolean);
  const allocations = allocateUsage(selected, { id, points, weightedTokens, imageTokens, attemptWeights, modelConfig });
  const updates = [];
  for (const [index, target] of selected.entries()) {
    const allocation = allocations[index];
    if (target.update) updates.push(target.update(allocation));
    else if (target.id) updates.push(safely(() => capture().endAttempt(target.id, { ...target.metadata, ...allocation }), 'link_usage'));
  }
  await Promise.all(updates);
}

module.exports = { bounded, persistenceHealth, safeText, ensureLogicalRequestSchema, persistLogicalRequest, requestMiddleware, quotaFetch, linkUsage, usageMetadata, recordSkip, storage };
