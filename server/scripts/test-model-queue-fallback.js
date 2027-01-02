'use strict';

// 队列/合并组在首成员返回上游 5xx 时回退到下一成员（响应未发出前）。
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { extract, source } = require('./test-support/gateway-source');
const { isEndpointRetryableStatus } = require('../utils/provider-endpoints');
const { canRetryUpstreamError, upstreamBudgetExhausted } = require('../utils/upstream-retry-policy');

function loadFallbackContext() {
  const context = {
    endpointCandidatesFor: provider => provider._endpoints || [],
    makeEndpointProvider: (provider, endpoint) => ({ ...provider, _endpoint: endpoint }),
    isEndpointRetryableStatus,
    canRetryUpstreamError,
    upstreamBudgetExhausted,
    Logger: { warn() {}, info() {}, error() {} },
    beginEndpointAttempt() {},
    runWithProviderKeyFallback: async (provider, res, outerSuppress, runOnce) => runOnce(
      { ...provider, api_key: 'test-key' },
      { suppressErrorResponse: !!outerSuppress, keyIndex: 0, keyTotal: 1, apiKey: 'test-key' }
    ),
    isProxyErrorResult: result => result?.__proxyError === true,
    endpointBudgetExhausted: req => upstreamBudgetExhausted(req?._upstreamAttemptContext),
    forwardUpstreamRetryAfter() {},
  };
  vm.createContext(context);
  vm.runInContext(
    source.slice(source.indexOf('const RETRYABLE_UPSTREAM_STATUS'), source.indexOf('function isProxyErrorResult(')),
    context
  );
  vm.runInContext(extract('respondProxyError'), context);
  vm.runInContext(extract('shouldFallbackEndpoint'), context);
  vm.runInContext(extract('runWithEndpointFallback'), context);
  return context;
}

function mockRes() {
  const res = { req: {}, headersSent: false, statusCode: 200, body: null };
  res.status = code => { res.statusCode = code; return res; };
  res.json = payload => { res.body = payload; res.headersSent = true; return res; };
  return res;
}

test('shouldFallbackEndpoint：多端点 5xx 可回退，单端点与 4xx 不回退', () => {
  const context = loadFallbackContext();
  const req = { _upstreamAttemptContext: {} };
  const res = mockRes();
  assert.equal(context.shouldFallbackEndpoint({ result: { __proxyError: true, status: 502 }, req, res, hasMore: true }), true);
  assert.equal(context.shouldFallbackEndpoint({ result: { __proxyError: true, status: 429 }, req, res, hasMore: true }), true);
  assert.equal(context.shouldFallbackEndpoint({ result: { __proxyError: true, status: 400 }, req, res, hasMore: true }), false);
  assert.equal(context.shouldFallbackEndpoint({ result: { __proxyError: true, status: 502 }, req, res, hasMore: true, isOnlyEndpoint: true }), false);
  assert.equal(context.shouldFallbackEndpoint({ result: { __proxyError: true, status: 502 }, req, res, hasMore: false }), false);
});

test('队列首成员 502 时回退到下一成员并成功', async () => {
  const context = loadFallbackContext();
  const queue = ['member-1', 'member-2'];
  const req = { _upstreamAttemptContext: {}, body: {} };
  const res = mockRes();
  const attempts = [];
  let finalResult = null;
  for (let i = 0; i < queue.length; i++) {
    const hasMore = i < queue.length - 1;
    const result = await context.runWithEndpointFallback(
      { id: 'p1', _endpoints: [{ url: 'http://mock', format: 'openai', primary: true, label: 'Primary' }] },
      req, res, hasMore, 'chat',
      async (pwk, keyOpts) => {
        attempts.push(queue[i]);
        if (queue[i] === 'member-1') {
          return context.respondProxyError(res, 502, { error: { message: 'bad gateway', type: 'server_error' } }, {
            suppressErrorResponse: keyOpts.suppressErrorResponse,
          });
        }
        return { content: 'ok', promptTokens: 1, completionTokens: 1 };
      }
    );
    if (result && result.__proxyError === true) {
      if (hasMore && result.retryable && !res.headersSent) continue;
      finalResult = result;
      break;
    }
    finalResult = result;
    break;
  }
  assert.deepEqual(attempts, ['member-1', 'member-2']);
  assert.equal(finalResult.content, 'ok');
  assert.equal(res.headersSent, false);
});

test('队列全部成员 5xx 时只写一次最终错误响应', async () => {
  const context = loadFallbackContext();
  const queue = ['member-1', 'member-2'];
  const req = { _upstreamAttemptContext: {}, body: {} };
  const res = mockRes();
  const attempts = [];
  let lastResult = null;
  for (let i = 0; i < queue.length; i++) {
    const hasMore = i < queue.length - 1;
    const result = await context.runWithEndpointFallback(
      { id: 'p1', _endpoints: [{ url: 'http://mock', format: 'openai', primary: true, label: 'Primary' }] },
      req, res, hasMore, 'chat',
      async (pwk, keyOpts) => {
        attempts.push(queue[i]);
        return context.respondProxyError(res, 503, { error: { message: 'unavailable', type: 'server_error' } }, {
          suppressErrorResponse: keyOpts.suppressErrorResponse,
        });
      }
    );
    if (result && result.__proxyError === true) {
      if (hasMore && result.retryable && !res.headersSent) continue;
      lastResult = result;
      break;
    }
    lastResult = result;
    break;
  }
  assert.deepEqual(attempts, ['member-1', 'member-2']);
  // 最后一个成员不再 suppress：直接写出错误，返回 null
  assert.equal(lastResult, null);
  assert.equal(res.headersSent, true);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.error.message, 'unavailable');
});
