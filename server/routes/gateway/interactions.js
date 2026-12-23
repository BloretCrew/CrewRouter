'use strict';

// 网关实现：normalizeInteractionInputSteps, handleInteractionsCreate, handleInteractionsGet, handleInteractionsDelete, handleInteractionsCancel

const { pool } = require('../../models/database');
const Logger = require('../../logger');
const pluginHooks = require('../../plugins/hooks');
const interactionsCodec = require('../../protocol/interactions');
const interactionStore = require('../../store/gemini-interactions');
const swallowImages = require('../../utils/swallow-images');

const { runBridgeModelQueue, sendBridgeError } = require('./bridge-usage');
const { refreshApiUserForRequest } = require('./model-queue');

function normalizeInteractionInputSteps(input) {
  if (input === undefined || input === null) return [];
  if (typeof input === 'string') return [{ type: 'user_input', content: [{ type: 'text', text: input }] }];
  if (Array.isArray(input)) {
    const allContent = input.length > 0 && input.every(item => item && typeof item === 'object' && interactionsCodec.CONTENT_TYPES.has(item.type));
    if (allContent) return [{ type: 'user_input', content: input }];
    return input;
  }
  if (typeof input === 'object') {
    if (interactionsCodec.CONTENT_TYPES.has(input.type)) return [{ type: 'user_input', content: [input] }];
    if (interactionsCodec.STEP_TYPES.has(input.type)) return [input];
  }
  return [];
}

async function handleInteractionsCreate(req, res) {
  if (!await refreshApiUserForRequest(req, res)) return;
  const requestedModel = req.body?.model;
  if (!Object.prototype.hasOwnProperty.call(req, '_requestedModel')) req._requestedModel = requestedModel;
  req._upstreamAttemptContext = { ...req._upstreamAttemptContext, signal: req._requestLifecycle?.signal, requestedModel };
  if (req.body?.background === true) {
    return sendBridgeError(res, 'interactions', 400, 'background execution is not supported by this gateway', { code: 'unsupported' });
  }
  if (req.body?.agent) {
    return sendBridgeError(res, 'interactions', 400, 'managed agents are not supported by this gateway', { code: 'unsupported' });
  }
  if (pluginHooks.hasSubscribers('gateway:requestReceived')) {
    const out = await pluginHooks.apply('gateway:requestReceived', { body: req.body }, { model: requestedModel || null, requestType: 'interactions' });
    if (out?.shortCircuit) return res.status(out.status || 200).json(out.body ?? {});
    if (out?.body !== undefined) req.body = out.body;
  }
  const requestExtensions = await require('./plugin-pipeline').applyGatewayRequestExtensions(req, { model: requestedModel || null, requestType: 'interactions' });
  if (requestExtensions?.blocked) {
    for (const [header, value] of Object.entries(requestExtensions.headers || {})) { try { res.setHeader(header, value); } catch {} }
    return res.status(requestExtensions.status || 400).json(requestExtensions.body ?? {});
  }
  const shortcutEntry = await require('./shortcut-entry').applyShortcutEntry(req, res, { protocol: 'openai', requestType: 'interactions', requestedModel });
  if (shortcutEntry.handled) return;
  if (req.apiUser?.swallowImages) {
    const stripped = swallowImages.applySwallowImagesToInteractionsBody(req.body);
    if (stripped > 0) {
      Logger.info(`[吞图] 已剥离图片: key=${req.apiUser.keyName || req.apiUser.keyId}, path=${req.path}`);
    }
  }
  // 隐私脱敏：把提示词里的密钥、密码、邮箱等替换为占位符，响应中自动还原；失败时拦截（fail-closed）
  if (!await require('../../utils/masking/request').applyMaskingOrRespond(req, res, 'interactions')) return;

  let historySteps = [];
  const previousId = req.body?.previous_interaction_id;
  if (previousId) {
    const previous = await interactionStore.getInteraction(previousId, req.apiUser.userId, pool);
    if (!previous) {
      return sendBridgeError(res, 'interactions', 404, `Interaction '${previousId}' not found`, { code: 'not_found' });
    }
    if (previous.status === 'in_progress') {
      return sendBridgeError(res, 'interactions', 409, 'Previous interaction is still in progress', { code: 'failed_precondition' });
    }
    historySteps = [
      ...(Array.isArray(previous.request_steps) ? previous.request_steps : []),
      ...(Array.isArray(previous.response_steps) ? previous.response_steps : [])
    ];
  }
  const requestSteps = normalizeInteractionInputSteps(req.body?.input);
  const bodyForProxy = {
    ...(req.body || {}),
    input: [...historySteps, ...requestSteps]
  };
  delete bodyForProxy.previous_interaction_id;
  const storeEnabled = req.body?.store !== false;
  const clientResponseId = interactionStore.newInteractionId();
  const interactionController = new AbortController();
  const unregisterActive = interactionStore.registerActive(clientResponseId, req.apiUser.userId, interactionController);
  req._interactionController = interactionController;

  let result;
  try {
    result = await runBridgeModelQueue({
    req,
    res,
    sourceDialect: 'interactions',
    clientDialect: 'interactions',
    body: bodyForProxy,
    stream: !!req.body?.stream,
    clientResponseId,
    requestType: 'interactions',
    onSuccess: async ({ result: outcome }) => {
      if (!storeEnabled || !outcome) return;
      const responseSteps = outcome.irResponse?.message
        ? interactionsCodec.blocksToSteps(outcome.irResponse.message.blocks)
        : (outcome.interactionSteps || []);
      const status = outcome.response?.status
        || (responseSteps.some(step => step.type === 'function_call') ? 'requires_action' : 'completed');
      try {
        await interactionStore.createInteraction({
          id: clientResponseId,
          userId: req.apiUser.userId,
          apiKeyId: req.apiUser.keyId,
          modelId: req._requestedModel || requestedModel,
          providerId: outcome.provider?.id || null,
          status,
          store: true,
          previousInteractionId: previousId || null,
          requestSteps,
          responseSteps,
          usage: outcome.response?.usage || (outcome.result ? {
            total_input_tokens: outcome.result.promptTokens || 0,
            total_output_tokens: outcome.result.completionTokens || 0,
            total_cached_tokens: outcome.result.cachedTokens || 0,
            total_tokens: (outcome.result.promptTokens || 0) + (outcome.result.completionTokens || 0)
          } : null)
        }, pool);
      } catch (error) {
        Logger.error('[Interactions] 保存会话失败:', error.message);
      }
    }
    });
  } finally {
    unregisterActive();
    if (req._interactionController === interactionController) req._interactionController = null;
  }
  return result;
}

