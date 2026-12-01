'use strict';

const wireShapes = require('../wire-shapes');
const { mediaPlaceholder } = require('../helpers');
const { formatDone } = require('../sse');
const { nowSeconds, genId, snapshotUsage, wireUsageFromIr, createToolStateIndex } = require('./shared');

function createOpenAIWriter(options = {}) {
  const id = options.id || genId('chatcmpl');
  const created = options.created || nowSeconds();
  const model = options.model || 'unknown';
  const write = options.write;
  let usage;
  let finishReason;
  let emittedRole = false;
  const tools = createToolStateIndex();
  const toolStates = tools.states;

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
    const index = tools.resolve(block);
    let state = toolStates.get(index);
    if (!state) {
      state = { index, id: undefined, name: '', argumentsText: '', started: false, complete: false };
      toolStates.set(index, state);
    }
    tools.assignId(state, block.id);
    if (block.name && !state.name) state.name = block.name;
    if (block.type === 'tool_call') {
      if (block.streamDelta) state.argumentsText += block.argumentsText || '';
      else state.argumentsText = block.argumentsText || JSON.stringify(block.input || {});
      state.complete = !block.streamDelta;
    } else {
      state.argumentsText += block.argumentsText || '';
    }
    return state;
  }

  async function emitTool(state) {
    if (!state.started) {
      if (!state.id && !state.name && !state.complete) return;
      state.started = true;
      await emit(chunk({
        tool_calls: [{
          index: state.index,
          ...(state.id ? { id: state.id } : {}),
          type: 'function',
          function: { name: state.name || '', arguments: '' }
        }]
      }));
    }
    if (state.argumentsText) {
      await emit(chunk({
        tool_calls: [{ index: state.index, function: { arguments: state.argumentsText } }]
      }));
      state.argumentsText = '';
    }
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
          await emitTool(state);
        } else if (block.type === 'media' || block.type === 'image') {
          // Chat Completions has no standard model-output media part; emit a
          // text placeholder instead of silently dropping the content.
          await emit(chunk({ content: mediaPlaceholder(block) }));
        }
      }
    },
    async end(finalEvent = {}) {
      if (!emittedRole) {
        emittedRole = true;
        await emit(chunk({ role: 'assistant' }));
      }
      for (const state of toolStates.values()) {
        if (!state.started || state.argumentsText) await emitTool(state);
      }
      const hasTools = toolStates.size > 0;
      const finalFinish = finalEvent.finishReason || finishReason || 'stop';
      const finalUsage = finalEvent.usage || usage;
      const mapped = wireShapes.chatFinishReason(undefined, finalFinish, hasTools);
      await emit({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: mapped }],
        ...(finalUsage ? { usage: wireShapes.chatUsage(wireUsageFromIr(finalUsage)) } : {})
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
