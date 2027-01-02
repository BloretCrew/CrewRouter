'use strict';

// OpenAI / Anthropic / Responses 网关入口：注册路由与中间件，具体实现放在 ./gateway/*.

const express = require('express');
const { requestMiddleware: quotaRequestMiddleware } = require('../utils/quota-request-context');
const { recordEvent } = require('../utils/trace-session');
const { pool } = require('../models/database');
const Logger = require('../logger');
const { getCacheStatus, resetCacheStats } = require('../provider-lookup');
const {
  clientMetaFromReq,
  isHarnessSource,
  normalizeRequestSource,
} = require('../utils/request-source');
const { policyGate } = require('../middleware/policy-gate');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { oauthBearer } = require('../middleware/oauth-bearer');
const { apiKeyGovernanceGate } = require('../utils/api-key-governance');
const { attachGovernanceSettlement } = require('../utils/api-key-governance');
const pluginHooks = require('../plugins/hooks');
const crypto = require('crypto');
const { createRequestLifecycle, combineAbortSignals, waitForResponseDrain } = require('../utils/request-lifecycle');

const { validateApiKey } = require('./gateway/auth');
const { invalidateApiKeyCacheByKeyId, invalidateUserApiKeyCache, startApiKeyCleanupTimer, stopApiKeyCleanupTimer } = require('./gateway/api-key-cache');
const { addFourthCacheBreakpoint, affinityKeyForRequest } = require('./gateway/cache-control');
const { handleGeminiCountTokens, handleGeminiGenerateContent, handleGeminiModelGet, handleGeminiModels } = require('./gateway/gemini');
const { collectDiscoverableKeyModels, handleChatCompletion } = require('./gateway/handler-chat');
const { handleAnthropicMessage } = require('./gateway/handler-messages');
const { handleResponses } = require('./gateway/handler-responses');
const { handleInteractionsCancel, handleInteractionsCreate, handleInteractionsDelete, handleInteractionsGet } = require('./gateway/interactions');
const { resolveModelQueue, resolveModelQueueForRequest } = require('./gateway/model-queue');
const { startRateLimitCleanupTimer, stopRateLimitCleanupTimer } = require('./gateway/rate-limit');

const router = express.Router();

router.use(quotaRequestMiddleware);

// 在响应结束时统一捕获当前 API Key 的完整请求，覆盖成功、失败和零 token 请求。
router.use((req, res, next) => {
  res.once('finish', () => {
    if (!req.apiUser?.keyId) return;
    recordEvent(req, {
      ok: res.statusCode < 400,
      httpStatus: res.statusCode,
      requestType: req.path.includes('interactions') ? 'interactions'
        : (req.path.startsWith('/models/') || req.path.includes(':generateContent') || req.path.includes(':streamGenerateContent') ? 'gemini'
          : (req.path.includes('responses') ? 'responses' : (req.path.includes('messages') ? 'anthropic' : 'chat'))),
      usageRecordId: req._usageRecordId || null,
      requestParams: { model_identity: req._upstreamAttemptContext?.modelIdentity?.snapshot() || { requested_model: require('../utils/model-identity').normalizeModel(req._requestedModel), resolved_model: null, response_model: null } },
      requestSource: req._clientMetaSnapshot?.requestSource,
      userAgent: req._clientMetaSnapshot?.userAgent,
      messages: req.body?.messages || req.body?.input || req.body,
      response: null,
      latencyMs: req._traceStartedAt ? Date.now() - req._traceStartedAt : null,
      error: res.statusCode >= 400 ? `HTTP ${res.statusCode}` : null,
    }).catch(() => {});
  });
  req._traceStartedAt = Date.now();
  req._clientMetaSnapshot = clientMetaFromReq(req);
  req._requestLifecycle = createRequestLifecycle(req, res);
  req._requestedModel = req.body?.model;
  // 路由追踪：只记录网关入口，避免 /api 下其他路由污染运行台。
  const isGatewayRoute = req.path === '/chat/completions' || req.path === '/messages' || req.path === '/responses';
  if (isGatewayRoute) {
    try {
      const trace = require('../utils/gateway-route-trace');
      trace.beginRouteTrace(req, { requestType: trace.requestTypeFor(req), startedAt: req._traceStartedAt });
      trace.finalizeRouteTraceOnResponse(req, res);
    } catch (_) { /* tracing unavailable */ }
    try { attachGovernanceSettlement(req, res); } catch (_) {}
    try {
      req._runtimeMetricsRelease = require('../utils/gateway-runtime-metrics').beginRequest(req._upstreamAttemptContext?.requestId || `${process.pid}:${Date.now()}:${Math.random()}`);
    } catch (_) {}
  }
  const purpose = ['session_summary', 'provider_parse'].includes(req.headers?.['x-crewrouter-call-purpose'])
    ? req.headers?.['x-crewrouter-call-purpose'] : 'user_request';
  // 内部调用（会话总结、供应商解析）传入的是精确模型 id，不能命中面向客户端的请求名映射。
  req._skipRequestModelMapping = purpose !== 'user_request';
  req._upstreamAttemptContext = { upstreamAttempts: 0, signal: req._requestLifecycle.signal, requestedModel: req._requestedModel, requestId: crypto.randomUUID(), purpose };
  const disposeLifecycle = () => { req._runtimeMetricsRelease?.(); req._requestLifecycle.dispose(); };
  res.once('finish', disposeLifecycle);
  res.once('close', disposeLifecycle);
  next();
});

