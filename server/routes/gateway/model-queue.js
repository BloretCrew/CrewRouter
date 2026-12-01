'use strict';

// 网关实现：resolveModelQueue, getAuthorizedModelIds, refreshApiUserModelAuthorization, refreshApiUserForRequest, ApiKeyLifecycleError, resolveModelQueueForRequest, loadModelQueueForKey, loadHarnessModelsForKey, loadRequestModelBindingsForKey, TEST_MODEL_TEXT, TEST_MODEL_THINKING

const { pool } = require('../../models/database');
const Logger = require('../../logger');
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
  const [keyResult, queueResult, harnessResult, requestModelResult] = await Promise.all([
    pool.query(
      `SELECT ak.current_model_id, ak.fusion_panel_models, ak.fusion_judge_model_id, ak.fusion_outer_model_id,
              ak.enabled, ak.expires_at, ak.signature_enabled, ak.signature_template,
              u.api_signature_enabled, u.api_signature_template
         FROM api_keys ak JOIN users u ON u.id = ak.user_id
        WHERE ak.id = $1 AND ak.user_id = $2`,
      [apiUser.keyId, apiUser.userId]
    ),
    pool.query(
      `SELECT model_id FROM api_key_models
         WHERE api_key_id = $1 AND enabled IS DISTINCT FROM FALSE
         ORDER BY sort_order ASC, id ASC`,
      [apiUser.keyId]
    ),
    pool.query(
      `SELECT harness, model_id FROM api_key_harness_models WHERE api_key_id = $1`,
      [apiUser.keyId]
    ),
    pool.query(
      `SELECT request_model_name, harness, model_id FROM api_key_request_model_bindings WHERE api_key_id = $1`,
      [apiUser.keyId]
    ).catch(error => {
      if (error.code === '42P01') return { rows: [] };
      throw error;
    }),
  ]);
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
  const queue = queueResult.rows.map(row => String(row.model_id || '').trim()).filter(Boolean);
  const currentModelId = key.current_model_id || null;
  const requestModelBindings = requestModelResult.rows
    .filter(row => row.request_model_name && row.model_id)
    .map(row => ({ requestModelName: String(row.request_model_name).trim().toLowerCase(), harness: row.harness || null, modelId: String(row.model_id) }));
  const harnessModels = Object.fromEntries(harnessResult.rows
    .filter(row => row.harness && row.model_id)
    .map(row => [row.harness, row.model_id]));
  const fusionPanelModels = Array.isArray(key.fusion_panel_models) ? key.fusion_panel_models : [];
  const fusionIds = [...fusionPanelModels, key.fusion_judge_model_id, key.fusion_outer_model_id];
  const allConfiguredIds = [...queue, currentModelId, ...Object.values(harnessModels), ...fusionIds].filter(Boolean).map(String);
  const configuredMappingIds = [...new Set(requestModelBindings.map(binding => binding.modelId))];
  const [allowed, allowedMappingIds, requestModelConfigs] = await Promise.all([
    getAuthorizedModelIds(apiUser.userId, allConfiguredIds),
    getAuthorizedModelIds(apiUser.userId, configuredMappingIds),
    Promise.all(configuredMappingIds.map(async id => [id, await require('../../utils/resolved-model-access').resolveAuthorizedModelConfig(pool, apiUser.userId, id)])),
  ]);
  const requestModelConfigById = new Map(requestModelConfigs);
  const requestModelConfigByBinding = new Map(requestModelBindings.map(binding => [
    JSON.stringify([binding.harness || null, binding.requestModelName]),
    requestModelConfigById.get(binding.modelId),
  ]));
  apiUser.modelAuthorization = {
    deniedModelIds: allConfiguredIds.filter(id => !allowed.has(id)),
    deniedRequestModelBindings: requestModelBindings
      .filter(binding => !allowedMappingIds.has(binding.modelId))
      .map(binding => JSON.stringify([binding.harness || null, binding.requestModelName])),
    requestModelIds: [...allowedMappingIds],
    requestModelConfigs: [...requestModelConfigById.entries()],
    requestModelConfigByBinding: [...requestModelConfigByBinding.entries()],
  };
  apiUser.currentModelId = currentModelId;
  apiUser.modelQueue = queue;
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
      const denied = apiUser?.modelAuthorization?.deniedModelIds || [];
      const allowed = [
        ...(Array.isArray(apiUser?.modelQueue) ? apiUser.modelQueue.map(String) : []),
        ...(apiUser?.currentModelId ? [String(apiUser.currentModelId)] : []),
        ...Object.values(apiUser?.harnessModels || {}).map(String),
        ...(apiUser?.modelAuthorization?.requestModelIds || []).map(String),
      ];
      const requestBindingKey = JSON.stringify([binding.harness || null, normalizedName]);
      const mappingDenied = (apiUser?.modelAuthorization?.deniedRequestModelBindings || []).includes(requestBindingKey);
      const requestModelConfig = new Map(apiUser?.modelAuthorization?.requestModelConfigByBinding || []).get(requestBindingKey);
      return {
        queue: modelId ? [modelId] : [],
        requestSource,
        harnessOverride: false,
        requestModelOverride: true,
        requestModelName: requestedModel,
        mappingDenied: !modelId || mappingDenied || !requestModelConfig || !allowed.includes(modelId),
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

async function loadModelQueueForKey(keyId, currentModelId) {
  try {
    const r = await pool.query(
      `SELECT model_id FROM api_key_models
       WHERE api_key_id = $1 AND enabled IS DISTINCT FROM FALSE
       ORDER BY sort_order ASC, id ASC`,
      [keyId]
    );
    if (r.rows.length > 0) {
      return r.rows.map(row => row.model_id);
    }
  } catch (err) {
    Logger.warn(`[API密钥验证] 加载模型队列失败 keyId=${keyId}: ${err.message}`);
  }
  return currentModelId ? [currentModelId] : [];
}

async function loadHarnessModelsForKey(keyId) {
  try {
    const r = await pool.query(
      `SELECT harness, model_id FROM api_key_harness_models WHERE api_key_id = $1`,
      [keyId]
    );
    const map = {};
    for (const row of r.rows) {
      if (row.harness && row.model_id) map[row.harness] = row.model_id;
    }
    return map;
  } catch (err) {
    if (err.code !== '42P01') Logger.warn(`[API密钥验证] 加载 Harness 绑定失败 keyId=${keyId}: ${err.message}`);
    return {};
  }
}

async function loadRequestModelBindingsForKey(keyId) {
  try {
    const result = await pool.query(
      `SELECT request_model_name, harness, model_id FROM api_key_request_model_bindings WHERE api_key_id = $1`,
      [keyId]
    );
    return result.rows.map(row => ({ requestModelName: String(row.request_model_name || '').trim().toLowerCase(), harness: row.harness || null, modelId: String(row.model_id || '') }))
      .filter(row => row.requestModelName && row.modelId);
  } catch (err) {
    if (err.code !== '42P01') Logger.warn(`[API密钥验证] 加载请求模型名绑定失败 keyId=${keyId}: ${err.message}`);
    return [];
  }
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
  loadModelQueueForKey,
  loadHarnessModelsForKey,
  loadRequestModelBindingsForKey,
  TEST_MODEL_TEXT,
  TEST_MODEL_THINKING,
};
