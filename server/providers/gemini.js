'use strict';

const BaseProviderAdapter = require('./base');
const { normalizeUsageTokens } = require('../utils/token-normalize');

/** Google Gemini generateContent provider adapter. */
class GeminiAdapter extends BaseProviderAdapter {
  getApiFormat() {
    return 'gemini';
  }

  buildRequestBody(params) {
    // The canonical protocol codec performs the actual OpenAI/Anthropic ->
    // Gemini conversion. This legacy adapter surface passes params through.
    return params && typeof params === 'object' ? params : {};
  }

  parseUsage(response) {
    const usage = response?.usageMetadata || {};
    const normalized = normalizeUsageTokens(usage, 'gemini');
    return {
      promptTokens: normalized.promptTokens,
      completionTokens: normalized.completionTokens,
      totalTokens: usage.totalTokenCount != null ? Number(usage.totalTokenCount) : normalized.totalTokens,
      cachedTokens: normalized.cachedTokens,
      reasoningTokens: Number(usage.thoughtsTokenCount || 0)
    };
  }

  parseStreamUsage(chunk) {
    return chunk?.usageMetadata ? this.parseUsage(chunk) : null;
  }

  extractStreamContent(chunk) {
    const parts = chunk?.candidates?.[0]?.content?.parts || [];
    let content = '';
    let reasoning = null;
    for (const part of parts) {
      if (part.thought && part.text) reasoning = (reasoning || '') + part.text;
      else if (part.text) content += part.text;
    }
    return {
      content,
      reasoning,
      finish: chunk?.candidates?.[0]?.finishReason || null
    };
  }
}

module.exports = GeminiAdapter;