// OpenAI 兼容: /v1/chat/completions 和 /api/chat/completions
// 双鉴权：Bearer crh_ 前缀走自有 OAuth access token（scope 需 gateway:invoke），
// 其余凭证原样回落 validateApiKey，老路径零影响
router.post('/chat/completions', oauthBearer, policyGate, apiKeyGovernanceGate, handleChatCompletion);

// OpenAI 兼容: /v1/models (CrewRouter: 返回配置的模型列表 + fusion 固定)
router.get('/models', oauthBearer, policyGate, async (req, res) => {
  try {
    if (req.apiUser.oauthAuthorizationId != null) {
      const { resolveEffectiveSetting } = require('../utils/oauth-app-models');
      const setting = await resolveEffectiveSetting(pool, req.apiUser.userId, req.apiUser.oauthClientId, req.apiUser.oauthAuthorizationId);
      const bound = [...new Set([...(setting?.model_ids || []), ...Object.values(setting?.harness_models || {})].filter(Boolean))];
      const allowed = bound.length
        ? await require('../utils/resolved-model-access').getAuthorizedModelInputs(pool, req.apiUser.userId, bound)
        : new Set();
      const ids = bound.filter(id => allowed.has(id));
      return res.json({ object: 'list', data: ids.map(id => ({ id, object: 'model', owned_by: 'crewrouter' })) });
    }
    // 读取系统设置中配置的模型列表
    const settingsResult = await pool.query("SELECT value FROM settings WHERE key = 'model_list'");
    let configuredModels = [];
    if (settingsResult.rows.length > 0) {
      try {
        configuredModels = settingsResult.rows[0].value;
      } catch {
        configuredModels = [];
      }
    }

    // 默认模型列表
    const defaultModels = ['claude-fable-5', 'crew-router'];

    // 校验：如果配置了模型但除了 fusion 之外没有其他模型，使用默认值
    const nonFusionModels = (configuredModels || []).filter(m => m !== 'fusion');
    if (configuredModels.length > 0 && nonFusionModels.length === 0) {
      configuredModels = [...defaultModels];
    }

    // fusion 固定作为第一个返回
    const modelSet = new Set(['fusion']);
    const models = [
      {
        id: 'fusion',
        object: 'model',
        created: Math.floor(Date.now() / 1000),
        owned_by: 'crewrouter',
        description: 'Fusion 多模型审议系统 - 并行调用多个模型，由 Judge 分析后生成高质量回答'
      }
    ];

    const modelsToAdd = configuredModels.length > 0 ? configuredModels : defaultModels;
    for (const m of modelsToAdd) {
      if (m !== 'fusion' && !modelSet.has(m)) {
        modelSet.add(m);
        models.push({
          id: m,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'crewrouter'
        });
      }
    }

    // 用户自己的虚拟模型以 virtual/<shortcutId> 列出，客户端可像模型一样选择。
    try {
      const virtualModels = (await require('../utils/virtual-models').listVirtualModels(pool, req.apiUser.userId))
        .filter(vm => !vm.is_auto_system);
      for (const vm of virtualModels) {
        const ref = vm.id;
        if (modelSet.has(ref)) continue;
        modelSet.add(ref);
        models.push({
          id: ref,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'crewrouter',
          description: `虚拟模型：${vm.name}（${vm.virtual_model.member_count} 个成员）`,
          x_crewrouter: { virtual_model: vm.virtual_model }
        });
      }
    } catch (_) { /* 快捷指令表可能尚未建立 */ }

    // 当前 Key 的请求名映射与 Harness 绑定也参与发现，避免客户端拿不到可用的请求名。
    for (const entry of collectDiscoverableKeyModels(req.apiUser)) {
      if (entry.id === 'fusion' || modelSet.has(entry.id)) continue;
      modelSet.add(entry.id);
      const entryModel = {
        id: entry.id,
        object: 'model',
        created: Math.floor(Date.now() / 1000),
        owned_by: 'crewrouter'
      };
      if (entry.requestModelBinding) {
        entryModel.description = `请求名映射 → ${entry.requestModelBinding.model_id}`;
        entryModel.x_crewrouter = { request_model_binding: entry.requestModelBinding };
      } else if (entry.mappedFromHarness) {
        entryModel.x_crewrouter = { harness_model: true };
      }
      models.push(entryModel);
    }

    // 插件 models:list 钩子：过滤/追加模型列表
    let finalModels = models;
    if (pluginHooks.hasSubscribers('models:list')) {
      const out = await pluginHooks.apply('models:list', { models }, { requestType: 'models' });
      if (Array.isArray(out?.models)) finalModels = out.models;
    }

    res.json({ object: 'list', data: finalModels });
  } catch (error) {
    Logger.error('[获取模型列表] 错误:', error);
    res.status(500).json({ error: { message: 'Internal server error', type: 'server_error' } });
  }
});

