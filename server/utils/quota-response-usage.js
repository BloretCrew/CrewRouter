'use strict';

const GEMINI_USAGE_KEYS = ['promptTokenCount', 'candidatesTokenCount', 'thoughtsTokenCount', 'cachedContentTokenCount', 'toolUsePromptTokenCount', 'totalTokenCount'];
const ANTHROPIC_USAGE_KEYS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
const MAX_USAGE_TOKEN_COUNT = 2147483647;

function observedTokenCount(value) {
  const count = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return Number.isSafeInteger(count) && count >= 0 && count <= MAX_USAGE_TOKEN_COUNT ? count : null;
}

function usageMetadata(usage) {
  if (!usage || typeof usage !== 'object') return { usage_quality: 'unknown' };
  const input = usage.prompt_tokens ?? usage.input_tokens;
  const output = usage.completion_tokens ?? usage.output_tokens;
  if (input == null && output == null) return { usage_quality: 'unknown' };
  return {
    input_tokens: input ?? null,
    output_tokens: output ?? null,
    cache_read_tokens: usage.cached_tokens ?? usage.cache_read_input_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens ?? null,
    cache_creation_tokens: usage.cache_creation_input_tokens ?? usage.prompt_tokens_details?.cache_creation_tokens ?? usage.input_tokens_details?.cache_write_tokens ?? usage.cache_write_tokens ?? null,
    total_tokens: usage.total_tokens ?? (Number(input || 0) + Number(output || 0)),
    usage_quality: 'actual',
  };
}

function mergeOpenAIQuotaUsage(counts, usage) {
  const input = observedTokenCount(usage.prompt_tokens ?? usage.input_tokens);
  const output = observedTokenCount(usage.completion_tokens ?? usage.output_tokens);
  const total = observedTokenCount(usage.total_tokens);
  const cacheRead = observedTokenCount(usage.cached_tokens ?? usage.cache_read_input_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens);
  const cacheWrite = observedTokenCount(usage.cache_creation_input_tokens ?? usage.prompt_tokens_details?.cache_creation_tokens ?? usage.input_tokens_details?.cache_write_tokens ?? usage.cache_write_tokens);
  const changed = (input != null && input !== counts.input_tokens) || (output != null && output !== counts.output_tokens);
  if (input != null) counts.input_tokens = input;
  if (output != null) counts.output_tokens = output;
  if (total != null || changed) counts.total_tokens = total;
  if (cacheRead != null) counts.cached_tokens = cacheRead;
  if (cacheWrite != null) counts.cache_creation_input_tokens = cacheWrite;
  return counts.total_tokens == null && (counts.input_tokens ?? 0) + (counts.output_tokens ?? 0) > MAX_USAGE_TOKEN_COUNT ? null : counts;
}

function mergeGeminiUsage(counts, usage) {
  let updated = false;
  let componentsChanged = false;
  let explicitTotal;
  for (const key of GEMINI_USAGE_KEYS) {
    const count = observedTokenCount(usage[key]);
    if (count == null) continue;
    updated = true;
    if (key === 'totalTokenCount') {
      explicitTotal = count;
    } else {
      if (key !== 'cachedContentTokenCount' && counts[key] !== count) componentsChanged = true;
      counts[key] = count;
    }
  }
  if (!updated) return null;
  if (explicitTotal != null || componentsChanged) counts.totalTokenCount = explicitTotal;
  const { promptTokenCount, candidatesTokenCount, thoughtsTokenCount, cachedContentTokenCount, toolUsePromptTokenCount } = counts;
  const output = candidatesTokenCount == null && thoughtsTokenCount == null ? undefined : (candidatesTokenCount ?? 0) + (thoughtsTokenCount ?? 0);
  const total = counts.totalTokenCount ?? ((promptTokenCount ?? 0) + (output ?? 0) + (toolUsePromptTokenCount ?? 0));
  if (output > MAX_USAGE_TOKEN_COUNT || total > MAX_USAGE_TOKEN_COUNT) return null;
  return {
    input_tokens: promptTokenCount,
    output_tokens: output,
    cache_read_input_tokens: cachedContentTokenCount,
    total_tokens: total,
  };
}

function mergeAnthropicUsage(counts, usage) {
  for (const key of ANTHROPIC_USAGE_KEYS) {
    const count = observedTokenCount(usage[key]);
    if (count != null) counts[key] = count;
  }
  const { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens } = counts;
  const input = input_tokens == null && cache_read_input_tokens == null && cache_creation_input_tokens == null
    ? undefined : (input_tokens ?? 0) + (cache_read_input_tokens ?? 0) + (cache_creation_input_tokens ?? 0);
  if (input > MAX_USAGE_TOKEN_COUNT || (input ?? 0) + (output_tokens ?? 0) > MAX_USAGE_TOKEN_COUNT) return null;
  return { input_tokens: input, output_tokens, cache_read_input_tokens, cache_creation_input_tokens };
}

function createQuotaUsageObserver(format, destination) {
  const anthropicCounts = format === 'anthropic' ? {} : null;
  let geminiCounts;
  let openAIQuotaCounts;
  return value => {
    const directUsage = value?.usage;
    const responseUsage = value?.response?.usage;
    let usage = directUsage || responseUsage || value?.message?.usage;
    if (usage && anthropicCounts) {
      usage = mergeAnthropicUsage(anthropicCounts, usage);
    } else if (usage) {
      openAIQuotaCounts ??= {};
      if (directUsage && responseUsage) mergeOpenAIQuotaUsage(openAIQuotaCounts, directUsage);
      usage = mergeOpenAIQuotaUsage(openAIQuotaCounts, responseUsage || usage);
    } else if (!usage && value?.usageMetadata && typeof value.usageMetadata === 'object') {
      geminiCounts ??= {};
      usage = mergeGeminiUsage(geminiCounts, value.usageMetadata);
    }
    const metadata = usage && usageMetadata(usage);
    if (metadata?.usage_quality !== 'actual') return;
    for (const [key, value] of Object.entries(metadata)) {
      if (value != null) destination[key] = value;
    }
  };
}

module.exports = { createQuotaUsageObserver, usageMetadata };
