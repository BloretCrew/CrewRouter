'use strict';

const protocolBridge = require('../protocol/bridge');
const { createBridgeStreamUsage } = require('./bridge-stream-usage');
const { createUpstreamSSEChunkReader } = require('../protocol/sse');
const { createStreamReaderCleanup } = require('../utils/stream-reader-cleanup');
const { cleanBaseUrl, upstreamUrl, validateProviderUrl } = require('../utils/url-validator');
const { buildAuthHeaders } = require('../utils/request-policy');
const { parseDataUri, mediaTypeFromMime } = require('../protocol/gemini-schema');
const extensionRegistry = require('../utils/provider-extension-registry');

function pluginFormatFor(format) {
  try {
    return extensionRegistry.getFormat(format);
  } catch (_) {
    return null;
  }
}

function normalizePluginUrl(raw) {
  const text = String(raw || '').trim();
  if (!text || /[\r\n\u0000]/.test(text)) throw new Error('Plugin provider format returned an invalid URL');
  let parsed;
  try { parsed = new URL(text); } catch (_) { throw new Error('Plugin provider format returned an invalid URL'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Plugin provider format URL must use http:// or https://');
  return parsed.toString();
}

const MEDIA_LIMIT_BYTES = 25 * 1024 * 1024;
const MEDIA_TIMEOUT_MS = 20000;

function encodeModelPath(model) {
  return String(model || '').split('/').map(segment => encodeURIComponent(segment)).join('/');
}

function appendQuery(url, params) {
  let parsed;
  try { parsed = new URL(url); } catch { return url; }
  for (const [key, value] of Object.entries(params)) parsed.searchParams.set(key, value);
  return parsed.toString();
}

function buildUpstreamEndpoint(provider, model, options = {}) {
  const format = String(provider?.format || 'openai');
  const base = cleanBaseUrl(provider?.base_url || '');
  const stream = !!options.stream;
  const pluginFormat = pluginFormatFor(format);
  if (pluginFormat) {
    const built = pluginFormat.buildUrl(provider, model, { ...options, stream });
    const url = normalizePluginUrl(typeof built === 'string' ? built : built?.url);
    return { url, format };
  }
  if (format === 'gemini') {
    const action = options.action || (stream ? 'streamGenerateContent' : 'generateContent');
    let url = upstreamUrl(base, `/models/${encodeModelPath(model)}:${action}`, '/v1beta');
    if (stream) url = appendQuery(url, { alt: 'sse' });
    return { url, format };
  }
  if (format === 'anthropic') return { url: upstreamUrl(base, '/messages'), format };
  if (format === 'responses') return { url: upstreamUrl(base, '/responses'), format };
  return { url: upstreamUrl(base, '/chat/completions'), format };
}

function providerAuthHeaders(provider) {
  const format = String(provider?.format || 'openai');
  const pluginFormat = pluginFormatFor(format);
  if (pluginFormat) {
    const headers = typeof pluginFormat.authHeaders === 'function' ? pluginFormat.authHeaders(provider) : null;
    if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
      const out = {};
      for (const [name, value] of Object.entries(headers)) {
        if (!/^[A-Za-z0-9-]{1,128}$/.test(String(name)) || value == null || /[\r\n]/.test(String(value))) continue;
        out[name] = String(value);
      }
      return out;
    }
  }
  return buildAuthHeaders(format, provider?.api_key, provider);
}

function buildUpstreamPayload(provider, ir, options = {}) {
  const format = String(provider?.format || 'openai');
  const pluginFormat = pluginFormatFor(format);
  if (pluginFormat) {
    const body = pluginFormat.encodeRequest(ir, { stream: !!options.stream, provider });
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error(`Plugin provider format ${format} returned an invalid request body`);
    }
    return body;
  }
  const body = protocolBridge.encodeRequest(format, ir, {
    quirks: protocolBridge.getDialectCapability?.(format)?.quirks
  });
  if (options.stream) {
    if (format === 'openai') {
      body.stream = true;
      body.stream_options = { ...(body.stream_options || {}), include_usage: true };
    } else if (format === 'anthropic' || format === 'responses') {
      body.stream = true;
    }
    // Gemini encodeRequest deliberately does not put `stream` in the body;
    // the endpoint action and ?alt=sse carry it.
  } else if (format === 'openai') {
    delete body.stream;
  }
  return body;
}

function decodeUpstreamResponse(format, body) {
  const pluginFormat = pluginFormatFor(format);
  if (pluginFormat) {
    const ir = pluginFormat.decodeResponse(body || {}, { provider: null });
    if (!ir || typeof ir !== 'object' || Array.isArray(ir)) {
      throw new Error(`Plugin provider format ${format} returned an invalid response`);
    }
    return ir;
  }
  return protocolBridge.decodeResponse(format, body || {});
}

