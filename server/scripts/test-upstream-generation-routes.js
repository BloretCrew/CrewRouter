'use strict';

// Run directly with Node; no production database, credentials, or upstreams are used.
const assert = require('node:assert/strict');
const http = require('node:http');
const { CrewRouter } = require('../../sdk/typescript/dist/esm/index.js');
const path = require('node:path');
const Module = require('node:module');
const express = require('express');
const axios = require('axios');
const realUrlValidator = require('../utils/url-validator');
const realBilling = require('../utils/billing');
const realUpstreamBodyMetadata = require('../utils/upstream-body-metadata');

const noop = () => {};
const asyncNoop = async () => {};
const state = { queue: ['route-primary'], authorizedModels: ['route-primary', 'route-alpha', 'route-beta'], requestModelBindings: [], provider: null, upstreamPort: null };
const intervals = new Set();
const mocks = new Map();
const mock = (relative, exports) => mocks.set(path.resolve(__dirname, '..', relative), exports);
mock('utils/upstream-body-metadata.js', {
  ...realUpstreamBodyMetadata,
  prepareUpstreamJsonBody(payload) {
    const result = realUpstreamBodyMetadata.prepareUpstreamJsonBody(payload);
    state.onUpstreamBodyMetadata?.(result);
    return result;
  },
  readUpstreamBodyMetadata(text) {
    const metadata = realUpstreamBodyMetadata.readUpstreamBodyMetadata(text);
    state.onUpstreamBodyMetadata?.({ text, metadata });
    return metadata;
  },
});
const logger = { info: noop, warn: noop, error: noop, debug: noop, stream: noop };
const pool = {
  async query(sql, values = []) {
    if (sql === 'SELECT balance, team_id FROM users WHERE id = $1') return { rows: [{ balance: 100 }] };
    if (sql.startsWith('SELECT model.* FROM (VALUES')) {
      assert.equal(values[1], false, 'Playground accepts IDs and aliases but not upstream names');
      state.catalogLookups.push(values[0]);
      const model = state.catalogModels.get(values[0]);
      return { rows: model ? [model] : [] };
    }
    if (sql.startsWith('SELECT requested.input,')) {
      assert.equal(values[1], 1, 'model authorization belongs to the synthetic Key owner');
      assert.equal(values[2], true, 'gateway preflight can resolve Fusion upstream names');
      return { rows: values[0].filter(id => state.authorizedModels.includes(id)).map(input => ({ input, upstream_only: false })) };
    }
    if (sql.startsWith('SELECT model.*')) {
      assert.equal(values[1], 1, 'the final resolved model is checked for the same owner');
      assert.equal(values[2], false, 'ordinary gateway execution only accepts IDs and aliases');
      return { rows: values[0].filter(id => state.authorizedModels.includes(id)).map(id => ({ id, enabled: true, provider: 'local-provider', upstream_model_id: `upstream-${id}`, ...state.modelOverrides })) };
    }
    if (/SELECT DISTINCT p\.format/.test(sql)) return { rows: [{ format: state.provider.format }] };
    if (/SELECT ak\.current_model_id/.test(sql)) {
      assert.deepEqual(values, [1, 1], 'lifecycle lookup requires both synthetic Key and owner');
      assert.match(sql, /JOIN users u ON u\.id = ak\.user_id/);
      assert.match(sql, /ak\.enabled, ak\.expires_at/);
      return { rows: [{ current_model_id: state.queue[0], model_queue: state.queue, enabled: true, expires_at: null,
        harness_bindings: state.harnessBindings, model_route_parameters: state.modelRouteParameters,
        request_bindings: state.requestModelBindings.map(binding => ({ request_model_name: binding.requestModelName, harness: binding.harness, model_id: binding.modelId })) }] };
    }
    if (/SELECT \* FROM models WHERE id/.test(sql)) {
      return { rows: state.authorizedModels.includes(values[0]) ? [{ id: values[0], upstream_model_id: `upstream-${values[0]}`, provider: 'local-provider', enabled: true }] : [] };
    }
    if (/SELECT \* FROM providers WHERE id/.test(sql)) {
      state.providerLookups.push(values[0]);
      const root = state.provider.enabled && state.provider.id === values[0] ? [state.provider] : [];
      const peers = root.length && state.provider.grp && sql.includes('UNION ALL') ? state.providerPeers : [];
      return { rows: [...root, ...peers].map(row => ({ ...row })) };
    }
    if (/FROM settings/.test(sql)) return { rows: [] };
    throw new Error(`Unexpected database query in isolated route test: ${sql}`);
  },
};
mock('models/database.js', { pool });
mock('logger.js', logger);
mock('config-loader.js', { gateway: { fourth_cache_breakpoint: false } });
mock('provider-lookup.js', { getCacheStatus: () => ({}), resetCacheStats: noop });
mock('middleware/auth.js', { requireAuth: (req, _res, next) => { req.authUser = { id: 1 }; next(); }, requireAdmin: (_req, _res, next) => next() });
mock('middleware/oauth-bearer.js', {
  oauthBearer(req, _res, next) {
    req.apiUser = { userId: 1, keyId: 1, username: 'isolated-test', balance: 100, signature: { enabled: false, template: '' }, injectPrompt: '', fusionEnabled: Boolean(req.headers['x-test-fusion']), userRateLimitRpm: state.userRateLimitRpm };
    next();
  },
});
mock('utils/trace-session.js', { recordEvent: asyncNoop });
mock('utils/billing.js', { calculateCost: (model, usage) => model.id === 'local-outer'
  ? realBilling.calculateCost(model, usage) : { weightedTokens: 0, pointsCost: 0 } });
mock('utils/quota-data.js', { recordQuotaData: (...entry) => state.quotaEntries.push(entry) });
mock('utils/model-uptime.js', { recordModelCall: (_model, ok) => state.modelCalls.push(ok) });
mock('utils/model-test.js', { recordLiveCallTest: noop });
mock('utils/error-records.js', { captureCallError: (_req, context) => {
  if (context.requestType === 'fusion') state.fusionFailures++;
}, clientIp: () => '127.0.0.1' });
mock('utils/notifications.js', { notifyUser: asyncNoop, NOTIFICATION_TYPES: {} });
mock('utils/points-deduct.js', { checkQuotaRules: async () => [], canConsumePoints: async () => true });
mock('utils/balance.js', {
  async recordUsageAndDeduct(options) {
    state.billingAttempts++;
    state.lastBilling = options;
    if (state.cancelBeforeBillingCommit) {
      assert(options.signal, 'The route must forward the request lifecycle to billing');
      await new Promise(resolve => {
        if (options.signal.aborted) resolve();
        else options.signal.addEventListener('abort', resolve, { once: true });
      });
      options.signal.throwIfAborted();
    }
    if (state.billingFailure) throw Object.assign(new Error('fixture billing rollback'), { billingFailure: true });
    const pointsToDeduct = 0.000007;
    await options.writeUsageDetail?.({ async query(sql, values) {
      assert.match(sql, /INSERT INTO fusion_usage_records/);
      state.fusionDetail = values;
      return { rows: [] };
    } }, { id: 1, pointsToDeduct });
    return { ok: true, id: 1, pointsToDeduct };
  },
});
mock('utils/api-signature.js', { canAppendStreamSignature: () => false, buildSignatureForRequest: async () => null, resolveSignatureConfig: () => ({ enabled: false, template: '', source: 'user', keyEnabled: null, keyTemplate: null, userEnabled: false, userTemplate: '' }), preloadSignatureData: async () => ({}), finalizeJsonSignature: async () => ({ header: false, appendContent: false, reason: 'empty' }), finalizeStreamSignature: async () => ({ appended: false, reason: 'empty' }) });
mock('key-refresher.js', { ensureFreshKey: async () => 'local-key-primary' });
mock('plugins/hooks.js', { hasSubscribers: () => false, applyStatsRecord: async () => ({}), applyFinalResponseHeaders: asyncNoop });
mock('fusion/index.js', {
  async processFusion(body, req, { res, format, signal, requestContext, beforeStreamSuccess }) {
    const mode = req.headers['x-test-fusion'];
    if (mode === 'buffered') {
      return { content: 'buffered-fusion', usage: { completionTokens: 1 },
        billing: { promptTokens: 0, completionTokens: 1, totalTokens: 1, weightedTokens: 7 } };
    }
    if (mode !== 'before-headers') {
      res.setHeader('Content-Type', 'text/event-stream');
      res.flushHeaders();
      res.write(': fusion-started\n\n');
    }
    if (mode === 'synthesis' || mode === 'synthesis-exhausted') {
      assert(requestContext);
      if (mode === 'synthesis-exhausted') requestContext.upstreamAttempts = 12;
      const { synthesizeStream } = require('../fusion/synthesizer');
      return synthesizeStream({ outer_model_id: 'outer' }, body.messages, {}, [], res, {
        format, signal, requestContext,
        beforeSuccess: result => {
          const { summarizeFusionUsage } = require('../fusion/billing');
          return beforeStreamSuccess({ ...result, billing: summarizeFusionUsage([], null, result) });
        },
        getModelConfig: async () => ({ id: 'local-outer', upstream_model_id: 'outer', provider: state.provider.id, model_multiplier: 7 }),
        getProviderForRequest: async () => ({ ...state.provider })
      }).then(result => {
        const { billingModel, summarizeFusionUsage } = require('../fusion/billing');
        const model = result[billingModel];
        assert.equal(model.id, 'local-outer');
        return { ...result, billing: summarizeFusionUsage([], null, result) };
      }).finally(() => {
        assert.equal(requestContext.upstreamAttempts, mode === 'synthesis-exhausted' ? 12 : 1);
      });
    }
    throw new Error('fixture private failure');
  }
});
mock('utils/secret-crypto.js', { decryptSecret: value => value });
mock('utils/crewrouter-command.js', { tryHandleCrewRouterCommand: async () => false });
// Keep the real URL/SSRF validator. This isolated fixture explicitly allows
// only its currently active loopback origin, including the random port.
mock('utils/url-validator.js', {
  ...realUrlValidator,
  async validateUrl(input, options) {
    const target = new URL(input);
    assert.equal(target.origin, `http://127.0.0.1:${state.upstreamPort}`);
    assert.equal(options.allowPrivate, false);
    return realUrlValidator.validateUrl(input, { ...options, allowedPrivateOrigins: [target.origin], allowedPrivateOriginSet: new Set([target.origin]) });
  },
  async validateProviderUrl(input) {
    const target = new URL(input);
    assert.equal(target.origin, `http://127.0.0.1:${state.upstreamPort}`);
    return realUrlValidator.validateUrl(input, { allowPrivate: false, allowedPrivateOrigins: [target.origin], allowedPrivateOriginSet: new Set([target.origin]) });
  },
});

