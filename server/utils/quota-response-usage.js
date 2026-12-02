'use strict';

const { mergeGeminiUsageCounts } = require('../protocol/gemini-usage');
const { MAX_USAGE_TOKEN_COUNT } = require('./usage-token-count');
const { mergeOpenAIUsageCounts } = require('./openai-usage-counts');
const { mergeAnthropicUsageCounts, anthropicInputTokens } = require('./anthropic-usage-counts');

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

function openAIQuotaUsage(counts) {
  const input = counts.prompt_tokens ?? counts.input_tokens ?? 0;
  const output = counts.completion_tokens ?? counts.output_tokens ?? 0;
  return counts.total_tokens == null && input + output > MAX_USAGE_TOKEN_COUNT ? null : counts;
}

function geminiQuotaUsage(counts) {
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

function anthropicQuotaUsage(counts) {
  const { output_tokens, cache_read_input_tokens, cache_creation_input_tokens } = counts;
  const input = anthropicInputTokens(counts);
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
    const messageUsage = value?.message?.usage;
    let usage = directUsage || responseUsage || messageUsage;
    if (usage && anthropicCounts) {
      mergeAnthropicUsageCounts(anthropicCounts, messageUsage);
      mergeAnthropicUsageCounts(anthropicCounts, responseUsage);
      mergeAnthropicUsageCounts(anthropicCounts, directUsage);
      usage = anthropicQuotaUsage(anthropicCounts);
    } else if (usage) {
      openAIQuotaCounts ??= {};
      if (directUsage && responseUsage) mergeOpenAIUsageCounts(openAIQuotaCounts, directUsage);
      mergeOpenAIUsageCounts(openAIQuotaCounts, responseUsage || usage);
      usage = openAIQuotaUsage(openAIQuotaCounts);
    } else if (!usage && value?.usageMetadata && typeof value.usageMetadata === 'object') {
      geminiCounts ??= {};
      if (mergeGeminiUsageCounts(geminiCounts, value.usageMetadata)) usage = geminiQuotaUsage(geminiCounts);
    }
    const metadata = usage && usageMetadata(usage);
    if (metadata?.usage_quality !== 'actual') return;
    for (const [key, value] of Object.entries(metadata)) {
      if (value != null) destination[key] = value;
    }
  };
}

module.exports = { createQuotaUsageObserver, usageMetadata };