async function handleInteractionsGet(req, res) {
  try {
    const row = await interactionStore.getInteraction(req.params.id, req.apiUser.userId, pool);
    if (!row) return sendBridgeError(res, 'interactions', 404, `Interaction '${req.params.id}' not found`, { code: 'not_found' });
    const created = row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString();
    const updated = row.updated_at instanceof Date ? row.updated_at.toISOString() : new Date(row.updated_at).toISOString();
    return res.json({
      id: row.id,
      object: 'interaction',
      status: row.status,
      created,
      updated,
      model: row.model_id,
      steps: [...(row.request_steps || []), ...(row.response_steps || [])],
      ...(row.usage ? { usage: row.usage } : {}),
      ...(row.previous_interaction_id ? { previous_interaction_id: row.previous_interaction_id } : {})
    });
  } catch (error) {
    Logger.error('[Interactions/GET] 错误:', error);
    return sendBridgeError(res, 'interactions', 500, 'Internal error', { code: 'internal' });
  }
}

async function handleInteractionsDelete(req, res) {
  try {
    const deleted = await interactionStore.deleteInteraction(req.params.id, req.apiUser.userId, pool);
    if (!deleted) return sendBridgeError(res, 'interactions', 404, `Interaction '${req.params.id}' not found`, { code: 'not_found' });
    return res.json({});
  } catch (error) {
    Logger.error('[Interactions/DELETE] 错误:', error);
    return sendBridgeError(res, 'interactions', 500, 'Internal error', { code: 'internal' });
  }
}

async function handleInteractionsCancel(req, res) {
  try {
    const aborted = interactionStore.abortActive(req.params.id, req.apiUser.userId);
    if (aborted) return res.json({});
    const row = await interactionStore.getInteraction(req.params.id, req.apiUser.userId, pool);
    if (!row) return sendBridgeError(res, 'interactions', 404, `Interaction '${req.params.id}' not found`, { code: 'not_found' });
    return sendBridgeError(res, 'interactions', 409, 'Interaction is not running', { code: 'failed_precondition' });
  } catch (error) {
    Logger.error('[Interactions/cancel] 错误:', error);
    return sendBridgeError(res, 'interactions', 500, 'Internal error', { code: 'internal' });
  }
}

module.exports = {
  normalizeInteractionInputSteps,
  handleInteractionsCreate,
  handleInteractionsGet,
  handleInteractionsDelete,
  handleInteractionsCancel,
};
