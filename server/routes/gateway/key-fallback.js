'use strict';

// 网关实现：getEffectiveApiKey, resolveApiKeyAttempts, runWithProviderKeyFallback, endpointBudgetExhausted, shouldFallbackEndpoint, beginEndpointAttempt, runWithEndpointFallback

const Logger = require('../../logger');
const keyRefresher = require('../../key-refresher');
const {
  getPrimaryApiKey,
  buildKeyAttemptOrder,
  normalizeProviderKeyEntries
} = require('../../utils/provider-keys');
const {
  endpointCandidatesFor,
  makeEndpointProvider,
  isEndpointRetryableStatus,
  normalizeProviderEndpoints
} = require('../../utils/provider-endpoints');
const { canRetryUpstreamError, upstreamBudgetExhausted } = require('../../utils/upstream-retry-policy');
const { toAnthropicError } = require('../../utils/error-mapper');
const { cleanBaseUrl, upstreamUrl } = require('../../utils/url-validator');
const providerExtensionRegistry = require('../../utils/provider-extension-registry');

const routeTrace = require('../../utils/gateway-route-trace');
const { clientErrorBody } = require('./formats-ir');
const { isProxyErrorResult, parseUpstreamErrorText } = require('./upstream');

// 获取供应商有效的 API Key（支持动态密钥脚本模式；固定模式返回主 Key）
async function getEffectiveApiKey(provider) {
  // key_mode 可能不存在（旧数据库迁移未完成），默认为 fixed
  const keyMode = String(provider.key_mode || 'fixed').toLowerCase();
  if (keyMode === 'script' || providerExtensionRegistry.isRegisteredKeyMode(keyMode)) {
    try {
      return await keyRefresher.ensureFreshKey(provider);
    } catch (err) {
      Logger.error(`[API] 动态密钥获取失败: provider=${provider.id}, error=${err.message}`);
      return getPrimaryApiKey(provider) || provider.api_key || '';
    }
  }
  return getPrimaryApiKey(provider);
}

/**
 * 解析调用时的 Key 尝试列表：
 * - 脚本模式：单 Key（动态刷新）
 * - 固定模式：多 Key 按顺序 / 权重模式生成尝试序
 * @returns {Promise<string[]>}
 */
async function resolveApiKeyAttempts(provider) {
  const keyMode = String(provider?.key_mode || 'fixed').toLowerCase();
  if (keyMode === 'script' || providerExtensionRegistry.isRegisteredKeyMode(keyMode)) {
    const k = await getEffectiveApiKey(provider);
    return k ? [k] : [];
  }
  const order = buildKeyAttemptOrder(provider);
  if (order.length > 0) return order;
  const primary = getPrimaryApiKey(provider);
  return primary ? [primary] : [];
}

/**
 * 使用多 Key 顺序/权重尝试上游代理；headers 未发出前可 fallback
 * @param {object} provider
 * @param {import('express').Response} res
 * @param {boolean} outerSuppress - 外层（如模型队列）是否还要 suppress
 * @param {(providerWithKey: object, opts: { suppressErrorResponse: boolean, keyIndex: number, keyTotal: number, apiKey: string }) => Promise<any>} runOnce
 */
function endpointAttemptFields(endpoint) {
  if (!endpoint) return {};
  return { endpointLabel: endpoint.primary ? 'Primary' : (endpoint.label || null), endpointHost: routeTrace.endpointMeta(endpoint.url).host };
}

function startGatewayAttempt(req, { provider, endpoint, model }) {
  return routeTrace.startRouteAttempt(req, {
    stage: 'model',
    modelId: provider?._routeTraceModelId || provider?.modelId || null,
    upstreamModel: model || null,
    providerId: provider?.id || null,
    ...endpointAttemptFields(endpoint),
  });
}

