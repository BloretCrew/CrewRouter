'use strict';

function positiveTokenCount(value) {
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

function usageImageTokens(usage, format) {
  if (!usage) return 0;
  const explicit = usage.image_tokens ?? usage.imageTokens;
  if (format === 'gemini') {
    const details = Array.isArray(usage.promptTokensDetails) ? usage.promptTokensDetails : [];
    return positiveTokenCount(explicit) || details.reduce((sum, detail) => (
      /image/i.test(String(detail?.modality || '')) ? sum + positiveTokenCount(detail?.tokenCount) : sum
    ), 0);
  }
  if (format === 'anthropic') return positiveTokenCount(explicit);
  return positiveTokenCount(explicit ?? usage.prompt_tokens_details?.image_tokens ?? usage.input_tokens_details?.image_tokens);
}

module.exports = { usageImageTokens };
