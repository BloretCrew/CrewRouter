'use strict';

const proxyPool = require('../proxy-pool');
const Logger = require('../logger');
const { buildKeyAttemptOrder, getPrimaryApiKey } = require('../utils/provider-keys');
const { buildAuthHeaders } = require('../utils/request-policy');
const { canRetryUpstreamError } = require('../utils/upstream-retry-policy');
const { upstreamUrl } = require('../utils/url-validator');

function getFusionProviderFormat(provider) {
  const format = provider.format || 'openai';
  if (format === 'openai' || format === 'anthropic') return format;
  throw Object.assign(new Error(`Fusion 暂不支持供应商协议: ${format}`), { code: 'unsupported_provider_format' });
}

async function sendFusionRequest(baseUrl, provider, body, requestContext, signal) {
  const format = getFusionProviderFormat(provider);
  const url = upstreamUrl(baseUrl, format === 'anthropic' ? '/messages' : '/chat/completions');
  const keyAttempts = buildKeyAttemptOrder(provider);
  const keys = keyAttempts.length ? keyAttempts : [getPrimaryApiKey(provider) || ''];
  const serializedBody = JSON.stringify(body);

  for (const [index, apiKey] of keys.entries()) {
    signal.throwIfAborted();
    const selectedProvider = { ...provider, api_key: apiKey };
    const proxyInfo = await proxyPool.getProxyAgent(selectedProvider);
    signal.throwIfAborted();
    try {
      return await proxyPool.proxyFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...buildAuthHeaders(format, apiKey) },
        body: serializedBody,
        signal,
        agent: proxyInfo?.agent,
        requestContext,
        quotaProvider: selectedProvider,
        quotaModel: selectedProvider._quotaModel || requestContext?.quotaModel,
        quotaKey: apiKey,
        quotaObserveParsedStream: body.stream === true
      });
    } catch (error) {
      signal.throwIfAborted();
      if (index === keys.length - 1 || !canRetryUpstreamError(error, requestContext)) throw error;
      Logger.warn(`[Fusion] Key ${index + 1}/${keys.length} 调用未发送，尝试下一 Key`);
    }
  }
}

module.exports = { sendFusionRequest, getFusionProviderFormat };
