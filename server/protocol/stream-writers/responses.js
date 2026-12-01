'use strict';

const wireShapes = require('../wire-shapes');
const responsesCodec = require('../responses');
const { mediaPlaceholder } = require('../helpers');
const { formatSSE } = require('../sse');
const { nowSeconds, genId, snapshotUsage, wireUsageFromIr, createToolStateIndex } = require('./shared');

function createResponsesWriter(options = {}) {
  const id = options.id || genId('resp');
  const createdAt = options.created || nowSeconds();
  const model = options.model || 'unknown';
  const write = options.write;
  let sequence = 0;
  let usage;
  let finishReason;
  const output = [];
  let currentItem = null;
  const tools = createToolStateIndex();

  async function emit(type, payload = {}) {
    const data = { type, sequence_number: sequence++, ...payload };
    await write(formatSSE({ event: type, data }));
  }

  function baseResponse(status, output = []) {
    return {
      id,
      object: 'response',
      created_at: createdAt,
      status,
      model,
      output,
      ...(usage ? { usage: wireShapes.responsesUsage(wireUsageFromIr(usage), {
        promptTokens: usage.inputTokens,
        completionTokens: usage.outputTokens,
        totalTokens: usage.totalTokens,
        cachedTokens: usage.cachedInputTokens,
        cacheCreationTokens: usage.cacheCreationInputTokens,
        reasoningTokens: usage.reasoningTokens
      }) } : {})
    };
  }

  async function closeCurrent() {
    if (!currentItem) return;
    if (currentItem.kind === 'text') {
      currentItem.item.content = [{ type: 'output_text', text: currentItem.text }];
      currentItem.item.status = 'completed';
      await emit('response.output_text.done', { item_id: currentItem.id, output_index: currentItem.outputIndex, content_index: 0, text: currentItem.text });
      await emit('response.content_part.done', { item_id: currentItem.id, output_index: currentItem.outputIndex, content_index: 0, part: { type: 'output_text', text: currentItem.text } });
    } else if (currentItem.kind === 'reasoning') {
      currentItem.item.summary = [{ type: 'summary_text', text: currentItem.text }];
      await emit('response.reasoning_summary_text.done', { item_id: currentItem.id, output_index: currentItem.outputIndex, summary_index: 0, text: currentItem.text });
    }
    await emit('response.output_item.done', {
      output_index: currentItem.outputIndex,
      item: currentItem.item
    });
    currentItem = null;
  }

  async function ensureTextItem() {
    if (currentItem?.kind === 'text') return;
    await closeCurrent();
    const outputIndex = output.length;
    const item = { type: 'message', id: `${id}_msg_${outputIndex}`, role: 'assistant', status: 'in_progress', content: [] };
    output.push(item);
    currentItem = { kind: 'text', id: item.id, outputIndex, text: '', item };
    await emit('response.output_item.added', { output_index: outputIndex, item });
    await emit('response.content_part.added', { item_id: item.id, output_index: outputIndex, content_index: 0, part: { type: 'output_text', text: '' } });
  }

  async function ensureReasoningItem() {
    if (currentItem?.kind === 'reasoning') return;
    await closeCurrent();
    const outputIndex = output.length;
    const item = { type: 'reasoning', id: `${id}_rs_${outputIndex}`, summary: [] };
    output.push(item);
    currentItem = { kind: 'reasoning', id: item.id, outputIndex, text: '', item };
    await emit('response.output_item.added', { output_index: outputIndex, item });
  }

  function updateTool(block) {
    const index = tools.resolve(block);
    let state = tools.states.get(index);
    if (!state) {
      state = { index, id: undefined, itemId: undefined, name: '', argumentsText: '', emittedLength: 0, done: false };
      tools.states.set(index, state);
    }
    if (state.done) return state;
    if (block.type === 'tool_call') {
      tools.assignId(state, block.id);
      if (block.input && Object.keys(block.input).length) state.input = block.input;
    }
    state.itemId ||= block.itemId || (block.type === 'tool_call_delta' ? block.id : undefined);
    if (block.name && !state.name) state.name = block.name;
    if (block.type === 'tool_call' && !block.streamDelta) {
      state.argumentsText = block.argumentsText || JSON.stringify(block.input || {});
    } else {
      state.argumentsText += block.argumentsText || '';
    }
    return state;
  }

  async function emitTool(state) {
    if (!state.item) {
      await closeCurrent();
      state.outputIndex = output.length;
      const callId = state.id || state.itemId || genId('call');
      state.item = { type: 'function_call', id: state.itemId || callId, call_id: callId, name: state.name, arguments: '' };
      output.push(state.item);
      await emit('response.output_item.added', {
        output_index: state.outputIndex,
        item: state.item
      });
    }
    const delta = state.argumentsText.slice(state.emittedLength);
    if (delta) {
      state.emittedLength = state.argumentsText.length;
      await emit('response.function_call_arguments.delta', { item_id: state.item.id, output_index: state.outputIndex, delta });
    }
  }

  async function finishTool(state, snapshot) {
    if (state.done) return;
    const argumentsText = typeof snapshot === 'string' ? snapshot : (state.argumentsText || JSON.stringify(state.input || {}));
    if (!state.emittedLength || argumentsText.startsWith(state.argumentsText)) state.argumentsText = argumentsText;
    await emitTool(state);
    state.done = true;
    state.item.arguments = argumentsText;
    state.item.name = state.name;
    state.item.status = 'completed';
    await emit('response.function_call_arguments.done', { item_id: state.item.id, output_index: state.outputIndex, arguments: argumentsText });
    await emit('response.output_item.done', { output_index: state.outputIndex, item: state.item });
  }

  return {
    async start() {
      await emit('response.created', { response: baseResponse('in_progress') });
      await emit('response.in_progress', { response: baseResponse('in_progress') });
    },
    async push(event) {
      if (!event) return;
      if (event.usage) usage = snapshotUsage(event.usage);
      if (event.finishReason) finishReason = event.finishReason;
      for (const block of event.delta?.blocks || []) {
        if (block.type === 'text' || block.type === 'image' || block.type === 'media') {
          const text = block.type === 'text' ? block.text || '' : mediaPlaceholder(block);
          await ensureTextItem();
          currentItem.text += text;
          await emit('response.output_text.delta', { item_id: currentItem.id, output_index: currentItem.outputIndex, content_index: 0, delta: text });
        } else if (block.type === 'thinking') {
          if (!block.thinking) continue;
          await ensureReasoningItem();
          currentItem.text += block.thinking;
          await emit('response.reasoning_summary_text.delta', { item_id: currentItem.id, output_index: currentItem.outputIndex, summary_index: 0, delta: block.thinking });
        } else if (block.type === 'tool_call' || block.type === 'tool_call_delta') {
          const state = updateTool(block);
          if (!state.done && (state.item || state.id || state.name || (block.type === 'tool_call' && !block.streamDelta))) {
            await emitTool(state);
          }
        }
      }
      for (const { index, argumentsText } of event.completedTools || []) {
        const state = tools.states.get(index);
        if (state) await finishTool(state, argumentsText);
      }
    },
    async end(finalEvent = {}) {
      await closeCurrent();
      for (const state of tools.states.values()) await finishTool(state);
      const response = responsesCodec.encodeResponse({
        id,
        model,
        finishReason: finalEvent.finishReason || finishReason || 'stop',
        usage: finalEvent.usage || usage,
      });
      response.created_at = createdAt;
      response.output = output;
      const text = output.flatMap(item => item.type === 'message' ? item.content.map(part => part.text) : []).join('');
      if (text) response.output_text = text;
      if (response.status === 'completed') await emit('response.completed', { response });
      else if (response.status === 'incomplete') await emit('response.incomplete', { response });
      else await emit('response.failed', { response });
    },
    async error(error) {
      await emit('response.failed', {
        response: { ...baseResponse('failed'), error: { message: error?.message || String(error), type: 'server_error' } }
      });
    },
    getUsage() {
      return usage;
    }
  };
}

module.exports = { createResponsesWriter };
