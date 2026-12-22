'use strict';

const { observedTokenCount } = require('./usage-token-count');

const OPENAI_USAGE_COUNT_KEYS = new Set([
  'prompt_tokens', 'input_tokens', 'completion_tokens', 'output_tokens', 'total_tokens',
  'cached_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'cache_write_tokens',
  'prompt_cache_hit_tokens', 'num_cached_tokens',
  'prompt_tokens_details', 'completion_tokens_details', 'input_tokens_details', 'output_tokens_details',
]);

function mergeCount(target, update, primary, alternate) {
  const previous = target[primary] ?? target[alternate];
  const primaryCount = observedTokenCount(update[primary]);
  const count = primaryCount ?? observedTokenCount(update[alternate]);
  if (count == null) return false;
  if (primaryCount == null) {
    delete target[primary];
    target[alternate] = count;
  } else {
    target[primary] = count;
    delete target[alternate];
  }
  return previous !== count;
}

function choiceUsageCacheRead(usage) {
  for (const choice of Array.isArray(usage?.choices) ? usage.choices : []) {
    if (choice?.usage?.cached_tokens != null) return choice.usage.cached_tokens;
  }
  return undefined;
}

function openAICacheRead(usage, parse = value => value) {
  return parse(usage?.cached_tokens) ?? parse(usage?.cache_read_input_tokens)
    ?? parse(usage?.prompt_cache_hit_tokens) ?? parse(usage?.num_cached_tokens)
    ?? parse(usage?.prompt_tokens_details?.cached_tokens) ?? parse(usage?.input_tokens_details?.cached_tokens)
    ?? parse(choiceUsageCacheRead(usage)) ?? parse(usage?.timings?.cache_n) ?? parse(usage?.timings?.cached_tokens);
}

function openAICacheWrite(usage, parse = value => value) {
  return parse(usage?.cache_creation_input_tokens) ?? parse(usage?.cache_write_tokens)
    ?? parse(usage?.prompt_tokens_details?.cache_creation_tokens)
    ?? parse(usage?.input_tokens_details?.cache_write_tokens)
    ?? parse(usage?.input_tokens_details?.cache_creation_tokens);
}

function mergeOpenAIUsageCounts(target, update) {
  const inputChanged = mergeCount(target, update, 'prompt_tokens', 'input_tokens');
  const outputChanged = mergeCount(target, update, 'completion_tokens', 'output_tokens');
  const total = observedTokenCount(update.total_tokens);
  if (total != null) target.total_tokens = total;
  else if (inputChanged || outputChanged) delete target.total_tokens;

  const read = openAICacheRead(update, observedTokenCount);
  const write = openAICacheWrite(update, observedTokenCount);
  if (read != null) target.cached_tokens = read;
  if (write != null) target.cache_creation_input_tokens = write;
}

module.exports = { OPENAI_USAGE_COUNT_KEYS, mergeOpenAIUsageCounts, openAICacheRead, openAICacheWrite };
