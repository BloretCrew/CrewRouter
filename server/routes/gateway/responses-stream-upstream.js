'use strict';

const Logger = require('../../logger');
const pluginHooks = require('../../plugins/hooks');
const protocolBridge = require('../../protocol/bridge');
const bridgeProxy = require('../../gateway/bridge-proxy');
const { endpointCandidatesFor, makeEndpointProvider } = require('../../utils/provider-endpoints');
const providerExtensionRegistry = require('../../utils/provider-extension-registry');
const { getRequestMetrics } = require('../../utils/request-metrics');
const { filterResponsesLiteHeader } = require('../../utils/responses-compat');
const { prepareUpstreamJsonBody } = require('../../utils/upstream-body-metadata');
const { applyRouteParameters, routeServiceTier } = require('./route-parameters');
const { buildUpstreamHeaders } = require('./auth');
const { buildNativeResponsesBody } = require('./formats-responses');
const { fetchWithModelIdentity } = require('./identity');
const { beginEndpointAttempt, discardEndpointErrorForFallback, getEffectiveApiKey, shouldFallbackEndpoint } = require('./key-fallback');
const { UPSTREAM_STREAM_TIMEOUT } = require('./upstream');

async function openResponsesUpstreamStream({ req, res, provider, upstreamModel, modelConfig, body, chatBody, routeParameters, agent }) {
  const streamCandidates = endpointCandidatesFor(provider, 'responses');
  const providerWithKey = { ...provider, api_key: await getEffectiveApiKey(provider) };
  const payloadByFormat = new Map();
  let decodedChatBody;
  for (let ei = 0; ei < streamCandidates.length; ei++) {
    const endpoint = streamCandidates[ei];
    const endpointProvider = makeEndpointProvider(providerWithKey, endpoint);
    const hasMoreEndpoints = ei < streamCandidates.length - 1;
    beginEndpointAttempt(req, provider, endpoint, ei, streamCandidates.length, 'responses');
    const { url, format } = bridgeProxy.buildUpstreamEndpoint(endpointProvider, upstreamModel, { stream: true });
    const isNative = format === 'responses';
    if (!payloadByFormat.has(format)) {
      let payload = chatBody;
      if (isNative) {
        payload = buildNativeResponsesBody(body, upstreamModel, modelConfig.forward_reasoning_effort);
        if (!payload.input) return { invalidInput: true };
      } else if (format !== 'openai' || providerExtensionRegistry.isRegisteredFormat(format)) {
        decodedChatBody ??= protocolBridge.decodeRequest('openai', chatBody);
        payload = bridgeProxy.buildUpstreamPayload(endpointProvider, decodedChatBody, { stream: true });
      } else if (upstreamModel === 'gpt-6-luna' && payload.tools?.length) {
        payload = { ...payload, reasoning_effort: 'none' };
      }
      const routeHeaders = {};
      payload = applyRouteParameters(payload, routeHeaders, routeParameters, format, upstreamModel);
      payloadByFormat.set(format, {
        ...prepareUpstreamJsonBody(payload), reasoning: payload.reasoning, routeHeaders,
        serviceTier: routeServiceTier(payload, format),
      });
    }
    const { text: payloadText, metadata: bodyMetadata, reasoning: upstreamReasoning, serviceTier, routeHeaders } = payloadByFormat.get(format);
    const headers = buildUpstreamHeaders(endpointProvider, req, {
      'Content-Type': 'application/json',
      ...(format === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}),
    }, format);
    if (routeHeaders['anthropic-beta']) {
      const betas = [headers['anthropic-beta'], routeHeaders['anthropic-beta']].filter(Boolean).join(', ');
      headers['anthropic-beta'] = [...new Set(betas.split(',').map(value => value.trim()))].join(', ');
    }
    if (endpointProvider.api_key) Object.assign(headers, bridgeProxy.providerAuthHeaders(endpointProvider));
    if (isNative) filterResponsesLiteHeader(headers, format, { reasoning: upstreamReasoning });
    const streamAttempt = getRequestMetrics(req).beginAttempt({
      stream: true, model: upstreamModel, providerId: endpointProvider.id, format,
      serviceTier: isNative || routeParameters?.settings.fast ? serviceTier : undefined,
    });
    let requestUrl = url;
    let requestHeaders = headers;
    let requestPayloadText = payloadText;
    let requestBodyMetadata = bodyMetadata;
    if (pluginHooks.hasSubscribers('gateway:beforeUpstream')) {
      const originalPayload = { url, headers: { ...headers }, bodyText: payloadText, model: upstreamModel, provider: endpointProvider?.id || null, providerId: endpointProvider?.id || null };
      const out = await pluginHooks.applyBeforeUpstream(originalPayload, {
        provider: { id: endpointProvider.id, name: endpointProvider.name, format: endpointProvider.format || format },
        model: upstreamModel, requestType: 'responses'
      }, { authorizedModel: upstreamModel, authorizedProviderId: endpointProvider?.id || null });
      if (out?.changed && out.override) {
        requestUrl = out.override.url || requestUrl;
        requestHeaders = out.override.headers || requestHeaders;
        requestPayloadText = out.override.bodyText ?? requestPayloadText;
        requestBodyMetadata = out.override.bodyMetadata || requestBodyMetadata;
      }
    }
    let response;
    try {
      response = await fetchWithModelIdentity(requestUrl, {
        quotaProvider: endpointProvider, quotaKey: endpointProvider.api_key,
        method: 'POST', headers: requestHeaders, body: requestPayloadText,
        signal: AbortSignal.timeout(UPSTREAM_STREAM_TIMEOUT),
        agent,
        requestContext: req._upstreamAttemptContext
      }, requestBodyMetadata);
    } catch (error) {
      if (shouldFallbackEndpoint({ error, req, res, hasMore: hasMoreEndpoints })) {
        Logger.warn(`[EndpointFallback] provider=${provider.id} responses-stream endpoint=${ei + 1}/${streamCandidates.length} 异常，切换下一端点: ${error.message}`);
        continue;
      }
      throw error;
    }
    if (response.ok) return { response, selectedProvider: endpointProvider, streamAttempt };
    if (await discardEndpointErrorForFallback(response, req, res, hasMoreEndpoints)) {
      Logger.warn(`[EndpointFallback] provider=${provider.id} responses-stream endpoint=${ei + 1}/${streamCandidates.length} status=${response.status}，切换下一端点`);
      continue;
    }
    const streamErrText = await response.text().catch(() => '');
    return { response, selectedProvider: endpointProvider, streamErrText };
  }
  throw new Error('Upstream request failed: no response');
}

module.exports = { openResponsesUpstreamStream };
