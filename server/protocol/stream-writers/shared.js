'use strict';

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function genId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function snapshotUsage(usage) {
  return usage && typeof usage === 'object' ? { ...usage } : undefined;
}

function wireUsageFromIr(usage) {
  if (!usage) return undefined;
  const cached = Number(usage.cachedInputTokens || 0);
  const created = Number(usage.cacheCreationInputTokens || 0);
  const input = Number(usage.inputTokens || 0);
  const output = Number(usage.outputTokens || 0);
  return {
    input_tokens: Math.max(0, input - cached - created),
    output_tokens: output,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: created,
    cached_tokens: cached,
    total_tokens: usage.totalTokens !== undefined ? Number(usage.totalTokens) : input + output,
    output_tokens_details: { reasoning_tokens: Number(usage.reasoningTokens || 0) }
  };
}

function createToolStateIndex() {
  const states = new Map();
  const byId = new Map();
  let nextIndex = 0;
  return {
    states,
    resolve(block) {
      if (block.index != null) return block.index;
      if (block.id && byId.has(block.id)) return byId.get(block.id);
      while (states.has(nextIndex)) nextIndex++;
      return nextIndex++;
    },
    assignId(state, id) {
      if (!id || state.id) return;
      state.id = id;
      if (!byId.has(id)) byId.set(id, state.index);
    },
  };
}

module.exports = { nowSeconds, genId, snapshotUsage, wireUsageFromIr, createToolStateIndex };
