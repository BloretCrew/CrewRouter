'use strict';

// 网关实现：UPSTREAM_TIMEOUT, UPSTREAM_STREAM_TIMEOUT, MAX_UPSTREAM_ATTEMPTS, isUpstreamTimeoutError, buildUpstreamExceptionError, fetchWithProxyRetry, isRetryableUpstreamStatus, isProxyErrorResult, readUpstreamErrorBody, parseUpstreamErrorText, forwardUpstreamRetryAfter, respondProxyError

const Logger = require('../../logger');
const pluginHooks = require('../../plugins/hooks');
const { validateBeforeUpstreamRewrite } = require('../../utils/before-upstream-policy');
const { createRequestLifecycle, combineAbortSignals, waitForResponseDrain } = require('../../utils/request-lifecycle');
const { readUpstreamBodyMetadata } = require('../../utils/upstream-body-metadata');
const { MAX_UPSTREAM_ATTEMPTS, UPSTREAM_HEADERS_TIMEOUT_CODE, canRetryUpstreamError } = require('../../utils/upstream-retry-policy');
const {
  USAGE_METRIC_COLUMNS,
  getRequestMetrics,
  markActiveFirstByte,
  markActiveToken,
  usageMetricPlaceholders,
  usageMetricValues,
  forwardUpstreamHeaders,
} = require('../../utils/request-metrics');

const { fetchWithModelIdentity } = require('./identity');

// 非流式：上游整段响应（headers+body）超时。30s 对免费/慢模型过短，易误杀。
const UPSTREAM_TIMEOUT = 180000;

// 流式请求超时 5 分钟
const UPSTREAM_STREAM_TIMEOUT = 300000;

