const { usageImageTokens } = require('./usage-image-tokens');
const { observedTokenCount } = require('./usage-token-count');
const { mergeOpenAIUsageCounts, openAICacheRead, openAICacheWrite } = require('./openai-usage-counts');
const { mergeAnthropicUsageCounts, anthropicInputTokens } = require('./anthropic-usage-counts');
const { geminiOutputTokens } = require('../protocol/gemini-usage');

const OPENAI_USAGE_DETAILS = ['prompt_tokens_details', 'completion_tokens_details', 'input_tokens_details', 'output_tokens_details'];
const OPENAI_DETAIL_FIELDS = ['cached_tokens', 'cache_creation_tokens', 'cache_write_tokens', 'reasoning_tokens', 'image_tokens', 'audio_tokens', 'accepted_prediction_tokens', 'rejected_prediction_tokens'];
const OPENAI_CACHE_DETAILS = [['prompt_tokens_details', 'cache_creation_tokens'], ['input_tokens_details', 'cache_write_tokens'], ['input_tokens_details', 'cache_creation_tokens']];
const OPENAI_REASONING_DETAILS = ['completion_tokens_details', 'output_tokens_details'];

function updateUsageDetail(target, detail, field, count) {
  const previous = target[detail];
  if (previous?.[field] !== count) target[detail] = { ...previous, [field]: count };
}

function mergeOpenAIUsageSnapshot(target, update, { strict = true } = {}) {
  if (!update) return;
  if (strict) validateOpenAIBillingCounts(update);
  mergeOpenAIUsageCounts(target, update);
  const imageTokens = usageImageTokens(update, 'openai');
  if (imageTokens != null) target.image_tokens = imageTokens;
  for (const detail of OPENAI_USAGE_DETAILS) {
    if (!update[detail] || typeof update[detail] !== 'object') continue;
    let counts;
    for (const field of OPENAI_DETAIL_FIELDS) {
      const count = observedTokenCount(update[detail][field]);
      if (count == null || target[detail]?.[field] === count) continue;
      counts ??= { ...target[detail] };
      counts[field] = count;
    }
    if (counts) target[detail] = counts;
  }
  for (const [detail, writeKey] of OPENAI_CACHE_DETAILS) {
    const counts = target[detail];
    if (!counts) continue;
    if (counts.cached_tokens != null) updateUsageDetail(target, detail, 'cached_tokens', target.cached_tokens);
    if (counts[writeKey] != null) updateUsageDetail(target, detail, writeKey, target.cache_creation_input_tokens);
  }
  const reasoning = observedTokenCount(update.completion_tokens_details?.reasoning_tokens)
    ?? observedTokenCount(update.output_tokens_details?.reasoning_tokens);
  if (reasoning != null) {
    for (const detail of OPENAI_REASONING_DETAILS) {
      if (target[detail]?.reasoning_tokens != null) updateUsageDetail(target, detail, 'reasoning_tokens', reasoning);
    }
  }
}

function mergeAnthropicUsageSnapshot(target, update, { strict = true } = {}) {
  if (!update) return;
  mergeAnthropicUsageCounts(target, update, strict ? normalizeTokenCount : undefined);
  const imageTokens = usageImageTokens(update, 'anthropic');
  if (imageTokens != null) target.image_tokens = imageTokens;
}

function mergeOpenAIUsageFrame(target, frame) {
  if (!target || !frame || typeof frame !== 'object') return;
  if (frame.usage && typeof frame.usage === 'object') mergeOpenAIUsageSnapshot(target, frame.usage);
  for (const choice of Array.isArray(frame.choices) ? frame.choices : []) {
    if (choice?.usage && typeof choice.usage === 'object') mergeOpenAIUsageSnapshot(target, choice.usage);
  }
  if (frame.timings && typeof frame.timings === 'object') mergeOpenAIUsageSnapshot(target, { timings: frame.timings });
}

function mergeResponsesUsageEvent(target, event) {
  mergeOpenAIUsageSnapshot(target, event.usage);
  mergeOpenAIUsageSnapshot(target, event.response?.usage);
}

function normalizeTokenCount(value, field) {
  if (value == null) return 0;
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value.trim()))) {
    throw new TypeError(`Invalid token count: ${field}`);
  }
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 0 || count > 2147483647) {
    throw new RangeError(`Invalid token count: ${field}`);
  }
  return count;
}

function validateOpenAIBillingCounts(usage) {
  normalizeTokenCount(usage.prompt_tokens ?? usage.input_tokens, 'prompt_tokens');
  normalizeTokenCount(usage.completion_tokens ?? usage.output_tokens, 'completion_tokens');
  normalizeTokenCount(openAICacheRead(usage), 'cached_tokens');
  normalizeTokenCount(openAICacheWrite(usage), 'cache_creation_input_tokens');
}

