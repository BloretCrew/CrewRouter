'use strict';

// 网关实现：proxyViaBridge, streamBridgeAsClient

const Logger = require('../../logger');
const pluginHooks = require('../../plugins/hooks');
const {
  resolveSignatureConfig,
  preloadSignatureData,
  finalizeJsonSignature,
  finalizeStreamSignature
} = require('../../utils/api-signature');
const { canAppendStreamSignature } = require('../../utils/api-signature');
const proxyPool = require('../../proxy-pool');
const requestLifecycle = require('../../utils/request-lifecycle');
const protocolBridge = require('../../protocol/bridge');
const bridgeProxy = require('../../gateway/bridge-proxy');
const { createStreamWriter } = require('../../protocol/stream-writers');
const geminiSignatures = require('../../utils/gemini-signatures');
const interactionStore = require('../../store/gemini-interactions');
const {
  USAGE_METRIC_COLUMNS,
  getRequestMetrics,
  markActiveFirstByte,
  markActiveToken,
  usageMetricPlaceholders,
  usageMetricValues,
  forwardUpstreamHeaders,
} = require('../../utils/request-metrics');

const { buildUpstreamHeaders } = require('./auth');
const { affinityKeyForRequest } = require('./cache-control');
const { clientErrorBody, injectPromptIntoIr, irText, scrubPromptFromBlocks } = require('./formats-ir');
const { fetchWithModelIdentity } = require('./identity');
const { discardEndpointErrorForFallback } = require('./key-fallback');
const { UPSTREAM_STREAM_TIMEOUT, UPSTREAM_TIMEOUT, isRetryableUpstreamStatus, respondProxyError } = require('./upstream');

function bridgeTokenUsage(usage) {
  return {
    promptTokens: Number(usage?.inputTokens || 0) + Number(usage?.toolUseInputTokens || 0),
    completionTokens: Number(usage?.outputTokens || 0),
    cachedTokens: Number(usage?.cachedInputTokens || 0),
    cacheCreationTokens: Number(usage?.cacheCreationInputTokens || 0),
    imageTokens: usage?.imageTokens ?? null,
  };
}

