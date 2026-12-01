'use strict';

const Logger = require('../logger');
const { combineAbortSignals, releaseCombinedAbortSignal } = require('../utils/request-lifecycle');
const { watchClientStreamReader } = require('../utils/stream-reader-cleanup');
const { createFusionClientStream } = require('./client-stream');
const { buildAnthropicRequestBody } = require('./request-body');
const { sendFusionRequest } = require('./upstream-transport');

function buildOpenAISynthesisBody(model, messages, options) {
  const body = {
    model,
    messages,
    temperature: options.temperature || 0.7,
    max_tokens: options.max_tokens || 4096,
    stream: true,
    stream_options: { include_usage: true }
  };
  if (options.tools) body.tools = options.tools;
  if (options.tool_choice) body.tool_choice = options.tool_choice;
  if (options.response_format) body.response_format = options.response_format;
  return body;
}

async function openSynthesisResponse(format, baseUrl, provider, model, messages, options, signal) {
  const body = format === 'anthropic'
    ? buildAnthropicRequestBody(model, messages, options, true)
    : buildOpenAISynthesisBody(model, messages, options);
  Logger.info(`[Synthesizer] 调用上游 ${format}: model=${model}`);
  const response = await sendFusionRequest(baseUrl, provider, body, options.requestContext, signal);

  if (!response.ok) {
    const err = await response.text();
    signal.throwIfAborted();
    throw new Error(`上游调用失败: ${response.status} - ${err}`);
  }
  return response;
}

async function withSynthesisStream(format, baseUrl, provider, model, messages, res, options, consume) {
  const ownedClient = options.clientStream ? null : createFusionClientStream(res, res.req, options.signal);
  const client = options.clientStream || ownedClient;
  const signal = combineAbortSignals(client.signal, options.requestContext?.signal, AbortSignal.timeout(300000));
  try {
    const response = await openSynthesisResponse(format, baseUrl, provider, model, messages, options, signal);
    const reader = response.body.getReader();
    const upstream = watchClientStreamReader(reader, res, signal);
    let completed = false;
    const relay = {
      isClosed: () => signal.aborted || client.isClosed(),
      assertConnected() {
        signal.throwIfAborted();
        client.assertConnected();
      },
      write: wire => client.write(wire, signal),
      observeQuotaFrame: response.observeQuotaFrame,
      async completeUpstream() {
        await upstream.close();
        relay.assertConnected();
        completed = true;
        await response.finishQuotaAttempt?.(true);
      }
    };
    try {
      return await consume(reader, relay, response.quotaAttempt);
    } catch (error) {
      if (!completed && !relay.isClosed()) void response.finishQuotaAttempt?.(false);
      throw error;
    } finally {
      await upstream.close();
    }
  } finally {
    releaseCombinedAbortSignal(signal);
    ownedClient?.dispose();
  }
}

module.exports = { withSynthesisStream };
