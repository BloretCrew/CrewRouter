'use strict';

const Logger = require('../logger');
const proxyPool = require('../proxy-pool');
const { buildAuthHeaders } = require('../utils/request-policy');
const { combineAbortSignals, releaseCombinedAbortSignal } = require('../utils/request-lifecycle');
const { upstreamUrl } = require('../utils/url-validator');
const { buildAnthropicRequestBody } = require('./request-body');

function readOpenAIResult(data, latency) {
  return {
    content: data.choices?.[0]?.message?.content || '',
    usage: {
      promptTokens: data.usage?.prompt_tokens || 0,
      completionTokens: data.usage?.completion_tokens || 0,
      cachedTokens: data.usage?.prompt_tokens_details?.cached_tokens || 0
    },
    latency
  };
}

function readAnthropicResult(data, latency) {
  return {
    content: data.content?.[0]?.text || '',
    usage: {
      promptTokens: data.usage?.input_tokens || 0,
      completionTokens: data.usage?.output_tokens || 0,
      cachedTokens: data.usage?.cache_read_input_tokens || 0
    },
    latency
  };
}

async function callBufferedModel(provider, body, requestContext, clientSignal) {
  const format = provider.format || 'openai';
  const anthropic = format === 'anthropic';
  const url = upstreamUrl(provider.base_url, anthropic ? '/messages' : '/chat/completions');
  const headers = { 'Content-Type': 'application/json', ...buildAuthHeaders(format, provider.api_key) };
  const requestBody = anthropic ? buildAnthropicRequestBody(body.model, body.messages, body, false) : body;
  const startTime = Date.now();
  const signal = combineAbortSignals(clientSignal, requestContext?.signal, AbortSignal.timeout(120000));

  try {
    signal.throwIfAborted();
    const proxyInfo = await proxyPool.getProxyAgent(provider);
    signal.throwIfAborted();
    const response = await proxyPool.proxyFetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal,
      agent: proxyInfo?.agent,
      requestContext,
      quotaProvider: provider,
      quotaModel: provider._quotaModel,
      quotaKey: provider.api_key
    });
    const data = await response.json();
    signal.throwIfAborted();
    if (!response.ok) {
      Logger.error(`[Fusion] ${format} 调用失败: status=${response.status}, body=${JSON.stringify(data).substring(0, 500)}`);
      throw new Error(`上游调用失败: ${data.error?.message || 'Unknown error'}`);
    }

    const latency = Date.now() - startTime;
    const result = anthropic ? readAnthropicResult(data, latency) : readOpenAIResult(data, latency);
    Logger.info(`[Fusion] ${format} 调用成功: latency=${latency}ms, tokens=${result.usage.promptTokens + result.usage.completionTokens}`);
    return result;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    releaseCombinedAbortSignal(signal);
  }
}

module.exports = { callBufferedModel };
