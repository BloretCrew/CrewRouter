'use strict';

// 网关实现：geminiModelResource, listGeminiModels, parseGeminiModelAction, handleGeminiModels, handleGeminiModelGet, estimateGeminiCount, handleGeminiCountTokens, handleGeminiGenerateContent

const { pool } = require('../../models/database');
const Logger = require('../../logger');
const pluginHooks = require('../../plugins/hooks');
const { endpointCandidatesFor } = require('../../utils/provider-endpoints');
const protocolBridge = require('../../protocol/bridge');
const bridgeProxy = require('../../gateway/bridge-proxy');
const googleError = require('../../utils/google-error');
const swallowImages = require('../../utils/swallow-images');
const { prepareUpstreamJsonBody } = require('../../utils/upstream-body-metadata');

const { buildUpstreamHeaders } = require('./auth');
const { runBridgeModelQueue } = require('./bridge-usage');
const { collectDiscoverableKeyModels } = require('./handler-chat');
const { fetchWithModelIdentity } = require('./identity');
const { discardEndpointErrorForFallback, runWithEndpointFallback } = require('./key-fallback');
const { refreshApiUserForRequest, resolveModelQueueForRequest, recordRequestModelBindingUse } = require('./model-queue');
const { resolveRequestModelQueue } = require('./model-resolution');
const { getModelConfig, getProviderForRequest } = require('./providers');
const { UPSTREAM_TIMEOUT, forwardUpstreamRetryAfter, isProxyErrorResult } = require('./upstream');