async function relayBridgeStream({ response, format, req, body, model, provider, scrubPrompt, writer, historyWriter, startResponse, beforeSuccess, requestType, signal = req._requestLifecycle?.signal }) {
  const mayAppendSignature = canAppendStreamSignature(req, body);
  const trailingEvents = [];
  let usage;
  let finishReason;
  let content = '';
  let hasToolCalls = false;
  const flushTrailingEvents = async () => {
    for (const event of trailingEvents) await writer.push(event);
    trailingEvents.length = 0;
  };

  const onStart = async () => {
    signal?.throwIfAborted();
    await startResponse?.();
    signal?.throwIfAborted();
    await writer.start?.();
    signal?.throwIfAborted();
    await historyWriter?.start();
  };
  const chunkHooks = typeof pluginHooks !== 'undefined' && pluginHooks && typeof pluginHooks.hasSubscribers === 'function' && typeof pluginHooks.maybeRewriteChunk === 'function' && pluginHooks.hasSubscribers('gateway:responseChunk');
  for await (const event of bridgeProxy.readUpstreamEvents(response, format, { signal, onStart })) {
    const { completedTools, delta } = event;
    const blocks = delta?.blocks;
    geminiSignatures.rememberBlocks(blocks);
    scrubPromptFromBlocks(blocks, scrubPrompt);
    if (chunkHooks && Array.isArray(blocks)) {
      for (const block of blocks) {
        if (!block || block.type !== 'text' || typeof block.text !== 'string' || !block.text) continue;
        let rewritten;
        try {
          rewritten = await pluginHooks.maybeRewriteChunk(block.text, {
            model, requestType: requestType || 'bridge', affinityKey: affinityKeyForRequest(req, req.body)
          });
        } catch (error) {
          Logger.warn(`[Bridge] responseChunk 钩子异常: ${error.message}`);
          rewritten = block.text;
        }
        block.text = rewritten === null ? '' : (typeof rewritten === 'string' ? rewritten : block.text);
      }
    }
    if (historyWriter && (blocks?.length || completedTools?.length)) {
      await historyWriter.push(structuredClone({ delta: blocks?.length ? { blocks } : undefined, completedTools }));
    }
    if (event.usage) usage = event.usage;
    if (event.finishReason) finishReason = event.finishReason;
    const blockCount = blocks?.length ?? 0;
    let throughLastText = 0;
    for (let index = 0; index < blockCount; index++) {
      const block = blocks[index];
      if (block.type === 'text' && block.text) {
        content += block.text;
        throughLastText = index + 1;
      } else if (block.type && /tool/i.test(block.type)) hasToolCalls = true;
    }
    if (!blockCount && !completedTools?.length) continue;
    if (throughLastText && trailingEvents.length) await flushTrailingEvents();
    const deferTail = mayAppendSignature && content.length > 0 && (trailingEvents.length > 0 || throughLastText < blockCount);
    if (!deferTail) {
      await writer.push({ delta, completedTools });
    } else if (!throughLastText) {
      trailingEvents.push({ delta, completedTools });
    } else {
      await writer.push({ delta: { blocks: blocks.slice(0, throughLastText) } });
      trailingEvents.push({ delta: { blocks: blocks.slice(throughLastText) }, completedTools });
    }
  }

  const terminal = { finishReason: finishReason || 'stop', usage };
  if (historyWriter) await historyWriter.end(terminal);
  const normalized = bridgeTokenUsage(usage);
  if (mayAppendSignature && content) {
    let suffix;
    try {
      await finalizeStreamSignature(req, { model, normalized, providerName: provider?.name, provider }, {
        format: 'ir', requestBody: body, hasTextContent: true, hasToolCalls, finishReason,
        emitText: async text => { suffix = text; },
      });
    } catch (error) {
      Logger.warn(`[Bridge] 签名生成失败: ${error.message}`);
    }
    if (suffix) await writer.push({ delta: { blocks: [{ type: 'text', text: suffix }] } });
  }
  if (trailingEvents.length) await flushTrailingEvents();
  signal?.throwIfAborted();
  const result = { ...normalized, content };
  if (beforeSuccess) {
    await beforeSuccess(result);
    signal?.throwIfAborted();
  }
  await writer.end(terminal);
  signal?.throwIfAborted();
  return result;
}

/**
 * Generic protocol bridge proxy.
 *
 * Decodes the client body to canonical IR, encodes it for `provider.format`,
 * then decodes the upstream response/stream back to IR and writes it in the
 * client dialect. Used by the Gemini/Interactions inbound routes and by
 * OpenAI/Anthropic/Responses clients routed to a Gemini provider.
 */
