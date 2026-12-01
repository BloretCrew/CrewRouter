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
  const states = new Set();
  const byIndex = new Map();
  const byId = new Map();
  const byItemId = new Map();
  const earlyCompletions = new Map();
  const provisional = new Map();
  let nextProvisionalIndex = 0;
  return {
    states,
    complete({ index, itemId, argumentsText }) {
      const indexed = byIndex.get(index) ?? provisional.get(index);
      const state = itemId ? byItemId.get(itemId) ?? (indexed?.itemId ? undefined : indexed) : indexed;
      if (itemId && typeof argumentsText === 'string' && !state?.id && !state?.name) {
        if (!earlyCompletions.has(itemId)) earlyCompletions.set(itemId, argumentsText);
        return undefined;
      }
      return state;
    },
    takeEarlyCompletion(state) {
      if (!state.id && !state.name) return undefined;
      const snapshot = earlyCompletions.get(state.itemId);
      if (snapshot !== undefined) earlyCompletions.delete(state.itemId);
      return snapshot;
    },
    getOrCreate(block, create = () => ({ argumentsText: '' })) {
      const { index, id, itemId } = block;
      const matchingId = id && byId.get(id);
      const indexed = byIndex.get(index);
      let state = itemId ? byItemId.get(itemId) : undefined;
      if (!state && (!itemId || !indexed?.itemId)) state = indexed;
      if (!state && matchingId && (index == null || matchingId.index == null)) state = matchingId;
      if (!state && index != null && !id && !itemId && !block.name) state = provisional.get(index);
      if (!state) {
        state = create();
        states.add(state);
        if (index == null) {
          while (byIndex.has(nextProvisionalIndex)) nextProvisionalIndex++;
          state.provisionalIndex = nextProvisionalIndex++;
          provisional.set(state.provisionalIndex, state);
        }
      }
      if (index != null && state.index == null && !byIndex.has(index)) {
        provisional.delete(state.provisionalIndex);
        state.index = index;
        byIndex.set(index, state);
      }
      if (itemId && !state.itemId) {
        state.itemId = itemId;
        byItemId.set(itemId, state);
      }
      return state;
    },
    assignId(state, id) {
      if (!id || state.id) return;
      state.id = id;
      if (!byId.has(id)) byId.set(id, state);
    },
  };
}

module.exports = { nowSeconds, genId, snapshotUsage, wireUsageFromIr, createToolStateIndex };
