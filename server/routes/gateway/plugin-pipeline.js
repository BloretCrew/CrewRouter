'use strict';

// 统一网关插件管线：集中封装请求/上游/响应/流式/最终响应钩子，
// 供各网关入口（代理、协议桥、Responses、Gemini、Playground、Agent、Fusion、模型测试）复用。
// 无订阅者时全部零开销旁路。

const Logger = require('../../logger');
const pluginHooks = require('../../plugins/hooks');
const { validateBeforeUpstreamRewrite } = require('../../utils/before-upstream-policy');
const promptRegistry = require('../../utils/plugin-prompt-registry');
const pluginPolicy = require('../../utils/policy/plugin-policy');
const billingHook = require('./billing-hook');

function gatewayMeta(req, requestType, model, extra = {}) {
  return {
    model: model ?? req?._requestedModel ?? null,
    requestType: requestType || 'gateway',
    affinityKey: extra.affinityKey || null,
    ...extra,
  };
}

/**
 * gateway:requestReceived：可改写请求体或短路直接响应。
 * @returns {Promise<{handled: boolean, status?: number, body?: any}>}
 */
async function applyGatewayRequestExtensions(req, meta = {}) {
  if (req && req.__gatewayRequestExtensionsDone) return req.__gatewayRequestExtensionsResult || {};
  if (req) req.__gatewayRequestExtensionsDone = true;
  const model = meta.model ?? req?.body?.model ?? req?._requestedModel ?? null;
  const requestType = meta.requestType || 'gateway';
  const result = await promptRegistry.applyRequestExtensions(req, { model, requestType });
  const content = await pluginPolicy.applyPolicyContentCheck(req, { model, requestType });
  if (content?.blocked) {
    const blocked = {
      blocked: true,
      status: content.status,
      body: { error: { message: content.message, type: 'invalid_request_error', code: content.code } },
    };
    if (req) req.__gatewayRequestExtensionsResult = blocked;
    return blocked;
  }
  const budget = await billingHook.reserveBillingBudget({
    userId: req?.apiUser?.userId ?? null,
    teamId: req?.apiUser?.teamId ?? null,
    keyId: req?.apiUser?.keyId ?? null,
    model,
    provider: meta.provider || null,
    requestType,
  });
  if (budget.allowed === false) {
    const blocked = {
      blocked: true,
      status: budget.status,
      headers: budget.retryAfter != null ? { 'Retry-After': String(budget.retryAfter) } : {},
      body: { error: { message: budget.message, type: 'insufficient_quota', code: budget.code } },
    };
    if (req) req.__gatewayRequestExtensionsResult = blocked;
    return blocked;
  }
  if (req && budget.reservationId) req._billingReservation = budget.reservationId;
  if (req) req.__gatewayRequestExtensionsResult = result;
  return result;
}

async function applyGatewayRequestReceived(req, meta = {}) {
  if (pluginHooks.hasSubscribers('gateway:requestReceived')) {
    try {
      const out = await pluginHooks.apply('gateway:requestReceived', { body: req.body }, {
        model: meta.model ?? req.body?.model ?? req._requestedModel ?? null,
        requestType: meta.requestType || 'gateway',
        provider: meta.provider || null,
      });
      if (out?.shortCircuit) return { handled: true, status: out.status || 200, body: out.body ?? {} };
      if (out?.body !== undefined) req.body = out.body;
    } catch (error) {
      Logger.warn(`[plugins] gateway:requestReceived 钩子异常: ${error.message}`);
    }
  }
  const extensions = await applyGatewayRequestExtensions(req, meta);
  if (extensions?.blocked) return { handled: true, status: extensions.status, body: extensions.body, headers: extensions.headers || {} };
  return { handled: false };
}

/**
 * gateway:beforeUpstream：在最终发出上游请求前执行，并做安全重查（模型/供应商授权、URL SSRF、body 大小与 JSON）。
 */