// 响应头等待超时：超过该时长仍未收到响应头即放弃本次尝试，
// 允许队列/合并组切换到下一成员（须低于常见客户端 30s 超时）。
const UPSTREAM_HEADERS_TIMEOUT = (() => {
  const raw = Number(process.env.UPSTREAM_HEADERS_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 1000 ? Math.floor(raw) : 25000;
})();

function isUpstreamTimeoutError(err) {
  if (!err) return false;
  if (err.code === 'upstream_timeout' || err.code === 'ETIMEDOUT') return true;
  if (err.name === 'TimeoutError') return true;
  const msg = String(err.message || '');
  if (/timed?\s*out|timeout/i.test(msg)) return true;

  return false;
}

/**
 * 将代理层抛出的异常映射为对客户端友好的 HTTP 错误体
 * @param {Error} error
 * @param {'openai'|'anthropic'} [format='openai']
 */
function buildUpstreamExceptionError(error, format = 'openai') {
  const isTimeout = isUpstreamTimeoutError(error);
  const status = Number.isInteger(error?.status) ? error.status : (error?.code === 'fusion_upstream_limit' ? 429 : (isTimeout ? 504 : 502));
  const code = error?.code === 'fusion_upstream_limit' ? 'fusion_upstream_limit' : (isTimeout ? 'upstream_timeout' : (error?.code || 'upstream_error'));
  let message = error?.message || 'unknown error';
  if (isTimeout && /aborted/i.test(message) && !/timeout/i.test(message)) {
    message = `Upstream request timed out (${UPSTREAM_TIMEOUT}ms)`;
  } else if (isTimeout && !/^Upstream/i.test(message)) {
    message = `Upstream request timed out: ${message}`;
  } else if (!isTimeout && !/^Upstream/i.test(message)) {
    message = `Upstream request failed: ${message}`;
  }

  if (format === 'anthropic') {
    return {
      status,
      body: {
        type: 'error',
        error: {
          type: error?.code === 'fusion_upstream_limit' ? 'rate_limit_error' : (isTimeout ? 'timeout_error' : 'api_error'),
          message
        }
      },
      retryable: canRetryUpstreamError(error)
    };
  }
  return {
    status,
    body: {
      error: {
        message,
        type: error?.code === 'fusion_upstream_limit' ? 'rate_limit_error' : (isTimeout ? 'timeout_error' : 'server_error'),
        code
      }
    },
    retryable: canRetryUpstreamError(error)
  };
}

/**
 * 使用代理池发送上游请求，只在允许的发送前异常下重试
 *
 * @param {object} request - POST 请求的 url、headers、JSON body 和单次尝试 timeoutMs
 * @param {object} provider - 供应商对象
 * @param {object} route - 首次选路、后续候选选择器与尝试上限
 * @param {string} logPrefix - 日志前缀
 * @param {object|null} [hookCtx] - 插件 beforeUpstream 钩子上下文（{ model, requestType }）
 * @returns {Promise<{response: object, currentProxyInfo: object|null}>}
 */
async function fetchWithProxyRetry(request, provider, route, logPrefix, hookCtx = null) {
  const signal = hookCtx?.signal || hookCtx?.requestContext?.signal || provider?._requestContext?.signal || provider?._requestLifecycle?.signal;
  const throwIfAborted = () => {
    if (signal?.aborted) {
      const err = new Error('Client disconnected');
      err.name = 'AbortError';
      throw err;
    }
  };
  let response;
  let proxyInfo = route.proxyInfo;
  let lastError = null;
  const attempts = Math.min(MAX_UPSTREAM_ATTEMPTS, route.maxAttempts);
  const requestContext = hookCtx?.requestContext || provider?._requestContext;
  throwIfAborted();
  const bodyText = JSON.stringify(request.body);

  // 插件 gateway:beforeUpstream 钩子执行一次，
  // 得到的覆盖值（url / headers / bodyText）在后续代理重试中持续生效
  let upstreamOverride = null;
  if (hookCtx && pluginHooks.hasSubscribers('gateway:beforeUpstream')) {
    try {
      const originalPayload = {
        url: request.url,
        headers: { ...request.headers },
        bodyText: bodyText ?? '',
        model: hookCtx.model,
        provider: provider?.id || null,
        providerId: provider?.id || null,
      };
      const payload = { ...originalPayload, headers: { ...originalPayload.headers } };
      const out = await pluginHooks.apply('gateway:beforeUpstream', payload, {
        provider: provider ? { id: provider.id, name: provider.name, format: provider.format || 'openai' } : null,
        model: hookCtx.model,
        requestType: hookCtx.requestType || logPrefix,
      });
      if (out && typeof out === 'object') {
        const checked = await validateBeforeUpstreamRewrite(originalPayload, out, {
          authorizedModel: hookCtx.model,
          authorizedProviderId: provider?.id || null,
        });
        upstreamOverride = checked.override;
      }
    } catch (err) {
      if (err?.code && String(err.code).startsWith('plugin_')) throw err;
      Logger.warn(`[plugins] beforeUpstream 钩子失败（已忽略）: ${err.message}`);
    }
  }

  const url = upstreamOverride?.url || request.url;
  const headers = upstreamOverride?.headers || request.headers;
  const body = upstreamOverride?.bodyText ?? bodyText;
  throwIfAborted();
  const bodyMetadata = upstreamOverride?.bodyMetadata ?? readUpstreamBodyMetadata(body);

  for (let retry = 0; retry < attempts; retry++) {
    throwIfAborted();
    // 响应头等待超时：fetch 返回（收到响应头）后立即清除；超时 abort 并标记错误码，
    // 交由外层端点/队列回退处理，不在代理重试循环内重复等待。
    const headersController = new AbortController();
    let headersTimedOut = false;
    const headersTimer = setTimeout(() => {
      headersTimedOut = true;
      headersController.abort(Object.assign(
        new Error(`Upstream response headers timed out (${UPSTREAM_HEADERS_TIMEOUT}ms)`),
        { name: 'TimeoutError', code: UPSTREAM_HEADERS_TIMEOUT_CODE }
      ));
    }, UPSTREAM_HEADERS_TIMEOUT);
    if (typeof headersTimer.unref === 'function') headersTimer.unref();
    const fetchSignals = [AbortSignal.timeout(request.timeoutMs), headersController.signal];
    if (signal && !requestContext) fetchSignals.push(signal);
    const fetchOpts = {
      method: 'POST',
      headers: { ...headers },
      body,
      signal: combineAbortSignals(...fetchSignals),
      agent: proxyInfo?.agent,
      requestContext,
      quotaProvider: provider,
      quotaKey: provider.api_key,
    };

    try {
      response = await fetchWithModelIdentity(url, fetchOpts, bodyMetadata);
      clearTimeout(headersTimer);
      lastError = null;
    } catch (err) {
      clearTimeout(headersTimer);
      if (headersTimedOut) {
        err.code = UPSTREAM_HEADERS_TIMEOUT_CODE;
        if (!err.name || err.name === 'AbortError') err.name = 'TimeoutError';
      }
      lastError = err;
      response = null;
      try { requestContext?.metrics?.noteRouteError?.(err); } catch (_) {}
      const nextProxy = retry < attempts - 1
        && err.code !== UPSTREAM_HEADERS_TIMEOUT_CODE
        && canRetryUpstreamError(err, requestContext) ? route.nextProxy() : null;
      Logger.warn(`[${logPrefix}] 上游尝试失败 ${retry + 1}/${attempts}: retry=${Boolean(nextProxy)}, code=${err.code || err.name || 'unknown'}`);
      if (!nextProxy) throw err;
      proxyInfo = nextProxy;
      continue;
    }

    // 账号限速不能通过切换网络代理恢复；交由客户端按 Retry-After 决定下一次请求。

    break;
  }

  if (!response) {
    const timedOut = isUpstreamTimeoutError(lastError);
    let reason = lastError?.message || 'upstream request failed';
    if (timedOut && /aborted/i.test(reason) && !/timeout/i.test(reason)) {
      reason = 'request timed out';
    }
    const err = new Error(`Upstream request failed after ${attempts} attempt(s): ${reason}`);
    err.code = timedOut ? 'upstream_timeout' : 'upstream_unreachable';
    err.name = timedOut ? 'TimeoutError' : (lastError?.name || 'Error');
    err.cause = lastError;
    throw err;
  }

  return { response, currentProxyInfo: proxyInfo };
}

const RETRYABLE_UPSTREAM_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);