const originalLoad = Module._load;
const originalSetInterval = global.setInterval;
Module._load = function load(request, parent, isMain) {
  const resolved = Module._resolveFilename(request, parent, isMain);
  if (mocks.has(resolved)) return mocks.get(resolved);
  return originalLoad.call(this, request, parent, isMain);
};
global.setInterval = (...args) => {
  const timer = originalSetInterval(...args);
  intervals.add(timer);
  return timer;
};

// The interceptor only constrains destinations; Axios and proxyFetch remain real.
const interceptor = axios.interceptors.request.use(options => {
  const url = new URL(options.url);
  assert.equal(url.hostname, '127.0.0.1', 'Only the isolated HTTP upstream may be contacted');
  assert.equal(url.protocol, 'http:');
  assert.equal(Number(url.port), state.upstreamPort, 'Only the active fixture upstream port may be contacted');
  if (state.preSendFailure && state.preSendFailure.remaining-- > 0) {
    state.preSendFailure.body = JSON.parse(options.data);
    throw Object.assign(new Error('fixture connection refused before send'), { code: 'ECONNREFUSED' });
  }
  options.proxy = false;
  return options;
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function eventually(predicate, message, timeout = 1500) {
  const deadline = Date.now() + timeout;
  while (!predicate() && Date.now() < deadline) await sleep(10);
  assert.ok(predicate(), message);
}
async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}
async function closeServer(server) {
  if (!server.listening) return;
  const closed = new Promise(resolve => server.close(resolve));
  server.closeAllConnections();
  await closed;
}

function frame(data, event) {
  return `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`;
}
function streamFrames(format, safeguards = false, outputTokens = 0, cacheUsage = {}) {
  const safeguardResults = safeguards ? { safeguard_results: SAFEGUARD_RESULTS } : {};
  if (format === 'gemini') return {
    start: '',
    delta: frame({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'local-text' }] } }] }),
    end: frame({ candidates: [{ index: 0, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 } }),
  };
  if (format === 'responses') return {
    start: frame({ type: 'response.created', response: { id: 'resp_local', object: 'response', status: 'in_progress', output: [] } }, 'response.created'),
    delta: frame({ type: 'response.output_text.delta', item_id: 'msg_local', output_index: 0, content_index: 0, delta: 'local-text' }, 'response.output_text.delta'),
    end: frame({ type: 'response.completed', response: {
      id: 'resp_local', object: 'response', status: 'completed', output: [],
      ...(outputTokens == null ? {} : { usage: { input_tokens: 0, output_tokens: outputTokens } }),
    } }, 'response.completed'),
  };
  if (format === 'anthropic') return {
    start: frame({ type: 'message_start', message: { id: 'msg_local', type: 'message', role: 'assistant', model: 'local', content: [], usage: { input_tokens: 0, output_tokens: 0, ...cacheUsage } } }, 'message_start') + frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start'),
    delta: frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'local-text' } }, 'content_block_delta'),
    end: frame({ type: 'content_block_stop', index: 0 }, 'content_block_stop') + frame({ type: 'message_delta', delta: { stop_reason: 'end_turn', ...safeguardResults }, usage: { output_tokens: outputTokens } }, 'message_delta') + frame({ type: 'message_stop' }, 'message_stop'),
  };
  return {
    start: frame({ id: 'chatcmpl-local', object: 'chat.completion.chunk', model: 'local', choices: [{ index: 0, delta: { role: 'assistant' } }] }),
    delta: frame({ id: 'chatcmpl-local', object: 'chat.completion.chunk', model: 'local', choices: [{ index: 0, delta: { content: 'local-text' } }] }),
    end: frame({ id: 'chatcmpl-local', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: outputTokens } }) + 'data: [DONE]\n\n',
  };
}

const SAFEGUARDS_REQUEST = [{ type: 'dangerous_tool_use', classifier_context: { opaque: ['x', 1] } }];
const SAFEGUARD_RESULTS = [{ type: 'dangerous_tool_use', status: { type: 'available', tool_uses: { toolu_1: { type: 'evaluated', outcome: 'not_flagged' } } } }];
const SAFEGUARDS_BETA = 'dangerous-tool-use-2026-09-03';

async function fixture(router, { format = 'openai', mode = 'success', fallback = false, safeguards = false, provider = {}, queue = null, userRateLimitRpm = 0, responseBody, modelOverrides, billingFailure = false, cancelBeforeBillingCommit = false, simulateBackpressure = false, cancelOnEvent } = {}) {
  const received = [];
  const timers = new Set();
  const sockets = new Set();
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const entry = { path: req.url, body: JSON.parse(body), bodyText: body, headers: req.headers, auth: req.headers.authorization || req.headers['x-api-key'], closed: false, completed: false };
      received.push(entry);
      res.on('close', () => { entry.closed = true; });
      if (mode === 'responses-endpoint-budget') {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(received.length) });
        res.end(JSON.stringify({ error: { message: `endpoint ${received.length} is limited`, type: 'rate_limit_error' } }));
        return;
      }
      if (mode === 'unfinished-compat-fallback' && !req.url.startsWith('/backup/')) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '777' });
        res.write('{"error":');
        return;
      }
      if ((['native-endpoint-fallback', 'native-to-chat-fallback'].includes(mode) && req.url === '/v1/responses') ||
          (mode === 'compat-endpoint-fallback' && !req.url.startsWith('/backup/'))) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        if (mode === 'native-to-chat-fallback') res.write('{"error":');
        else res.end('{"error":{"message":"fixture primary unavailable"}}');
        return;
      }
      const httpFailure = /^(rate-limit|server-error)-(text|empty|json|json-null|json-string)-(seconds|date|invalid)$/.exec(mode);
      if (httpFailure) {
        const [, failure, kind, retryKind] = httpFailure;
        const retryAfter = retryKind === 'date' ? 'Wed, 21 Oct 2037 07:28:00 GMT' : retryKind === 'seconds' ? '7' : 'not-a-delay';
        res.writeHead(failure === 'rate-limit' ? 429 : 503, { 'Content-Type': kind === 'text' ? 'text/plain' : 'application/json', 'Retry-After': retryAfter });
        res.end(kind === 'empty' ? '' : kind === 'text' ? 'fixture upstream failure' : kind === 'json-null' ? 'null' : kind === 'json-string' ? '"fixture upstream failure"' : JSON.stringify({ error: { message: 'fixture upstream failure', type: 'rate_limit_error', code: 'fixture_error' } }));
        return;
      }
      if (mode === 'rate-limit') { res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '7' }); res.end(JSON.stringify({ error: { message: 'limited' } })); return; }
      if (mode === 'server-error') { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'unavailable' } })); return; }
      if (mode === 'payload-too-large') { res.writeHead(413, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'request body too large' } })); return; }
      if (mode === 'payload-too-large-null') { res.writeHead(413, { 'Content-Type': 'application/json' }); res.end('null'); return; }
      if (mode === 'reset') return req.socket.destroy();
      if (mode === 'truncated') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '1024' });
        res.write('{"id":"partial"');
        const timer = setTimeout(() => { timers.delete(timer); res.destroy(); }, 30);
        timers.add(timer);
        return;
      }
      if (entry.body.stream || (format === 'gemini' && req.url.includes(':streamGenerateContent'))) {
        const cacheUsage = mode === 'fusion-cached' ? { input_tokens: 7, cache_read_input_tokens: 10, cache_creation_input_tokens: 4 }
          : mode === 'anthropic-usage-snapshots' ? { input_tokens: 7 } : {};
        const outputTokens = mode === 'responses-no-usage' ? null : ['responses-billed', 'native-to-chat-fallback'].includes(mode) ? 5 : entry.body.model === 'outer' ? 1 : 0;
        const streamFormat = mode === 'unfinished-compat-fallback'
          ? (req.url.endsWith('/messages') ? 'anthropic' : 'openai')
          : (['compat-endpoint-fallback', 'native-to-chat-fallback'].includes(mode) ? 'openai' : format);
        const frames = streamFrames(streamFormat, safeguards, outputTokens, cacheUsage);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (mode === 'responses-usage-snapshots') {
          res.end(frames.start + frames.delta
            + frame({ type: 'response.in_progress', usage: { input_tokens: 12, cached_tokens: 0, input_tokens_details: { cached_tokens: 8, image_tokens: 2 } } }, 'response.in_progress')
            + frame({ type: 'response.completed', response: { id: 'resp_local', status: 'completed', output: [], usage: {
              output_tokens: 3, input_tokens_details: { image_tokens: null }, output_tokens_details: { reasoning_tokens: 1 },
            } } }, 'response.completed'));
          return;
        }
        if (mode === 'openai-usage-snapshots') {
          res.end(frames.start + frames.delta
            + frame({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, prompt_tokens_details: { cached_tokens: 2 } } })
            + frame({ choices: [], usage: { completion_tokens: 3, completion_tokens_details: { reasoning_tokens: 1 } } })
            + 'data: [DONE]\n\n');
          return;
        }
        if (mode === 'anthropic-usage-snapshots') {
          res.end(frames.start + frames.delta
            + frame({ type: 'content_block_stop', index: 0 }, 'content_block_stop')
            + frame({ type: 'message_delta', usage: { output_tokens: 3 } }, 'message_delta')
            + frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {
              input_tokens: 0, output_tokens: null, cache_read_input_tokens: 10, cache_creation_input_tokens: 4,
            } }, 'message_delta')
            + frame({ type: 'message_stop' }, 'message_stop'));
          return;
        }
        if (mode === 'playground-sse-framing') {
          res.write(frames.start + ': keepalive\r');
          res.end('\n' + (format === 'anthropic'
            ? frames.delta + 'event: message_stop'
            : 'data: {"model":"framed-model","choices":\r\ndata: [{"delta":{"content":"local-text"}}]}\r\n\r\ndata:[DONE]'));
          return;
        }
        if (mode === 'playground-sse-error-event') {
          res.end(frames.delta + 'event: error\r\n\r\n' + frames.end);
          return;
        }
        res.write(frames.start);
        const interval = setInterval(() => res.write(frames.delta), 25);
        timers.add(interval);
        res.on('close', () => { clearInterval(interval); timers.delete(interval); });
        if (mode !== 'endless') {
          const timer = setTimeout(() => {
            timers.delete(timer);
            clearInterval(interval);
            timers.delete(interval);
            entry.completed = true;
            if (mode === 'responses-open-after-terminal') {
              res.write(frames.delta + frames.end);
              return;
            }
            res.end(mode === 'stream-error' ? frame({ error: { message: 'fixture stream failed' } }) : mode === 'stream-missing-terminal' ? '' : frames.end);
          }, 130);
          timers.add(timer);
        }
        return;
      }
      entry.completed = true;
      res.setHeader('Content-Type', 'application/json');
      res.end(responseBody ?? JSON.stringify(format === 'anthropic'
        ? { id: 'msg_local', type: 'message', role: 'assistant', model: 'local', content: [{ type: 'text', text: 'local-text' }], stop_reason: 'end_turn', usage: { input_tokens: 0, output_tokens: 0 }, ...(safeguards ? { safeguard_results: SAFEGUARD_RESULTS } : {}) }
        : { id: 'chatcmpl-local', object: 'chat.completion', model: 'local', choices: [{ index: 0, message: { role: 'assistant', content: 'local-text' }, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }));
    });
  });
  upstream.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  const upstreamPort = await listen(upstream);
  state.upstreamPort = upstreamPort;
  state.queue = queue || (fallback ? ['route-primary', 'route-backup'] : ['route-primary']);
  state.authorizedModels = [...new Set([...state.queue, 'route-primary', 'route-alpha', 'route-beta'])];
  state.requestModelBindings = [];
  state.modelOverrides = modelOverrides;
  state.harnessBindings = [];
  state.modelRouteParameters = {};
  state.preSendFailure = null;
  state.billingFailure = billingFailure;
  state.cancelBeforeBillingCommit = cancelBeforeBillingCommit;
  state.billingAttempts = 0;
  state.quotaEntries = [];
  state.lastBilling = null;
  state.fusionDetail = null;
  state.fusionFailures = 0;
  state.modelCalls = [];
  state.catalogLookups = [];
  state.providerLookups = [];
  state.providerPeers = [];
  state.catalogModels = new Map(['route-primary', 'playground-alias'].map(input => [input,
    { id: 'route-primary', provider: 'local-provider', upstream_model_id: 'upstream-route-primary' }]));
  state.userRateLimitRpm = userRateLimitRpm;
  state.provider = { id: 'local-provider', name: 'isolated', enabled: true, format, base_url: `http://127.0.0.1:${upstreamPort}/v1`, api_key: 'local-key-primary', api_keys: fallback ? ['local-key-primary', 'local-key-backup'] : ['local-key-primary'], api_key_select_mode: 'order', proxy_enabled: false, ...provider };
  if (mode === 'responses-endpoint-budget') {
    state.provider.endpoints = Array.from({ length: 12 }, (_, index) => ({
      url: `http://127.0.0.1:${upstreamPort}/extra-${index + 1}/v1`, format: 'responses',
    }));
  } else if (mode === 'native-endpoint-fallback') {
    state.provider.endpoints = [{ url: `http://127.0.0.1:${upstreamPort}/backup/v1`, format: 'responses' }];
  } else if (mode === 'native-to-chat-fallback') {
    state.provider.endpoints = [{ url: `http://127.0.0.1:${upstreamPort}/backup/v1`, format: 'openai' }];
  } else if (['compat-endpoint-fallback', 'unfinished-compat-fallback'].includes(mode)) {
    const mixedBackupFormat = provider.backupFormat || 'openai';
    state.provider.endpoints = [
      { url: `http://127.0.0.1:${upstreamPort}/second/v1`, format: mode === 'unfinished-compat-fallback' && format === 'anthropic' ? 'openai' : 'anthropic' },
      { url: `http://127.0.0.1:${upstreamPort}/third/v1beta`, format: 'gemini' },
      ...(mode === 'unfinished-compat-fallback' ? [{ url: `http://127.0.0.1:${upstreamPort}/native/v1`, format: 'responses' }] : []),
      { url: `http://127.0.0.1:${upstreamPort}/backup/v1`, format: mixedBackupFormat },
    ];
  }
  const requestCloses = [];
  const backpressure = { paused: false, resumed: false, earlyWrites: 0 };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.once('close', () => requestCloses.push({ complete: req.complete, responseFinished: res.writableEnded }));
    if (cancelBeforeBillingCommit) {
      const timer = setInterval(() => {
        if (state.billingAttempts === 0) return;
        clearInterval(timer);
        timers.delete(timer);
        res.destroy();
      }, 10);
      timers.add(timer);
    }
    if (simulateBackpressure || cancelOnEvent) {
      const write = res.write;
      const blockedEvent = cancelOnEvent || (typeof simulateBackpressure === 'string' ? simulateBackpressure : 'response.output_text.delta');
      Object.defineProperty(res, 'writableNeedDrain', { get: () => backpressure.paused && !backpressure.resumed });
      res.write = function (chunk, ...args) {
        if (backpressure.paused && !backpressure.resumed) backpressure.earlyWrites++;
        const ready = write.call(this, chunk, ...args);
        if (backpressure.paused || !String(chunk).includes(blockedEvent)) return ready;
        backpressure.paused = true;
        const timer = setTimeout(() => {
          timers.delete(timer);
          if (cancelOnEvent) return res.destroy();
          backpressure.resumed = true;
          res.emit('drain');
        }, cancelOnEvent ? 20 : 180);
        timers.add(timer);
        return false;
      };
    }
    next();
  });
  app.use('/v1', router);
  app.use('/v1/playground', require('../routes/playground'));
  app.use((err, _req, res, _next) => {
    if (res.headersSent) return res.destroy(err);
    res.status(500).json({ error: { message: err.message } });
  });
  const gateway = http.createServer(app);
  const port = await listen(gateway);
  return {
    port, received, requestCloses, backpressure,
    client: new CrewRouter({ baseUrl: `http://127.0.0.1:${port}`, apiKey: 'isolated-client', maxRetries: 0 }),
    async close() {
      for (const timer of timers) { clearTimeout(timer); clearInterval(timer); }
      for (const socket of sockets) socket.destroy();
      await Promise.all([closeServer(gateway), closeServer(upstream)]);
    },
  };
}