async function applyGatewayBeforeUpstream({ url, headers, bodyText, model, provider, requestType }) {
  const unchanged = { url, headers, bodyText, changed: false };
  if (!pluginHooks.hasSubscribers('gateway:beforeUpstream')) return unchanged;
  const originalPayload = {
    url,
    headers: { ...headers },
    bodyText: bodyText ?? '',
    model: model ?? null,
    provider: provider?.id || null,
    providerId: provider?.id || null,
  };
  try {
    const payload = { ...originalPayload, headers: { ...originalPayload.headers } };
    const out = await pluginHooks.apply('gateway:beforeUpstream', payload, {
      provider: provider ? { id: provider.id, name: provider.name, format: provider.format || 'openai' } : null,
      model,
      requestType: requestType || 'gateway',
    });
    if (!out || typeof out !== 'object') return unchanged;
    const checked = await validateBeforeUpstreamRewrite(originalPayload, out, {
      authorizedModel: model,
      authorizedProviderId: provider?.id || null,
    });
    const override = checked.override || {};
    return {
      url: override.url || url,
      headers: override.headers || headers,
      bodyText: override.bodyText ?? bodyText,
      bodyMetadata: override.bodyMetadata,
      changed: true,
    };
  } catch (error) {
    if (error?.code && String(error.code).startsWith('plugin_')) throw error;
    Logger.warn(`[plugins] beforeUpstream 钩子失败（已忽略）: ${error.message}`);
    return unchanged;
  }
}

/**
 * JSON body 版本的 beforeUpstream：内部序列化/反序列化，返回可直接发送的对象。
 */
async function applyGatewayBeforeUpstreamJson({ url, headers, body, model, provider, requestType }) {
  const bodyText = JSON.stringify(body ?? {});
  const result = await applyGatewayBeforeUpstream({ url, headers, bodyText, model, provider, requestType });
  if (!result.changed) return { url, headers, body, bodyText, changed: false };
  let nextBody = body;
  try { nextBody = JSON.parse(result.bodyText); } catch { /* policy 已校验 JSON，此处仅兜底 */ }
  return {
    url: result.url,
    headers: result.headers,
    body: nextBody,
    bodyText: result.bodyText,
    bodyMetadata: result.bodyMetadata,
    changed: true,
  };
}

/**
 * gateway:upstreamResponse：非流式上游响应体改写。
 */
async function applyGatewayUpstreamResponse({ status, body, provider, model, requestType }) {
  if (!pluginHooks.hasSubscribers('gateway:upstreamResponse')) return body;
  try {
    const out = await pluginHooks.apply('gateway:upstreamResponse', { status, body }, {
      provider: provider ? { id: provider.id, name: provider.name } : null,
      model,
      requestType,
    });
    if (out?.body !== undefined && out.body !== null) return out.body;
  } catch (error) {
    Logger.warn(`[plugins] upstreamResponse 钩子异常: ${error.message}`);
  }
  return body;
}

/**
 * gateway:responseChunk：流式文本增量改写；返回 null 表示丢弃该增量。
 */
async function applyGatewayChunk(text, meta = {}) {
  if (typeof text !== 'string' || !text) return text;
  if (!pluginHooks.hasSubscribers('gateway:responseChunk')) return text;
  return pluginHooks.maybeRewriteChunk(text, meta);
}

/**
 * gateway:finalResponse：响应头/状态码/（非流式）响应体改写。
 * 返回最终响应体；调用方应使用返回值作为实际发送的 body。
 */
async function applyGatewayFinalResponse(res, meta = {}, body) {
  if (!pluginHooks.hasSubscribers('gateway:finalResponse')) return body;
  if (typeof pluginHooks.applyFinalResponseHeaders !== 'function') return body;
  const out = await pluginHooks.applyFinalResponseHeaders(res, meta, body);
  return out === undefined ? body : out;
}

module.exports = {
  gatewayMeta,
  applyGatewayRequestExtensions,
  applyGatewayRequestReceived,
  applyGatewayBeforeUpstream,
  applyGatewayBeforeUpstreamJson,
  applyGatewayUpstreamResponse,
  applyGatewayChunk,
  applyGatewayFinalResponse,
};