/**
 * Normalize token usage from different provider response formats.
 * Supports: OpenAI standard, Claude, Gemini.
 *
 * @param {object} usage - Raw usage object from upstream response
 * @param {string} providerFormat - 'openai' | 'anthropic' | 'gemini'
 * @returns {object} Normalized token breakdown
 */
function normalizeUsageTokens(usage, providerFormat = 'openai') {
  if (!usage) {
    return {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      imageTokens: null
    };
  }

  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  let cacheCreationTokens = 0;
  let reasoningTokens = 0;

  if (providerFormat === 'anthropic') {
    // Anthropic: input_tokens 只是未缓存的部分
    // 总输入 = cache_read_input_tokens + cache_creation_input_tokens + input_tokens
    const counts = {};
    mergeAnthropicUsageCounts(counts, usage, normalizeTokenCount);
    promptTokens = normalizeTokenCount(anthropicInputTokens(counts), 'promptTokens');
    completionTokens = counts.output_tokens ?? 0;
    reasoningTokens = observedTokenCount(usage.reasoning_tokens)
      ?? observedTokenCount(usage.completion_tokens_details?.reasoning_tokens)
      ?? observedTokenCount(usage.output_tokens_details?.reasoning_tokens) ?? 0;
    cachedTokens = counts.cache_read_input_tokens ?? 0;
    cacheCreationTokens = counts.cache_creation_input_tokens ?? 0;
  } else if (providerFormat === 'gemini') {
    // Gemini: usageMetadata uses camelCase; some adapters expose snake_case.
    // Tool-use prompt tokens are separate in the wire shape but belong to the
    // canonical prompt count, matching new-api and magpie billing.
    const basePrompt = normalizeTokenCount(
      usage.promptTokenCount ?? usage.prompt_tokens ?? usage.input_tokens, 'prompt_tokens'
    );
    const toolUsePrompt = normalizeTokenCount(
      usage.toolUsePromptTokenCount ?? usage.tool_use_prompt_token_count ?? 0, 'toolUsePromptTokenCount'
    );
    promptTokens = normalizeTokenCount(basePrompt + toolUsePrompt, 'promptTokens');
    const candidates = usage.candidatesTokenCount ?? usage.completion_tokens;
    const thoughts = usage.thoughtsTokenCount;
    const output = candidates == null && usage.output_tokens != null
      ? usage.output_tokens
      : geminiOutputTokens(
        candidates == null ? undefined : normalizeTokenCount(candidates, 'candidatesTokenCount'),
        thoughts == null ? undefined : normalizeTokenCount(thoughts, 'thoughtsTokenCount')
      );
    completionTokens = normalizeTokenCount(
      output,
      'completion_tokens'
    );
    reasoningTokens = observedTokenCount(usage.thoughtsTokenCount) ?? 0;
    cachedTokens = normalizeTokenCount(
      usage.cachedContentTokenCount ?? usage.cached_content_token_count ?? usage.cached_tokens, 'cached_tokens'
    );
  } else {
    // OpenAI: usage.prompt_tokens_details.cached_tokens
    promptTokens = normalizeTokenCount(usage.prompt_tokens ?? usage.input_tokens, 'prompt_tokens');
    completionTokens = normalizeTokenCount(usage.completion_tokens ?? usage.output_tokens, 'completion_tokens');
    cachedTokens = normalizeTokenCount(openAICacheRead(usage), 'cached_tokens');
    cacheCreationTokens = normalizeTokenCount(openAICacheWrite(usage), 'cache_creation_input_tokens');
    reasoningTokens = observedTokenCount(usage.completion_tokens_details?.reasoning_tokens)
      ?? observedTokenCount(usage.output_tokens_details?.reasoning_tokens) ?? 0;
  }

  const totalTokens = normalizeTokenCount(promptTokens + completionTokens, 'totalTokens');

  const result = {
    promptTokens,
    completionTokens,
    totalTokens,
    cachedTokens,
    cacheCreationTokens,
    imageTokens: usageImageTokens(usage, providerFormat)
  };
  Object.defineProperty(result, 'reasoningTokens', { value: reasoningTokensOf(usage, providerFormat), enumerable: false });
  return result;
}

function reasoningTokensOf(usage, providerFormat = 'openai') {
  if (!usage || typeof usage !== 'object') return 0;
  return observedTokenCount(usage.reasoning_tokens)
    ?? observedTokenCount(usage.completion_tokens_details?.reasoning_tokens)
    ?? observedTokenCount(usage.output_tokens_details?.reasoning_tokens)
    ?? observedTokenCount(usage.thoughtsTokenCount)
    ?? observedTokenCount(usage.thoughts_token_count)
    ?? 0;
}

module.exports = { normalizeUsageTokens, reasoningTokensOf, mergeAnthropicUsageSnapshot, mergeOpenAIUsageSnapshot, mergeOpenAIUsageFrame, mergeResponsesUsageEvent };
