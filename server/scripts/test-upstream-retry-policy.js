'use strict';

// 队列/合并组 HTTP 失败回退与响应头等待超时策略的回归测试。
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const policy = require('../utils/upstream-retry-policy');
const { extract, source } = require('./test-support/gateway-source');

function loadStatusAndRespond() {
  const context = {};
  vm.createContext(context);
  vm.runInContext(
    source.slice(source.indexOf('const RETRYABLE_UPSTREAM_STATUS'), source.indexOf('function isProxyErrorResult(')),
    context
  );
  context.forwardUpstreamRetryAfter = () => {};
  vm.runInContext(extract('respondProxyError'), context);
  return context;
}

test('isRetryableUpstreamStatus：408/429/5xx 可回退，其余不可', () => {
  const { isRetryableUpstreamStatus } = loadStatusAndRespond();
  for (const status of [408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]) {
    assert.equal(isRetryableUpstreamStatus(status), true, String(status));
  }
  for (const status of [200, 301, 400, 401, 403, 404, 409, 413, 422, undefined, null, 'abc']) {
    assert.equal(isRetryableUpstreamStatus(status), false, String(status));
  }
});

test('respondProxyError：suppress 时 5xx 标记 retryable，400 不标记', () => {
  const { respondProxyError } = loadStatusAndRespond();
  const res = { req: {} };
  const body = { error: { message: 'bad gateway', type: 'server_error' } };
  const retryable = respondProxyError(res, 502, body, { suppressErrorResponse: true });
  assert.equal(retryable.__proxyError, true);
  assert.equal(retryable.retryable, true);
  const badRequest = respondProxyError(res, 400, { error: { message: 'bad request' } }, { suppressErrorResponse: true });
  assert.equal(badRequest.retryable, false);
  const explicit = respondProxyError(res, 502, body, { suppressErrorResponse: true, retryable: false });
  assert.equal(explicit.retryable, false);
  // 非 suppress 路径直接写响应并返回 null
  const written = { req: {}, headersSent: false, status(code) { this.code = code; return this; }, json(payload) { this.payload = payload; } };
  assert.equal(respondProxyError(written, 502, body, {}), null);
  assert.equal(written.code, 502);
});

test('canRetryUpstreamError：响应头超时可回退，读体超时与连接重置保持终端', () => {
  const context = { upstreamAttempts: 0 };
  const headersTimeout = Object.assign(new Error('Upstream response headers timed out'), {
    name: 'TimeoutError',
    code: policy.UPSTREAM_HEADERS_TIMEOUT_CODE,
  });
  assert.equal(policy.canRetryUpstreamError(headersTimeout, context), true);
  // 已收到响应或已有响应开始标记后不可回退
  assert.equal(policy.canRetryUpstreamError({ ...headersTimeout, response: {} }, context), false);
  assert.equal(policy.canRetryUpstreamError({ ...headersTimeout, upstreamAttempt: { responseStarted: true } }, context), false);
  assert.equal(policy.canRetryUpstreamError({ ...headersTimeout, upstreamAttempt: { status: 502 } }, context), false);
  // 客户端取消与预算耗尽优先
  assert.equal(policy.canRetryUpstreamError(headersTimeout, { upstreamAttempts: 0, signal: AbortSignal.abort() }), false);
  assert.equal(policy.canRetryUpstreamError(headersTimeout, { upstreamAttempts: policy.MAX_UPSTREAM_ATTEMPTS }), false);
  // 普通超时/连接重置仍为终端错误；发送前连接失败可回退
  assert.equal(policy.canRetryUpstreamError(Object.assign(new Error('timed out'), { name: 'TimeoutError', code: 'ETIMEDOUT' }), context), false);
  assert.equal(policy.canRetryUpstreamError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), context), false);
  assert.equal(policy.canRetryUpstreamError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), context), true);
});
