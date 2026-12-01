'use strict';

const { Readable, pipeline } = require('node:stream');
const { createZstdDecompress } = require('node:zlib');

function adaptUpstreamResponse(upstream, onTerminal) {
  const source = upstream.data;
  let stream = source;
  let settled = false;
  const settle = (completed, error) => {
    if (settled) return;
    settled = true;
    onTerminal(completed, error);
  };
  try {
    const headers = new Headers();
    const rawHeaders = upstream.headers.toJSON?.() || upstream.headers;
    for (const [name, rawValue] of Object.entries(rawHeaders)) {
      if (rawValue == null) continue;
      for (const value of Array.isArray(rawValue) ? rawValue : [rawValue]) headers.append(name, String(value));
    }
    const bodyless = [204, 205, 304].includes(upstream.status);
    if (!bodyless && typeof createZstdDecompress === 'function' && headers.get('content-encoding')?.toLowerCase() === 'zstd') {
      stream = createZstdDecompress();
      headers.delete('content-encoding');
      headers.delete('content-length');
    }
    stream.once('end', () => settle(true));
    stream.once('error', error => settle(false, error));
    stream.once('close', () => settle(stream.readableEnded));
    if (stream !== source) pipeline(source, stream, () => {});

    const body = bodyless ? null : Readable.toWeb(stream, { strategy: { highWaterMark: 0 } });
    const response = new Response(body, { status: upstream.status, statusText: upstream.statusText, headers });
    Object.defineProperty(response, 'url', { value: upstream.config.url, enumerable: true });
    if (bodyless) stream.resume();
    return response;
  } catch (error) {
    settle(false, error);
    stream.destroy();
    if (stream !== source) source.destroy();
    throw error;
  }
}

module.exports = { adaptUpstreamResponse };
