'use strict';

const { MAX_USAGE_TOKEN_COUNT, observedTokenCount } = require('./usage-token-count');

function usageImageTokens(usage, format) {
  if (!usage) return null;
  const explicit = observedTokenCount(usage.image_tokens) ?? observedTokenCount(usage.imageTokens);
  if (explicit != null) return explicit;
  if (format === 'gemini') {
    const details = [
      ...(Array.isArray(usage.promptTokensDetails) ? usage.promptTokensDetails : []),
      ...(Array.isArray(usage.toolUsePromptTokensDetails) ? usage.toolUsePromptTokensDetails : []),
    ];
    let total = null;
    for (const detail of details) {
      if (!/^image$/i.test(detail?.modality ?? '')) continue;
      const count = observedTokenCount(detail.tokenCount);
      if (count == null) return null;
      total = (total ?? 0) + count;
      if (total > MAX_USAGE_TOKEN_COUNT) return null;
    }
    return total;
  }
  if (format === 'anthropic') return null;
  return observedTokenCount(usage.prompt_tokens_details?.image_tokens)
    ?? observedTokenCount(usage.input_tokens_details?.image_tokens);
}

module.exports = { usageImageTokens };
