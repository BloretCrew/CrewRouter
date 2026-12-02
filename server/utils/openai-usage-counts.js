'use strict';

const { observedTokenCount } = require('./usage-token-count');

const OPENAI_USAGE_COUNT_KEYS = new Set([
  'prompt_tokens', 'input_tokens', 'completion_tokens', 'output_tokens', 'total_tokens',
  'cached_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'cache_write_tokens',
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

function mergeOpenAIUsageCounts(target, update) {
  const inputChanged = mergeCount(target, update, 'prompt_tokens', 'input_tokens');
  const outputChanged = mergeCount(target, update, 'completion_tokens', 'output_tokens');
  const total = observedTokenCount(update.total_tokens);
  if (total != null) target.total_tokens = total;
  else if (inputChanged || outputChanged) delete target.total_tokens;

  const read = observedTokenCount(update.cached_tokens) ?? observedTokenCount(update.cache_read_input_tokens)
    ?? observedTokenCount(update.prompt_tokens_details?.cached_tokens) ?? observedTokenCount(update.input_tokens_details?.cached_tokens);
  const write = observedTokenCount(update.cache_creation_input_tokens) ?? observedTokenCount(update.prompt_tokens_details?.cache_creation_tokens)
    ?? observedTokenCount(update.input_tokens_details?.cache_write_tokens) ?? observedTokenCount(update.cache_write_tokens);
  if (read != null) target.cached_tokens = read;
  if (write != null) target.cache_creation_input_tokens = write;
}

module.exports = { OPENAI_USAGE_COUNT_KEYS, mergeOpenAIUsageCounts };
