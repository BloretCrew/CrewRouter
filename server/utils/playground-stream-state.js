'use strict';

const { createUpstreamSSEChunkReader } = require('../protocol/sse');

function createPlaygroundSseReader(providerFormat) {
  const anthropic = providerFormat === 'anthropic';
  return createUpstreamSSEChunkReader(({ event, data, done }) => {
    if (event === 'error') throw new Error('上游流式响应失败');
    if (done || (anthropic && (event === 'message_stop' || data.trim() === 'message_stop'))) {
      return { stop: true, value: { kind: 'done' } };
    }
    const parsed = JSON.parse(data);
    if (parsed?.error || parsed?.type === 'error') throw new Error('上游流式响应失败');
    if (anthropic && parsed?.type === 'message_stop') return { stop: true, value: { kind: 'done' } };
    return { value: { kind: 'data', parsed } };
  }, { acceptEventOnly: event => event === 'error' || (anthropic && event === 'message_stop') });
}

function shouldRecordPlaygroundUsage(state) {
  return state.streamCompleted === true && state.clientDisconnected !== true && state.timeoutAborted !== true && state.streamFailed !== true;
}

async function recordPlaygroundUsageIfCompleted(state, recordUsageFn, args = []) {
  if (!shouldRecordPlaygroundUsage(state)) return false;
  await recordUsageFn(...args);
  return true;
}

function finalizePlaygroundStream(state) {
  if (state.clientDisconnected) return 'client-disconnected';
  if (state.timeoutAborted) return 'timeout';
  if (state.streamFailed) return 'failed';
  if (!state.streamCompleted) {
    state.streamFailed = true;
    return 'failed';
  }
  return 'completed';
}

module.exports = { createPlaygroundSseReader, finalizePlaygroundStream, shouldRecordPlaygroundUsage, recordPlaygroundUsageIfCompleted };
