'use strict';

const geminiCodec = require('../gemini');
const { safeParseJson } = require('../helpers');
const { genId, snapshotUsage, createToolStateIndex } = require('./shared');

function createGeminiWriter(options = {}) {
  const write = options.write;
  const alt = options.alt === 'sse' ? 'sse' : 'json';
  const model = options.model;
  const id = options.id || genId('resp');
  let usage;
  let finishReason;
  let jsonArrayOpen = false;
  const tools = createToolStateIndex();
  const pending = [];

  async function emitChunk(chunk, terminal = false) {
    const serialized = JSON.stringify(chunk);
    if (alt === 'sse') {
      await write(`data: ${serialized}\n\n`);
      return;
    }
    const prefix = jsonArrayOpen ? ',' : '[';
    await write(prefix + serialized + (terminal ? ']' : ''));
    jsonArrayOpen = !terminal;
  }

  function accumulateTool(block) {
    const state = tools.getOrCreate(block, () => {
      const tool = { argumentsText: '' };
      pending.push({ tool });
      return tool;
    });
    if (state.ready) return;
    if (block.type === 'tool_call') {
      tools.assignId(state, block.id);
      state.name ||= block.name;
      state.input ||= block.input;
      state.signature ||= block.signature;
      state.passthrough ||= block.passthrough;
      const snapshot = tools.takeEarlyCompletion(state);
      if (snapshot !== undefined) {
        state.argumentsText = snapshot;
        state.ready = true;
        return;
      }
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
      for (const completion of event.completedTools || []) {
        const { argumentsText } = completion;
        const state = tools.complete(completion);
        if (!state || state.ready) continue;
        if (typeof argumentsText === 'string') state.argumentsText = argumentsText;
        state.ready = true;
      }
      await flushPending();
    },
    async end(finalEvent = {}) {
      await flushPending(true);
      const finalUsage = finalEvent.usage || usage;
      const finalFinish = finalEvent.finishReason || finishReason || 'stop';
      const chunk = convert({ finishReason: finalFinish, usage: finalUsage });
      await emitChunk(chunk, true);
    },
    async error(error) {
      const payload = { error: { code: 502, message: error?.message || String(error), status: 'UNAVAILABLE' } };
      if (alt === 'sse' || jsonArrayOpen) await emitChunk(payload, true);
      else await write(JSON.stringify(payload));
    },
    getUsage() {
      return usage;
    }
  };
}

module.exports = { createGeminiWriter };