async function runWithProviderKeyFallback(provider, res, outerSuppress, runOnce) {
  const keys = await resolveApiKeyAttempts(provider);
  const requestContext = provider._requestContext || res.req?._upstreamAttemptContext;
  const responseContext = res.req?._upstreamAttemptContext;
  if (keys.length === 0) {
    // 无 Key 也尝试一次（部分上游可能不需鉴权）
    return runOnce({ ...provider, api_key: '', _requestContext: requestContext }, {
      suppressErrorResponse: !!outerSuppress,
      keyIndex: 0,
      keyTotal: 1,
      apiKey: ''
    });
  }

  let lastResult = null;
  let lastError = null;
  for (let i = 0; i < keys.length; i++) {
    if (responseContext) responseContext.modelIdentity = null;
    const hasMoreKeys = i < keys.length - 1;
    const suppressErrorResponse = !!outerSuppress || hasMoreKeys;
    const apiKey = keys[i];
    if (responseContext) {
      try { responseContext.routeCredentialFingerprint = require('../../utils/gateway-route-trace').fingerprintSecret(apiKey); } catch (_) {}
    }
    const providerWithKey = { ...provider, api_key: apiKey, _requestContext: requestContext };
    try {
      lastResult = await runOnce(providerWithKey, {
        suppressErrorResponse,
        keyIndex: i,
        keyTotal: keys.length,
        apiKey
      });
      lastError = null;
    } catch (err) {
      lastError = err;
      lastResult = null;
      if (hasMoreKeys && !res.headersSent && canRetryUpstreamError(err, providerWithKey._requestContext)) {
        Logger.warn(
          `[KeyFallback] provider=${provider.id} key ${i + 1}/${keys.length} 异常，切换下一 Key: ${err.message}`
        );
        continue;
      }
      throw err;
    }

    if (res.headersSent) return lastResult;

    if (isProxyErrorResult(lastResult) && lastResult.retryable && hasMoreKeys
      && !requestContext?.signal?.aborted && !upstreamBudgetExhausted(requestContext)) {
      Logger.warn(
        `[KeyFallback] provider=${provider.id} key ${i + 1}/${keys.length} 失败 status=${lastResult.status}，切换下一 Key`
      );
      continue;
    }
    return lastResult;
  }

  if (lastError) throw lastError;
  return lastResult;
}

/** 全局上游尝试预算（与 proxy-pool 的硬上限一致） */
function endpointBudgetExhausted(req) {
  return upstreamBudgetExhausted(req?._upstreamAttemptContext);
}

/**
 * 端点级失败是否值得切换到下一个端点：
 * - 发送前连接错误（沿用 canRetryUpstreamError）
 * - 尚未向客户端提交响应时的 408/429/5xx
 */
function shouldFallbackEndpoint({ error, result, req, res, hasMore, isOnlyEndpoint }) {
  if (!hasMore || res.headersSent || req?._upstreamAttemptContext?.signal?.aborted || endpointBudgetExhausted(req)) return false;
  if (error) return canRetryUpstreamError(error, req?._upstreamAttemptContext);
  // 单端点供应商保持历史语义：HTTP 状态错误直接回给客户端，不做任何重发
  if (isOnlyEndpoint) return false;
  return isProxyErrorResult(result) && isEndpointRetryableStatus(result.status);
}

async function discardEndpointErrorForFallback(response, req, res, hasMore, clientDialect) {
  const { status } = response;
  const result = { __proxyError: true, status, retryable: false };
  if (!shouldFallbackEndpoint({ result, req, res, hasMore })) return null;
  await response.body?.cancel().catch(() => {});
  if (clientDialect === 'gemini' || clientDialect === 'interactions') {
    return { ...result, body: clientErrorBody(clientDialect, status, 'Upstream request failed') };
  }
  const body = parseUpstreamErrorText('', status);
  return { ...result, body: clientDialect === 'anthropic' ? toAnthropicError(body, status) : body };
}

