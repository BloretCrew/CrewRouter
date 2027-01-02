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
const Logger = require('../../logger');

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

async function refreshOauthAppModelQueue(apiUser) {
  const { resolveEffectiveSetting } = require('../../utils/oauth-app-models');
  const setting = await resolveEffectiveSetting(
    pool,
    apiUser.userId,
    apiUser.oauthClientId,
    apiUser.oauthAuthorizationId
  );
  const settingRow = setting || { model_ids: [], harness_models: {} };
  const modelIds = (settingRow.model_ids || []).map(id => String(id || '').trim()).filter(Boolean);
  const harnessModels = settingRow.harness_models && typeof settingRow.harness_models === 'object'
    ? settingRow.harness_models
    : {};
  const allConfiguredIds = [...modelIds, ...Object.values(harnessModels)].map(String).filter(Boolean);
  const { getAuthorizedModelMatches } = require('../../utils/resolved-model-access');
  const { virtualModelIdFromRef, virtualModelRef } = require('../../utils/virtual-models');
  const ordinaryIds = allConfiguredIds.filter(id => !virtualModelIdFromRef(id));
  const authorized = ordinaryIds.length
    ? await getAuthorizedModelMatches(pool, apiUser.userId, ordinaryIds, { allowUpstream: false })
    : new Map();
  const virtualIds = [...new Set(allConfiguredIds.map(id => virtualModelIdFromRef(id)).filter(Boolean))];
  const allowedVirtualRefs = new Set();
  if (virtualIds.length) {
    try {
      const virtualRows = await pool.query(
        `SELECT s.id FROM shortcuts s
           JOIN shortcut_triggers t ON t.shortcut_id = s.id AND t.type = 'virtual_model'
          WHERE s.id = ANY($1::text[]) AND s.enabled = TRUE AND t.enabled = TRUE
            AND s.user_id = $2`,
        [virtualIds, apiUser.userId]
      );
      for (const row of virtualRows.rows) allowedVirtualRefs.add(virtualModelRef(row.id));
    } catch (_) { /* 表尚未建立时按未授权处理 */ }
  }
  const allowedIds = new Set(ordinaryIds.filter(id => authorized.has(id)));
  for (const id of allConfiguredIds) {
    const vid = virtualModelIdFromRef(id);
    if (vid && allowedVirtualRefs.has(virtualModelRef(vid))) allowedIds.add(id);
  }
  const effectiveQueue = modelIds.filter(id => allowedIds.has(id));
  apiUser.modelQueue = effectiveQueue;
  apiUser.currentModelId = effectiveQueue[0] || null;
  apiUser.harnessModels = Object.fromEntries(
    Object.entries(harnessModels)
      .map(([harness, modelId]) => [harness, allowedIds.has(String(modelId)) ? String(modelId) : null])
      .filter(([, modelId]) => modelId)
  );
  apiUser.modelAuthorization = {
    deniedModelIds: effectiveQueue.length !== modelIds.length ? modelIds.filter(id => !allowedIds.has(id)) : [],
    deniedRequestModelBindings: [],
    requestModelIds: [],
  };
  return apiUser;
}

