'use strict';

const { relaySignatureStream } = require('../../utils/signature-stream-relay');
const { persistResponsesUsage } = require('./responses-usage');

async function relayNativeResponses({ req, res, provider, modelConfig, model, upstreamModel, upstreamResp, attempt, input, liveCallStart }) {
  const relay = await relaySignatureStream({
    response: upstreamResp, req, res, format: 'responses', model: upstreamModel,
    provider,
    onEvent: event => {
      attempt.markFirstByte();
      if (event.type === 'response.output_text.delta' && event.delta) attempt.markToken('content');
      if (event.type === 'response.function_call_arguments.delta') attempt.markToken('tool');
      if (event.service_tier) attempt.setServiceTier(event.service_tier);
    }
  });
  try {
    const totalContent = relay.content;
    const streamUsage = Object.keys(relay.usage).length ? relay.usage : null;

    // 计费 + 写入调用记录（此前只扣积分不落库，导致列表/配额不准）
    // 约定：有上游 usage → 精确；无 usage 时 prompt=0、completion≈输出字符/4，并标记 estimated
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedTokens = 0;
    let usageEstimated = false;
    if (streamUsage) {
      promptTokens = streamUsage.input_tokens || streamUsage.prompt_tokens || 0;
      completionTokens = streamUsage.output_tokens || streamUsage.completion_tokens || 0;
      cachedTokens = streamUsage.cached_tokens
        || streamUsage.input_tokens_details?.cached_tokens
        || 0;
    } else if (totalContent.length > 0) {
      // 无 usage 回退：completion-only 粗估（prompt 无法可靠还原，固定 0）
      completionTokens = Math.ceil(totalContent.length / 4);
      usageEstimated = true;
    }
    const metricsSnapshot = attempt.finish({ promptTokens, completionTokens, completed: true });
    const requestParams = usageEstimated
      ? { estimated: true, estimate_method: 'output_chars/4', prompt_tokens_policy: 'zero_when_unknown' }
      : { estimated: false };
    await persistResponsesUsage(req, {
      modelConfig, model, provider, input, liveCallStart, requestParams,
      result: { promptTokens, completionTokens, cachedTokens, content: totalContent, metrics: metricsSnapshot },
    });
    await relay.finish();
    return { promptTokens, completionTokens };
  } finally {
    relay.release();
  }
}

module.exports = { relayNativeResponses };
