'use strict';

const proxyPool = require('../proxy-pool');
const { buildAuthHeaders } = require('../utils/request-policy');
const { upstreamUrl } = require('../utils/url-validator');

async function sendFusionRequest(format, baseUrl, provider, body, requestContext, signal) {
  signal.throwIfAborted();
  const proxyInfo = await proxyPool.getProxyAgent(provider);
  signal.throwIfAborted();
  const url = upstreamUrl(baseUrl, format === 'anthropic' ? '/messages' : '/chat/completions');
  return proxyPool.proxyFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...buildAuthHeaders(format, provider.api_key) },
    body: JSON.stringify(body),
    signal,
    agent: proxyInfo?.agent,
    requestContext,
    quotaProvider: provider,
    quotaModel: provider._quotaModel,
    quotaKey: provider.api_key
  });
}

module.exports = { sendFusionRequest };