async function refreshApiUserModelAuthorization(apiUser) {
  if (apiUser.oauthAuthorizationId != null) {
    return refreshOauthAppModelQueue(apiUser);
  }
  const virtualModelIdFromRef = (ref) => {
    const value = String(ref || '').trim();
    const lower = value.toLowerCase();
    if (lower.startsWith('virtual/')) return value.slice(8).trim();
    if (lower.startsWith('group/')) return value.slice(6).trim();
    return '';
  };
  const virtualModelRef = (id) => `virtual/${id}`;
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
            ${includeRequestBindings ? `CASE WHEN to_regclass('api_key_request_model_bindings') IS NULL THEN NULL::json ELSE
               (SELECT json_agg(request_binding) FROM (
               SELECT request_model_name, harness, model_id, created_at, last_used_at FROM api_key_request_model_bindings WHERE api_key_id = ak.id
             ) request_binding) END` : 'NULL::json'} AS request_bindings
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
    || new Date(key.expires_at).getTime() <= Date.now())) lifecycleError = new ApiKeyLifecycleError(401, 'Invalid API key');
  if (lifecycleError) {
    invalidateApiKeyCacheByKeyId(apiUser.keyId);
    throw lifecycleError;
  }
  const currentModelId = key.current_model_id || null;
  const queue = (key.model_queue || []).map(id => String(id || '').trim()).filter(Boolean);
  const requestModelBindings = (key.request_bindings || [])
    .filter(row => row.request_model_name && row.model_id)
    .map(row => ({ requestModelName: String(row.request_model_name).trim().toLowerCase(), harness: row.harness || null, modelId: String(row.model_id).trim(), created_at: row.created_at, last_used_at: row.last_used_at }));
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
  // 虚拟模型引用（virtual/<id>，兼容旧 group/<id>）不是 models 表中的行：
  // 仅当对应快捷指令归属当前用户且快捷指令与 virtual_model 触发器均启用时可用。
  const virtualRefIds = [...new Set([...allConfiguredIds, ...mappingIds].map(id => virtualModelIdFromRef(id)).filter(Boolean))];
  const allowedVirtualRefs = new Set();
  if (virtualRefIds.length > 0) {
    try {
      const virtualRows = await pool.query(
        `SELECT s.id FROM shortcuts s
           JOIN shortcut_triggers t ON t.shortcut_id = s.id AND t.type = 'virtual_model'
          WHERE s.id = ANY($1::text[]) AND s.enabled = TRUE AND s.draft = FALSE AND t.enabled = TRUE
            AND s.user_id = $2`,
        [virtualRefIds, apiUser.userId]
      );
      for (const row of virtualRows.rows) allowedVirtualRefs.add(virtualModelRef(row.id));
    } catch (_) { /* 表尚未建立时按未授权处理 */ }
  }
  const isAuthorizedVirtualRef = id => {
    const idStr = String(id).trim();
    const vid = virtualModelIdFromRef(idStr);
    return vid ? allowedVirtualRefs.has(virtualModelRef(vid)) : false;
  };
  const isAuthorizedId = id => authorized.has(String(id).trim()) || isAuthorizedVirtualRef(id);
  const allowedMappingIds = new Set(mappingIds.filter(id => {
    if (virtualModelIdFromRef(id)) return isAuthorizedVirtualRef(id);
    return authorized.get(id)?.upstreamOnly === false;
  }));
  apiUser.modelAuthorization = {
    deniedModelIds: allConfiguredIds.filter(id => !isAuthorizedId(id)),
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
  if (apiUser?.internalModelOverride === true) {
    const queue = requestedModel ? [requestedModel] : resolveModelQueue(apiUser);
    return {
      queue,
      requestSource,
      harnessOverride: false,
      routing: { binding_source: 'internal_override', bound_model: queue[0] || null },
    };
  }
  if (req?.policyDecision?.modelQueueOverride?.length) {
    return {
      queue: req.policyDecision.modelQueueOverride,
      requestSource,
      harnessOverride: false,
      policyOverride: true,
      requestedModelName: requestedModel,
      routing: { binding_source: 'policy_override', bound_model: req.policyDecision.modelQueueOverride[0] || null },
    };
  }
  if (apiUser?.oauthAuthorizationId != null) {
    const oauthAuthorizationId = apiUser.oauthAuthorizationId ?? null;
    const harnessMap = apiUser.harnessModels && typeof apiUser.harnessModels === 'object'
      ? apiUser.harnessModels
      : {};
    if (isHarnessSource(requestSource) && harnessMap[requestSource]) {
      const mid = String(harnessMap[requestSource] || '').trim();
      if (mid) {
        return {
          queue: [mid],
          requestSource,
          harnessOverride: true,
          routing: {
            binding_source: 'harness_override',
            bound_model: mid,
            harness: requestSource,
            oauth_authorization_id: oauthAuthorizationId,
          },
        };
      }
    }
    // 账户级 OAuth 应用绑定模型队列：客户端显式传入的有效模型名仅在已绑定队列内生效，
    // 'auto' / 空值 / 未绑定名称统一使用应用的有序模型队列。
    const bound = resolveModelQueue(apiUser);
    const wanted = requestedModel && requestedModel !== 'auto' ? requestedModel : '';
    if (wanted && bound.includes(wanted)) {
      return {
        queue: [wanted, ...bound.filter(id => id !== wanted)],
        requestSource,
        harnessOverride: false,
        oauthAppQueue: true,
        routing: {
          binding_source: 'oauth_app_queue',
          bound_model: wanted,
          oauth_authorization_id: oauthAuthorizationId,
        },
      };
    }
    return {
      queue: bound,
      requestSource,
      harnessOverride: false,
      oauthAppQueue: true,
      routing: {
        binding_source: 'oauth_app_queue',
        bound_model: bound[0] || null,
        oauth_authorization_id: oauthAuthorizationId,
      },
    };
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
        requestModelBindingKey: modelId ? requestBindingKey : null,
        requestModelKeyId: apiUser?.keyId ?? null,
        mappingDenied: !modelId || mappingDenied || !(apiUser?.modelAuthorization?.requestModelIds || []).includes(modelId),
        routing: {
          binding_source: 'request_model_binding',
          bound_model: modelId || null,
          request_model_name: requestedModel,
          harness: binding.harness || null,
        },
      };
    }
  }
  const harnessMap = apiUser?.harnessModels && typeof apiUser.harnessModels === 'object'
    ? apiUser.harnessModels
    : {};
  if (isHarnessSource(requestSource) && harnessMap[requestSource]) {
    const mid = String(harnessMap[requestSource] || '').trim();
    if (mid) {
      return {
        queue: [mid],
        requestSource,
        harnessOverride: true,
        routing: { binding_source: 'harness_override', bound_model: mid, harness: requestSource },
      };
    }
  }
  const queue = resolveModelQueue(apiUser);
  return {
    queue,
    requestSource,
    harnessOverride: false,
    routing: { binding_source: 'key_queue', bound_model: queue[0] || apiUser?.currentModelId || null },
  };
}

