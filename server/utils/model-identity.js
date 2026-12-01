'use strict';

const { createSSEParser } = require('../protocol/sse');
const { observations } = require('./response-observation');

const MAX_MODEL_LENGTH = 1024;
const MAX_FRAME_LENGTH = 1024 * 1024;

function normalizeModel(value) {
  if (typeof value !== 'string' || value.length > MAX_MODEL_LENGTH) return null;
  const model = value.trim();
  return model && !/[\x00-\x1f\x7f]/.test(model) ? model : null;
}

function createModelIdentity(requestedModel, resolvedModel) {
  let responseModel = null;
  let frozen = false;
  return {
    observe(value, eventName = '') {
      if (frozen || !value || typeof value !== 'object' || Array.isArray(value)) return;
      const type = value.type || eventName;
      if (value.error || value.response?.error || type === 'error' || type === 'response.failed') {
        if (type === 'error' || type === 'response.failed' || type === 'response.completed' || type === 'response.incomplete' || type === 'message_stop') frozen = true;
        return;
      }
      let candidate = null;
      if (type === 'message_start') candidate = normalizeModel(value.message?.model);
      else if (typeof type === 'string' && type.startsWith('response.')) candidate = normalizeModel(value.response?.model);
      else if (!type || type === 'message' || type === 'response') candidate = normalizeModel(value.model || value.modelVersion);
      if (candidate) responseModel = candidate;
      if (type === 'response.completed' || type === 'response.incomplete' || type === 'message_stop') frozen = true;
    },
    finish() { frozen = true; },
    snapshot() {
      return {
        requested_model: normalizeModel(requestedModel),
        resolved_model: normalizeModel(resolvedModel),
        response_model: responseModel,
      };
    },
  };
}

function createModelIdentityStream(identity) {
  const decoder = new TextDecoder();
  const parser = createSSEParser({ maxFrameLength: MAX_FRAME_LENGTH });
  const observeFrames = frames => {
    for (const { data, event, done } of frames) {
      if (done) identity.finish();
      else if (data) {
        try { identity.observe(JSON.parse(data), event.trim()); } catch { /* ignore malformed events */ }
      }
    }
  };
  return {
    push(chunk) {
      observeFrames(parser.push(typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })));
    },
    finish() {
      observeFrames(parser.push(decoder.decode()));
      observeFrames(parser.end());
      identity.finish();
    },
  };
}

// 观察代理实际读取的字节，不分流或提前读取上游。
function observeModelResponse(response, identity) {
  if (!response) return response;
  if (!response.ok) {
    identity.finish();
    return response;
  }
  if (observations.get(response)?.add({
    maxFrameLength: MAX_FRAME_LENGTH,
    observePartial: true,
    bufferMethods: ['json', 'text'],
    observe: (value, event = '') => identity.observe(value, event.trim()),
    onDone: () => identity.finish(),
    finish: () => identity.finish(),
  })) return response;
  const stream = createModelIdentityStream(identity);
  const body = response.body && new Proxy(response.body, {
    get(target, property) {
      if (property === 'getReader') return (...args) => {
        const reader = target.getReader(...args);
        return new Proxy(reader, {
          get(readerTarget, key) {
            if (key === 'read') return async (...readArgs) => {
              try {
                const result = await readerTarget.read(...readArgs);
                if (result.done) stream.finish();
                else stream.push(result.value);
                return result;
              } catch (error) {
                stream.finish();
                throw error;
              }
            };
            if (key === 'cancel') return async (...cancelArgs) => {
              stream.finish();
              return readerTarget.cancel(...cancelArgs);
            };
            const value = Reflect.get(readerTarget, key, readerTarget);
            return typeof value === 'function' ? value.bind(readerTarget) : value;
          },
        });
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return new Proxy(response, {
    get(target, property) {
      if (property === 'body') return body;
      if (property === 'json' || property === 'text') return async () => {
        try {
          const value = await target[property]();
          if (target.ok) {
            if (property === 'json') identity.observe(value);
            else {
              try { identity.observe(JSON.parse(value)); } catch { /* ignore malformed JSON */ }
            }
          }
          return value;
        } finally { identity.finish(); }
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

module.exports = { MAX_MODEL_LENGTH, MAX_FRAME_LENGTH, normalizeModel, createModelIdentity, createModelIdentityStream, observeModelResponse };
