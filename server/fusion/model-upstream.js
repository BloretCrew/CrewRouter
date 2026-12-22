'use strict';

const Logger = require('../logger');
const pluginHooks = require('../plugins/hooks');
const { combineAbortSignals, releaseCombinedAbortSignal } = require('../utils/request-lifecycle');
const { normalizeUsageTokens } = require('../utils/token-normalize');
const { buildAnthropicRequestBody } = require('./request-body');
const { billingAttempt } = require('./billing');
const { getFusionProviderFormat, sendFusionRequest } = require('./upstream-transport');

function readModelResult(data, format, latency) {
  return {
    content: (format === 'anthropic' ? data.content?.[0]?.text : data.choices?.[0]?.message?.content) || '',
    usage: normalizeUsageTokens(data.usage, format),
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
    let data = await response.json();
    signal.throwIfAborted();
    if (response.ok && pluginHooks.hasSubscribers('gateway:upstreamResponse') && typeof pluginHooks.applyUpstreamResponse === 'function') {
      const rewritten = await pluginHooks.applyUpstreamResponse({ status: response.status, body: data }, {
        provider: { id: provider.id, name: provider.name }, model: body.model, requestType: 'fusion'
      });
      if (rewritten !== undefined && rewritten !== null) data = rewritten;
    }
    if (!response.ok) {
      Logger.error(`[Fusion] ${format} 调用失败: status=${response.status}, body=${JSON.stringify(data).substring(0, 500)}`);
      throw new Error(`上游调用失败: ${data.error?.message || 'Unknown error'}`);
    }

    const latency = Date.now() - startTime;
    const result = readModelResult(data, format, latency);
    Logger.info(`[Fusion] ${format} 调用成功: latency=${latency}ms, tokens=${result.usage.promptTokens + result.usage.completionTokens}`);
    return { ...result, [billingAttempt]: response.quotaAttempt };
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    releaseCombinedAbortSignal(signal);
  }
}

module.exports = { callBufferedModel };
