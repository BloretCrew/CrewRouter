'use strict';

const interactionsCodec = require('../interactions');
const { formatSSE } = require('../sse');
const { safeParseJson } = require('../helpers');
const { genId, snapshotUsage, createToolStateIndex } = require('./shared');

function createInteractionsWriter(options = {}) {
  const write = options.write;
  const id = options.id || genId('v1');
  const model = options.model;
  const created = new Date().toISOString();
  let current = null;
  const steps = options.collectSteps === false ? null : [];
  let nextStepIndex = 0;
  const tools = createToolStateIndex();
  let usage;
  let finishReason;
  let toolCalls = 0;

  async function emit(eventType, payload = {}) {
    if (!write) return;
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
    current = { index: nextStepIndex++, type };
    if (steps && type === 'model_output') current.content = [];
    await emit('step.start', { index: current.index, step: { type } });
    return current;
  }

  async function stopStep() {
    if (!current) return;
    const finished = current;
    current = null;
    if (steps && finished.type === 'thought') {
      const text = finished.text || '';
      steps[finished.index] = { type: 'thought', ...(finished.signature ? { signature: finished.signature } : {}), ...(text ? { summary: [{ type: 'text', text }] } : {}) };
    } else if (steps) {
      steps[finished.index] = { type: 'model_output', content: finished.content };
    }
    await emit('step.stop', { index: finished.index });
  }

  async function startTool(state) {
    if (state.stepIndex != null) return;
    await stopStep();
    state.stepIndex = nextStepIndex++;
    state.id ||= genId('call');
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
    const index = state.stepIndex;
    state.done = true;
    if (steps) steps[index] = { type: 'function_call', id: state.id, name: state.name, arguments: safeParseJson(argumentsText, {}) };
    state.argumentsText = '';
    state.input = undefined;
    await emit('step.delta', { index, delta: { type: 'arguments_delta', arguments: argumentsText } });
    await emit('step.stop', { index });
  }

  async function pushTool(block) {
    const state = tools.getOrCreate(block);
    if (state.done) return;
    if (block.type === 'tool_call') {
      tools.assignId(state, block.id);
      state.name ||= block.name;
      if (block.input && Object.keys(block.input).length) state.input = block.input;
      const snapshot = tools.takeEarlyCompletion(state);
      if (snapshot !== undefined) {
        await finishTool(state, snapshot);
        return;
      }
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
            step.content?.push(content);
            if (content.type === 'text') {
              await emit('step.delta', { index: step.index, delta: { type: 'text', text: content.text } });
            } else {
              await emit('step.delta', { index: step.index, delta: content });
            }
          }
        } else if (block.type === 'thinking') {
          const step = await startStep('thought');
          if (block.thinking) {
            if (steps) step.text = (step.text || '') + block.thinking;
            await emit('step.delta', {
              index: step.index,
              delta: { type: 'thought_summary', content: { type: 'text', text: block.thinking } }
            });
          }
          if (block.signature) {
            if (steps) step.signature = block.signature;
            await emit('step.delta', { index: step.index, delta: { type: 'thought_signature', signature: block.signature } });
          }
        } else if (block.type === 'tool_call' || block.type === 'tool_call_delta') {
          await pushTool(block);
        }
      }
      for (const completion of event.completedTools || []) {
        const { argumentsText } = completion;
        const state = tools.complete(completion);
        if (state) await finishTool(state, argumentsText);
      }
    },
    async end(finalEvent = {}) {
      await stopStep();
      for (const state of tools.states) await finishTool(state);
      const finalFinish = finalEvent.finishReason || finishReason || 'stop';
      if (finalEvent.usage) usage = finalEvent.usage;
      let status = 'completed';
      if (toolCalls > 0) status = 'requires_action';
      else if (finalFinish === 'length' || finalFinish === 'max_tokens' || finalFinish === 'content_filter') status = 'incomplete';
      else if (finalFinish === 'error') status = 'failed';
      await emit('interaction.completed', { interaction: interactionBase(status) });
      await write?.(formatSSE({ event: 'done', data: '[DONE]' }));
    },
    async error(error) {
      await emit('error', { error: { code: 'server_error', message: error?.message || String(error) } });
      await write?.(formatSSE({ event: 'done', data: '[DONE]' }));
    },
    getUsage() {
      return usage;
    },
    getSteps() {
      return steps?.filter(Boolean);
    }
  };
}

module.exports = { createInteractionsWriter };