function isTerminalEvent(format, event) {
  const pluginFormat = pluginFormatFor(format);
  if (pluginFormat) {
    if (typeof pluginFormat.isTerminal === 'function') return !!pluginFormat.isTerminal(event);
    return Boolean(event?.finishReason || event?.terminal || event?.eventType === 'finish');
  }
  switch (format) {
    case 'anthropic': return event.eventType === 'message_stop';
    case 'responses': return event.eventType === 'response.completed' || event.eventType === 'response.incomplete';
    case 'interactions': return event.eventType === 'interaction.completed';
    case 'gemini': return Boolean(event.finishReason);
    default: return false;
  }
}

function incompleteStream() {
  return Object.assign(new Error('Upstream stream ended without a completion event'), { code: 'upstream_stream_incomplete' });
}

function parseFrame(format, frame, mergeUsage) {
  const namedFailure = frame.event === 'error' || frame.event === 'response.failed';
  if (!frame.data && !namedFailure) return null;
  if (frame.done && !namedFailure) return { done: true, event: null };
  let parsed;
  try {
    parsed = frame.data && !frame.done ? JSON.parse(frame.data) : null;
  } catch (error) {
    const wrapped = new Error(`Invalid JSON in ${format} SSE frame: ${error.message}`);
    wrapped.code = 'invalid_upstream_stream';
    throw wrapped;
  }
  const type = parsed?.type || parsed?.event_type || frame.event;
  const interaction = (parsed?.data || parsed)?.interaction;
  const upstreamError = parsed?.error || parsed?.response?.error || interaction?.error;
  const failedInteraction = type === 'interaction.completed' && ['failed', 'cancelled'].includes(interaction?.status);
  if (upstreamError || failedInteraction || namedFailure || type === 'error' || type === 'response.failed') {
    const error = new Error(upstreamError?.message || parsed?.message || 'Upstream stream error');
    error.code = upstreamError?.code || upstreamError?.status || 'upstream_stream_error';
    error.status = Number(upstreamError?.code) || 502;
    throw error;
  }
  const pluginFormat = pluginFormatFor(format);
  if (pluginFormat) {
    const event = parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)
      ? null
      : pluginFormat.decodeStreamEvent(mergeUsage(parsed), { mergeUsage });
    if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
    return { event, terminal: isTerminalEvent(format, event) };
  }
  const event = protocolBridge.decodeStreamEvent(format, mergeUsage(parsed));
  return { event, terminal: isTerminalEvent(format, event) };
}

async function* readUpstreamEvents(response, format, options = {}) {
  const { signal, onStart } = options;
  const body = response?.body;
  if (signal?.aborted) {
    try { void body?.cancel(signal.reason).catch(() => {}); } finally { signal.throwIfAborted(); }
  }
  if (!body) throw incompleteStream();
  const reader = body.getReader();
  const cleanup = createStreamReaderCleanup(reader);
  const onAbort = () => cleanup.interrupt(signal.reason);
  let terminal = false;
  let finished = false;
  const mergeUsage = createBridgeStreamUsage(format);
  const readChunk = createUpstreamSSEChunkReader(frame => {
    const parsed = parseFrame(format, frame, mergeUsage);
    if (!parsed) return;
    const pluginFormat = !!pluginFormatFor(format);
    if (parsed.done) {
      if (format !== 'openai' && !pluginFormat && !terminal) throw incompleteStream();
      finished = true;
      return { stop: true };
    }
    terminal ||= parsed.terminal;
    const pluginExplicitTerminal = pluginFormat && typeof pluginFormatFor(format)?.isTerminal === 'function';
    finished = parsed.terminal && format !== 'gemini' && (!pluginFormat || pluginExplicitTerminal);
    return { value: parsed.event, stop: finished };
  });
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    signal?.throwIfAborted();
    if (onStart) await onStart();
    while (true) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      for (const event of readChunk(value, done)) {
        signal?.throwIfAborted();
        yield event;
        signal?.throwIfAborted();
      }
      if (finished) return;
      if (done) break;
    }
    signal?.throwIfAborted();
    if (!terminal) throw incompleteStream();
  } finally {
    if (signal?.aborted) onAbort();
    try {
      await cleanup.close();
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    signal?.throwIfAborted();
  }
}

function imageSourceToUri(source) {
  if (!source) return '';
  if (typeof source === 'string') return source;
  if (source.url) return source.url;
  if (source.data && source.media_type) return `data:${source.media_type};base64,${source.data}`;
  if (source.type === 'base64' && source.data) return `data:${source.media_type || 'image/png'};base64,${source.data}`;
  return '';
}

