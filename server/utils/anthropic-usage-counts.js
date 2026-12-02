'use strict';

const { observedTokenCount } = require('./usage-token-count');

const ANTHROPIC_USAGE_COUNT_KEYS = new Set([
  'input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens',
]);

function mergeAnthropicUsageCounts(target, update, parse = observedTokenCount) {
  if (!update || typeof update !== 'object' || Array.isArray(update)) return false;
  let observed = false;
  for (const key of ANTHROPIC_USAGE_COUNT_KEYS) {
    if (update[key] == null) continue;
    const count = parse(update[key], key);
    if (count == null) continue;
    target[key] = count;
    observed = true;
  }
  return observed;
}

function anthropicInputTokens(counts) {
  const { input_tokens, cache_read_input_tokens, cache_creation_input_tokens } = counts;
  if (input_tokens == null && cache_read_input_tokens == null && cache_creation_input_tokens == null) return undefined;
  return (input_tokens ?? 0) + (cache_read_input_tokens ?? 0) + (cache_creation_input_tokens ?? 0);
}

module.exports = { ANTHROPIC_USAGE_COUNT_KEYS, mergeAnthropicUsageCounts, anthropicInputTokens };
