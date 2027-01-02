'use strict';

const MAX_UPSTREAM_ATTEMPTS = 12;
const PRE_SEND_ERROR_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED']);
// 响应头等待超时：请求尚未收到任何上游响应，可安全切换端点/模型。
const UPSTREAM_HEADERS_TIMEOUT_CODE = 'UPSTREAM_HEADERS_TIMEOUT';
const TERMINAL_ERROR_CODES = new Set([
  'ERR_CANCELED', 'ABORT_ERR', 'upstream_attempt_limit',
  'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'ERR_STREAM_PREMATURE_CLOSE'
]);

function upstreamBudgetExhausted(context) {
  return (context?.upstreamAttempts || 0) >= MAX_UPSTREAM_ATTEMPTS;
}

function pluginRetryDecision(error, context) {
  if (!error || !context?.provider) return null;
  try {
    const ext = require('./provider-extension-registry');
    const selected = ext.getForProvider('retryPolicies', context.provider);
    const policies = selected ? [selected] : ext.listForProvider('retryPolicies', context.provider);
    for (const policy of policies) {
      try {
        const decision = policy.decide(error, { context, status: error.status, code: error.code });
        if (decision === true || decision === false) return decision;
        if (decision && typeof decision === 'object' && typeof decision.retry === 'boolean') return decision.retry;
      } catch (_) { /* ignore */ }
    }
  } catch (_) { /* ignore */ }
  return null;
}

function canRetryUpstreamError(error, context) {
  if (!error || context?.signal?.aborted || upstreamBudgetExhausted(context)) return false;
  const pluginDecision = pluginRetryDecision(error, context);
  if (pluginDecision !== null) return pluginDecision;
  // 响应头尚未到达的超时与读体超时不同：上游没有产生任何可观测输出，回退是安全的。
  if (error.code === UPSTREAM_HEADERS_TIMEOUT_CODE && !error.response
    && !(error.upstreamAttempt?.responseStarted || error.upstreamAttempt?.status != null)) return true;
  if (TERMINAL_ERROR_CODES.has(error.code)
    || ['AbortError', 'CanceledError', 'TimeoutError'].includes(error.name)) return false;
  const attempt = error.upstreamAttempt || context?.lastAttempt;
  if (attempt?.responseStarted || attempt?.status != null) return false;
  if (error.response) return false;
  // Only DNS resolution and refused connections prove no upstream send occurred.
  return PRE_SEND_ERROR_CODES.has(error.code);
}

function isTerminalUpstreamError(error, context) {
  return !canRetryUpstreamError(error, context);
}

module.exports = {
  MAX_UPSTREAM_ATTEMPTS,
  UPSTREAM_HEADERS_TIMEOUT_CODE,
  upstreamBudgetExhausted,
  canRetryUpstreamError,
  isTerminalUpstreamError,
};