async function fetchMediaAsData(uri, options = {}) {
  const urlCheck = await validateProviderUrl(uri);
  if (!urlCheck.ok) {
    const error = new Error(`Media URL rejected: ${urlCheck.error}`);
    error.code = 'unsupported_media_source';
    throw error;
  }
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const target = urlCheck.url ? urlCheck.url.toString() : uri;
  const response = await fetchImpl(target, {
    method: 'GET',
    redirect: 'manual',
    signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS)
  });
  if (!response.ok) {
    const error = new Error(`Media URL returned HTTP ${response.status}`);
    error.code = 'unsupported_media_source';
    throw error;
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MEDIA_LIMIT_BYTES) {
    const error = new Error(`Media exceeds ${MEDIA_LIMIT_BYTES} byte limit`);
    error.code = 'media_too_large';
    throw error;
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MEDIA_LIMIT_BYTES) {
    const error = new Error(`Media exceeds ${MEDIA_LIMIT_BYTES} byte limit`);
    error.code = 'media_too_large';
    throw error;
  }
  const mimeType = (response.headers.get('content-type') || '').split(';')[0] || 'application/octet-stream';
  return { mimeType, data: bytes.toString('base64') };
}

function blockToMedia(block) {
  if (block.type === 'image') {
    const source = block.source;
    if (!source) return null;
    if (typeof source === 'string') return { type: 'media', mediaType: 'image', mimeType: 'image/png', uri: source, passthrough: block.passthrough };
    if (source.url) return { type: 'media', mediaType: 'image', mimeType: 'image/png', uri: source.url, passthrough: block.passthrough };
    if (source.type === 'base64') return { type: 'media', mediaType: 'image', mimeType: source.media_type || 'image/png', data: source.data || '', passthrough: block.passthrough };
    if (source.data) return { type: 'media', mediaType: 'image', mimeType: source.media_type || source.mimeType || 'image/png', data: source.data, passthrough: block.passthrough };
    return null;
  }
  return block;
}

/**
 * Resolve remote media to inline base64 before encoding. Gemini cannot fetch
 * arbitrary HTTP URLs; OpenAI/Anthropic also benefit from stable data URIs.
 * Gemini's Files API URIs (`fileUri`) are only valid for a Gemini target.
 */
async function materializeMedia(ir, provider, options = {}) {
  const targetFormat = String(provider?.format || 'openai');
  for (const message of ir?.messages || []) {
    const blocks = message.blocks || [];
    for (let index = 0; index < blocks.length; index += 1) {
      let block = blocks[index];
      if (block?.type === 'image') {
        const media = blockToMedia(block);
        if (!media) continue;
        block = media;
        blocks[index] = block;
      }
      if (block?.type !== 'media') continue;
      if (block.data) continue;
      if (block.fileUri) {
        if (targetFormat !== 'gemini') {
          const error = new Error('Gemini fileData/fileUri media can only be sent to a Gemini upstream');
          error.code = 'unsupported_media_source';
          throw error;
        }
        continue;
      }
      const uri = block.uri || block.url;
      if (!uri) continue;
      const dataUri = parseDataUri(uri);
      if (dataUri) {
        blocks[index] = {
          ...block,
          mimeType: dataUri.mimeType,
          mediaType: mediaTypeFromMime(dataUri.mimeType),
          data: dataUri.data,
          uri: undefined
        };
        continue;
      }
      if (!/^https?:\/\//i.test(uri)) {
        const error = new Error(`Unsupported media URI scheme: ${String(uri).slice(0, 40)}`);
        error.code = 'unsupported_media_source';
        throw error;
      }
      const fetched = await fetchMediaAsData(uri, options);
      blocks[index] = {
        ...block,
        mimeType: fetched.mimeType,
        mediaType: mediaTypeFromMime(fetched.mimeType),
        data: fetched.data,
        uri: undefined
      };
    }
  }
  return ir;
}

function usageFromIrResponse(ir) {
  const usage = ir?.usage || {};
  return {
    promptTokens: Number(usage.inputTokens || 0) + Number(usage.toolUseInputTokens || 0),
    completionTokens: Number(usage.outputTokens || 0),
    cachedTokens: Number(usage.cachedInputTokens || 0),
    cacheCreationTokens: Number(usage.cacheCreationInputTokens || 0),
    reasoningTokens: Number(usage.reasoningTokens || 0),
    imageTokens: usage.imageTokens ?? null
  };
}

module.exports = {
  MEDIA_LIMIT_BYTES,
  pluginFormatFor,
  encodeModelPath,
  buildUpstreamEndpoint,
  providerAuthHeaders,
  buildUpstreamPayload,
  decodeUpstreamResponse,
  readUpstreamEvents,
  materializeMedia,
  usageFromIrResponse
};
