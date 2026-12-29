'use strict';

// 网关实现：modelIdentityValues, captureCallError, fetchWithModelIdentity, bridgeRequest

const { captureCallError: captureRawCallError, clientIp } = require('../../utils/error-records');
const proxyPool = require('../../proxy-pool');
const protocolBridge = require('../../protocol/bridge');
const { createModelIdentity, observeModelResponse } = require('../../utils/model-identity');
const { readUpstreamBodyMetadata } = require('../../utils/upstream-body-metadata');

function modelIdentityValues(req, fusion = false) {
  const identity = fusion
    ? createModelIdentity(req._requestedModel, null).snapshot()
    : (req._upstreamAttemptContext?.modelIdentity || createModelIdentity(req._requestedModel, null)).snapshot();
  return [identity.requested_model, identity.resolved_model, identity.response_model];
}

function captureCallError(req, context = {}) {
  const [requested_model, resolved_model, response_model] = modelIdentityValues(req);
  const original = context.error || context.body;
  const body = original instanceof Error
    ? { error: { message: original.message, type: 'exception' }, stack: original.stack }
    : (original && typeof original === 'object' ? { ...original } : { message: original });
  captureRawCallError(req, { ...context, error: null, body: { ...body, model_identity: { requested_model, resolved_model, response_model } } });
}

async function fetchWithModelIdentity(url, options, bodyMetadata = readUpstreamBodyMetadata(options.body)) {
  const context = options.requestContext;
  const identity = createModelIdentity(context?.requestedModel, bodyMetadata.model);
  if (context) context.modelIdentity = identity;
  if (context?.metrics?.routeAttempt && options.quotaKey) {
    try {
      const routeTrace = require('../../utils/gateway-route-trace');
      context.metrics.routeAttempt.credentialFingerprint = routeTrace.fingerprintSecret(options.quotaKey);
    } catch (_) {}
  }
  let response;
  try {
    response = await proxyPool.proxyFetch(url, options, bodyMetadata);
  } catch (error) {
    if (context?.metrics?.noteRouteError) context.metrics.noteRouteError(error);
    throw error;
  }
  if (context) {
    context.retryAfter = response.status === 429
      ? (response.headers?.get?.('retry-after') ?? response.headers?.['retry-after']) : null;
    if (context.metrics) {
      context.metrics.captureHeaders(response.headers);
      if (context.metrics.noteRouteResponse) context.metrics.noteRouteResponse(response?.status);
    }
  }
  return observeModelResponse(response, identity);
}

function bridgeRequest(dialect, body, options = {}) {
  const ir = protocolBridge.decodeRequest(dialect, body || {});
  return protocolBridge.encodeRequest(dialect, ir, options);
}

module.exports = {
  modelIdentityValues,
  captureCallError,
  fetchWithModelIdentity,
  bridgeRequest,
};