async function markRequestModelBindingUsed(apiUser, bindingKey, db) {
  const apiKeyId = Number(apiUser?.keyId);
  if (!Number.isInteger(apiKeyId) || !bindingKey) return;
  let parsed;
  try { parsed = JSON.parse(bindingKey); } catch { return; }
  if (!Array.isArray(parsed) || typeof parsed[1] !== 'string'
    || (parsed[0] !== null && typeof parsed[0] === 'object')) return;
  const [harness, requestModelName] = parsed;
  if ((harness !== null && typeof harness !== 'string') || !requestModelName.toLowerCase()) return;
  const targetDb = db && typeof db.query === 'function' ? db : pool;
  await targetDb.query(
    `UPDATE api_key_request_model_bindings SET last_used_at = CURRENT_TIMESTAMP
      WHERE api_key_id = $1 AND request_model_name = $2 AND harness IS NOT DISTINCT FROM $3`,
    [apiKeyId, requestModelName, harness]
  );
  if (apiUser.requestModelBindings) {
    const binding = apiUser.requestModelBindings.find(item =>
      item.requestModelName?.toLowerCase() === requestModelName.toLowerCase() && (item.harness || null) === (harness || null));
    if (binding) binding.last_used_at = new Date().toISOString();
  }
}

function recordRequestModelBindingUse(apiUser, resolved, db) {
  if (!resolved?.requestModelBindingKey) return;
  return markRequestModelBindingUsed(apiUser, resolved.requestModelBindingKey, db)
    .catch(error => Logger.warn('[请求模型名映射] 记录最近命中失败:', error));
}

/** 队列成员失败时通知路由引擎：自动组的会话保持换到下一成员。 */
function markSessionFailureForQueue(req, resolved, modelId) {
  try {
    const apiKeyId = req?.apiUser?.keyId;
    if (!apiKeyId || !modelId) return;
    const { sessionKeyForRequest } = require('./shortcut-entry');
    const sessionKey = sessionKeyForRequest(req, resolved?.requestSource || 'unknown');
    if (!sessionKey) return;
    require('../../utils/shortcut-route-engine').markSessionMemberFailed(apiKeyId, sessionKey, modelId);
  } catch (_) { /* 失败记录不影响主流程 */ }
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
  markRequestModelBindingUsed,
  recordRequestModelBindingUse,
  markSessionFailureForQueue,
  TEST_MODEL_TEXT,
  TEST_MODEL_THINKING,
};
