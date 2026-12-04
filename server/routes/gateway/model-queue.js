'use strict';

const { pool } = require('../../models/database');
const {
  clientMetaFromReq,
  isHarnessSource,
  normalizeRequestSource,
} = require('../../utils/request-source');
const {
  resolveSignatureConfig,
  preloadSignatureData,
  finalizeJsonSignature,
  finalizeStreamSignature
} = require('../../utils/api-signature');

const { buildApiErrorBody } = require('./errors');
const { invalidateApiKeyCacheByKeyId } = require('./api-key-cache');

/** 解析 Key 的有序模型队列；无记录时回退 currentModelId */
function resolveModelQueue(apiUser) {
  const queue = Array.isArray(apiUser?.modelQueue)
    ? apiUser.modelQueue.map(id => String(id || '').trim()).filter(Boolean)
    : [];
  if (queue.length > 0) return queue;
  if (apiUser?.currentModelId) return [String(apiUser.currentModelId)];
  return [];
}

/**
 * 按请求来源（harness）解析模型队列：
 * - 已知 harness 且 Key 配置了单独绑定时 → 仅使用该模型
 * - 否则回退默认 modelQueue / currentModelId
 * @returns {{ queue: string[], requestSource: string, harnessOverride: boolean }}
 */
async function getAuthorizedModelIds(userId, modelIds) {
  // This preflight also covers Fusion bindings, which support upstream names.
  // Each ordinary execution still uses its narrower id/alias resolver below.
  return require('../../utils/resolved-model-access').getAuthorizedModelInputs(pool, userId, modelIds, { allowUpstream: true });
}

async function refreshApiUserModelAuthorization(apiUser) {
  if (apiUser.oauthAuthorizationId != null) return;
  const readSnapshot = includeRequestBindings => pool.query(
    `SELECT ak.current_model_id, ak.fusion_panel_models, ak.fusion_judge_model_id, ak.fusion_outer_model_id,
            ak.enabled, ak.expires_at, ak.signature_enabled, ak.signature_template,
            u.api_signature_enabled, u.api_signature_template,
            (SELECT jsonb_object_agg(model_id, settings) FROM api_key_model_route_parameters
             WHERE api_key_id = ak.id) AS model_route_parameters,
            ARRAY(SELECT model_id FROM api_key_models
                   WHERE api_key_id = ak.id AND enabled IS DISTINCT FROM FALSE
                   ORDER BY sort_order ASC, id ASC) AS model_queue,
            (SELECT json_agg(harness_binding) FROM (
               SELECT harness, model_id FROM api_key_harness_models WHERE api_key_id = ak.id
             ) harness_binding) AS harness_bindings,
            ${includeRequestBindings ? `(SELECT json_agg(request_binding) FROM (
               SELECT request_model_name, harness, model_id FROM api_key_request_model_bindings WHERE api_key_id = ak.id
             ) request_binding)` : 'NULL::json'} AS request_bindings
       FROM api_keys ak JOIN users u ON u.id = ak.user_id
      WHERE ak.id = $1 AND ak.user_id = $2`,
    [apiUser.keyId, apiUser.userId]
  );
  const keyResult = await readSnapshot(true).catch(error => {
    if (error.code !== '42P01') throw error;
    return readSnapshot(false);
  });
  const key = keyResult.rows[0];
  let lifecycleError;
  if (!key) lifecycleError = new ApiKeyLifecycleError(401, 'Invalid API key');
  else if (key.enabled === false) lifecycleError = new ApiKeyLifecycleError(403,
    'API key is disabled. Enable it in your console to resume access.', 'key_disabled');
  else if (key.expires_at != null && (!Number.isFinite(new Date(key.expires_at).getTime())
      || new Date(key.expires_at).getTime() <= Date.now())) {
    lifecycleError = new ApiKeyLifecycleError(401, 'API key has expired');
  }
  if (lifecycleError) {
    invalidateApiKeyCacheByKeyId(apiUser.keyId);
    throw lifecycleError;
  }
  const queue = key.model_queue.map(id => String(id || '').trim()).filter(Boolean);
  const currentModelId = key.current_model_id || null;
  const requestModelBindings = (key.request_bindings || [])
    .filter(row => row.request_model_name && row.model_id)
    .map(row => ({ requestModelName: String(row.request_model_name).trim().toLowerCase(), harness: row.harness || null, modelId: String(row.model_id).trim() }));
  const harnessModels = Object.fromEntries((key.harness_bindings || [])
    .filter(row => row.harness && row.model_id)
    .map(row => [row.harness, row.model_id]));
  const fusionPanelModels = Array.isArray(key.fusion_panel_models) ? key.fusion_panel_models : [];
  const fusionIds = [...fusionPanelModels, key.fusion_judge_model_id, key.fusion_outer_model_id];
  const allConfiguredIds = [...queue, currentModelId, ...Object.values(harnessModels), ...fusionIds]
    .filter(Boolean).map(String);
  const mappingIds = requestModelBindings.map(binding => binding.modelId);
  const authorized = await require('../../utils/resolved-model-access').getAuthorizedModelMatches(
    pool, apiUser.userId, [...allConfiguredIds, ...mappingIds], { allowUpstream: true }
  );
  const allowedMappingIds = new Set(mappingIds.filter(id => authorized.get(id)?.upstreamOnly === false));
  apiUser.modelAuthorization = {
    deniedModelIds: allConfiguredIds.filter(id => !authorized.has(id.trim())),
    deniedRequestModelBindings: requestModelBindings
      .filter(binding => !allowedMappingIds.has(binding.modelId))
      .map(binding => JSON.stringify([binding.harness || null, binding.requestModelName])),
    requestModelIds: [...allowedMappingIds],
  };
  apiUser.currentModelId = currentModelId;
  apiUser.modelQueue = queue;
  apiUser.modelRouteParameters = key.model_route_parameters || {};
  apiUser.harnessModels = harnessModels;
  apiUser.requestModelBindings = requestModelBindings;
  apiUser.fusionPanelModels = fusionPanelModels;
  apiUser.fusionJudgeModelId = key.fusion_judge_model_id || '';
  apiUser.fusionOuterModelId = key.fusion_outer_model_id || '';
  // Read signature policy on every request so all workers observe saved choices.
  apiUser.signature = resolveSignatureConfig({ key, user: key });
  return apiUser;
}

