'use strict';

const { createUpstreamSSEChunkReader } = require('../protocol/sse');
const { MAX_FRAME_LENGTH: MAX_IDENTITY_FRAME_LENGTH } = require('./model-identity');

function createPlaygroundSseReader(providerFormat, identity, observeQuotaFrame) {
  const anthropic = providerFormat === 'anthropic';
  return createUpstreamSSEChunkReader(({ event, data, done, length }) => {
    const eventName = event.trim();
    if (eventName === 'error') throw new Error('上游流式响应失败');
    if (done || (anthropic && (eventName === 'message_stop' || data.trim() === 'message_stop'))) {
      identity?.finish();
      return { stop: true, value: { kind: 'done' } };
    }
    const parsed = JSON.parse(data);
    observeQuotaFrame?.(parsed, length);
    if (parsed?.error || parsed?.type === 'error') throw new Error('上游流式响应失败');
    if (anthropic && parsed?.type === 'message_stop') {
      identity?.finish();
      return { stop: true, value: { kind: 'done' } };
    }
    if (identity && length <= MAX_IDENTITY_FRAME_LENGTH) identity.observe(parsed, eventName);
    return { value: { kind: 'data', parsed } };
  }, {
    includeFrameLength: Boolean(identity || observeQuotaFrame),
    acceptEventOnly(event) {
      const name = event.trim();
      return name === 'error' || (anthropic && name === 'message_stop');
    }
  });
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
