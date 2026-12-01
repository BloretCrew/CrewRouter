'use strict';

const wireShapes = require('./wire-shapes');
const geminiCodec = require('./gemini');
const responsesCodec = require('./responses');
const interactionsCodec = require('./interactions');
const { mediaPlaceholder, safeParseJson } = require('./helpers');
const { formatSSE, formatDone } = require('./sse');

/**
 * Stateful stream writers: canonical IR stream events -> client wire format.
 *
 * A writer never parses upstream bytes; `server/gateway/bridge-proxy.js`
 * decodes every upstream event to IR first. Writers therefore only need to
 * handle the IR vocabulary (text / thinking / tool_call / tool_call_delta /
 * media / finish / usage) and their own protocol envelopes.
 */

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function genId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function textOf(blocks) {
  return (blocks || []).filter(block => block.type === 'text').map(block => block.text || '').join('');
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

function chunkText(event) {
  return (event.delta?.blocks || []).map(block => block.type === 'text' ? block.text || '' : '').join('');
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

function createAnthropicWriter(options = {}) {
  const id = options.id || genId('msg');
  const model = options.model || 'unknown';
  const write = options.write;
  let usage;
  let finishReason;
  let blockIndex = -1;
  let current = null;
  const tools = createToolStateIndex();
  const toolStates = tools.states;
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
    const index = tools.resolve(block);
    let state = toolStates.get(index);
    if (!state) {
      state = { index, id: undefined, name: '', argumentsText: '', opened: false, queued: false };
      toolStates.set(index, state);
    }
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
    async completeTool(completion) {
      if (!completion) return;
      const state = toolStates.get(completion.index);
      if (!state || state.opened || state.ready) return;
      if (typeof completion.argumentsText === 'string') state.argumentsText = completion.argumentsText;
      state.ready = true;
      await flushPending();
    },
    async push(event) {
      if (!event) return;
      if (event.usage) usage = snapshotUsage(event.usage);
      if (event.finishReason) finishReason = event.finishReason;
      for (const block of event.delta?.blocks || []) {
        if (block.type === 'tool_call' || block.type === 'tool_call_delta') {
          const state = toolState(block);
          if (state.opened) {
            if (state.argumentsText) throw new Error('Tool arguments arrived after the Anthropic block was closed');
          } else if (state.queued) {
            continue;
          } else if (pendingBlocks.length || block.streamDelta || block.type === 'tool_call_delta' || (!state.id && !state.name)) {
            state.queued = true;
            state.ready = block.type === 'tool_call' && !block.streamDelta && Boolean(state.id || state.name);
            pendingBlocks.push({ tool: state });
          } else {
            await openTool(state);
          }
        } else if (pendingBlocks.length) {
          pendingBlocks.push({ block });
        } else {
          await emitBlock(block);
        }
      }
    },
    async end(finalEvent = {}) {
      await flushPending(true);
      await closeBlock();
      const finalUsage = finalEvent.usage || usage;
      const mapped = wireShapes.anthropicStopReason(finalEvent.finishReason || finishReason || (toolStates.size ? 'tool_calls' : 'stop'));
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
    if (block.type === 'tool_call') tools.assignId(state, block.id);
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

  async function finishTool(state, argumentsText = (state.argumentsText || '{}')) {
    if (state.done) return;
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
    },
    async completeTool(completion) {
      const state = tools.states.get(completion.index);
      if (state) await finishTool(state, typeof completion.argumentsText === 'string' ? completion.argumentsText : undefined);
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

function createGeminiWriter(options = {}) {
  const write = options.write;
  const alt = options.alt === 'sse' ? 'sse' : 'json';
  const model = options.model;
  const id = options.id || genId('resp');
  let usage;
  let finishReason;
  let firstJson = true;
  const tools = createToolStateIndex();
  const pending = [];

  async function emitChunk(chunk) {
    if (alt === 'sse') {
      await write(`data: ${JSON.stringify(chunk)}\n\n`);
      return;
    }
    const prefix = firstJson ? '[' : ',';
    firstJson = false;
    await write(prefix + JSON.stringify(chunk));
  }

  function accumulateTool(block) {
    const index = tools.resolve(block);
    let state = tools.states.get(index);
    if (!state) {
      state = { index, argumentsText: '', ready: false };
      tools.states.set(index, state);
      pending.push({ tool: state });
    }
    if (state.ready) return;
    if (block.type === 'tool_call') {
      tools.assignId(state, block.id);
      state.name ||= block.name;
      state.input ||= block.input;
      state.signature ||= block.signature;
      state.passthrough ||= block.passthrough;
    }
    state.argumentsText += block.argumentsText || '';
  }

  function convert(event) {
    return geminiCodec.encodeStreamEvent({
      ...event,
      id,
      model,
      index: 0
    });
  }

  async function flushPending(force = false) {
    const blocks = [];
    let consumed = 0;
    for (const entry of pending) {
      const state = entry.tool;
      if (state) {
        if (!force && !state.ready) break;
        const { id, name, argumentsText, signature, passthrough } = state;
        if (id || name) {
          blocks.push({ type: 'tool_call', id, name, signature, passthrough, input: safeParseJson(argumentsText || undefined, state.input || {}) });
        }
      } else blocks.push(entry.block);
      consumed++;
    }
    if (consumed) pending.splice(0, consumed);
    if (blocks.length) await emitChunk(convert({ delta: { role: 'assistant', blocks } }));
  }

  return {
    async start() {},
    async push(event) {
      if (!event) return;
      if (event.usage) usage = snapshotUsage(event.usage);
      if (event.finishReason) finishReason = event.finishReason;
      for (const block of event.delta?.blocks || []) {
        if (block.type === 'tool_call_delta' || (block.type === 'tool_call' && block.streamDelta)) accumulateTool(block);
        else pending.push({ block });
      }
      await flushPending();
    },
    async completeTool(completion) {
      const state = tools.states.get(completion.index);
      if (!state || state.ready) return;
      if (typeof completion.argumentsText === 'string') state.argumentsText = completion.argumentsText;
      state.ready = true;
      await flushPending();
    },
    async end(finalEvent = {}) {
      await flushPending(true);
      const finalUsage = finalEvent.usage || usage;
      const finalFinish = finalEvent.finishReason || finishReason || 'stop';
      const chunk = convert({ finishReason: finalFinish, usage: finalUsage });
      await emitChunk(chunk);
      if (alt === 'json') await write(']');
    },
    async error(error) {
      const payload = { error: { code: 502, message: error?.message || String(error), status: 'UNAVAILABLE' } };
      if (alt === 'sse') await write(`data: ${JSON.stringify(payload)}\n\n`);
      else await write(JSON.stringify(payload));
    },
    getUsage() {
      return usage;
    }
  };
}

function createInteractionsWriter(options = {}) {
  const write = options.write;
  const id = options.id || genId('v1');
  const model = options.model;
  const created = new Date().toISOString();
  let current = null;
  const steps = [];
  const tools = createToolStateIndex();
  let usage;
  let finishReason;
  let toolCalls = 0;

  async function emit(eventType, payload = {}) {
    const data = { ...payload, event_type: eventType };
    await write(formatSSE({ event: eventType, data }));
  }

  function interactionBase(status) {
    return {
      id,
      object: 'interaction',
      status,
      model,
      created,
      updated: new Date().toISOString(),
      ...(usage ? { usage: interactionsCodec.encodeUsage(usage) } : {})
    };
  }

  async function startStep(type) {
    if (current && current.type === type) return current;
    await stopStep();
    current = { index: steps.length, type, content: [] };
    steps.push(null);
    await emit('step.start', { index: current.index, step: { type } });
    return current;
  }

  async function stopStep() {
    if (!current) return;
    const finished = current;
    current = null;
    if (finished.type === 'thought') {
      const text = finished.text || '';
      steps[finished.index] = { type: 'thought', ...(finished.signature ? { signature: finished.signature } : {}), ...(text ? { summary: [{ type: 'text', text }] } : {}) };
    } else {
      steps[finished.index] = { type: 'model_output', content: finished.content };
    }
    await emit('step.stop', { index: finished.index });
  }

  async function startTool(state) {
    if (state.stepIndex != null) return;
    await stopStep();
    state.stepIndex = steps.length;
    state.id ||= genId('call');
    steps.push(null);
    toolCalls++;
    await emit('step.start', {
      index: state.stepIndex,
      step: { type: 'function_call', id: state.id, name: state.name, arguments: {} }
    });
  }

  async function finishTool(state, snapshot) {
    if (state.done || (!state.id && !state.name)) return;
    await startTool(state);
    const argumentsText = typeof snapshot === 'string' ? snapshot : (state.argumentsText || JSON.stringify(state.input || {}));
    let args = {};
    try { args = JSON.parse(argumentsText || '{}'); } catch { args = {}; }
    const index = state.stepIndex;
    state.done = true;
    steps[index] = { type: 'function_call', id: state.id, name: state.name, arguments: args };
    await emit('step.delta', { index, delta: { type: 'arguments_delta', arguments: argumentsText } });
    await emit('step.stop', { index });
  }

  async function pushTool(block) {
    const index = tools.resolve(block);
    let state = tools.states.get(index);
    if (!state) {
      state = { index, argumentsText: '' };
      tools.states.set(index, state);
    }
    if (state.done) return;
    if (block.type === 'tool_call') {
      tools.assignId(state, block.id);
      state.name ||= block.name;
      if (block.input && Object.keys(block.input).length) state.input = block.input;
      if (!block.streamDelta) {
        await finishTool(state, block.argumentsText || JSON.stringify(block.input || {}));
        return;
      }
    }
    state.argumentsText += block.argumentsText || '';
    if (state.id || state.name) await startTool(state);
  }

  return {
    async start() {
      await emit('interaction.created', {
        interaction: { id, status: 'in_progress', object: 'interaction', model }
      });
      await emit('interaction.status_update', { interaction_id: id, status: 'in_progress' });
    },
    async push(event) {
      if (!event) return;
      if (event.usage) usage = snapshotUsage(event.usage);
      if (event.finishReason) finishReason = event.finishReason;
      for (const block of event.delta?.blocks || []) {
        if (block.type === 'text' || block.type === 'media' || block.type === 'image') {
          const step = await startStep('model_output');
          const content = interactionsCodec.blockToContent(block);
          if (content) {
            step.content.push(content);
            if (content.type === 'text') {
              await emit('step.delta', { index: step.index, delta: { type: 'text', text: content.text } });
            } else {
              await emit('step.delta', { index: step.index, delta: content });
            }
          }
        } else if (block.type === 'thinking') {
          const step = await startStep('thought');
          if (block.thinking) {
            step.text = (step.text || '') + block.thinking;
            await emit('step.delta', {
              index: step.index,
              delta: { type: 'thought_summary', content: { type: 'text', text: block.thinking } }
            });
          }
          if (block.signature) {
            step.signature = block.signature;
            await emit('step.delta', { index: step.index, delta: { type: 'thought_signature', signature: block.signature } });
          }
        } else if (block.type === 'tool_call' || block.type === 'tool_call_delta') {
          await pushTool(block);
        }
      }
    },
    async completeTool(completion) {
      const state = tools.states.get(completion.index);
      if (state) await finishTool(state, completion.argumentsText);
    },
    async end(finalEvent = {}) {
      await stopStep();
      for (const state of tools.states.values()) await finishTool(state);
      const finalFinish = finalEvent.finishReason || finishReason || 'stop';
      if (finalEvent.usage) usage = finalEvent.usage;
      let status = 'completed';
      if (toolCalls > 0) status = 'requires_action';
      else if (finalFinish === 'length' || finalFinish === 'max_tokens' || finalFinish === 'content_filter') status = 'incomplete';
      else if (finalFinish === 'error') status = 'failed';
      await emit('interaction.completed', { interaction: interactionBase(status) });
      await write(formatSSE({ event: 'done', data: '[DONE]' }));
    },
    async error(error) {
      await emit('error', { error: { code: 'server_error', message: error?.message || String(error) } });
      await write(formatSSE({ event: 'done', data: '[DONE]' }));
    },
    getUsage() {
      return usage;
    },
    getSteps() {
      return steps.filter(Boolean);
    }
  };
}

function createStreamWriter(dialect, options = {}) {
  switch (dialect) {
    case 'openai':
      return createOpenAIWriter(options);
    case 'anthropic':
      return createAnthropicWriter(options);
    case 'responses':
      return createResponsesWriter(options);
    case 'gemini':
      return createGeminiWriter(options);
    case 'interactions':
      return createInteractionsWriter(options);
    default:
      throw new Error(`Unsupported stream writer dialect: ${dialect}`);
  }
}

module.exports = {
  createStreamWriter,
  createOpenAIWriter,
  createAnthropicWriter,
  createResponsesWriter,
  createGeminiWriter,
  createInteractionsWriter
};