// Anthropic 兼容: /v1/messages 和 /api/messages
router.post('/messages', oauthBearer, policyGate, apiKeyGovernanceGate, handleAnthropicMessage);

// OpenAI 兼容: /v1/responses 和 /api/responses
router.post('/responses', oauthBearer, policyGate, apiKeyGovernanceGate, handleResponses);

// 缓存状态 API
router.get('/cache/status', requireAuth, requireAdmin, (req, res) => {
  try {
    const status = getCacheStatus();
    res.json({
      success: true,
      data: status
    });
  } catch (error) {
    Logger.error(`[CacheStatus] 获取缓存状态失败: ${error.message}`);
    res.status(500).json({
      success: false,
      error: '获取缓存状态失败'
    });
  }
});

// 重置缓存统计
router.post('/cache/reset', requireAuth, requireAdmin, (req, res) => {
  try {
    resetCacheStats();
    Logger.info('[CacheStats] 缓存统计已重置');
    res.json({
      success: true,
      message: '缓存统计已重置'
    });
  } catch (error) {
    Logger.error(`[CacheStats] 重置缓存统计失败: ${error.message}`);
    res.status(500).json({
      success: false,
      error: '重置缓存统计失败'
    });
  }
});

// 对外导出面：server/routes/mounts.js、gemini.js、teams.js 等依赖这些名字。
module.exports = router;
module.exports.stopMaintenanceTimers = () => {
  stopRateLimitCleanupTimer();
  stopApiKeyCleanupTimer();
};
module.exports.startMaintenanceTimers = () => {
  startRateLimitCleanupTimer();
  startApiKeyCleanupTimer();
};
module.exports.handleGeminiModels = handleGeminiModels;
module.exports.handleGeminiModelGet = handleGeminiModelGet;
module.exports.handleGeminiGenerateContent = handleGeminiGenerateContent;
module.exports.handleGeminiCountTokens = handleGeminiCountTokens;
module.exports.handleInteractionsCreate = handleInteractionsCreate;
module.exports.handleInteractionsGet = handleInteractionsGet;
module.exports.handleInteractionsDelete = handleInteractionsDelete;
module.exports.handleInteractionsCancel = handleInteractionsCancel;
module.exports.invalidateUserApiKeyCache = invalidateUserApiKeyCache;
module.exports.invalidateApiKeyCacheByKeyId = invalidateApiKeyCacheByKeyId;
module.exports.resolveModelQueue = resolveModelQueue;
module.exports.resolveModelQueueForRequest = resolveModelQueueForRequest;
module.exports.validateApiKey = validateApiKey;
module.exports.affinityKeyForRequest = affinityKeyForRequest;
module.exports.addFourthCacheBreakpoint = addFourthCacheBreakpoint;

// OAuth supplies this binding only after checking its access token and scope.
module.exports.validateBoundApiKey = (req, res, next, binding) => validateApiKey(req, res, next, binding);

