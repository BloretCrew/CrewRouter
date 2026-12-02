'use strict';

const wireShapes = require('../wire-shapes');
const { mediaPlaceholder } = require('../helpers');
const { formatDone } = require('../sse');
const { nowSeconds, genId, snapshotUsage, createToolStateIndex } = require('./shared');

function createOpenAIWriter(options = {}) {
  const id = options.id || genId('chatcmpl');
  const created = options.created || nowSeconds();
  const model = options.model || 'unknown';
  const write = options.write;
  let usage;
  let finishReason;
  let emittedRole = false;
  let nextOutputToolIndex = 0;
  const tools = createToolStateIndex();

  function chunk(delta, finish = null, extra = {}) {
    return {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...extra
    };
  }

  async function emit(payload) {
    await write(`data: ${JSON.stringify(payload)}\n\n`);
  }

  function toolState(block) {
    const state = tools.getOrCreate(block, () => ({ argumentsText: '', sentLength: 0 }));
    if (state.closed) return state;
    if (block.type === 'tool_call') {
      tools.assignId(state, block.id);
      state.name ||= block.name;
      state.input ||= block.input;
      if (!block.streamDelta) {
        applySnapshot(state, block.argumentsText || JSON.stringify(block.input || {}));
        state.complete = true;
        return state;
      }
    }
    state.argumentsText += block.argumentsText || '';
    return state;
  }

  async function emitTool(state) {
    if (state.outputIndex == null) {
      if (!state.id && !state.name && !state.complete) return;
      state.outputIndex = nextOutputToolIndex++;
      await emit(chunk({
        tool_calls: [{
          index: state.outputIndex,
          ...(state.id ? { id: state.id } : {}),
          type: 'function',
          function: { name: state.name || '', arguments: '' }
        }]
      }));
    }
    const delta = state.argumentsText.slice(state.sentLength);
    if (delta) {
      await emit(chunk({
        tool_calls: [{ index: state.outputIndex, function: { arguments: delta } }]
      }));
      state.sentLength = state.argumentsText.length;
    }
  }

  function applySnapshot(state, snapshot) {
    if (snapshot.startsWith(state.argumentsText.slice(0, state.sentLength))) state.argumentsText = snapshot;
  }

  async function finishTool(state, snapshot) {
    if (state.closed) return;
    if (typeof snapshot === 'string') applySnapshot(state, snapshot);
    else if (!state.argumentsText && state.input) state.argumentsText = JSON.stringify(state.input);
    await emitTool(state);
    state.closed = true;
  }

  return {
    async push(event) {
      if (!event) return;
      if (event.usage) usage = snapshotUsage(event.usage);
      if (event.finishReason) finishReason = event.finishReason;
      for (const block of event.delta?.blocks || []) {
        if (!emittedRole) {
          emittedRole = true;
          await emit(chunk({ role: 'assistant' }));
        }
        if (block.type === 'text') {
          await emit(chunk({ content: block.text || '' }));
        } else if (block.type === 'thinking') {
          if (block.thinking) await emit(chunk({ reasoning_content: block.thinking }));
        } else if (block.type === 'tool_call' || block.type === 'tool_call_delta') {
          const state = toolState(block);
          const snapshot = block.type === 'tool_call' ? tools.takeEarlyCompletion(state) : undefined;
          if (snapshot !== undefined) await finishTool(state, snapshot);
          else await emitTool(state);
        } else if (block.type === 'media' || block.type === 'image') {
          // Chat Completions has no standard model-output media part; emit a
          // text placeholder instead of silently dropping the content.
          await emit(chunk({ content: mediaPlaceholder(block) }));
        }
      }
      for (const completion of event.completedTools || []) {
        const { argumentsText } = completion;
        const state = tools.complete(completion);
        if (state) await finishTool(state, argumentsText);
      }
    },
    async end(finalEvent = {}) {
      if (!emittedRole) {
        emittedRole = true;
        await emit(chunk({ role: 'assistant' }));
      }
      for (const state of tools.states) await finishTool(state);
      const hasTools = nextOutputToolIndex > 0;
      const finalFinish = finalEvent.finishReason || finishReason || 'stop';
      const finalUsage = finalEvent.usage || usage;
      const mapped = wireShapes.chatFinishReason(undefined, finalFinish, hasTools);
      await emit({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: mapped }],
        ...(finalUsage ? { usage: wireShapes.chatUsage({
          prompt_tokens: finalUsage.inputTokens ?? 0,
          completion_tokens: finalUsage.outputTokens ?? 0,
          total_tokens: finalUsage.totalTokens,
          prompt_tokens_details: { cached_tokens: finalUsage.cachedInputTokens },
          completion_tokens_details: { reasoning_tokens: finalUsage.reasoningTokens }
        }) } : {})
      });
      await write(formatDone());
    },
    async error(error) {
      await emit({ error: { message: error?.message || String(error), type: 'server_error' } });
      await write(formatDone());
    },
    getUsage() {
      return usage;
    }
  };
}

module.exports = { createOpenAIWriter };