/** 每次端点尝试前重置模型身份与限流头，避免失败端点污染成功端点的记录 */
function beginEndpointAttempt(req, provider, endpoint, index, total, clientProtocol) {
  const ctx = req?._upstreamAttemptContext;
  if (ctx) {
    ctx.modelIdentity = null;
    ctx.retryAfter = null;
    try {
      const trace = require('../../utils/gateway-route-trace');
      ctx.routeEndpoint = { label: endpoint.primary ? 'Primary' : (endpoint.label || null), host: trace.endpointMeta(endpoint.url).host };
    } catch (_) { ctx.routeEndpoint = null; }
  }
  Logger.info(
    `[EndpointFallback] provider=${provider.id} endpoint=${index + 1}/${total}` +
    ` label=${endpoint.primary ? 'Primary' : endpoint.label} format=${endpoint.format}` +
    ` url=${cleanBaseUrl(endpoint.url)} protocol=${clientProtocol}`
  );
}

/**
 * 供应商内多端点回退：端点外层、Key 内层。
 * 中间端点只返回 __proxyError / 抛错，不写响应；只有最后一个端点沿用外层语义。
 * @param {object} provider
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {boolean} outerSuppress - 外层（模型队列）是否还要 suppress
 * @param {'chat'|'anthropic'|'responses'} clientProtocol
 * @param {(providerWithKey: object, opts: object) => Promise<any>} runOnce
 * @param {((endpoint: object) => boolean) | null} [endpointFilter] 额外筛选端点（如 safeguards 只允许 Anthropic）
 */
async function runWithEndpointFallback(provider, req, res, outerSuppress, clientProtocol, runOnce, endpointFilter = null) {
  const candidates = endpointCandidatesFor(provider, clientProtocol)
    .filter(e => typeof endpointFilter !== 'function' || endpointFilter(e));
  if (candidates.length === 0) {
    throw Object.assign(new Error(`Provider format is unsupported for ${clientProtocol}.`), {
      code: 'unsupported_provider_format',
      status: 501
    });
  }

  let lastResult = null;
  let lastError = null;
  for (let i = 0; i < candidates.length; i++) {
    const endpoint = candidates[i];
    const hasMoreEndpoints = i < candidates.length - 1;
    const suppressErrorResponse = !!outerSuppress || hasMoreEndpoints;
    const endpointProvider = makeEndpointProvider(provider, endpoint);
    beginEndpointAttempt(req, provider, endpoint, i, candidates.length, clientProtocol);
    try {
      lastResult = await runWithProviderKeyFallback(endpointProvider, res, suppressErrorResponse, async (pwk, keyOpts) => {
        return runOnce(pwk, {
          ...keyOpts,
          endpoint,
          endpointIndex: i,
          endpointTotal: candidates.length,
          hasMoreEndpoints,
          suppressErrorResponse: keyOpts.suppressErrorResponse
        });
      });
      lastError = null;
    } catch (err) {
      lastError = err;
      lastResult = null;
      if (shouldFallbackEndpoint({ error: err, req, res, hasMore: hasMoreEndpoints })) {
        Logger.warn(
          `[EndpointFallback] provider=${provider.id} endpoint=${i + 1}/${candidates.length} 异常 code=${err.code || err.name}，切换下一端点: ${err.message}`
        );
        continue;
      }
      throw err;
    }

    if (res.headersSent) return lastResult;

    if (shouldFallbackEndpoint({ result: lastResult, req, res, hasMore: hasMoreEndpoints, isOnlyEndpoint: candidates.length === 1 })) {
      Logger.warn(
        `[EndpointFallback] provider=${provider.id} endpoint=${i + 1}/${candidates.length} status=${lastResult.status}，切换下一端点`
      );
      continue;
    }
    return lastResult;
  }

  Logger.warn(`[EndpointFallback] provider=${provider.id} 全部 ${candidates.length} 个端点均失败`);
  if (lastError) throw lastError;
  return lastResult;
}

module.exports = {
  getEffectiveApiKey,
  resolveApiKeyAttempts,
  runWithProviderKeyFallback,
  endpointBudgetExhausted,
  shouldFallbackEndpoint,
  discardEndpointErrorForFallback,
  beginEndpointAttempt,
  runWithEndpointFallback,
};
