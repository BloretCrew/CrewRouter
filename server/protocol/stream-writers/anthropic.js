'use strict';

const wireShapes = require('../wire-shapes');
const { formatSSE } = require('../sse');
const { genId, snapshotUsage, wireUsageFromIr, createToolStateIndex } = require('./shared');

function createAnthropicWriter(options = {}) {
  const id = options.id || genId('msg');
  const model = options.model || 'unknown';
  const write = options.write;
  let usage;
  let finishReason;
  let blockIndex = -1;
  let current = null;
  const tools = createToolStateIndex();
  const pendingBlocks = [];

  async function emit(type, payload) {
    const data = { type, ...payload };
    await write(formatSSE({ event: type, data }));
  }

  async function closeBlock() {
    if (!current) return;
    await emit('content_block_stop', { index: current.index });
    current = null;
  }

  async function openBlock(type, contentBlock, kind) {
    await closeBlock();
    blockIndex += 1;
    current = { index: blockIndex, kind };
    await emit('content_block_start', { index: blockIndex, content_block: contentBlock });
  }

  async function ensureTextBlock() {
    if (current?.kind === 'text') return;
    await openBlock('text', { type: 'text', text: '' }, 'text');
  }

  async function ensureThinkingBlock() {
    if (current?.kind === 'thinking') return;
    await openBlock('thinking', { type: 'thinking', thinking: '' }, 'thinking');
  }

  function toolState(block) {
    const state = tools.getOrCreate(block);
    if (state.ready && !state.opened) return state;
    tools.assignId(state, block.id);
    if (block.name && !state.name) state.name = block.name;
    if (block.type === 'tool_call') {
      if (block.streamDelta) {
        state.argumentsText += block.argumentsText || '';
        if (block.input && Object.keys(block.input).length) state.input = block.input;
      } else state.argumentsText = block.argumentsText || JSON.stringify(block.input || {});
    } else {
      state.argumentsText += block.argumentsText || '';
    }
    return state;
  }

  async function openTool(state) {
    if (state.opened) return;
    if (!state.id && !state.name) return;
    state.opened = true;
    if (!state.id) tools.assignId(state, genId('toolu'));
    state.name = state.name || 'tool';
    await openBlock('tool_use', { type: 'tool_use', id: state.id, name: state.name, input: {} }, 'tool');
    const argumentsText = state.argumentsText || (state.input && JSON.stringify(state.input));
    if (argumentsText) {
      await emit('content_block_delta', {
        index: current.index,
        delta: { type: 'input_json_delta', partial_json: argumentsText }
      });
      state.argumentsText = '';
    }
  }

  async function emitBlock(block) {
    if (block.type === 'text') {
      await ensureTextBlock();
      await emit('content_block_delta', { index: current.index, delta: { type: 'text_delta', text: block.text || '' } });
    } else if (block.type === 'thinking') {
      if (block.signature && !block.thinking) {
        if (current?.kind === 'thinking') {
          await emit('content_block_delta', { index: current.index, delta: { type: 'signature_delta', signature: block.signature } });
        }
        return;
      }
      await ensureThinkingBlock();
      if (block.thinking) {
        await emit('content_block_delta', { index: current.index, delta: { type: 'thinking_delta', thinking: block.thinking } });
      }
      if (block.signature) {
        await emit('content_block_delta', { index: current.index, delta: { type: 'signature_delta', signature: block.signature } });
      }
    } else if (block.type === 'media' || block.type === 'image') {
      const source = block.type === 'image'
        ? block.source
        : (block.fileUri
          ? { type: 'url', url: block.fileUri }
          : { type: 'base64', media_type: block.mimeType || 'image/png', data: block.data || '' });
      if (block.type === 'image' || block.mediaType === 'image') {
        await openBlock('image', { type: 'image', source }, 'image');
        await closeBlock();
      }
    }
  }

  async function flushPending(force = false) {
    let emitted = 0;
    for (const entry of pendingBlocks) {
      if (entry.tool) {
        if (!force && !entry.tool.ready) break;
        await openTool(entry.tool);
        await closeBlock();
      } else await emitBlock(entry.block);
      emitted++;
    }
    if (emitted) pendingBlocks.splice(0, emitted);
  }

  return {
    async push(event) {
      if (!event) return;
      if (event.usage) usage = snapshotUsage(event.usage);
      if (event.finishReason) finishReason = event.finishReason;
      for (const block of event.delta?.blocks || []) {
        if (block.type === 'tool_call' || block.type === 'tool_call_delta') {
          const state = toolState(block);
          const snapshot = block.type === 'tool_call' ? tools.takeEarlyCompletion(state) : undefined;
          if (state.opened) {
            if (state.argumentsText) throw new Error('Tool arguments arrived after the Anthropic block was closed');
          } else if (!state.queued) {
            if (pendingBlocks.length || snapshot !== undefined || block.streamDelta || block.type === 'tool_call_delta' || (!state.id && !state.name)) {
              state.queued = true;
              state.ready = block.type === 'tool_call' && !block.streamDelta && Boolean(state.id || state.name);
              pendingBlocks.push({ tool: state });
            } else await openTool(state);
          }
          if (snapshot !== undefined && !state.opened) {
            state.argumentsText = snapshot;
            state.ready = true;
            await flushPending();
          }
        } else if (pendingBlocks.length) {
          pendingBlocks.push({ block });
        } else {
          await emitBlock(block);
        }
      }
      for (const completion of event.completedTools || []) {
        const { argumentsText } = completion;
        const state = tools.complete(completion);
        if (!state || state.opened || state.ready) continue;
        if (typeof argumentsText === 'string') state.argumentsText = argumentsText;
        state.ready = true;
      }
      if (event.completedTools?.length) await flushPending();
    },
    async end(finalEvent = {}) {
      await flushPending(true);
      await closeBlock();
      const finalUsage = finalEvent.usage || usage;
      const mapped = wireShapes.anthropicStopReason(finalEvent.finishReason || finishReason || (tools.states.size ? 'tool_calls' : 'stop'));
      await emit('message_delta', {
        delta: { stop_reason: mapped, stop_sequence: finalEvent.stopSequence ?? null },
        ...(finalUsage ? { usage: wireShapes.anthropicUsage(wireUsageFromIr(finalUsage)) } : {})
      });
      await emit('message_stop', {});
    },
    async start() {
      await emit('message_start', {
        message: {
          id,
          type: 'message',
          role: 'assistant',
          content: [],
          model,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 }
        }
      });
    },
    async error(error) {
      await emit('error', { error: { type: 'api_error', message: error?.message || String(error) } });
    },
    getUsage() {
      return usage;
    }
  };
}

module.exports = { createAnthropicWriter };
