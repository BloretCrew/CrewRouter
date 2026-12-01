'use strict';

function metadataFromPayload(payload) {
  return {
    model: typeof payload?.model === 'string' ? payload.model : null,
    streaming: payload?.stream === true,
  };
}

function readUpstreamBodyMetadata(body) {
  let payload;
  if (body != null) {
    try { payload = JSON.parse(body); } catch {}
  }
  return metadataFromPayload(payload);
}

function prepareUpstreamJsonBody(payload) {
  const text = JSON.stringify(payload);
  return { text, metadata: readUpstreamBodyMetadata(text) };
}

module.exports = { metadataFromPayload, prepareUpstreamJsonBody, readUpstreamBodyMetadata };
