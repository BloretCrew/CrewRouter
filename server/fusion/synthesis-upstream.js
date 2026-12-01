'use strict';

const Logger = require('../logger');
const { quotaFetch } = require('../utils/quota-request-context');
const { combineAbortSignals, releaseCombinedAbortSignal } = require('../utils/request-lifecycle');
const { createFusionClientStream } = require('./client-stream');
const { buildAnthropicRequestBody } = require('./request-body');
const { buildAuthHeaders } = require('../utils/request-policy');
const { upstreamUrl } = require('../utils/url-validator');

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


async function openSynthesisStream(format, baseUrl, provider, model, messages, options, signal) {
  signal.throwIfAborted();
  const anthropic = format === 'anthropic';
  const url = upstreamUrl(baseUrl, anthropic ? '/messages' : '/chat/completions');
  const headers = anthropic
    ? { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': provider.api_key || '' }
    : { 'Content-Type': 'application/json', ...buildAuthHeaders('openai', provider.api_key) };
  const body = anthropic
    ? buildAnthropicRequestBody(model, messages, options, true)
    : buildOpenAISynthesisBody(model, messages, options);
  Logger.info(`[Synthesizer] 调用上游 ${format}: url=${url}, model=${model}`);
  const response = await quotaFetch(url, {
    quotaProvider: provider,
    quotaModel: provider._quotaModel,
    quotaKey: provider.api_key,
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal
  });

  if (!response.ok) {
    const err = await response.text();
    signal.throwIfAborted();
    throw new Error(`上游调用失败: ${response.status} - ${err}`);
  }
  return response.body.getReader();
}

async function withSynthesisStream(format, baseUrl, provider, model, messages, res, options, consume) {
  const ownedClient = options.clientStream ? null : createFusionClientStream(res, res.req, options.signal);
  const client = options.clientStream || ownedClient;
  const signal = combineAbortSignals(client.signal, AbortSignal.timeout(300000));
  const relay = {
    signal,
    isClosed: () => signal.aborted || client.isClosed(),
    assertConnected() {
      signal.throwIfAborted();
      client.assertConnected();
    },
    write: wire => client.write(wire, signal)
  };
  try {
    const reader = await openSynthesisStream(format, baseUrl, provider, model, messages, options, signal);
    return await consume(reader, relay);
  } finally {
    releaseCombinedAbortSignal(signal);
    ownedClient?.dispose();
  }
}

module.exports = { withSynthesisStream };
