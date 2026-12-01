'use strict';

const Logger = require('../logger');
const { combineAbortSignals, releaseCombinedAbortSignal } = require('../utils/request-lifecycle');
const { buildAnthropicRequestBody } = require('./request-body');
const { getFusionProviderFormat, sendFusionRequest } = require('./upstream-transport');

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
  const format = getFusionProviderFormat(provider);
  const anthropic = format === 'anthropic';
  const requestBody = anthropic ? buildAnthropicRequestBody(body.model, body.messages, body, false) : body;
  const startTime = Date.now();
  const signal = combineAbortSignals(clientSignal, requestContext?.signal, AbortSignal.timeout(120000));

  try {
    const response = await sendFusionRequest(provider.base_url, provider, requestBody, requestContext, signal);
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