async function refreshApiUserForRequest(req, res) {
  try {
    await refreshApiUserModelAuthorization(req.apiUser);
    // Start signature preloading in parallel with the upstream request.
    req._signaturePreloadPromise = preloadSignatureData(req.apiUser);
    return true;
  } catch (error) {
    if (!(error instanceof ApiKeyLifecycleError)) throw error;
    res.status(error.status).json(buildApiErrorBody(req, error.type, error.message, error.extra));
    return false;
  }
}

class ApiKeyLifecycleError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.type = 'authentication_error';
    this.extra = code ? { code } : {};
  }
}

function resolveModelQueueForRequest(apiUser, req, metadata = {}) {
  const meta = clientMetaFromReq(req, metadata);
  const requestSource = normalizeRequestSource(meta.requestSource);
  const requestedModel = String((typeof req?._requestedModel === 'string' ? req._requestedModel : '') || (typeof req?.body?.model === 'string' ? req.body.model : '') || (typeof metadata?.model === 'string' ? metadata.model : '')).trim();
  if (req?.policyDecision?.modelQueueOverride?.length) {
    return { queue: req.policyDecision.modelQueueOverride, requestSource, harnessOverride: false, policyOverride: true, requestedModelName: requestedModel };
  }
  if (apiUser?.oauthAuthorizationId != null) {
    return { queue: requestedModel ? [requestedModel] : [], requestSource, harnessOverride: false };
  }
  const requestModelBindings = Array.isArray(apiUser?.requestModelBindings) ? apiUser.requestModelBindings : [];
  if (requestedModel && !req?._skipRequestModelMapping) {
    const normalizedName = requestedModel.toLowerCase();
    const scopedBinding = isHarnessSource(requestSource)
      ? requestModelBindings.find(binding => binding.harness === requestSource && binding.requestModelName.toLowerCase() === normalizedName)
      : null;
    const generalBinding = requestModelBindings.find(binding => !binding.harness && binding.requestModelName.toLowerCase() === normalizedName);
    const binding = scopedBinding || generalBinding;
    if (binding) {
      const modelId = String(binding.modelId || '').trim();
      const requestBindingKey = JSON.stringify([binding.harness || null, normalizedName]);
      const mappingDenied = (apiUser?.modelAuthorization?.deniedRequestModelBindings || []).includes(requestBindingKey);
      return {
        queue: modelId ? [modelId] : [],
        requestSource,
        harnessOverride: false,
        requestModelOverride: true,
        requestModelName: requestedModel,
        mappingDenied: !modelId || mappingDenied || !(apiUser?.modelAuthorization?.requestModelIds || []).includes(modelId),
      };
    }
  }
  const harnessMap = apiUser?.harnessModels && typeof apiUser.harnessModels === 'object'
    ? apiUser.harnessModels
    : {};
  if (isHarnessSource(requestSource) && harnessMap[requestSource]) {
    const mid = String(harnessMap[requestSource] || '').trim();
    if (mid) {
      return { queue: [mid], requestSource, harnessOverride: true };
    }
  }
  return {
    queue: resolveModelQueue(apiUser),
    requestSource,
    harnessOverride: false,
  };
}

const TEST_MODEL_TEXT = '这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！';

const TEST_MODEL_THINKING = '用户想要测试一个模型。这是一个测试模型，它只会返回固定的文本内容。我应该先思考一下如何回复，然后返回预设的文本。这个测试模型主要用于验证系统的流式传输功能是否正常工作，包括思考过程的流式输出和正文的流式输出。思考过程应该先输出，然后再输出正文内容。';

module.exports = {
  resolveModelQueue,
  getAuthorizedModelIds,
  refreshApiUserModelAuthorization,
  refreshApiUserForRequest,
  ApiKeyLifecycleError,
  resolveModelQueueForRequest,
  TEST_MODEL_TEXT,
  TEST_MODEL_THINKING,
};
