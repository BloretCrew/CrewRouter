'use strict';

const { mergeGeminiUsageSnapshot } = require('../protocol/gemini-usage');
const { omitKnown } = require('../protocol/helpers');
const { mergeAnthropicUsageSnapshot, mergeOpenAIUsageSnapshot } = require('../utils/token-normalize');
const { OPENAI_USAGE_COUNT_KEYS } = require('../utils/openai-usage-counts');
const { ANTHROPIC_USAGE_COUNT_KEYS } = require('../utils/anthropic-usage-counts');

function isUsage(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function mergeCompatibleUsage(snapshot, usage) {
  mergeOpenAIUsageSnapshot(snapshot, usage, { strict: false });
}

function mergeCompatibleAnthropicUsage(snapshot, usage) {
  mergeAnthropicUsageSnapshot(snapshot, usage, { strict: false });
}

function mergeUsageUpdate(merge, snapshot, ...updates) {
  let observed = false;
  for (const update of updates) {
    if (!isUsage(update)) continue;
    merge(snapshot, update);
    observed = true;
  }
  return observed;
}

function createBridgeStreamUsage(format) {
  const snapshot = {};
  return frame => {
    if (!frame) return frame;
    switch (format) {
      case 'gemini':
        return frame.usageMetadata === undefined ? frame
          : { ...frame, usageMetadata: mergeGeminiUsageSnapshot(snapshot, frame.usageMetadata) };
      case 'anthropic':
        return mergeUsageUpdate(mergeCompatibleAnthropicUsage, snapshot, frame.message?.usage, frame.usage)
          ? { ...frame, usage: { ...omitKnown(frame.message?.usage, ANTHROPIC_USAGE_COUNT_KEYS), ...omitKnown(frame.usage, ANTHROPIC_USAGE_COUNT_KEYS), ...snapshot } } : frame;
      case 'openai':
        if (!isUsage(frame.usage)) return frame;
        mergeCompatibleUsage(snapshot, frame.usage);
        return { ...frame, usage: { ...omitKnown(frame.usage, OPENAI_USAGE_COUNT_KEYS), ...snapshot } };
      case 'responses':
        if (!mergeUsageUpdate(mergeCompatibleUsage, snapshot, frame.usage, frame.response?.usage)) return frame;
        return { ...frame, response: { ...frame.response, usage: { ...omitKnown(frame.response?.usage, OPENAI_USAGE_COUNT_KEYS), ...structuredClone(snapshot) } } };
      default:
        return frame;
    }
  };
}

module.exports = { createBridgeStreamUsage };
