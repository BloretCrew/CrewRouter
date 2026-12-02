'use strict';

const { observedTokenCount } = require('../utils/usage-token-count');
const { omitKnown } = require('./helpers');

const GEMINI_USAGE_KEYS = new Set([
  'promptTokenCount', 'candidatesTokenCount', 'thoughtsTokenCount',
  'cachedContentTokenCount', 'toolUsePromptTokenCount', 'totalTokenCount',
]);

function mergeGeminiUsageCounts(counts, usage) {
  let updated = false;
  let componentsChanged = false;
  for (const key of GEMINI_USAGE_KEYS) {
    if (key === 'totalTokenCount') continue;
    const count = observedTokenCount(usage[key]);
    if (count == null) continue;
    updated = true;
    if (key !== 'cachedContentTokenCount' && counts[key] !== count) componentsChanged = true;
    counts[key] = count;
  }
  const total = observedTokenCount(usage.totalTokenCount);
  if (total != null) counts.totalTokenCount = total;
  else if (componentsChanged) delete counts.totalTokenCount;
  return updated || total != null;
}

function mergeGeminiUsageSnapshot(snapshot, usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return undefined;
  const updated = mergeGeminiUsageCounts(snapshot, usage);
  const extras = omitKnown(usage, GEMINI_USAGE_KEYS);
  Object.assign(snapshot, extras);
  return updated || Object.keys(extras).length ? snapshot : undefined;
}

function geminiOutputTokens(candidates, thoughts) {
  return candidates == null && thoughts == null ? undefined : (candidates ?? 0) + (thoughts ?? 0);
}

function geminiTotalTokens(counts, output) {
  return counts.totalTokenCount ?? ((counts.promptTokenCount ?? 0) + (output ?? 0) + (counts.toolUsePromptTokenCount ?? 0));
}

module.exports = { GEMINI_USAGE_KEYS, mergeGeminiUsageCounts, mergeGeminiUsageSnapshot, geminiOutputTokens, geminiTotalTokens };