async function proxyViaBridge({ provider, model, body, sourceDialect, clientDialect, stream, res, req, options = {} }) {
  const format = String(provider.format || 'openai');
  const suppressErrorResponse = !!options.suppressErrorResponse;
  const requestType = options.requestType || clientDialect;
  const startTime = Date.now();
  const ir = protocolBridge.decodeRequest(sourceDialect, { ...(body || {}), model, stream });
  if (options.injectPrompt) injectPromptIntoIr(ir, options.injectPrompt);
  const scrubPrompt = options.scrubPrompt || options.injectPrompt || '';
  await bridgeProxy.materializeMedia(ir, provider, {
    fetchImpl: (url, init) => proxyPool.proxyFetch(url, init)
  });
  const serverTools = ir.passthrough?.gemini?.serverTools || ir.passthrough?.interactions?.serverTools;
  if (Array.isArray(serverTools) && serverTools.length && format !== 'gemini') {
    const error = new Error('Gemini server-side tools can only target a Gemini upstream');
    error.code = 'unsupported_server_tool';
    error.status = 400;
    throw error;
  }
  if (ir.passthrough?.gemini?.cachedContent && format !== 'gemini') {
    const error = new Error('Gemini cachedContent can only target a Gemini upstream');
    error.code = 'unsupported_cached_content';
    error.status = 400;
    throw error;
  }
  const modalities = ir.passthrough?.gemini?.generationConfigExtras?.responseModalities;
  if (Array.isArray(modalities) && modalities.some(mode => String(mode).toUpperCase() !== 'TEXT') && format !== 'gemini') {
    const error = new Error('Non-text Gemini responseModalities can only target a Gemini upstream');
    error.code = 'unsupported_response_modality';
    error.status = 400;
    throw error;
  }
  geminiSignatures.attachToRequest(ir);
  let upstreamBody = bridgeProxy.buildUpstreamPayload(provider, ir, { stream });
  let endpoint = bridgeProxy.buildUpstreamEndpoint(provider, model, { stream, action: options.upstreamAction });
  let headers = buildUpstreamHeaders(provider, req, { 'Content-Type': 'application/json' }, format);
  Object.assign(headers, bridgeProxy.providerAuthHeaders(provider));
  if (format === 'anthropic' && !headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01';
  let upstreamBodyText = JSON.stringify(upstreamBody);
  let upstreamBodyMetadata;
  if (typeof pluginHooks !== 'undefined' && pluginHooks && typeof pluginHooks.hasSubscribers === 'function' && pluginHooks.hasSubscribers('gateway:beforeUpstream')) {
    const originalPayload = { url: endpoint.url, headers: { ...headers }, bodyText: upstreamBodyText, model, provider: provider?.id || null, providerId: provider?.id || null };
    try {
      const out = await pluginHooks.applyBeforeUpstream(originalPayload, {
        provider: { id: provider.id, name: provider.name, format: provider.format || format },
        model, requestType
      }, { authorizedModel: model, authorizedProviderId: provider?.id || null });
      if (out?.changed && out.override) {
        endpoint = { ...endpoint, url: out.override.url || endpoint.url };
        headers = out.override.headers || headers;
        upstreamBodyText = out.override.bodyText ?? upstreamBodyText;
        upstreamBodyMetadata = out.override.bodyMetadata;
      }
    } catch (error) {
      if (error?.code && String(error.code).startsWith('plugin_')) throw error;
      Logger.warn(`[Bridge] beforeUpstream 钩子失败: ${error.message}`);
    }
  }

  const attempt = getRequestMetrics(req).beginAttempt({
    stream: !!stream, model, providerId: provider.id, format
  });
  const proxyInfo = await proxyPool.getProxyAgent(provider, affinityKeyForRequest(req, req.body));
  Logger.info(`[Bridge] provider=${provider.id}(${provider.name}) ${sourceDialect}->${format}->${clientDialect} stream=${!!stream} url=${endpoint.url} model=${model}`);

  let response;
  try {
    response = await fetchWithModelIdentity(endpoint.url, {
      quotaProvider: provider,
      quotaKey: provider.api_key,
      method: 'POST',
      headers,
      body: upstreamBodyText,
      signal: requestLifecycle.combineAbortSignals(
        AbortSignal.timeout(stream ? UPSTREAM_STREAM_TIMEOUT : UPSTREAM_TIMEOUT),
        req._requestLifecycle?.signal,
        req._interactionController?.signal
      ),
      agent: proxyInfo?.agent,
      requestContext: req._upstreamAttemptContext
    }, upstreamBodyMetadata);
  } catch (error) {
    attempt.finish({ completed: false });
    throw error;
  }

  if (!response) {
    return respondProxyError(res, 502, clientErrorBody(clientDialect, 502, 'Upstream request failed: no response'), {
      suppressErrorResponse, retryable: false
    });
  }

  if (!response.ok) {
    if (options.hasMoreEndpoints) {
      const fallback = await discardEndpointErrorForFallback(response, req, res, true, clientDialect);
      if (fallback) return fallback;
    }
    const text = await response.text().catch(() => '');
    let upstreamError = null;
    try { upstreamError = JSON.parse(text); } catch { /* keep text */ }
    const errorBody = clientErrorBody(clientDialect, response.status, upstreamError?.error?.message || text || response.statusText, {
      upstream: upstreamError,
      upstreamFormat: format
    });
    Logger.error(`[Bridge] upstream error provider=${provider.id} status=${response.status} body=${String(text).slice(0, 500)}`);
    return respondProxyError(res, response.status, errorBody, {
      suppressErrorResponse,
      retryable: isRetryableUpstreamStatus(response.status)
    });
  }

  if (stream) {
    const alt = options.clientAlt === 'json' ? 'json' : 'sse';
    const startResponse = async () => {
      res.setHeader('Cache-Control', 'no-cache, no-store');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      forwardUpstreamHeaders(res, response.headers);
      res.setHeader('Content-Type', clientDialect === 'gemini' && alt === 'json'
        ? 'application/json; charset=utf-8'
        : 'text/event-stream; charset=utf-8');
      if (typeof pluginHooks !== 'undefined' && pluginHooks && typeof pluginHooks.hasSubscribers === 'function' && pluginHooks.hasSubscribers('gateway:finalResponse') && typeof pluginHooks.applyFinalResponseHeaders === 'function') {
        await pluginHooks.applyFinalResponseHeaders(res, { provider: { id: provider.id, name: provider.name }, model, requestType });
      }
      res.flushHeaders();
    };

    const downstream = requestLifecycle.watchResponseStream(res, req._requestLifecycle?.signal);
    const clientSignal = downstream.signal;
    const interactionSignal = req._interactionController?.signal;
    const streamSignal = requestLifecycle.combineAbortSignals(clientSignal, interactionSignal);
    const clientClosed = () => clientSignal?.aborted || res.destroyed || res.writableEnded || res.writableFinished;
    let reportingFailure = false;
    const writeWithDrain = async data => {
      if (!reportingFailure) streamSignal?.throwIfAborted();
      if (clientClosed() || !res.write(data)) await requestLifecycle.waitForResponseDrain(res, streamSignal);
    };
    const writer = createStreamWriter(clientDialect, {
      model,
      id: options.clientResponseId,
      alt,
      collectSteps: false,
      write: writeWithDrain
    });
    const historyWriter = clientDialect === 'interactions' && body?.store !== false
      ? createStreamWriter('interactions') : null;
    let result;
    try {
      result = await relayBridgeStream({ response, format, req, body, model, provider, scrubPrompt, writer, historyWriter, startResponse, requestType, signal: streamSignal });
    } catch (error) {
      const failure = streamSignal?.aborted ? streamSignal.reason : error;
      Logger.warn(`[Bridge] stream error: ${failure.message}`);
      attempt.finish({ completed: false });
      if (res.headersSent && !clientClosed() && !(interactionSignal?.aborted && res.writableNeedDrain)) {
        reportingFailure = true;
        try { await writer.error(failure); } catch { /* ignore */ }
      }
      if (interactionSignal?.aborted && res.writableNeedDrain && !clientClosed()) res.destroy();
      throw failure;
    } finally {
      requestLifecycle.releaseCombinedAbortSignal(streamSignal);
      downstream.dispose();
      if (res.headersSent && !clientClosed()) res.end();
    }
    const metrics = attempt.finish({
      promptTokens: result.promptTokens,
      completionTokens: result.completionTokens,
      completed: true
    });
    return {
      ...result,
      metrics,
      interactionSteps: historyWriter?.getSteps()
    };
  }

  let data;
  try {
    data = await response.json();
  } catch (error) {
    return respondProxyError(res, 502, clientErrorBody(clientDialect, 502, 'Upstream returned invalid JSON'), {
      suppressErrorResponse, retryable: false
    });
  }
  if (typeof pluginHooks !== 'undefined' && pluginHooks && typeof pluginHooks.hasSubscribers === 'function' && pluginHooks.hasSubscribers('gateway:upstreamResponse')) {
    try {
      const rewritten = await pluginHooks.applyUpstreamResponse({ status: response.status, body: data }, {
        provider: { id: provider.id, name: provider.name }, model, requestType
      });
      if (rewritten !== undefined && rewritten !== null) data = rewritten;
    } catch (error) {
      Logger.warn(`[Bridge] upstreamResponse 钩子异常: ${error.message}`);
    }
  }
  const irResponse = bridgeProxy.decodeUpstreamResponse(format, data);
  geminiSignatures.rememberBlocks(irResponse.message?.blocks);
  scrubPromptFromBlocks(irResponse.message?.blocks, scrubPrompt);
  if (options.clientResponseId) irResponse.id = options.clientResponseId;
  if (!irResponse.model) irResponse.model = model;
  if (clientDialect === 'gemini' && !irResponse.id) irResponse.id = `resp_${Date.now().toString(36)}`;
  if (clientDialect === 'interactions') {
    irResponse.id = options.clientResponseId || irResponse.id || interactionStore.newInteractionId();
    irResponse.created = new Date().toISOString();
    irResponse.updated = irResponse.created;
  }
  const recordedContent = irText(irResponse.message?.blocks);
  const recordedIrResponse = structuredClone(irResponse);
  const normalized = bridgeTokenUsage(irResponse.usage);
  forwardUpstreamHeaders(res, response.headers);
  try {
    await finalizeJsonSignature(req, res, 'ir', irResponse, {
      model,
      normalized,
      providerName: provider.name,
      provider
    });
  } catch (e) {
    Logger.warn(`[Bridge] 签名生成失败: ${e.message}`);
  }
  const out = protocolBridge.encodeResponse(clientDialect, irResponse);
  const metrics = attempt.finish({
    promptTokens: normalized.promptTokens,
    completionTokens: normalized.completionTokens,
    completed: true
  });
  const result = {
    ...normalized,
    content: recordedContent,
    metrics,
    response: out,
    irResponse: recordedIrResponse
  };
  if (options.beforeSuccess) await options.beforeSuccess(result);
  let finalOut = out;
  if (typeof pluginHooks !== 'undefined' && pluginHooks && typeof pluginHooks.hasSubscribers === 'function' && pluginHooks.hasSubscribers('gateway:finalResponse') && typeof pluginHooks.applyFinalResponseHeaders === 'function') {
    const replaced = await pluginHooks.applyFinalResponseHeaders(res, { provider: { id: provider.id, name: provider.name }, model, requestType }, out);
    if (replaced && typeof replaced === 'object') finalOut = replaced;
  }
  res.json(finalOut);
  return result;
}

async function streamBridgeAsClient({ response, upstreamFormat, clientDialect, req, res, id, model, alt, provider, beforeSuccess }) {
  const downstream = requestLifecycle.watchResponseStream(res, req._requestLifecycle?.signal);
  const { signal } = downstream;
  try {
    const write = async data => {
      signal.throwIfAborted();
      if (res.write(data) === false) await requestLifecycle.waitForResponseDrain(res, signal);
      signal.throwIfAborted();
    };
    const writer = createStreamWriter(clientDialect, { model, id, alt, write });
    const result = await relayBridgeStream({
      response, format: upstreamFormat, req, body: req.body, model, provider, scrubPrompt: req.apiUser?.injectPrompt, writer, signal, beforeSuccess, requestType: clientDialect,
    });
    return { ...result, interactionSteps: writer.getSteps?.() };
  } finally {
    downstream.dispose();
  }
}

module.exports = {
  proxyViaBridge,
  streamBridgeAsClient,
};
