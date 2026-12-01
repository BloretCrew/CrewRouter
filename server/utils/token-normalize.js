const ANTHROPIC_USAGE_FIELDS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
const OPENAI_USAGE_FIELDS = ['prompt_tokens', 'completion_tokens', 'input_tokens', 'output_tokens', 'total_tokens', 'cached_tokens', 'cache_creation_input_tokens', 'cache_write_tokens'];
const OPENAI_USAGE_DETAILS = ['prompt_tokens_details', 'completion_tokens_details', 'input_tokens_details', 'output_tokens_details'];
const OPENAI_DETAIL_FIELDS = ['cached_tokens', 'cache_creation_tokens', 'cache_write_tokens', 'reasoning_tokens', 'image_tokens', 'audio_tokens', 'accepted_prediction_tokens', 'rejected_prediction_tokens'];

function mergeOpenAIUsageSnapshot(target, update) {
  if (!update) return;
  const previousPrompt = target.prompt_tokens ?? target.input_tokens;
  const previousCompletion = target.completion_tokens ?? target.output_tokens;
  if (update.prompt_tokens == null && update.input_tokens != null) delete target.prompt_tokens;
  if (update.completion_tokens == null && update.output_tokens != null) delete target.completion_tokens;
  for (const field of OPENAI_USAGE_FIELDS) {
    if (update[field] != null) target[field] = update[field];
  }
  if (update.total_tokens == null && ((target.prompt_tokens ?? target.input_tokens) !== previousPrompt
    || (target.completion_tokens ?? target.output_tokens) !== previousCompletion)) delete target.total_tokens;
  const imageTokens = update.image_tokens ?? update.imageTokens;
  if (imageTokens != null) target.image_tokens = imageTokens;
  for (const detail of OPENAI_USAGE_DETAILS) {
    if (!update[detail] || typeof update[detail] !== 'object') continue;
    const counts = target[detail] ||= {};
    for (const field of OPENAI_DETAIL_FIELDS) {
      if (update[detail][field] != null) counts[field] = update[detail][field];
    }
  }
}

function mergeAnthropicUsageSnapshot(target, update) {
  if (!update) return;
  for (const field of ANTHROPIC_USAGE_FIELDS) {
    if (update[field] != null) target[field] = update[field];
  }
  const imageTokens = update.image_tokens ?? update.imageTokens;
  if (imageTokens != null) target.image_tokens = imageTokens;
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

function optionalTokenCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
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
      imageTokens: 0
    };
  }

  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  let cacheCreationTokens = 0;
  let imageTokens = 0;

  if (providerFormat === 'anthropic') {
    // Anthropic: input_tokens 只是未缓存的部分
    // 总输入 = cache_read_input_tokens + cache_creation_input_tokens + input_tokens
    const cacheRead = normalizeTokenCount(usage.cache_read_input_tokens, 'cache_read_input_tokens');
    const cacheCreation = normalizeTokenCount(usage.cache_creation_input_tokens, 'cache_creation_input_tokens');
    const uncachedInput = normalizeTokenCount(usage.input_tokens, 'input_tokens');

    promptTokens = normalizeTokenCount(cacheRead + cacheCreation + uncachedInput, 'promptTokens');
    completionTokens = normalizeTokenCount(usage.output_tokens, 'output_tokens');
    cachedTokens = cacheRead;
    cacheCreationTokens = cacheCreation;
  } else if (providerFormat === 'gemini') {
    // Gemini: usageMetadata uses camelCase; some adapters expose snake_case.
    promptTokens = normalizeTokenCount(
      usage.promptTokenCount ?? usage.prompt_tokens ?? usage.input_tokens, 'prompt_tokens'
    );
    const candidates = usage.candidatesTokenCount ?? usage.completion_tokens;
    const thoughts = usage.thoughtsTokenCount ?? 0;
    completionTokens = normalizeTokenCount(
      candidates == null ? (usage.output_tokens ?? 0) : normalizeTokenCount(candidates, 'candidatesTokenCount') + normalizeTokenCount(thoughts, 'thoughtsTokenCount'),
      'completion_tokens'
    );
    cachedTokens = normalizeTokenCount(
      usage.cachedContentTokenCount ?? usage.cached_content_token_count ?? usage.cached_tokens, 'cached_tokens'
    );
    const details = Array.isArray(usage.promptTokensDetails) ? usage.promptTokensDetails : [];
    imageTokens = details
      .filter(detail => /image/i.test(String(detail?.modality || '')))
      .reduce((sum, detail) => sum + optionalTokenCount(detail?.tokenCount), 0);
    imageTokens = optionalTokenCount(usage.image_tokens ?? usage.imageTokens) || imageTokens;
  } else {
    // OpenAI: usage.prompt_tokens_details.cached_tokens
    promptTokens = normalizeTokenCount(usage.prompt_tokens ?? usage.input_tokens, 'prompt_tokens');
    completionTokens = normalizeTokenCount(usage.completion_tokens ?? usage.output_tokens, 'completion_tokens');
    cachedTokens = normalizeTokenCount(usage.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens, 'cached_tokens');
    imageTokens = optionalTokenCount(
      usage.image_tokens
      ?? usage.imageTokens
      ?? usage.prompt_tokens_details?.image_tokens
      ?? usage.input_tokens_details?.image_tokens
    );
  }

  // Anthropic 通常不单列图片 token；部分代理会用 image_tokens 暴露。
  if (providerFormat === 'anthropic') {
    imageTokens = optionalTokenCount(usage.image_tokens ?? usage.imageTokens);
  }

  const totalTokens = normalizeTokenCount(promptTokens + completionTokens, 'totalTokens');

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cachedTokens,
    cacheCreationTokens,
    imageTokens
  };
}

module.exports = { normalizeUsageTokens, mergeAnthropicUsageSnapshot, mergeOpenAIUsageSnapshot, mergeResponsesUsageEvent };
