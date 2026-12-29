'use strict';

const pluginHooks = require('../../plugins/hooks');
const { relaySignatureStream } = require('../../utils/signature-stream-relay');
const { normalizeUsageTokens } = require('../../utils/token-normalize');
const { persistResponsesUsage } = require('./responses-usage');
const { textByteLength } = require('../../utils/request-metrics');

async function relayNativeResponses({ req, res, provider, modelConfig, model, upstreamModel, upstreamResp, attempt, input, liveCallStart }) {
  const relay = await relaySignatureStream({
    response: upstreamResp, req, res, format: 'responses', model: upstreamModel,
    provider,
    rewriteEvent: async data => {
      if (!pluginHooks.hasSubscribers('gateway:responseChunk') || typeof pluginHooks.maybeRewriteChunk !== 'function') return data;
      const patchText = async text => {
        if (typeof text !== 'string' || !text) return text;
        const out = await pluginHooks.maybeRewriteChunk(text, { model: upstreamModel, requestType: 'responses/native', affinityKey: req.body?.model || null });
        return out === null ? '' : (typeof out === 'string' ? out : text);
      };
      if (data.type === 'response.output_text.delta' && typeof data.delta === 'string') {
        data.delta = await patchText(data.delta);
      } else if (data.type === 'response.content_part.done' && data.part?.type === 'output_text') {
        data.part.text = await patchText(data.part.text || '');
      } else if (data.type === 'response.output_text.done' && typeof data.text === 'string') {
        data.text = await patchText(data.text);
      } else if (data.item?.type === 'message' && Array.isArray(data.item.content)) {
        for (const part of data.item.content) {
          if (part?.type === 'output_text' && typeof part.text === 'string') part.text = await patchText(part.text);
        }
      } else if (data.response && Array.isArray(data.response.output)) {
        for (const item of data.response.output) {
          if (item?.type !== 'message' || !Array.isArray(item.content)) continue;
          for (const part of item.content) {
            if (part?.type === 'output_text' && typeof part.text === 'string') part.text = await patchText(part.text);
          }
        }
      }
      return data;
    },
    onEvent: event => {
      attempt.markFirstByte();
      if (event.type === 'response.output_text.delta' && event.delta) attempt.markToken('content', textByteLength(event.delta));
      if (event.type === 'response.function_call_arguments.delta') attempt.markToken('tool');
      if (event.service_tier) attempt.setServiceTier(event.service_tier);
    }
  });
  try {
    const totalContent = relay.content;
    const streamUsage = Object.keys(relay.usage).length ? relay.usage : null;

    // 计费 + 写入调用记录（此前只扣积分不落库，导致列表/配额不准）
    // 约定：有上游 usage → 精确；无 usage 时 prompt=0、completion≈输出字符/4，并标记 estimated
    const usageEstimated = !streamUsage && totalContent.length > 0;
    const normalized = normalizeUsageTokens(streamUsage ?? (usageEstimated ? { output_tokens: Math.ceil(totalContent.length / 4) } : null));
    const { promptTokens, completionTokens } = normalized;
    const metricsSnapshot = attempt.finish({ promptTokens, completionTokens, cacheCreationTokens: normalized.cacheCreationTokens ?? null, reasoningTokens: normalized.reasoningTokens ?? null, completed: true });
    const requestParams = usageEstimated
      ? { estimated: true, estimate_method: 'output_chars/4', prompt_tokens_policy: 'zero_when_unknown' }
      : { estimated: false };
    await persistResponsesUsage(req, {
      modelConfig, model, provider, input, liveCallStart, requestParams,
      result: { ...normalized, content: totalContent, metrics: metricsSnapshot },
    });
    await relay.finish();
    return { promptTokens, completionTokens };
  } finally {
    relay.release();
  }
}

module.exports = { relayNativeResponses };