function post(f, route, body, cancelOnText = false, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const request = http.request({ hostname: '127.0.0.1', port: f.port, path: `/v1${route}`, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), Authorization: 'Bearer isolated-client', ...extraHeaders } });
    const timeout = setTimeout(() => { request.destroy(); reject(new Error(`Client timed out: ${route}`)); }, 3000);
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error); else resolve(value);
    };
    request.on('error', error => finish(error));
    request.on('response', response => {
      let text = '';
      response.on('data', chunk => {
        text += chunk;
        if (cancelOnText && text.includes('local-text')) {
          response.destroy();
          request.destroy();
          finish(null, { status: response.statusCode, text, canceled: true });
        }
      });
      response.on('end', () => finish(null, { status: response.statusCode, headers: response.headers, text }));
      response.on('error', error => finish(Object.assign(error, { responseText: text })));
    });
    request.end(payload);
  });
}

const chatBody = { model: 'client-requested', messages: [{ role: 'user', content: 'hello' }], max_tokens: 8 };
const playgroundBody = { ...chatBody, model: 'route-primary' };
const responsesBody = { model: 'client-requested', input: 'hello', max_output_tokens: 8, stream: true };

async function main() {
  let router;
  try { router = require('../routes/api'); }
  finally { global.setInterval = originalSetInterval; }
  const tests = [];
  const test = (name, options, run) => tests.push({ name, options, run });
  for (const stream of [false, true]) {
    test(`Playground stream=${stream} records one committed usage`, {}, async f => {
      const result = await post(f, '/playground/chat', { ...playgroundBody, stream });
      assert.equal(result.status, 200, result.text);
      assert.match(result.text, /local-text/);
      if (stream) assert.match(result.text, /data: \[DONE\]/);
      assert.equal(state.billingAttempts, 1);
      assert.equal(state.lastBilling.signal.aborted, false);
      assert.deepEqual(state.quotaEntries, [[1, 'route-primary', 0, 0, 0.000007]]);
    });
    test(`Playground stream=${stream} never reports success after billing fails`, { billingFailure: true }, async f => {
      const result = await post(f, '/playground/chat', { ...playgroundBody, stream });
      assert.equal(result.status, stream ? 200 : 500, result.text);
      assert.match(result.text, /用量结算失败/);
      if (stream) assert.match(result.text, /local-text.*[\s\S]*billing_error/);
      assert.doesNotMatch(result.text, /\[DONE\]/);
      assert.equal(state.billingAttempts, 1);
      assert.deepEqual(state.quotaEntries, []);
    });
  }
  for (const format of ['openai', 'anthropic']) {
    test(`Playground ${format} handles SSE framing and an EOF terminal`, { format, mode: 'playground-sse-framing' }, async f => {
      const result = await post(f, '/playground/chat', { ...playgroundBody, stream: true });
      assert.equal(result.status, 200);
      assert.match(result.text, /local-text[\s\S]*data: \[DONE\]/);
      assert.equal(state.billingAttempts, 1);
      assert.equal(state.lastBilling.usageValues[16], format === 'anthropic' ? 'local' : 'framed-model');
    });
  }
  test('Playground never bills a stream that reports an SSE error before its terminal', { mode: 'playground-sse-error-event' }, async f => {
    const result = await post(f, '/playground/chat', { ...playgroundBody, stream: true });
    assert.match(result.text, /local-text[\s\S]*upstream_stream_error/);
    assert.doesNotMatch(result.text, /data: \[DONE\]/);
    assert.equal(state.billingAttempts, 0);
  });
  for (const route of ['/playground/chat', '/chat/completions', '/messages', '/responses']) {
    test(`${route} retains all Anthropic stream usage snapshots`, { format: 'anthropic', mode: 'anthropic-usage-snapshots' }, async f => {
      const body = route === '/responses' ? responsesBody : { ...playgroundBody, stream: true };
      const result = await post(f, route, body);
      assert.match(result.text, /local-text/);
      await eventually(() => state.billingAttempts === 1, 'Anthropic usage must be billed');
      const values = state.lastBilling.usageValues;
      if (route === '/playground/chat') assert.deepEqual([values[2], values[4], values[5]], [17, 14, 3]);
      else assert.deepEqual(values.slice(3, 7), [17, 14, 3, 10]);
      const chunks = result.text.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
      if (route === '/chat/completions') {
        const usageChunk = chunks.find(chunk => chunk.usage);
        assert.equal(usageChunk.usage.total_tokens, 17);
        assert.equal(usageChunk.usage.prompt_tokens_details.cached_tokens, 10);
      } else if (route === '/responses') {
        const { usage } = chunks.find(chunk => chunk.type === 'response.completed').response;
        assert.equal(usage.total_tokens, 17);
        assert.equal(usage.input_tokens_details.cached_tokens, 10);
      } else if (route === '/messages') {
        const deltas = chunks.filter(chunk => chunk.type === 'message_delta');
        assert.deepEqual(deltas.map(chunk => chunk.usage.output_tokens), [3, null]);
        assert.equal(chunks.at(-1).type, 'message_stop');
      }
    });
  }
  for (const route of ['/playground/chat', '/chat/completions', '/messages', '/responses']) {
    test(`${route} bills merged OpenAI usage snapshots`, { mode: 'openai-usage-snapshots' }, async f => {
      const body = route === '/responses' ? responsesBody : { ...playgroundBody, stream: true };
      const result = await post(f, route, body);
      assert.match(result.text, /local-text/);
      await eventually(() => state.billingAttempts === 1, 'OpenAI usage must be billed');
      const values = state.lastBilling.usageValues;
      if (route === '/playground/chat') assert.deepEqual([values[2], values[4], values[5]], [15, 12, 3]);
      else assert.deepEqual(values.slice(3, 7), [15, 12, 3, 2]);
      if (route === '/responses') {
        const chunks = result.text.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
        const { usage } = chunks.find(chunk => chunk.type === 'response.completed').response;
        assert.equal(usage.output_tokens_details.reasoning_tokens, 1);
      }
    });
  }
  test('Playground resumes forwarding after downstream drain', { simulateBackpressure: 'local-text' }, async f => {
    const result = await post(f, '/playground/chat', { ...playgroundBody, stream: true });
    assert.match(result.text, /local-text[\s\S]*data: \[DONE\]/);
    assert.deepEqual(f.backpressure, { paused: true, resumed: true, earlyWrites: 0 });
    assert.equal(state.billingAttempts, 1);
  });
  test('Playground closes upstream when the client disconnects during drain', { mode: 'endless', cancelOnEvent: 'local-text' }, async f => {
    await assert.rejects(post(f, '/playground/chat', { ...playgroundBody, stream: true }), error => {
      assert.match(error.responseText, /local-text/);
      assert.doesNotMatch(error.responseText, /data: \[DONE\]/);
      return true;
    });
    await eventually(() => f.received[0]?.closed, 'Playground must close the unfinished upstream');
    assert.deepEqual(f.backpressure, { paused: true, resumed: false, earlyWrites: 0 });
    assert.equal(state.billingAttempts, 0);
  });
  test('Playground resolves alias and provider group in one lookup each', { provider: { grp: 'playground-group' } }, async f => {
    state.providerPeers = [{ ...state.provider, id: 'peer', api_keys: ['local-key-peer'] }];
    state.provider.cooldownUntil = Date.now() + 60_000;
    const result = await post(f, '/playground/chat', { ...playgroundBody, model: 'playground-alias', stream: false });
    assert.equal(result.status, 200, result.text);
    assert.deepEqual(state.catalogLookups, ['playground-alias']);
    assert.deepEqual(state.providerLookups, ['local-provider']);
    assert.deepEqual(f.received.map(entry => entry.body.model), ['upstream-route-primary']);
    assert.deepEqual(f.received.map(entry => entry.auth), ['Bearer local-key-peer']);
  });
  test('Playground rejects an upstream name without selecting a provider', {}, async f => {
    const result = await post(f, '/playground/chat', { ...playgroundBody, model: 'upstream-route-primary', stream: false });
    assert.equal(result.status, 404, result.text);
    assert.deepEqual(state.catalogLookups, ['upstream-route-primary']);
    assert.deepEqual(state.providerLookups, []);
    assert.equal(f.received.length, 0);
  });
  test('Playground disconnect during settlement aborts billing without sending DONE', { cancelBeforeBillingCommit: true }, async f => {
    await assert.rejects(post(f, '/playground/chat', { ...playgroundBody, stream: true }), error => {
      assert.match(error.responseText, /local-text/);
      assert.doesNotMatch(error.responseText, /\[DONE\]/);
      return true;
    });
    assert.equal(state.billingAttempts, 1);
    await eventually(() => state.lastBilling.signal.aborted, 'the server must observe the client disconnect');
    assert.deepEqual(state.quotaEntries, []);
  });
  test('Responses Fusion normalizes input and uses the shared billing path', {}, async f => {
    const result = await post(f, '/responses', { model: 'fusion', input: 'hello', max_output_tokens: 8 }, false, { 'x-test-fusion': 'buffered' });
    assert.equal(result.status, 200);
    assert.match(result.text, /buffered-fusion/);
    assert.equal(state.billingAttempts, 1);
    assert.equal(state.lastBilling.quotaAttemptWeights.size, 0);
    assert.deepEqual(JSON.parse(state.lastBilling.usageValues[11]), [{ role: 'user', content: 'hello' }]);
    assert.equal(state.lastBilling.usageValues[13], 0);
    assert.equal(state.fusionDetail[7], 0.000007);
    assert.deepEqual(state.quotaEntries, [[1, 'fusion', 1, 7, 0.000007]]);
  });
  for (const [route, type] of [['/chat/completions', 'server_error'], ['/messages', 'api_error']]) {
    test(`Fusion buffered success waits for billing detail on ${route}`, {}, async f => {
      const result = await post(f, route, { ...chatBody, model: 'fusion', stream: false }, false, { 'x-test-fusion': 'buffered' });
      assert.equal(result.status, 200);
      assert.match(result.text, /buffered-fusion/);
      assert.equal(state.billingAttempts, 1);
      assert.equal(state.fusionDetail[7], 0.000007);
    });
    test(`Fusion buffered billing rollback returns an error on ${route}`, { billingFailure: true }, async f => {
      const result = await post(f, route, { ...chatBody, model: 'fusion', stream: false }, false, { 'x-test-fusion': 'buffered' });
      assert.equal(result.status, 500);
      assert.deepEqual(JSON.parse(result.text).error, { type, message: 'Billing failed; request was not charged.' });
      assert.equal(state.billingAttempts, 1);
      assert.equal(state.fusionDetail, null);
    });
    test(`Fusion bills the executed local model without looking up its upstream name on ${route}`, {
      format: route === '/messages' ? 'anthropic' : 'openai'
    }, async f => {
      const result = await post(f, route, { ...chatBody, model: 'fusion', stream: true }, false, { 'x-test-fusion': 'synthesis' });
      assert.match(result.text, /local-text/);
      await eventually(() => state.billingAttempts === 1, 'Fusion must record successful usage');
      assert.equal(state.lastBilling.weightedTokens, 7);
      const [[attempt, weight]] = state.lastBilling.quotaAttemptWeights;
      assert.equal(state.lastBilling.quotaAttemptWeights.size, 1);
      assert.equal(attempt.metadata.status, 'success');
      assert.equal(weight, 7);
      assert.deepEqual(state.lastBilling.usageValues.slice(2, 9), [1, 0, 1, 0, 0, 0, 7]);
    });
    test(`Fusion accounts for Anthropic cache reads and writes on ${route}`, { format: 'anthropic', mode: 'fusion-cached' }, async f => {
      const result = await post(f, route, { ...chatBody, model: 'fusion', stream: true }, false, { 'x-test-fusion': 'synthesis' });
      assert.match(result.text, /local-text/);
      if (route === '/chat/completions') assert.match(result.text, /"prompt_tokens":21/);
      await eventually(() => state.billingAttempts === 1, 'Fusion must record successful usage');
      assert.deepEqual(state.lastBilling.usageValues.slice(2, 9), [22, 21, 1, 10, 0, 7, 154]);
      assert.deepEqual([...state.lastBilling.quotaAttemptWeights.values()], [154]);
    });
    test(`Fusion exhausted attempt budget prevents any synthesis upstream on ${route}`, {}, async f => {
      const result = await post(f, route, { ...chatBody, model: 'fusion', stream: true }, false, { 'x-test-fusion': 'synthesis-exhausted' });
      assert.equal(result.status, 200);
      assert.match(result.text, /Fusion processing failed/);
      assert.doesNotMatch(result.text, /local-text|message_stop|\[DONE\]/);
      assert.equal(f.received.length, 0);
      assert.equal(state.billingAttempts, 0);
    });
    test(`Fusion disconnect before billing commit suppresses the success terminal on ${route}`, {
      format: route === '/messages' ? 'anthropic' : 'openai', cancelBeforeBillingCommit: true
    }, async f => {
      await assert.rejects(post(f, route, { ...chatBody, model: 'fusion', stream: true }, false, { 'x-test-fusion': 'synthesis' }), error => {
        assert.equal(error.code, 'ECONNRESET');
        assert.match(error.responseText, /local-text/);
        assert.doesNotMatch(error.responseText, /message_stop|"finish_reason":"stop"|\[DONE\]/);
        return true;
      });
      await eventually(() => state.fusionFailures === 1, 'Fusion cancellation must settle through the failure path');
      assert.equal(state.billingAttempts, 1);
      assert.equal(state.lastBilling.signal.aborted, true);
      assert.equal(state.fusionDetail, null);
    });
    test(`Fusion disconnect during terminal backpressure keeps the committed billing on ${route}`, {
      format: route === '/messages' ? 'anthropic' : 'openai',
      cancelOnEvent: route === '/messages' ? 'event: message_stop' : 'data: [DONE]'
    }, async f => {
      await assert.rejects(post(f, route, { ...chatBody, model: 'fusion', stream: true }, false, { 'x-test-fusion': 'synthesis' }), error => {
        assert.equal(error.code, 'ECONNRESET');
        assert.match(error.responseText, /local-text/);
        assert.match(error.responseText, route === '/messages' ? /"output_tokens":1/ : /"completion_tokens":1/);
        assert.doesNotMatch(error.responseText, /Fusion processing failed/);
        return true;
      });
      await eventually(() => state.fusionFailures === 1, 'Fusion cancellation must settle through the failure path');
      assert.equal(state.billingAttempts, 1);
      assert.ok(state.fusionDetail);
      assert.deepEqual(f.backpressure, { paused: true, resumed: false, earlyWrites: 0 });
      assert.equal(f.received.length, 1);
    });
    test(`Fusion streaming rollback emits an error instead of a success terminal on ${route}`, {
      format: route === '/messages' ? 'anthropic' : 'openai', billingFailure: true
    }, async f => {
      const result = await post(f, route, { ...chatBody, model: 'fusion', stream: true }, false, { 'x-test-fusion': 'synthesis' });
      assert.equal(result.status, 200);
      assert.match(result.text, /local-text/);
      assert.match(result.text, /Billing failed; request was not charged/);
      assert.doesNotMatch(result.text, /message_stop|"finish_reason":"stop"|\[DONE\]/);
      assert.equal(state.billingAttempts, 1);
      assert.equal(state.fusionDetail, null);
    });
    for (const mode of ['stream-error', 'stream-missing-terminal']) {
      test(`Fusion ${mode} reaches the gateway error path on ${route}`, {
        mode, format: route === '/messages' ? 'anthropic' : 'openai'
      }, async f => {
        const result = await post(f, route, { ...chatBody, model: 'fusion', stream: true }, false, { 'x-test-fusion': 'synthesis' });
        assert.equal(result.status, 200);
        assert.match(result.text, /local-text/);
        const payloads = result.text.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6));
        assert.deepEqual(JSON.parse(payloads.at(-1)).error, { type, message: 'Fusion processing failed' });
        assert.doesNotMatch(result.text, /message_stop|"finish_reason":"stop"|\[DONE\]|fixture stream failed/);
        assert.equal(state.billingAttempts, 0);
        assert.equal(f.received.length, 1);
        await eventually(() => f.received[0].closed, 'Fusion upstream must close');
      });
    }
    test(`Fusion failure after SSE headers closes ${route} without a success terminal`, { simulateBackpressure: 'Fusion processing failed' }, async f => {
      const result = await post(f, route, { ...chatBody, model: 'fusion', stream: true }, false, { 'x-test-fusion': 'after-headers' });
      assert.equal(result.status, 200);
      assert.match(result.text, /fusion-started/);
      const errorLine = result.text.split('\n').find(line => line.startsWith('data: '));
      const payload = JSON.parse(errorLine.slice(6));
      assert.deepEqual(payload.error, { type, message: 'Fusion processing failed' });
      assert.equal(result.text.includes('event: error'), type === 'api_error');
      assert.doesNotMatch(result.text, /message_stop|finish_reason|\[DONE\]|private failure/);
      assert.equal(state.billingAttempts, 0);
      assert.deepEqual(f.backpressure, { paused: true, resumed: true, earlyWrites: 0 });
    });
    test(`Fusion failure before SSE headers preserves JSON error on ${route}`, {}, async f => {
      const result = await post(f, route, { ...chatBody, model: 'fusion', stream: true }, false, { 'x-test-fusion': 'before-headers' });
      assert.equal(result.status, 500);
      assert.equal(JSON.parse(result.text).error.type, type);
    });
  }
  test('Gemini bridge clean EOF without a terminal does not complete Responses', {
    format: 'gemini', mode: 'stream-missing-terminal',
  }, async f => {
    const result = await post(f, '/responses', responsesBody);
    assert.equal(result.status, 200);
    assert.match(result.text, /local-text/);
    assert.match(result.text, /response\.failed/);
    assert.doesNotMatch(result.text, /response\.completed/);
    assert.deepEqual(state.modelCalls, [false]);
    assert.equal(state.billingAttempts, 0);
  });
  for (const [route, body] of [['/chat/completions', chatBody], ['/messages', chatBody]]) {
    test(`Gemini bridge failure on ${route} is not recorded as a successful call`, {
      format: 'gemini', mode: 'stream-error',
    }, async f => {
      const result = await post(f, route, { ...body, stream: true });
      assert.equal(result.status, 200);
      assert.match(result.text, /local-text/);
      assert.match(result.text, /fixture stream failed/);
      assert.doesNotMatch(result.text, /"type":"message_stop"|"finish_reason":"stop"/);
      assert.deepEqual(state.modelCalls, [false]);
      assert.equal(state.billingAttempts, 0);
      assert.equal(f.received.length, 1);
    });
  }
  for (const format of ['openai', 'anthropic', 'gemini']) {
    test(`Responses conversion from ${format} waits for downstream drain`, { format, simulateBackpressure: true }, async f => {
      const result = await post(f, '/responses', responsesBody);
      assert.equal(result.status, 200, result.text);
      assert.match(result.text, /response\.completed/);
      assert.match(result.text, /local-text/);
      assert.deepEqual(f.backpressure, { paused: true, resumed: true, earlyWrites: 0 });
    });
    test(`Responses conversion from ${format} releases upstream on initial drain cancellation`, {
      format, mode: 'endless', cancelOnEvent: 'response.created',
    }, async f => {
      await assert.rejects(post(f, '/responses', responsesBody), error => {
        assert.equal(error.code, 'ECONNRESET');
        assert.match(error.responseText, /response\.created/);
        assert.doesNotMatch(error.responseText, /response\.completed/);
        return true;
      });
      assert.deepEqual(f.backpressure, { paused: true, resumed: false, earlyWrites: 0 });
      await eventually(() => f.received[0]?.closed, 'initial writer cancellation must close upstream');
    });
  }
  for (const stream of [false, true]) {
    test(`Responses stream=${stream} falls back from an unfinished native error to Chat`, {
      format: 'responses', mode: 'native-to-chat-fallback',
      responseBody: JSON.stringify({ id: 'chat-fallback', choices: [{ message: { content: 'local-text' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5 } }),
    }, async f => {
      const result = await post(f, '/responses', { ...responsesBody, stream });
      assert.equal(result.status, 200, result.text);
      if (stream) assert.match(result.text, /event: response\.completed/);
      else assert.equal(JSON.parse(result.text).status, 'completed');
      assert.match(result.text, /local-text/);
      assert.deepEqual(f.received.map(entry => entry.path), ['/v1/responses', '/backup/v1/chat/completions']);
      await eventually(() => f.received[0].closed, 'Fallback must cancel the primary response without waiting for its body');
      assert.ok(f.received[0].body.input);
      assert.equal(f.received[0].body.messages, undefined);
      assert.ok(f.received[1].body.messages.length);
      assert.equal(f.received[1].body.input, undefined);
      assert.equal(state.billingAttempts, 1);
      assert.equal(state.lastBilling.usageValues[3], 5);
      assert.equal(state.lastBilling.usageValues[15], null);
    });
  }
  for (const forwardReasoning of [false, true]) {
    test(`Native Responses streaming sends Lite only with forwarded reasoning (${forwardReasoning})`, {
      format: 'responses', modelOverrides: { forward_reasoning_effort: forwardReasoning },
    }, async f => {
      const header = 'x-openai-internal-codex-responses-lite';
      const result = await post(f, '/responses', { ...responsesBody, reasoning: { context: 'all_turns' } }, false, { [header]: 'true' });
      assert.equal(result.status, 200, result.text);
      assert.equal(f.received[0].body.reasoning?.context, forwardReasoning ? 'all_turns' : undefined);
      assert.equal(f.received[0].headers[header], forwardReasoning ? 'true' : undefined);
    });
  }
  test('Responses JSON discards unfinished errors before fallback', {
    format: 'openai', mode: 'unfinished-compat-fallback',
    responseBody: JSON.stringify({ id: 'chat-fallback', choices: [{ message: { content: 'local-text' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5 } }),
  }, async f => {
    const result = await post(f, '/responses', { ...responsesBody, stream: false });
    assert.equal(result.status, 200, result.text);
    assert.equal(result.headers['retry-after'], undefined);
    assert.match(result.text, /local-text/);
    assert.deepEqual(f.received.map(entry => entry.path), [
      '/native/v1/responses', '/v1/chat/completions', '/second/v1/messages',
      '/third/v1beta/models/upstream-route-primary:generateContent', '/backup/v1/chat/completions',
    ]);
    await eventually(() => f.received.slice(0, -1).every(entry => entry.closed), 'Fallback must close each discarded response');
    assert.equal(state.billingAttempts, 1);
    assert.equal(state.lastBilling.usageValues[3], 5);
  });
  for (const [route, format, primary, secondary] of [
    ['/chat/completions', 'openai', '/v1/chat/completions', '/second/v1/messages'],
    ['/messages', 'anthropic', '/v1/messages', '/second/v1/chat/completions'],
  ]) {
    for (const stream of [false, true]) {
      const chat = format === 'openai';
      test(`${route} stream=${stream} discards unfinished errors before fallback`, {
        format, mode: 'unfinished-compat-fallback', provider: { backupFormat: chat ? 'anthropic' : 'openai' },
        responseBody: JSON.stringify(chat
          ? { id: 'message-fallback', content: [{ type: 'text', text: 'local-text' }], stop_reason: 'end_turn', usage: { input_tokens: 5 } }
          : { id: 'chat-fallback', choices: [{ message: { content: 'local-text' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5 } }),
      }, async f => {
        const result = await post(f, route, { ...chatBody, stream });
        assert.equal(result.status, 200, result.text);
        assert.equal(result.headers['retry-after'], undefined);
        assert.match(result.text, /local-text/);
        const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
        assert.deepEqual(f.received.map(entry => entry.path), [
          primary, secondary, `/third/v1beta/models/upstream-route-primary:${action}`,
          ...(chat ? ['/native/v1/responses', '/backup/v1/messages'] : ['/backup/v1/chat/completions']),
        ]);
        await eventually(() => f.received.slice(0, -1).every(entry => entry.closed), 'Fallback must close each discarded response');
      });
    }
  }
  for (const route of ['/responses', '/chat/completions']) {
    test(`${route} bills cumulative Responses usage without overriding explicit zeroes`, { format: 'responses', mode: 'responses-usage-snapshots' }, async f => {
      const result = await post(f, route, route === '/responses' ? responsesBody : { ...chatBody, stream: true });
      assert.match(result.text, /local-text/);
      await eventually(() => state.billingAttempts === 1, 'Responses usage must be billed');
      assert.deepEqual(state.lastBilling.usageValues.slice(3, 7), [15, 12, 3, 0]);
      const chunks = result.text.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
      if (route === '/responses') {
        assert.deepEqual(chunks.find(chunk => chunk.type === 'response.completed').response.usage, {
          output_tokens: 3, input_tokens_details: { image_tokens: null }, output_tokens_details: { reasoning_tokens: 1 },
        });
      } else {
        const { usage } = chunks.find(chunk => chunk.usage);
        assert.equal(usage.total_tokens, 15);
        assert.equal(usage.prompt_tokens_details.cached_tokens, 0);
        assert.equal(usage.completion_tokens_details.reasoning_tokens, 1);
      }
    });
  }
  test('Native Responses bills and completes without waiting for upstream EOF', {
    format: 'responses', mode: 'responses-open-after-terminal',
  }, async f => {
    const result = await post(f, '/responses', responsesBody);
    assert.equal(result.status, 200, result.text);
    assert.match(result.text, /event: response\.completed/);
    assert.equal(state.billingAttempts, 1);
    assert.equal(state.quotaEntries.length, 1);
    await eventually(() => f.received[0]?.closed, 'Gateway must close the finished upstream stream');
  });
  test('Responses preserves tool output upstream and stores JSONB-safe usage before completing', {
    format: 'responses', mode: 'responses-billed',
  }, async f => {
    const input = [{ type: 'function_call_output', call_id: 'call_local', output: 'a\u0000b \\u0000 \\\u0000c' }];
    const result = await post(f, '/responses', { ...responsesBody, input });
    assert.equal(result.status, 200, result.text);
    assert.match(result.text, /event: response\.completed/);
    assert.deepEqual(f.received[0].body.input, [
      { ...input[0], output: [{ type: 'input_text', text: input[0].output }] },
    ]);
    assert.deepEqual(JSON.parse(state.lastBilling.usageValues[10]), [
      { ...input[0], output: 'a\uFFFDb \\u0000 \\\uFFFDc' },
    ]);
    assert.equal(state.billingAttempts, 1);
    assert.equal(state.quotaEntries.length, 1);
  });
  for (const stream of [false, true]) {
    test(`Responses stream=${stream} preserves the final 429 at the endpoint budget`, {
      format: 'responses', mode: 'responses-endpoint-budget',
    }, async f => {
      const result = await post(f, '/responses', { ...responsesBody, stream });
      assert.equal(f.received.length, 12);
      assert.equal(f.received.at(-1).path, '/extra-11/v1/responses');
      assert.equal(result.status, 429, result.text);
      assert.equal(result.headers['retry-after'], '12');
      assert.equal(JSON.parse(result.text).error.message, 'endpoint 12 is limited');
      assert.equal(state.billingAttempts, 0);
    });
  }
  for (const format of ['responses', 'openai', 'anthropic', 'gemini']) {
    test(`Responses from ${format} does not end normally or emit a failure frame on terminal drain cancellation`, {
      format, mode: 'responses-billed', cancelOnEvent: 'event: response.completed',
    }, async f => {
      await assert.rejects(post(f, '/responses', responsesBody), error => {
        assert.equal(error.code, 'ECONNRESET');
        assert.match(error.responseText, /event: response\.completed/);
        assert.doesNotMatch(error.responseText, /event: response\.failed/);
        return true;
      });
      assert.deepEqual(f.backpressure, { paused: true, resumed: false, earlyWrites: 0 });
      assert.equal(f.received.length, 1);
      assert.equal(state.billingAttempts, 1);
      assert.equal(state.quotaEntries.length, 1);
    });
  }
  for (const stream of [false, true]) {
    test(`Native Responses stream=${stream} encodes and inspects one body across endpoint fallback`, {
      format: 'responses', mode: 'native-endpoint-fallback',
      responseBody: '{"id":"response-fallback","output_text":"local-text","usage":{"input_tokens":0,"output_tokens":0}}',
    }, async f => {
      const stringify = JSON.stringify;
      const inspectedBodies = [];
      let encoded = 0;
      let result;
      JSON.stringify = function (...args) {
        const [value] = args;
        if (value?.model === 'upstream-route-primary' && Object.hasOwn(value, 'input')) encoded++;
        return stringify(...args);
      };
      state.onUpstreamBodyMetadata = result => inspectedBodies.push(result);
      try {
        result = await post(f, '/responses', { ...responsesBody, stream, reasoning: { effort: 'low' } });
      } finally {
        JSON.stringify = stringify;
        delete state.onUpstreamBodyMetadata;
      }
      assert.equal(result.status, 200, result.text);
      assert.match(result.text, /local-text/);
      assert.deepEqual(f.received.map(entry => entry.path), ['/v1/responses', '/backup/v1/responses']);
      assert.equal(f.received[0].bodyText, f.received[1].bodyText);
      assert.equal(f.received[1].body.model, 'upstream-route-primary');
      assert.equal(f.received[1].body.reasoning, undefined);
      assert.equal(encoded, 1);
      assert.deepEqual(inspectedBodies, [{ text: f.received[0].bodyText, metadata: { model: 'upstream-route-primary', streaming: stream } }]);
    });
  }
  for (const format of ['responses', 'openai', 'anthropic', 'gemini']) {
    for (const failure of ['rollback', 'disconnect']) {
      test(`Responses ${format} suppresses stream success on billing ${failure}`, {
        format, mode: 'responses-billed', fallback: true,
        billingFailure: failure === 'rollback', cancelBeforeBillingCommit: failure === 'disconnect',
      }, async f => {
        await assert.rejects(post(f, '/responses', responsesBody), error => {
          assert.equal(error.code, 'ECONNRESET');
          assert.doesNotMatch(error.responseText, /response\.completed|response\.incomplete|\[DONE\]/);
          return true;
        });
        assert.equal(state.billingAttempts, 1);
        assert.deepEqual(state.quotaEntries, []);
        assert.equal(f.received.length, 1);
        assert.equal(f.received[0].completed, true);
        if (failure === 'disconnect') {
          await eventually(() => state.lastBilling.signal.aborted, 'Responses must cancel billing on disconnect');
        }
      });
    }
  }
  test('Native Responses commits estimated usage before finishing when upstream omits it', {
    format: 'responses', mode: 'responses-no-usage',
  }, async f => {
    const result = await post(f, '/responses', responsesBody);
    assert.equal(result.status, 200, result.text);
    assert.match(result.text, /event: response\.completed/);
    assert.equal(state.billingAttempts, 1);
    const { usageValues } = state.lastBilling;
    const estimatedTokens = Math.ceil(usageValues[11].length / 4);
    assert.ok(estimatedTokens > 0);
    assert.deepEqual(usageValues.slice(3, 7), [estimatedTokens, 0, estimatedTokens, 0]);
    assert.deepEqual(JSON.parse(usageValues[15]), {
      estimated: true, estimate_method: 'output_chars/4', prompt_tokens_policy: 'zero_when_unknown',
    });
    assert.equal(state.quotaEntries.length, 1);
  });
  const jsonBillingFixture = format => JSON.stringify(format === 'gemini' ? {
    candidates: [{ content: { role: 'model', parts: [{ text: 'local-text' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 5, totalTokenCount: 5 },
  } : {
    model: 'local', output_text: 'local-text', content: [{ type: 'text', text: 'local-text' }],
    choices: [{ message: { role: 'assistant', content: 'local-text' }, finish_reason: 'stop' }],
    usage: format === 'openai' ? { prompt_tokens: 0, completion_tokens: 5 } : { input_tokens: 0, output_tokens: 5 },
  });
  for (const format of ['responses', 'openai', 'anthropic', 'gemini']) {
    test(`Responses ${format} JSON returns a billing error without retrying generation`, {
      format, billingFailure: true, fallback: true, responseBody: jsonBillingFixture(format),
    }, async f => {
      const result = await post(f, '/responses', { ...responsesBody, stream: false });
      assert.equal(result.status, 500, result.text);
      assert.equal(JSON.parse(result.text).error.message, 'Billing failed; request was not charged.');
      assert.doesNotMatch(result.text, /local-text/);
      assert.equal(f.received.length, 1);
      assert.equal(state.billingAttempts, 1);
      assert.deepEqual(state.quotaEntries, []);
    });
    test(`Responses ${format} JSON cancels pending billing on disconnect`, {
      format, cancelBeforeBillingCommit: true, fallback: true, responseBody: jsonBillingFixture(format),
    }, async f => {
      await assert.rejects(post(f, '/responses', { ...responsesBody, stream: false }), { code: 'ECONNRESET' });
      await eventually(() => state.lastBilling?.signal.aborted, 'Responses must cancel pending JSON billing');
      assert.equal(f.received.length, 1);
      assert.equal(state.billingAttempts, 1);
      assert.deepEqual(state.quotaEntries, []);
    });
    for (const stream of [false, true]) {
      if (stream && format === 'gemini') continue;
      test(`Responses ${format} stream=${stream} writes one usage record with matching fields`, {
        format, mode: 'responses-billed', responseBody: jsonBillingFixture(format),
      }, async f => {
        const result = await post(f, '/responses', { ...responsesBody, stream });
        assert.equal(result.status, 200, result.text);
        assert.equal(state.quotaEntries.length, 1, 'Usage must be committed before the client sees success');
        assert.equal(state.billingAttempts, 1);
        const { usageValues } = state.lastBilling;
        assert.deepEqual(usageValues.slice(3, 7), [5, 0, 5, 0]);
        assert.deepEqual(usageValues.slice(8, 10), ['local-provider', 'responses']);
        assert.match(usageValues[11], /local-text/);
        assert.equal(usageValues[15], stream && format === 'responses' ? '{"estimated":false}' : null);
        assert.equal(usageValues[22], stream);
        assert.deepEqual(state.quotaEntries, [[1, 'route-primary', 5, state.lastBilling.weightedTokens, 0.000007]]);
      });
    }
  }
  test('Streaming Responses reuses format payloads and decodes once across mixed endpoint fallback', {
    format: 'anthropic', mode: 'compat-endpoint-fallback',
  }, async f => {
    const bridge = require('../protocol/bridge');
    const { decodeRequest, encodeRequest } = bridge;
    let decoded = 0;
    const formats = [];
    let result;
    bridge.decodeRequest = function (dialect, body) {
      if (dialect === 'openai' && body.model === 'upstream-route-primary') decoded++;
      return decodeRequest(dialect, body);
    };
    bridge.encodeRequest = function (dialect, request, options) {
      if (request.model === 'upstream-route-primary') formats.push(dialect);
      return encodeRequest(dialect, request, options);
    };
    try { result = await post(f, '/responses', responsesBody); }
    finally { Object.assign(bridge, { decodeRequest, encodeRequest }); }
    assert.equal(result.status, 200, result.text);
    assert.match(result.text, /response\.completed/);
    assert.match(result.text, /local-text/);
    assert.deepEqual(f.received.map(entry => entry.path), [
      '/v1/messages', '/second/v1/messages', '/third/v1beta/models/upstream-route-primary:streamGenerateContent?alt=sse', '/backup/v1/chat/completions',
    ]);
    const [first, second, gemini, openai] = f.received;
    assert.equal(first.bodyText, second.bodyText);
    assert.equal(second.headers['x-api-key'], 'local-key-primary');
    assert.equal(gemini.headers['x-goog-api-key'], 'local-key-primary');
    assert.equal(gemini.body.stream, undefined);
    assert.equal(openai.headers.authorization, 'Bearer local-key-primary');
    assert.deepEqual(openai.body.stream_options, { include_usage: true });
    assert.equal(decoded, 1);
    assert.deepEqual(formats, ['anthropic', 'gemini']);
  });
  test('SDK chat create reaches the real gateway route and mock upstream', {}, async f => {
    const response = await f.client.gateway.chat.completions.create(chatBody);
    assert.equal(response.status, 200);
    assert.equal(response.data.choices[0].message.content, 'local-text');
    assert.equal(f.received.length, 1);
    assert.equal(f.received[0].path, '/v1/chat/completions');
    assert.equal(f.received[0].body.model, 'upstream-route-primary');
  });
  test('Chat uses the committed deduction for quota statistics', {
    responseBody: JSON.stringify({ id: 'chat-usage', object: 'chat.completion', model: 'local',
      choices: [{ index: 0, message: { role: 'assistant', content: 'local-text' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }),
  }, async f => {
    const result = await post(f, '/chat/completions', chatBody);
    assert.equal(result.status, 200);
    await eventually(() => state.quotaEntries.length === 1, 'Chat must record quota statistics');
    assert.equal(state.lastBilling.usageValues[12], 0);
    assert.deepEqual(state.quotaEntries, [[1, 'route-primary', 5, 0, 0.000007]]);
  });
  test('Streaming Responses to Luna forces reasoning effort none with tools', {
    modelOverrides: { upstream_model_id: 'gpt-6-luna', forward_reasoning_effort: true },
  }, async f => {
    const request = { ...responsesBody, reasoning: { effort: 'low' } };
    assert.equal((await post(f, '/responses', request)).status, 200);
    const tools = [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }];
    assert.equal((await post(f, '/responses', { ...request, tools })).status, 200);
    assert.equal(f.received.length, 2);
    assert.equal(f.received[0].body.reasoning_effort, 'low');
    assert.equal(f.received[1].body.reasoning_effort, 'none');
    assert.equal(f.received[1].body.tools[0].function.name, 'lookup');
  });
  const fixedParameters = { effort: { mode: 'fixed', value: 'high' }, fast: { mode: 'fixed', value: 'fast' } };
  const passthroughParameters = { effort: { mode: 'passthrough' }, fast: { mode: 'passthrough' } };
  for (const stream of [false, true]) {
    for (const [route, format] of [
      ['/chat/completions', 'openai'], ['/chat/completions', 'responses'], ['/chat/completions', 'anthropic'],
      ['/responses', 'responses'], ['/responses', 'openai'], ['/responses', 'anthropic'],
      ['/messages', 'anthropic'], ['/messages', 'openai'],
    ]) {
      const model = format === 'anthropic' ? 'claude-opus-4-6' : 'gpt-6-sol';
      test(`route parameters ${route} to ${format}, stream=${stream}`, {
        format, modelOverrides: { upstream_model_id: model, forward_reasoning_effort: false },
      }, async f => {
        const params = format === 'anthropic'
          ? payload => [payload.output_config?.effort, payload.speed]
          : format === 'responses'
            ? payload => [payload.reasoning?.effort, payload.service_tier]
            : payload => [payload.reasoning_effort, payload.service_tier];
        const request = route === '/responses'
          ? { ...responsesBody, reasoning: { effort: 'low', summary: 'auto' }, service_tier: 'default' }
          : route === '/messages'
            ? { ...chatBody, output_config: { effort: 'low' }, speed: 'standard' }
            : { ...chatBody, reasoning_effort: 'low', service_tier: 'default' };
        const call = async body => {
          const result = await post(f, route, { ...body, stream }, false, { 'anthropic-beta': 'fixture-beta' });
          assert.equal(result.status, 200, result.text);
          return f.received.at(-1);
        };
        state.modelRouteParameters = { 'route-primary': fixedParameters };
        const fixed = await call(request);
        assert.deepEqual(params(fixed.body), ['high', format === 'anthropic' ? 'fast' : 'priority']);
        if (format === 'anthropic') {
          assert.match(fixed.headers['anthropic-beta'], /fixture-beta/);
          assert.match(fixed.headers['anthropic-beta'], /effort-2025-11-24/);
          assert.match(fixed.headers['anthropic-beta'], /fast-mode-2026-02-01/);
        }
        if (format === 'responses' && route === '/responses') assert.equal(fixed.body.reasoning.summary, 'auto');
        state.modelRouteParameters = { 'route-primary': passthroughParameters };
        const passed = await call(request);
        assert.equal(params(passed.body)[0], 'low');
        if (format !== 'anthropic') assert.equal(passed.body.service_tier, 'default');
        else if (route === '/messages') assert.equal(passed.body.speed, 'standard');
        else assert.equal(passed.body.speed, undefined);
        const omitted = await call(route === '/responses' ? responsesBody : chatBody);
        assert.deepEqual(params(omitted.body), [undefined, undefined]);
      });
    }
  }
  test('fixed standard suppresses Anthropic fast mode and preserves the output schema', {
    format: 'anthropic', modelOverrides: { upstream_model_id: 'claude-opus-4-6' },
  }, async f => {
    state.modelRouteParameters = { 'route-primary': {
      effort: { mode: 'fixed', value: 'medium' }, fast: { mode: 'fixed', value: 'standard' },
    } };
    const format = { type: 'json_schema', schema: { type: 'object', additionalProperties: false } };
    const result = await post(f, '/messages', { ...chatBody, output_config: { effort: 'high', format }, speed: 'fast' });
    assert.equal(result.status, 200, result.text);
    assert.equal(f.received[0].body.speed, undefined);
    assert.deepEqual(f.received[0].body.output_config, { effort: 'medium', format });
  });
  test('explicit passthrough retains Responses reasoning siblings and omits missing effort', {
    format: 'responses', modelOverrides: { forward_reasoning_effort: false },
  }, async f => {
    state.modelRouteParameters = { 'route-primary': passthroughParameters };
    const result = await post(f, '/responses', { ...responsesBody, reasoning: { summary: 'auto', context: 'all_turns' } });
    assert.equal(result.status, 200, result.text);
    assert.deepEqual(f.received[0].body.reasoning, { summary: 'auto', context: 'all_turns' });
  });
  test('fixed effort keeps the Luna Chat tools compatibility rule', { modelOverrides: { upstream_model_id: 'gpt-6-luna' } }, async f => {
    state.modelRouteParameters = { 'route-primary': fixedParameters };
    const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }];
    const result = await post(f, '/chat/completions', { ...chatBody, tools });
    assert.equal(result.status, 200, result.text);
    assert.equal(f.received[0].body.reasoning_effort, 'none');
  });
  test('route parameters apply independently on model failover', {
    queue: ['route-primary', 'route-backup'], modelOverrides: { upstream_model_id: 'gpt-6-sol' },
  }, async f => {
    state.modelRouteParameters = { 'route-primary': fixedParameters, 'route-backup': passthroughParameters };
    state.preSendFailure = { remaining: 1 };
    const result = await post(f, '/chat/completions', { ...chatBody, reasoning_effort: 'low', service_tier: 'default' });
    assert.equal(result.status, 200, result.text);
    assert.deepEqual([state.preSendFailure.body, ...f.received.map(entry => entry.body)]
      .map(body => [body.reasoning_effort, body.service_tier]), [['high', 'priority'], ['low', 'default']]);
  });
  test('harness and request model bindings use the resolved model routing parameters', {
    modelOverrides: { upstream_model_id: 'gpt-6-sol' },
  }, async f => {
    state.harnessBindings = [{ harness: 'codex', model_id: 'route-alpha' }];
    state.requestModelBindings = [{ requestModelName: 'mapped', modelId: 'route-beta' }];
    state.modelRouteParameters = {
      'route-alpha': fixedParameters,
      'route-beta': { effort: { mode: 'fixed', value: 'medium' }, fast: { mode: 'fixed', value: 'standard' } },
    };
    const headers = { 'User-Agent': 'codex_cli_rs/0.0.0' };
    for (const model of ['unmapped', 'mapped']) {
      const result = await post(f, '/chat/completions', { ...chatBody, model, reasoning_effort: 'low' }, false, headers);
      assert.equal(result.status, 200, result.text);
    }
    assert.deepEqual(f.received.map(({ body }) => [body.reasoning_effort, body.service_tier]), [['high', 'priority'], ['medium', 'default']]);
  });
  const upstreamJson = JSON.stringify({
    id: 'chatcmpl-parse-once', object: 'chat.completion', model: 'raw-upstream',
    choices: [{ index: 0, message: { role: 'assistant', content: 'local-text' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
  });
  for (const route of ['/chat/completions', '/messages']) {
    test(`${route} parses successful OpenAI JSON once`, { responseBody: upstreamJson }, async f => {
      const parse = JSON.parse;
      let count = 0;
      let result;
      JSON.parse = function (...args) {
        if (args[0] === upstreamJson) count++;
        return parse(...args);
      };
      try { result = await post(f, route, chatBody); }
      finally { JSON.parse = parse; }
      assert.equal(result.status, 200, result.text);
      assert.match(result.text, /local-text/);
      assert.equal(count, 1);
    });
    test(`${route} preserves the 502 for malformed OpenAI JSON`, { responseBody: '{invalid', fallback: true }, async f => {
      const result = await post(f, route, chatBody);
      assert.equal(result.status, 502, result.text);
      assert.match(JSON.parse(result.text).error.message, /invalid JSON/);
      assert.equal(f.received.length, 1);
    });
  }
  test('SDK chat stream parses SSE events through the gateway route', {}, async f => {
    const handle = f.client.gateway.chat.completions.stream({ ...chatBody, stream: true });
    const response = await handle.response;
    assert.equal(response.status, 200);
    const events = [];
    for await (const event of handle) events.push(event);
    assert.ok(events.some(event => event.data.includes('local-text')));
    assert.equal(events.at(-1).data, '[DONE]');
    assert.equal(f.received.length, 1);
    assert.equal(f.received[0].path, '/v1/chat/completions');
  });
  for (const mode of ['truncated', 'reset']) {
    for (const route of ['/chat/completions', '/responses']) {
      test(`${route} ${mode}: no backup Key/model generation`, { mode, fallback: true }, async f => {
        const body = route === '/responses' ? { ...responsesBody, stream: false } : chatBody;
        const result = await post(f, route, body);
        await sleep(80);
        assert.equal(f.received.length, 1, `Unsafe resend after ${mode}: ${JSON.stringify(f.received.map(e => ({ model: e.body.model, key: e.auth })))}`);
        assert.ok(result.status >= 400, `Expected visible upstream failure, got ${result.status}: ${result.text}`);
        assert.equal(f.received[0].body.model, 'upstream-route-primary');
      });
    }
  }
  for (const format of ['responses', 'openai', 'anthropic']) {
    test(`Responses ${format}: client disconnect closes upstream`, { format, mode: 'endless', fallback: true }, async f => {
      const result = await post(f, '/responses', responsesBody, true);
      assert.equal(result.status, 200, result.text);
      assert.equal(result.canceled, true, result.text);
      assert.equal(f.received[0].path, format === 'responses' ? '/v1/responses' : format === 'anthropic' ? '/v1/messages' : '/v1/chat/completions');
      await eventually(() => f.received[0]?.closed, `${format} upstream remains connected after client disconnect`);
      await sleep(80);
      assert.equal(f.received.length, 1, 'Client cancellation must not generate on another Key/model');
      assert.equal(f.received[0].completed, false);
    });
    test(`Responses ${format}: normal req.close does not cancel stream`, { format }, async f => {
      const result = await post(f, '/responses', responsesBody);
      assert.equal(result.status, 200, result.text);
      assert.ok(result.text.includes('local-text'), result.text);
      assert.ok(result.text.includes('response.completed'), result.text);
      assert.equal(f.received.length, 1);
      assert.equal(f.received[0].completed, true);
      assert.ok(f.requestCloses.some(event => event.complete && !event.responseFinished), 'Must observe normal request close before streamed response finishes');
    });
  }
  for (const stream of [false, true]) {
    test(`Responses to OpenAI preserves cache key stream=${stream}`, {}, async f => {
      const result = await post(f, '/responses', { ...responsesBody, stream, prompt_cache_key: 'stable-responses-key' });
      assert.equal(result.status, 200, result.text);
      assert.equal(f.received[0].body.prompt_cache_key, 'stable-responses-key');
    });
  }
  for (const mode of ['rate-limit', 'server-error']) {
    test(`Chat ${mode}: no proxy/Key/model regeneration`, { mode, fallback: true }, async f => {
      const result = await post(f, '/chat/completions', chatBody);
      assert.equal(result.status, mode === 'rate-limit' ? 429 : 503, result.text);
      assert.equal(f.received.length, 1);
      if (mode === 'rate-limit') assert.equal(result.headers['retry-after'], '7');
    });
  }
  // 413 表示请求体超限，换渠道只会让用户看到误导性的第二个错误；
  // 同时它必须保持为客户端错误，不能被映射成 api_error/server_error。
  for (const [mode, label] of [['payload-too-large', 'JSON body'], ['payload-too-large-null', 'null body']]) {
    test(`Chat ${mode}: 413 surfaces once and stays a client error (${label})`, { mode, fallback: true }, async f => {
      const result = await post(f, '/chat/completions', chatBody);
      assert.equal(result.status, 413, result.text);
      assert.equal(f.received.length, 1, '413 must not regenerate on another proxy/Key/model');
      assert.equal(f.received[0].body.model, 'upstream-route-primary');
      assert.equal(JSON.parse(result.text).error.type, 'invalid_request_error', result.text);
    });
  }
  test('Chat maps two request names to two models outside the Key default queue', {}, async f => {
    state.requestModelBindings = [
      { requestModelName: 'fast-chat', harness: null, modelId: 'route-alpha' },
      { requestModelName: 'reasoning-chat', harness: null, modelId: 'route-beta' },
    ];
    const fast = await post(f, '/chat/completions', { ...chatBody, model: 'fast-chat' });
    const reasoning = await post(f, '/chat/completions', { ...chatBody, model: 'reasoning-chat' });
    assert.equal(fast.status, 200, fast.text);
    assert.equal(reasoning.status, 200, reasoning.text);
    assert.deepEqual(f.received.map(item => item.body.model), ['upstream-route-alpha', 'upstream-route-beta']);
    state.requestModelBindings = [];
  });
  test('Chat to Anthropic preserves tool-result cache blocks', { format: 'anthropic' }, async f => {
    const content = [{ type: 'text', text: 'result', cache_control: { type: 'ephemeral', ttl: '1h' } }];
    const result = await post(f, '/chat/completions', { ...chatBody, messages: [{ role: 'tool', tool_call_id: 'tool-1', content }] });
    assert.equal(result.status, 200, result.text);
    assert.deepEqual(f.received[0].body.messages[0].content[0].content, content);
  });
  test('Native Anthropic redacted_thinking.data and thinking.signature are preserved', { format: 'anthropic' }, async f => {
    const content = [
      { type: 'thinking', thinking: 'opaque thought', signature: 'sig+/=opaque' },
      { type: 'redacted_thinking', data: 'opaque+/=\n特殊字符' },
      { type: 'redacted_thinking', data: '' },
      { type: 'text', text: 'prior answer' },
    ];
    const result = await post(f, '/messages', { model: 'client-requested', max_tokens: 8, messages: [{ role: 'assistant', content }, { role: 'user', content: 'continue' }] });
    assert.equal(result.status, 200, result.text);
    assert.equal(f.received.length, 1);
    assert.equal(f.received[0].path, '/v1/messages');
    assert.deepEqual(f.received[0].body.messages[0].content, content);
  });
  for (const route of ['/chat/completions', '/messages', '/responses']) {
    for (const format of route === '/messages' ? ['openai', 'anthropic'] : ['openai', 'anthropic', 'responses']) {
      for (const stream of route === '/responses' ? [false, true] : [false]) {
        for (const kind of ['text', 'empty', 'json', 'json-null', 'json-string']) {
          for (const retryKind of ['seconds', 'date']) {
            test(`${route} ${format} stream=${stream}: 429 ${kind} Retry-After ${retryKind}`, { format, mode: `rate-limit-${kind}-${retryKind}`, fallback: true }, async f => {
              const requestBody = route === '/responses' ? { ...responsesBody, stream } : { ...chatBody, stream };
              const result = await post(f, route, requestBody);
              assert.equal(result.status, 429, result.text);
              assert.equal(result.headers['retry-after'], retryKind === 'date' ? 'Wed, 21 Oct 2037 07:28:00 GMT' : '7');
              assert.ok(result.headers['content-type'].includes('application/json'), result.text);
              const error = JSON.parse(result.text).error;
              assert.ok(error && typeof error.message === 'string' && error.message.length > 0, result.text);
              if (kind === 'text' || kind === 'json') assert.equal(error.message, 'fixture upstream failure');
              if (kind === 'json' && route === '/responses' && format === 'responses') assert.equal(error.code, 'fixture_error');
              await sleep(20);
              assert.equal(f.received.length, 1, 'HTTP failures must not regenerate via proxy/Key/model fallback');
              assert.equal(f.received[0].body.model, 'upstream-route-primary');
            });
          }
        }
        for (const kind of ['text', 'empty', 'json']) {
          test(`${route} ${format} stream=${stream}: 503 ${kind} no regeneration`, { format, mode: `server-error-${kind}-date`, fallback: true }, async f => {
            const result = await post(f, route, route === '/responses' ? { ...responsesBody, stream } : { ...chatBody, stream });
            assert.equal(result.status, 503, result.text);
            assert.equal(result.headers['retry-after'], 'Wed, 21 Oct 2037 07:28:00 GMT');
            assert.ok(JSON.parse(result.text).error.message, result.text);
            await sleep(20);
            assert.equal(f.received.length, 1, '5xx must not regenerate via proxy/Key/model fallback');
          });
        }
        test(`${route} ${format} stream=${stream}: invalid Retry-After omitted`, { format, mode: 'rate-limit-text-invalid' }, async f => {
          const result = await post(f, route, route === '/responses' ? { ...responsesBody, stream } : { ...chatBody, stream });
          assert.equal(result.status, 429, result.text);
          assert.equal(result.headers['retry-after'], undefined);
          assert.equal(f.received.length, 1);
        });
      }
    }
  }

  // Claude Code auto 模式服务端安全检查：原生 Anthropic 原样透传
  const safeguardsBetaHeader = { 'anthropic-beta': `${SAFEGUARDS_BETA},context-management-2025-06-27` };
  test('Native Anthropic forwards safeguards and an unknown top-level field verbatim', { format: 'anthropic', safeguards: true }, async f => {
    const body = {
      ...chatBody,
      safeguards: SAFEGUARDS_REQUEST,
      vendor_extension: { enabled: true },
    };
    const result = await post(f, '/messages', body, false, safeguardsBetaHeader);
    assert.equal(result.status, 200, result.text);
    assert.equal(f.received.length, 1);
    assert.deepEqual(f.received[0].body.safeguards, SAFEGUARDS_REQUEST);
    assert.deepEqual(f.received[0].body.vendor_extension, { enabled: true });
    assert.equal(f.received[0].headers['anthropic-beta'], safeguardsBetaHeader['anthropic-beta']);
    assert.deepEqual(JSON.parse(result.text).safeguard_results, SAFEGUARD_RESULTS);
  });
  test('Native Anthropic stream delivers delta.safeguard_results unchanged', { format: 'anthropic', safeguards: true }, async f => {
    const result = await post(f, '/messages', { ...chatBody, stream: true, safeguards: SAFEGUARDS_REQUEST }, false, safeguardsBetaHeader);
    assert.equal(result.status, 200, result.text);
    assert.equal(f.received.length, 1);
    assert.deepEqual(f.received[0].body.safeguards, SAFEGUARDS_REQUEST);
    const deltas = result.text.split('\n')
      .filter(line => line.startsWith('data: '))
      .map(line => JSON.parse(line.slice(6)))
      .filter(event => event.type === 'message_delta');
    assert.equal(deltas.length, 1, result.text);
    assert.deepEqual(deltas[0].delta.safeguard_results, SAFEGUARD_RESULTS);
    assert.ok(result.text.includes('"type":"message_stop"'), result.text);
  });
  test('Native Anthropic with forward_headers=false still forwards anthropic-beta', { format: 'anthropic', provider: { forward_headers: false } }, async f => {
    const result = await post(f, '/messages', chatBody, false, { ...safeguardsBetaHeader, 'x-custom-client': 'trace' });
    assert.equal(result.status, 200, result.text);
    assert.equal(f.received.length, 1);
    assert.equal(f.received[0].headers['anthropic-beta'], safeguardsBetaHeader['anthropic-beta']);
    assert.equal(f.received[0].headers['anthropic-version'], '2023-06-01');
    assert.equal(f.received[0].headers['x-custom-client'], undefined);
  });
  // 非原生上游：按官方契约返回点名 safeguards 的 400，且不发起上游请求
  for (const [label, options, body, headers] of [
    ['safeguards field', { format: 'openai' }, { ...chatBody, safeguards: SAFEGUARDS_REQUEST }, safeguardsBetaHeader],
    ['beta header only', { format: 'openai' }, chatBody, safeguardsBetaHeader],
    ['streaming safeguards field', { format: 'openai' }, { ...chatBody, stream: true, safeguards: SAFEGUARDS_REQUEST }, safeguardsBetaHeader],
    ['test-model safeguards field', { format: 'openai', queue: ['test-model'] }, { ...chatBody, safeguards: SAFEGUARDS_REQUEST }, safeguardsBetaHeader],
  ]) {
    test(`Non-native upstream refuses ${label} without an upstream call`, options, async f => {
      const result = await post(f, '/messages', body, false, headers);
      assert.equal(result.status, 400, result.text);
      const error = JSON.parse(result.text).error;
      assert.equal(error.type, 'invalid_request_error');
      assert.match(error.message, /safeguards/);
      await sleep(20);
      assert.equal(f.received.length, 0);
    });
  }
  test('Non-native upstream without safeguards keeps the normal path', { format: 'openai' }, async f => {
    const result = await post(f, '/messages', chatBody, false, { 'anthropic-beta': 'context-management-2025-06-27' });
    assert.equal(result.status, 200, result.text);
    assert.equal(f.received.length, 1);
    assert.equal(Object.hasOwn(f.received[0].body, 'safeguards'), false);
  });
  test('Chat, Messages and Responses share RPM without falling back on a local 429', { userRateLimitRpm: 1, fallback: true }, async f => {
    assert.equal((await post(f, '/chat/completions', chatBody)).status, 200);
    const error = { type: 'rate_limit_error', message: 'Rate limit exceeded: 1 requests per minute' };
    for (const [route, body, envelope] of [
      ['/chat/completions', chatBody, { error }],
      ['/messages', chatBody, { type: 'error', error }],
      ['/responses', responsesBody, { error }],
    ]) {
      const result = await post(f, route, body);
      assert.equal(result.status, 429, result.text);
      assert.deepEqual(JSON.parse(result.text), envelope);
    }
    assert.equal(f.received.length, 1);
  });
  let failed = 0;
  for (const { name, options, run } of tests) {
    let f;
    try {
      f = await fixture(router, options);
      await run(f);
      console.log(`PASS ${name}`);
    } catch (error) {
      failed++;
      console.error(`FAIL ${name}\n${error.stack}`);
    } finally {
      if (f) await f.close();
    }
  }
  console.log(`Upstream generation routes: ${tests.length - failed}/${tests.length} passed. Real api.js router + proxyFetch/Axios + loopback HTTP; DB/auth/billing/hooks mocked.`);
  if (failed) process.exitCode = 1;
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  Module._load = originalLoad;
  global.setInterval = originalSetInterval;
  axios.interceptors.request.eject(interceptor);
  for (const timer of intervals) clearInterval(timer);
});
