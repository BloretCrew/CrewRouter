'use strict';

const { mergeGeminiUsageCounts, geminiOutputTokens, geminiTotalTokens } = require('../protocol/gemini-usage');
const { MAX_USAGE_TOKEN_COUNT } = require('./usage-token-count');
const { mergeOpenAIUsageCounts, openAICacheRead, openAICacheWrite } = require('./openai-usage-counts');
const { mergeAnthropicUsageCounts, anthropicInputTokens } = require('./anthropic-usage-counts');
const { usageImageTokens } = require('./usage-image-tokens');

function usageMetadata(usage) {
  if (!usage || typeof usage !== 'object') return { usage_quality: 'unknown' };
  const input = usage.prompt_tokens ?? usage.input_tokens;
  const output = usage.completion_tokens ?? usage.output_tokens;
  if (input == null && output == null) return { usage_quality: 'unknown' };
  const format = usage.image_tokens != null || usage.imageTokens != null
    || usage.cache_read_input_tokens != null || usage.cache_creation_input_tokens != null
    ? 'anthropic' : 'openai';
  return {
    input_tokens: input ?? null,
    output_tokens: output ?? null,
    cache_read_tokens: openAICacheRead(usage) ?? null,
    cache_creation_tokens: openAICacheWrite(usage) ?? null,
    total_tokens: usage.total_tokens ?? (Number(input || 0) + Number(output || 0)),
    image_tokens: usageImageTokens(usage, format),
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
  const input = (promptTokenCount ?? 0) + (toolUsePromptTokenCount ?? 0);
  const output = geminiOutputTokens(candidatesTokenCount, thoughtsTokenCount);
  const total = geminiTotalTokens(counts, output);
  if (input > MAX_USAGE_TOKEN_COUNT || output > MAX_USAGE_TOKEN_COUNT || total > MAX_USAGE_TOKEN_COUNT) return null;
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cachedContentTokenCount,
    total_tokens: total,
  };
}

function anthropicQuotaUsage(counts) {
  const { output_tokens, cache_read_input_tokens, cache_creation_input_tokens } = counts;
  const input = anthropicInputTokens(counts);
  if (input > MAX_USAGE_TOKEN_COUNT || (input ?? 0) + (output_tokens ?? 0) > MAX_USAGE_TOKEN_COUNT) return null;
  return { input_tokens: input, output_tokens, cache_read_input_tokens, cache_creation_input_tokens,
    image_tokens: counts.image_tokens ?? counts.imageTokens };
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
    let imageTokens;
    if (usage && anthropicCounts) {
      const reportedImageTokens = usageImageTokens(directUsage, 'anthropic')
        ?? usageImageTokens(responseUsage, 'anthropic') ?? usageImageTokens(messageUsage, 'anthropic');
      if (reportedImageTokens != null) anthropicCounts.image_tokens = reportedImageTokens;
      mergeAnthropicUsageCounts(anthropicCounts, messageUsage);
      mergeAnthropicUsageCounts(anthropicCounts, responseUsage);
      mergeAnthropicUsageCounts(anthropicCounts, directUsage);
      imageTokens = reportedImageTokens;
      usage = anthropicQuotaUsage(anthropicCounts);
    } else if (usage) {
      openAIQuotaCounts ??= {};
      if (directUsage && responseUsage) mergeOpenAIUsageCounts(openAIQuotaCounts, directUsage);
      mergeOpenAIUsageCounts(openAIQuotaCounts, responseUsage || usage);
      imageTokens = usageImageTokens(responseUsage || usage, 'openai') ?? usageImageTokens(directUsage, 'openai');
      usage = openAIQuotaUsage(openAIQuotaCounts);
    } else if (!usage && value?.usageMetadata && typeof value.usageMetadata === 'object') {
      geminiCounts ??= {};
      imageTokens = usageImageTokens(value.usageMetadata, 'gemini');
      if (mergeGeminiUsageCounts(geminiCounts, value.usageMetadata)) usage = geminiQuotaUsage(geminiCounts);
    }
    if (imageTokens != null) destination.image_tokens = imageTokens;
    const metadata = usage && usageMetadata(usage);
    if (metadata?.usage_quality !== 'actual') return;
    for (const [key, value] of Object.entries(metadata)) {
      if (value != null) destination[key] = value;
    }
  };
}

module.exports = { createQuotaUsageObserver, usageMetadata };
