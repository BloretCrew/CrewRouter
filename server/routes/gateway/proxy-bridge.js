'use strict';

// 网关实现：proxyViaBridge, streamBridgeAsClient

const Logger = require('../../logger');
const {
  resolveSignatureConfig,
  preloadSignatureData,
  finalizeJsonSignature,
  finalizeStreamSignature
} = require('../../utils/api-signature');
const { canAppendStreamSignature } = require('../../utils/api-signature');
const proxyPool = require('../../proxy-pool');
const { createRequestLifecycle, combineAbortSignals, waitForResponseDrain } = require('../../utils/request-lifecycle');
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
const { UPSTREAM_STREAM_TIMEOUT, UPSTREAM_TIMEOUT, isRetryableUpstreamStatus, respondProxyError } = require('./upstream');

async function startBridgeStream(response, ...writers) {
  try {
    for (const writer of writers) await writer?.start?.();
  } catch (error) {
    try { await response.body?.cancel(); } finally { throw error; }
  }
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
  const upstreamBody = bridgeProxy.buildUpstreamPayload(provider, ir, { stream });
  const endpoint = bridgeProxy.buildUpstreamEndpoint(provider, model, { stream, action: options.upstreamAction });
  const headers = buildUpstreamHeaders(provider, req, { 'Content-Type': 'application/json' }, format);
  Object.assign(headers, bridgeProxy.providerAuthHeaders(provider));
  if (format === 'anthropic' && !headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01';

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
      body: JSON.stringify(upstreamBody),
      signal: combineAbortSignals(
        AbortSignal.timeout(stream ? UPSTREAM_STREAM_TIMEOUT : UPSTREAM_TIMEOUT),
        req._requestLifecycle?.signal,
        req._interactionController?.signal
      ),
      agent: proxyInfo?.agent,
      requestContext: req._upstreamAttemptContext
    });
  } catch (error) {
    try { attempt.finish({ completed: false }); } catch { /* ignore */ }
    throw error;
  }

  if (!response) {
    return respondProxyError(res, 502, clientErrorBody(clientDialect, 502, 'Upstream request failed: no response'), {
      suppressErrorResponse, retryable: false
    });
  }

  if (!response.ok) {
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
    if (clientDialect === 'gemini' && alt === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
    } else {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    }
    res.setHeader('Cache-Control', 'no-cache, no-store');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    forwardUpstreamHeaders(res, response.headers);
    res.setHeader('Content-Type', clientDialect === 'gemini' && alt === 'json'
      ? 'application/json; charset=utf-8'
      : 'text/event-stream; charset=utf-8');
    res.flushHeaders();

    const signal = req._requestLifecycle?.signal;
    const clientClosed = () => signal?.aborted || res.destroyed || res.writableEnded || res.writableFinished;
    const writeWithDrain = async data => {
      if (clientClosed() || !res.write(data)) await waitForResponseDrain(res, signal);
    };
    const writer = createStreamWriter(clientDialect, {
      model,
      id: options.clientResponseId,
      alt,
      write: writeWithDrain
    });
    let lastUsage;
    let lastFinish;
    let content = '';
    const historyWriter = clientDialect === 'interactions'
      ? createStreamWriter('interactions', { model, id: options.clientResponseId, write: async () => {} }) : null;
    const mayAppendSignature = canAppendStreamSignature(req, body);
    const trailingEvents = [];
    let hasToolCalls = false;
    try {
      await startBridgeStream(response, writer, historyWriter);
      for await (const event of bridgeProxy.readUpstreamEvents(response, format, { signal })) {
        geminiSignatures.rememberBlocks(event.delta?.blocks);
        scrubPromptFromBlocks(event.delta?.blocks, scrubPrompt);
        if (historyWriter) await historyWriter.push(structuredClone(event));
        if (event.usage) lastUsage = event.usage;
        if (event.finishReason) lastFinish = event.finishReason;
        const blocks = event.delta?.blocks || [];
        for (const block of blocks) {
          const single = { delta: { ...event.delta, blocks: [block] } };
          if (block.type === 'text' && block.text) {
            if (trailingEvents.length) {
              for (const pending of trailingEvents) await writer.push(pending);
              trailingEvents.length = 0;
            }
            content += block.text;
            await writer.push(single);
          } else {
            if (block.type && /tool/i.test(block.type)) hasToolCalls = true;
            if (mayAppendSignature && content.length > 0) trailingEvents.push(single);
            else await writer.push(single);
          }
        }
        const metadata = { ...event, delta: event.delta ? { ...event.delta, blocks: [] } : undefined };
        if (trailingEvents.length) trailingEvents.push(metadata);
        else await writer.push(metadata);
      }
      if (historyWriter) await historyWriter.end({ finishReason: lastFinish || 'stop', usage: lastUsage });
      try {
        await finalizeStreamSignature(req, {
          model,
          normalized: {
            promptTokens: lastUsage?.inputTokens || 0,
            completionTokens: lastUsage?.outputTokens || 0,
            cachedTokens: lastUsage?.cachedInputTokens || 0
          },
          providerName: provider.name,
          provider
        }, {
          format: 'ir',
          requestBody: body,
          hasTextContent: content.length > 0,
          hasToolCalls,
          finishReason: lastFinish,
          emitText: async text => {
            await writer.push({ delta: { blocks: [{ type: 'text', text }] } });
          }
        });
      } catch (e) {
        Logger.warn(`[Bridge] 签名生成失败: ${e.message}`);
      }
      for (const event of trailingEvents) await writer.push(event);
      await writer.end({ finishReason: lastFinish || 'stop', usage: lastUsage });
    } catch (error) {
      Logger.warn(`[Bridge] stream error: ${error.message}`);
      attempt.finish({ completed: false });
      if (!clientClosed()) {
        try { await writer.error(error); } catch { /* ignore */ }
      }
      throw error;
    } finally {
      if (!res.destroyed && !res.writableEnded) res.end();
    }
    const usage = lastUsage || writer.getUsage() || {};
    const metrics = attempt.finish({
      promptTokens: usage.inputTokens || 0,
      completionTokens: usage.outputTokens || 0,
      completed: true
    });
    return {
      promptTokens: usage.inputTokens || 0,
      completionTokens: usage.outputTokens || 0,
      cachedTokens: usage.cachedInputTokens || 0,
      content,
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
  forwardUpstreamHeaders(res, response.headers);
  try {
    await finalizeJsonSignature(req, res, 'ir', irResponse, {
      model,
      normalized: {
        promptTokens: irResponse.usage?.inputTokens || 0,
        completionTokens: irResponse.usage?.outputTokens || 0,
        cachedTokens: irResponse.usage?.cachedInputTokens || 0
      },
      providerName: provider.name,
      provider
    });
  } catch (e) {
    Logger.warn(`[Bridge] 签名生成失败: ${e.message}`);
  }
  const out = protocolBridge.encodeResponse(clientDialect, irResponse);
  res.json(out);
  const usage = irResponse.usage || {};
  const metrics = attempt.finish({
    promptTokens: usage.inputTokens || 0,
    completionTokens: usage.outputTokens || 0,
    completed: true
  });
  return {
    promptTokens: usage.inputTokens || 0,
    completionTokens: usage.outputTokens || 0,
    cachedTokens: usage.cachedInputTokens || 0,
    content: recordedContent,
    metrics,
    response: out,
    irResponse: recordedIrResponse
  };
}

async function streamBridgeAsClient({ response, upstreamFormat, clientDialect, req, res, id, model, write, alt, provider }) {
  const writer = createStreamWriter(clientDialect, { model, id, alt, write });
  let usage;
  let finishReason;
  let content = '';
  let hasToolCalls = false;
  await startBridgeStream(response, writer);
  for await (const event of bridgeProxy.readUpstreamEvents(response, upstreamFormat, { signal: req._requestLifecycle?.signal })) {
    geminiSignatures.rememberBlocks(event.delta?.blocks);
    scrubPromptFromBlocks(event.delta?.blocks, req.apiUser?.injectPrompt);
    for (const block of event.delta?.blocks || []) {
      if (block.type === 'text') content += block.text || '';
      else if (block.type && /tool/i.test(block.type)) hasToolCalls = true;
    }
    if (event.usage) usage = event.usage;
    if (event.finishReason) finishReason = event.finishReason;
    await writer.push(event);
  }
  try {
    await finalizeStreamSignature(req, {
      model,
      normalized: {
        promptTokens: usage?.inputTokens || 0,
        completionTokens: usage?.outputTokens || 0,
        cachedTokens: usage?.cachedInputTokens || 0
      },
      providerName: provider?.name,
      provider
    }, {
      format: 'ir',
      requestBody: req.body,
      hasTextContent: content.length > 0,
      hasToolCalls,
      finishReason,
      emitText: async text => {
        await writer.push({ delta: { blocks: [{ type: 'text', text }] } });
      }
    });
  } catch (e) {
    Logger.warn(`[Bridge] 签名生成失败: ${e.message}`);
  }
  await writer.end({ finishReason: finishReason || 'stop', usage });
  return {
    promptTokens: usage?.inputTokens || 0,
    completionTokens: usage?.outputTokens || 0,
    cachedTokens: usage?.cachedInputTokens || 0,
    content,
    interactionSteps: writer.getSteps ? writer.getSteps() : undefined
  };
}

module.exports = {
  proxyViaBridge,
  streamBridgeAsClient,
};