/**
 * 是否可对 Key 模型队列做失败回退（换下一个模型重试）。
 * 仅当上游返回明确可重试的 HTTP 状态且尚未向客户端发送任何响应时安全：
 * 代理层在 response.ok 之前从不 flushHeaders，错误体也不会流向客户端，
 * 因此可以丢弃本次尝试并切换队列中的下一成员/下一端点。
 * 400/401/403/404 等客户端语义错误不重试，避免掩盖绑定或参数配置问题。
 */
function isRetryableUpstreamStatus(status) {
  const code = Number(status);
  return Number.isFinite(code) && RETRYABLE_UPSTREAM_STATUS.has(code);
}

function isProxyErrorResult(result) {
  return !!(result && result.__proxyError === true);
}

async function readUpstreamErrorBody(response) {
  let text = '';
  try { text = await response.text(); } catch { /* Preserve HTTP status when the error body is unreadable. */ }
  return parseUpstreamErrorText(text, response?.status || 502);
}

/**
 * 把上游错误文本规整为 OpenAI 形状的错误体。
 * 上游可能返回非 JSON、字面量 null、数组，或只有 message 没有 type；
 * 这些情况必须保留原始状态码语义（413 仍是客户端错误），不能降级成 server_error，
 * 否则客户端会把“请求体过大”误判成服务端故障。
 */
function parseUpstreamErrorText(text, statusCode) {
  let body = null;
  try { body = JSON.parse(text); } catch { /* 非 JSON 文本按消息处理 */ }
  const { toOpenAIError } = require('../../utils/error-mapper');
  if (body && typeof body === 'object' && body.error && typeof body.error === 'object') {
    // 上游已给结构化错误时保留其内容，但缺失 type 时按状态码补齐，
    // 否则 413 这类客户端错误会因缺 type 而被当作未知服务端故障。
    if (body.error.type) return body;
    return toOpenAIError(body, statusCode);
  }
  const rawMessage = (body && typeof body === 'object' && typeof body.error === 'string')
    ? body.error
    : (typeof body === 'string' ? body : text);
  return toOpenAIError(
    { error: { message: String(rawMessage || 'Upstream request failed').slice(0, 2000) } },
    statusCode
  );
}

function forwardUpstreamRetryAfter(res, status, response) {
  if (status < 400 || res.headersSent) return;
  forwardUpstreamHeaders(res, response?.headers);
  const value = response
    ? (response.headers?.get?.('retry-after') ?? response.headers?.['retry-after'])
    : res.req?._upstreamAttemptContext?.retryAfter;
  if (typeof value !== 'string' || value.length > 128 || /[\r\n]/.test(value)) return;
  const httpDate = /^(?:[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/;
  if (/^\d+$/.test(value) || (httpDate.test(value) && Number.isFinite(Date.parse(value)))) {
    res.setHeader('Retry-After', value);
  }
}

/**
 * 代理失败时：要么写响应，要么返回可回退的错误对象
 * @returns {null|{ __proxyError: true, status: number, body: any, retryable: boolean }}
 */
function respondProxyError(res, status, body, options = {}) {
  try {
    const active = res?.req?._requestMetrics?.current;
    if (active?.noteRouteHttpError) active.noteRouteHttpError(status, body);
  } catch (_) { /* route tracing must never alter responses */ }
  forwardUpstreamRetryAfter(res, status);
  const retryable = options.retryable != null
    ? !!options.retryable
    : isRetryableUpstreamStatus(status);
  if (options.suppressErrorResponse) {
    return { __proxyError: true, status: status || 502, body, retryable };
  }
  if (!res.headersSent) {
    const finalStatus = status || 502;
    res.status(finalStatus).json(body);
    // 供上层在 result=null 时记录真实的上游状态，避免统一误记为 502
    res._upstreamProxyError = { status: finalStatus, body };
  }
  return null;
}

module.exports = {
  UPSTREAM_TIMEOUT,
  UPSTREAM_STREAM_TIMEOUT,
  UPSTREAM_HEADERS_TIMEOUT,
  MAX_UPSTREAM_ATTEMPTS,
  isUpstreamTimeoutError,
  buildUpstreamExceptionError,
  fetchWithProxyRetry,
  isRetryableUpstreamStatus,
  isProxyErrorResult,
  readUpstreamErrorBody,
  parseUpstreamErrorText,
  forwardUpstreamRetryAfter,
  respondProxyError,
};