function geminiModelResource(id) {
  const raw = String(id || '').replace(/^models\//, '');
  return {
    name: `models/${raw}`,
    baseModelId: raw,
    version: '001',
    displayName: raw,
    description: 'CrewRouter model binding',
    inputTokenLimit: 1048576,
    outputTokenLimit: 65536,
    supportedGenerationMethods: ['generateContent', 'streamGenerateContent', 'countTokens']
  };
}

async function listGeminiModels(req) {
  if (req.apiUser?.oauthAuthorizationId != null) {
    const { resolveEffectiveSetting } = require('../../utils/oauth-app-models');
    const setting = await resolveEffectiveSetting(pool, req.apiUser.userId, req.apiUser.oauthClientId, req.apiUser.oauthAuthorizationId);
    const bound = [...new Set([...(setting?.model_ids || []), ...Object.values(setting?.harness_models || {})].filter(Boolean))];
    const allowed = bound.length
      ? await require('../../utils/resolved-model-access').getAuthorizedModelInputs(pool, req.apiUser.userId, bound)
      : new Set();
    const ids = bound.filter(id => allowed.has(id));
    return ids.map(geminiModelResource);
  }
  let ids = (collectDiscoverableKeyModels(req.apiUser) || []).map(entry => entry.id);
  if (!ids.length) {
    try {
      const result = await pool.query("SELECT value FROM settings WHERE key = 'model_list'");
      const configured = result.rows[0]?.value;
      ids = Array.isArray(configured) ? configured.slice() : ['crew-router'];
    } catch {
      ids = ['crew-router'];
    }
  }
  const unique = [...new Set(ids.map(id => String(id || '').trim()).filter(Boolean))];
  if (pluginHooks.hasSubscribers('models:list')) {
    try {
      const out = await pluginHooks.apply('models:list', {
        models: unique.map(id => ({ id, object: 'model', owned_by: 'crewrouter' }))
      }, { requestType: 'gemini' });
      if (Array.isArray(out?.models)) ids = out.models.map(model => model.id).filter(Boolean);
    } catch (error) {
      Logger.warn('[Gemini models:list] 钩子异常:', error.message);
    }
  }
  const finalIds = [...new Set((Array.isArray(ids) ? ids : unique).map(id => String(id || '').trim()).filter(Boolean))];
  return finalIds.map(geminiModelResource);
}

function parseGeminiModelAction(req) {
  const raw = String(req.params[0] || '').replace(/^\/+/, '');
  let decoded = raw;
  try { decoded = decodeURIComponent(raw); } catch { /* keep raw */ }
  const colon = decoded.lastIndexOf(':');
  if (colon === -1) return { model: decoded, action: '' };
  return { model: decoded.slice(0, colon), action: decoded.slice(colon + 1) };
}

async function handleGeminiModels(req, res) {
  try {
    const models = await listGeminiModels(req);
    return res.json({ models });
  } catch (error) {
    Logger.error('[Gemini/models] 错误:', error);
    return googleError.sendGoogleError(res, 500, 'Internal error');
  }
}

async function handleGeminiModelGet(req, res) {
  try {
    const raw = String(req.params[0] || '').replace(/^\/+/, '');
    let decodedRaw = raw;
    try { decodedRaw = decodeURIComponent(raw); } catch { /* keep raw */ }
    const id = decodedRaw.replace(/^models\//, '');
    const models = await listGeminiModels(req);
    const model = models.find(item => item.baseModelId === id || item.name === `models/${id}`);
    if (!model) return googleError.sendGoogleError(res, 404, `Model '${id}' not found`, { reason: 'NOT_FOUND' });
    return res.json(model);
  } catch (error) {
    Logger.error('[Gemini/models/:id] 错误:', error);
    return googleError.sendGoogleError(res, 500, 'Internal error');
  }
}

function estimateGeminiCount(ir) {
  let tokens = 0;
  for (const message of ir.messages || []) {
    for (const block of message.blocks || []) {
      if (block.type === 'text' || block.type === 'thinking') {
        const text = block.text || block.thinking || '';
        let ascii = 0;
        let nonAscii = 0;
        for (const char of text) {
          if (char.charCodeAt(0) < 128) ascii += 1;
          else nonAscii += 1;
        }
        tokens += Math.ceil(ascii / 4 + nonAscii);
      } else if (block.type === 'media' || block.type === 'image') {
        tokens += 258;
      }
    }
  }
  tokens += Math.ceil(JSON.stringify(ir.tools || []).length / 4);
  return Math.max(1, tokens);
}

async function proxyGeminiCountTokens(req, res, provider, upstreamModel) {
  const { text, metadata: bodyMetadata } = prepareUpstreamJsonBody(req.body || {});
  const result = await runWithEndpointFallback(provider, req, res, false, 'gemini', async (endpointProvider, { hasMoreEndpoints }) => {
    const { url } = bridgeProxy.buildUpstreamEndpoint(endpointProvider, upstreamModel, { action: 'countTokens' });
    let headers = buildUpstreamHeaders(endpointProvider, req, { 'Content-Type': 'application/json' }, 'gemini');
    Object.assign(headers, bridgeProxy.providerAuthHeaders(endpointProvider));
    let requestUrl = url;
    let requestBodyText = text;
    let requestBodyMetadata = bodyMetadata;
    if (pluginHooks.hasSubscribers('gateway:beforeUpstream') && typeof pluginHooks.applyBeforeUpstream === 'function') {
      const originalPayload = { url: requestUrl, headers: { ...headers }, bodyText: requestBodyText, model: upstreamModel, provider: endpointProvider?.id || null, providerId: endpointProvider?.id || null };
      try {
        const out = await pluginHooks.applyBeforeUpstream(originalPayload, {
          provider: { id: endpointProvider.id, name: endpointProvider.name, format: endpointProvider.format || 'gemini' },
          model: upstreamModel, requestType: 'gemini/countTokens'
        }, { authorizedModel: upstreamModel, authorizedProviderId: endpointProvider?.id || null });
        if (out?.changed && out.override) {
          requestUrl = out.override.url || requestUrl;
          headers = out.override.headers || headers;
          requestBodyText = out.override.bodyText ?? requestBodyText;
          requestBodyMetadata = out.override.bodyMetadata || requestBodyMetadata;
        }
      } catch (hookErr) {
        if (hookErr?.code && String(hookErr.code).startsWith('plugin_')) {
          return { __proxyError: true, status: hookErr.status || 400, body: googleError.googleErrorBody(hookErr.status || 400, hookErr.message, { reason: 'INVALID_ARGUMENT' }), retryable: false };
        }
        Logger.warn(`[Gemini countTokens beforeUpstream] 钩子失败: ${hookErr.message}`);
      }
    }
    const response = await fetchWithModelIdentity(requestUrl, {
      quotaProvider: endpointProvider,
      quotaKey: endpointProvider.api_key,
      method: 'POST',
      headers,
      body: requestBodyText,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT),
      requestContext: req._upstreamAttemptContext
    }, requestBodyMetadata);
    if (response.ok) {
      let data = await response.json();
      if (pluginHooks.hasSubscribers('gateway:upstreamResponse') && typeof pluginHooks.applyUpstreamResponse === 'function') {
        const rewritten = await pluginHooks.applyUpstreamResponse({ status: response.status, body: data }, {
          provider: { id: endpointProvider.id, name: endpointProvider.name }, model: upstreamModel, requestType: 'gemini/countTokens'
        });
        if (rewritten !== undefined && rewritten !== null) data = rewritten;
      }
      return { body: data, provider: endpointProvider };
    }
    const fallback = await discardEndpointErrorForFallback(response, req, res, hasMoreEndpoints, 'gemini');
    if (fallback) return fallback;
    const errorText = await response.text().catch(() => '');
    let errorBody = errorText;
    try { errorBody = JSON.parse(errorText); } catch {}
    forwardUpstreamRetryAfter(res, response.status, response);
    return { __proxyError: true, status: response.status, body: googleError.normalizeUpstreamErrorBody('gemini', response.status, errorBody), retryable: false };
  }, endpoint => endpoint.format === 'gemini');
  if (req._upstreamAttemptContext?.signal?.aborted || res.headersSent) return;
  if (isProxyErrorResult(result)) res.status(result.status);
  let finalBody = result.body;
  if (pluginHooks.hasSubscribers('gateway:finalResponse') && typeof pluginHooks.applyFinalResponseHeaders === 'function') {
    const replaced = await pluginHooks.applyFinalResponseHeaders(res, {
      provider: result.provider ? { id: result.provider.id, name: result.provider.name } : { id: provider?.id || null, name: provider?.name || null },
      model: upstreamModel, requestType: 'gemini/countTokens'
    }, finalBody);
    if (replaced && typeof replaced === 'object') finalBody = replaced;
  }
  return res.json(finalBody);
}

async function handleGeminiCountTokens(req, res) {
  if (!await refreshApiUserForRequest(req, res)) return;
  try {
    if (pluginHooks.hasSubscribers('gateway:requestReceived')) {
      const out = await pluginHooks.apply('gateway:requestReceived', { body: req.body }, { model: req.params?.[0] || req.body?.model || null, requestType: 'gemini/countTokens' });
      if (out?.shortCircuit) return res.status(out.status || 200).json(out.body ?? {});
      if (out?.body !== undefined) req.body = out.body;
    }
    const requestExtensions = await require('./plugin-pipeline').applyGatewayRequestExtensions(req, { model: req.params?.[0] || req.body?.model || null, requestType: 'gemini/countTokens' });
    if (requestExtensions?.blocked) {
      for (const [header, value] of Object.entries(requestExtensions.headers || {})) { try { res.setHeader(header, value); } catch {} }
      return res.status(requestExtensions.status || 400).json(requestExtensions.body ?? {});
    }
    const resolved = await resolveRequestModelQueue({ ...req, body: req.body?.generateContentRequest || req.body }, req.apiUser, { requestType: 'gemini' });
    const queueModelId = resolved.queue[0];
    if (resolved.mappingDenied) {
      return googleError.sendGoogleError(res, 403, `Mapped target for request model '${resolved.requestModelName}' is no longer authorized.`, { reason: 'PERMISSION_DENIED' });
    }
    if (req.apiUser.modelAuthorization?.deniedModelIds?.length) {
      return googleError.sendGoogleError(res, 403, 'One or more API Key model bindings are no longer authorized.', { reason: 'PERMISSION_DENIED' });
    }
    if (!queueModelId) {
      return googleError.sendGoogleError(res, 400, 'No model selected. Please select a model from the model library first.', { reason: 'INVALID_ARGUMENT' });
    }
    const modelConfig = await getModelConfig(queueModelId, req.apiUser.userId);
    req._upstreamAttemptContext.quotaModel = modelConfig || null;
    const provider = modelConfig ? await getProviderForRequest(modelConfig.provider) : null;
    if (provider && endpointCandidatesFor(provider, 'gemini').some(endpoint => endpoint.format === 'gemini')) {
      recordRequestModelBindingUse(req.apiUser, resolved);
      return await proxyGeminiCountTokens(req, res, provider, modelConfig.upstream_model_id || modelConfig.id);
    }
    if (!modelConfig || !provider) {
      return googleError.sendGoogleError(res, 404, 'Model or provider not configured', { reason: 'NOT_FOUND' });
    }
    const ir = protocolBridge.decodeRequest('gemini', {
      ...(req.body?.generateContentRequest || req.body || {}),
      model: queueModelId
    });
    const totalTokens = estimateGeminiCount(ir);
    return res.json({
      totalTokens,
      promptTokensDetails: [{ modality: 'TEXT', tokenCount: totalTokens }]
    });
  } catch (error) {
    if (req._upstreamAttemptContext?.signal?.aborted) return;
    Logger.error('[Gemini/countTokens] 错误:', error);
    return googleError.sendGoogleError(res, 500, 'Internal error');
  }
}

async function handleGeminiGenerateContent(req, res, action) {
  if (!await refreshApiUserForRequest(req, res)) return;
  const parsed = parseGeminiModelAction(req);
  const requestedModel = parsed.model || req.body?.model;
  if (!Object.prototype.hasOwnProperty.call(req, '_requestedModel')) req._requestedModel = requestedModel;
  req._upstreamAttemptContext = { ...req._upstreamAttemptContext, signal: req._requestLifecycle?.signal, requestedModel };
  if (pluginHooks.hasSubscribers('gateway:requestReceived')) {
    const out = await pluginHooks.apply('gateway:requestReceived', { body: req.body }, { model: requestedModel || null, requestType: 'gemini' });
    if (out?.shortCircuit) return res.status(out.status || 200).json(out.body ?? {});
    if (out?.body !== undefined) req.body = out.body;
  }
  const requestExtensions = await require('./plugin-pipeline').applyGatewayRequestExtensions(req, { model: requestedModel || null, requestType: 'gemini' });
  if (requestExtensions?.blocked) {
    for (const [header, value] of Object.entries(requestExtensions.headers || {})) { try { res.setHeader(header, value); } catch {} }
    return res.status(requestExtensions.status || 400).json(requestExtensions.body ?? {});
  }
  const shortcutEntry = await require('./shortcut-entry').applyShortcutEntry(req, res, { protocol: 'gemini', requestType: 'gemini', requestedModel });
  if (shortcutEntry.handled) return;
  if (req.apiUser?.swallowImages) {
    const stripped = swallowImages.applySwallowImagesToGeminiBody(req.body);
    if (stripped > 0) {
      Logger.info(`[吞图] 已剥离图片: key=${req.apiUser.keyName || req.apiUser.keyId}, parts=${stripped}, path=${req.path}`);
    }
  }
  // 隐私脱敏：把提示词里的密钥、密码、邮箱等替换为占位符，响应中自动还原；失败时拦截（fail-closed）
  if (!await require('../../utils/masking/request').applyMaskingOrRespond(req, res, 'gemini')) return;
  const stream = action === 'streamGenerateContent';
  if (action !== 'generateContent' && action !== 'streamGenerateContent') {
    return googleError.sendGoogleError(res, 400, `Unsupported model method: ${action}`, { reason: 'INVALID_ARGUMENT' });
  }
  const alt = req.query?.alt === undefined ? 'json' : String(req.query.alt);
  if (stream && !['sse', 'json'].includes(alt)) {
    return googleError.sendGoogleError(res, 400, "alt must be 'sse' or 'json'", { reason: 'INVALID_ARGUMENT' });
  }
  await runBridgeModelQueue({
    req,
    res,
    sourceDialect: 'gemini',
    clientDialect: 'gemini',
    body: { ...(req.body || {}), model: requestedModel },
    stream,
    clientAlt: alt,
    requestType: 'gemini'
  });
}

module.exports = {
  geminiModelResource,
  listGeminiModels,
  parseGeminiModelAction,
  handleGeminiModels,
  handleGeminiModelGet,
  estimateGeminiCount,
  handleGeminiCountTokens,
  handleGeminiGenerateContent,
};
