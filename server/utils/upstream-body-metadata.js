'use strict';

function readUpstreamBodyMetadata(body) {
  let payload;
  if (body != null) {
    try { payload = JSON.parse(body); } catch {}
  }
  return {
    model: typeof payload?.model === 'string' ? payload.model : null,
    streaming: payload?.stream === true,
  };
}

module.exports = { readUpstreamBodyMetadata };
