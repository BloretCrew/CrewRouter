'use strict';

const { createResponseObservation, observeResponse } = require('./response-observation');

const MAX_MODEL_LENGTH = 1024;
const MAX_FRAME_LENGTH = 1024 * 1024;

function normalizeModel(value) {
  if (typeof value !== 'string' || value.length > MAX_MODEL_LENGTH) return null;
  const model = value.trim();
  return model && !/[\x00-\x1f\x7f]/.test(model) ? model : null;
}

function createModelIdentity(requestedModel, resolvedModel) {
  const requested = normalizeModel(requestedModel);
  const resolved = normalizeModel(resolvedModel);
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
    get frozen() { return frozen; },
    finish() { frozen = true; },
    snapshot() {
      return {
        requested_model: requested,
        resolved_model: resolved,
        response_model: responseModel,
      };
    },
  };
}

function modelIdentityObserver(identity) {
  return {
    maxFrameLength: MAX_FRAME_LENGTH,
    isActive: () => !identity.frozen,
    observePartial: true,
    bufferMethods: ['json', 'text'],
    observe: (value, event = '') => identity.observe(value, event.trim()),
    onDone: () => identity.finish(),
    finish: () => identity.finish(),
  };
}

function createModelIdentityStream(identity) {
  const { push, finish } = createResponseObservation(modelIdentityObserver(identity));
  return { push, finish: () => finish(true) };
}

// 观察代理实际读取的字节，不分流或提前读取上游。
function observeModelResponse(response, identity) {
  if (!response) return response;
  if (!response.ok) {
    identity.finish();
    return response;
  }
  return observeResponse(response, modelIdentityObserver(identity));
}

module.exports = { MAX_MODEL_LENGTH, MAX_FRAME_LENGTH, normalizeModel, createModelIdentity, createModelIdentityStream, observeModelResponse };
