'use strict';

const proxyPool = require('../proxy-pool');
const Logger = require('../logger');
const { buildKeyAttemptOrder, getPrimaryApiKey } = require('../utils/provider-keys');
const { buildAuthHeaders } = require('../utils/request-policy');
const { canRetryUpstreamError } = require('../utils/upstream-retry-policy');
const { upstreamUrl } = require('../utils/url-validator');
const pluginHooks = require('../plugins/hooks');
const providerExtensionRegistry = require('../utils/provider-extension-registry');

function pluginFormatFor(format) {
  try {
    return providerExtensionRegistry.getFormat(format);
  } catch (_) {
    return null;
  }
}

function getFusionProviderFormat(provider) {
  const format = String(provider.format || 'openai').toLowerCase();
  if (format === 'openai' || format === 'anthropic') return format;
  if (pluginFormatFor(format)) return format;
  throw Object.assign(new Error(`Fusion 暂不支持供应商协议: ${format}`), { code: 'unsupported_provider_format' });
}

function buildFusionPluginPayload(format, provider, body) {
  const pluginFormat = pluginFormatFor(format);
  if (!pluginFormat) return body;
  const protocolBridge = require('../protocol/bridge');
  const ir = protocolBridge.decodeRequest('openai', body || {});
  const encoded = pluginFormat.encodeRequest(ir, { stream: body?.stream === true, provider });
  return encoded && typeof encoded === 'object' && !Array.isArray(encoded) ? encoded : body;
}

async function applyFusionBeforeUpstream({ url, headers, body, provider, format, requestType }) {
  if (!pluginHooks.hasSubscribers('gateway:beforeUpstream')) return { url, headers, body };
  const originalPayload = {
    url,
    headers: { ...headers },
    bodyText: JSON.stringify(body ?? {}),
    model: body?.model ?? null,
    provider: provider?.id || null,
    providerId: provider?.id || null,
  };
  try {
    const out = await pluginHooks.applyBeforeUpstream(originalPayload, {
      provider: { id: provider.id, name: provider.name, format },
      model: body?.model ?? null,
      requestType
    }, { authorizedModel: body?.model ?? undefined, authorizedProviderId: provider?.id || null });
    if (!out?.changed || !out.override) return { url, headers, body };
    return {
      url: out.override.url || url,
      headers: out.override.headers || headers,
      body: out.override.bodyText ? JSON.parse(out.override.bodyText) : body,
    };
  } catch (error) {
    if (error?.code && String(error.code).startsWith('plugin_')) throw error;
    Logger.warn(`[Fusion] beforeUpstream 钩子失败: ${error.message}`);
    return { url, headers, body };
  }
}

async function sendFusionRequest(baseUrl, provider, body, requestContext, signal) {
  const format = getFusionProviderFormat(provider);
  const pluginFormat = pluginFormatFor(format);
  let url;
  if (pluginFormat) {
    const built = pluginFormat.buildUrl(provider, body?.model, { stream: body?.stream === true });
    url = typeof built === 'string' ? built : built?.url;
  } else {
    url = upstreamUrl(baseUrl, format === 'anthropic' ? '/messages' : '/chat/completions');
  }
  const keyAttempts = buildKeyAttemptOrder(provider);
  const keys = keyAttempts.length ? keyAttempts : [getPrimaryApiKey(provider) || ''];
  const payloadBody = pluginFormat ? buildFusionPluginPayload(format, provider, body) : body;
  const serializedBody = JSON.stringify(payloadBody);

  for (const [index, apiKey] of keys.entries()) {
    signal.throwIfAborted();
    const selectedProvider = { ...provider, api_key: apiKey };
    const proxyInfo = await proxyPool.getProxyAgent(selectedProvider);
    signal.throwIfAborted();
    try {
      let requestUrl = url;
      let pluginHeaders = pluginFormat && typeof pluginFormat.authHeaders === 'function' ? pluginFormat.authHeaders(selectedProvider) : null;
      if (pluginHeaders && typeof pluginHeaders === 'object' && !Array.isArray(pluginHeaders)) {
        const sanitized = {};
        for (const [name, value] of Object.entries(pluginHeaders)) {
          if (!/^[A-Za-z0-9-]{1,128}$/.test(String(name)) || value == null || /[\r\n]/.test(String(value))) continue;
          sanitized[name] = String(value);
        }
        pluginHeaders = sanitized;
      }
      let headers = { 'Content-Type': 'application/json', ...(pluginHeaders || buildAuthHeaders(format, apiKey)) };
      let requestBody;
      const before = await applyFusionBeforeUpstream({ url: requestUrl, headers, body: payloadBody, provider: selectedProvider, format, requestType: 'fusion' });
      requestUrl = before.url;
      headers = before.headers;
      requestBody = JSON.stringify(before.body);
      const response = await proxyPool.proxyFetch(requestUrl, {
        method: 'POST',
        headers,
        body: requestBody,
        signal,
        agent: proxyInfo?.agent,
        requestContext,
        quotaProvider: selectedProvider,
        quotaModel: selectedProvider._quotaModel || requestContext?.quotaModel,
        quotaKey: apiKey,
        quotaObserveParsedStream: body.stream === true
      });
      return response;
    } catch (error) {
      signal.throwIfAborted();
      if (index === keys.length - 1 || !canRetryUpstreamError(error, requestContext)) throw error;
      Logger.warn(`[Fusion] Key ${index + 1}/${keys.length} 调用未发送，尝试下一 Key`);
    }
  }
}

module.exports = { sendFusionRequest, getFusionProviderFormat };
